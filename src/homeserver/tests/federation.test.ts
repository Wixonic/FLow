import assert from "node:assert/strict";
import { after, test } from "node:test";

import type { Event as StoredEvent } from "../components/event.ts";

import {
	Event,
	Federation,
	FederationOutbox,
	Network,
	Signing,
	StateResolution,
	assertError,
	closeHomeserver,
	configuration,
	createRoom,
	registerUser,
	requestJson,
	type JsonObject
} from "./helpers.ts";

after(closeHomeserver);

function federationRequest(headers: Record<string, string> = {}): Request {
	return new Request(`https://${configuration.server.name}/_matrix/federation/v1/version`, {
		method: "GET",
		headers
	});
};

async function expectError(promise: Promise<unknown>, errcode: string): Promise<void> {
	await assert.rejects(promise, (error: any) => {
		assert.equal(error?.errcode, errcode);
		return true;
	});
};

test("public federation endpoints expose versions, keys and directory lookups", async () => {
	const version = await requestJson("GET", "/_matrix/federation/v1/version");
	assert.equal(version.status, 200);
	assert.deepEqual(version.body.server, {
		name: configuration.server.name,
		version: "FLow"
	});

	const keys = await requestJson("GET", "/_matrix/key/v2/server");
	assert.equal(keys.status, 200);
	assert.equal(keys.body.server_name, configuration.server.name);
	assert.equal(typeof keys.body.valid_until_ts, "number");
	assert.ok(keys.body.valid_until_ts > Date.now());

	const keyIdentifiers = Object.keys(keys.body.verify_keys);
	assert.equal(keyIdentifiers.length, 1);
	assert.match(keyIdentifiers[0]!, /^ed25519:/);
	assert.equal(typeof keys.body.verify_keys[keyIdentifiers[0]!].key, "string");
	assert.deepEqual(keys.body.old_verify_keys, {});
	assert.ok(keys.body.signatures[configuration.server.name][keyIdentifiers[0]!]);

	const keyQuery = await requestJson("POST", "/_matrix/key/v2/query", {
		body: {
			server_keys: {
				[configuration.server.name]: {}
			}
		}
	});
	assert.equal(keyQuery.status, 200);
	assert.equal(keyQuery.body.server_keys.length, 1);
	assert.equal(keyQuery.body.server_keys[0].server_name, configuration.server.name);

	const unknownKey = await requestJson("POST", "/_matrix/key/v2/query", {
		body: {
			server_keys: {
				[configuration.server.name]: {
					"ed25519:unknown": {}
				}
			}
		}
	});
	assert.equal(unknownKey.status, 200);
	assert.deepEqual(unknownKey.body.server_keys, []);

	const foreignServer = await requestJson("POST", "/_matrix/key/v2/query", {
		body: {
			server_keys: {
				"other.example": {}
			}
		}
	});
	assert.equal(foreignServer.status, 200);
	assert.deepEqual(foreignServer.body.server_keys, []);

	const missingBody = await requestJson("POST", "/_matrix/key/v2/query", {
		body: {}
	});
	assertError(missingBody, 400, "M_BAD_JSON");

	const invalidJson = await requestJson("POST", "/_matrix/key/v2/query", {
		headers: {
			"content-type": "text/plain"
		},
		rawBody: "not json"
	});
	assertError(invalidJson, 400, "M_NOT_JSON");

	const session = await registerUser("fed-directory");
	await createRoom(session, {
		room_alias_name: "fed-room",
		visibility: "public",
		preset: "public_chat"
	});

	const directory = await requestJson("GET", "/_matrix/federation/v1/query/directory?room_alias=%23fed-room:flow.test");
	assertError(directory, 401, "M_MISSING_TOKEN");

	const missingDirectory = await requestJson("GET", "/_matrix/federation/v1/query/directory?room_alias=%23missing:flow.test");
	assertError(missingDirectory, 401, "M_MISSING_TOKEN");
});

test("federation requests must carry X-Matrix authentication", async () => {
	await expectError(Federation.verifyRequest(federationRequest()), "M_MISSING_TOKEN");

	await expectError(Federation.verifyRequest(federationRequest({
		authorization: "Bearer something"
	})), "M_MISSING_TOKEN");

	await expectError(Federation.verifyRequest(federationRequest({
		authorization: "X-Matrix origin=\"remote.example\""
	})), "M_FORBIDDEN");

	await expectError(Federation.verifyRequest(federationRequest({
		authorization: "X-Matrix origin=\"remote.example\",destination=\"other.example\",key=\"ed25519:abc\",sig=\"invalid\""
	})), "M_FORBIDDEN");

	await expectError(Federation.verifyRequest(federationRequest({
		authorization: `X-Matrix origin="${configuration.server.name}",destination="${configuration.server.name}",key="ed25519:abc",sig="invalid"`
	})), "M_FORBIDDEN");

	await expectError(Federation.verifyRequest(federationRequest({
		authorization: "X-Matrix origin=\"bad name\",destination=\"flow.test\",key=\"ed25519:abc\",sig=\"invalid\""
	})), "M_INVALID_PARAM");

	const transaction = await requestJson("PUT", "/_matrix/federation/v1/send/transaction-1", {
		body: {
			origin: "remote.example",
			origin_server_ts: Date.now(),
			pdus: [],
			edus: []
		}
	});
	assertError(transaction, 401, "M_MISSING_TOKEN");

	const profile = await requestJson("GET", `/_matrix/federation/v1/query/profile?user_id=${encodeURIComponent("@nobody:flow.test")}`);
	assertError(profile, 401, "M_MISSING_TOKEN");
});

test("signed federation requests include the X-Matrix header", async () => {
	const originalFetch = globalThis.fetch;
	const seen: Array<{ url: string; method: string | undefined; headers: Headers; body: string | null }> = [];

	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		seen.push({
			url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
			method: init?.method,
			headers,
			body: typeof init?.body === "string" ? init.body : null
		});

		return Response.json({
			ok: true
		});
	}) as typeof fetch;

	try {
		const response = await Federation.requestRaw("localhost", "GET", "/_matrix/federation/v1/version?ping=1");
		assert.equal(response.status, 200);

		const request = seen[0];
		assert.ok(request);
		assert.equal(request.url, `http://localhost:${configuration.federation.port}/_matrix/federation/v1/version?ping=1`);
		assert.equal(request.method, "GET");
		const authorization = request.headers.get("authorization") ?? "";
		assert.match(authorization, /^X-Matrix /);
		assert.match(authorization, new RegExp(`origin="${configuration.server.name}"`));
		assert.match(authorization, /destination="localhost"/);
		assert.match(authorization, /key="ed25519:/);
		assert.match(authorization, /sig="[^"]+"/);

		await Federation.requestRaw("localhost", "POST", "/_matrix/federation/v1/send/1", {
			origin: configuration.server.name,
			pdus: []
		});
		const posted = seen[1];
		assert.ok(posted);
		assert.equal(posted.method, "POST");
		assert.equal(posted.headers.get("content-type"), "application/json");
		assert.deepEqual(JSON.parse(posted.body ?? "{}"), {
			origin: configuration.server.name,
			pdus: []
		});

		const parsed = await Federation.request<JsonObject>("localhost", "GET", "/_matrix/federation/v1/version");
		assert.deepEqual(parsed, {
			ok: true
		});
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("remote key discovery validates the answered server name", async () => {
	const originalFetch = globalThis.fetch;

	globalThis.fetch = (async () => Response.json({
		server_name: "someone-else.example",
		verify_keys: {},
		valid_until_ts: Date.now() + 60_000
	})) as typeof fetch;

	try {
		await expectError(Federation.getServerKeys("localhost", true), "M_FORBIDDEN");
	} finally {
		globalThis.fetch = originalFetch;
	}

	const base = Signing.serverKeysResponse();
	const baseKeys = base.verify_keys as Record<string, { key: string }>;
	const keyIdentifier = Object.keys(baseKeys)[0]!;
	const publicKey = baseKeys[keyIdentifier]!.key;

	globalThis.fetch = (async () => {
		const response: Record<string, unknown> = {
			server_name: "localhost",
			verify_keys: base.verify_keys,
			old_verify_keys: {},
			valid_until_ts: base.valid_until_ts
		};

		response.signatures = Signing.sign(response, "localhost");

		return Response.json(response);
	}) as typeof fetch;

	try {
		const keys = await Federation.getServerKeys("localhost", true);
		assert.ok(keys.verifyKeys.has(keyIdentifier));
		assert.equal(keys.verifyKeys.get(keyIdentifier)?.publicKey, publicKey);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test("server ACLs and blocked server lists gate federation destinations", async () => {
	const session = await registerUser("acl");
	const roomId = await createRoom(session);

	assert.equal(FederationOutbox.isDestinationAllowed(roomId, "allowed.example"), true);

	const setAcl = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.server_acl`, {
		token: session.accessToken,
		body: {
			allow: ["*"],
			deny: ["bad.example", "*.evil.example"],
			allow_ip_literals: false
		}
	});
	assert.equal(setAcl.status, 200);

	assert.equal(FederationOutbox.isDestinationAllowed(roomId, "allowed.example"), true);
	assert.equal(FederationOutbox.isDestinationAllowed(roomId, "bad.example"), false);
	assert.equal(FederationOutbox.isDestinationAllowed(roomId, "sub.evil.example"), false);
	assert.equal(FederationOutbox.isDestinationAllowed(roomId, "192.0.2.10"), false);

	const allowList = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.server_acl`, {
		token: session.accessToken,
		body: {
			allow: ["only.example"],
			deny: []
		}
	});
	assert.equal(allowList.status, 200);
	assert.equal(FederationOutbox.isDestinationAllowed(roomId, "only.example"), true);
	assert.equal(FederationOutbox.isDestinationAllowed(roomId, "other.example"), false);

	const denyAll = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/m.room.server_acl`, {
		token: session.accessToken,
		body: {
			allow: ["allowed.example"],
			deny: ["*"]
		}
	});
	assert.equal(denyAll.status, 200);
	assert.equal(FederationOutbox.isDestinationAllowed(roomId, "allowed.example"), false);
	assert.equal(FederationOutbox.isDestinationAllowed(roomId, "anything.example"), false);

	assert.equal(FederationOutbox.isBlockedServer("blocked.example"), false);
});

test("network helpers reject local and private targets", async () => {
	for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.0.1", "169.254.1.1", "0.0.0.0", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1"]) {
		assert.equal(Network.isPrivateAddress(address), true, `${address} should be private`);
	}

	for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) {
		assert.equal(Network.isPrivateAddress(address), false, `${address} should be public`);
	}

	for (const hostname of ["localhost", "app.localhost", "LOCALHOST"]) {
		assert.equal(Network.isLocalHostname(hostname), true);
	}

	assert.equal(Network.isLocalHostname("example.com"), false);

	await expectError(Network.assertPublicHost("localhost"), "M_FORBIDDEN");
	await expectError(Network.assertPublicHost("127.0.0.1"), "M_FORBIDDEN");
	await expectError(Network.assertPublicHost("10.0.0.1"), "M_FORBIDDEN");
	await expectError(Network.assertPublicHost("[::1]"), "M_FORBIDDEN");

	await Network.assertPublicHost("8.8.8.8");
});

test("state resolution prefers the newest authorised conflicted event", () => {
	const makeEvent = (id: string, timestamp: number, name: string): StoredEvent => ({
		eventIdentifier: id,
		roomIdentifier: "!state:flow.test",
		sender: "@creator:flow.test",
		type: "m.room.name",
		stateKey: "",
		originServerTs: timestamp,
		content: {
			name
		},
		prevEvents: [],
		authEvents: [],
		depth: 1,
		streamOrdering: timestamp,
		redacts: null,
		unsigned: {},
		hashes: {},
		signatures: {}
	}) as unknown as StoredEvent;

	const older = makeEvent("$older", 100, "Older");
	const newer = makeEvent("$newer", 200, "Newer");
	const key = "m.room.name\u0000";

	const context = {
		creator: "@creator:flow.test",
		stateKey: (type: string, stateKey: string) => `${type}\u0000${stateKey}`,
		findEvent: (identifier: string) => [older, newer].find((event) => event.eventIdentifier === identifier),
		powerLevelOf: () => 100,
		isAuthorized: () => true
	};

	const first = new Map<string, StoredEvent>([[key, older]]);
	const second = new Map<string, StoredEvent>([[key, newer]]);

	const resolved = StateResolution.resolve([first, second], context);
	assert.equal(resolved.get(key)?.eventIdentifier, "$newer");

	const singleResolved = StateResolution.resolve([first], context);
	assert.equal(singleResolved.get(key)?.eventIdentifier, "$older");
	assert.deepEqual(StateResolution.resolve([], context), new Map());

	const unconflicted = StateResolution.resolve([
		new Map<string, StoredEvent>([[key, older]]),
		new Map<string, StoredEvent>([[key, older]])
	], context);
	assert.equal(unconflicted.get(key)?.eventIdentifier, "$older");

	const rejected = StateResolution.resolve([first, second], {
		...context,
		isAuthorized: (event: StoredEvent) => event.eventIdentifier !== "$newer"
	});
	assert.equal(rejected.get(key)?.eventIdentifier, "$older");

	const missing = StateResolution.resolve([
		new Map<string, StoredEvent>([[key, older]]),
		new Map<string, StoredEvent>()
	], context);
	assert.equal(missing.get(key)?.eventIdentifier, "$older");
});
