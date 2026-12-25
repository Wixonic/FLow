import assert from "node:assert/strict";
import { createServer, request as httpRequest, type ClientRequest } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { after, test } from "node:test";

import { closeHomeserver, configuration, nextClientAddress, server, silentLogger } from "./helpers.ts";

after(closeHomeserver);

const oversizedRequest = (method: string, pathname: string, chunkSize: number, contentType: string, declaredLength?: number) => {
	let cancelled = false;
	let pulls = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			pulls++;
			controller.enqueue(new Uint8Array(chunkSize));
		},
		cancel() { cancelled = true; }
	}, { highWaterMark: 0 });
	const headers = new Headers({ "content-type": contentType, "x-client-ip": nextClientAddress() });
	if (declaredLength !== undefined) headers.set("content-length", String(declaredLength));
	const request = new Request(`https://${configuration.server.name}${pathname}`, { method, headers, body, duplex: "half" } as RequestInit & { duplex: "half" });
	return { request, wasCancelled: () => cancelled, pulls: () => pulls };
};

test("homeserver rejects oversized streamed request bodies without reading them completely", async () => {
	const cases = [
		{ method: "POST", path: "/_matrix/client/v3/login", limit: configuration.request.maximumBodyBytes, type: "application/json" },
		{ method: "POST", path: "/_matrix/client/v1/oauth2/token", limit: configuration.request.maximumBodyBytes, type: "application/x-www-form-urlencoded" },
		{ method: "POST", path: "/_matrix/client/unstable/org.matrix.msc4108/rendezvous", limit: configuration.oauth.rendezvousMaximumPayloadBytes, type: "text/plain" },
		{ method: "POST", path: "/_matrix/key/v2/query", limit: configuration.request.maximumBodyBytes, type: "application/json" },
		{ method: "PUT", path: "/_matrix/federation/v1/send/oversized", limit: configuration.request.maximumBodyBytes * 4, type: "application/json" }
	];

	for (const entry of cases) {
		const input = oversizedRequest(entry.method, entry.path, entry.limit + 1, entry.type);
		const response = await server.handle(silentLogger, input.request);
		assert.equal(response.status, 413, entry.path);
		assert.equal((await response.json() as { errcode: string }).errcode, "M_TOO_LARGE", entry.path);
		assert.equal(response.headers.get("connection"), "close", entry.path);
		assert.equal(input.wasCancelled(), true, entry.path);
		assert.equal(input.pulls(), 1, entry.path);
	}
});

test("homeserver rejects an oversized declared length before reading the request", async () => {
	const limit = configuration.request.maximumBodyBytes;
	const input = oversizedRequest("POST", "/_matrix/client/v3/login", 1, "application/json", limit + 1);
	const response = await server.handle(silentLogger, input.request);
	assert.equal(response.status, 413);
	assert.equal(input.wasCancelled(), true);
	assert.equal(input.pulls(), 0);
});

test("an oversized unfinished HTTP upload receives a response and closes cleanly", { timeout: 10_000 }, async () => {
	const adapter = createServer((incoming, outgoing) => {
		const request = new Request(`http://localhost${incoming.url}`, {
			method: incoming.method,
			headers: { "content-type": "application/json", "x-client-ip": nextClientAddress() },
			body: Readable.toWeb(incoming) as RequestInit["body"],
			duplex: "half"
		} as RequestInit & { duplex: "half" });
		void server.handle(silentLogger, request).then(async (response) => {
			outgoing.statusCode = response.status;
			response.headers.forEach((value, name) => outgoing.setHeader(name, value));
			if (response.body) await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), outgoing);
			else outgoing.end();
		}).catch(() => outgoing.destroy());
	});
	await new Promise<void>((resolve) => adapter.listen(0, "127.0.0.1", resolve));
	const address = adapter.address();
	assert.ok(address && typeof address === "object");
	let client: ClientRequest | undefined;

	try {
		const received = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
			client = httpRequest({ host: "127.0.0.1", port: address.port, path: "/_matrix/client/v3/login", method: "POST" }, (response) => {
				let body = "";
				response.setEncoding("utf8");
				response.on("data", (chunk: string) => { body += chunk; });
				response.on("end", () => resolve({ status: response.statusCode, body }));
			});
			client.on("error", reject);
			client.setTimeout(5_000, () => client?.destroy(new Error("Request timed out.")));
			client.write(Buffer.alloc(configuration.request.maximumBodyBytes + 1));
		});
		assert.equal(received.status, 413);
		assert.equal((JSON.parse(received.body) as { errcode: string }).errcode, "M_TOO_LARGE");
	} finally {
		client?.destroy();
		adapter.closeAllConnections();
		await new Promise<void>((resolve) => adapter.close(() => resolve()));
	}
});
