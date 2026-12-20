import assert from "node:assert/strict";
import { after, test } from "node:test";

import {
	Event,
	assertError,
	closeHomeserver,
	configuration,
	createRoom,
	database,
	registerUser,
	requestJson,
	sendEvent,
	type TestSession
} from "./helpers.ts";

after(closeHomeserver);

async function invite(session: TestSession, roomId: string, userId: string): Promise<void> {
	const result = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`, {
		token: session.accessToken,
		body: {
			user_id: userId
		}
	});

	assert.equal(result.status, 200, JSON.stringify(result.body));
};

async function join(session: TestSession, roomId: string): Promise<void> {
	const result = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/join`, {
		token: session.accessToken,
		body: {}
	});

	assert.equal(result.status, 200, JSON.stringify(result.body));
};

async function membership(session: TestSession, roomId: string, userId: string): Promise<string> {
	const result = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.member/${encodeURIComponent(userId)}`, {
		token: session.accessToken
	});

	assert.equal(result.status, 200, JSON.stringify(result.body));

	return result.body.membership;
};

test("room creation supports the default version, v6-v12 and room-version-12 identifiers", async () => {
	const session = await registerUser("room");

	const defaultRoom = await createRoom(session);
	const defaultState = Event.state(defaultRoom);
	const defaultCreate = defaultState.get(Event.stateIdentifier("m.room.create", ""));

	assert.ok(defaultCreate);
	assert.equal(defaultCreate.content.room_version, configuration.room.defaultVersion);
	assert.equal(defaultCreate.content.creator, session.userId);
	assert.match(defaultRoom, new RegExp(`^![A-Za-z0-9_-]+:${configuration.server.name.replace(/\./g, "\\.")}$`));

	for (const roomVersion of ["6", "7", "8", "9", "10", "11", "12"]) {
		const roomId = await createRoom(session, {
			room_version: roomVersion
		});
		const state = Event.state(roomId);
		const create = state.get(Event.stateIdentifier("m.room.create", ""));

		assert.ok(create, `Missing create event for room version ${roomVersion}`);
		assert.equal(create.content.room_version, roomVersion);

		if (roomVersion === "11" || roomVersion === "12") assert.equal(create.content.creator, undefined);
		else assert.equal(create.content.creator, session.userId);

		if (roomVersion === "12") {
			assert.ok(!roomId.includes(":"), "Room-version-12 identifiers must be opaque");
			assert.equal(`!${create.eventIdentifier.slice(1)}`, roomId);
		}
	}

	const unsupported = await requestJson("POST", "/_matrix/client/v3/createRoom", {
		token: session.accessToken,
		body: {
			room_version: "13"
		}
	});
	assertError(unsupported, 403, "M_FORBIDDEN");

	const invalidVisibility = await requestJson("POST", "/_matrix/client/v3/createRoom", {
		token: session.accessToken,
		body: {
			visibility: "secret"
		}
	});
	assertError(invalidVisibility, 400, "M_INVALID_PARAM");
});

test("invites, joins, leaves, kicks and bans update membership", async () => {
	const creator = await registerUser("member");
	const target = await registerUser("target");
	const roomId = await createRoom(creator);

	await invite(creator, roomId, target.userId);
	assert.equal(await membership(creator, roomId, target.userId), "invite");

	await join(target, roomId);
	assert.equal(await membership(creator, roomId, target.userId), "join");

	const joinedMembers = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/joined_members`, {
		token: creator.accessToken
	});
	assert.equal(joinedMembers.status, 200);
	assert.ok(joinedMembers.body.joined[creator.userId]);
	assert.ok(joinedMembers.body.joined[target.userId]);

	const members = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/members?membership=join`, {
		token: creator.accessToken
	});
	assert.equal(members.status, 200);
	assert.equal(members.body.chunk.length, 2);

	const leave = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/leave`, {
		token: target.accessToken,
		body: {
			reason: "Leaving"
		}
	});
	assert.equal(leave.status, 200);
	assert.equal(await membership(creator, roomId, target.userId), "leave");

	const cannotSend = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/after-leave`, {
		token: target.accessToken,
		body: {
			msgtype: "m.text",
			body: "Still here?"
		}
	});
	assertError(cannotSend, 403, "M_FORBIDDEN");

	await invite(creator, roomId, target.userId);
	await join(target, roomId);

	const kick = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/kick`, {
		token: creator.accessToken,
		body: {
			user_id: target.userId,
			reason: "Kicked"
		}
	});
	assert.equal(kick.status, 200);
	assert.equal(await membership(creator, roomId, target.userId), "leave");

	const ban = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/ban`, {
		token: creator.accessToken,
		body: {
			user_id: target.userId,
			reason: "Banned"
		}
	});
	assert.equal(ban.status, 200);
	assert.equal(await membership(creator, roomId, target.userId), "ban");

	const bannedJoin = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/join`, {
		token: target.accessToken,
		body: {}
	});
	assertError(bannedJoin, 403, "M_FORBIDDEN");

	const unban = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/unban`, {
		token: creator.accessToken,
		body: {
			user_id: target.userId
		}
	});
	assert.equal(unban.status, 200);
	assert.equal(await membership(creator, roomId, target.userId), "leave");

	const lowPowerBan = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/ban`, {
		token: target.accessToken,
		body: {
			user_id: creator.userId
		}
	});
	assert.equal(lowPowerBan.status, 403);
});

test("restricted rooms authorise joins through an allowed room", async () => {
	const creator = await registerUser("space");
	const member = await registerUser("restricted");

	const spaceId = await createRoom(creator, {
		preset: "public_chat",
		name: "Space"
	});

	await join(member, spaceId);

	const roomId = await createRoom(creator, {
		initial_state: [
			{
				type: "m.room.join_rules",
				state_key: "",
				content: {
					join_rule: "restricted",
					allow: [
						{
							type: "m.room_membership",
							room_id: spaceId
						}
					]
				}
			}
		]
	});

	await join(member, roomId);

	const state = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.member/${encodeURIComponent(member.userId)}`, {
		token: creator.accessToken
	});
	assert.equal(state.status, 200);
	assert.equal(state.body.membership, "join");
	assert.equal(state.body.join_authorised_via_users_server, creator.userId);
});

test("state events and power levels are enforced", async () => {
	const creator = await registerUser("power");
	const member = await registerUser("lowpower");
	const roomId = await createRoom(creator, {
		initial_state: [
			{
				type: "m.room.join_rules",
				state_key: "",
				content: {
					join_rule: "public"
				}
			}
		]
	});

	await join(member, roomId);

	const setTopic = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.topic`, {
		token: creator.accessToken,
		body: {
			topic: "A topic"
		}
	});
	assert.equal(setTopic.status, 200);
	assert.equal(typeof setTopic.body.event_id, "string");

	const topic = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.topic`, {
		token: creator.accessToken
	});
	assert.deepEqual(topic.body, {
		topic: "A topic"
	});

	const missingTopic = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.name`, {
		token: creator.accessToken
	});
	assertError(missingTopic, 404, "M_NOT_FOUND");

	const lowPowerState = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.topic`, {
		token: member.accessToken,
		body: {
			topic: "Unauthorised"
		}
	});
	assertError(lowPowerState, 403, "M_FORBIDDEN");

	const lowPowerLevels = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.power_levels`, {
		token: member.accessToken,
		body: {
			users: {
				[member.userId]: 100
			}
		}
	});
	assertError(lowPowerLevels, 403, "M_FORBIDDEN");

	const creatorLevels = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.power_levels`, {
		token: creator.accessToken,
		body: {
			ban: 50,
			events: {},
			events_default: 0,
			invite: 0,
			kick: 50,
			redact: 50,
			state_default: 50,
			users: {
				[creator.userId]: 100,
				[member.userId]: 10
			},
			users_default: 0
		}
	});
	assert.equal(creatorLevels.status, 200);

	const escalated = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.power_levels`, {
		token: member.accessToken,
		body: {
			users: {
				[member.userId]: 100
			}
		}
	});
	assertError(escalated, 403, "M_FORBIDDEN");

	const createState = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.create`, {
		token: creator.accessToken,
		body: {}
	});
	assertError(createState, 400, "M_INVALID_PARAM");

	const outsider = await registerUser("outsider");
	const outsiderState = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state`, {
		token: outsider.accessToken
	});
	assertError(outsiderState, 403, "M_FORBIDDEN");
});

test("message sending is idempotent and rejects state event types", async () => {
	const session = await registerUser("send");
	const roomId = await createRoom(session);

	const first = await sendEvent(session, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "Hello"
	}, "transaction-1");

	const duplicate = await sendEvent(session, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "Different content"
	}, "transaction-1");

	assert.equal(duplicate, first);

	const second = await sendEvent(session, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "Hello again"
	}, "transaction-2");
	assert.notEqual(second, first);

	const stateViaSend = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.topic/transaction-3`, {
		token: session.accessToken,
		body: {
			topic: "Nope"
		}
	});
	assertError(stateViaSend, 400, "M_INVALID_PARAM");

	const invalidTransaction = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent("bad txn")}`, {
		token: session.accessToken,
		body: {
			msgtype: "m.text",
			body: "x"
		}
	});
	assertError(invalidTransaction, 400, "M_INVALID_PARAM");

	const invalidType = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/${encodeURIComponent("bad type")}/transaction-4`, {
		token: session.accessToken,
		body: {}
	});
	assertError(invalidType, 400, "M_INVALID_PARAM");
});

test("redactions follow room version rules and hide content", async () => {
	const session = await registerUser("redact");

	for (const roomVersion of ["10", "11", "12"]) {
		const roomId = await createRoom(session, {
			room_version: roomVersion
		});

		const messageId = await sendEvent(session, roomId, "m.room.message", {
			msgtype: "m.text",
			body: `Secret in ${roomVersion}`
		}, `secret-${roomVersion}`);

		const redaction = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(messageId)}/redaction-${roomVersion}`, {
			token: session.accessToken,
			body: {
				reason: "Oops"
			}
		});
		assert.equal(redaction.status, 200);

		const stored = Event.require(roomId, redaction.body.event_id);
		assert.equal(stored.type, "m.room.redaction");

		const redactionView = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(redaction.body.event_id)}`, {
			token: session.accessToken
		});
		assert.equal(redactionView.status, 200);
		assert.equal(redactionView.body.sender, session.userId);

		if (roomVersion === "10") {
			assert.equal(stored.content.redacts, undefined);
			assert.equal(stored.redacts, messageId);
			assert.equal(redactionView.body.redacts, messageId);
		} else {
			assert.equal(stored.content.redacts, messageId);
			assert.equal(redactionView.body.content.redacts, messageId);
			assert.equal(redactionView.body.redacts, undefined);
		}

		const view = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(messageId)}`, {
			token: session.accessToken
		});
		assert.equal(view.status, 200);
		assert.deepEqual(view.body.content, {});
		assert.equal(view.body.redacts, undefined);
	}
});

test("pagination endpoints expose messages, context and relations", async () => {
	const session = await registerUser("paginate");
	const roomId = await createRoom(session);

	const first = await sendEvent(session, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "First"
	}, "first");
	const second = await sendEvent(session, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "Second"
	}, "second");

	await sendEvent(session, roomId, "m.reaction", {
		"m.relates_to": {
			rel_type: "m.annotation",
			event_id: second,
			key: "👍"
		}
	}, "reaction");

	const messages = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=5`, {
		token: session.accessToken
	});
	assert.equal(messages.status, 200);
	assert.equal(typeof messages.body.start, "string");
	assert.equal(typeof messages.body.end, "string");
	assert.ok(Array.isArray(messages.body.chunk));
	const bodies = messages.body.chunk.map((event: any) => event.content.body).filter(Boolean);
	assert.ok(bodies.includes("First"));
	assert.ok(bodies.includes("Second"));

	const filtered = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/messages?dir=f&limit=10&filter=${encodeURIComponent(JSON.stringify({ types: ["m.reaction"] }))}`, {
		token: session.accessToken
	});
	assert.equal(filtered.status, 200);
	assert.equal(filtered.body.chunk.length, 1);
	assert.equal(filtered.body.chunk[0].type, "m.reaction");

	const context = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/context/${encodeURIComponent(second)}?limit=2`, {
		token: session.accessToken
	});
	assert.equal(context.status, 200);
	assert.equal(context.body.event.event_id, second);
	assert.ok(context.body.events_before.some((event: any) => event.event_id === first));

	const relations = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/relations/${encodeURIComponent(second)}`, {
		token: session.accessToken
	});
	assert.equal(relations.status, 200);
	assert.equal(relations.body.chunk.length, 1);
	assert.equal(relations.body.chunk[0].type, "m.reaction");

	const typedRelations = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/relations/${encodeURIComponent(second)}/m.annotation/m.reaction`, {
		token: session.accessToken
	});
	assert.equal(typedRelations.status, 200);
	assert.equal(typedRelations.body.chunk.length, 1);

	const unknownEvent = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/relations/$missing`, {
		token: session.accessToken
	});
	assertError(unknownEvent, 404, "M_NOT_FOUND");

	const missingEvent = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/event/$missing`, {
		token: session.accessToken
	});
	assertError(missingEvent, 404, "M_NOT_FOUND");

	const unknownRoom = await requestJson("GET", "/_matrix/client/v3/rooms/!unknown:flow.test/messages?dir=b", {
		token: session.accessToken
	});
	assertError(unknownRoom, 404, "M_NOT_FOUND");
});

test("room aliases and the public room directory work", async () => {
	const session = await registerUser("directory");

	const roomId = await createRoom(session, {
		visibility: "public",
		preset: "public_chat",
		room_alias_name: "public-room",
		name: "Public Room",
		topic: "A public room"
	});

	const aliasLookup = await requestJson("GET", "/_matrix/client/v3/directory/room/%23public-room:flow.test");
	assert.equal(aliasLookup.status, 200);
	assert.equal(aliasLookup.body.room_id, roomId);
	assert.deepEqual(aliasLookup.body.servers, [configuration.server.name]);

	const aliases = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/aliases`, {
		token: session.accessToken
	});
	assert.deepEqual(aliases.body.aliases, ["#public-room:flow.test"]);

	const missingAlias = await requestJson("GET", "/_matrix/client/v3/directory/room/%23missing:flow.test");
	assertError(missingAlias, 404, "M_NOT_FOUND");

	const secondRoom = await createRoom(session);
	const duplicate = await requestJson("PUT", "/_matrix/client/v3/directory/room/%23public-room:flow.test", {
		token: session.accessToken,
		body: {
			room_id: secondRoom
		}
	});
	assertError(duplicate, 400, "M_ROOM_IN_USE");

	const setAlias = await requestJson("PUT", "/_matrix/client/v3/directory/room/%23second-alias:flow.test", {
		token: session.accessToken,
		body: {
			room_id: secondRoom
		}
	});
	assert.equal(setAlias.status, 200);

	const removeAlias = await requestJson("DELETE", "/_matrix/client/v3/directory/room/%23second-alias:flow.test", {
		token: session.accessToken
	});
	assert.equal(removeAlias.status, 200);

	const removed = await requestJson("GET", "/_matrix/client/v3/directory/room/%23second-alias:flow.test");
	assertError(removed, 404, "M_NOT_FOUND");

	const publicRooms = await requestJson("GET", "/_matrix/client/v3/publicRooms");
	assert.equal(publicRooms.status, 200);
	assert.ok(publicRooms.body.chunk.some((entry: any) => entry.room_id === roomId));
	const listed = publicRooms.body.chunk.find((entry: any) => entry.room_id === roomId);
	assert.equal(listed.name, "Public Room");
	assert.equal(listed.topic, "A public room");
	assert.equal(listed.join_rule, undefined);

	const search = await requestJson("POST", "/_matrix/client/v3/publicRooms", {
		token: session.accessToken,
		body: {
			filter: {
				generic_search_term: "public room"
			}
		}
	});
	assert.equal(search.status, 200);
	assert.ok(search.body.chunk.some((entry: any) => entry.room_id === roomId));

	const noResults = await requestJson("POST", "/_matrix/client/v3/publicRooms", {
		token: session.accessToken,
		body: {
			filter: {
				generic_search_term: "nothing matches this"
			}
		}
	});
	assert.equal(noResults.status, 200);
	assert.equal(noResults.body.chunk.length, 0);

	const invalidPagination = await requestJson("GET", "/_matrix/client/v3/publicRooms?since=-1");
	assertError(invalidPagination, 400, "M_UNKNOWN_POS");

	// Published room directory visibility (GET is unauthenticated, PUT
	// requires room-admin permission).
	const visibility = await requestJson("GET", `/_matrix/client/v3/directory/list/room/${encodeURIComponent(roomId)}`);
	assert.equal(visibility.status, 200);
	assert.deepEqual(visibility.body, { visibility: "public" });

	const unknownVisibility = await requestJson("GET", "/_matrix/client/v3/directory/list/room/%21unknown%3Aflow.test");
	assertError(unknownVisibility, 404, "M_NOT_FOUND");

	const outsider = await registerUser("directory-outsider");
	const forbidden = await requestJson("PUT", `/_matrix/client/v3/directory/list/room/${encodeURIComponent(roomId)}`, {
		token: outsider.accessToken,
		body: { visibility: "private" }
	});
	assertError(forbidden, 403, "M_FORBIDDEN");

	const invalidVisibility = await requestJson("PUT", `/_matrix/client/v3/directory/list/room/${encodeURIComponent(roomId)}`, {
		token: session.accessToken,
		body: { visibility: "everyone" }
	});
	assertError(invalidVisibility, 400, "M_INVALID_PARAM");

	const unpublished = await requestJson("PUT", `/_matrix/client/v3/directory/list/room/${encodeURIComponent(roomId)}`, {
		token: session.accessToken,
		body: { visibility: "private" }
	});
	assert.equal(unpublished.status, 200);

	const afterUnpublish = await requestJson("GET", "/_matrix/client/v3/publicRooms");
	assert.equal(afterUnpublish.status, 200);
	assert.ok(!afterUnpublish.body.chunk.some((entry: any) => entry.room_id === roomId));

	const republished = await requestJson("PUT", `/_matrix/client/v3/directory/list/room/${encodeURIComponent(roomId)}`, {
		token: session.accessToken,
		body: { visibility: "public" }
	});
	assert.equal(republished.status, 200);

	const afterRepublish = await requestJson("GET", "/_matrix/client/v3/publicRooms");
	assert.equal(afterRepublish.status, 200);
	assert.ok(afterRepublish.body.chunk.some((entry: any) => entry.room_id === roomId));
});

test("leaving an empty room frees its alias, and a stuck alias can be reclaimed by its creator", async () => {
	const session = await registerUser("alias-reclaim");
	const alias = `#reclaimable:${configuration.server.name}`;
	const encodedAlias = encodeURIComponent(alias);

	const oldRoomId = await createRoom(session, { room_alias_name: "reclaimable" });
	const newRoomId = await createRoom(session, {});

	// While the old room still has its creator joined, the alias stays taken.
	const taken = await requestJson("PUT", `/_matrix/client/v3/directory/room/${encodedAlias}`, {
		token: session.accessToken,
		body: { room_id: newRoomId }
	});
	assertError(taken, 400, "M_ROOM_IN_USE");

	// The sole member leaves: the abandoned room frees the alias.
	const leave = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(oldRoomId)}/leave`, {
		token: session.accessToken,
		body: {}
	});
	assert.equal(leave.status, 200, JSON.stringify(leave.body));

	// Alias rows are checked in the DB directly below: repeated
	// unauthenticated directory GETs trip the homeserver rate limiter.
	const aliasRow = (value: string): string | undefined => (database.connection.prepare("SELECT room_identifier FROM room_aliases WHERE alias = ?").get(value) as unknown as { room_identifier: string } | undefined)?.room_identifier;
	assert.equal(aliasRow(alias), undefined);

	const republished = await requestJson("PUT", `/_matrix/client/v3/directory/room/${encodedAlias}`, {
		token: session.accessToken,
		body: { room_id: newRoomId }
	});
	assert.equal(republished.status, 200, JSON.stringify(republished.body));
	assert.equal(aliasRow(alias), newRoomId);

	// Pre-fix state: an alias row still pointing at the abandoned room
	// (e.g. left behind before leave freed aliases) can be reclaimed
	// by the old room's creator when publishing it on a new room.
	const stuckAlias = `#stuck-create:${configuration.server.name}`;
	database.connection.prepare("INSERT INTO room_aliases (alias, room_identifier) VALUES (?, ?)").run(stuckAlias, oldRoomId);

	const createdRoomId = await createRoom(session, { room_alias_name: "stuck-create" });
	assert.equal(aliasRow(stuckAlias), createdRoomId);
});
