import assert from "node:assert/strict";
import { after, test } from "node:test";

import type { Event as StoredEvent } from "../components/event.ts";

import {
	Event,
	Federation,
	FederationHandlers,
	FederationOutbox,
	FederationOutboxWorker,
	Network,
	Signing,
	StateResolution,
	assertError,
	closeHomeserver,
	configuration,
	createRoom,
	database,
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

test("v10 send_join preserves remote origin, hashes, signatures, and prior state", async () => {
	const creator = await registerUser("fed-send-join");
	const roomId = await createRoom(creator, {
		room_version: "10",
		preset: "public_chat",
		visibility: "public"
	});

	const remoteServer = "remote.example";
	const remoteUser = `@alice:${remoteServer}`;
	const { publicKey, privateKey } = (await import("node:crypto")).generateKeyPairSync("ed25519");
	const publicDer = publicKey.export({ type: "spki", format: "der" });
	const remotePublicKey = publicDer.subarray(publicDer.length - 32).toString("base64").replace(/=+$/, "");
	const remoteKeyId = "ed25519:test";
	const { canonicalJson } = await import("../../shared/canonical-json.ts");
	const { sign: cryptoSign } = await import("node:crypto");

	const signAsRemote = (object: Record<string, unknown>, roomVersion?: string): Record<string, Record<string, string>> => {
		const copy: Record<string, unknown> = { ...object };
		delete copy.signatures;
		delete copy.unsigned;
		delete copy.event_id;

		if (roomVersion !== undefined) {
			const signable: Record<string, unknown> = {};
			for (const key of ["type", "room_id", "sender", "state_key", "hashes", "depth", "prev_events", "auth_events", "origin_server_ts", "origin", "membership", "prev_state", "redacts"]) {
				if (key in copy) signable[key] = copy[key];
			}
			const content = copy.content as Record<string, unknown>;
			signable.content = copy.type === "m.room.member" ? { membership: content.membership } : {};
			const sig = cryptoSign(null, Buffer.from(canonicalJson(signable), "utf8"), privateKey).toString("base64").replace(/=+$/, "");
			return { ...(object.signatures as Record<string, Record<string, string>> | undefined), [remoteServer]: { [remoteKeyId]: sig } };
		}

		const sig = cryptoSign(null, Buffer.from(canonicalJson(copy), "utf8"), privateKey).toString("base64").replace(/=+$/, "");
		return { [remoteServer]: { [remoteKeyId]: sig } };
	};

	const makeAuthHeader = (method: string, uri: string, body?: Record<string, unknown>): string => {
		const signable: Record<string, unknown> = {
			method,
			uri,
			origin: remoteServer,
			destination: configuration.server.name
		};

		if (body !== undefined) signable.content = body;

		const sig = signAsRemote(signable)[remoteServer]![remoteKeyId]!;
		return `X-Matrix origin="${remoteServer}",destination="${configuration.server.name}",key="${remoteKeyId}",sig="${sig}"`;
	};

	database.connection.prepare(`
		INSERT INTO remote_server_keys (server_name, key_identifier, public_key, valid_until_ts, fetched_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (server_name, key_identifier) DO UPDATE SET
			public_key = excluded.public_key,
			valid_until_ts = excluded.valid_until_ts,
			fetched_at = excluded.fetched_at
	`).run(remoteServer, remoteKeyId, remotePublicKey, Date.now() + 60 * 60_000, Date.now());

	const makeJoinPath = `/_matrix/federation/v1/make_join/${encodeURIComponent(roomId)}/${encodeURIComponent(remoteUser)}`;
	const makeJoin = await requestJson("GET", makeJoinPath, {
		headers: {
			authorization: makeAuthHeader("GET", makeJoinPath)
		}
	});
	assert.equal(makeJoin.status, 200);
	assert.equal(makeJoin.body.room_version, "10");

	const joinEvent: Record<string, unknown> = {
		...makeJoin.body.event,
		origin: remoteServer,
		origin_server_ts: Date.now()
	};

	joinEvent.hashes = {
		sha256: Event.computeContentHash(joinEvent)
	};
	const eventId = Event.computeReferenceHash(joinEvent, "10");
	joinEvent.signatures = signAsRemote(joinEvent, "10");

	const sendJoinPath = `/_matrix/federation/v2/send_join/${encodeURIComponent(roomId)}/${encodeURIComponent(eventId)}`;
	const sendJoin = await requestJson("PUT", sendJoinPath, {
		headers: {
			authorization: makeAuthHeader("PUT", sendJoinPath, joinEvent)
		},
		body: joinEvent
	});
	assert.equal(sendJoin.status, 200);

	const returnedEvent = sendJoin.body.event as Record<string, unknown>;
	assert.equal(returnedEvent.origin, remoteServer);
	assert.equal(returnedEvent.event_id, eventId);
	assert.equal(Event.computeReferenceHash(returnedEvent, "10"), eventId);
	assert.equal(Event.verifyContentHash(returnedEvent), true);
	assert.equal(Event.verifySignature(remoteServer, remoteKeyId, remotePublicKey, returnedEvent, "10"), true);
	const localKey = Signing.currentKey();
	assert.equal(Event.verifySignature(configuration.server.name, localKey.key_identifier, localKey.public_key, returnedEvent, "10"), true);

	const returnedState = sendJoin.body.state as Array<Record<string, unknown>>;
	assert.ok(returnedState.some((stateEvent) => stateEvent.type === "m.room.create"));
	assert.ok(returnedState.every((stateEvent) => !(stateEvent.type === "m.room.member" && stateEvent.state_key === remoteUser)));

	const createState = returnedState.find((stateEvent) => stateEvent.type === "m.room.create")!;
	assert.equal(createState.origin, configuration.server.name);
	assert.equal(Event.verifyContentHash(createState), true);
	assert.equal(Event.verifySignature(configuration.server.name, localKey.key_identifier, localKey.public_key, createState, "10"), true);

	const returnedAuthChain = sendJoin.body.auth_chain as Array<Record<string, unknown>>;
	assert.ok(returnedAuthChain.some((authEvent) => authEvent.type === "m.room.create"));

	// Legacy rows with NULL origin must omit `origin` in toFederationEvent so their hashes stay untouched.
	database.connection.prepare("UPDATE events SET origin = NULL WHERE event_identifier = ?").run(eventId);
	const legacyCopy = Event.find(roomId, eventId)!;
	assert.equal(legacyCopy.origin, null);
	assert.equal("origin" in legacyCopy.toFederationEvent(), false);
});

test("sendInvite verifies counter-signatures, relays after signing, re-invites without joined members succeed, and state backfill uses event_id and pdus", async () => {
	const { generateKeyPairSync, sign: cryptoSign } = await import("node:crypto");
	const { canonicalJson } = await import("../../shared/canonical-json.ts");

	const makeRemoteIdentity = (serverName: string, keyId: string) => {
		const { publicKey, privateKey } = generateKeyPairSync("ed25519");
		const publicDer = publicKey.export({ type: "spki", format: "der" });
		const rawPublicKey = publicDer.subarray(publicDer.length - 32).toString("base64").replace(/=+$/, "");

		database.connection.prepare(`
			INSERT INTO remote_server_keys (server_name, key_identifier, public_key, valid_until_ts, fetched_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (server_name, key_identifier) DO UPDATE SET
				public_key = excluded.public_key,
				valid_until_ts = excluded.valid_until_ts,
				fetched_at = excluded.fetched_at
		`).run(serverName, keyId, rawPublicKey, Date.now() + 60 * 60_000, Date.now());

		const signObject = (object: Record<string, unknown>, roomVersion?: string): Record<string, Record<string, string>> => {
			const copy: Record<string, unknown> = { ...object };
			delete copy.signatures;
			delete copy.unsigned;
			delete copy.event_id;

			let signable = copy;
			if (roomVersion !== undefined) {
				signable = {};
				for (const key of ["type", "room_id", "sender", "state_key", "hashes", "depth", "prev_events", "auth_events", "origin_server_ts", "origin", "membership", "prev_state", "redacts"]) {
					if (key in copy) signable[key] = copy[key];
				}

				const content = copy.content as Record<string, unknown>;
				const copyKeys = (keys: string[]): Record<string, unknown> => {
					const redacted: Record<string, unknown> = {};
					for (const key of keys) if (key in content) redacted[key] = content[key];
					return redacted;
				};

				switch (copy.type) {
					case "m.room.create":
						signable.content = copyKeys(["creator"]);
						break;
					case "m.room.member":
						signable.content = copyKeys(["membership", "join_authorised_via_users_server", "third_party_invite"]);
						break;
					case "m.room.join_rules":
						signable.content = copyKeys(["join_rule", "allow"]);
						break;
					case "m.room.power_levels":
						signable.content = copyKeys(["ban", "events", "events_default", "kick", "redact", "state_default", "users", "users_default", "invite"]);
						break;
					case "m.room.history_visibility":
						signable.content = copyKeys(["history_visibility"]);
						break;
					default:
						signable.content = {};
						break;
				}
			}

			const sig = cryptoSign(null, Buffer.from(canonicalJson(signable), "utf8"), privateKey).toString("base64").replace(/=+$/, "");
			return {
				...(object.signatures as Record<string, Record<string, string>> | undefined),
				[serverName]: { [keyId]: sig }
			};
		};

		const authHeader = (method: string, uri: string, body?: Record<string, unknown>): string => {
			const signable: Record<string, unknown> = {
				method,
				uri,
				origin: serverName,
				destination: configuration.server.name
			};
			if (body !== undefined) signable.content = body;
			const sig = signObject(signable)[serverName]![keyId]!;
			return `X-Matrix origin="${serverName}",destination="${configuration.server.name}",key="${keyId}",sig="${sig}"`;
		};

		return { serverName, keyId, rawPublicKey, signObject, authHeader };
	};

	const inviteeIdentity = makeRemoteIdentity("127.0.0.1", "ed25519:invitee");
	const otherServerName = "other.remote.example";

	// 1. Outgoing invite in a room with another joined remote server:
	//    only the invite job is enqueued initially, then counter-signed and relayed.
	const creator = await registerUser("fed-invite-sender");
	const roomId = await createRoom(creator, {
		room_version: "10",
		preset: "public_chat",
		visibility: "public"
	});

	// Add a joined member from another server so enqueueRelay has a second peer.
	const peerEvent: Record<string, unknown> = {
		room_id: roomId,
		sender: `@peer:${otherServerName}`,
		type: "m.room.member",
		state_key: `@peer:${otherServerName}`,
		content: { membership: "join" },
		origin: otherServerName,
		origin_server_ts: Date.now(),
		depth: 20,
		prev_events: [],
		auth_events: [],
		signatures: {}
	};
	Event.ingest(peerEvent, {
		roomIdentifier: roomId,
		roomVersion: "10",
		origin: otherServerName,
		skipAuth: true
	});

	// Clear unrelated outbox entries from room creation.
	database.connection.prepare("DELETE FROM federation_outbox").run();

	const inviteResult = await requestJson("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/invite`, {
		token: creator.accessToken,
		body: { user_id: `@bob:${inviteeIdentity.serverName}` }
	});
	assert.equal(inviteResult.status, 200);

	const initialOutbox = database.connection.prepare(`
		SELECT event_identifier, destination, kind
		FROM federation_outbox
		WHERE room_identifier = ?
	`).all(roomId) as Array<{ event_identifier: string; destination: string; kind: string }>;
	assert.deepEqual(initialOutbox.map((row) => ({ destination: row.destination, kind: row.kind })), [
		{ destination: inviteeIdentity.serverName, kind: "invite" }
	]);
	const inviteEventId = initialOutbox[0]!.event_identifier;

	const originalFetch = globalThis.fetch;
	const seenRequests: string[] = [];

	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		seenRequests.push(url);

		if (url.includes("/_matrix/federation/v2/invite/")) {
			const payload = JSON.parse(String(init?.body ?? "{}")) as { event: Record<string, unknown> };
			return Response.json({
				event: {
					...payload.event,
					signatures: inviteeIdentity.signObject(payload.event, "10")
				}
			});
		}

		return Response.json({ pdus: {} });
	}) as typeof fetch;

	try {
		await FederationOutboxWorker.run();

		const storedInvite = Event.find(roomId, inviteEventId)!;
		assert.equal(
			Event.verifySignature(inviteeIdentity.serverName, inviteeIdentity.keyId, inviteeIdentity.rawPublicKey, storedInvite.toFederationEvent(), "10"),
			true
		);

		const relayedRows = database.connection.prepare(`
			SELECT destination, kind
			FROM federation_outbox
			WHERE event_identifier = ?
			ORDER BY kind, destination
		`).all(inviteEventId) as Array<{ destination: string; kind: string }>;
		assert.deepEqual(relayedRows.map((row) => ({ destination: row.destination, kind: row.kind })), [
			{ destination: inviteeIdentity.serverName, kind: "invite" },
			{ destination: otherServerName, kind: "pdu" }
		]);

		// Tampered counter-signature must be rejected without storing or throwing.
		globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			const payload = JSON.parse(String(init?.body ?? "{}")) as { event: Record<string, unknown> };
			return Response.json({
				event: {
					...payload.event,
					signatures: {
						...Signing.readSignatures(payload.event),
						[inviteeIdentity.serverName]: { [inviteeIdentity.keyId]: Buffer.alloc(64).toString("base64").replace(/=+$/, "") }
					}
				}
			});
		}) as typeof fetch;

		const rejected = await Federation.sendInvite(inviteeIdentity.serverName, "10", storedInvite.toFederationEvent(), [], roomId);
		assert.equal(rejected, undefined);

		// 2. Re-invite into a known remote room with a prior leave state, missing auth_events, and no local joined member.
		const targetUser = await registerUser("fed-reinvite-target");
		const remoteRoomId = `!reinvite-room:${inviteeIdentity.serverName}`;
		const createEvent: Record<string, unknown> = {
			room_id: remoteRoomId,
			sender: `@host:${inviteeIdentity.serverName}`,
			type: "m.room.create",
			state_key: "",
			content: { room_version: "10" },
			origin: inviteeIdentity.serverName,
			origin_server_ts: Date.now() - 10_000,
			depth: 1,
			prev_events: [],
			auth_events: [],
			signatures: {}
		};
		createEvent.hashes = { sha256: Event.computeContentHash(createEvent) };
		createEvent.signatures = inviteeIdentity.signObject(createEvent, "10");
		const createEventId = Event.computeReferenceHash(createEvent, "10");
		Event.ingest(createEvent, {
			roomIdentifier: remoteRoomId,
			roomVersion: "10",
			origin: inviteeIdentity.serverName,
			skipAuth: true
		});

		const priorLeave: Record<string, unknown> = {
			room_id: remoteRoomId,
			sender: targetUser.userId,
			type: "m.room.member",
			state_key: targetUser.userId,
			content: { membership: "leave" },
			origin: configuration.server.name,
			origin_server_ts: Date.now() - 5_000,
			depth: 2,
			prev_events: [createEventId],
			auth_events: [createEventId],
			signatures: {}
		};
		priorLeave.hashes = { sha256: Event.computeContentHash(priorLeave) };
		priorLeave.signatures = Event.sign(priorLeave, configuration.server.name, "10");
		Event.ingest(priorLeave, {
			roomIdentifier: remoteRoomId,
			roomVersion: "10",
			origin: configuration.server.name,
			skipAuth: true
		});

		const reinviteEvent: Record<string, unknown> = {
			room_id: remoteRoomId,
			sender: `@host:${inviteeIdentity.serverName}`,
			type: "m.room.member",
			state_key: targetUser.userId,
			content: { membership: "invite" },
			origin: inviteeIdentity.serverName,
			origin_server_ts: Date.now(),
			depth: 5,
			prev_events: ["$missing-prev"],
			auth_events: [createEventId, "$missing-auth"],
			signatures: {}
		};
		reinviteEvent.hashes = { sha256: Event.computeContentHash(reinviteEvent) };
		reinviteEvent.signatures = inviteeIdentity.signObject(reinviteEvent, "10");
		const reinviteEventId = Event.computeReferenceHash(reinviteEvent, "10");

		globalThis.fetch = (async () => new Response(JSON.stringify({ errcode: "M_FORBIDDEN", error: "Not in room" }), { status: 403 })) as typeof fetch;

		const reinvitePath = `/_matrix/federation/v2/invite/${encodeURIComponent(remoteRoomId)}/${encodeURIComponent(reinviteEventId)}`;
		const reinviteBody = {
			room_version: "10",
			event: reinviteEvent,
			invite_room_state: []
		};
		const reinviteResponse = await requestJson("PUT", reinvitePath, {
			headers: { authorization: inviteeIdentity.authHeader("PUT", reinvitePath, reinviteBody) },
			body: reinviteBody
		});
		assert.equal(reinviteResponse.status, 200);
		assert.ok(Event.find(remoteRoomId, reinviteEventId));
		assert.equal(Event.state(remoteRoomId).get(Event.stateIdentifier("m.room.member", targetUser.userId))?.eventIdentifier, reinviteEventId);

		// 3. Background state backfill after joinRemoteRoom uses `?event_id=` and reads `response.pdus`.
		const joiner = await registerUser("fed-join-backfill");
		const joinRoomId = `!backfill-room:${inviteeIdentity.serverName}`;
		const remoteCreate: Record<string, unknown> = {
			room_id: joinRoomId,
			sender: `@host:${inviteeIdentity.serverName}`,
			type: "m.room.create",
			state_key: "",
			content: { room_version: "10" },
			origin: inviteeIdentity.serverName,
			origin_server_ts: Date.now() - 10_000,
			depth: 1,
			prev_events: [],
			auth_events: [],
			signatures: {}
		};
		remoteCreate.hashes = { sha256: Event.computeContentHash(remoteCreate) };
		remoteCreate.signatures = inviteeIdentity.signObject(remoteCreate, "10");
		const remoteCreateId = Event.computeReferenceHash(remoteCreate, "10");

		const remoteHostMember: Record<string, unknown> = {
			room_id: joinRoomId,
			sender: `@host:${inviteeIdentity.serverName}`,
			type: "m.room.member",
			state_key: `@host:${inviteeIdentity.serverName}`,
			content: { membership: "join" },
			origin: inviteeIdentity.serverName,
			origin_server_ts: Date.now() - 9_000,
			depth: 2,
			prev_events: [remoteCreateId],
			auth_events: [remoteCreateId],
			signatures: {}
		};
		remoteHostMember.hashes = { sha256: Event.computeContentHash(remoteHostMember) };
		remoteHostMember.signatures = inviteeIdentity.signObject(remoteHostMember, "10");

		const remoteJoinRules: Record<string, unknown> = {
			room_id: joinRoomId,
			sender: `@host:${inviteeIdentity.serverName}`,
			type: "m.room.join_rules",
			state_key: "",
			content: { join_rule: "public" },
			origin: inviteeIdentity.serverName,
			origin_server_ts: Date.now() - 8_000,
			depth: 3,
			prev_events: [remoteCreateId],
			auth_events: [remoteCreateId, Event.computeReferenceHash(remoteHostMember, "10")],
			signatures: {}
		};
		remoteJoinRules.hashes = { sha256: Event.computeContentHash(remoteJoinRules) };
		remoteJoinRules.signatures = inviteeIdentity.signObject(remoteJoinRules, "10");
		const remoteJoinRulesId = Event.computeReferenceHash(remoteJoinRules, "10");

		const remoteRoomName: Record<string, unknown> = {
			room_id: joinRoomId,
			sender: `@host:${inviteeIdentity.serverName}`,
			type: "m.room.name",
			state_key: "",
			content: { name: "Backfilled Room" },
			origin: inviteeIdentity.serverName,
			origin_server_ts: Date.now() - 7_000,
			depth: 4,
			prev_events: [remoteJoinRulesId],
			auth_events: [remoteCreateId, Event.computeReferenceHash(remoteHostMember, "10")],
			signatures: {}
		};
		remoteRoomName.hashes = { sha256: Event.computeContentHash(remoteRoomName) };
		remoteRoomName.signatures = inviteeIdentity.signObject(remoteRoomName, "10");
		const remoteRoomNameId = Event.computeReferenceHash(remoteRoomName, "10");

		let stateRequestUrl: string | undefined;
		let resolveStateBackfill!: () => void;
		const stateBackfillDone = new Promise<void>((resolve) => {
			resolveStateBackfill = resolve;
		});

		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

			if (url.includes("/_matrix/federation/v1/make_join/")) {
				return Response.json({
					room_version: "10",
					event: {
						room_id: joinRoomId,
						type: "m.room.member",
						sender: joiner.userId,
						state_key: joiner.userId,
						content: { membership: "join" },
						origin_server_ts: Date.now(),
						depth: 4,
						prev_events: [remoteJoinRulesId],
						auth_events: [remoteCreateId, remoteJoinRulesId]
					}
				});
			}

			if (url.includes("/_matrix/federation/v2/send_join/")) {
				const joinEvent = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
				return Response.json({
					state: [remoteCreate, remoteJoinRules],
					auth_chain: [remoteCreate, remoteHostMember, remoteJoinRules],
					event: joinEvent
				});
			}

			if (url.includes("/_matrix/federation/v1/state/")) {
				stateRequestUrl = url;
				setTimeout(resolveStateBackfill, 20);
				return Response.json({
					auth_chain: [remoteCreate, remoteHostMember, remoteJoinRules],
					pdus: [remoteCreate, remoteHostMember, remoteJoinRules, remoteRoomName]
				});
			}

			return Response.json({});
		}) as typeof fetch;

		await Federation.joinRemoteRoom(joinRoomId, joiner.userId, [inviteeIdentity.serverName]);
		await stateBackfillDone;
		await new Promise((resolve) => setTimeout(resolve, 20));

		assert.ok(stateRequestUrl);
		const parsedStateUrl = new URL(stateRequestUrl);
		assert.ok(parsedStateUrl.searchParams.has("event_id"));
		assert.equal(parsedStateUrl.searchParams.has("eventId"), false);
		assert.ok(Event.find(joinRoomId, remoteRoomNameId));
	} finally {
		globalThis.fetch = originalFetch;
	}
});
