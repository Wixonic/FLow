import assert from "node:assert/strict";
import { test } from "node:test";

import { AccountService } from "../accounts.ts";
import { createIdConfig } from "../config.ts";
import { IdDatabase } from "../database.ts";
import { createIdApp } from "../http.ts";
import type { EmailMessage, Mailer } from "../mail.ts";

class MemoryMailer implements Mailer {
	readonly messages: EmailMessage[] = [];
	async send(message: EmailMessage): Promise<void> {
		this.messages.push(message);
	}
}

interface ProviderMock {
	discordProfile: { id: string; username: string; email: string | null; verified: boolean };
	githubUser: { id: number; login: string; email?: string | null };
	githubEmails: Array<{ email: string; primary: boolean; verified: boolean }>;
	tokenRequests: Array<{ url: string; body: string }>;
}

const setup = () => {
	const database = new IdDatabase(":memory:");
	const mailer = new MemoryMailer();
	const mock: ProviderMock = {
		discordProfile: { id: "123456", username: "wixonic", email: "wixonic@example.com", verified: true },
		githubUser: { id: 4242, login: "Wixonic" },
		githubEmails: [{ email: "wixonic@example.com", primary: true, verified: true }],
		tokenRequests: []
	};
	const fetchMock: typeof fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url === "https://discord.test/token" || url === "https://github.test/token") {
			mock.tokenRequests.push({ url, body: String(init?.body ?? "") });
			return Response.json({ access_token: "provider-access-token", token_type: "bearer" });
		}
		if (url === "https://discord.test/users/@me") return Response.json(mock.discordProfile);
		if (url === "https://github.test/user") return Response.json(mock.githubUser);
		if (url === "https://github.test/user/emails") return Response.json(mock.githubEmails);
		return new Response("not found", { status: 404 });
	};
	const config = createIdConfig({
		secureCookies: false,
		webOrigin: "https://flow.wixonic.fr",
		issuer: "https://id.flow.wixonic.fr",
		oauthProviders: {
			discord: {
				clientId: "discord-client",
				clientSecret: "discord-secret",
				authorizeUrl: "https://discord.test/authorize",
				tokenUrl: "https://discord.test/token",
				userUrl: "https://discord.test/users/@me"
			},
			github: {
				clientId: "github-client",
				clientSecret: "github-secret",
				authorizeUrl: "https://github.test/authorize",
				tokenUrl: "https://github.test/token",
				userUrl: "https://github.test/user",
				emailsUrl: "https://github.test/user/emails"
			}
		}
	});
	const service = new AccountService(database, config, { mailer });
	const app = createIdApp(service, config, { oauth: undefined });
	return { database, config, mailer, service, app, mock, fetchMock };
};

const makeAppWithMockFetch = async () => {
	const base = setup();
	const { OAuthService } = await import("../oauth.ts");
	const oauth = new OAuthService(base.service, base.config, { fetch: base.fetchMock });
	const app = createIdApp(base.service, base.config, { oauth });
	return { ...base, app };
};

const call = (app: ReturnType<typeof createIdApp>, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => app.handle(new Request(`https://id.flow.wixonic.fr${path}`, {
	method,
	headers: {
		accept: "application/json",
		...(body !== undefined ? { "content-type": "application/json" } : {}),
		"user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
		...headers
	},
	...(body !== undefined ? { body: JSON.stringify(body) } : {})
}));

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

const cookieHeader = (cookies: Record<string, string>): string => `flow_id=${cookies.flow_id ?? ""}; flow_csrf=${cookies.flow_csrf ?? ""}`;

const startOAuth = async (app: ReturnType<typeof createIdApp>, provider: string, options: { cookie?: string; returnTo?: string; link?: boolean } = {}) => {
	const response = await call(app, "POST", `/api/v1/oauth/${provider}/start`, {
		...(options.returnTo ? { returnTo: options.returnTo } : {}),
		...(options.link ? { link: true } : {})
	}, options.cookie ? { cookie: options.cookie } : {});
	assert.equal(response.status, 200);
	const { authorizationUrl } = await response.json() as { authorizationUrl: string };
	const url = new URL(authorizationUrl);
	const state = url.searchParams.get("state");
	assert.ok(state);
	const stateCookie = response.headers.getSetCookie().map((entry) => entry.split(";")[0] ?? "").find((entry) => entry.startsWith("flow_id_oauth_state=")) ?? "";
	assert.ok(stateCookie);
	return { url, state, cookie: stateCookie };
};

const verifyPasswordAccount = async (app: ReturnType<typeof createIdApp>, mailer: MemoryMailer, handle: string, email: string) => {
	const created = await call(app, "POST", "/api/v1/accounts", { handle, email, password: "correct-horse-battery" });
	assert.equal(created.status, 201);
	const mail = mailer.messages.filter((message) => message.kind === "verify_email").at(-1);
	const token = /verify-email\?token=([A-Za-z0-9_-]+)/.exec(mail?.text ?? "")?.[1];
	assert.ok(token);
	const verified = await call(app, "POST", "/api/v1/emails/verify", { token });
	assert.equal(verified.status, 200);
	return cookiePairs(verified);
};

test("OAuth signup creates a verified account only after choosing a handle, and the state is single-use", async () => {
	const { app, mailer, mock } = await makeAppWithMockFetch();

	const { url, state, cookie: startCookie } = await startOAuth(app, "github");
	assert.equal(url.origin, "https://github.test");
	assert.equal(url.searchParams.get("client_id"), "github-client");
	assert.equal(url.searchParams.get("redirect_uri"), "https://id.flow.wixonic.fr/api/v1/oauth/github/callback");
	assert.match(url.searchParams.get("scope") ?? "", /user:email/);

	const callback = await call(app, "GET", `/api/v1/oauth/github/callback?code=code-1&state=${encodeURIComponent(state)}`, undefined, { cookie: startCookie });
	assert.equal(callback.status, 200);
	const pending = await callback.json() as { type: string; provider: string; email: string; username: string; registrationToken: string };
	assert.equal(pending.type, "pending");
	assert.equal(pending.provider, "github");
	assert.equal(pending.email, "wixonic@example.com");
	assert.equal(pending.username, "Wixonic");
	assert.equal(mock.tokenRequests.length, 1);
	assert.match(mock.tokenRequests[0]?.body ?? "", /code=code-1/);
	assert.match(mock.tokenRequests[0]?.body ?? "", /client_secret=github-secret/);

	const replay = await call(app, "GET", `/api/v1/oauth/github/callback?code=code-1&state=${encodeURIComponent(state)}`);
	assert.equal(replay.status, 400);
	assert.equal((await replay.json() as { error: string }).error, "OAUTH_STATE_INVALID");

	const pendingCookies = cookiePairs(callback);
	assert.ok(pendingCookies.flow_id_oauth);
	const pendingInfo = await call(app, "GET", "/api/v1/oauth/pending", undefined, { cookie: `flow_id_oauth=${pendingCookies.flow_id_oauth}` });
	assert.equal(pendingInfo.status, 200);
	assert.equal((await pendingInfo.json() as { email: string }).email, "wixonic@example.com");

	const takenBefore = await call(app, "POST", "/api/v1/oauth/complete", { handle: "wixonic" }, { cookie: `flow_id_oauth=${pendingCookies.flow_id_oauth}` });
	assert.equal(takenBefore.status, 200);
	const account = (await takenBefore.json() as { account: { handle: string; status: string; emailVerified: boolean; emailSource: string } }).account;
	assert.equal(account.handle, "wixonic");
	assert.equal(account.status, "active");
	assert.equal(account.emailVerified, true);
	assert.equal(account.emailSource, "github");
	const sessionCookies = cookiePairs(takenBefore);
	assert.ok(sessionCookies.flow_id);
	assert.ok(sessionCookies.flow_csrf);
	assert.ok(mailer.messages.some((message) => message.kind === "login_alert" && message.text.includes("Method: GitHub")));

	const overview = await call(app, "GET", "/api/v1/me/overview", undefined, { cookie: cookieHeader(sessionCookies) });
	const overviewBody = await overview.json() as { identities: Array<{ provider: string; username: string }>; matrixAccounts: Array<{ userId: string }> };
	assert.deepEqual(overviewBody.identities.map((identity) => [identity.provider, identity.username]), [["github", "Wixonic"]]);
	assert.equal(overviewBody.matrixAccounts.some((entry) => entry.userId === "@wixonic:flow.wixonic.fr"), true);

	const pendingReplay = await call(app, "POST", "/api/v1/oauth/complete", { token: pending.registrationToken, handle: "wixonic" });
	assert.equal(pendingReplay.status, 400);
});

test("returning OAuth users sign in directly, and linking requires an authenticated session", async () => {
	const { app, mailer } = await makeAppWithMockFetch();
	const cookies = await verifyPasswordAccount(app, mailer, "wixonic", "wixonic@example.com");

	const linkStart = await startOAuth(app, "discord", { cookie: cookieHeader(cookies), link: true });
	const linked = await call(app, "GET", `/api/v1/oauth/discord/callback?code=discord-code&state=${encodeURIComponent(linkStart.state)}`, undefined, { cookie: `${cookieHeader(cookies)}; ${linkStart.cookie}` });
	assert.equal(linked.status, 200);
	const linkedBody = await linked.json() as { type: string; redirectTo: string; account: { id: string } };
	assert.equal(linkedBody.type, "linked");
	assert.match(linkedBody.redirectTo, /\/account\/\?tab=methods$/);

	const overview = await call(app, "GET", "/api/v1/me/overview", undefined, { cookie: cookieHeader(cookies) });
	const identities = (await overview.json() as { identities: Array<{ provider: string; username: string }> }).identities;
	assert.deepEqual(identities.map((identity) => [identity.provider, identity.username]), [["discord", "wixonic"]]);

	const signIn = await startOAuth(app, "github");
	const callback = await call(app, "GET", `/api/v1/oauth/github/callback?code=code-2&state=${encodeURIComponent(signIn.state)}`, undefined, { cookie: signIn.cookie });
	// No GitHub identity exists yet and the email belongs to the password account: strict no auto-merge.
	assert.equal(callback.status, 409);
	assert.equal((await callback.json() as { error: string }).error, "EMAIL_TAKEN");

	const explicitLink = await startOAuth(app, "github", { cookie: cookieHeader(cookies), link: true });
	const linkedGithub = await call(app, "GET", `/api/v1/oauth/github/callback?code=code-3&state=${encodeURIComponent(explicitLink.state)}`, undefined, { cookie: `${cookieHeader(cookies)}; ${explicitLink.cookie}` });
	assert.equal(linkedGithub.status, 200);
	assert.equal((await linkedGithub.json() as { type: string }).type, "linked");

	const returning = await startOAuth(app, "github");
	const returningCallback = await call(app, "GET", `/api/v1/oauth/github/callback?code=code-4&state=${encodeURIComponent(returning.state)}`, undefined, { cookie: returning.cookie });
	assert.equal(returningCallback.status, 200);
	const returningBody = await returningCallback.json() as { type: string; account: { id: string } };
	assert.equal(returningBody.type, "session");
	assert.equal(cookiePairs(returningCallback).flow_id !== undefined, true);
});

test("accounts without a password cannot unlink their last sign-in method", async () => {
	const { app, mailer, mock } = await makeAppWithMockFetch();
	mock.githubEmails = [{ email: "only@example.com", primary: true, verified: true }];
	mock.githubUser = { id: 999, login: "OnlyGithub" };

	const start = await startOAuth(app, "github");
	const callback = await call(app, "GET", `/api/v1/oauth/github/callback?code=c&state=${encodeURIComponent(start.state)}`, undefined, { cookie: start.cookie });
	const pending = await callback.json() as { registrationToken: string };
	const completed = await call(app, "POST", "/api/v1/oauth/complete", { token: pending.registrationToken, handle: "only_github" });
	assert.equal(completed.status, 200);
	const cookies = cookiePairs(completed);

	const unlink = await call(app, "DELETE", "/api/v1/me/identities/github", undefined, {
		cookie: cookieHeader(cookies),
		"x-csrf-token": cookies.flow_csrf ?? ""
	});
	assert.equal(unlink.status, 409);
	assert.equal((await unlink.json() as { error: string }).error, "LAST_SIGN_IN_METHOD");

	const setPassword = await call(app, "POST", "/api/v1/me/password", { password: "long-enough-password" }, {
		cookie: cookieHeader(cookies),
		"x-csrf-token": cookies.flow_csrf ?? ""
	});
	assert.equal(setPassword.status, 200);
	const unlinkNow = await call(app, "DELETE", "/api/v1/me/identities/github", undefined, {
		cookie: cookieHeader(cookies),
		"x-csrf-token": cookies.flow_csrf ?? ""
	});
	assert.equal(unlinkNow.status, 204);
	void mailer;
});

test("OAuth requires a verified provider email and reports unconfigured providers", async () => {
	const { app, mock } = await makeAppWithMockFetch();
	mock.discordProfile = { id: "55", username: "unverified", email: "unverified@example.com", verified: false };
	const start = await startOAuth(app, "discord");
	const callback = await call(app, "GET", `/api/v1/oauth/discord/callback?code=c&state=${encodeURIComponent(start.state)}`, undefined, { cookie: start.cookie });
	assert.equal(callback.status, 400);
	assert.equal((await callback.json() as { error: string }).error, "OAUTH_EMAIL_REQUIRED");

	mock.githubEmails = [
		{ email: "primary-unverified@example.com", primary: true, verified: false },
		{ email: "secondary@example.com", primary: false, verified: true }
	];
	mock.githubUser = { id: 1001, login: "Secondary" };
	const githubStart = await startOAuth(app, "github");
	const githubCallback = await call(app, "GET", `/api/v1/oauth/github/callback?code=c&state=${encodeURIComponent(githubStart.state)}`, undefined, { cookie: githubStart.cookie });
	assert.equal(githubCallback.status, 200);
	assert.equal((await githubCallback.json() as { email: string }).email, "secondary@example.com");

	const database = new IdDatabase(":memory:");
	const mailer = new MemoryMailer();
	const config = createIdConfig({ secureCookies: false, oauthProviders: {} });
	const service = new AccountService(database, config, { mailer });
	const unconfiguredApp = createIdApp(service, config);
	const missing = await call(unconfiguredApp, "POST", "/api/v1/oauth/discord/start", {});
	assert.equal(missing.status, 503);
	assert.equal((await missing.json() as { error: string }).error, "NOT_CONFIGURED");
});
