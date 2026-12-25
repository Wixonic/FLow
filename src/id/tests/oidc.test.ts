import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, verify as cryptoVerify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { AccountService } from "../accounts.ts";
import { createIdConfig } from "../config.ts";
import { IdDatabase } from "../database.ts";
import { createIdApp } from "../http.ts";
import type { EmailMessage, Mailer } from "../mail.ts";
import { OidcProvider } from "../oidc.ts";

class MemoryMailer implements Mailer {
	readonly messages: EmailMessage[] = [];
	async send(message: EmailMessage): Promise<void> {
		this.messages.push(message);
	}
}

const setup = async () => {
	const database = new IdDatabase(":memory:");
	const mailer = new MemoryMailer();
	const config = createIdConfig({ secureCookies: false, webOrigin: "https://flow.wixonic.fr", issuer: "https://id.flow.wixonic.fr" });
	const service = new AccountService(database, config, { mailer });
	const oidc = new OidcProvider(service, config);
	const app = createIdApp(service, config, { oidc });

	const created = await call(app, "POST", "/api/v1/accounts", { body: { handle: "wixonic", email: "wixonic@example.com", password: "correct-horse-battery" } });
	assert.equal(created.status, 201);
	const mail = mailer.messages.find((message) => message.kind === "verify_email");
	const token = /verify-email\?token=([A-Za-z0-9_-]+)/.exec(mail?.text ?? "")?.[1];
	assert.ok(token);
	const verified = await call(app, "POST", "/api/v1/emails/verify", { body: { token } });
	assert.equal(verified.status, 200);
	const cookies = cookiePairs(verified);
	const account = (await verified.json() as { account: { id: string } }).account;
	return { database, mailer, config, service, oidc, app, cookies, account };
};

const call = (app: ReturnType<typeof createIdApp>, method: string, path: string, options: { body?: unknown; form?: Record<string, string>; headers?: Record<string, string> } = {}) => {
	const headers: Record<string, string> = { ...options.headers };
	let body: string | undefined;
	if (options.form) {
		headers["content-type"] = "application/x-www-form-urlencoded";
		body = new URLSearchParams(options.form).toString();
	} else if (options.body !== undefined) {
		headers["content-type"] = "application/json";
		body = JSON.stringify(options.body);
	}
	return app.handle(new Request(`https://id.flow.wixonic.fr${path}`, { method, headers, ...(body !== undefined ? { body } : {}) }));
};

const cookiePairs = (response: Response): Record<string, string> => {
	const pairs: Record<string, string> = {};
	for (const header of response.headers.getSetCookie()) {
		const [pair] = header.split(";");
		const index = pair?.indexOf("=") ?? -1;
		if (!pair || index < 0) continue;
		pairs[pair.slice(0, index)] = pair.slice(index + 1);
	}
	return pairs;
};

const sessionHeader = (cookies: Record<string, string>): string => `flow_id=${cookies.flow_id ?? ""}; flow_csrf=${cookies.flow_csrf ?? ""}`;

const decodeJwt = (token: string): { header: Record<string, unknown>; payload: Record<string, unknown>; signingInput: string; signature: string } => {
	const parts = token.split(".");
	assert.equal(parts.length, 3);
	const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
	return {
		header: JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8")) as Record<string, unknown>,
		payload: JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as Record<string, unknown>,
		signingInput: `${headerPart}.${payloadPart}`,
		signature: signaturePart
	};
};

test("OIDC discovery, trusted authorization code with PKCE, signed ID token and userinfo", async () => {
	const { app, oidc, cookies, account } = await setup();

	const discoveryResponse = await call(app, "GET", "/.well-known/openid-configuration");
	assert.equal(discoveryResponse.status, 200);
	const discovery = await discoveryResponse.json() as { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; code_challenge_methods_supported: string[] };
	assert.equal(discovery.issuer, "https://id.flow.wixonic.fr");
	assert.equal(discovery.authorization_endpoint, "https://id.flow.wixonic.fr/oauth2/authorize");
	assert.deepEqual(discovery.code_challenge_methods_supported, ["S256"]);

	const registration = oidc.registerClient({
		clientName: "FLow Web",
		redirectUris: ["https://flow.wixonic.fr/auth/callback"],
		trusted: true
	});
	assert.equal(registration.token_endpoint_auth_method, "none");

	const verifier = oidc.createCodeVerifier();
	const challenge = oidc.createCodeChallenge(verifier);
	const authorizePath = `/oauth2/authorize?response_type=code&client_id=${encodeURIComponent(registration.client_id)}&redirect_uri=${encodeURIComponent("https://flow.wixonic.fr/auth/callback")}&scope=${encodeURIComponent("openid profile email")}&state=state-123&nonce=nonce-456&code_challenge=${challenge}&code_challenge_method=S256`;

	const unauthenticated = await call(app, "GET", authorizePath, { headers: { accept: "application/json" } });
	assert.equal(unauthenticated.status, 401);
	assert.equal((await unauthenticated.json() as { error: string }).error, "login_required");
	const browserUnauthenticated = await call(app, "GET", authorizePath);
	assert.equal(browserUnauthenticated.status, 302);
	assert.match(browserUnauthenticated.headers.get("location") ?? "", /^https:\/\/flow\.wixonic\.fr\/id\/\?return_to=/);

	const authorized = await call(app, "GET", authorizePath, { headers: { cookie: sessionHeader(cookies) } });
	assert.equal(authorized.status, 302);
	const redirect = new URL(authorized.headers.get("location") ?? "");
	assert.equal(redirect.origin + redirect.pathname, "https://flow.wixonic.fr/auth/callback");
	assert.equal(redirect.searchParams.get("state"), "state-123");
	const code = redirect.searchParams.get("code");
	assert.ok(code);

	const tokensResponse = await call(app, "POST", "/oauth2/token", {
		form: {
			grant_type: "authorization_code",
			code,
			redirect_uri: "https://flow.wixonic.fr/auth/callback",
			client_id: registration.client_id,
			code_verifier: verifier
		}
	});
	assert.equal(tokensResponse.status, 200);
	const tokens = await tokensResponse.json() as { access_token: string; token_type: string; expires_in: number; id_token: string; scope: string };
	assert.equal(tokens.token_type, "Bearer");
	assert.ok(tokens.access_token);
	assert.ok(tokens.expires_in > 0);
	assert.equal(tokens.scope, "openid profile email");

	const jwt = decodeJwt(tokens.id_token);
	assert.equal(jwt.header.alg, "EdDSA");
	assert.equal(jwt.payload.iss, "https://id.flow.wixonic.fr");
	assert.equal(jwt.payload.sub, account.id);
	assert.equal(jwt.payload.aud, registration.client_id);
	assert.equal(jwt.payload.nonce, "nonce-456");
	assert.equal(jwt.payload.preferred_username, "wixonic");
	assert.equal(jwt.payload.name, "wixonic");
	assert.equal(jwt.payload.email, "wixonic@example.com");
	assert.equal(jwt.payload.email_verified, true);

	const jwksResponse = await call(app, "GET", "/oauth2/jwks");
	const jwks = await jwksResponse.json() as { keys: Array<Record<string, unknown>> };
	const key = jwks.keys.find((entry) => entry.kid === jwt.header.kid);
	assert.ok(key);
	const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: String(key.x) }, format: "jwk" });
	const validSignature = cryptoVerify(null, Buffer.from(jwt.signingInput, "utf8"), publicKey, Buffer.from(jwt.signature, "base64url"));
	assert.equal(validSignature, true);

	const userinfo = await call(app, "GET", "/oauth2/userinfo", { headers: { authorization: `Bearer ${tokens.access_token}` } });
	assert.equal(userinfo.status, 200);
	const claims = await userinfo.json() as { sub: string; preferred_username: string; email: string; email_verified: boolean };
	assert.equal(claims.sub, account.id);
	assert.equal(claims.preferred_username, "wixonic");
	assert.equal(claims.email, "wixonic@example.com");
	assert.equal(claims.email_verified, true);

	const invalidToken = await call(app, "GET", "/oauth2/userinfo", { headers: { authorization: "Bearer nope" } });
	assert.equal(invalidToken.status, 401);
	assert.equal((await invalidToken.json() as { error: string }).error, "invalid_token");

	const replay = await call(app, "POST", "/oauth2/token", {
		form: {
			grant_type: "authorization_code",
			code,
			redirect_uri: "https://flow.wixonic.fr/auth/callback",
			client_id: registration.client_id,
			code_verifier: verifier
		}
	});
	assert.equal(replay.status, 400);
	assert.equal((await replay.json() as { error: string }).error, "invalid_grant");

	const secondVerifier = oidc.createCodeVerifier();
	const secondChallenge = oidc.createCodeChallenge(secondVerifier);
	const secondAuthorize = await call(app, "GET", `/oauth2/authorize?response_type=code&client_id=${encodeURIComponent(registration.client_id)}&redirect_uri=${encodeURIComponent("https://flow.wixonic.fr/auth/callback")}&scope=openid&code_challenge=${secondChallenge}&code_challenge_method=S256`, { headers: { cookie: sessionHeader(cookies) } });
	const secondCode = new URL(secondAuthorize.headers.get("location") ?? "").searchParams.get("code");
	assert.ok(secondCode);
	const wrongVerifier = await call(app, "POST", "/oauth2/token", {
		form: {
			grant_type: "authorization_code",
			code: secondCode,
			redirect_uri: "https://flow.wixonic.fr/auth/callback",
			client_id: registration.client_id,
			code_verifier: oidc.createCodeVerifier()
		}
	});
	assert.equal(wrongVerifier.status, 400);
	assert.equal((await wrongVerifier.json() as { error: string }).error, "invalid_grant");
});

test("untrusted OIDC clients require consent and confidential clients authenticate with a secret", async () => {
	const { app, oidc, cookies } = await setup();
	const registration = oidc.registerClient({
		clientName: "Third party",
		redirectUris: ["https://client.example/callback"],
		tokenEndpointAuthMethod: "client_secret_basic",
		trusted: false
	});
	assert.ok(registration.client_secret);

	const verifier = oidc.createCodeVerifier();
	const challenge = oidc.createCodeChallenge(verifier);
	const authorizePath = `/oauth2/authorize?response_type=code&client_id=${encodeURIComponent(registration.client_id)}&redirect_uri=${encodeURIComponent("https://client.example/callback")}&scope=openid&state=s1&code_challenge=${challenge}&code_challenge_method=S256`;
	const firstAuthorize = await call(app, "GET", authorizePath, { headers: { cookie: sessionHeader(cookies) } });
	assert.equal(firstAuthorize.status, 302);
	const consentLocation = new URL(firstAuthorize.headers.get("location") ?? "");
	assert.equal(consentLocation.origin + consentLocation.pathname, "https://flow.wixonic.fr/id/");
	const requestId = consentLocation.searchParams.get("consent");
	assert.ok(requestId);

	const consentInfo = await call(app, "GET", `/api/v1/oidc/consent/${encodeURIComponent(requestId)}`, { headers: { cookie: sessionHeader(cookies) } });
	assert.equal(consentInfo.status, 200);
	const info = await consentInfo.json() as { clientName: string; scope: string };
	assert.equal(info.clientName, "Third party");
	assert.equal(info.scope, "openid");

	const allow = await call(app, "POST", "/api/v1/oidc/consent", {
		body: { requestId, decision: "allow" },
		headers: { cookie: sessionHeader(cookies), "x-csrf-token": cookies.flow_csrf ?? "" }
	});
	assert.equal(allow.status, 200);
	const redirectUrl = new URL((await allow.json() as { redirectUrl: string }).redirectUrl);
	assert.equal(redirectUrl.origin + redirectUrl.pathname, "https://client.example/callback");
	assert.equal(redirectUrl.searchParams.get("state"), "s1");
	const code = redirectUrl.searchParams.get("code");
	assert.ok(code);

	const missingSecret = await call(app, "POST", "/oauth2/token", {
		form: {
			grant_type: "authorization_code",
			code,
			redirect_uri: "https://client.example/callback",
			client_id: registration.client_id,
			code_verifier: verifier
		}
	});
	assert.equal(missingSecret.status, 401);
	assert.equal((await missingSecret.json() as { error: string }).error, "invalid_client");

	const basic = Buffer.from(`${registration.client_id}:${registration.client_secret}`).toString("base64");
	const tokens = await call(app, "POST", "/oauth2/token", {
		form: {
			grant_type: "authorization_code",
			code,
			redirect_uri: "https://client.example/callback",
			code_verifier: verifier
		},
		headers: { authorization: `Basic ${basic}` }
	});
	assert.equal(tokens.status, 200);

	// The grant is remembered: a second authorization skips the consent screen.
	const secondVerifier = oidc.createCodeVerifier();
	const secondChallenge = oidc.createCodeChallenge(secondVerifier);
	const secondAuthorize = await call(app, "GET", `/oauth2/authorize?response_type=code&client_id=${encodeURIComponent(registration.client_id)}&redirect_uri=${encodeURIComponent("https://client.example/callback")}&scope=openid&code_challenge=${secondChallenge}&code_challenge_method=S256`, { headers: { cookie: sessionHeader(cookies) } });
	assert.equal(secondAuthorize.status, 302);
	assert.match(secondAuthorize.headers.get("location") ?? "", /^https:\/\/client\.example\/callback\?code=/);

	const denyClient = oidc.registerClient({ clientName: "Denied", redirectUris: ["https://deny.example/cb"], trusted: false });
	const denyAuthorize = await call(app, "GET", `/oauth2/authorize?response_type=code&client_id=${encodeURIComponent(denyClient.client_id)}&redirect_uri=${encodeURIComponent("https://deny.example/cb")}&scope=openid&state=deny-state&code_challenge=${challenge}&code_challenge_method=S256`, { headers: { cookie: sessionHeader(cookies) } });
	const denyRequestId = new URL(denyAuthorize.headers.get("location") ?? "").searchParams.get("consent");
	assert.ok(denyRequestId);
	const deny = await call(app, "POST", "/api/v1/oidc/consent", {
		body: { requestId: denyRequestId, decision: "deny" },
		headers: { cookie: sessionHeader(cookies), "x-csrf-token": cookies.flow_csrf ?? "" }
	});
	assert.equal(deny.status, 200);
	const deniedRedirect = new URL((await deny.json() as { redirectUrl: string }).redirectUrl);
	assert.equal(deniedRedirect.searchParams.get("error"), "access_denied");
	assert.equal(deniedRedirect.searchParams.get("state"), "deny-state");

	const invalidRedirect = await call(app, "POST", "/oauth2/register", {
		body: { client_name: "Bad", redirect_uris: ["http://evil.example/cb"] }
	});
	assert.equal(invalidRedirect.status, 400);

	const badRedirectAuthorize = await call(app, "GET", `/oauth2/authorize?response_type=code&client_id=${encodeURIComponent(registration.client_id)}&redirect_uri=${encodeURIComponent("https://evil.example/cb")}&code_challenge=${challenge}&code_challenge_method=S256`);
	assert.equal(badRedirectAuthorize.status, 400);
});

test("OIDC signing key lives in a 0600 file, and legacy plaintext rows are exported then scrubbed", () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), "flow-id-key-"));
	const databasePath = path.join(directory, "id.sqlite");
	const database = new IdDatabase(databasePath);
	const config = createIdConfig({ databasePath, secureCookies: false });
	const service = new AccountService(database, config, { mailer: new MemoryMailer() });

	try {
		const keys = new OidcProvider(service, config).jwks() as { keys: Array<{ kid: string }> };
		assert.equal(keys.keys.length, 1);
		const row = database.connection.prepare("SELECT private_key FROM oidc_keys").get() as { private_key: string | null };
		assert.equal(row.private_key, null);
		assert.match(readFileSync(config.oidcSigningKeyPath, "utf8"), /BEGIN PRIVATE KEY/);
		assert.equal(statSync(config.oidcSigningKeyPath).mode & 0o777, 0o600);

		// Simulate a pre-upgrade database: plaintext legacy row, no key file.
		const pair = generateKeyPairSync("ed25519");
		const legacyPrivate = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
		const legacyPublic = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
		database.connection.prepare("INSERT INTO oidc_keys (kid, private_key, public_key, created_at) VALUES (?, ?, ?, 1)")
			.run("legacykid", legacyPrivate, legacyPublic);
		rmSync(config.oidcSigningKeyPath);

		(new OidcProvider(service, config) as unknown as { ensureSigningKey(): unknown }).ensureSigningKey();
		assert.equal(readFileSync(config.oidcSigningKeyPath, "utf8").trim(), legacyPrivate.trim());
		const scrubbed = database.connection.prepare("SELECT private_key FROM oidc_keys WHERE kid = 'legacykid'").get() as { private_key: string | null };
		assert.equal(scrubbed.private_key, null);
	} finally {
		database.close();
		rmSync(directory, { recursive: true, force: true });
	}
});
