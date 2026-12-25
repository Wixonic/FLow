import assert from "node:assert/strict";
import { test } from "node:test";

import { AccountService } from "../accounts.ts";
import { createIdConfig } from "../config.ts";
import { IdDatabase } from "../database.ts";
import { createIdApp } from "../http.ts";
import type { EmailMessage, Mailer } from "../mail.ts";
import { MatrixLinker } from "../matrix.ts";

class MemoryMailer implements Mailer {
	readonly messages: EmailMessage[] = [];
	async send(message: EmailMessage): Promise<void> {
		this.messages.push(message);
	}
}

const call = (app: ReturnType<typeof createIdApp>, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => app.handle(new Request(`https://id.flow.wixonic.fr${path}`, {
	method,
	headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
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

const setup = async () => {
	const database = new IdDatabase(":memory:");
	const mailer = new MemoryMailer();
	const config = createIdConfig({ secureCookies: false, webOrigin: "https://flow.wixonic.fr", issuer: "https://id.flow.wixonic.fr" });
	const service = new AccountService(database, config, { mailer });
	const requests: Array<{ url: string; authorization: string | null }> = [];
	let subject = "@wixonic:matrix.example";
	const fetchMock: typeof fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const headers = new Headers(init?.headers);
		requests.push({ url, authorization: headers.get("authorization") });
		if (url === "https://matrix.example/.well-known/matrix/client") {
			return Response.json({ "m.homeserver": { base_url: "https://matrix.example" } });
		}
		if (url.startsWith("https://matrix.example/_matrix/federation/v1/openid/userinfo?")) {
			const token = new URL(url).searchParams.get("access_token");
			if (token === "valid-openid-token") return Response.json({ sub: subject });
			return new Response("nope", { status: 401 });
		}
		return new Response("not found", { status: 404 });
	};
	const linker = new MatrixLinker(service, config, { fetch: fetchMock, resolveHost: async () => ({ address: "93.184.216.34", family: 4 }) });
	const app = createIdApp(service, config, { matrixLinker: linker });
	return { database, mailer, config, service, linker, app, requests, setSubject: (next: string) => { subject = next; } };
};

const createActiveAccount = async (app: ReturnType<typeof createIdApp>, mailer: MemoryMailer, handle: string, email: string) => {
	const created = await call(app, "POST", "/api/v1/accounts", { handle, email, password: "correct-horse-battery" });
	assert.equal(created.status, 201);
	const mail = mailer.messages.filter((message) => message.kind === "verify_email").at(-1);
	const token = /verify-email\?token=([A-Za-z0-9_-]+)/.exec(mail?.text ?? "")?.[1];
	assert.ok(token);
	const verified = await call(app, "POST", "/api/v1/emails/verify", { token });
	assert.equal(verified.status, 200);
	return cookiePairs(verified);
};

test("external Matrix accounts are linked via Matrix OpenID proof, without storing the proof token", async () => {
	const { app, mailer, service, database, requests, setSubject } = await setup();
	const cookies = await createActiveAccount(app, mailer, "wixonic", "wixonic@example.com");
	const session = { cookie: `flow_id=${cookies.flow_id}; flow_csrf=${cookies.flow_csrf}`, "x-csrf-token": cookies.flow_csrf ?? "" };

	const linked = await call(app, "POST", "/api/v1/me/matrix-accounts", {
		homeserver: "matrix.example",
		userId: "@wixonic:matrix.example",
		openidToken: "valid-openid-token"
	}, session);
	assert.equal(linked.status, 201);
	const matrixAccount = (await linked.json() as { matrixAccount: Record<string, unknown> }).matrixAccount;
	assert.equal(matrixAccount.homeserver, "matrix.example");
	assert.equal(matrixAccount.userId, "@wixonic:matrix.example");
	assert.equal("openidToken" in matrixAccount, false);

	assert.equal(requests.some((entry) => entry.url === "https://matrix.example/.well-known/matrix/client"), true);
	const userinfo = requests.find((entry) => entry.url.includes("/openid/userinfo"));
	assert.ok(userinfo);
	assert.match(userinfo.url, /access_token=valid-openid-token/);
	assert.equal(userinfo.authorization, "Bearer valid-openid-token");

	const columns = database.connection.prepare("PRAGMA table_info(matrix_accounts)").all() as unknown as Array<{ name: string }>;
	assert.deepEqual(columns.map((column) => column.name), ["homeserver", "user_id", "account_id", "linked_at", "provisioned_at"]);
	const stored = JSON.stringify(database.connection.prepare("SELECT * FROM matrix_accounts").all());
	assert.equal(stored.includes("valid-openid-token"), false);

	const overview = await call(app, "GET", "/api/v1/me/overview", undefined, { cookie: `flow_id=${cookies.flow_id}` });
	const accounts = (await overview.json() as { matrixAccounts: Array<{ homeserver: string; userId: string }> }).matrixAccounts;
	assert.deepEqual(accounts.map((entry) => [entry.homeserver, entry.userId]), [
		["flow.wixonic.fr", "@wixonic:flow.wixonic.fr"],
		["matrix.example", "@wixonic:matrix.example"]
	]);

	const idempotent = await call(app, "POST", "/api/v1/me/matrix-accounts", {
		homeserver: "matrix.example",
		userId: "@wixonic:matrix.example",
		openidToken: "valid-openid-token"
	}, session);
	assert.equal(idempotent.status, 201);

	setSubject("@someone-else:matrix.example");
	const mismatch = await call(app, "POST", "/api/v1/me/matrix-accounts", {
		homeserver: "matrix.example",
		userId: "@wixonic:matrix.example",
		openidToken: "valid-openid-token"
	}, session);
	assert.equal(mismatch.status, 400);
	assert.equal((await mismatch.json() as { error: string }).error, "MATRIX_LINK_FAILED");

	const wrongHomeserver = await call(app, "POST", "/api/v1/me/matrix-accounts", {
		homeserver: "other.example",
		userId: "@wixonic:matrix.example",
		openidToken: "valid-openid-token"
	}, session);
	assert.equal(wrongHomeserver.status, 400);

	const invalidToken = await call(app, "POST", "/api/v1/me/matrix-accounts", {
		homeserver: "matrix.example",
		userId: "@wixonic:matrix.example",
		openidToken: "invalid-openid"
	}, session);
	assert.equal(invalidToken.status, 400);
	assert.equal((await invalidToken.json() as { error: string }).error, "MATRIX_LINK_FAILED");

	// Another FLow ID cannot claim the same Matrix account.
	const otherCookies = await createActiveAccount(app, mailer, "other_user", "other@example.com");
	const otherSession = { cookie: `flow_id=${otherCookies.flow_id}; flow_csrf=${otherCookies.flow_csrf}`, "x-csrf-token": otherCookies.flow_csrf ?? "" };
	setSubject("@wixonic:matrix.example");
	const stolen = await call(app, "POST", "/api/v1/me/matrix-accounts", {
		homeserver: "matrix.example",
		userId: "@wixonic:matrix.example",
		openidToken: "valid-openid-token"
	}, otherSession);
	assert.equal(stolen.status, 409);
	assert.equal((await stolen.json() as { error: string }).error, "MATRIX_ACCOUNT_TAKEN");

	const unlink = await call(app, "DELETE", "/api/v1/me/matrix-accounts", {
		homeserver: "matrix.example",
		userId: "@wixonic:matrix.example"
	}, session);
	assert.equal(unlink.status, 204);
	const after = service.listMatrixAccounts((service.getAuthenticatedSession(cookies.flow_id)?.account.id) ?? "");
	assert.equal(after.some((entry) => entry.homeserver === "matrix.example"), false);

	const unlinkAgain = await call(app, "DELETE", "/api/v1/me/matrix-accounts", {
		homeserver: "matrix.example",
		userId: "@wixonic:matrix.example"
	}, session);
	assert.equal(unlinkAgain.status, 404);
});

test("Matrix linking rejects localhost-style user IDs that do not match the declared homeserver", async () => {
	const { app, mailer } = await setup();
	const cookies = await createActiveAccount(app, mailer, "wixonic", "wixonic@example.com");
	const session = { cookie: `flow_id=${cookies.flow_id}; flow_csrf=${cookies.flow_csrf}`, "x-csrf-token": cookies.flow_csrf ?? "" };

	const mismatchedId = await call(app, "POST", "/api/v1/me/matrix-accounts", {
		homeserver: "matrix.example",
		userId: "@wixonic:evil.example",
		openidToken: "valid-openid-token"
	}, session);
	assert.equal(mismatchedId.status, 400);
	assert.equal((await mismatchedId.json() as { error: string }).error, "INVALID_INPUT");

	const missingCsrf = await call(app, "POST", "/api/v1/me/matrix-accounts", {
		homeserver: "matrix.example",
		userId: "@wixonic:matrix.example",
		openidToken: "valid-openid-token"
	}, { cookie: `flow_id=${cookies.flow_id}` });
	assert.equal(missingCsrf.status, 403);
});
