import type { AccountRecord, AccountService, IssuedSession } from "./accounts.ts";
import type { IdConfig, OAuthProviderName, OAuthProviderSettings } from "./config.ts";
import { randomToken, safeEqual, sha256 } from "./crypto.ts";
import { IdError, invalidInput } from "./errors.ts";

interface ResolvedProviderSettings {
	readonly clientId: string;
	readonly clientSecret: string;
	readonly redirectUri: string;
	readonly authorizeUrl: string;
	readonly tokenUrl: string;
	readonly userUrl: string;
	readonly emailsUrl: string | undefined;
	readonly scopes: readonly string[];
}

interface NormalizedProfile {
	readonly subject: string;
	readonly username: string | null;
	readonly email: string;
}

interface OAuthStateRow {
	provider: string;
	redirect_uri: string;
	return_to: string | null;
	linking_account_id: string | null;
	expires_at: number;
	used_at: number | null;
}

interface PendingRegistrationRow {
	provider: string;
	subject: string;
	username: string | null;
	email: string;
	expires_at: number;
	used_at: number | null;
}

const providerEndpoints: Record<OAuthProviderName, { authorizeUrl: string; tokenUrl: string; userUrl: string; emailsUrl?: string; scopes: readonly string[] }> = {
	discord: {
		authorizeUrl: "https://discord.com/oauth2/authorize",
		tokenUrl: "https://discord.com/api/oauth2/token",
		userUrl: "https://discord.com/api/users/@me",
		scopes: ["identify", "email"]
	},
	github: {
		authorizeUrl: "https://github.com/login/oauth/authorize",
		tokenUrl: "https://github.com/login/oauth/access_token",
		userUrl: "https://api.github.com/user",
		emailsUrl: "https://api.github.com/user/emails",
		scopes: ["read:user", "user:email"]
	}
};

const isProvider = (value: string): value is OAuthProviderName => value === "discord" || value === "github";

const parseBody = async (response: Response): Promise<Record<string, unknown>> => {
	const text = await response.text();
	if (text.trim() === "") return {};
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
	} catch {
		const form = new URLSearchParams(text);
		const result: Record<string, unknown> = {};
		for (const [key, value] of form) result[key] = value;
		if (Object.keys(result).length > 0) return result;
	}
	return {};
};

export type OAuthStartResult = {
	readonly authorizationUrl: string;
	readonly state: string;
};

export type OAuthCompletionResult =
	| {
		readonly type: "session";
		readonly provider: OAuthProviderName;
		readonly account: AccountRecord;
		readonly issued: IssuedSession;
		readonly returnTo: string | null;
	}
	| {
		readonly type: "linked";
		readonly provider: OAuthProviderName;
		readonly account: AccountRecord;
		readonly returnTo: string | null;
	}
	| {
		readonly type: "pending";
		readonly provider: OAuthProviderName;
		readonly email: string;
		readonly username: string | null;
		readonly registrationToken: string;
		readonly expiresAt: number;
		readonly returnTo: string | null;
	};

export interface OAuthServiceOptions {
	readonly fetch?: typeof fetch;
	readonly clock?: () => number;
}

export class OAuthService {
	private readonly service: AccountService;
	private readonly config: IdConfig;
	private readonly fetchImpl: typeof fetch;
	private readonly clock: () => number;

	constructor(service: AccountService, config: IdConfig, options: OAuthServiceOptions = {}) {
		this.service = service;
		this.config = config;
		this.fetchImpl = options.fetch ?? globalThis.fetch;
		this.clock = options.clock ?? service.now.bind(service);
	}

	private resolveProvider(provider: string): { name: OAuthProviderName; settings: ResolvedProviderSettings } {
		if (!isProvider(provider)) throw new IdError("NOT_FOUND", 404, "Unknown sign-in provider.");
		const configured: OAuthProviderSettings | undefined = this.config.oauthProviders[provider];
		if (!configured) throw new IdError("NOT_CONFIGURED", 503, `${provider === "discord" ? "Discord" : "GitHub"} sign-in is not configured.`);
		const defaults = providerEndpoints[provider];
		return {
			name: provider,
			settings: {
				clientId: configured.clientId,
				clientSecret: configured.clientSecret,
				redirectUri: configured.redirectUri ?? `${this.config.issuer}/api/v1/oauth/${provider}/callback`,
				authorizeUrl: configured.authorizeUrl ?? defaults.authorizeUrl,
				tokenUrl: configured.tokenUrl ?? defaults.tokenUrl,
				userUrl: configured.userUrl ?? defaults.userUrl,
				emailsUrl: configured.emailsUrl ?? defaults.emailsUrl,
				scopes: configured.scopes ?? defaults.scopes
			}
		};
	}

	start(providerName: string, options: { linkingAccountId?: string | null; returnTo?: string | null } = {}): OAuthStartResult {
		const { name, settings } = this.resolveProvider(providerName);
		const now = this.clock();
		const state = randomToken(32);
		this.service.database.connection.prepare(
			"INSERT INTO oauth_states (state_hash, provider, redirect_uri, return_to, linking_account_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
		).run(sha256(state), name, settings.redirectUri, options.returnTo ?? null, options.linkingAccountId ?? null, now, now + this.config.oauthStateTtlMs);

		const url = new URL(settings.authorizeUrl);
		url.searchParams.set("client_id", settings.clientId);
		url.searchParams.set("redirect_uri", settings.redirectUri);
		url.searchParams.set("response_type", "code");
		url.searchParams.set("scope", settings.scopes.join(" "));
		url.searchParams.set("state", state);
		return { authorizationUrl: url.toString(), state };
	}

	private async exchangeCode(provider: OAuthProviderName, settings: ResolvedProviderSettings, code: string): Promise<string> {
		const form = new URLSearchParams({
			client_id: settings.clientId,
			client_secret: settings.clientSecret,
			grant_type: "authorization_code",
			code,
			redirect_uri: settings.redirectUri
		});
		const response = await this.fetchImpl(settings.tokenUrl, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				accept: "application/json",
				"user-agent": "FLow-ID"
			},
			body: form.toString()
		});
		const body = await parseBody(response);
		if (!response.ok || typeof body.access_token !== "string" || body.access_token === "") {
			const description = typeof body.error_description === "string" ? body.error_description : typeof body.error === "string" ? body.error : "Code exchange failed.";
			throw new IdError("OAUTH_FAILED", 400, `${provider === "discord" ? "Discord" : "GitHub"} sign-in failed: ${description}`);
		}
		return body.access_token;
	}

	private async fetchDiscordProfile(settings: ResolvedProviderSettings, accessToken: string): Promise<NormalizedProfile> {
		const response = await this.fetchImpl(settings.userUrl, {
			headers: { authorization: `Bearer ${accessToken}`, accept: "application/json", "user-agent": "FLow-ID" }
		});
		const body = await parseBody(response);
		if (!response.ok) throw new IdError("OAUTH_FAILED", 400, "Discord sign-in failed.");
		const id = typeof body.id === "string" ? body.id : typeof body.id === "number" ? String(body.id) : null;
		const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
		if (!id || email === "" || body.verified !== true) throw new IdError("OAUTH_EMAIL_REQUIRED", 400, "A verified Discord email address is required.");
		const username = typeof body.username === "string" && body.username !== "" ? body.username : null;
		return { subject: id, username, email };
	}

	private async fetchGithubProfile(settings: ResolvedProviderSettings, accessToken: string): Promise<NormalizedProfile> {
		const headers = {
			authorization: `Bearer ${accessToken}`,
			accept: "application/vnd.github+json",
			"user-agent": "FLow-ID"
		};
		const userResponse = await this.fetchImpl(settings.userUrl, { headers });
		const user = await parseBody(userResponse);
		if (!userResponse.ok) throw new IdError("OAUTH_FAILED", 400, "GitHub sign-in failed.");
		const id = typeof user.id === "string" ? user.id : typeof user.id === "number" ? String(user.id) : null;
		if (!id) throw new IdError("OAUTH_FAILED", 400, "GitHub sign-in failed.");
		const login = typeof user.login === "string" && user.login !== "" ? user.login : null;

		let email = "";
		if (settings.emailsUrl) {
			const emailsResponse = await this.fetchImpl(settings.emailsUrl, { headers });
			if (emailsResponse.ok) {
				const parsed: unknown = await emailsResponse.json();
				if (Array.isArray(parsed)) {
					const entries = parsed.filter((entry): entry is { email: string; primary?: boolean; verified?: boolean } => {
						return entry !== null && typeof entry === "object" && typeof (entry as { email?: unknown }).email === "string";
					});
					const primary = entries.find((entry) => entry.primary === true && entry.verified === true);
					const verified = primary ?? entries.find((entry) => entry.verified === true);
					if (verified) email = verified.email.trim().toLowerCase();
				}
			}
		}
		if (email === "") throw new IdError("OAUTH_EMAIL_REQUIRED", 400, "A verified GitHub email address is required.");
		return { subject: id, username: login, email };
	}

	async complete(providerName: string, input: { code?: string | null; state?: string | null; error?: string | null }, userAgent = "", options: { browserState?: string | null; currentAccountId?: string | null } = {}): Promise<OAuthCompletionResult> {
		const { name, settings } = this.resolveProvider(providerName);
		const now = this.clock();
		if (input.error) throw new IdError("OAUTH_FAILED", 400, "Sign-in was cancelled.");
		if (typeof input.state !== "string" || input.state.length < 20 || typeof input.code !== "string" || input.code.length === 0) {
			throw new IdError("OAUTH_STATE_INVALID", 400, "This sign-in attempt is invalid or has expired.");
		}
		const stateHash = sha256(input.state);

		const state = this.service.database.transaction(() => {
			const row = this.service.database.connection.prepare(
				"SELECT provider, redirect_uri, return_to, linking_account_id, expires_at, used_at FROM oauth_states WHERE state_hash = ?"
			).get(stateHash) as unknown as OAuthStateRow | undefined;
			if (!row || row.provider !== name || row.used_at !== null || row.expires_at <= now) {
				throw new IdError("OAUTH_STATE_INVALID", 400, "This sign-in attempt is invalid or has expired.");
			}
			if (!options.browserState || !safeEqual(sha256(options.browserState), stateHash)) {
				throw new IdError("OAUTH_STATE_INVALID", 400, "This sign-in attempt is invalid or has expired.");
			}
			if (row.linking_account_id !== null && options.currentAccountId !== row.linking_account_id) {
				throw new IdError("UNAUTHENTICATED", 401, "Sign in to link this provider.");
			}
			this.service.database.connection.prepare("UPDATE oauth_states SET used_at = ? WHERE state_hash = ?").run(now, stateHash);
			return row;
		});

		const accessToken = await this.exchangeCode(name, settings, input.code);
		const profile = name === "discord"
			? await this.fetchDiscordProfile(settings, accessToken)
			: await this.fetchGithubProfile(settings, accessToken);

		if (state.linking_account_id) {
			this.service.linkExternalIdentity(state.linking_account_id, { provider: name, subject: profile.subject, username: profile.username });
			const account = this.service.getAccount(state.linking_account_id);
			if (!account || account.status !== "active") throw new IdError("UNAUTHENTICATED", 401, "Sign in to continue.");
			return { type: "linked", provider: name, account, returnTo: state.return_to };
		}

		const existing = await this.service.signInWithExternalIdentity({ provider: name, subject: profile.subject, username: profile.username }, userAgent);
		if (existing) {
			return { type: "session", provider: name, account: existing.account, issued: existing.issued, returnTo: state.return_to };
		}

		if (this.service.emailInUse(profile.email)) {
			throw new IdError("EMAIL_TAKEN", 409, `This email address is already linked to a FLow ID. Sign in and link ${name === "discord" ? "Discord" : "GitHub"} from your account.`);
		}

		const registrationToken = randomToken(32);
		const expiresAt = now + this.config.oauthPendingTtlMs;
		this.service.database.connection.prepare(
			"INSERT INTO oauth_pending_registrations (token_hash, provider, subject, username, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
		).run(sha256(registrationToken), name, profile.subject, profile.username, profile.email, now, expiresAt);
		return {
			type: "pending",
			provider: name,
			email: profile.email,
			username: profile.username,
			registrationToken,
			expiresAt,
			returnTo: state.return_to
		};
	}

	private pendingRow(token: string): { tokenHash: string; row: PendingRegistrationRow } {
		if (typeof token !== "string" || token.length < 20 || token.length > 256) throw new IdError("INVALID_TOKEN", 400, "This sign-up has expired. Try again.");
		const tokenHash = sha256(token);
		const now = this.clock();
		const row = this.service.database.connection.prepare(
			"SELECT provider, subject, username, email, expires_at, used_at FROM oauth_pending_registrations WHERE token_hash = ?"
		).get(tokenHash) as unknown as PendingRegistrationRow | undefined;
		if (!row || row.used_at !== null || row.expires_at <= now || !isProvider(row.provider)) throw new IdError("INVALID_TOKEN", 400, "This sign-up has expired. Try again.");
		return { tokenHash, row };
	}

	getPendingRegistration(token: string): { provider: OAuthProviderName; email: string; username: string | null; expiresAt: number } {
		const { row } = this.pendingRow(token);
		return { provider: row.provider as OAuthProviderName, email: row.email, username: row.username, expiresAt: row.expires_at };
	}

	async completePendingRegistration(input: { token: unknown; handle: unknown }, userAgent = ""): Promise<{ account: AccountRecord; issued: IssuedSession }> {
		if (typeof input.token !== "string") throw new IdError("INVALID_TOKEN", 400, "This sign-up has expired. Try again.");
		const { tokenHash, row } = this.pendingRow(input.token);
		const result = await this.service.createOAuthAccount({
			provider: row.provider as "discord" | "github",
			subject: row.subject,
			username: row.username,
			email: row.email,
			handle: input.handle
		}, userAgent);
		this.service.database.connection.prepare("UPDATE oauth_pending_registrations SET used_at = ? WHERE token_hash = ? AND used_at IS NULL").run(this.clock(), tokenHash);
		return result;
	}
}

export const normalizeOAuthReturnTo = (config: IdConfig, raw: unknown): string | null => {
	if (typeof raw !== "string" || raw.trim() === "") return null;
	const value = raw.trim();
	if (value.length > 2048 || value.includes("\\")) return null;
	if (value.startsWith("/") && !value.startsWith("//")) return value;
	try {
		const url = new URL(value);
		if (url.origin === config.webOrigin || url.origin === config.issuer) return url.toString();
	} catch {
		// Ignore invalid return targets.
	}
	return null;
};

export const readProviderParam = (raw: string): string => {
	const provider = raw.trim().toLowerCase();
	if (!isProvider(provider)) throw new IdError("NOT_FOUND", 404, "Unknown sign-in provider.");
	return provider;
};

export const requireOAuthInput = (value: unknown, field: string): string => {
	if (typeof value !== "string" || value.trim() === "") throw invalidInput(`${field} is required.`);
	return value.trim();
};
