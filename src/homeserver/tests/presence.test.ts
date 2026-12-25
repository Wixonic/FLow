import assert from "node:assert/strict";
import { after, test } from "node:test";

import {
	assertError,
	closeHomeserver,
	createRoom,
	loginUser,
	registerUser,
	requestJson,
	sync,
	type JsonObject,
	type TestSession
} from "./helpers.ts";

after(closeHomeserver);

const presencePath = (userId: string): string => `/_matrix/client/v3/presence/${encodeURIComponent(userId)}/status`;

async function putPresence(session: TestSession, body: JsonObject) {
	return requestJson("PUT", presencePath(session.userId), {
		token: session.accessToken,
		body
	});
};

async function getPresence(viewer: TestSession, userId: string): Promise<JsonObject> {
	const result = await requestJson("GET", presencePath(userId), {
		token: viewer.accessToken
	});

	if (result.status !== 200) throw new Error(`Presence lookup failed (${result.status}): ${JSON.stringify(result.body)}`);

	return result.body;
};

async function setupRoom(creator: TestSession, member: TestSession): Promise<string> {
	const roomId = await createRoom(creator, {
		name: "Presence room"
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

async function setTyping(session: TestSession, roomId: string, typing: boolean): Promise<void> {
	const result = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(session.userId)}`, {
		token: session.accessToken,
		body: {
			typing,
			timeout: 1000
		}
	});

	assert.equal(result.status, 200, JSON.stringify(result.body));
};

test("FLow presence fields are validated, stored, synced and cleared", async () => {
	const alice = await registerUser("presence-viewer");
	const bob = await registerUser("presence-owner");
	await setupRoom(alice, bob);

	const dnd = await putPresence(bob, {
		presence: "online",
		status_msg: "Heads down",
		"fr.wixonic.flow.status": "dnd",
		"fr.wixonic.flow.afk": false
	});
	assert.equal(dnd.status, 200, JSON.stringify(dnd.body));

	const status = await getPresence(alice, bob.userId);
	assert.equal(status.presence, "online");
	assert.equal(status.status_msg, "Heads down");
	assert.equal(status["fr.wixonic.flow.status"], "dnd");
	assert.equal(status["fr.wixonic.flow.afk"], undefined);

	const synced = await sync(alice);
	const bobEvent = synced.presence.events.find((event: JsonObject) => event.sender === bob.userId);
	assert.ok(bobEvent, "the co-member should receive Bob's presence");
	assert.equal(bobEvent.content.presence, "online");
	assert.equal(bobEvent.content["fr.wixonic.flow.status"], "dnd");

	// A standard Matrix client that omits the FLow fields must not wipe
	// the chosen FLow status.
	const minimal = await putPresence(bob, {
		presence: "online",
		status_msg: "Heads down"
	});
	assert.equal(minimal.status, 200, JSON.stringify(minimal.body));
	assert.equal((await getPresence(alice, bob.userId))["fr.wixonic.flow.status"], "dnd");

	// Explicit null clears the FLow status (used by Invisible and reset).
	const cleared = await putPresence(bob, {
		presence: "offline",
		"fr.wixonic.flow.status": null,
		"fr.wixonic.flow.afk": false
	});
	assert.equal(cleared.status, 200, JSON.stringify(cleared.body));

	const offline = await getPresence(alice, bob.userId);
	assert.equal(offline.presence, "offline");
	assert.equal("fr.wixonic.flow.status" in offline, false);
	assert.equal("fr.wixonic.flow.afk" in offline, false);

	const resynced = await sync(alice);
	const clearedEvent = resynced.presence.events.find((event: JsonObject) => event.sender === bob.userId);
	assert.ok(clearedEvent);
	assert.equal(clearedEvent.content.presence, "offline");
	assert.equal("fr.wixonic.flow.status" in clearedEvent.content, false);

	const badStatus = await putPresence(bob, {
		presence: "online",
		"fr.wixonic.flow.status": "invisible"
	});
	assertError(badStatus, 400, "M_INVALID_PARAM");

	const badAfk = await putPresence(bob, {
		presence: "online",
		"fr.wixonic.flow.afk": "yes"
	});
	assertError(badAfk, 400, "M_INVALID_PARAM");
});

test("AFK and Idle presence survive activity without breaking Invisible", async () => {
	const alice = await registerUser("presence-activity-viewer");
	const bob = await registerUser("presence-activity-owner");
	const roomId = await setupRoom(alice, bob);

	// AFK + DND: point is unavailable, FLow status stays dnd, afk flag is set.
	const afk = await putPresence(bob, {
		presence: "unavailable",
		"fr.wixonic.flow.status": "dnd",
		"fr.wixonic.flow.afk": true
	});
	assert.equal(afk.status, 200, JSON.stringify(afk.body));

	let status = await getPresence(alice, bob.userId);
	assert.equal(status.presence, "unavailable");
	assert.equal(status["fr.wixonic.flow.status"], "dnd");
	assert.equal(status["fr.wixonic.flow.afk"], true);

	// Activity clears AFK and moves the Matrix state back online while
	// keeping the chosen DND status.
	await setTyping(bob, roomId, true);
	status = await getPresence(alice, bob.userId);
	assert.equal(status.presence, "online");
	assert.equal(status["fr.wixonic.flow.status"], "dnd");
	assert.equal(status["fr.wixonic.flow.afk"], undefined);

	// Manual Idle stays unavailable through activity.
	const idle = await putPresence(bob, {
		presence: "unavailable",
		"fr.wixonic.flow.status": "idle",
		"fr.wixonic.flow.afk": false
	});
	assert.equal(idle.status, 200, JSON.stringify(idle.body));
	await setTyping(bob, roomId, false);
	status = await getPresence(alice, bob.userId);
	assert.equal(status.presence, "unavailable");
	assert.equal(status["fr.wixonic.flow.status"], "idle");

	// Offline (how Invisible is declared) is not flipped back online by
	// typing/receipt activity.
	const invisible = await putPresence(bob, {
		presence: "offline",
		"fr.wixonic.flow.status": null,
		"fr.wixonic.flow.afk": false
	});
	assert.equal(invisible.status, 200, JSON.stringify(invisible.body));
	await setTyping(bob, roomId, true);
	status = await getPresence(alice, bob.userId);
	assert.equal(status.presence, "offline");
	assert.equal("fr.wixonic.flow.status" in status, false);
});

test("logging in preserves the chosen FLow status set before logout", async () => {
	const viewer = await registerUser("presence-login-viewer");
	const owner = await registerUser("presence-login-owner");

	const dnd = await putPresence(owner, {
		presence: "online",
		"fr.wixonic.flow.status": "dnd",
		"fr.wixonic.flow.afk": false
	});
	assert.equal(dnd.status, 200, JSON.stringify(dnd.body));

	const logout = await requestJson("POST", "/_matrix/client/v3/logout", {
		token: owner.accessToken,
		body: {}
	});
	assert.equal(logout.status, 200);

	const offline = await getPresence(viewer, owner.userId);
	assert.equal(offline.presence, "offline");
	assert.equal(offline["fr.wixonic.flow.status"], "dnd");

	const relogged = await loginUser(owner.userId, owner.password);
	const online = await getPresence(viewer, owner.userId);
	assert.equal(online.presence, "online");
	assert.equal(online["fr.wixonic.flow.status"], "dnd");

	// Sanity: the new access token works and still sees the preserved status.
	const self = await requestJson("GET", presencePath(relogged.userId), {
		token: relogged.accessToken
	});
	assert.equal(self.status, 200);
	assert.equal(self.body["fr.wixonic.flow.status"], "dnd");
});

test("sync defaults do not wipe FLow presence fields", async () => {
	const viewer = await registerUser("presence-sync-viewer");
	const owner = await registerUser("presence-sync-owner");

	const afk = await putPresence(owner, {
		presence: "unavailable",
		"fr.wixonic.flow.status": "dnd",
		"fr.wixonic.flow.afk": true
	});
	assert.equal(afk.status, 200, JSON.stringify(afk.body));

	// Sliding sync without set_presence must leave AFK/DND intact.
	const sliding = await requestJson("POST", "/_matrix/client/v4/sync", {
		token: owner.accessToken,
		body: {
			timeout: 0
		}
	});
	assert.equal(sliding.status, 200, JSON.stringify(sliding.body));

	let status = await getPresence(viewer, owner.userId);
	assert.equal(status.presence, "unavailable");
	assert.equal(status["fr.wixonic.flow.status"], "dnd");
	assert.equal(status["fr.wixonic.flow.afk"], true);

	// Explicit set_presence updates the Matrix base state but keeps the
	// chosen FLow status.
	const synced = await sync(owner, "?set_presence=online");
	assert.ok(synced.presence);

	status = await getPresence(viewer, owner.userId);
	assert.equal(status.presence, "online");
	assert.equal(status["fr.wixonic.flow.status"], "dnd");
	assert.equal(status["fr.wixonic.flow.afk"], undefined);
});
