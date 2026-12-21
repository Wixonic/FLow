import assert from "node:assert/strict";
import { after, test } from "node:test";

import {
	assertError,
	closeHomeserver,
	createRoom,
	registerUser,
	requestJson,
	sendEvent,
	sync,
	type TestSession
} from "./helpers.ts";

after(closeHomeserver);

async function setupRoom(creator: TestSession, member: TestSession): Promise<string> {
	const roomId = await createRoom(creator, {
		name: "Sync room",
		topic: "A topic"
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

test("initial and incremental sync expose rooms, state and timeline", async () => {
	const creator = await registerUser("syncer");
	const member = await registerUser("synced");
	const roomId = await setupRoom(creator, member);

	const messageId = await sendEvent(member, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "Hello from the member"
	}, "sync-message");

	const initial = await sync(creator);
	assert.equal(typeof initial.next_batch, "string");
	assert.ok(initial.rooms.join[roomId]);
	assert.ok(!initial.rooms.invite[roomId]);
	assert.deepEqual(initial.rooms.leave, {});

	const joined = initial.rooms.join[roomId];
	assert.ok(joined.timeline.events.some((event: any) => event.type === "m.room.create"));
	assert.ok(joined.timeline.events.some((event: any) => event.event_id === messageId));
	assert.ok(joined.state.events.some((event: any) => event.type === "m.room.name"));
	assert.ok(joined.summary["m.joined_member_count"] >= 2);
	assert.equal(joined.unread_notifications.notification_count, 1);

	const incremental = await sync(creator, `?since=${initial.next_batch}`);
	assert.ok(incremental.rooms.join[roomId]);
	assert.deepEqual(incremental.rooms.join[roomId].timeline.events, []);
	assert.deepEqual(incremental.rooms.join[roomId].state.events, []);

	await sendEvent(member, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "A second message"
	}, "sync-message-2");

	const afterMessage = await sync(creator, `?since=${incremental.next_batch}`);
	const timeline = afterMessage.rooms.join[roomId].timeline.events;
	assert.equal(timeline.length, 1);
	assert.equal(timeline[0].content.body, "A second message");
	assert.equal(afterMessage.rooms.join[roomId].unread_notifications.notification_count, 2);

	const limited = await sync(creator, `?filter=${encodeURIComponent(JSON.stringify({ room: { timeline: { limit: 1 } } }))}`);
	const limitedRoom = limited.rooms.join[roomId];
	assert.equal(limitedRoom.timeline.events.length, 1);
	assert.equal(limitedRoom.timeline.limited, true);

	const filtered = await sync(creator, `?filter=${encodeURIComponent(JSON.stringify({ room: { timeline: { types: ["m.room.message"] } } }))}`);
	assert.ok(filtered.rooms.join[roomId].timeline.events.every((event: any) => event.type === "m.room.message"));

	const storedFilter = await requestJson("POST", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/filter`, {
		token: creator.accessToken,
		body: {
			room: {
				timeline: {
					limit: 5
				}
			}
		}
	});
	assert.equal(storedFilter.status, 200);
	const applied = await sync(creator, `?filter=${storedFilter.body.filter_id}`);
	assert.ok(applied.rooms.join[roomId]);

	const invalidFilter = await requestJson("GET", `/_matrix/client/v3/sync?filter=${encodeURIComponent("{bad")}`, {
		token: creator.accessToken
	});
	assertError(invalidFilter, 400, "M_INVALID_PARAM");

	const unknownFilter = await requestJson("GET", "/_matrix/client/v3/sync?filter=missing", {
		token: creator.accessToken
	});
	assertError(unknownFilter, 400, "M_UNKNOWN");

	const invalidSince = await requestJson("GET", "/_matrix/client/v3/sync?since=abc", {
		token: creator.accessToken
	});
	assertError(invalidSince, 400, "M_UNKNOWN_POS");

	const futureSince = await requestJson("GET", "/_matrix/client/v3/sync?since=999999999", {
		token: creator.accessToken
	});
	assertError(futureSince, 400, "M_UNKNOWN_POS");
});

test("invites and leaves appear in their own sync sections", async () => {
	const creator = await registerUser("invite-sync");
	const invitee = await registerUser("invitee");
	const roomId = await createRoom(creator, {
		name: "Invite only"
	});

	const invite = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`, {
		token: creator.accessToken,
		body: {
			user_id: invitee.userId
		}
	});
	assert.equal(invite.status, 200);

	const invited = await sync(invitee);
	assert.ok(invited.rooms.invite[roomId]);
	const inviteState = invited.rooms.invite[roomId].invite_state.events;
	assert.ok(inviteState.some((event: any) => event.type === "m.room.create"));
	assert.ok(inviteState.some((event: any) => event.type === "m.room.name" && event.content.name === "Invite only"));
	assert.ok(inviteState.every((event: any) => event.event_id === undefined));

	const join = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/join`, {
		token: invitee.accessToken,
		body: {}
	});
	assert.equal(join.status, 200);

	const joined = await sync(invitee, `?since=${invited.next_batch}`);
	assert.ok(joined.rooms.join[roomId]);

	const leave = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/leave`, {
		token: invitee.accessToken,
		body: {}
	});
	assert.equal(leave.status, 200);

	const left = await sync(invitee, `?since=${joined.next_batch}`);
	assert.ok(left.rooms.leave[roomId]);
	assert.ok(left.rooms.leave[roomId].timeline.events.some((event: any) => event.type === "m.room.member" && event.content.membership === "leave"));
	assert.ok(!left.rooms.join[roomId]);

	const forgotten = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/forget`, {
		token: invitee.accessToken,
		body: {}
	});
	assert.equal(forgotten.status, 200);

	const afterForget = await sync(invitee);
	assert.equal(afterForget.rooms.leave[roomId], undefined);
});

test("typing notifications are delivered as ephemeral events", async () => {
	const creator = await registerUser("typing");
	const member = await registerUser("typist");
	const roomId = await setupRoom(creator, member);
	const baseline = await sync(creator);
	const since = baseline.next_batch;

	const typing = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(member.userId)}`, {
		token: member.accessToken,
		body: {
			typing: true,
			timeout: 30_000
		}
	});
	assert.equal(typing.status, 200);

	const synced = await sync(creator, `?since=${since}`);
	const ephemeral = synced.rooms.join[roomId].ephemeral.events;
	const typingEvent = ephemeral.find((event: any) => event.type === "m.typing");
	assert.ok(typingEvent);
	assert.deepEqual(typingEvent.content.user_ids, [member.userId]);

	const otherUser = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(creator.userId)}`, {
		token: member.accessToken,
		body: {
			typing: true
		}
	});
	assertError(otherUser, 403, "M_FORBIDDEN");

	const invalidBody = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(member.userId)}`, {
		token: member.accessToken,
		body: {
			typing: "yes"
		}
	});
	assertError(invalidBody, 400, "M_BAD_JSON");
});

test("receipts are private or public and feed unread counters", async () => {
	const creator = await registerUser("receipt");
	const member = await registerUser("reader");
	const roomId = await setupRoom(creator, member);

	const messageId = await sendEvent(member, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "Read me"
	}, "receipt-message");

	const beforeReceipt = await sync(creator);
	assert.equal(beforeReceipt.rooms.join[roomId].unread_notifications.notification_count, 1);
	const since = beforeReceipt.next_batch;

	const publicReceipt = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(messageId)}`, {
		token: creator.accessToken,
		body: {}
	});
	assert.equal(publicReceipt.status, 200);

	const afterReceipt = await sync(creator, `?since=${since}`);
	const receiptEvent = afterReceipt.rooms.join[roomId].ephemeral.events.find((event: any) => event.type === "m.receipt");
	assert.ok(receiptEvent);
	assert.ok(receiptEvent.content[messageId]["m.read"][creator.userId]);
	assert.equal(afterReceipt.rooms.join[roomId].unread_notifications.notification_count, 0);

	const privateReceipt = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/receipt/m.read.private/${encodeURIComponent(messageId)}`, {
		token: creator.accessToken,
		body: {}
	});
	assert.equal(privateReceipt.status, 200);

	const unauthorizedType = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/receipt/m.delivered/${encodeURIComponent(messageId)}`, {
		token: creator.accessToken,
		body: {}
	});
	assertError(unauthorizedType, 400, "M_INVALID_PARAM");

	const unknownEvent = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent("$missing")}`, {
		token: creator.accessToken,
		body: {}
	});
	assertError(unknownEvent, 404, "M_NOT_FOUND");

	const outsider = await registerUser("no-receipt");
	const outsiderReceipt = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(messageId)}`, {
		token: outsider.accessToken,
		body: {}
	});
	assertError(outsiderReceipt, 403, "M_FORBIDDEN");
});

test("read markers store the fully read event and reset unread counts", async () => {
	const creator = await registerUser("marker");
	const member = await registerUser("marker-member");
	const roomId = await setupRoom(creator, member);

	const messageId = await sendEvent(member, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "Marker target"
	}, "marker-message");

	const marked = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/read_markers`, {
		token: creator.accessToken,
		body: {
			"m.fully_read": messageId,
			"m.read": messageId,
			"m.read.private": messageId
		}
	});
	assert.equal(marked.status, 200);

	const accountData = await requestJson("GET", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/rooms/${encodeURIComponent(roomId)}/account_data/m.fully_read`, {
		token: creator.accessToken
	});
	assert.equal(accountData.status, 200);
	assert.deepEqual(accountData.body, {
		event_id: messageId
	});

	const synced = await sync(creator);
	assert.equal(synced.rooms.join[roomId].unread_notifications.notification_count, 0);

	const invalidMarker = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/read_markers`, {
		token: creator.accessToken,
		body: {
			"m.fully_read": 42
		}
	});
	assertError(invalidMarker, 400, "M_BAD_JSON");

	const missingEvent = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/read_markers`, {
		token: creator.accessToken,
		body: {
			"m.fully_read": "$missing"
		}
	});
	assertError(missingEvent, 404, "M_NOT_FOUND");
});

test("account data is stored per user and streamed through sync", async () => {
	const creator = await registerUser("accountdata");
	const other = await registerUser("accountdata-other");

	const set = await requestJson("PUT", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/account_data/m.direct`, {
		token: creator.accessToken,
		body: {
			[other.userId]: ["!room:flow.test"]
		}
	});
	assert.equal(set.status, 200);

	const get = await requestJson("GET", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/account_data/m.direct`, {
		token: creator.accessToken
	});
	assert.equal(get.status, 200);
	assert.deepEqual(get.body, {
		[other.userId]: ["!room:flow.test"]
	});

	const missing = await requestJson("GET", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/account_data/m.missing`, {
		token: creator.accessToken
	});
	assertError(missing, 404, "M_NOT_FOUND");

	const foreign = await requestJson("GET", `/_matrix/client/v3/user/${encodeURIComponent(other.userId)}/account_data/m.direct`, {
		token: creator.accessToken
	});
	assertError(foreign, 403, "M_FORBIDDEN");

	const initial = await sync(creator);
	assert.ok(initial.account_data.events.some((event: any) => event.type === "m.direct"));

	const since = initial.next_batch;
	await requestJson("PUT", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/account_data/m.tag`, {
		token: creator.accessToken,
		body: {}
	});

	const incremental = await sync(creator, `?since=${since}`);
	assert.ok(incremental.account_data.events.some((event: any) => event.type === "m.tag"));

	const otherSync = await sync(other);
	assert.ok(!otherSync.account_data.events.some((event: any) => event.type === "m.direct"));
});

test("room tags appear as m.tag in classic sync", async () => {
	const creator = await registerUser("tag-sync");
	const roomId = await createRoom(creator, {
		name: "Tagged room"
	});
	const sectionTag = "element.io.section.0f38d7ac-4c6d-4c1a-ae4b-df043c5ba246";
	const tagEvents = (body: any): any[] => (body.rooms.join[roomId]?.account_data.events ?? []).filter((event: any) => event.type === "m.tag");

	const initial = await sync(creator);
	assert.deepEqual(tagEvents(initial), []);

	const favourite = await requestJson("PUT", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/rooms/${encodeURIComponent(roomId)}/tags/m.favourite`, {
		token: creator.accessToken,
		body: {
			order: 0.5
		}
	});
	assert.equal(favourite.status, 200);

	const section = await requestJson("PUT", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/rooms/${encodeURIComponent(roomId)}/tags/${encodeURIComponent(sectionTag)}`, {
		token: creator.accessToken,
		body: {}
	});
	assert.equal(section.status, 200);

	const tagged = await sync(creator, `?since=${initial.next_batch}`);
	assert.deepEqual(tagEvents(tagged), [{
		type: "m.tag",
		content: {
			tags: {
				"m.favourite": {
					order: 0.5
				},
				[sectionTag]: {}
			}
		}
	}]);

	const removedFavourite = await requestJson("DELETE", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/rooms/${encodeURIComponent(roomId)}/tags/m.favourite`, {
		token: creator.accessToken
	});
	assert.equal(removedFavourite.status, 200);

	const afterRemoval = await sync(creator, `?since=${tagged.next_batch}`);
	assert.deepEqual(tagEvents(afterRemoval), [{
		type: "m.tag",
		content: {
			tags: {
				[sectionTag]: {}
			}
		}
	}]);

	const removedSection = await requestJson("DELETE", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/rooms/${encodeURIComponent(roomId)}/tags/${encodeURIComponent(sectionTag)}`, {
		token: creator.accessToken
	});
	assert.equal(removedSection.status, 200);

	const untagged = await sync(creator, `?since=${afterRemoval.next_batch}`);
	assert.deepEqual(tagEvents(untagged), [{
		type: "m.tag",
		content: {
			tags: {}
		}
	}]);

	const restored = await requestJson("PUT", `/_matrix/client/v3/user/${encodeURIComponent(creator.userId)}/rooms/${encodeURIComponent(roomId)}/tags/m.favourite`, {
		token: creator.accessToken,
		body: {
			order: 0.5
		}
	});
	assert.equal(restored.status, 200);

	const freshInitial = await sync(creator);
	assert.deepEqual(tagEvents(freshInitial), [{
		type: "m.tag",
		content: {
			tags: {
				"m.favourite": {
					order: 0.5
				}
			}
		}
	}]);
});

test("redacted events and encrypted messages are reflected in sync", async () => {
	const creator = await registerUser("redacted-sync");
	const member = await registerUser("redacted-member");
	const roomId = await setupRoom(creator, member);

	const messageId = await sendEvent(member, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "Please redact me"
	}, "redact-me");

	const redaction = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(messageId)}/redact-it`, {
		token: member.accessToken,
		body: {}
	});
	assert.equal(redaction.status, 200);

	const encrypted = await sendEvent(member, roomId, "m.room.encrypted", {
		algorithm: "m.megolm.v1.aes-sha2",
		ciphertext: "ciphertext"
	}, "encrypted-message");

	const synced = await sync(creator);
	const events = synced.rooms.join[roomId].timeline.events;
	const redacted = events.find((event: any) => event.event_id === messageId);
	assert.ok(redacted);
	assert.deepEqual(redacted.content, {});
	assert.ok(events.some((event: any) => event.event_id === encrypted));
	assert.equal(synced.rooms.join[roomId].unread_notifications.notification_count, 1);

	const roomState = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state`, {
		token: creator.accessToken
	});
	assert.equal(roomState.status, 200);
	assert.ok(roomState.body.every((event: any) => event.type.startsWith("m.room.")));
});
