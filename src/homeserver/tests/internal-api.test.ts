// @ts-nocheck
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { after, test } from "node:test";

import { HttpMatrixProvisioner } from "../../id/provisioner.ts";
import { InternalClient } from "../../discord/lib/internal.ts";
import { closeHomeserver, createRoom, registerUser, requestJson } from "./helpers.ts";

const { InternalApi } = await import("../lib/internal-api.ts");

const secret = "test-internal-secret";
await InternalApi.start({ secret, killSwitch: false, port: 0 });

after(async () => {
	await InternalApi.stop();
	await closeHomeserver();
});

const baseUrl = (): string => `http://127.0.0.1:${InternalApi.port}`;

test("shared internal client is compatible with bridge and identity provisioning", async () => {
	const provisioner = new HttpMatrixProvisioner({ baseUrl: baseUrl(), secret });
	await provisioner.ensureLocalUser({ localpart: "identityclient", displayName: "Identity Client" });
	const profile = await requestJson("GET", "/_matrix/client/v3/profile/%40identityclient%3Aflow.test");
	assert.equal(profile.status, 200);
	assert.equal(profile.body.displayname, "Identity Client");

	const client = new InternalClient(baseUrl(), secret);
	assert.equal(await client.health(), true);
	const ghost = await client.ensureGhost("55555555555", "Shared Client", null);
	assert.equal(ghost, "@_discord_55555555555:flow.test");
	const media = await client.uploadMedia(Buffer.from("shared client"), "shared.txt", "text/plain", ghost);
	assert.match(media.contentUri, /^mxc:\/\/flow\.test\//);
});

test("FLow ID provisioning refuses a pre-existing password account with 409 and never renames it", async () => {
	const provisioner = new HttpMatrixProvisioner({ baseUrl: baseUrl(), secret });
	const victim = await registerUser("provisionvictim");

	await assert.rejects(
		provisioner.ensureLocalUser({ localpart: victim.localpart, displayName: "Attacker Name" }),
		(error: any) => error?.status === 409
	);

	const profile = await requestJson("GET", `/_matrix/client/v3/profile/${encodeURIComponent(victim.userId)}`);
	assert.equal(profile.status, 200);
	assert.notEqual(profile.body.displayname, "Attacker Name");

	// A passwordless account created by FLow ID itself stays provisionable and renameable (retries, profile sync).
	const fresh = await provisioner.ensureLocalUser({ localpart: "provisionfresh", displayName: "Fresh One" });
	assert.equal(fresh.created, true);
	const again = await provisioner.ensureLocalUser({ localpart: "provisionfresh", displayName: "Fresh Two" });
	assert.equal(again.created, false);
	const renamed = await requestJson("GET", "/_matrix/client/v3/profile/%40provisionfresh%3Aflow.test");
	assert.equal(renamed.body.displayname, "Fresh Two");
});

async function signedFetch(pathname: string, init: RequestInit = {}, bodyHashOverride?: Buffer): Promise<Response> {
	const body = init.body !== undefined ? Buffer.from(init.body as string) : Buffer.alloc(0);
	const timestamp = String(Date.now());
	const nonce = randomUUID();
	const bodyHash = createHash("sha256").update(bodyHashOverride ?? body).digest("hex");
	const signedPath = pathname;
	const signature = createHmac("sha256", secret).update(`${init.method ?? "GET"}\n${signedPath}\n${timestamp}\n${nonce}\n${bodyHash}`).digest("hex");

	return fetch(`${baseUrl()}${pathname}`, {
		...init,
		headers: {
			...(init.headers as Record<string, string> | undefined),
			"x-flow-timestamp": timestamp,
			"x-flow-nonce": nonce,
			"x-flow-signature": signature
		}
	});
}

async function postJson(pathname: string, payload: unknown): Promise<{ status: number; body: any }> {
	const response = await signedFetch(pathname, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload)
	});
	return { status: response.status, body: await response.json() };
}

test("internal API provisions system/ghost users and mirrors a message", async () => {
	const health = await fetch(`${baseUrl()}/internal/health`);
	assert.equal(health.status, 200);
	assert.deepEqual(await health.json(), { ok: true, killSwitch: false });

	const session = await registerUser("internal");
	const roomId = await createRoom(session, { name: "Mirror test" });

	const system = await postJson("/internal/users", { localpart: "system", kind: "bot", display_name: "FLow Bridge" });
	assert.equal(system.status, 200, JSON.stringify(system.body));
	assert.equal(system.body.user_id, "@system:flow.test");

	const ghost = await postJson("/internal/users", { localpart: "_discord_123456789", kind: "ghost", display_name: "Discord User" });
	assert.equal(ghost.status, 200, JSON.stringify(ghost.body));
	assert.equal(ghost.body.user_id, "@_discord_123456789:flow.test");

	const info = await (async () => {
		const response = await signedFetch(`/internal/rooms/${encodeURIComponent(roomId)}/info?user_id=${encodeURIComponent(session.userId)}`, { method: "GET" });
		return { status: response.status, body: await response.json() };
	})();
	assert.equal(info.status, 200, JSON.stringify(info.body));
	assert.equal(info.body.encrypted, false);
	assert.equal(info.body.power_level, 100);
	assert.equal(info.body.membership, "join");

	const sent = await (async () => {
		const response = await signedFetch(`/internal/rooms/${encodeURIComponent(roomId)}/send/m.room.message/txn-1`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				user_id: ghost.body.user_id,
				content: { msgtype: "m.text", body: "hello from discord", "fr.wixonic.bridge.origin": "discord" }
			})
		});
		return { status: response.status, body: await response.json() };
	})();
	assert.equal(sent.status, 200, JSON.stringify(sent.body));
	assert.ok(sent.body.event_id);

	// Idempotency: same transaction returns the same event.
	const resent = await (async () => {
		const response = await signedFetch(`/internal/rooms/${encodeURIComponent(roomId)}/send/m.room.message/txn-1`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ user_id: ghost.body.user_id, content: { msgtype: "m.text", body: "hello from discord" } })
		});
		return { status: response.status, body: await response.json() };
	})();
	assert.equal(resent.body.event_id, sent.body.event_id);

	const redacted = await (async () => {
		const response = await signedFetch(`/internal/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(sent.body.event_id)}/txn-redact-1`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ user_id: "@system:flow.test", reason: "Deleted on Discord" })
		});
		return { status: response.status, body: await response.json() };
	})();
	assert.equal(redacted.status, 200, JSON.stringify(redacted.body));

	// The ghost is now a joined member (auto-joined on send).
	const memberSync = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/joined_members`, { token: session.accessToken });
	assert.equal(memberSync.status, 200);
	assert.ok(memberSync.body.joined[ghost.body.user_id], "ghost should be joined");

	// Changing the ghost profile must refresh its existing membership event,
	// otherwise clients keep rendering the old (or missing) avatar.
	const avatarUrl = "mxc://flow.test/ghost-avatar-updated";
	const updatedGhost = await postJson("/internal/users", {
		localpart: "_discord_123456789",
		kind: "ghost",
		display_name: "Discord User Updated",
		avatar_url: avatarUrl
	});
	assert.equal(updatedGhost.status, 200, JSON.stringify(updatedGhost.body));

	const ghostMember = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.member/${encodeURIComponent(ghost.body.user_id)}`, {
		token: session.accessToken
	});
	assert.equal(ghostMember.status, 200, JSON.stringify(ghostMember.body));
	assert.equal(ghostMember.body.avatar_url, avatarUrl);
	assert.equal(ghostMember.body.displayname, "Discord User Updated");

	// Same propagation for a regular user's profile endpoints.
	const userAvatar = "mxc://flow.test/user-avatar-updated";
	const setAvatar = await requestJson("PUT", `/_matrix/client/v3/profile/${encodeURIComponent(session.userId)}/avatar_url`, {
		token: session.accessToken,
		body: { avatar_url: userAvatar }
	});
	assert.equal(setAvatar.status, 200, JSON.stringify(setAvatar.body));

	const setDisplayName = await requestJson("PUT", `/_matrix/client/v3/profile/${encodeURIComponent(session.userId)}/displayname`, {
		token: session.accessToken,
		body: { displayname: "Updated Name" }
	});
	assert.equal(setDisplayName.status, 200, JSON.stringify(setDisplayName.body));

	const userMember = await requestJson("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.member/${encodeURIComponent(session.userId)}`, {
		token: session.accessToken
	});
	assert.equal(userMember.status, 200, JSON.stringify(userMember.body));
	assert.equal(userMember.body.avatar_url, userAvatar);
	assert.equal(userMember.body.displayname, "Updated Name");
});

test("internal API rejects bad signatures and human impersonation", async () => {
	const session = await registerUser("internalbad");
	const roomId = await createRoom(session, {});

	const unsigned = await fetch(`${baseUrl()}/internal/users`, { method: "POST", body: "{}" });
	assert.equal(unsigned.status, 401);

	const bad = await signedFetch(`/internal/rooms/${encodeURIComponent(roomId)}/send/m.room.message/txn-x`, {
		method: "PUT",
		headers: { "content-type": "application/json", "x-flow-signature": "deadbeef" },
		body: JSON.stringify({ user_id: session.userId, content: { msgtype: "m.text", body: "nope" } })
	});
	// signedFetch overwrote our bad signature header with a valid one for a human user:
	// impersonating a human must still be refused.
	assert.equal(bad.status, 403);

	const humanProvision = await postJson("/internal/users", { localpart: "mallory", kind: "human" });
	assert.equal(humanProvision.status, 403);
});

test("internal API uploads media for a ghost", async () => {
	const ghostId = "@_discord_123456789:flow.test";
	const pathname = `/internal/media?filename=${encodeURIComponent("hello.txt")}&content_type=${encodeURIComponent("text/plain")}&uploader=${encodeURIComponent(ghostId)}`;
	const response = await signedFetch(pathname, {
		method: "POST",
		headers: { "content-type": "text/plain" },
		body: "hello media"
	});
	assert.equal(response.status, 200, await response.clone().text().catch(() => ""));
	const body = await response.json();
	assert.match(body.content_uri, /^mxc:\/\/flow\.test\//);

	// A signature over different bytes than the uploaded body is refused and stores nothing.
	const tampered = await signedFetch(pathname, {
		method: "POST",
		headers: { "content-type": "text/plain" },
		body: "hello media"
	}, Buffer.from("tampered body"));
	assert.equal(tampered.status, 401);
});

test("internal API sets ghost presence and refuses humans", async () => {
	const session = await registerUser("internalpresence");
	const ghostId = "@_discord_123456789:flow.test";
	const putPresence = async (userId: string, body: { presence: string; status_msg?: string | null; "fr.wixonic.flow.status"?: string | null }) => signedFetch(`/internal/users/${encodeURIComponent(userId)}/presence`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body)
	});

	const online = await putPresence(ghostId, { presence: "online", status_msg: "On Discord" });
	assert.equal(online.status, 200);
	assert.deepEqual(await online.json(), { user_id: ghostId, presence: "online" });

	const status = await requestJson("GET", `/_matrix/client/v3/presence/${encodeURIComponent(ghostId)}/status`, { token: session.accessToken });
	assert.equal(status.status, 200);
	assert.equal(status.body.presence, "online");
	assert.equal(status.body.status_msg, "On Discord");
	assert.equal(status.body.currently_active, true);

	// Discord DND and Idle both map to Matrix `unavailable`; the FLow
	// status field is what keeps them distinct for FLow clients.
	const dnd = await putPresence(ghostId, { presence: "unavailable", status_msg: "Do not disturb", "fr.wixonic.flow.status": "dnd" });
	assert.equal(dnd.status, 200);
	const dndStatus = await requestJson("GET", `/_matrix/client/v3/presence/${encodeURIComponent(ghostId)}/status`, { token: session.accessToken });
	assert.equal(dndStatus.body.presence, "unavailable");
	assert.equal(dndStatus.body["fr.wixonic.flow.status"], "dnd");

	const idle = await putPresence(ghostId, { presence: "unavailable", status_msg: "Idle", "fr.wixonic.flow.status": "idle" });
	assert.equal(idle.status, 200);
	const idleStatus = await requestJson("GET", `/_matrix/client/v3/presence/${encodeURIComponent(ghostId)}/status`, { token: session.accessToken });
	assert.equal(idleStatus.body.presence, "unavailable");
	assert.equal(idleStatus.body["fr.wixonic.flow.status"], "idle");

	const invalidFlowStatus = await putPresence(ghostId, { presence: "unavailable", "fr.wixonic.flow.status": "banana" });
	assert.equal(invalidFlowStatus.status, 400);

	// Omitting the field clears any previously stored FLow status.
	const backOnline = await putPresence(ghostId, { presence: "online", status_msg: "On Discord" });
	assert.equal(backOnline.status, 200);
	const clearedStatus = await requestJson("GET", `/_matrix/client/v3/presence/${encodeURIComponent(ghostId)}/status`, { token: session.accessToken });
	assert.equal(clearedStatus.body.presence, "online");
	assert.equal(clearedStatus.body["fr.wixonic.flow.status"], undefined);

	const human = await putPresence(session.userId, { presence: "online" });
	assert.equal(human.status, 403);

	const invalid = await putPresence(ghostId, { presence: "banana" });
	assert.equal(invalid.status, 400);

	const offline = await putPresence(ghostId, { presence: "offline" });
	assert.equal(offline.status, 200);
});

test("internal API refuses encrypted rooms", async () => {
	const session = await registerUser("internalenc");
	// Create an encrypted room through initial_state.
	const created = await requestJson("POST", "/_matrix/client/v3/createRoom", {
		token: session.accessToken,
		body: {
			initial_state: [
				{ type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } }
			]
		}
	});
	assert.equal(created.status, 200, JSON.stringify(created.body));
	const roomId = created.body.room_id as string;

	const response = await signedFetch(`/internal/rooms/${encodeURIComponent(roomId)}/send/m.room.message/txn-enc`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ user_id: "@_discord_123456789:flow.test", content: { msgtype: "m.text", body: "secret" } })
	});
	assert.equal(response.status, 403);
});
