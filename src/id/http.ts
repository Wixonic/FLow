import { HttpBody, HttpBodyLimitError } from "../shared/http-body.ts";

import { describeDevice, type AccountRecord, type AccountService, type AuthenticatedSession } from "./accounts.ts";
import { identityConfiguration, type IdConfig } from "./config.ts";
import { safeEqual, sha256 } from "./crypto.ts";
import { IdError, invalidInput } from "./errors.ts";
import { MatrixLinker } from "./matrix.ts";
import { normalizeOAuthReturnTo, OAuthService, readProviderParam } from "./oauth.ts";
import { OidcProvider } from "./oidc.ts";

const parseCookies = (request: Request): Record<string, string> => {
	const header = request.headers.get("cookie");
	if (!header) return {};
	const cookies: Record<string, string> = {};
	for (const part of header.split(";")) {
		const index = part.indexOf("=");
		if (index < 0) continue;
		const name = part.slice(0, index).trim();
		const value = part.slice(index + 1).trim();
		if (name) cookies[name] = value;
	}
	return cookies;
};

const cookieHeader = (name: string, value: string, maxAgeMs: number, options: { httpOnly: boolean; secure: boolean }): string => {
	const parts = [`${name}=${value}`, "Path=/", "SameSite=Lax", `Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`];
	if (options.httpOnly) parts.push("HttpOnly");
	if (options.secure) parts.push("Secure");
	return parts.join("; ");
};

const jsonResponse = (body: unknown, status = 200, headers: Headers | Record<string, string> = {}): Response => {
	const responseHeaders = new Headers(headers);
	responseHeaders.set("Content-Type", "application/json; charset=utf-8");
	responseHeaders.set("Cache-Control", "no-store");
	responseHeaders.set("Pragma", "no-cache");
	responseHeaders.set("X-Content-Type-Options", "nosniff");
	return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: responseHeaders });
};

const redirectResponse = (location: string, headers: Headers | Record<string, string> = {}): Response => {
	const responseHeaders = new Headers(headers);
	responseHeaders.set("Location", location);
	responseHeaders.set("Cache-Control", "no-store");
	responseHeaders.set("Referrer-Policy", "no-referrer");
	responseHeaders.set("X-Content-Type-Options", "nosniff");
	return new Response(null, { status: 302, headers: responseHeaders });
};

const accountView = (account: AccountRecord) => ({
	id: account.id,
	handle: account.handle,
	email: account.email,
	emailVerified: account.emailVerifiedAt !== null,
	emailSource: account.emailSource,
	hasPassword: account.passwordHash !== null,
	displayName: account.displayName,
	bio: account.bio,
	publicEnabled: account.publicEnabled,
	status: account.status,
	createdAt: account.createdAt
});

const sessionView = (session: { id: string; authMethod: string; userAgent: string; createdAt: number; expiresAt: number; current: boolean }) => ({
	id: session.id,
	current: session.current,
	authMethod: session.authMethod,
	device: describeDevice(session.userAgent),
	userAgent: session.userAgent,
	createdAt: session.createdAt,
	expiresAt: session.expiresAt
});

class RequestBodyTooLargeError extends IdError {
	constructor() {
		super("INVALID_INPUT", 400, "Request body is too large.");
	}
}

const readBodyText = async (request: Request, maximumBytes: number): Promise<string> => {
	try {
		return await HttpBody.readText(request, maximumBytes);
	} catch (error) {
		if (error instanceof HttpBodyLimitError) throw new RequestBodyTooLargeError();
		throw error;
	}
};

const readJson = async (request: Request): Promise<Record<string, unknown>> => {
	const text = await readBodyText(request, identityConfiguration.request.maximumJsonBytes);
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw invalidInput("Request body must be valid JSON.");
	}
	if (body === null || typeof body !== "object" || Array.isArray(body)) throw invalidInput("Request body must be a JSON object.");
	return body as Record<string, unknown>;
};

const readForm = async (request: Request): Promise<URLSearchParams> => {
	const text = await readBodyText(request, identityConfiguration.request.maximumFormBytes);
	return new URLSearchParams(text);
};

export interface IdAppOptions {
	readonly oauth?: OAuthService;
	readonly oidc?: OidcProvider;
	readonly matrixLinker?: MatrixLinker;
}

export class IdApp {
	private readonly rateLimitHits = new Map<string, { count: number; resetAt: number }>();
	private readonly service: AccountService;
	private readonly config: IdConfig;
	private readonly oauth: OAuthService;
	private readonly oidc: OidcProvider;
	private readonly matrixLinker: MatrixLinker;

	constructor(service: AccountService, config: IdConfig, options: IdAppOptions = {}) {
		this.service = service;
		this.config = config;
		this.oauth = options.oauth ?? new OAuthService(service, config);
		this.oidc = options.oidc ?? new OidcProvider(service, config);
		this.matrixLinker = options.matrixLinker ?? new MatrixLinker(service, config);
	}

	private allowedOrigin(origin: string): boolean {
		if (origin === this.config.webOrigin || origin === this.config.issuer) return true;
		try {
			const parsed = new URL(origin);
			const web = new URL(this.config.webOrigin);
			const issuer = new URL(this.config.issuer);
			if (parsed.origin === web.origin || parsed.origin === issuer.origin) return true;
			const loopback = (hostname: string) => hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
			if (loopback(web.hostname) && loopback(parsed.hostname) && parsed.protocol === "http:") return true;
			return false;
		} catch {
			return false;
		}
	}

	private rateLimited(request: Request, scope: string, identity: string, limit: number, windowMilliseconds: number): boolean {
		const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
		const key = `${scope}:${forwarded || "local"}:${identity.toLowerCase()}`;
		const now = this.service.now();
		if (this.rateLimitHits.size > 10_000) {
			for (const [entryKey, entry] of this.rateLimitHits) {
				if (entry.resetAt <= now) this.rateLimitHits.delete(entryKey);
			}
		}
		const entry = this.rateLimitHits.get(key);
		if (!entry || entry.resetAt <= now) {
			this.rateLimitHits.set(key, { count: 1, resetAt: now + windowMilliseconds });
			return false;
		}
		entry.count += 1;
		return entry.count > limit;
	}

	private assertRateLimit(request: Request, scope: string, identity: string, limit: number, windowMilliseconds: number): void {
		if (this.rateLimited(request, scope, identity, limit, windowMilliseconds)) {
			throw new IdError("TOO_MANY_REQUESTS", 429, "Too many attempts. Try again later.");
		}
	}

	private assertOrigin(request: Request): void {
		const origin = request.headers.get("origin");
		if (origin && !this.allowedOrigin(origin)) throw new IdError("FORBIDDEN", 403, "Origin not allowed.");
	}

	publicOrigin(request: Request): string | null {
		const origin = request.headers.get("origin");
		return origin && this.allowedOrigin(origin) ? origin : null;
	}

	private decorate(response: Response, request: Request): Response {
		const headers = new Headers(response.headers);
		const setCookies = response.headers.getSetCookie();
		if (setCookies.length > 0) {
			headers.delete("set-cookie");
			for (const cookie of setCookies) headers.append("set-cookie", cookie);
		}
		const url = new URL(request.url);
		if (url.pathname.startsWith("/api/public/")) {
			headers.set("Access-Control-Allow-Origin", "*");
		} else {
			const origin = this.publicOrigin(request);
			if (origin) {
				headers.set("Access-Control-Allow-Origin", origin);
				headers.set("Access-Control-Allow-Credentials", "true");
				headers.append("Vary", "Origin");
			}
		}
		headers.set("X-Content-Type-Options", "nosniff");
		if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "no-referrer");
		return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
	}

	private setSessionCookies(headers: Headers, token: string, csrfToken: string, expiresAt: number): void {
		const maxAge = Math.max(0, expiresAt - this.service.now());
		headers.append("Set-Cookie", cookieHeader(this.config.sessionCookieName, token, maxAge, { httpOnly: true, secure: this.config.secureCookies }));
		headers.append("Set-Cookie", cookieHeader(this.config.csrfCookieName, csrfToken, maxAge, { httpOnly: false, secure: this.config.secureCookies }));
	}

	private clearSessionCookies(headers: Headers): void {
		headers.append("Set-Cookie", cookieHeader(this.config.sessionCookieName, "", 0, { httpOnly: true, secure: this.config.secureCookies }));
		headers.append("Set-Cookie", cookieHeader(this.config.csrfCookieName, "", 0, { httpOnly: false, secure: this.config.secureCookies }));
	}

	private setPendingCookie(headers: Headers, token: string): void {
		headers.append("Set-Cookie", cookieHeader(this.config.oauthPendingCookieName, token, this.config.oauthPendingTtlMs, { httpOnly: true, secure: this.config.secureCookies }));
	}

	private clearPendingCookie(headers: Headers): void {
		headers.append("Set-Cookie", cookieHeader(this.config.oauthPendingCookieName, "", 0, { httpOnly: true, secure: this.config.secureCookies }));
	}

	private setOAuthStateCookie(headers: Headers, state: string): void {
		headers.append("Set-Cookie", cookieHeader(this.config.oauthStateCookieName, state, this.config.oauthStateTtlMs, { httpOnly: true, secure: this.config.secureCookies }));
	}

	private clearOAuthStateCookie(headers: Headers): void {
		headers.append("Set-Cookie", cookieHeader(this.config.oauthStateCookieName, "", 0, { httpOnly: true, secure: this.config.secureCookies }));
	}

	private optionalSession(request: Request): { auth: AuthenticatedSession; token: string; cookies: Record<string, string> } | null {
		const cookies = parseCookies(request);
		const token = cookies[this.config.sessionCookieName];
		const auth = this.service.getAuthenticatedSession(token);
		return token && auth ? { auth, token, cookies } : null;
	}

	private authenticate(request: Request): { auth: AuthenticatedSession; token: string; cookies: Record<string, string> } {
		// The server's router allows every origin with credentials: refuse cookie sessions from foreign ones here.
		this.assertOrigin(request);
		const session = this.optionalSession(request);
		if (!session) throw new IdError("UNAUTHENTICATED", 401, "Sign in to continue.");
		return session;
	}

	private assertCsrf(request: Request, cookies: Record<string, string>, sessionId: string): void {
		const cookieToken = cookies[this.config.csrfCookieName];
		const headerToken = request.headers.get("x-csrf-token");
		const expected = this.service.sessionCsrfHash(sessionId);
		if (!cookieToken || !headerToken || !safeEqual(cookieToken, headerToken) || !expected || !safeEqual(sha256(headerToken), expected)) {
			throw new IdError("FORBIDDEN", 403, "Invalid CSRF token.");
		}
	}

	private acceptsJson(request: Request): boolean {
		const accept = request.headers.get("accept") ?? "";
		return accept.includes("application/json");
	}

	private resolveReturnTo(raw: string | null, fallback: string): string {
		if (!raw) return fallback;
		try {
			const resolved = new URL(raw, this.config.webOrigin);
			if (resolved.origin === new URL(this.config.webOrigin).origin || resolved.origin === new URL(this.config.issuer).origin) return resolved.toString();
			return fallback;
		} catch {
			return fallback;
		}
	}

	private oauthProviderError(code: string, description: string, status = 400): Response {
		return jsonResponse({ error: code, error_description: description }, status);
	}

	private async handleRoute(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const pathname = url.pathname;
		const method = request.method.toUpperCase();
		const userAgent = request.headers.get("user-agent") ?? "";

		if (method === "OPTIONS") {
			const headers = new Headers();
			const origin = this.publicOrigin(request);
			if (origin) {
				headers.set("Access-Control-Allow-Origin", origin);
				headers.set("Access-Control-Allow-Credentials", "true");
				headers.set("Vary", "Origin");
			} else if (pathname.startsWith("/api/public/")) {
				headers.set("Access-Control-Allow-Origin", "*");
			}
			headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
			headers.set("Access-Control-Allow-Headers", "content-type, x-csrf-token, authorization");
			headers.set("Access-Control-Max-Age", "600");
			return new Response(null, { status: 204, headers });
		}

		// Configuration for the UI.
		if (pathname === "/api/v1/config" && method === "GET") {
			return jsonResponse({
				issuer: this.config.issuer,
				webOrigin: this.config.webOrigin,
				matrixServerName: this.config.matrixServerName,
				oauthProviders: {
					discord: Boolean(this.config.oauthProviders.discord),
					github: Boolean(this.config.oauthProviders.github)
				}
			});
		}

		// Account creation and email verification.
		if (pathname === "/api/v1/accounts" && method === "POST") {
			this.assertOrigin(request);
			const body = await readJson(request);
			this.assertRateLimit(request, "signup", typeof body.email === "string" ? body.email : "", 5, 10 * 60_000);
			this.assertRateLimit(request, "signup-ip", "", 10, 10 * 60_000);
			const account = await this.service.signupWithPassword({ handle: body.handle, email: body.email, password: body.password });
			return jsonResponse({ account: accountView(account) }, 201);
		}

		if (pathname.startsWith("/api/v1/handles/") && method === "GET") {
			let rawHandle: string;
			try {
				rawHandle = decodeURIComponent(pathname.slice("/api/v1/handles/".length));
			} catch {
				rawHandle = "";
			}
			if (rawHandle === "" || rawHandle.includes("/")) return jsonResponse({ handle: rawHandle, available: false, reason: "invalid" });
			return jsonResponse(this.service.checkHandle(rawHandle));
		}

		if (pathname === "/api/v1/handles/claim" && method === "POST") {
			this.assertOrigin(request);
			const body = await readJson(request);
			const { account, issued } = await this.service.claimHandle({ token: body.token, handle: body.handle }, userAgent);
			const headers = new Headers();
			this.setSessionCookies(headers, issued.token, issued.csrfToken, issued.session.expiresAt);
			return jsonResponse({ account: accountView(account) }, 200, headers);
		}

		if (pathname === "/api/v1/emails/verify" && method === "POST") {
			this.assertOrigin(request);
			const body = await readJson(request);
			const verified = await this.service.verifyEmail(body.token, userAgent);
			if (verified.issued) {
				const headers = new Headers();
				this.setSessionCookies(headers, verified.issued.token, verified.issued.csrfToken, verified.issued.session.expiresAt);
				return jsonResponse({ account: accountView(verified.account), needsHandle: false }, 200, headers);
			}
			return jsonResponse({ account: accountView(verified.account), needsHandle: true, handleToken: verified.handleToken }, 200);
		}

		if (pathname === "/api/v1/emails/resend" && method === "POST") {
			this.assertOrigin(request);
			const body = await readJson(request);
			await this.service.resendVerification(body.email);
			return jsonResponse({ ok: true }, 202);
		}

		if (pathname === "/api/v1/emails/change/verify" && method === "POST") {
			this.assertOrigin(request);
			const body = await readJson(request);
			const account = this.service.verifyEmailChange(body.token);
			return jsonResponse({ account: accountView(account) });
		}

		if (pathname === "/api/v1/passwords/forgot" && method === "POST") {
			this.assertOrigin(request);
			const body = await readJson(request);
			this.assertRateLimit(request, "forgot", typeof body.email === "string" ? body.email : "", 3, 10 * 60_000);
			await this.service.requestPasswordReset(body.email);
			return jsonResponse({ ok: true }, 202);
		}

		if (pathname === "/api/v1/passwords/reset" && method === "POST") {
			this.assertOrigin(request);
			const body = await readJson(request);
			await this.service.resetPassword(body.token, body.password);
			return jsonResponse({ ok: true });
		}

		// Sessions.
		if (pathname === "/api/v1/sessions" && method === "POST") {
			this.assertOrigin(request);
			const body = await readJson(request);
			this.assertRateLimit(request, "login", typeof body.email === "string" ? body.email : "", 10, 10 * 60_000);
			const { account, issued } = await this.service.signInWithPassword({ email: body.email, password: body.password }, userAgent);
			const headers = new Headers();
			this.setSessionCookies(headers, issued.token, issued.csrfToken, issued.session.expiresAt);
			return jsonResponse({ account: accountView(account) }, 200, headers);
		}

		if (pathname === "/api/v1/sessions/current" && method === "DELETE") {
			this.assertOrigin(request);
			const { auth, token, cookies } = this.authenticate(request);
			this.assertCsrf(request, cookies, auth.session.id);
			this.service.signOut(token);
			const headers = new Headers();
			this.clearSessionCookies(headers);
			return new Response(null, { status: 204, headers });
		}

		// Current account.
		if (pathname === "/api/v1/me" && method === "GET") {
			const { auth, cookies } = this.authenticate(request);
			return jsonResponse({ account: accountView(auth.account), csrfToken: cookies[this.config.csrfCookieName] ?? null });
		}

		if (pathname === "/api/v1/me/overview" && method === "GET") {
			const { auth, cookies } = this.authenticate(request);
			return jsonResponse({
				account: accountView(auth.account),
				identities: this.service.listExternalIdentities(auth.account.id),
				sessions: this.service.listSessions(auth.account.id, auth.session.id).map(sessionView),
				matrixAccounts: this.service.listMatrixAccounts(auth.account.id),
				csrfToken: cookies[this.config.csrfCookieName] ?? null
			});
		}

		if (pathname === "/api/v1/me/profile" && method === "PATCH") {
			this.assertOrigin(request);
			const { auth, cookies } = this.authenticate(request);
			this.assertCsrf(request, cookies, auth.session.id);
			const body = await readJson(request);
			const account = this.service.updateProfile(auth.account.id, {
				displayName: body.displayName,
				bio: body.bio,
				publicEnabled: body.publicEnabled
			});
			return jsonResponse({ account: accountView(account) });
		}

		if (pathname === "/api/v1/me/password" && method === "POST") {
			this.assertOrigin(request);
			const { auth, cookies } = this.authenticate(request);
			this.assertCsrf(request, cookies, auth.session.id);
			const body = await readJson(request);
			const account = await this.service.setPassword(auth.account.id, { currentPassword: body.currentPassword, password: body.password }, auth.session.id);
			return jsonResponse({ account: accountView(account) });
		}

		if (pathname === "/api/v1/me/email" && method === "POST") {
			this.assertOrigin(request);
			const { auth, cookies } = this.authenticate(request);
			this.assertCsrf(request, cookies, auth.session.id);
			const body = await readJson(request);
			await this.service.requestEmailChange(auth.account.id, body.email, body.currentPassword);
			return jsonResponse({ ok: true }, 202);
		}

		if (pathname === "/api/v1/me/account" && method === "DELETE") {
			this.assertOrigin(request);
			const { auth, cookies } = this.authenticate(request);
			this.assertCsrf(request, cookies, auth.session.id);
			const body = await readJson(request);
			await this.service.closeAccountWithPassword(auth.account.id, body.currentPassword);
			const headers = new Headers();
			this.clearSessionCookies(headers);
			return new Response(null, { status: 204, headers });
		}

		if (pathname.startsWith("/api/v1/me/identities/") && method === "DELETE") {
			this.assertOrigin(request);
			const { auth, cookies } = this.authenticate(request);
			this.assertCsrf(request, cookies, auth.session.id);
			const provider = decodeURIComponent(pathname.slice("/api/v1/me/identities/".length));
			if (provider.includes("/")) throw new IdError("NOT_FOUND", 404, "Sign-in method not found.");
			this.service.unlinkExternalIdentity(auth.account.id, provider);
			return new Response(null, { status: 204 });
		}

		if (pathname === "/api/v1/me/sessions" && method === "GET") {
			const { auth } = this.authenticate(request);
			return jsonResponse({ sessions: this.service.listSessions(auth.account.id, auth.session.id).map(sessionView) });
		}

		if (pathname === "/api/v1/me/sessions" && method === "DELETE") {
			this.assertOrigin(request);
			const { auth, cookies } = this.authenticate(request);
			this.assertCsrf(request, cookies, auth.session.id);
			this.service.revokeAllSessions(auth.account.id);
			const headers = new Headers();
			this.clearSessionCookies(headers);
			return new Response(null, { status: 204, headers });
		}

		if (pathname.startsWith("/api/v1/me/sessions/") && method === "DELETE") {
			this.assertOrigin(request);
			const { auth, cookies } = this.authenticate(request);
			this.assertCsrf(request, cookies, auth.session.id);
			const sessionId = decodeURIComponent(pathname.slice("/api/v1/me/sessions/".length));
			if (sessionId === "" || sessionId.includes("/")) throw new IdError("NOT_FOUND", 404, "Session not found.");
			const revoked = this.service.revokeSession(auth.account.id, sessionId);
			if (!revoked) throw new IdError("NOT_FOUND", 404, "Session not found.");
			const headers = new Headers();
			if (sessionId === auth.session.id) this.clearSessionCookies(headers);
			return new Response(null, { status: 204, headers });
		}

		if (pathname === "/api/v1/me/matrix-accounts" && method === "POST") {
			this.assertOrigin(request);
			const { auth, cookies } = this.authenticate(request);
			this.assertCsrf(request, cookies, auth.session.id);
			const body = await readJson(request);
			const matrixAccount = await this.matrixLinker.link(auth.account.id, {
				homeserver: body.homeserver,
				userId: body.userId,
				openidToken: body.openidToken
			});
			return jsonResponse({ matrixAccount }, 201);
		}

		if (pathname === "/api/v1/me/matrix-accounts" && method === "DELETE") {
			this.assertOrigin(request);
			const { auth, cookies } = this.authenticate(request);
			this.assertCsrf(request, cookies, auth.session.id);
			const body = await readJson(request);
			this.service.unlinkMatrixAccount(auth.account.id, {
				homeserver: typeof body.homeserver === "string" ? body.homeserver : "",
				userId: typeof body.userId === "string" ? body.userId : ""
			});
			return new Response(null, { status: 204 });
		}

		if (pathname.startsWith("/api/public/users/") && method === "GET") {
			let rawHandle: string;
			try {
				rawHandle = decodeURIComponent(pathname.slice("/api/public/users/".length));
			} catch {
				rawHandle = "";
			}
			if (rawHandle.includes("/") || rawHandle.length === 0) return jsonResponse({ error: "NOT_FOUND" }, 404);
			const profile = this.service.getPublicProfile(rawHandle);
			if (!profile) return jsonResponse({ error: "NOT_FOUND" }, 404);
			return jsonResponse({ profile });
		}

		// OAuth sign-in providers (Discord, GitHub).
		if (pathname.startsWith("/api/v1/oauth/")) {
			const rest = pathname.slice("/api/v1/oauth/".length);
			const parts = rest.split("/").filter(Boolean);

			if (parts.length === 2 && parts[1] === "start" && (method === "GET" || method === "POST")) {
				const provider = readProviderParam(parts[0] ?? "");
				const wantsLink = method === "GET" ? url.searchParams.get("link") === "1" : false;
				if (method === "POST") this.assertOrigin(request);
				let linkingAccountId: string | null = null;
				if (wantsLink) {
					const { auth } = this.authenticate(request);
					linkingAccountId = auth.account.id;
				}
				let returnToRaw: unknown = url.searchParams.get("returnTo");
				if (method === "POST") {
					const body = await readJson(request);
					if (body.link === true) {
						const { auth } = this.authenticate(request);
						linkingAccountId = auth.account.id;
					}
					returnToRaw = body.returnTo;
				}
				const returnTo = normalizeOAuthReturnTo(this.config, returnToRaw);
				const result = this.oauth.start(provider, { linkingAccountId, returnTo });
				const headers = new Headers();
				this.setOAuthStateCookie(headers, result.state);
				if (method === "GET") return redirectResponse(result.authorizationUrl, headers);
				return jsonResponse({ authorizationUrl: result.authorizationUrl }, 200, headers);
			}

			if (parts.length === 2 && parts[1] === "callback" && method === "GET") {
				const provider = readProviderParam(parts[0] ?? "");
				const acceptJson = this.acceptsJson(request);
				try {
					const callbackCookies = parseCookies(request);
					const result = await this.oauth.complete(provider, {
						code: url.searchParams.get("code"),
						state: url.searchParams.get("state"),
						error: url.searchParams.get("error")
					}, userAgent, {
						browserState: callbackCookies[this.config.oauthStateCookieName] ?? null,
						currentAccountId: this.optionalSession(request)?.auth.account.id ?? null
					});

					if (acceptJson) {
						const headers = new Headers();
						this.clearOAuthStateCookie(headers);
						if (result.type === "session") this.setSessionCookies(headers, result.issued.token, result.issued.csrfToken, result.issued.session.expiresAt);
						if (result.type === "pending") this.setPendingCookie(headers, result.registrationToken);
						if (result.type === "session") return jsonResponse({ type: "session", provider: result.provider, account: accountView(result.account), redirectTo: this.resolveReturnTo(result.returnTo, `${this.config.webOrigin}/account/`) }, 200, headers);
						if (result.type === "linked") return jsonResponse({ type: "linked", provider: result.provider, account: accountView(result.account), redirectTo: this.resolveReturnTo(result.returnTo, `${this.config.webOrigin}/account/?tab=methods`) }, 200, headers);
						return jsonResponse({
							type: "pending",
							provider: result.provider,
							email: result.email,
							username: result.username,
							registrationToken: result.registrationToken,
							expiresAt: result.expiresAt
						}, 200, headers);
					}

					if (result.type === "session") {
						const headers = new Headers();
						this.setSessionCookies(headers, result.issued.token, result.issued.csrfToken, result.issued.session.expiresAt);
						this.clearPendingCookie(headers);
						this.clearOAuthStateCookie(headers);
						return redirectResponse(this.resolveReturnTo(result.returnTo, `${this.config.webOrigin}/account/`), headers);
					}
					if (result.type === "linked") {
						const headers = new Headers();
						this.clearOAuthStateCookie(headers);
						return redirectResponse(this.resolveReturnTo(result.returnTo, `${this.config.webOrigin}/account/?tab=methods&linked=${result.provider}`), headers);
					}
					const headers = new Headers();
					this.setPendingCookie(headers, result.registrationToken);
					this.clearOAuthStateCookie(headers);
					return redirectResponse(`${this.config.webOrigin}/id/?step=handle&provider=${encodeURIComponent(result.provider)}`, headers);
				} catch (error) {
					if (acceptJson) throw error;
					if (error instanceof IdError) {
						if (error.code === "EMAIL_TAKEN") return redirectResponse(`${this.config.webOrigin}/id/?error=EMAIL_TAKEN`);
						return redirectResponse(`${this.config.webOrigin}/id/?error=${encodeURIComponent(error.code)}`);
					}
					throw error;
				}
			}

			if (parts.length === 1 && parts[0] === "pending" && method === "GET") {
				this.assertOrigin(request);
				const cookies = parseCookies(request);
				const token = cookies[this.config.oauthPendingCookieName];
				if (!token) throw new IdError("INVALID_TOKEN", 400, "This sign-up has expired. Try again.");
				const pending = this.oauth.getPendingRegistration(token);
				return jsonResponse(pending);
			}

			if (parts.length === 1 && parts[0] === "complete" && method === "POST") {
				this.assertOrigin(request);
				const body = await readJson(request);
				const cookies = parseCookies(request);
				const token = typeof body.token === "string" && body.token !== "" ? body.token : cookies[this.config.oauthPendingCookieName];
				if (!token) throw new IdError("INVALID_TOKEN", 400, "This sign-up has expired. Try again.");
				const { account, issued } = await this.oauth.completePendingRegistration({ token, handle: body.handle }, userAgent);
				const headers = new Headers();
				this.setSessionCookies(headers, issued.token, issued.csrfToken, issued.session.expiresAt);
				this.clearPendingCookie(headers);
				return jsonResponse({ account: accountView(account) }, 200, headers);
			}
		}

		// OpenID Connect provider.
		if (pathname === "/.well-known/openid-configuration" && method === "GET") {
			return jsonResponse(this.oidc.discovery());
		}

		if (pathname === "/oauth2/jwks" && method === "GET") {
			const response = jsonResponse(this.oidc.jwks());
			response.headers.set("Cache-Control", "public, max-age=300");
			return response;
		}

		if (pathname === "/oauth2/register" && method === "POST") {
			this.assertOrigin(request);
			this.assertRateLimit(request, "oidc-register", "", 5, 10 * 60_000);
			const body = await readJson(request);
			const registration = this.oidc.registerClient({
				clientName: body.client_name,
				redirectUris: body.redirect_uris,
				tokenEndpointAuthMethod: body.token_endpoint_auth_method,
				trusted: false
			});
			return jsonResponse(registration, 201);
		}

		if (pathname === "/oauth2/authorize" && method === "GET") {
			const state = url.searchParams.get("state");
			let validated: ReturnType<OidcProvider["validateAuthorizationQuery"]>;
			try {
				validated = this.oidc.validateAuthorizationQuery({
					clientId: url.searchParams.get("client_id"),
					redirectUri: url.searchParams.get("redirect_uri"),
					responseType: url.searchParams.get("response_type"),
					scope: url.searchParams.get("scope"),
					state,
					nonce: url.searchParams.get("nonce"),
					codeChallenge: url.searchParams.get("code_challenge"),
					codeChallengeMethod: url.searchParams.get("code_challenge_method")
				});
			} catch (error) {
				if (error instanceof IdError) {
					if (error.code !== "INVALID_CLIENT" && error.code !== "INVALID_REDIRECT_URI") {
						const redirectUri = url.searchParams.get("redirect_uri");
						const clientId = url.searchParams.get("client_id");
						const client = clientId ? this.oidc.getClient(clientId) : null;
						if (redirectUri && client?.redirectUris.includes(redirectUri)) {
							return redirectResponse(this.oidc.buildRedirectUrl(redirectUri, { error: "invalid_request", errorDescription: error.message, state }));
						}
					}
					return this.oauthProviderError(error.code === "INVALID_REDIRECT_URI" ? "invalid_redirect_uri" : "invalid_client", error.message, error.status);
				}
				throw error;
			}

			const session = this.optionalSession(request);
			if (!session) {
				if (this.acceptsJson(request)) return jsonResponse({ error: "login_required", error_description: "Sign in to continue." }, 401);
				return redirectResponse(`${this.config.webOrigin}/id/?return_to=${encodeURIComponent(url.toString())}`);
			}

			const parameters = { ...validated.parameters, authTime: session.auth.session.createdAt };
			if (validated.client.trusted || this.oidc.hasConsentGrant(session.auth.account.id, validated.client.clientId)) {
				const issued = this.oidc.issueAuthorizationCode(session.auth.account.id, parameters);
				return redirectResponse(issued.redirectUrl);
			}

			const consent = this.oidc.createConsentRequest(session.auth.account.id, parameters);
			return redirectResponse(`${this.config.webOrigin}/id/?consent=${encodeURIComponent(consent.requestId)}`);
		}

		if (pathname.startsWith("/api/v1/oidc/consent/") && method === "GET") {
			const { auth } = this.authenticate(request);
			const requestId = decodeURIComponent(pathname.slice("/api/v1/oidc/consent/".length));
			const consent = this.oidc.getConsentRequest(auth.account.id, requestId);
			if (!consent) throw new IdError("NOT_FOUND", 404, "Authorization request not found.");
			return jsonResponse(consent);
		}

		if (pathname === "/api/v1/oidc/consent" && method === "POST") {
			this.assertOrigin(request);
			const { auth, cookies } = this.authenticate(request);
			this.assertCsrf(request, cookies, auth.session.id);
			const body = await readJson(request);
			const result = this.oidc.decideConsent(auth.account.id, { requestId: body.requestId, decision: body.decision });
			return jsonResponse(result);
		}

		if (pathname === "/oauth2/token" && method === "POST") {
			const form = await readForm(request);
			if (form.get("grant_type") !== "authorization_code") return this.oauthProviderError("unsupported_grant_type", "Only the authorization_code grant is supported.");
			let clientId = form.get("client_id");
			let clientSecret = form.get("client_secret");
			const authorization = request.headers.get("authorization");
			if (authorization?.startsWith("Basic ")) {
				try {
					const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
					const separator = decoded.indexOf(":");
					if (separator >= 0) {
						clientId = decodeURIComponent(decoded.slice(0, separator));
						clientSecret = decodeURIComponent(decoded.slice(separator + 1));
					}
				} catch {
					return this.oauthProviderError("invalid_client", "Invalid client authentication.", 401);
				}
			}
			try {
				const tokens = this.oidc.exchangeCode({
					code: form.get("code"),
					clientId,
					clientSecret,
					redirectUri: form.get("redirect_uri"),
					codeVerifier: form.get("code_verifier")
				});
				return jsonResponse(tokens);
			} catch (error) {
				if (error instanceof IdError) {
					if (error.code === "INVALID_CLIENT") return this.oauthProviderError("invalid_client", error.message, 401);
					if (error.code === "INVALID_GRANT" || error.code === "INVALID_INPUT") return this.oauthProviderError("invalid_grant", error.message, 400);
				}
				throw error;
			}
		}

		if (pathname === "/oauth2/userinfo" && (method === "GET" || method === "POST")) {
			const authorization = request.headers.get("authorization");
			const bearer = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
			if (!bearer) {
				return jsonResponse({ error: "invalid_token", error_description: "Missing access token." }, 401, { "WWW-Authenticate": 'Bearer error="invalid_token"' });
			}
			try {
				return jsonResponse(this.oidc.getUserInfo(bearer));
			} catch (error) {
				if (error instanceof IdError) {
					return jsonResponse({ error: "invalid_token", error_description: error.message }, 401, { "WWW-Authenticate": 'Bearer error="invalid_token"' });
				}
				throw error;
			}
		}

		if (pathname === "/oauth2/revoke" && method === "POST") {
			const form = await readForm(request);
			let clientId = form.get("client_id");
			let clientSecret = form.get("client_secret");
			const authorization = request.headers.get("authorization");
			if (authorization?.startsWith("Basic ")) {
				try {
					const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
					const separator = decoded.indexOf(":");
					if (separator >= 0) {
						clientId = decodeURIComponent(decoded.slice(0, separator));
						clientSecret = decodeURIComponent(decoded.slice(separator + 1));
					}
				} catch {
					return this.oauthProviderError("invalid_client", "Invalid client authentication.", 401);
				}
			}
			try {
				this.oidc.revokeToken(form.get("token"), clientId, clientSecret);
			} catch (error) {
				if (error instanceof IdError && error.code === "INVALID_CLIENT") return this.oauthProviderError("invalid_client", error.message, 401);
				throw error;
			}
			return jsonResponse({});
		}

		return jsonResponse({ error: "NOT_FOUND" }, 404);
	}

	async handle(request: Request): Promise<Response> {
		let response: Response;
		try {
			response = await this.handleRoute(request);
		} catch (error) {
			if (error instanceof IdError) response = jsonResponse({ error: error.code, message: error.message }, error.status, error instanceof RequestBodyTooLargeError ? { Connection: "close" } : {});
			else response = jsonResponse({ error: "INTERNAL_ERROR" }, 500);
		}
		return this.decorate(response, request);
	}
}

export const createIdApp = (service: AccountService, config: IdConfig, options: IdAppOptions = {}): IdApp => new IdApp(service, config, options);
