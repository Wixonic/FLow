import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { sign as cryptoSign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { AccountRecord, AccountService } from "./accounts.ts";
import type { IdConfig } from "./config.ts";
import { randomToken, safeEqual, sha256 } from "./crypto.ts";
import { IdError, invalidInput } from "./errors.ts";

export interface OidcClient {
	readonly clientId: string;
	readonly clientName: string | null;
	readonly redirectUris: readonly string[];
	readonly hasSecret: boolean;
	readonly trusted: boolean;
	readonly createdAt: number;
}

export interface OidcClientRegistration {
	readonly client_id: string;
	readonly client_name: string | null;
	readonly redirect_uris: string[];
	readonly token_endpoint_auth_method: "none" | "client_secret_basic" | "client_secret_post";
	readonly client_id_issued_at: number;
	readonly client_secret?: string;
	readonly client_secret_expires_at?: number;
}

export interface OidcAuthorizationParameters {
	readonly clientId: string;
	readonly redirectUri: string;
	readonly scope: string;
	readonly state: string | null;
	readonly nonce: string | null;
	readonly codeChallenge: string;
	readonly authTime: number;
}

export interface OidcTokenResponse {
	readonly access_token: string;
	readonly token_type: "Bearer";
	readonly expires_in: number;
	readonly id_token: string;
	readonly scope: string;
}

interface ClientRow {
	client_id: string;
	client_name: string | null;
	redirect_uris: string;
	client_secret_hash: string | null;
	trusted: number;
	created_at: number;
}

interface CodeRow {
	client_id: string;
	account_id: string;
	redirect_uri: string;
	scope: string;
	nonce: string | null;
	code_challenge: string;
	auth_time: number;
	expires_at: number;
	used_at: number | null;
}

interface RequestRow extends CodeRow {
	request_id: string;
	state: string | null;
}

interface TokenRow {
	client_id: string;
	account_id: string;
	scope: string;
	nonce: string | null;
	expires_at: number;
	revoked_at: number | null;
}

interface SigningKey {
	readonly kid: string;
	readonly privateKey: string;
	readonly publicKey: string;
}

const base64url = (value: string | Buffer): string => Buffer.from(value).toString("base64url");

const normalizeRedirectUris = (raw: unknown): string[] => {
	if (!Array.isArray(raw) || raw.length === 0) throw invalidInput("redirect_uris must contain at least one URI.");
	if (raw.length > 10) throw invalidInput("Too many redirect URIs.");
	const result: string[] = [];
	for (const entry of raw) {
		if (typeof entry !== "string" || entry.length === 0 || entry.length > 512) throw invalidInput("Invalid redirect URI.");
		let url: URL;
		try {
			url = new URL(entry);
		} catch {
			throw invalidInput("Invalid redirect URI.");
		}
		if (url.hash !== "") throw invalidInput("Redirect URIs must not contain a fragment.");
		if (url.username !== "" || url.password !== "") throw invalidInput("Invalid redirect URI.");
		const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
		if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw invalidInput("Redirect URIs must use https.");
		result.push(url.toString());
	}
	return result;
};

const isLocal = (hostname: string) => hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";

export class OidcProvider {
	private readonly service: AccountService;
	private readonly config: IdConfig;
	private readonly clock: () => number;
	private signingKeyCache: SigningKey | null = null;

	constructor(service: AccountService, config: IdConfig, options: { clock?: () => number } = {}) {
		this.service = service;
		this.config = config;
		this.clock = options.clock ?? service.now.bind(service);
	}

	private kidForPublicKey(publicKey: string): string {
		const jwk = createPublicKey(publicKey).export({ format: "jwk" }) as { x?: string };
		return sha256(String(jwk.x ?? publicKey)).slice(0, 16);
	}

	private readSigningKeyFile(keyPath: string): SigningKey | null {
		if (!existsSync(keyPath)) return null;
		const privateKey = readFileSync(keyPath, "utf8").trim();
		const publicKey = createPublicKey(createPrivateKey(privateKey)).export({ type: "spki", format: "pem" }).toString();
		return { kid: this.kidForPublicKey(publicKey), privateKey: `${privateKey}\n`, publicKey };
	}

	private writeSigningKeyFile(keyPath: string, privateKey: string): void {
		mkdirSync(path.dirname(keyPath), { recursive: true });
		writeFileSync(keyPath, privateKey.endsWith("\n") ? privateKey : `${privateKey}\n`, { mode: 0o600, flag: "wx" });
	}

	private legacyDbSigningKey(): SigningKey | undefined {
		const row = this.service.database.connection.prepare(
			"SELECT kid, private_key, public_key FROM oidc_keys WHERE private_key IS NOT NULL AND private_key <> '' ORDER BY created_at ASC LIMIT 1"
		).get() as unknown as { kid: string; private_key: string; public_key: string } | undefined;
		return row ? { kid: row.kid, privateKey: row.private_key, publicKey: row.public_key } : undefined;
	}

	private scrubLegacyPrivateKeys(): void {
		this.service.database.connection.prepare("UPDATE oidc_keys SET private_key = NULL WHERE private_key IS NOT NULL").run();
		try {
			this.service.database.connection.exec("VACUUM");
		} catch {
			// Already scrubbed logically; a later non-transactional VACUUM purges the pages.
		}
	}

	private ensureKeyRow(key: SigningKey): void {
		this.service.database.connection.prepare(
			"INSERT INTO oidc_keys (kid, private_key, public_key, created_at) VALUES (?, NULL, ?, ?) ON CONFLICT (kid) DO NOTHING"
		).run(key.kid, key.publicKey, this.clock());
	}

	private ensureSigningKey(): SigningKey {
		if (this.signingKeyCache) return this.signingKeyCache;
		const keyPath = this.config.oidcSigningKeyPath;

		// File-backed production mode: the private key lives in a 0600 PEM file next to the database, never in the database itself. Legacy plaintext rows are exported once.
		if (keyPath) {
			const fromFile = this.readSigningKeyFile(keyPath);
			if (fromFile) {
				this.ensureKeyRow(fromFile);
				this.signingKeyCache = fromFile;
				return fromFile;
			}

			const legacy = this.legacyDbSigningKey();
			if (legacy) {
				this.writeSigningKeyFile(keyPath, legacy.privateKey);
				this.scrubLegacyPrivateKeys();
				this.signingKeyCache = legacy;
				return legacy;
			}

			const pair = generateKeyPairSync("ed25519");
			const privateKey = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
			const publicKey = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
			try {
				this.writeSigningKeyFile(keyPath, privateKey);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") {
					const raced = this.readSigningKeyFile(keyPath);
					if (raced) {
						this.ensureKeyRow(raced);
						this.signingKeyCache = raced;
						return raced;
					}
				}
				throw error;
			}
			this.signingKeyCache = { kid: this.kidForPublicKey(publicKey), privateKey, publicKey };
			this.ensureKeyRow(this.signingKeyCache);
			return this.signingKeyCache;
		}

		// In-memory mode (tests): the database itself is ephemeral, so it stays the key store.
		const existing = this.legacyDbSigningKey();
		if (existing) {
			this.signingKeyCache = existing;
			return existing;
		}
		const pair = generateKeyPairSync("ed25519");
		const privateKey = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
		const publicKey = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
		const kid = this.kidForPublicKey(publicKey);
		this.service.database.connection.prepare("INSERT INTO oidc_keys (kid, private_key, public_key, created_at) VALUES (?, ?, ?, ?)").run(kid, privateKey, publicKey, this.clock());
		this.signingKeyCache = { kid, privateKey, publicKey };
		return this.signingKeyCache;
	}

	discovery(): Record<string, unknown> {
		return {
			issuer: this.config.issuer,
			authorization_endpoint: `${this.config.issuer}/oauth2/authorize`,
			token_endpoint: `${this.config.issuer}/oauth2/token`,
			userinfo_endpoint: `${this.config.issuer}/oauth2/userinfo`,
			jwks_uri: `${this.config.issuer}/oauth2/jwks`,
			registration_endpoint: `${this.config.issuer}/oauth2/register`,
			revocation_endpoint: `${this.config.issuer}/oauth2/revoke`,
			response_types_supported: ["code"],
			grant_types_supported: ["authorization_code"],
			subject_types_supported: ["public"],
			id_token_signing_alg_values_supported: ["EdDSA"],
			scopes_supported: ["openid", "profile", "email"],
			claims_supported: ["sub", "iss", "aud", "exp", "iat", "auth_time", "nonce", "preferred_username", "name", "email", "email_verified"],
			token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
			code_challenge_methods_supported: ["S256"]
		};
	}

	jwks(): Record<string, unknown> {
		const rows = this.service.database.connection.prepare("SELECT kid, public_key FROM oidc_keys ORDER BY created_at ASC").all() as unknown as Array<{ kid: string; public_key: string }>;
		if (rows.length === 0) this.ensureSigningKey();
		const keys = (rows.length === 0
			? this.service.database.connection.prepare("SELECT kid, public_key FROM oidc_keys ORDER BY created_at ASC").all()
			: rows) as unknown as Array<{ kid: string; public_key: string }>;
		return {
			keys: keys.map((row) => {
				const jwk = createPublicKey(row.public_key).export({ format: "jwk" }) as Record<string, unknown>;
				return { ...jwk, kid: row.kid, use: "sig", alg: "EdDSA" };
			})
		};
	}

	registerClient(input: { clientName?: unknown; redirectUris?: unknown; tokenEndpointAuthMethod?: unknown; trusted?: boolean }): OidcClientRegistration {
		const clientName = input.clientName === undefined || input.clientName === null
			? null
			: typeof input.clientName === "string" && input.clientName.trim() !== ""
				? input.clientName.trim().slice(0, 120)
				: (() => { throw invalidInput("client_name must be text."); })();
		const redirectUris = normalizeRedirectUris(input.redirectUris);
		const methodInput = input.tokenEndpointAuthMethod;
		if (methodInput !== undefined && methodInput !== "none" && methodInput !== "client_secret_basic" && methodInput !== "client_secret_post") {
			throw invalidInput("Unsupported token_endpoint_auth_method.");
		}
		const method = (methodInput ?? "none") as "none" | "client_secret_basic" | "client_secret_post";
		const clientId = `flow_id_${randomToken(12)}`;
		const clientSecret = method === "none" ? undefined : randomToken(32);
		const now = this.clock();
		this.service.database.connection.prepare(
			"INSERT INTO oidc_clients (client_id, client_name, redirect_uris, client_secret_hash, trusted, created_at) VALUES (?, ?, ?, ?, ?, ?)"
		).run(clientId, clientName, JSON.stringify(redirectUris), clientSecret ? sha256(clientSecret) : null, input.trusted === true ? 1 : 0, now);

		return {
			client_id: clientId,
			client_name: clientName,
			redirect_uris: redirectUris,
			token_endpoint_auth_method: method,
			client_id_issued_at: Math.floor(now / 1000),
			...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {})
		};
	}

	getClient(clientId: string): OidcClient | null {
		const row = this.service.database.connection.prepare(
			"SELECT client_id, client_name, redirect_uris, client_secret_hash, trusted, created_at FROM oidc_clients WHERE client_id = ?"
		).get(clientId) as unknown as ClientRow | undefined;
		if (!row) return null;
		let redirectUris: string[] = [];
		try {
			const parsed: unknown = JSON.parse(row.redirect_uris);
			if (Array.isArray(parsed)) redirectUris = parsed.filter((entry): entry is string => typeof entry === "string");
		} catch {
			redirectUris = [];
		}
		return {
			clientId: row.client_id,
			clientName: row.client_name,
			redirectUris,
			hasSecret: row.client_secret_hash !== null,
			trusted: row.trusted === 1,
			createdAt: row.created_at
		};
	}

	validateAuthorizationQuery(input: {
		clientId: string | null;
		redirectUri: string | null;
		responseType: string | null;
		scope: string | null;
		state: string | null;
		nonce: string | null;
		codeChallenge: string | null;
		codeChallengeMethod: string | null;
	}): { client: OidcClient; parameters: Omit<OidcAuthorizationParameters, "authTime"> } {
		if (!input.clientId) throw new IdError("INVALID_CLIENT", 400, "Missing client_id.");
		const client = this.getClient(input.clientId);
		if (!client) throw new IdError("INVALID_CLIENT", 400, "Unknown client_id.");
		if (!input.redirectUri || !client.redirectUris.includes(input.redirectUri)) throw new IdError("INVALID_REDIRECT_URI", 400, "Redirect URI is not registered for this client.");
		if (input.responseType !== "code") throw new IdError("INVALID_INPUT", 400, "Only response_type=code is supported.");
		if ((input.codeChallengeMethod ?? "S256") !== "S256" || !input.codeChallenge || !/^[A-Za-z0-9_-]{43,128}$/.test(input.codeChallenge)) {
			throw new IdError("INVALID_INPUT", 400, "A valid S256 PKCE code_challenge is required.");
		}
		const scopeParts = [...new Set((input.scope ?? "openid").trim().split(/\s+/).filter((part) => part !== ""))];
		const allowedScopes = new Set(["openid", "profile", "email", "offline_access"]);
		if (scopeParts.length === 0 || scopeParts.length > 8 || !scopeParts.includes("openid") || scopeParts.some((part) => !allowedScopes.has(part))) {
			throw new IdError("INVALID_INPUT", 400, "Invalid scope.");
		}
		const scope = scopeParts.join(" ");
		return {
			client,
			parameters: {
				clientId: client.clientId,
				redirectUri: input.redirectUri,
				scope,
				state: input.state,
				nonce: input.nonce,
				codeChallenge: input.codeChallenge
			}
		};
	}

	hasConsentGrant(accountId: string, clientId: string): boolean {
		const row = this.service.database.connection.prepare(
			"SELECT 1 AS found FROM oidc_consent_grants WHERE account_id = ? AND client_id = ?"
		).get(accountId, clientId);
		return Boolean(row);
	}

	private issueCodeRow(accountId: string, parameters: OidcAuthorizationParameters): string {
		const code = randomToken(32);
		const now = this.clock();
		this.service.database.connection.prepare(
			"INSERT INTO oidc_codes (code_hash, client_id, account_id, redirect_uri, scope, nonce, code_challenge, auth_time, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
		).run(sha256(code), parameters.clientId, accountId, parameters.redirectUri, parameters.scope, parameters.nonce, parameters.codeChallenge, parameters.authTime, now, now + this.config.oidcCodeTtlMs);
		return code;
	}

	buildRedirectUrl(redirectUri: string, params: { code?: string; state?: string | null; error?: string; errorDescription?: string }): string {
		const url = new URL(redirectUri);
		if (params.code) url.searchParams.set("code", params.code);
		if (params.state) url.searchParams.set("state", params.state);
		if (params.error) url.searchParams.set("error", params.error);
		if (params.errorDescription) url.searchParams.set("error_description", params.errorDescription);
		return url.toString();
	}

	issueAuthorizationCode(accountId: string, parameters: OidcAuthorizationParameters): { code: string; redirectUrl: string } {
		const account = this.service.getAccount(accountId);
		if (!account || account.status !== "active") throw new IdError("UNAUTHENTICATED", 401, "Sign in to continue.");
		const code = this.issueCodeRow(accountId, parameters);
		return { code, redirectUrl: this.buildRedirectUrl(parameters.redirectUri, { code, state: parameters.state }) };
	}

	createConsentRequest(accountId: string, parameters: OidcAuthorizationParameters): { requestId: string; expiresAt: number } {
		const requestId = randomToken(24);
		const now = this.clock();
		const expiresAt = now + this.config.oidcConsentTtlMs;
		this.service.database.connection.prepare(
			"INSERT INTO oidc_authorization_requests (request_id, client_id, account_id, redirect_uri, scope, state, nonce, code_challenge, auth_time, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
		).run(requestId, parameters.clientId, accountId, parameters.redirectUri, parameters.scope, parameters.state, parameters.nonce, parameters.codeChallenge, parameters.authTime, now, expiresAt);
		return { requestId, expiresAt };
	}

	getConsentRequest(accountId: string, requestId: string): { clientId: string; clientName: string | null; scope: string; expiresAt: number } | null {
		if (requestId.length < 10 || requestId.length > 256) return null;
		const row = this.service.database.connection.prepare(
			"SELECT client_id, scope, expires_at FROM oidc_authorization_requests WHERE request_id = ? AND account_id = ? AND expires_at > ?"
		).get(requestId, accountId, this.clock()) as { client_id: string; scope: string; expires_at: number } | undefined;
		if (!row) return null;
		const client = this.getClient(row.client_id);
		return { clientId: row.client_id, clientName: client?.clientName ?? null, scope: row.scope, expiresAt: row.expires_at };
	}

	decideConsent(accountId: string, input: { requestId: unknown; decision: unknown }): { redirectUrl: string } {
		const requestId = typeof input.requestId === "string" ? input.requestId : "";
		if (requestId.length < 10 || requestId.length > 256) throw new IdError("INVALID_INPUT", 400, "Invalid consent request.");
		const decision = input.decision === "allow" || input.decision === true ? "allow" : input.decision === "deny" || input.decision === false ? "deny" : null;
		if (!decision) throw new IdError("INVALID_INPUT", 400, "Invalid consent decision.");
		const now = this.clock();

		return this.service.database.transaction(() => {
			const row = this.service.database.connection.prepare(
				"SELECT request_id, client_id, account_id, redirect_uri, scope, state, nonce, code_challenge, auth_time, expires_at FROM oidc_authorization_requests WHERE request_id = ? AND account_id = ?"
			).get(requestId, accountId) as unknown as RequestRow | undefined;
			if (!row || row.expires_at <= now) {
				if (row) this.service.database.connection.prepare("DELETE FROM oidc_authorization_requests WHERE request_id = ?").run(requestId);
				throw new IdError("INVALID_GRANT", 400, "This authorization request has expired.");
			}
			this.service.database.connection.prepare("DELETE FROM oidc_authorization_requests WHERE request_id = ?").run(requestId);
			if (decision === "deny") {
				return { redirectUrl: this.buildRedirectUrl(row.redirect_uri, { error: "access_denied", errorDescription: "The user denied the authorization request.", state: row.state }) };
			}
			this.service.database.connection.prepare(
				"INSERT OR IGNORE INTO oidc_consent_grants (account_id, client_id, created_at) VALUES (?, ?, ?)"
			).run(accountId, row.client_id, now);
			const code = this.issueCodeRow(accountId, {
				clientId: row.client_id,
				redirectUri: row.redirect_uri,
				scope: row.scope,
				state: row.state,
				nonce: row.nonce,
				codeChallenge: row.code_challenge,
				authTime: row.auth_time
			});
			return { redirectUrl: this.buildRedirectUrl(row.redirect_uri, { code, state: row.state }) };
		});
	}

	verifyClientAuthentication(clientIdInput: string | null, clientSecret: string | null): OidcClient {
		if (!clientIdInput) throw new IdError("INVALID_CLIENT", 401, "Missing client_id.");
		const row = this.service.database.connection.prepare(
			"SELECT client_id, client_name, redirect_uris, client_secret_hash, trusted, created_at FROM oidc_clients WHERE client_id = ?"
		).get(clientIdInput) as unknown as ClientRow | undefined;
		if (!row) throw new IdError("INVALID_CLIENT", 401, "Unknown client_id.");
		if (row.client_secret_hash !== null) {
			if (clientSecret === null || !safeEqual(sha256(clientSecret), row.client_secret_hash)) throw new IdError("INVALID_CLIENT", 401, "Invalid client credentials.");
		}
		const client = this.getClient(row.client_id);
		if (!client) throw new IdError("INVALID_CLIENT", 401, "Unknown client_id.");
		return client;
	}

	private claimsForAccount(account: AccountRecord, clientId: string, nonce: string | null, authTime: number, scope: string): Record<string, unknown> {
		const nowSeconds = Math.floor(this.clock() / 1000);
		const scopes = new Set(scope.split(/\s+/));
		return {
			iss: this.config.issuer,
			sub: account.id,
			aud: clientId,
			exp: nowSeconds + Math.floor(this.config.oidcTokenTtlMs / 1000),
			iat: nowSeconds,
			auth_time: Math.floor(authTime / 1000),
			...(nonce ? { nonce } : {}),
			...(scopes.has("profile") && account.handle ? { preferred_username: account.handle } : {}),
			...(scopes.has("profile") ? { name: account.displayName } : {}),
			...(scopes.has("email") ? { email: account.email, email_verified: account.emailVerifiedAt !== null } : {})
		};
	}

	signJwt(payload: Record<string, unknown>, options: { typ?: string; kid?: string } = {}): string {
		const key = this.ensureSigningKey();
		const header = { alg: "EdDSA", typ: options.typ ?? "JWT", kid: options.kid ?? key.kid };
		const encodedHeader = base64url(JSON.stringify(header));
		const encodedPayload = base64url(JSON.stringify(payload));
		const signingInput = `${encodedHeader}.${encodedPayload}`;
		const signature = cryptoSign(null, Buffer.from(signingInput, "utf8"), createPrivateKey(key.privateKey));
		return `${signingInput}.${base64url(signature)}`;
	}

	exchangeCode(input: { code: unknown; clientId: string | null; clientSecret: string | null; redirectUri: unknown; codeVerifier: unknown }): OidcTokenResponse {
		if (typeof input.code !== "string" || input.code.length < 20 || input.code.length > 256) throw new IdError("INVALID_GRANT", 400, "Invalid authorization code.");
		const client = this.verifyClientAuthentication(input.clientId, input.clientSecret);
		if (typeof input.redirectUri !== "string" || input.redirectUri === "") throw new IdError("INVALID_GRANT", 400, "Missing redirect_uri.");
		if (typeof input.codeVerifier !== "string" || !/^[A-Za-z0-9._~-]{43,128}$/.test(input.codeVerifier)) throw new IdError("INVALID_GRANT", 400, "Missing or invalid code_verifier.");
		const codeVerifier = input.codeVerifier;
		const redirectUri = input.redirectUri;
		const now = this.clock();
		const codeHash = sha256(input.code);

		const row = this.service.database.connection.prepare(
			"SELECT client_id, account_id, redirect_uri, scope, nonce, code_challenge, auth_time, expires_at, used_at FROM oidc_codes WHERE code_hash = ?"
		).get(codeHash) as unknown as CodeRow | undefined;
		if (!row || row.used_at !== null || row.expires_at <= now) throw new IdError("INVALID_GRANT", 400, "Unknown or expired authorization code.");
		this.service.database.connection.prepare("UPDATE oidc_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL").run(now, codeHash);
		if (row.client_id !== client.clientId) throw new IdError("INVALID_GRANT", 400, "Client does not match the authorization code.");
		if (row.redirect_uri !== redirectUri) throw new IdError("INVALID_GRANT", 400, "Redirect URI does not match.");
		const challenge = createHash("sha256").update(codeVerifier, "utf8").digest("base64url");
		if (!safeEqual(challenge, row.code_challenge)) throw new IdError("INVALID_GRANT", 400, "PKCE verification failed.");
		const accountRecord = this.service.getAccount(row.account_id);
		if (!accountRecord || accountRecord.status !== "active") throw new IdError("INVALID_GRANT", 400, "The account is no longer active.");
		const accessToken = randomToken(32);
		this.service.database.connection.prepare(
			"INSERT INTO oidc_tokens (token_hash, client_id, account_id, scope, nonce, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
		).run(sha256(accessToken), row.client_id, row.account_id, row.scope, row.nonce, now, now + this.config.oidcTokenTtlMs);

		const idToken = this.signJwt(this.claimsForAccount(accountRecord, row.client_id, row.nonce, row.auth_time, row.scope));
		const account = { account: accountRecord, row, accessToken, idToken };

		return {
			access_token: account.accessToken,
			token_type: "Bearer",
			expires_in: Math.floor(this.config.oidcTokenTtlMs / 1000),
			id_token: account.idToken,
			scope: account.row.scope
		};
	}

	getUserInfo(accessToken: string): Record<string, unknown> {
		const now = this.clock();
		const row = this.service.database.connection.prepare(
			"SELECT client_id, account_id, scope, nonce, expires_at, revoked_at FROM oidc_tokens WHERE token_hash = ?"
		).get(sha256(accessToken)) as unknown as TokenRow | undefined;
		if (!row || row.revoked_at !== null || row.expires_at <= now) throw new IdError("UNAUTHENTICATED", 401, "Invalid or expired access token.");
		const account = this.service.getAccount(row.account_id);
		if (!account || account.status !== "active") throw new IdError("UNAUTHENTICATED", 401, "Invalid or expired access token.");
		const scopes = new Set(row.scope.split(/\s+/));
		return {
			sub: account.id,
			...(scopes.has("profile") && account.handle ? { preferred_username: account.handle } : {}),
			...(scopes.has("profile") ? { name: account.displayName } : {}),
			...(scopes.has("email") ? { email: account.email, email_verified: account.emailVerifiedAt !== null } : {})
		};
	}

	revokeToken(token: unknown, clientId: string | null = null, clientSecret: string | null = null): void {
		if (typeof token !== "string" || token.length < 10 || token.length > 512) return;
		const tokenHash = sha256(token);
		const row = this.service.database.connection.prepare(
			"SELECT client_id FROM oidc_tokens WHERE token_hash = ?"
		).get(tokenHash) as { client_id: string } | undefined;
		if (!row) return;
		const client = this.getClient(row.client_id);
		if (client) {
			const secretRow = this.service.database.connection.prepare("SELECT client_secret_hash FROM oidc_clients WHERE client_id = ?").get(row.client_id) as { client_secret_hash: string | null } | undefined;
			if (secretRow?.client_secret_hash) {
				const authenticated = this.verifyClientAuthentication(clientId, clientSecret);
				if (authenticated.clientId !== row.client_id) throw new IdError("INVALID_CLIENT", 401, "Invalid client credentials.");
			}
		}
		this.service.database.connection.prepare(
			"UPDATE oidc_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL"
		).run(this.clock(), tokenHash);
	}

	// Exposed for tests and internal helpers.
	createCodeVerifier(): string {
		return randomToken(48);
	}

	createCodeChallenge(verifier: string): string {
		return createHash("sha256").update(verifier, "utf8").digest("base64url");
	}

	async cleanup(): Promise<void> {
		const now = this.clock();
		this.service.database.connection.prepare("DELETE FROM oidc_codes WHERE expires_at <= ? OR used_at IS NOT NULL").run(now);
		this.service.database.connection.prepare("DELETE FROM oidc_authorization_requests WHERE expires_at <= ?").run(now);
	}

	issueRequestId(): string {
		return randomUUID();
	}
}

export const isLocalRedirectHost = isLocal;
