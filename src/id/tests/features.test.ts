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

const setup = () => {
	let now = Date.UTC(2026, 11, 25, 14, 32);
	const database = new IdDatabase(":memory:");
	const config = createIdConfig({ secureCookies: false, webOrigin: "https://flow.wixonic.fr", issuer: "https://id.flow.wixonic.fr" });
	const mailer = new MemoryMailer();
	const service = new AccountService(database, config, { mailer, clock: () => now });
	const app = createIdApp(service, config);
	return {
		database,
		config,
		mailer,
		service,
		app,
		advance: (milliseconds: number) => { now += milliseconds; }
	};
};

const call = (app: ReturnType<typeof createIdApp>, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => app.handle(new Request(`https://id.flow.wixonic.fr${path}`, {
	method,
	headers: {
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

const tokenFromMail = (mailer: MemoryMailer, kind: EmailMessage["kind"], pattern: RegExp): string => {
	const message = [...mailer.messages].reverse().find((entry) => entry.kind === kind);
	assert.ok(message, `${kind} email was queued`);
	const match = pattern.exec(message.text);
	assert.ok(match?.[1], `${kind} email contains a token`);
	return match[1];
};

test("email signup without a handle verifies the email, then claims @handle and creates one canonical Matrix link", async () => {
	const { app, mailer, advance } = setup();

	const created = await call(app, "POST", "/api/v1/accounts", { email: "wixonic@example.com", password: "correct-horse-battery" });
	assert.equal(created.status, 201);
	const pending = (await created.json() as { account: { handle: string | null; status: string } }).account;
	assert.equal(pending.handle, null);
	assert.equal(pending.status, "pending");

	const available = await call(app, "GET", "/api/v1/handles/Wixonic");
	assert.deepEqual(await available.json(), { handle: "wixonic", available: true });
	const reserved = await call(app, "GET", "/api/v1/handles/admin");
	assert.equal((await reserved.json() as { available: boolean; reason: string }).reason, "reserved");
	const invalid = await call(app, "GET", "/api/v1/handles/a");
	assert.equal((await invalid.json() as { available: boolean; reason: string }).reason, "invalid");

	const token = tokenFromMail(mailer, "verify_email", /verify-email\?token=([A-Za-z0-9_-]+)/);
	const verified = await call(app, "POST", "/api/v1/emails/verify", { token });
	assert.equal(verified.status, 200);
	const verifiedBody = await verified.json() as { needsHandle: boolean; handleToken: string; account: { status: string; emailVerified: boolean } };
	assert.equal(verifiedBody.needsHandle, true);
	assert.equal(verifiedBody.account.status, "pending");
	assert.equal(verifiedBody.account.emailVerified, true);
	assert.equal(cookiePairs(verified).flow_id, undefined);
	assert.ok(verifiedBody.handleToken);

	const needsHandle = await call(app, "POST", "/api/v1/sessions", { email: "wixonic@example.com", password: "correct-horse-battery" });
	assert.equal(needsHandle.status, 403);
	assert.equal((await needsHandle.json() as { error: string }).error, "HANDLE_REQUIRED");

	const takenBeforeClaim = await call(app, "GET", "/api/v1/handles/wixonic");
	assert.equal((await takenBeforeClaim.json() as { available: boolean }).available, true);

	const claimed = await call(app, "POST", "/api/v1/handles/claim", { token: verifiedBody.handleToken, handle: "Wixonic" });
	assert.equal(claimed.status, 200);
	const claimedAccount = (await claimed.json() as { account: { handle: string; status: string; displayName: string } }).account;
	assert.equal(claimedAccount.handle, "wixonic");
	assert.equal(claimedAccount.status, "active");
	assert.equal(claimedAccount.displayName, "wixonic");
	const cookies = cookiePairs(claimed);
	assert.ok(cookies.flow_id);
	assert.ok(cookies.flow_csrf);

	const replay = await call(app, "POST", "/api/v1/handles/claim", { token: verifiedBody.handleToken, handle: "another_handle" });
	assert.equal(replay.status, 400);
	assert.equal((await replay.json() as { error: string }).error, "INVALID_TOKEN");

	const taken = await call(app, "GET", "/api/v1/handles/wixonic");
	assert.deepEqual(await taken.json(), { handle: "wixonic", available: false, reason: "taken" });

	const alert = mailer.messages.find((message) => message.kind === "login_alert");
	assert.ok(alert);
	assert.match(alert.text, /Method: Email and password/);
	assert.match(alert.text, /Device: Chrome on macOS/);
	assert.match(alert.text, /Time: Dec 25, 2026 · 14:3\d UTC/);
	assert.equal(alert.text.includes("—"), false);
	assert.ok(alert.html);
	assert.equal(alert.html.includes("—"), false);
	assert.match(alert.html, /New sign-in/);

	const overviewResponse = await call(app, "GET", "/api/v1/me/overview", undefined, { cookie: cookieHeader(cookies) });
	assert.equal(overviewResponse.status, 200);
	const overview = await overviewResponse.json() as { matrixAccounts: Array<{ homeserver: string; userId: string }>; sessions: Array<{ current: boolean }> };
	assert.deepEqual(overview.matrixAccounts.map((entry) => [entry.homeserver, entry.userId]), [["flow.wixonic.fr", "@wixonic:flow.wixonic.fr"]]);
	assert.equal(overview.sessions.length, 1);
	assert.equal(overview.sessions[0]?.current, true);

	const unlinkLocal = await call(app, "DELETE", "/api/v1/me/matrix-accounts", {
		homeserver: "flow.wixonic.fr",
		userId: "@wixonic:flow.wixonic.fr"
	}, { cookie: cookieHeader(cookies), "x-csrf-token": cookies.flow_csrf ?? "" });
	assert.equal(unlinkLocal.status, 409);
	assert.equal((await unlinkLocal.json() as { error: string }).error, "CANNOT_UNLINK_LOCAL");

	advance(1000);
});

test("verification resend is throttled, invalidates the previous link and resets passwords with session revocation", async () => {
	const { app, mailer, advance } = setup();

	const created = await call(app, "POST", "/api/v1/accounts", { handle: "wixonic", email: "wixonic@example.com", password: "correct-horse-battery" });
	assert.equal(created.status, 201);
	const firstToken = tokenFromMail(mailer, "verify_email", /verify-email\?token=([A-Za-z0-9_-]+)/);

	advance(10_000);
	const throttled = await call(app, "POST", "/api/v1/emails/resend", { email: "wixonic@example.com" });
	assert.equal(throttled.status, 202);
	assert.equal(mailer.messages.filter((message) => message.kind === "verify_email").length, 1);

	advance(60_000);
	const resent = await call(app, "POST", "/api/v1/emails/resend", { email: "wixonic@example.com" });
	assert.equal(resent.status, 202);
	assert.equal(mailer.messages.filter((message) => message.kind === "verify_email").length, 2);
	const secondToken = tokenFromMail(mailer, "verify_email", /verify-email\?token=([A-Za-z0-9_-]+)/);
	assert.notEqual(firstToken, secondToken);

	const oldLink = await call(app, "POST", "/api/v1/emails/verify", { token: firstToken });
	assert.equal(oldLink.status, 400);
	const verified = await call(app, "POST", "/api/v1/emails/verify", { token: secondToken });
	assert.equal(verified.status, 200);
	const cookiesA = cookiePairs(verified);

	const signedIn = await call(app, "POST", "/api/v1/sessions", { email: "wixonic@example.com", password: "correct-horse-battery" });
	assert.equal(signedIn.status, 200);
	const cookiesB = cookiePairs(signedIn);

	const overviewA = await call(app, "GET", "/api/v1/me/overview", undefined, { cookie: cookieHeader(cookiesA) });
	const sessions = (await overviewA.json() as { sessions: Array<{ id: string; current: boolean }> }).sessions;
	assert.equal(sessions.length, 2);
	const otherSession = sessions.find((session) => !session.current);
	assert.ok(otherSession);

	const revoke = await call(app, "DELETE", `/api/v1/me/sessions/${otherSession.id}`, undefined, {
		cookie: cookieHeader(cookiesA),
		"x-csrf-token": cookiesA.flow_csrf ?? ""
	});
	assert.equal(revoke.status, 204);
	const revokedMe = await call(app, "GET", "/api/v1/me", undefined, { cookie: cookieHeader(cookiesB) });
	assert.equal(revokedMe.status, 401);

	const forgotUnknown = await call(app, "POST", "/api/v1/passwords/forgot", { email: "nobody@example.com" });
	assert.equal(forgotUnknown.status, 202);
	assert.equal(mailer.messages.filter((message) => message.kind === "reset_password").length, 0);

	const forgot = await call(app, "POST", "/api/v1/passwords/forgot", { email: "wixonic@example.com" });
	assert.equal(forgot.status, 202);
	const resetMail = mailer.messages.find((message) => message.kind === "reset_password");
	assert.ok(resetMail);
	assert.match(resetMail.html ?? "", /Choose a new password/);
	assert.match(resetMail.html ?? "", /Choose a new password/);
	const resetToken = /reset-password\?token=([A-Za-z0-9_-]+)/.exec(resetMail.text)?.[1];
	assert.ok(resetToken);

	const shortPassword = await call(app, "POST", "/api/v1/passwords/reset", { token: resetToken, password: "short" });
	assert.equal(shortPassword.status, 400);
	const reset = await call(app, "POST", "/api/v1/passwords/reset", { token: resetToken, password: "brand-new-password" });
	assert.equal(reset.status, 200);

	const staleSession = await call(app, "GET", "/api/v1/me", undefined, { cookie: cookieHeader(cookiesA) });
	assert.equal(staleSession.status, 401);
	const oldPassword = await call(app, "POST", "/api/v1/sessions", { email: "wixonic@example.com", password: "correct-horse-battery" });
	assert.equal(oldPassword.status, 401);
	const newPassword = await call(app, "POST", "/api/v1/sessions", { email: "wixonic@example.com", password: "brand-new-password" });
	assert.equal(newPassword.status, 200);
	const reusedReset = await call(app, "POST", "/api/v1/passwords/reset", { token: resetToken, password: "another-password-123" });
	assert.equal(reusedReset.status, 400);

	const cookiesC = cookiePairs(newPassword);
	const change = await call(app, "POST", "/api/v1/me/email", { email: "new@example.com", currentPassword: "brand-new-password" }, {
		cookie: cookieHeader(cookiesC),
		"x-csrf-token": cookiesC.flow_csrf ?? ""
	});
	assert.equal(change.status, 202);
	const changeMail = mailer.messages.find((message) => message.kind === "change_email");
	assert.ok(changeMail);
	assert.equal(changeMail.to, "new@example.com");
	const changeToken = /verify-email\?token=([A-Za-z0-9_-]+)&change=1/.exec(changeMail.text)?.[1];
	assert.ok(changeToken);
	const confirmed = await call(app, "POST", "/api/v1/emails/change/verify", { token: changeToken });
	assert.equal(confirmed.status, 200);
	assert.equal((await confirmed.json() as { account: { email: string } }).account.email, "new@example.com");
	assert.equal((await call(app, "GET", "/api/v1/me", undefined, { cookie: cookieHeader(cookiesC) })).status, 401);

	const relogin = await call(app, "POST", "/api/v1/sessions", { email: "new@example.com", password: "brand-new-password" });
	assert.equal(relogin.status, 200);
	const cookiesD = cookiePairs(relogin);

	const wrongCurrent = await call(app, "POST", "/api/v1/me/password", { currentPassword: "wrong-password-123", password: "yet-another-password" }, {
		cookie: cookieHeader(cookiesD),
		"x-csrf-token": cookiesD.flow_csrf ?? ""
	});
	assert.equal(wrongCurrent.status, 401);
	const changed = await call(app, "POST", "/api/v1/me/password", { currentPassword: "brand-new-password", password: "yet-another-password" }, {
		cookie: cookieHeader(cookiesD),
		"x-csrf-token": cookiesD.flow_csrf ?? ""
	});
	assert.equal(changed.status, 200);

	const signOutAll = await call(app, "DELETE", "/api/v1/me/sessions", undefined, {
		cookie: cookieHeader(cookiesD),
		"x-csrf-token": cookiesD.flow_csrf ?? ""
	});
	assert.equal(signOutAll.status, 204);
	assert.equal((await call(app, "GET", "/api/v1/me", undefined, { cookie: cookieHeader(cookiesD) })).status, 401);
});
