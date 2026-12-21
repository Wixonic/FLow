import assert from "node:assert/strict";
import { after, test } from "node:test";

import {
	assertError,
	closeHomeserver,
	createRoom,
	registerUser,
	requestJson,
	sendEvent,
	type JsonObject,
	type TestSession
} from "./helpers.ts";

after(closeHomeserver);

const allExtensions = {
	to_device: {
		enabled: true
	},
	e2ee: {
		enabled: true
	},
	account_data: {
		enabled: true
	},
	receipts: {
		enabled: true
	},
	typing: {
		enabled: true
	}
};

function slidingBody(extra: JsonObject = {}): JsonObject {
	return {
		conn_id: "main",
		timeout: 0,
		lists: {
			all: {
				range: [0, 19],
				timeline_limit: 5,
				required_state: {
					include: [{}]
				}
			}
		},
		...extra
	};
};

async function slidingSync(session: TestSession, body: JsonObject): Promise<JsonObject> {
	const result = await requestJson("POST", "/_matrix/client/v4/sync", {
		token: session.accessToken,
		body
	});

	if (result.status !== 200) throw new Error(`Sliding sync failed (${result.status}): ${JSON.stringify(result.body)}`);

	return result.body;
};

async function setupRoom(creator: TestSession, member: TestSession, name: string): Promise<string> {
	const roomId = await createRoom(creator, {
		name
	});

	const invite = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`, {
		token: creator.accessToken,
		body: {
			user_id: member.userId
		}
	});
	assert.equal(invite.status, 200);

	const join = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/join`, {
		token: member.accessToken,
		body: {}
	});
	assert.equal(join.status, 200);

	return roomId;
};

test("both sliding sync shapes are advertised", async () => {
	const versions = await requestJson("GET", "/_matrix/client/versions");

	assert.equal(versions.status, 200);
	assert.equal(versions.body.unstable_features["org.matrix.simplified_msc3575.stable"], true);
	assert.equal(versions.body.unstable_features["org.matrix.simplified_msc3575"], true);
});

test("the historical unstable endpoint serves current Element X clients", async () => {
	const creator = await registerUser("sliding-unstable");
	const member = await registerUser("sliding-unstable-member");
	const roomId = await setupRoom(creator, member, "Unstable room");

	const firstMessage = await sendEvent(member, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "unstable first"
	}, "sliding-unstable-1");

	const unstableBody = (extra: JsonObject = {}): JsonObject => ({
		conn_id: "main",
		txn_id: "txn-1",
		lists: {
			all: {
				ranges: [[0, 19]],
				timeline_limit: 5,
				required_state: [
					["*", "*"],
					["m.room.member", "$LAZY"]
				],
				filters: {
					is_invite: false
				}
			}
		},
		extensions: {
			to_device: {
				enabled: true
			},
			e2ee: {
				enabled: true
			},
			typing: {
				enabled: true,
				rooms: ["*"]
			},
			receipts: {
				enabled: true
			}
		},
		...extra
	});

	const unstableSync = async (session: TestSession, body: JsonObject, query: string = ""): Promise<JsonObject> => {
		const result = await requestJson("POST", `/_matrix/client/unstable/org.matrix.simplified_msc3575/sync${query}`, {
			token: session.accessToken,
			body
		});

		if (result.status !== 200) throw new Error(`Unstable sliding sync failed (${result.status}): ${JSON.stringify(result.body)}`);

		return result.body;
	};

	const initial = await unstableSync(creator, unstableBody());
	assert.equal(typeof initial.pos, "string");
	assert.equal(initial.txn_id, "txn-1");
	assert.ok(initial.lists.all.count >= 1);

	const room = initial.rooms[roomId];
	assert.ok(room);
	assert.equal(room.initial, true);
	assert.equal(room.name, "Unstable room");
	assert.equal(room.membership, undefined);
	assert.deepEqual(room.lists, undefined);
	assert.equal(typeof room.notification_count, "number");
	assert.ok(room.timeline.some((event: any) => event.event_id === firstMessage));
	assert.ok(room.required_state.some((event: any) => event.type === "m.room.name"));
	assert.equal(room.invite_state, undefined);
	assert.ok(Array.isArray(initial.extensions.to_device.events));
	assert.equal(initial.extensions.to_device.messages, undefined);

	const empty = await unstableSync(creator, unstableBody(), `?pos=${encodeURIComponent(initial.pos)}&timeout=0`);
	assert.deepEqual(empty.rooms, {});

	const typing = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(member.userId)}`, {
		token: member.accessToken,
		body: {
			typing: true,
			timeout: 30_000
		}
	});
	assert.equal(typing.status, 200);

	const afterTyping = await unstableSync(creator, unstableBody(), `?pos=${encodeURIComponent(empty.pos)}&timeout=0`);
	assert.equal(afterTyping.extensions.typing.rooms[roomId].type, "m.typing");
	assert.deepEqual(afterTyping.extensions.typing.rooms[roomId].content.user_ids, [member.userId]);

	const receipt = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(firstMessage)}`, {
		token: member.accessToken,
		body: {}
	});
	assert.equal(receipt.status, 200);

	const afterReceipt = await unstableSync(creator, unstableBody(), `?pos=${encodeURIComponent(afterTyping.pos)}&timeout=0`);
	assert.equal(afterReceipt.extensions.receipts.rooms[roomId].type, "m.receipt");
	assert.equal(typeof afterReceipt.extensions.receipts.rooms[roomId].content[firstMessage]["m.read"][member.userId].ts, "number");

	const secondMessage = await sendEvent(member, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "unstable second"
	}, "sliding-unstable-2");

	const incremental = await unstableSync(creator, unstableBody(), `?pos=${encodeURIComponent(afterReceipt.pos)}&timeout=0`);
	assert.deepEqual(incremental.rooms[roomId].timeline.map((event: any) => event.event_id), [secondMessage]);

	// The stable and unstable connections on the same conn_id are independent:
	// a stable pos is not valid on the unstable namespace and vice versa.
	const stableInitial = await slidingSync(creator, slidingBody());
	const cross = await requestJson("POST", `/_matrix/client/unstable/org.matrix.simplified_msc3575/sync?pos=${encodeURIComponent(stableInitial.pos)}`, {
		token: creator.accessToken,
		body: unstableBody()
	});
	assertError(cross, 400, "M_UNKNOWN_POS");
});

test("initial, incremental and retried sliding sync", async () => {
	const creator = await registerUser("sliding");
	const member = await registerUser("sliding-member");
	const roomId = await setupRoom(creator, member, "Sliding room");

	const firstMessage = await sendEvent(member, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "first"
	}, "sliding-first");

	const initial = await slidingSync(creator, slidingBody({
		extensions: allExtensions
	}));

	assert.equal(typeof initial.pos, "string");
	assert.ok(initial.lists.all.count >= 1);

	const room = initial.rooms[roomId];
	assert.ok(room);
	assert.equal(room.initial, true);
	assert.equal(room.name, "Sliding room");
	assert.equal(room.membership, "join");
	assert.deepEqual(room.lists, ["all"]);
	assert.ok(room.joined_count >= 2);
	assert.ok(room.timeline.some((event: any) => event.event_id === firstMessage));
	assert.ok(room.required_state.some((event: any) => event.type === "m.room.name"));
	assert.equal(typeof room.prev_batch, "string");
	assert.equal(typeof room.extensions, "undefined");
	assert.equal(typeof initial.extensions.e2ee.device_one_time_keys_count, "object");
	assert.equal(typeof initial.extensions.to_device.next_batch, "string");
	assert.ok(Array.isArray(initial.extensions.to_device.messages));

	const empty = await slidingSync(creator, slidingBody({
		pos: initial.pos,
		extensions: allExtensions
	}));
	assert.deepEqual(empty.rooms, {});

	const secondMessage = await sendEvent(member, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "second"
	}, "sliding-second");

	const incremental = await slidingSync(creator, slidingBody({
		pos: empty.pos,
		extensions: allExtensions
	}));
	const incrementalRoom = incremental.rooms[roomId];
	assert.ok(incrementalRoom);
	assert.equal(incrementalRoom.initial, undefined);
	assert.equal(incrementalRoom.num_live, 1);
	assert.deepEqual(incrementalRoom.timeline.map((event: any) => event.event_id), [secondMessage]);

	// Retrying with the previous pos (a lost response) replays the same delta.
	const retried = await slidingSync(creator, slidingBody({
		pos: empty.pos,
		extensions: allExtensions
	}));
	assert.deepEqual(retried.rooms[roomId].timeline.map((event: any) => event.event_id), [secondMessage]);

	const drained = await slidingSync(creator, slidingBody({
		pos: incremental.pos,
		extensions: allExtensions
	}));
	assert.deepEqual(drained.rooms, {});

	const unknown = await requestJson("POST", "/_matrix/client/v4/sync", {
		token: creator.accessToken,
		body: slidingBody({
			pos: "v1_99_999999"
		})
	});
	assertError(unknown, 400, "M_UNKNOWN_POS");

	const foreign = await requestJson("POST", "/_matrix/client/v4/sync", {
		token: member.accessToken,
		body: slidingBody({
			pos: initial.pos
		})
	});
	assertError(foreign, 400, "M_UNKNOWN_POS");
});

test("lists support ranges, filters, subscriptions and required_state", async () => {
	const creator = await registerUser("sliding-filter");
	const member = await registerUser("sliding-filter-member");
	const roomA = await setupRoom(creator, member, "Room A");
	const roomB = await setupRoom(creator, member, "Room B");

	await sendEvent(member, roomB, "m.room.message", {
		msgtype: "m.text",
		body: "bump B"
	}, "sliding-filter-bump");

	const ranged = await slidingSync(creator, slidingBody({
		lists: {
			window: {
				range: [0, 0],
				timeline_limit: 1,
				required_state: {
					include: [{}]
				}
			}
		}
	}));
	assert.equal(ranged.lists.window.count, 2);
	assert.deepEqual(Object.keys(ranged.rooms), [roomB]);

	const subscribed = await slidingSync(creator, slidingBody({
		conn_id: "subs",
		lists: {
			window: {
				range: [0, 0],
				timeline_limit: 1,
				required_state: {
					include: [{}]
				}
			}
		},
		room_subscriptions: {
			[roomA]: {
				timeline_limit: 2,
				required_state: {
					include: [{}]
				}
			}
		}
	}));
	assert.deepEqual(new Set(Object.keys(subscribed.rooms)), new Set([roomA, roomB]));

	const direct = await requestJson("PUT", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/account_data/m.direct`, {
		token: creator.accessToken,
		body: {
			[member.userId]: [roomA]
		}
	});
	assert.equal(direct.status, 200);

	const tag = await requestJson("PUT", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/rooms/${encodeURIComponent(roomB)}/tags/m.favourite`, {
		token: creator.accessToken,
		body: {
			order: 0.5
		}
	});
	assert.equal(tag.status, 200);

	const spaceId = await createRoom(creator, {
		name: "Space",
		creation_content: {
			type: "m.space"
		}
	});
	const child = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(spaceId)}/state/m.space.child/${encodeURIComponent(roomA)}`, {
		token: creator.accessToken,
		body: {
			via: ["flow.test"]
		}
	});
	assert.equal(child.status, 200);

	const listWithFilters = (filters: JsonObject): JsonObject => ({
		conn_id: "filtered",
		timeout: 0,
		lists: {
			filtered: {
				timeline_limit: 1,
				required_state: {
					include: [{}]
				},
				filters
			}
		}
	});

	const dms = await slidingSync(creator, listWithFilters({
		is_dm: true
	}));
	assert.deepEqual(Object.keys(dms.rooms), [roomA]);
	assert.equal(dms.rooms[roomA].is_dm, true);

	const nonDms = await slidingSync(creator, listWithFilters({
		is_dm: false
	}));
	assert.ok(nonDms.rooms[roomB]);
	assert.ok(!nonDms.rooms[roomA]);

	const favourites = await slidingSync(creator, listWithFilters({
		tags: ["m.favourite"]
	}));
	assert.deepEqual(Object.keys(favourites.rooms), [roomB]);

	const inSpace = await slidingSync(creator, listWithFilters({
		spaces: [spaceId]
	}));
	assert.deepEqual(Object.keys(inSpace.rooms), [roomA]);

	const spacesOnly = await slidingSync(creator, listWithFilters({
		room_types: ["m.space"]
	}));
	assert.deepEqual(Object.keys(spacesOnly.rooms), [spaceId]);

	const lazy = await slidingSync(creator, {
		conn_id: "lazy",
		timeout: 0,
		lists: {
			lazy: {
				range: [0, 19],
				timeline_limit: 20,
				required_state: {
					include: [
						{
							type: "m.room.name",
							state_key: ""
						}
					],
					lazy_members: true
				}
			}
		}
	});
	const lazyRoom = lazy.rooms[roomA];
	assert.ok(lazyRoom);
	const stateTypes = lazyRoom.required_state.map((event: any) => event.type);
	assert.ok(stateTypes.includes("m.room.name"));
	assert.ok(!stateTypes.includes("m.room.topic"));
	assert.ok(stateTypes.every((type: string) => type === "m.room.name" || type === "m.room.member"));
});

test("extensions deliver typing, receipts, account data and to-device messages", async () => {
	const creator = await registerUser("sliding-ext");
	const member = await registerUser("sliding-ext-member");
	const sender = await registerUser("sliding-ext-sender");
	const roomId = await setupRoom(creator, member, "Extensions room");

	const messageId = await sendEvent(member, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "extension message"
	}, "sliding-ext-message");

	const bodyWithPos = (pos?: string, extra: JsonObject = {}): JsonObject => slidingBody({
		...(pos !== undefined ? { pos } : {}),
		extensions: allExtensions,
		...extra
	});

	let current = await slidingSync(creator, bodyWithPos());

	const typing = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(member.userId)}`, {
		token: member.accessToken,
		body: {
			typing: true,
			timeout: 30_000
		}
	});
	assert.equal(typing.status, 200);

	current = await slidingSync(creator, bodyWithPos(current.pos));
	assert.deepEqual(current.extensions.typing.rooms[roomId].user_ids, [member.userId]);

	const receipt = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(messageId)}`, {
		token: member.accessToken,
		body: {}
	});
	assert.equal(receipt.status, 200);

	current = await slidingSync(creator, bodyWithPos(current.pos));
	assert.equal(typeof current.extensions.receipts.rooms[roomId][messageId]["m.read"][member.userId].ts, "number");

	const directStale = await requestJson("PUT", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/account_data/m.direct`, {
		token: creator.accessToken,
		body: {
			[member.userId]: [roomId]
		}
	});
	assert.equal(directStale.status, 200);

	current = await slidingSync(creator, bodyWithPos(current.pos));
	const directEvent = current.extensions.account_data.global.find((event: any) => event.type === "m.direct");
	assert.ok(directEvent);
	assert.deepEqual(directEvent.content[member.userId], [roomId]);

	const sectionTag = "element.io.section.0f38d7ac-4c6d-4c1a-ae4b-df043c5ba246";
	const tag = await requestJson("PUT", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/rooms/${encodeURIComponent(roomId)}/tags/${encodeURIComponent(sectionTag)}`, {
		token: creator.accessToken,
		body: {}
	});
	assert.equal(tag.status, 200);

	current = await slidingSync(creator, bodyWithPos(current.pos));
	assert.deepEqual(current.extensions.account_data.rooms[roomId].filter((event: any) => event.type === "m.tag"), [{
		type: "m.tag",
		content: {
			tags: {
				[sectionTag]: {}
			}
		}
	}]);

	const untag = await requestJson("DELETE", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/rooms/${encodeURIComponent(roomId)}/tags/${encodeURIComponent(sectionTag)}`, {
		token: creator.accessToken
	});
	assert.equal(untag.status, 200);

	current = await slidingSync(creator, bodyWithPos(current.pos));
	assert.deepEqual(current.extensions.account_data.rooms[roomId].filter((event: any) => event.type === "m.tag"), [{
		type: "m.tag",
		content: {
			tags: {}
		}
	}]);

	const toDeviceSend = await requestJson("PUT", "/_matrix/client/v3/sendToDevice/m.room.encrypted/sliding-ext-to-device", {
		token: sender.accessToken,
		body: {
			messages: {
				[creator.userId]: {
					[creator.deviceId]: {
						ciphertext: {}
					}
				}
			}
		}
	});
	assert.equal(toDeviceSend.status, 200);

	current = await slidingSync(creator, bodyWithPos(current.pos));
	assert.equal(current.extensions.to_device.messages.length, 1);
	assert.equal(current.extensions.to_device.messages[0].sender, sender.userId);

	const acknowledged = await slidingSync(creator, bodyWithPos(current.pos, {
		extensions: {
			...allExtensions,
			to_device: {
				enabled: true,
				since: current.extensions.to_device.next_batch
			}
		}
	}));
	assert.deepEqual(acknowledged.extensions.to_device.messages, []);

	const stopTyping = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(member.userId)}`, {
		token: member.accessToken,
		body: {
			typing: false
		}
	});
	assert.equal(stopTyping.status, 200);

	const cleared = await slidingSync(creator, bodyWithPos(acknowledged.pos));
	assert.deepEqual(cleared.extensions.typing.rooms[roomId].user_ids, []);
});

test("invited rooms return stripped state and invalid requests are rejected", async () => {
	const creator = await registerUser("sliding-invite");
	const outsider = await registerUser("sliding-outsider");
	const roomId = await createRoom(creator, {
		name: "Invite only"
	});

	const invite = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`, {
		token: creator.accessToken,
		body: {
			user_id: outsider.userId
		}
	});
	assert.equal(invite.status, 200);

	const synced = await slidingSync(outsider, slidingBody());
	const room = synced.rooms[roomId];
	assert.ok(room);
	assert.equal(room.membership, "invite");
	assert.equal(room.timeline, undefined);
	assert.ok(room.stripped_state.some((event: any) => event.type === "m.room.create"));
	assert.ok(room.stripped_state.some((event: any) => event.type === "m.room.name"));

	const tooManyLists: JsonObject = {};

	for (let index = 0; index < 101; index++) tooManyLists[`list${index}`] = {
		timeline_limit: 1,
		required_state: {
			include: [{}]
		}
	};

	const tooMany = await requestJson("POST", "/_matrix/client/v4/sync", {
		token: creator.accessToken,
		body: {
			lists: tooManyLists
		}
	});
	assertError(tooMany, 400, "M_INVALID_PARAM");

	const missingLimit = await requestJson("POST", "/_matrix/client/v4/sync", {
		token: creator.accessToken,
		body: {
			lists: {
				broken: {
					required_state: {
						include: [{}]
					}
				}
			}
		}
	});
	assertError(missingLimit, 400, "M_BAD_JSON");

	const badPresence = await requestJson("POST", "/_matrix/client/v4/sync", {
		token: creator.accessToken,
		body: {
			set_presence: "sleepy"
		}
	});
	assertError(badPresence, 400, "M_INVALID_PARAM");
});

test("long polling wakes up on a new message", async () => {
	const creator = await registerUser("sliding-longpoll");
	const member = await registerUser("sliding-longpoll-member");
	const roomId = await setupRoom(creator, member, "Long poll room");

	const initial = await slidingSync(creator, slidingBody());

	const pending = requestJson("POST", "/_matrix/client/v4/sync", {
		token: creator.accessToken,
		body: slidingBody({
			pos: initial.pos,
			timeout: 5000
		})
	});

	await new Promise((resolve) => setTimeout(resolve, 100));

	const messageId = await sendEvent(member, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "wake up"
	}, "sliding-longpoll-message");

	const result = await pending;
	assert.equal(result.status, 200);
	assert.deepEqual(result.body.rooms[roomId].timeline.map((event: any) => event.event_id), [messageId]);
});

test("pos tokens work as /messages pagination tokens", async () => {
	const creator = await registerUser("sliding-pos");
	const member = await registerUser("sliding-pos-member");
	const roomId = await setupRoom(creator, member, "Pos room");

	const messageId = await sendEvent(member, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "before pos"
	}, "sliding-pos-1");

	const initial = await slidingSync(creator, slidingBody());

	const laterMessage = await sendEvent(member, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "after pos"
	}, "sliding-pos-2");

	const messages = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?dir=b&from=${encodeURIComponent(initial.pos)}&limit=10`, {
		token: creator.accessToken
	});
	assert.equal(messages.status, 200);
	const bodies = messages.body.chunk.map((event: any) => event.event_id);
	assert.ok(bodies.includes(messageId));
	assert.ok(!bodies.includes(laterMessage));
});
