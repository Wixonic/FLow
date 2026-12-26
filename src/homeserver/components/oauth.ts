import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { ErrorCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";
import { BaseComponent } from "../lib/base.ts";
import { database } from "../lib/database.ts";
import { ErrorResponse } from "../lib/route.ts";

import { AccessToken } from "./access-token.ts";
import { Client } from "./client.ts";
import { Device } from "./device.ts";
import { User } from "./user.ts";

// OAuth-shaped error for the token/device-authorization endpoints. Clients
// (matrix-js-sdk, rust-sdk) branch on the RFC 6749/8628 `error` field, so
// these must not use the Matrix errcode shape.
export class OAuthError extends Error {
	readonly error: string;
	readonly status: number;

	constructor(error: string, description: string, status: number = 400) {
		super(description);
		this.error = error;
		this.status = status;
	};

	toResponse(): Response {
		return Response.json({
			error: this.error,
			error_description: this.message
		}, {
			status: this.status
		});
	};
};

interface OAuthClientRow {
	client_id: string;
	client_name: string | null;
	redirect_uris: string;
};

interface DeviceGrantRow {
	device_code_hash: string;
	user_code_hash: string;
	client_id: string;
	scope: string;
	device_identifier: string;
	status: string;
	user_identifier: string | null;
	created_at: number;
	expires_at: number;
	last_polled_at: number | null;
};

interface AuthorizationCodeRow {
	code_hash: string;
	client_id: string;
	user_identifier: string;
	redirect_uri: string;
	scope: string;
	device_identifier: string;
	code_challenge: string;
	expires_at: number;
};

interface RefreshTokenRow {
	token_hash: string;
	user_identifier: string;
	device_identifier: string;
	client_id: string;
	scope: string;
	expires_at: number;
	revoked_at: number | null;
};

const userCodeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const userCodeLength = 8;
const deviceScopePrefix = "urn:matrix:client:device:";

function hash(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
};

function randomToken(bytes: number): string {
	return randomBytes(bytes).toString("base64url");
};

function requireString(value: string | undefined, field: string): string {
	if (value === undefined || value === "") throw new OAuthError("invalid_request", `Missing ${field}.`);

	return value;
};

// Homeserver-provided OAuth 2.0 for Matrix clients: auth metadata discovery,
// dynamic client registration, the device authorization grant used by QR
// login (MSC4108), and the authorization code grant used by browser (OIDC)
// login. Login/consent itself happens in the web interface on
// flow.wixonic.fr, which calls the authenticated approval endpoints here;
// this core never serves HTML. Access tokens are ordinary FLow sessions
// created through Client.create.
export class OAuth extends BaseComponent {
	static issuer(): string {
		return configuration.oauth.apiBaseUrl;
	};

	static metadata(): Record<string, unknown> {
		const issuer = OAuth.issuer();

		return {
			issuer,
			authorization_endpoint: `${configuration.oauth.webBaseUrl}/oauth/authorize/`,
			token_endpoint: `${issuer}/_matrix/client/v1/oauth2/token`,
			device_authorization_endpoint: `${issuer}/_matrix/client/v1/oauth2/device_authorization`,
			registration_endpoint: `${issuer}/_matrix/client/v1/oauth2/register`,
			revocation_endpoint: `${issuer}/_matrix/client/v1/oauth2/revoke`,
			grant_types_supported: ["authorization_code", "refresh_token", "device_authorization_grant"],
			response_types_supported: ["code"],
			response_modes_supported: ["query", "fragment"],
			code_challenge_methods_supported: ["S256"],
			token_endpoint_auth_methods_supported: ["none"],
			scopes_supported: ["urn:matrix:client:api:*", "urn:matrix:client:device:*"],
			subject_types_supported: ["public"]
		};
	};

	static registerClient(body: Record<string, unknown>): Record<string, unknown> {
		const clientName = typeof body.client_name === "string" && body.client_name !== "" ? body.client_name : null;

		let redirectUris: string[] = [];

		if (body.redirect_uris !== undefined) {
			if (!Array.isArray(body.redirect_uris) || body.redirect_uris.some((uri) => typeof uri !== "string" || uri === "")) throw new OAuthError("invalid_redirect_uri", "redirect_uris must be an array of non-empty strings.");

			redirectUris = [...body.redirect_uris] as string[];
		}

		const clientId = `flow_${randomBytes(16).toString("base64url")}`;
		const now = Date.now();

		database.connection.prepare(`
			INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at)
			VALUES (?, ?, ?, ?)
		`).run(clientId, clientName, JSON.stringify(redirectUris), now);

		return {
			client_id: clientId,
			client_name: clientName,
			redirect_uris: redirectUris,
			grant_types: ["authorization_code", "refresh_token", "device_authorization_grant"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			client_id_issued_at: Math.floor(now / 1000)
		};
	};

	static startDeviceAuthorization(form: URLSearchParams): Record<string, unknown> {
		const clientId = requireString(form.get("client_id") ?? undefined, "client_id");
		const scope = form.get("scope") ?? "";

		OAuth.ensureClient(clientId);

		const deviceIdentifier = OAuth.deviceIdFromScope(scope) ?? Device.generateIdentifier();

		try {
			Device.validateIdentifier(deviceIdentifier);
		} catch {
			throw new OAuthError("invalid_scope", "The device identifier in the scope is invalid.");
		}

		const deviceCode = randomToken(32);
		const userCode = OAuth.generateUserCode();
		const now = Date.now();
		const expiresAt = now + configuration.oauth.deviceAuthorizationTtlMilliseconds;

		database.connection.prepare(`
			INSERT INTO oauth_device_grants (device_code_hash, user_code_hash, client_id, scope, device_identifier, status, created_at, expires_at, last_polled_at)
			VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, NULL)
		`).run(hash(deviceCode), hash(OAuth.normalizeUserCode(userCode)), clientId, scope, deviceIdentifier, now, expiresAt);

		const verificationUri = `${configuration.oauth.webBaseUrl}/qr-login/`;
		const interval = configuration.oauth.deviceAuthorizationPollIntervalSeconds;

		return {
			device_code: deviceCode,
			user_code: userCode,
			verification_uri: verificationUri,
			verification_uri_complete: `${verificationUri}?user_code=${encodeURIComponent(userCode)}`,
			expires_in: Math.floor(configuration.oauth.deviceAuthorizationTtlMilliseconds / 1000),
			interval
		};
	};

	// Called by the web consent page (authenticated as the approving user).
	static decideDeviceAuthorization(userIdentifier: string, body: Record<string, unknown>, decision: "approved" | "denied"): Record<string, unknown> {
		const userCode = typeof body.user_code === "string" ? body.user_code : "";

		if (userCode === "") throw new ErrorResponse("Missing user_code.", {
			errcode: ErrorCode.InvalidParameter
		});

		const row = database.connection.prepare(`
			SELECT device_code_hash, status, expires_at FROM oauth_device_grants WHERE user_code_hash = ?
		`).get(hash(OAuth.normalizeUserCode(userCode))) as unknown as DeviceGrantRow | undefined;

		if (!row || row.status !== "pending" || Number(row.expires_at) <= Date.now()) throw new ErrorResponse("Unknown or expired user code.", {
			errcode: ErrorCode.NotFound
		});

		database.connection.prepare(`
			UPDATE oauth_device_grants SET status = ?, user_identifier = ? WHERE device_code_hash = ?
		`).run(decision, userIdentifier, row.device_code_hash);

		return {
			status: decision
		};
	};

	// Authenticated lookup for the QR login page, so it can name the
	// requesting client before the user approves. Pending grants only.
	static deviceAuthorizationInformation(userCode: string): Record<string, unknown> {
		if (userCode === "") throw new ErrorResponse("Missing user_code.", {
			errcode: ErrorCode.InvalidParameter
		});

		const row = database.connection.prepare(`
			SELECT client_id, scope, device_identifier, status, expires_at FROM oauth_device_grants WHERE user_code_hash = ?
		`).get(hash(OAuth.normalizeUserCode(userCode))) as unknown as DeviceGrantRow | undefined;

		if (!row || row.status !== "pending" || Number(row.expires_at) <= Date.now()) throw new ErrorResponse("Unknown or expired user code.", {
			errcode: ErrorCode.NotFound
		});

		const clientRow = database.connection.prepare("SELECT client_name FROM oauth_clients WHERE client_id = ?").get(row.client_id) as unknown as { client_name: string | null } | undefined;

		return {
			client_id: row.client_id,
			client_name: clientRow?.client_name ?? null,
			scope: row.scope,
			device_identifier: row.device_identifier,
			expires_at: Number(row.expires_at)
		};
	};

	// Public display name lookup for the web consent page: the client_id in
	// the authorization URL is random, so the page asks the server for the
	// client_name stored at dynamic registration time.
	static clientInformation(clientId: string): Record<string, unknown> {
		if (clientId === "") throw new ErrorResponse("Missing client_id.", {
			errcode: ErrorCode.InvalidParameter
		});

		const row = database.connection.prepare(`
			SELECT client_id, client_name FROM oauth_clients WHERE client_id = ?
		`).get(clientId) as unknown as { client_id: string; client_name: string | null } | undefined;

		if (!row) throw new ErrorResponse("Unknown OAuth client.", {
			errcode: ErrorCode.NotFound
		});

		return {
			client_id: row.client_id,
			client_name: row.client_name
		};
	};

	// Called by the web consent page after browser login (authorization code
	// grant). Returns the code and the redirect target for the browser.
	static issueAuthorizationCode(userIdentifier: string, body: Record<string, unknown>): Record<string, unknown> {
		const readString = (field: string): string => {
			const value = body[field];

			if (typeof value !== "string" || value === "") throw new ErrorResponse(`Missing ${field}.`, {
				errcode: ErrorCode.InvalidParameter
			});

			return value;
		};

		const clientId = readString("client_id");
		const redirectUri = readString("redirect_uri");
		const codeChallenge = readString("code_challenge");
		const scope = typeof body.scope === "string" ? body.scope : "";
		const state = typeof body.state === "string" ? body.state : undefined;
		const responseMode = typeof body.response_mode === "string" ? body.response_mode : "query";

		if (responseMode !== "query" && responseMode !== "fragment") throw new ErrorResponse("response_mode must be query or fragment.", {
			errcode: ErrorCode.InvalidParameter
		});

		if (body.code_challenge_method !== undefined && body.code_challenge_method !== "S256") throw new ErrorResponse("Only S256 code challenges are supported.", {
			errcode: ErrorCode.InvalidParameter
		});

		let redirect: URL;

		try {
			redirect = new URL(redirectUri);
		} catch {
			throw new ErrorResponse("redirect_uri is not a valid URL.", {
				errcode: ErrorCode.InvalidParameter
			});
		}

		if ((["javascript:", "data:", "vbscript:", "file:"] as const).includes(redirect.protocol.toLowerCase() as "javascript:")) throw new ErrorResponse("redirect_uri scheme is not allowed.", {
			errcode: ErrorCode.InvalidParameter
		});

		const client = OAuth.ensureClient(clientId);

		if (client.redirect_uris.length > 0 && !client.redirect_uris.includes(redirectUri)) throw new ErrorResponse("Redirect URI is not registered for this client.", {
			errcode: ErrorCode.InvalidParameter
		});

		const deviceIdentifier = OAuth.deviceIdFromScope(scope) ?? Device.generateIdentifier();

		try {
			Device.validateIdentifier(deviceIdentifier);
		} catch {
			throw new ErrorResponse("The device identifier in the scope is invalid.", {
				errcode: ErrorCode.InvalidParameter
			});
		}

		const code = randomToken(32);
		const now = Date.now();

		database.connection.prepare(`
			INSERT INTO oauth_codes (code_hash, client_id, user_identifier, redirect_uri, scope, device_identifier, code_challenge, created_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(hash(code), clientId, userIdentifier, redirectUri, scope, deviceIdentifier, codeChallenge, now, now + configuration.oauth.authorizationCodeTtlMilliseconds);

		const responseParameters = new URLSearchParams();

		responseParameters.set("code", code);
		if (state !== undefined) responseParameters.set("state", state);

		// Element reads code/state from the fragment only when it asks for
		// response_mode=fragment (its webapp ignores the query string), so
		// the requested mode must be honoured exactly. The stored code row
		// keeps the original redirect_uri: the token endpoint compares
		// against the plain URI the client sends back, without fragment.
		if (responseMode === "fragment") redirect.hash = responseParameters.toString();
		else for (const [name, value] of responseParameters) redirect.searchParams.set(name, value);

		return {
			code,
			redirect_uri: redirect.toString()
		};
	};

	static token(form: URLSearchParams): Record<string, unknown> {
		const grantType = form.get("grant_type");

		switch (grantType) {
			case "device_authorization_grant": return OAuth.deviceCodeToken(form);
			case "refresh_token": return OAuth.refreshTokenToken(form);
			case "authorization_code": return OAuth.authorizationCodeToken(form);
			default: throw new OAuthError("unsupported_grant_type", `Unsupported grant_type "${grantType ?? ""}".`);
		}
	};

	static revoke(form: URLSearchParams): void {
		const token = form.get("token") ?? "";
		const clientId = form.get("client_id") ?? "";

		if (token === "") return;

		if (token.startsWith("flow_refresh_")) {
			database.connection.prepare(`
				UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL
			`).run(Date.now(), hash(token));

			return;
		}

		// Revoke the access token; also drop any refresh tokens bound to the
		// same session so a revoked login cannot be refreshed back to life.
		const row = AccessToken.find(token);

		if (row) {
			AccessToken.delete(AccessToken.hash(token));
			database.connection.prepare(`
				UPDATE oauth_refresh_tokens SET revoked_at = ?
				WHERE user_identifier = ? AND device_identifier = ? AND revoked_at IS NULL
			`).run(Date.now(), row.user_identifier, row.device_identifier);
		}

		void clientId;
	};

	static cleanupExpired(): void {
		const now = Date.now();

		database.connection.prepare("DELETE FROM oauth_device_grants WHERE expires_at <= ? AND status = 'pending'").run(now);
		database.connection.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?").run(now);
		database.connection.prepare("DELETE FROM oauth_refresh_tokens WHERE expires_at <= ?").run(now);
	};

	private static deviceCodeToken(form: URLSearchParams): Record<string, unknown> {
		const deviceCode = requireString(form.get("device_code") ?? undefined, "device_code");
		const row = database.connection.prepare(`
			SELECT * FROM oauth_device_grants WHERE device_code_hash = ?
		`).get(hash(deviceCode)) as unknown as DeviceGrantRow | undefined;

		if (!row) throw new OAuthError("invalid_grant", "Unknown device code.");

		const now = Date.now();

		if (Number(row.expires_at) <= now) throw new OAuthError("expired_token", "The device authorization expired.");

		if (row.status === "denied") throw new OAuthError("access_denied", "The user denied the authorization request.");

		if (row.status !== "approved" || !row.user_identifier) {
			const intervalMilliseconds = configuration.oauth.deviceAuthorizationPollIntervalSeconds * 1000;

			if (row.last_polled_at !== null && now - Number(row.last_polled_at) < intervalMilliseconds) throw new OAuthError("slow_down", "Polling too frequently.");

			database.connection.prepare("UPDATE oauth_device_grants SET last_polled_at = ? WHERE device_code_hash = ?").run(now, row.device_code_hash);

			throw new OAuthError("authorization_pending", "The user has not yet approved the authorization request.");
		}

		const tokens = OAuth.issueTokens(row.user_identifier, row.device_identifier, row.client_id, row.scope);

		database.connection.prepare("DELETE FROM oauth_device_grants WHERE device_code_hash = ?").run(row.device_code_hash);

		return tokens;
	};

	private static refreshTokenToken(form: URLSearchParams): Record<string, unknown> {
		const refreshToken = requireString(form.get("refresh_token") ?? undefined, "refresh_token");
		const row = database.connection.prepare(`
			SELECT * FROM oauth_refresh_tokens WHERE token_hash = ?
		`).get(hash(refreshToken)) as unknown as RefreshTokenRow | undefined;

		// Rotation: a presented refresh token is single-use. Reuse of an
		// already-rotated token is treated as theft and kills the session.
		if (!row || row.revoked_at !== null || Number(row.expires_at) <= Date.now()) {
			if (row && row.revoked_at !== null) OAuth.revokeSession(row.user_identifier, row.device_identifier);

			throw new OAuthError("invalid_grant", "Unknown or revoked refresh token.");
		}

		const user = User.find(row.user_identifier);

		if (!user || user.isGhost || user.isDeactivated || !Device.find(row.user_identifier, row.device_identifier)) throw new OAuthError("invalid_grant", "The session is no longer valid.");

		database.connection.prepare("UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE token_hash = ?").run(Date.now(), row.token_hash);

		return OAuth.issueTokens(row.user_identifier, row.device_identifier, row.client_id, row.scope);
	};

	private static authorizationCodeToken(form: URLSearchParams): Record<string, unknown> {
		const code = requireString(form.get("code") ?? undefined, "code");
		const redirectUri = requireString(form.get("redirect_uri") ?? undefined, "redirect_uri");
		const codeVerifier = requireString(form.get("code_verifier") ?? undefined, "code_verifier");
		const clientId = form.get("client_id") ?? "";

		const row = database.connection.prepare(`
			SELECT * FROM oauth_codes WHERE code_hash = ?
		`).get(hash(code)) as unknown as AuthorizationCodeRow | undefined;

		if (!row) throw new OAuthError("invalid_grant", "Unknown authorization code.");

		// Codes are single-use whatever happens next.
		database.connection.prepare("DELETE FROM oauth_codes WHERE code_hash = ?").run(row.code_hash);

		if (Number(row.expires_at) <= Date.now()) throw new OAuthError("invalid_grant", "The authorization code expired.");
		if (clientId !== "" && clientId !== row.client_id) throw new OAuthError("invalid_grant", "Client does not match the authorization code.");
		if (redirectUri !== row.redirect_uri) throw new OAuthError("invalid_grant", "Redirect URI does not match.");

		const computedChallenge = createHash("sha256").update(codeVerifier, "utf8").digest("base64url");

		if (!OAuth.secureEqual(computedChallenge, row.code_challenge)) throw new OAuthError("invalid_grant", "PKCE verification failed.");

		return OAuth.issueTokens(row.user_identifier, row.device_identifier, row.client_id, row.scope);
	};

	private static issueTokens(userIdentifier: string, deviceIdentifier: string, clientId: string, scope: string): Record<string, unknown> {
		const clientRow = database.connection.prepare("SELECT client_name FROM oauth_clients WHERE client_id = ?").get(clientId) as unknown as { client_name: string | null } | undefined;
		const credentials = Client.create({
			userIdentifier,
			deviceIdentifier,
			deviceDisplayName: clientRow?.client_name ?? null
		});

		const refreshToken = `flow_refresh_${randomToken(32)}`;
		const now = Date.now();

		database.connection.prepare(`
			INSERT INTO oauth_refresh_tokens (token_hash, user_identifier, device_identifier, client_id, scope, created_at, expires_at, revoked_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
		`).run(hash(refreshToken), userIdentifier, deviceIdentifier, clientId, scope, now, now + configuration.oauth.refreshTokenTtlMilliseconds);

		return {
			access_token: credentials.accessToken,
			token_type: "Bearer",
			refresh_token: refreshToken,
			scope
		};
	};

	private static revokeSession(userIdentifier: string, deviceIdentifier: string): void {
		database.transaction(() => {
			Client.revokeDevice(userIdentifier, deviceIdentifier);
			database.connection.prepare(`
				UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE user_identifier = ? AND device_identifier = ? AND revoked_at IS NULL
			`).run(Date.now(), userIdentifier, deviceIdentifier);
		});
	};

	private static ensureClient(clientId: string): { client_name: string | null; redirect_uris: string[] } {
		const row = database.connection.prepare(`
			SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = ?
		`).get(clientId) as unknown as OAuthClientRow | undefined;

		if (row) {
			const parsed: unknown = JSON.parse(row.redirect_uris);

			return {
				client_name: row.client_name,
				redirect_uris: Array.isArray(parsed) ? parsed.filter((uri): uri is string => typeof uri === "string") : []
			};
		}

		// Public Matrix clients register dynamically before use; accepting an
		// unknown client_id here keeps interop with clients that use a fixed
		// identifier, at no security cost (the user still approves on the
		// consent page, and tokens are bound to the resulting device).
		database.connection.prepare(`
			INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, NULL, '[]', ?)
		`).run(clientId, Date.now());

		return {
			client_name: null,
			redirect_uris: []
		};
	};

	private static deviceIdFromScope(scope: string): string | undefined {
		for (const token of scope.split(/\s+/)) {
			if (token.startsWith(deviceScopePrefix) && token.length > deviceScopePrefix.length) return token.slice(deviceScopePrefix.length);
		}

		return undefined;
	};

	private static generateUserCode(): string {
		let code = "";

		for (const byte of randomBytes(userCodeLength)) code += userCodeAlphabet[byte % userCodeAlphabet.length];

		return `${code.slice(0, 4)}-${code.slice(4)}`;
	};

	private static normalizeUserCode(code: string): string {
		return code.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
	};

	private static secureEqual(left: string, right: string): boolean {
		const leftBuffer = Buffer.from(left, "utf8");
		const rightBuffer = Buffer.from(right, "utf8");

		return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
	};
};
