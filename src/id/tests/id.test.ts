import assert from "node:assert/strict";
import { test } from "node:test";

import { AccountService } from "../accounts.ts";
import { createIdConfig, type IdConfig } from "../config.ts";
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
	const database = new IdDatabase(":memory:");
	const config: IdConfig = createIdConfig({ secureCookies: false, webOrigin: "https://flow.wixonic.fr", issuer: "https://id.flow.wixonic.fr" });
	const mailer = new MemoryMailer();
	const service = new AccountService(database, config, { mailer });
	const app = createIdApp(service, config);
	return { database, config, mailer, service, app };
};

const POST = (app: ReturnType<typeof createIdApp>, path: string, body: unknown, headers: Record<string, string> = {}) => app.handle(new Request(`https://id.flow.wixonic.fr${path}`, {
	method: "POST",
	headers: { "content-type": "application/json", "user-agent": "Test browser", ...headers },
	body: JSON.stringify(body)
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

const tokenFromMail = (mailer: MemoryMailer): string => {
	const mail = mailer.messages.find((message) => message.kind === "verify_email");
	assert.ok(mail, "verification email was queued");
	const match = /verify-email\?token=([A-Za-z0-9_-]+)/.exec(mail.text);
	assert.ok(match?.[1], "verification email contains a token link");
	return match[1];
};

test("handle registry rejects invalid, reserved and duplicate handles, and never releases a tombstone", async () => {
	const { app, service, mailer } = setup();

	const reserved = await POST(app, "/api/v1/accounts", { handle: "Admin", email: "a@example.com", password: "correct-horse-battery" });
	assert.equal(reserved.status, 400);
	assert.equal((await reserved.json() as { error: string }).error, "INVALID_HANDLE");

	const invalid = await POST(app, "/api/v1/accounts", { handle: "a", email: "a@example.com", password: "correct-horse-battery" });
	assert.equal(invalid.status, 400);

	const created = await POST(app, "/api/v1/accounts", { handle: "wixonic", email: "wixonic@example.com", password: "correct-horse-battery" });
	assert.equal(created.status, 201);
	const account = (await created.json() as { account: { id: string; handle: string; status: string; publicEnabled: boolean } }).account;
	assert.equal(account.handle, "wixonic");
	assert.equal(account.status, "pending");
	assert.equal(account.publicEnabled, false);
	assert.equal(mailer.messages.length, 1);

	const duplicateHandle = await POST(app, "/api/v1/accounts", { handle: "wixonic", email: "other@example.com", password: "correct-horse-battery" });
	assert.equal(duplicateHandle.status, 409);
	assert.equal((await duplicateHandle.json() as { error: string }).error, "HANDLE_TAKEN");

	const duplicateEmail = await POST(app, "/api/v1/accounts", { handle: "other_handle", email: "wixonic@example.com", password: "correct-horse-battery" });
	assert.equal(duplicateEmail.status, 409);
	assert.equal((await duplicateEmail.json() as { error: string }).error, "EMAIL_TAKEN");

	service.closeAccount(account.id);

	const reusedHandle = await POST(app, "/api/v1/accounts", { handle: "wixonic", email: "new@example.com", password: "correct-horse-battery" });
	assert.equal(reusedHandle.status, 409);
	assert.equal((await reusedHandle.json() as { error: string }).error, "HANDLE_TAKEN");

	const reusedEmail = await POST(app, "/api/v1/accounts", { handle: "new_handle", email: "wixonic@example.com", password: "correct-horse-battery" });
	assert.equal(reusedEmail.status, 201);
});

test("email verification activates the account, issues a session and can only be used once", async () => {
	const { app, mailer } = setup();
	const created = await POST(app, "/api/v1/accounts", { handle: "wixonic", email: "wixonic@example.com", password: "correct-horse-battery" });
	assert.equal(created.status, 201);
	const token = tokenFromMail(mailer);

	const verified = await POST(app, "/api/v1/emails/verify", { token });
	assert.equal(verified.status, 200);
	const body = await verified.json() as { account: { status: string; emailVerified: boolean } };
	assert.equal(body.account.status, "active");
	assert.equal(body.account.emailVerified, true);
	assert.equal(mailer.messages.some((message) => message.kind === "login_alert"), true);

	const cookies = cookiePairs(verified);
	assert.ok(cookies.flow_id);
	assert.ok(cookies.flow_csrf);

	const replay = await POST(app, "/api/v1/emails/verify", { token });
	assert.equal(replay.status, 400);
	assert.equal((await replay.json() as { error: string }).error, "INVALID_TOKEN");

	const me = await app.handle(new Request("https://id.flow.wixonic.fr/api/v1/me", { headers: { cookie: `flow_id=${cookies.flow_id}` } }));
	assert.equal(me.status, 200);
	assert.equal((await me.json() as { account: { handle: string; email: string } }).account.email, "wixonic@example.com");
});

test("sign-in requires a verified account, sends a login alert and protects mutations with CSRF", async () => {
	const { app, mailer } = setup();
	await POST(app, "/api/v1/accounts", { handle: "wixonic", email: "wixonic@example.com", password: "correct-horse-battery" });
	const token = tokenFromMail(mailer);
	await POST(app, "/api/v1/emails/verify", { token });

	await POST(app, "/api/v1/accounts", { handle: "pending_user", email: "pending@example.com", password: "correct-horse-battery" });
	const pending = await POST(app, "/api/v1/sessions", { email: "pending@example.com", password: "correct-horse-battery" });
	assert.equal(pending.status, 403);
	assert.equal((await pending.json() as { error: string }).error, "EMAIL_NOT_VERIFIED");

	const alertsBefore = mailer.messages.filter((message) => message.kind === "login_alert").length;
	const wrong = await POST(app, "/api/v1/sessions", { email: "wixonic@example.com", password: "wrong-password-123" });
	assert.equal(wrong.status, 401);
	assert.equal((await wrong.json() as { error: string }).error, "INVALID_CREDENTIALS");

	const signedIn = await POST(app, "/api/v1/sessions", { email: "WIXONIC@example.com", password: "correct-horse-battery" });
	assert.equal(signedIn.status, 200);
	assert.equal(mailer.messages.filter((message) => message.kind === "login_alert").length, alertsBefore + 1);
	const cookies = cookiePairs(signedIn);
	const cookieHeader = `flow_id=${cookies.flow_id}; flow_csrf=${cookies.flow_csrf}`;

	const noCsrf = await app.handle(new Request("https://id.flow.wixonic.fr/api/v1/me/profile", {
		method: "PATCH",
		headers: { cookie: cookieHeader, "content-type": "application/json" },
		body: JSON.stringify({ displayName: "Wix" })
	}));
	assert.equal(noCsrf.status, 403);

	const updated = await app.handle(new Request("https://id.flow.wixonic.fr/api/v1/me/profile", {
		method: "PATCH",
		headers: { cookie: cookieHeader, "content-type": "application/json", "x-csrf-token": cookies.flow_csrf ?? "" },
		body: JSON.stringify({ displayName: "Wix", bio: "Building FLow.", publicEnabled: true })
	}));
	assert.equal(updated.status, 200);
	const profile = (await updated.json() as { account: { displayName: string; bio: string; publicEnabled: boolean } }).account;
	assert.deepEqual(profile, { ...profile, displayName: "Wix", bio: "Building FLow.", publicEnabled: true });

	const signedOut = await app.handle(new Request("https://id.flow.wixonic.fr/api/v1/sessions/current", {
		method: "DELETE",
		headers: { cookie: cookieHeader, "x-csrf-token": cookies.flow_csrf ?? "" }
	}));
	assert.equal(signedOut.status, 204);
	const afterLogout = await app.handle(new Request("https://id.flow.wixonic.fr/api/v1/me", { headers: { cookie: cookieHeader } }));
	assert.equal(afterLogout.status, 401);
});

test("public profile is an explicit projection and hidden states share the same 404", async () => {
	const { app, mailer, service } = setup();
	await POST(app, "/api/v1/accounts", { handle: "wixonic", email: "wixonic@example.com", password: "correct-horse-battery" });
	const token = tokenFromMail(mailer);
	const verified = await POST(app, "/api/v1/emails/verify", { token });
	const cookies = cookiePairs(verified);
	const cookieHeader = `flow_id=${cookies.flow_id}; flow_csrf=${cookies.flow_csrf}`;

	const hidden = await app.handle(new Request("https://id.flow.wixonic.fr/api/public/users/wixonic"));
	assert.equal(hidden.status, 404);
	const hiddenBody = await hidden.text();
	const unknown = await app.handle(new Request("https://id.flow.wixonic.fr/api/public/users/does_not_exist"));
	assert.equal(unknown.status, 404);
	assert.equal(await unknown.text(), hiddenBody);

	const updated = await app.handle(new Request("https://id.flow.wixonic.fr/api/v1/me/profile", {
		method: "PATCH",
		headers: { cookie: cookieHeader, "content-type": "application/json", "x-csrf-token": cookies.flow_csrf ?? "" },
		body: JSON.stringify({ displayName: "Wixonic", bio: "Building FLow.", publicEnabled: true })
	}));
	assert.equal(updated.status, 200);

	const visible = await app.handle(new Request("https://id.flow.wixonic.fr/api/public/users/wixonic"));
	assert.equal(visible.status, 200);
	const profile = (await visible.json() as { profile: Record<string, unknown> }).profile;
	assert.deepEqual(profile, { handle: "wixonic", displayName: "Wixonic", bio: "Building FLow." });
	assert.equal("email" in profile, false);

	const account = service.getAuthenticatedSession(cookies.flow_id)?.account;
	assert.ok(account);
	service.closeAccount(account.id);
	const closed = await app.handle(new Request("https://id.flow.wixonic.fr/api/public/users/wixonic"));
	assert.equal(closed.status, 404);
	assert.equal(await closed.text(), hiddenBody);
});
