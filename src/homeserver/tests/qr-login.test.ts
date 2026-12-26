import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, test } from "node:test";

import { configuration as sharedConfiguration } from "../../config.ts";

import {
	assertError,
	closeHomeserver,
	loginUser,
	registerUser,
	request,
	requestJson,
	type JsonObject,
	type TestSession
} from "./helpers.ts";

after(closeHomeserver);

const clientWebOrigin = sharedConfiguration.development ? "http://127.0.0.1:2011" : `https://${sharedConfiguration.serverName}`;

function formBody(fields: Record<string, string>): { rawBody: string; headers: Record<string, string> } {
	return {
		rawBody: new URLSearchParams(fields).toString(),
		headers: {
			"content-type": "application/x-www-form-urlencoded"
		}
	};
}

async function registerClient(redirectUris: string[] = []): Promise<JsonObject> {
	const result = await requestJson("POST", "/_matrix/client/v1/oauth2/register", {
		body: {
			client_name: "Probe Client",
			redirect_uris: redirectUris
		}
	});

	assert.equal(result.status, 200, JSON.stringify(result.body));
	assert.equal(typeof result.body.client_id, "string");

	return result.body;
}

test("auth_metadata satisfies client discovery requirements and msc4108 is advertised", async () => {
	const versions = await requestJson("GET", "/_matrix/client/versions");

	assert.equal(versions.body.unstable_features["org.matrix.msc4108"], true);

	const metadata = await requestJson("GET", "/_matrix/client/v1/auth_metadata");

	assert.equal(metadata.status, 200, JSON.stringify(metadata.body));

	for (const field of ["issuer", "authorization_endpoint", "token_endpoint", "device_authorization_endpoint", "registration_endpoint", "revocation_endpoint"]) {
		assert.equal(typeof metadata.body[field], "string", field);
		assert.ok((metadata.body[field] as string).startsWith(`${clientWebOrigin}/qr-login`) === false, field);
	}

	assert.equal(metadata.body.authorization_endpoint, `${clientWebOrigin}/oauth/authorize/`);
	// The issuer and the API endpoints live on the API host (api.*), not on
	// the MXID domain (flow.wixonic.fr) where only the web pages live.
	assert.match(metadata.body.issuer, /^https:\/\/api\.[^/]+$/);
	assert.match(metadata.body.token_endpoint, /^https:\/\/api\.[^/]+\/_matrix\/client\/v1\/oauth2\/token$/);
	assert.match(metadata.body.registration_endpoint, /^https:\/\/api\.[^/]+\/_matrix\/client\/v1\/oauth2\/register$/);
	assert.match(metadata.body.revocation_endpoint, /^https:\/\/api\.[^/]+\/_matrix\/client\/v1\/oauth2\/revoke$/);
	assert.match(metadata.body.device_authorization_endpoint, /\/_matrix\/client\/v1\/oauth2\/device_authorization$/);

	const wellKnown = await requestJson("GET", "/.well-known/oauth-authorization-server");
	assert.equal(wellKnown.status, 200, JSON.stringify(wellKnown.body));
	assert.deepEqual(wellKnown.body, metadata.body);
	assert.ok(metadata.body.grant_types_supported.includes("authorization_code"));
	assert.ok(metadata.body.grant_types_supported.includes("refresh_token"));
	assert.ok(metadata.body.grant_types_supported.includes("device_authorization_grant"));
	assert.ok(metadata.body.response_types_supported.includes("code"));
	assert.ok(metadata.body.response_modes_supported.includes("query"));
	assert.ok(metadata.body.response_modes_supported.includes("fragment"));
	assert.ok(metadata.body.code_challenge_methods_supported.includes("S256"));
});

test("rendezvous channel lifecycle follows the MSC4108 session protocol", async () => {
	const created = await request("POST", "/_matrix/client/unstable/org.matrix.msc4108/rendezvous", {
		rawBody: "first-payload",
		headers: { "content-type": "text/plain" }
	});

	assert.equal(created.status, 200);
	const createdBody = await created.json() as JsonObject;
	assert.equal(typeof createdBody.url, "string");
	const url = createdBody.url as string;
	assert.match(url, /\/_matrix\/client\/unstable\/org\.matrix\.msc4108\/rendezvous\/.+/);
	const etag = created.headers.get("etag");
	assert.ok(etag);
	assert.ok(created.headers.get("expires"));
	// matrix-rust-sdk (Element X) requires ETag, Expires and Last-Modified
	// on every rendezvous GET (200 and 304 alike) and aborts the QR login
	// when one is missing.
	assert.ok(!Number.isNaN(Date.parse(created.headers.get("last-modified") ?? "")));
	// Cross-origin clients (Element Desktop) cannot read ETag/Expires
	// unless they are explicitly exposed; without this the MSC4108
	// client cancels the channel (ETagMissing) right after creating it.
	assert.equal(created.headers.get("access-control-expose-headers"), "etag, expires, last-modified");

	const unchanged = await request("GET", new URL(url).pathname, {
		headers: { "if-none-match": etag as string }
	});
	assert.equal(unchanged.status, 304);
	assert.ok(unchanged.headers.get("etag"));
	assert.ok(unchanged.headers.get("expires"));
	assert.ok(!Number.isNaN(Date.parse(unchanged.headers.get("last-modified") ?? "")));

	const read = await request("GET", new URL(url).pathname);
	assert.equal(read.status, 200);
	assert.equal(read.headers.get("content-type"), "text/plain");
	assert.equal(read.headers.get("access-control-expose-headers"), "etag, expires, last-modified");
	assert.equal(await read.text(), "first-payload");

	const conflict = await request("PUT", new URL(url).pathname, {
		rawBody: "second-payload",
		headers: { "content-type": "text/plain", "if-match": '"stale"' }
	});
	assert.equal(conflict.status, 412);

	const written = await request("PUT", new URL(url).pathname, {
		rawBody: "second-payload",
		headers: { "content-type": "text/plain", "if-match": etag as string }
	});
	assert.equal(written.status, 200);
	assert.equal(written.headers.get("access-control-expose-headers"), "etag, expires, last-modified");
	const newEtag = written.headers.get("etag");
	assert.ok(newEtag && newEtag !== etag);

	const reread = await request("GET", new URL(url).pathname, {
		headers: { "if-none-match": etag as string }
	});
	assert.equal(reread.status, 200);
	assert.equal(await reread.text(), "second-payload");

	const deleted = await request("DELETE", new URL(url).pathname);
	assert.equal(deleted.status, 200);

	const gone = await request("GET", new URL(url).pathname);
	assert.equal(gone.status, 404);
});

async function startDeviceGrant(clientId: string, deviceId: string): Promise<JsonObject> {
	const result = await requestJson("POST", "/_matrix/client/v1/oauth2/device_authorization", formBody({
		client_id: clientId,
		scope: `urn:matrix:client:api:* urn:matrix:client:device:${deviceId}`
	}));

	assert.equal(result.status, 200, JSON.stringify(result.body));
	assert.equal(typeof result.body.device_code, "string");
	assert.match(result.body.user_code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
	assert.equal(result.body.verification_uri, `${clientWebOrigin}/qr-login/`);
	assert.ok((result.body.verification_uri_complete as string).includes(result.body.user_code));

	return result.body;
}

async function pollToken(deviceCode: string, clientId: string): Promise<JsonObject> {
	const result = await requestJson("POST", "/_matrix/client/v1/oauth2/token", formBody({
		grant_type: "device_authorization_grant",
		device_code: deviceCode,
		client_id: clientId
	}));

	return result.body;
}

test("device grant: pending, approval through the consent API, token issuance and replay rejection", async () => {
	const approver = await registerUser("qr-approve");
	const client = await registerClient();
	const grant = await startDeviceGrant(client.client_id, "QRDEV001");

	const pending = await pollToken(grant.device_code, client.client_id);
	assert.equal(pending.error, "authorization_pending", JSON.stringify(pending));

	const mistaken = await requestJson("POST", "/_matrix/client/v1/oauth2/device_authorization/approve", {
		token: approver.accessToken,
		body: { user_code: "XXXX-XXXX" }
	});
	assertError(mistaken, 404, "M_NOT_FOUND");

	const approved = await requestJson("POST", "/_matrix/client/v1/oauth2/device_authorization/approve", {
		token: approver.accessToken,
		body: { user_code: grant.user_code }
	});
	assert.equal(approved.status, 200, JSON.stringify(approved.body));
	assert.deepEqual(approved.body, { status: "approved" });

	const tokens = await pollToken(grant.device_code, client.client_id);
	assert.equal(typeof tokens.access_token, "string", JSON.stringify(tokens));
	assert.equal(tokens.token_type, "Bearer");
	assert.equal(typeof tokens.refresh_token, "string");

	const whoami = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		token: tokens.access_token
	});
	assert.equal(whoami.status, 200, JSON.stringify(whoami.body));
	assert.equal(whoami.body.user_id, approver.userId);
	assert.equal(whoami.body.device_id, "QRDEV001");

	const replay = await pollToken(grant.device_code, client.client_id);
	assert.equal(replay.error, "invalid_grant", JSON.stringify(replay));
});

test("device grant: denial surfaces as access_denied", async () => {
	const approver = await registerUser("qr-deny");
	const client = await registerClient();
	const grant = await startDeviceGrant(client.client_id, "QRDEV002");

	const denied = await requestJson("POST", "/_matrix/client/v1/oauth2/device_authorization/deny", {
		token: approver.accessToken,
		body: { user_code: grant.user_code }
	});
	assert.equal(denied.status, 200, JSON.stringify(denied.body));

	const polled = await pollToken(grant.device_code, client.client_id);
	assert.equal(polled.error, "access_denied", JSON.stringify(polled));
});

test("refresh tokens rotate and revocation kills the session", async () => {
	const approver = await registerUser("qr-refresh");
	const client = await registerClient();
	const grant = await startDeviceGrant(client.client_id, "QRDEV003");

	await requestJson("POST", "/_matrix/client/v1/oauth2/device_authorization/approve", {
		token: approver.accessToken,
		body: { user_code: grant.user_code }
	});

	const tokens = await pollToken(grant.device_code, client.client_id);
	assert.equal(typeof tokens.refresh_token, "string");

	const refreshed = await requestJson("POST", "/_matrix/client/v1/oauth2/token", formBody({
		grant_type: "refresh_token",
		refresh_token: tokens.refresh_token,
		client_id: client.client_id
	}));
	assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
	assert.equal(typeof refreshed.body.access_token, "string");
	assert.notEqual(refreshed.body.refresh_token, tokens.refresh_token);

	const reuse = await requestJson("POST", "/_matrix/client/v1/oauth2/token", formBody({
		grant_type: "refresh_token",
		refresh_token: tokens.refresh_token,
		client_id: client.client_id
	}));
	assert.equal(reuse.body.error, "invalid_grant", JSON.stringify(reuse.body));

	// Reuse of a rotated refresh token revokes the whole session.
	const whoami = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		token: refreshed.body.access_token
	});
	assert.equal(whoami.status, 401, JSON.stringify(whoami.body));
});

test("revocation endpoint invalidates access and refresh tokens", async () => {
	const approver = await registerUser("qr-revoke");
	const client = await registerClient();
	const grant = await startDeviceGrant(client.client_id, "QRDEV004");

	await requestJson("POST", "/_matrix/client/v1/oauth2/device_authorization/approve", {
		token: approver.accessToken,
		body: { user_code: grant.user_code }
	});

	const tokens = await pollToken(grant.device_code, client.client_id);

	const revoked = await requestJson("POST", "/_matrix/client/v1/oauth2/revoke", formBody({
		token: tokens.access_token,
		client_id: client.client_id
	}));
	assert.equal(revoked.status, 200, JSON.stringify(revoked.body));

	const whoami = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		token: tokens.access_token
	});
	assert.equal(whoami.status, 401);

	const refresh = await requestJson("POST", "/_matrix/client/v1/oauth2/token", formBody({
		grant_type: "refresh_token",
		refresh_token: tokens.refresh_token,
		client_id: client.client_id
	}));
	assert.equal(refresh.body.error, "invalid_grant", JSON.stringify(refresh.body));
});

test("authorization code grant with PKCE S256", async () => {
	const approver = await registerUser("qr-code");
	const client = await registerClient(["https://client.example/callback"]);
	const verifier = "probe-verifier-0123456789-abcdefghijklmnopqrstuvwxyz-0123";
	const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");

	const issued = await requestJson("POST", "/_matrix/client/v1/oauth2/authorize", {
		token: approver.accessToken,
		body: {
			client_id: client.client_id,
			redirect_uri: "https://client.example/callback",
			scope: "urn:matrix:client:api:* urn:matrix:client:device:QRDEV005",
			state: "probe-state",
			code_challenge: challenge,
			code_challenge_method: "S256"
		}
	});
	assert.equal(issued.status, 200, JSON.stringify(issued.body));
	assert.equal(typeof issued.body.code, "string");
	assert.ok((issued.body.redirect_uri as string).includes("state=probe-state"));

	const wrongVerifier = await requestJson("POST", "/_matrix/client/v1/oauth2/token", formBody({
		grant_type: "authorization_code",
		code: issued.body.code,
		redirect_uri: "https://client.example/callback",
		code_verifier: "wrong-verifier",
		client_id: client.client_id
	}));
	assert.equal(wrongVerifier.body.error, "invalid_grant", JSON.stringify(wrongVerifier.body));

	// Codes are single-use even after a failed exchange: issue a fresh one.
	const second = await requestJson("POST", "/_matrix/client/v1/oauth2/authorize", {
		token: approver.accessToken,
		body: {
			client_id: client.client_id,
			redirect_uri: "https://client.example/callback",
			scope: "urn:matrix:client:api:* urn:matrix:client:device:QRDEV005",
			code_challenge: challenge,
			code_challenge_method: "S256"
		}
	});
	assert.equal(second.status, 200, JSON.stringify(second.body));

	const tokens = await requestJson("POST", "/_matrix/client/v1/oauth2/token", formBody({
		grant_type: "authorization_code",
		code: second.body.code,
		redirect_uri: "https://client.example/callback",
		code_verifier: verifier,
		client_id: client.client_id
	}));
	assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
	assert.equal(typeof tokens.body.access_token, "string");

	const whoami = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		token: tokens.body.access_token
	});
	assert.equal(whoami.body.device_id, "QRDEV005");
});

test("authorization code grant honours response_mode fragment (Element Desktop deep link)", async () => {
	const approver = await registerUser("qr-fragment");
	const client = await registerClient(["io.element.desktop:/vector/webapp/?no_universal_links=true"]);
	const verifier = "probe-verifier-0123456789-abcdefghijklmnopqrstuvwxyz-0123";
	const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
	const state = "probe-state:element-desktop-ssoid:9c2e26d2-d32e-4174-91b5-12e1e3e1c3df";
	const redirectUri = "io.element.desktop:/vector/webapp/?no_universal_links=true";

	const issued = await requestJson("POST", "/_matrix/client/v1/oauth2/authorize", {
		token: approver.accessToken,
		body: {
			client_id: client.client_id,
			redirect_uri: redirectUri,
			response_mode: "fragment",
			scope: "urn:matrix:client:api:* urn:matrix:client:device:QRDEV006",
			state,
			code_challenge: challenge,
			code_challenge_method: "S256"
		}
	});
	assert.equal(issued.status, 200, JSON.stringify(issued.body));

	const redirect = new URL(issued.body.redirect_uri as string);

	assert.equal(redirect.searchParams.get("no_universal_links"), "true");
	assert.equal(redirect.searchParams.get("code"), null);
	assert.equal(redirect.searchParams.get("state"), null);
	assert.equal(new URLSearchParams(redirect.hash.slice(1)).get("code"), issued.body.code);
	assert.equal(new URLSearchParams(redirect.hash.slice(1)).get("state"), state);

	// Element exchanges the code with the plain redirect URI (no fragment).
	const tokens = await requestJson("POST", "/_matrix/client/v1/oauth2/token", formBody({
		grant_type: "authorization_code",
		code: issued.body.code as string,
		redirect_uri: redirectUri,
		code_verifier: verifier,
		client_id: client.client_id
	}));
	assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
	assert.equal(typeof tokens.body.access_token, "string");

	const whoami = await requestJson("GET", "/_matrix/client/v3/account/whoami", {
		token: tokens.body.access_token
	});
	assert.equal(whoami.body.device_id, "QRDEV006");
});

test("unsupported response_mode is rejected for authorization codes", async () => {
	const approver = await registerUser("qr-badmode");
	const client = await registerClient(["https://client.example/callback"]);

	const issued = await requestJson("POST", "/_matrix/client/v1/oauth2/authorize", {
		token: approver.accessToken,
		body: {
			client_id: client.client_id,
			redirect_uri: "https://client.example/callback",
			response_mode: "form_post",
			code_challenge: "challenge",
			code_challenge_method: "S256"
		}
	});

	assertError(issued, 400, "M_INVALID_PARAM");
});

test("client information endpoint reports the registered client_name", async () => {
	const client = await registerClient(["https://client.example/callback"]);

	const info = await requestJson("GET", `/_matrix/client/v1/oauth2/clients/${encodeURIComponent(client.client_id as string)}`);
	assert.equal(info.status, 200, JSON.stringify(info.body));
	assert.equal(info.body.client_id, client.client_id);
	assert.equal(info.body.client_name, "Probe Client");

	const unknown = await requestJson("GET", "/_matrix/client/v1/oauth2/clients/flow_unknown_probe_xyz");
	assertError(unknown, 404, "M_NOT_FOUND");
});

test("device authorization info requires auth and reports the requesting client", async () => {
	const approver = await registerUser("qr-info");
	const client = await registerClient();
	const grant = await startDeviceGrant(client.client_id, "QRDEV007");

	const anonymous = await requestJson("GET", `/_matrix/client/v1/oauth2/device_authorization/info?user_code=${encodeURIComponent(grant.user_code)}`);
	assert.equal(anonymous.status, 401, JSON.stringify(anonymous.body));

	const info = await requestJson("GET", `/_matrix/client/v1/oauth2/device_authorization/info?user_code=${encodeURIComponent(grant.user_code)}`, {
		token: approver.accessToken
	});
	assert.equal(info.status, 200, JSON.stringify(info.body));
	assert.equal(info.body.client_id, client.client_id);
	assert.equal(info.body.client_name, "Probe Client");
	assert.equal(info.body.device_identifier, "QRDEV007");

	await requestJson("POST", "/_matrix/client/v1/oauth2/device_authorization/approve", {
		token: approver.accessToken,
		body: { user_code: grant.user_code }
	});

	const decided = await requestJson("GET", `/_matrix/client/v1/oauth2/device_authorization/info?user_code=${encodeURIComponent(grant.user_code)}`, {
		token: approver.accessToken
	});
	assertError(decided, 404, "M_NOT_FOUND");
});

test("unregistered redirect URI is rejected for authorization codes", async () => {
	const approver: TestSession = await registerUser("qr-redirect");
	const client = await registerClient(["https://client.example/callback"]);

	const issued = await requestJson("POST", "/_matrix/client/v1/oauth2/authorize", {
		token: approver.accessToken,
		body: {
			client_id: client.client_id,
			redirect_uri: "https://evil.example/capture",
			code_challenge: "challenge",
			code_challenge_method: "S256"
		}
	});

	assertError(issued, 400, "M_INVALID_PARAM");
});

test("password login still works alongside auth_metadata", async () => {
	const session = await registerUser("qr-legacy");
	const relogin = await loginUser(session.userId, session.password, { device_id: "QRLEGACY1" });

	assert.equal(relogin.userId, session.userId);
	assert.equal(relogin.deviceId, "QRLEGACY1");
});
