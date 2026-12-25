import assert from "node:assert/strict";
import { test } from "node:test";

import { AccountService } from "../accounts.ts";
import { createIdConfig, identityConfiguration } from "../config.ts";
import { IdDatabase } from "../database.ts";
import { createIdApp } from "../http.ts";

test("FLow ID stops reading oversized JSON and form streams", async () => {
	const database = new IdDatabase(":memory:");
	const config = createIdConfig();
	const app = createIdApp(new AccountService(database, config), config);

	try {
		for (const entry of [
			{ path: "/api/v1/accounts", limit: identityConfiguration.request.maximumJsonBytes, type: "application/json" },
			{ path: "/oauth2/token", limit: identityConfiguration.request.maximumFormBytes, type: "application/x-www-form-urlencoded" }
		]) {
			let cancelled = false;
			let pulls = 0;
			const body = new ReadableStream<Uint8Array>({
				pull(controller) { pulls++; controller.enqueue(new Uint8Array(entry.limit + 1)); },
				cancel() { cancelled = true; }
			}, { highWaterMark: 0 });
			const request = new Request(`https://api.example${entry.path}`, {
				method: "POST", headers: { "content-type": entry.type }, body, duplex: "half"
			} as RequestInit & { duplex: "half" });
			const response = await app.handle(request);
			assert.equal(response.status, 400, entry.path);
			assert.equal((await response.json() as { message: string }).message, "Request body is too large.", entry.path);
			assert.equal(response.headers.get("connection"), "close", entry.path);
			assert.equal(cancelled, true, entry.path);
			assert.equal(pulls, 1, entry.path);
		}
	} finally {
		database.close();
	}
});
