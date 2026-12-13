import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";

const storageDirectory = mkdtempSync(path.join(tmpdir(), "flow-homeserver-test-"));
process.env.FLOW_STORAGE_DIRECTORY = storageDirectory;
process.env.FLOW_REGISTRATION_ENABLED = "true";
delete process.env.FLOW_INTERNAL_SECRET;

const { canonicalJson } = await import("../../shared/canonical-json.ts");
const { createLogger } = await import("../../shared/logger.ts");
const { database } = await import("../lib/database.ts");
const { hashPassword } = await import("../lib/password.ts");
const { Encryption } = await import("../components/encryption.ts");
const { Event } = await import("../components/event.ts");
const { Room } = await import("../components/room.ts");
const { Server } = await import("../components/server.ts");
const { User } = await import("../components/user.ts");

const logger = createLogger({ displayDate: false, displayLevel: false });
const server = new Server(logger);

const call = async (
	method: string,
	pathname: string,
	body?: Record<string, unknown>,
	accessToken?: string
): Promise<{ status: number; json: Record<string, unknown> }> => {
	const headers: Record<string, string> = {};

	if (body !== undefined) headers["content-type"] = "application/json";
	if (accessToken !== undefined) headers["authorization"] = `Bearer ${accessToken}`;

	const response = await server.handle(logger, new Request(`http://localhost${pathname}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body)
	}));

	return {
		status: response.status,
		json: await response.json() as Record<string, unknown>
	};
};

const expectedRefHash = (redactedEvent: Record<string, unknown>): string => {
	return `$${createHash("sha256").update(canonicalJson(redactedEvent), "utf8").digest("base64url")}`;
};

after(() => {
	database.close();
	rmSync(storageDirectory, { recursive: true, force: true });
});

describe("homeserver", () => {
	test("computes Matrix spec reference hashes for room v10 and v11 events", () => {
		const createBase = {
			type: "m.room.create",
			room_id: "!abc:matrix.org",
			sender: "@alice:matrix.org",
			state_key: "",
			origin_server_ts: 1700000000000,
			depth: 1,
			prev_events: [],
			auth_events: []
		};

		// In room v10, m.room.create redaction keeps only content.creator.
		const createV10 = {
			...createBase,
			content: { creator: "@alice:matrix.org", room_version: "10", type: "m.space" }
		};
		assert.equal(
			Event.computeReferenceHash(createV10, "10"),
			expectedRefHash({ ...createBase, content: { creator: "@alice:matrix.org" } })
		);

		// In room v11, m.room.create redaction keeps all content keys.
		const createV11 = {
			...createBase,
			content: { room_version: "11", type: "m.space" }
		};
		assert.equal(
			Event.computeReferenceHash(createV11, "11"),
			expectedRefHash(createV11)
		);

		// In room v10, m.room.power_levels strips notifications; in v11 it keeps it.
		const powerBase = {
			type: "m.room.power_levels",
			room_id: "!abc:matrix.org",
			sender: "@alice:matrix.org",
			state_key: "",
			origin_server_ts: 1700000001000,
			depth: 2,
			prev_events: ["$prev"],
			auth_events: ["$create"],
			content: {
				users: { "@alice:matrix.org": 100, "@muted:matrix.org": -1 },
				notifications: { room: 50 }
			}
		};
		assert.equal(
			Event.computeReferenceHash(powerBase, "10"),
			expectedRefHash({
				...powerBase,
				content: { users: { "@alice:matrix.org": 100, "@muted:matrix.org": -1 } }
			})
		);
		assert.equal(
			Event.computeReferenceHash(powerBase, "11"),
			expectedRefHash(powerBase)
		);

		// Standard state events (e.g. m.room.name) strip all content in both v10 and v11.
		const nameEvent = {
			type: "m.room.name",
			room_id: "!abc:matrix.org",
			sender: "@alice:matrix.org",
			state_key: "",
			origin_server_ts: 1700000002000,
			depth: 3,
			prev_events: ["$prev"],
			auth_events: ["$create"],
			content: { name: "General" }
		};
		assert.equal(
			Event.computeReferenceHash(nameEvent, "10"),
			expectedRefHash({ ...nameEvent, content: {} })
		);
		assert.equal(
			Event.computeReferenceHash(nameEvent, "11"),
			expectedRefHash({ ...nameEvent, content: {} })
		);
	});

	test("supports negative power levels and non-contiguous event depths", () => {
		const alice = User.create({
			localpart: "alice_test",
			passwordHash: "unused",
			displayName: "Alice"
		});
		const room = Room.create({
			creatorIdentifier: alice.userIdentifier,
			visibility: "private",
			invite: [],
			initialState: [],
			creationContent: {},
			isDirect: false,
			powerLevelContentOverride: {
				users: {
					[alice.userIdentifier]: 100,
					"@muted:flow.wixonic.fr": -1
				}
			}
		});

		const latest = Event.getLatest(room.roomIdentifier);
		assert.ok(latest);

		const state = Event.state(room.roomIdentifier);
		const authEvents = [
			state.get(Event.stateIdentifier("m.room.create", ""))?.eventIdentifier,
			state.get(Event.stateIdentifier("m.room.power_levels", ""))?.eventIdentifier,
			state.get(Event.stateIdentifier("m.room.member", alice.userIdentifier))?.eventIdentifier
		].filter((id): id is string => id !== undefined);

		// Simulate a federated event whose depth jumps by > 1 over its prev_event.
		const eventBody: Record<string, unknown> = {
			room_id: room.roomIdentifier,
			sender: alice.userIdentifier,
			type: "m.room.message",
			content: { msgtype: "m.text", body: "hello" },
			origin_server_ts: Date.now(),
			depth: latest.depth + 3,
			prev_events: [latest.eventIdentifier],
			auth_events: authEvents
		};
		eventBody.hashes = { sha256: Event.computeContentHash(eventBody) };

		const ingested = Event.ingest(eventBody, { useAuthEvents: true });
		assert.equal(ingested.depth, latest.depth + 3);
	});

	test("protects user_signing_keys from other users and federation", async () => {
		const alicePass = "super-secret-password-1";
		const bobPass = "super-secret-password-2";

		User.create({ localpart: "keys_alice", passwordHash: await hashPassword(alicePass) });
		User.create({ localpart: "keys_bob", passwordHash: await hashPassword(bobPass) });

		const aliceLogin = await call("POST", "/_matrix/client/v3/login", {
			type: "m.login.password",
			identifier: { type: "m.id.user", user: "keys_alice" },
			password: alicePass
		});
		const bobLogin = await call("POST", "/_matrix/client/v3/login", {
			type: "m.login.password",
			identifier: { type: "m.id.user", user: "keys_bob" },
			password: bobPass
		});

		const aliceToken = aliceLogin.json.access_token as string;
		const bobToken = bobLogin.json.access_token as string;

		const upload = await call("POST", "/_matrix/client/v3/keys/device_signing/upload", {
			master_key: { keys: { "ed25519:m": "mk" } },
			self_signing_key: { keys: { "ed25519:s": "sk" } },
			user_signing_key: { keys: { "ed25519:u": "uk" } }
		}, aliceToken);
		assert.equal(upload.status, 200);

		const ownQuery = await call("POST", "/_matrix/client/v3/keys/query", {
			device_keys: { "@keys_alice:flow.wixonic.fr": [] }
		}, aliceToken);
		assert.ok("@keys_alice:flow.wixonic.fr" in (ownQuery.json.user_signing_keys as Record<string, unknown>));

		const otherQuery = await call("POST", "/_matrix/client/v3/keys/query", {
			device_keys: { "@keys_alice:flow.wixonic.fr": [] }
		}, bobToken);
		assert.equal(Object.keys(otherQuery.json.user_signing_keys as Record<string, unknown>).length, 0);

		const fedQuery = Encryption.queryDeviceKeys({ "@keys_alice:flow.wixonic.fr": [] });
		assert.equal(Object.keys(fedQuery.user_signing_keys as Record<string, unknown>).length, 0);
	});

	test("supports delete_devices with UIA and room v11 creation + redaction", async () => {
		const password = "device-delete-password";
		User.create({ localpart: "dev_user", passwordHash: await hashPassword(password) });

		const login1 = await call("POST", "/_matrix/client/v3/login", {
			type: "m.login.password",
			identifier: { type: "m.id.user", user: "dev_user" },
			password,
			device_id: "DEV1"
		});
		const login2 = await call("POST", "/_matrix/client/v3/login", {
			type: "m.login.password",
			identifier: { type: "m.id.user", user: "dev_user" },
			password,
			device_id: "DEV2"
		});
		const token1 = login1.json.access_token as string;
		const token2 = login2.json.access_token as string;

		const uiaChallenge = await call("POST", "/_matrix/client/v3/delete_devices", {
			devices: ["DEV2"]
		}, token1);
		assert.equal(uiaChallenge.status, 401);
		const session = uiaChallenge.json.session as string;

		const deleted = await call("POST", "/_matrix/client/v3/delete_devices", {
			devices: ["DEV2"],
			auth: {
				type: "m.login.password",
				identifier: { type: "m.id.user", user: "dev_user" },
				password,
				session
			}
		}, token1);
		assert.equal(deleted.status, 200);

		const whoami2 = await call("GET", "/_matrix/client/v3/account/whoami", undefined, token2);
		assert.equal(whoami2.status, 401);

		const createV11 = await call("POST", "/_matrix/client/v3/createRoom", {
			room_version: "11",
			name: "V11 Room"
		}, token1);
		assert.equal(createV11.status, 200);
		const roomId = createV11.json.room_id as string;

		const sent = await call("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/m.room.message/txn1`, {
			msgtype: "m.text",
			body: "secret"
		}, token1);
		assert.equal(sent.status, 200);
		const eventId = sent.json.event_id as string;

		const redacted = await call("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(eventId)}/txn2`, {
			reason: "cleanup"
		}, token1);
		assert.equal(redacted.status, 200);

		const fetched = await call("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}`, undefined, token1);
		assert.equal(fetched.status, 200);
		assert.deepEqual(fetched.json.content, {});
	});
});
