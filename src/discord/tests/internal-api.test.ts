import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

// The homeserver configuration and database are singletons created at
// import time, so the environment must be in place before importing them.
const storageDirectory = mkdtempSync(path.join(tmpdir(), "flow-internal-api-"));
process.env.FLOW_STORAGE_DIRECTORY = storageDirectory;
process.env.FLOW_INTERNAL_SECRET = "test-secret-for-internal-api";
process.env.FLOW_SECRETS_FILE = path.join(storageDirectory, "no-secrets.json");
delete process.env.FLOW_INTERNAL_KILL_SWITCH;

const { createInternalHeaders } = await import("../../shared/internal-auth.ts");
const { createLogger } = await import("../../shared/logger.ts");
const { Server } = await import("../../homeserver/components/server.ts");
const { User } = await import("../../homeserver/components/user.ts");

const SECRET = "test-secret-for-internal-api";
const logger = createLogger({ displayDate: false, displayLevel: false });
const server = new Server(logger);

const call = async (
	method: string,
	pathname: string,
	body?: Record<string, unknown>,
	options: { secret?: string; sign?: boolean; nonce?: string; timestamp?: number } = {}
): Promise<{ status: number; json: Record<string, unknown> }> => {
	const rawBody = body === undefined ? "" : JSON.stringify(body);
	const headers: Record<string, string> = { "content-type": "application/json" };

	if (options.sign !== false) {
		const signed = createInternalHeaders(options.secret ?? SECRET, method, pathname, rawBody);
		Object.assign(headers, signed);
		if (options.nonce !== undefined) headers["x-flow-internal-nonce"] = options.nonce;
		if (options.timestamp !== undefined) headers["x-flow-internal-timestamp"] = String(options.timestamp);
	}

	const response = await server.handle(logger, new Request(`http://localhost${pathname}`, {
		method,
		headers,
		body: rawBody === "" ? undefined : rawBody
	}));

	return {
		status: response.status,
		json: await response.json() as Record<string, unknown>
	};
};

let mirroredRoomId = "";

describe("internal API", () => {
	test("provisions bots and ghosts idempotently, rejects humans and ghost passwords", async () => {
		const bot = await call("POST", "/_internal/users", {
			localpart: "flow_bridge",
			kind: "bot",
			displayname: "FLow Bridge",
			password: "bridge-password-123"
		});
		assert.equal(bot.status, 200);
		assert.deepEqual(bot.json, { user_id: "@flow_bridge:flow.wixonic.fr", created: true });

		const botAgain = await call("POST", "/_internal/users", {
			localpart: "flow_bridge",
			kind: "bot",
			displayname: "FLow Bridge"
		});
		assert.equal(botAgain.json.created, false);

		const ghost = await call("POST", "/_internal/users", {
			localpart: "_discord_123",
			kind: "ghost",
			displayname: "Mara"
		});
		assert.equal(ghost.status, 200);
		assert.deepEqual(ghost.json, { user_id: "@_discord_123:flow.wixonic.fr", created: true });

		const kindMismatch = await call("POST", "/_internal/users", { localpart: "_discord_123", kind: "bot", password: "bridge-password-123" });
		assert.equal(kindMismatch.status, 400);

		const ghostPassword = await call("POST", "/_internal/users", { localpart: "_discord_124", kind: "ghost", password: "bridge-password-123" });
		assert.equal(ghostPassword.status, 400);

		const human = await call("POST", "/_internal/users", { localpart: "alice", kind: "human" });
		assert.equal(human.status, 403);

		const wrongNamespace = await call("POST", "/_internal/users", { localpart: "mara", kind: "ghost" });
		assert.equal(wrongNamespace.status, 400);
	});

	test("rejects bad signatures, replays, skew and a missing secret", async () => {
		const badSecret = await call("POST", "/_internal/users", { localpart: "_discord_200", kind: "ghost" }, { secret: "wrong-secret-wrong-secret" });
		assert.equal(badSecret.status, 401);

		const unsigned = await call("POST", "/_internal/users", { localpart: "_discord_201", kind: "ghost" }, { sign: false });
		assert.equal(unsigned.status, 401);

		const skewed = await call("POST", "/_internal/users", { localpart: "_discord_202", kind: "ghost" }, { timestamp: Date.now() - 120_000 });
		assert.equal(skewed.status, 401);

		// Replay: build one valid request, send it twice verbatim.
		const body = { localpart: "_discord_203", kind: "ghost" };
		const rawBody = JSON.stringify(body);
		const headers = { "content-type": "application/json", ...createInternalHeaders(SECRET, "POST", "/_internal/users", rawBody) };
		const replayRequest = () => server.handle(logger, new Request("http://localhost/_internal/users", { method: "POST", headers, body: rawBody }));
		const first = await replayRequest();
		assert.equal(first.status, 200);
		const second = await replayRequest();
		assert.equal(second.status, 401);
		assert.equal((await second.json() as Record<string, unknown>).reason, "nonce-replay");

		const previousSecret = process.env.FLOW_INTERNAL_SECRET;
		delete process.env.FLOW_INTERNAL_SECRET;

		try {
			const disabled = await call("POST", "/_internal/users", { localpart: "_discord_204", kind: "ghost" });
			assert.equal(disabled.status, 403);
			assert.equal(disabled.json.reason, "disabled");
		} finally {
			process.env.FLOW_INTERNAL_SECRET = previousSecret;
		}
	});

	test("creates rooms, joins ghosts and sends idempotently as them", async () => {
		const botUserId = "@flow_bridge:flow.wixonic.fr";
		const ghostUserId = "@_discord_123:flow.wixonic.fr";

		const room = await call("POST", "/_internal/rooms", {
			creator_identifier: botUserId,
			alias_localpart: "discord-999",
			name: "general",
			visibility: "public"
		});
		assert.equal(room.status, 200);
		assert.equal(room.json.created, true);
		const roomId = room.json.room_id as string;
		mirroredRoomId = roomId;
		assert.match(roomId, /^!/);

		const roomAgain = await call("POST", "/_internal/rooms", {
			creator_identifier: botUserId,
			alias_localpart: "discord-999",
			name: "general"
		});
		assert.deepEqual(roomAgain.json, { room_id: roomId, created: false });

		const humanCreator = await call("POST", "/_internal/rooms", {
			creator_identifier: ghostUserId,
			alias_localpart: "discord-1000"
		});
		assert.equal(humanCreator.status, 403);

		// Sending before joining is rejected.
		const earlySend = await call("PUT", `/_internal/rooms/${encodeURIComponent(roomId)}/send/m.room.message/txn-early`, {
			sender: ghostUserId,
			content: { msgtype: "m.text", body: "too early" }
		});
		assert.equal(earlySend.status, 403);

		const join = await call("POST", `/_internal/rooms/${encodeURIComponent(roomId)}/join`, { user_id: ghostUserId });
		assert.equal(join.status, 200);
		assert.equal(join.json.joined, true);

		const joinAgain = await call("POST", `/_internal/rooms/${encodeURIComponent(roomId)}/join`, { user_id: ghostUserId });
		assert.equal(joinAgain.json.joined, false);

		const send = await call("PUT", `/_internal/rooms/${encodeURIComponent(roomId)}/send/m.room.message/discord-42`, {
			sender: ghostUserId,
			content: { msgtype: "m.text", body: "hello from Discord" }
		});
		assert.equal(send.status, 200);
		assert.match(send.json.event_id as string, /^\$/);

		const sendAgain = await call("PUT", `/_internal/rooms/${encodeURIComponent(roomId)}/send/m.room.message/discord-42`, {
			sender: ghostUserId,
			content: { msgtype: "m.text", body: "hello from Discord" }
		});
		assert.equal(sendAgain.json.event_id, send.json.event_id);

		// Ghosts cannot send state events; humans cannot send at all.
		const ghostState = await call("PUT", `/_internal/rooms/${encodeURIComponent(roomId)}/send/m.room.topic/txn-topic`, {
			sender: ghostUserId,
			state_key: "",
			content: { topic: "spoofed" }
		});
		assert.equal(ghostState.status, 403);

		User.create({ localpart: "alice", passwordHash: null });
		const humanSend = await call("PUT", `/_internal/rooms/${encodeURIComponent(roomId)}/send/m.room.message/txn-human`, {
			sender: "@alice:flow.wixonic.fr",
			content: { msgtype: "m.text", body: "i am not a ghost" }
		});
		assert.equal(humanSend.status, 403);

		// The bot can set state (space children, names, topics).
		const topic = await call("PUT", `/_internal/rooms/${encodeURIComponent(roomId)}/send/m.room.topic/txn-topic-bot`, {
			sender: botUserId,
			state_key: "",
			content: { topic: "Mirrored from Discord" }
		});
		assert.equal(topic.status, 200);

		// A ghost may redact its own mirrored message (Discord deletion).
		const redact = await call("PUT", `/_internal/rooms/${encodeURIComponent(roomId)}/send/m.room.redaction/discord-42-del`, {
			sender: ghostUserId,
			redacts: send.json.event_id,
			content: { reason: "Deleted on Discord" }
		});
		assert.equal(redact.status, 200);
	});

	test("kill switch freezes writes but health keeps answering", async () => {
		process.env.FLOW_INTERNAL_KILL_SWITCH = "1";

		try {
			const health = await call("GET", "/_internal/health");
			assert.equal(health.status, 200);
			assert.deepEqual(health.json, { enabled: true, kill_switch: true });

			const frozen = await call("PUT", `/_internal/rooms/${encodeURIComponent(mirroredRoomId)}/send/m.room.message/txn-frozen`, {
				sender: "@_discord_123:flow.wixonic.fr",
				content: { msgtype: "m.text", body: "frozen" }
			});
			assert.equal(frozen.status, 503);
			assert.equal(frozen.json.reason, "kill-switch");
		} finally {
			delete process.env.FLOW_INTERNAL_KILL_SWITCH;
		}

		// The kill switch can also come from the secrets file (no restart).
		writeFileSync(process.env.FLOW_SECRETS_FILE ?? "", JSON.stringify({
			internal: { secret: "test-secret-for-internal-api", killSwitch: true }
		}));

		try {
			const health = await call("GET", "/_internal/health");
			assert.equal(health.json.kill_switch, true);
		} finally {
			writeFileSync(process.env.FLOW_SECRETS_FILE ?? "", JSON.stringify({ internal: { killSwitch: false } }));
		}
	});

	test("profiles update, ghosts cannot log in, deactivation blocks sending", async () => {
		const ghostUserId = "@_discord_123:flow.wixonic.fr";
		const profilePath = `/_internal/users/${encodeURIComponent(ghostUserId)}/profile`;

		const profile = await call("PUT", profilePath, { displayname: "Mara (Discord)" });
		assert.equal(profile.status, 200);

		const updated = User.find(ghostUserId);
		assert.equal(updated?.displayName, "Mara (Discord)");

		const missing = await call("PUT", `/_internal/users/${encodeURIComponent("@nobody:flow.wixonic.fr")}/profile`, { displayname: "Nobody" });
		assert.equal(missing.status, 404);

		// Ghosts must never be able to authenticate, even before deactivation.
		const login = await server.handle(logger, new Request("http://localhost/_matrix/client/v3/login", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "m.login.password",
				identifier: { type: "m.id.user", user: ghostUserId },
				password: "whatever-password"
			})
		}));
		assert.equal(login.status, 403);

		const deactivate = await call("POST", "/_internal/deactivate", { user_id: ghostUserId });
		assert.equal(deactivate.status, 200);

		const deactivatedSend = await call("PUT", `/_internal/rooms/${encodeURIComponent(mirroredRoomId)}/send/m.room.message/txn-after`, {
			sender: ghostUserId,
			content: { msgtype: "m.text", body: "still here?" }
		});
		assert.equal(deactivatedSend.status, 403);
	});
});
