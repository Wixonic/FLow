import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import { Client as DiscordClient } from "discord.js";

import type { Logger } from "../../shared/logger.ts";
import type { BridgeContext } from "../lib/context.ts";
import { BridgeDiscordClient, type BridgeEvent } from "../lib/discord-client.ts";

const createLogger = (): Logger => {
	const logger: Logger = {
		displayDate: false,
		displayLevel: false,
		debug: () => undefined,
		error: () => undefined,
		info: () => undefined,
		warn: () => undefined,
		clone: () => logger,
		jump: () => undefined
	};
	return logger;
};

test("Discord shutdown waits for in-flight event handlers and ignores new events", async () => {
	const logger = createLogger();
	const emitter = new EventEmitter() as EventEmitter & { destroy: () => Promise<void> };
	let destroyed = false;
	emitter.destroy = async () => { destroyed = true; };
	const discord = new BridgeDiscordClient();
	discord.client = emitter as unknown as BridgeDiscordClient["client"];
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let events = 0;
	const internal = discord as unknown as { acceptingEvents: boolean; pendingEvents: BridgeEvent[]; bindEvents: (context: BridgeContext) => Promise<void> };
	internal.acceptingEvents = true;
	internal.pendingEvents = [{ type: "test", execute: async () => { events++; started.resolve(); await release.promise; } }];
	await internal.bindEvents({ logger } as BridgeContext);

	emitter.emit("test");
	await started.promise;
	const shutdown = discord.destroy();
	emitter.emit("test");
	await Promise.resolve();
	assert.equal(destroyed, false);
	assert.equal(events, 1);
	release.resolve();
	await shutdown;
	assert.equal(destroyed, true);
	assert.equal(discord.client, null);
});

test("startup cancellation aborts the underlying Discord REST request", async () => {
	const discord = new BridgeDiscordClient();
	const controller = new AbortController();
	const requestController = new AbortController();
	const original = async (_url: string, request: { signal?: AbortSignal | null }): Promise<void> => {
		await new Promise<void>((_resolve, reject) => {
			if (request.signal?.aborted) reject(request.signal.reason);
			else request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
		});
	};
	const options = { makeRequest: original };
	discord.client = { rest: { options } } as unknown as BridgeDiscordClient["client"];
	const internal = discord as unknown as { abortStartupRequests: (signal: AbortSignal) => () => void };
	const restore = internal.abortStartupRequests(controller.signal);
	const request = options.makeRequest("https://discord.invalid", { signal: requestController.signal });
	controller.abort();
	await assert.rejects(request, { name: "AbortError" });
	restore();
	assert.equal(options.makeRequest, original);
});

test("Discord login can be interrupted without waiting for the connection", { timeout: 5_000 }, async (testContext) => {
	const started = Promise.withResolvers<void>();
	const login = Promise.withResolvers<string>();
	let destroyed = false;
	testContext.mock.method(DiscordClient.prototype, "login", async () => { started.resolve(); return login.promise; });
	testContext.mock.method(DiscordClient.prototype, "destroy", async () => { destroyed = true; });
	const discord = new BridgeDiscordClient();
	const controller = new AbortController();
	const context = { config: { discordToken: "test-token" }, logger: createLogger() } as unknown as BridgeContext;
	const startup = discord.init(context, controller.signal);
	void startup.catch(() => undefined);

	try {
		await started.promise;
		controller.abort();
		await assert.rejects(startup, { name: "AbortError" });
		await discord.destroy();
		assert.equal(destroyed, true);
		assert.equal(discord.client, null);
	} finally {
		login.resolve("test-token");
		controller.abort();
		await discord.destroy();
	}
});
