import assert from "node:assert/strict";
import { after, mock, test } from "node:test";

import { closeHomeserver, silentLogger } from "./helpers.ts";

const { InternalApi } = await import("../lib/internal-api.ts");
const { handler, service } = await import("../../modules/homeserver.ts");

after(async () => {
	mock.restoreAll();
	await closeHomeserver();
});

test("homeserver service remains unavailable until startup succeeds", async () => {
	mock.method(console, "log", () => undefined);
	let fail = true;
	mock.method(InternalApi, "start", async () => { if (fail) throw new Error("Internal API startup failed"); });
	mock.method(InternalApi, "stop", async () => undefined);
	const request = () => new Request("http://localhost:3073/_matrix/client/versions");

	assert.equal(service.required, true);
	assert.equal((await handler.handle(silentLogger, request())).status, 503);
	await assert.rejects(async () => { await service.start(silentLogger); }, /Internal API startup failed/);
	assert.equal((await handler.handle(silentLogger, request())).status, 503);
	fail = false;
	await service.start(silentLogger);
	assert.equal((await handler.handle(silentLogger, request())).status, 200);
	await service.stop?.(silentLogger);
	assert.equal((await handler.handle(silentLogger, request())).status, 503);
	await service.close?.(silentLogger);
});
