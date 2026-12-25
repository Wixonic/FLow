import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { AccountService } from "../accounts.ts";
import { createIdConfig, identityConfiguration } from "../config.ts";
import { IdDatabase } from "../database.ts";
import type { Mailer } from "../mail.ts";

test("failed Matrix provisioning survives a restart and is retried", async () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), "flow-id-worker-test-"));
	const databasePath = path.join(directory, "id.sqlite");
	let now = 1_000_000;
	let database = new IdDatabase(databasePath);
	let attempts = 0;
	const config = createIdConfig({ databasePath });
	let service = new AccountService(database, config, {
		clock: () => now,
		provisioner: { ensureLocalUser: async () => { attempts++; throw new Error("Homeserver unavailable"); } }
	});

	try {
		await service.createOAuthAccount({ provider: "discord", subject: "1234", username: "alice", email: "alice@example.com", handle: "alice" });
		const pending = database.connection.prepare("SELECT localpart, attempts FROM matrix_provisioning_outbox").get() as { localpart: string; attempts: number };
		assert.equal(pending.localpart, "alice");
		assert.equal(pending.attempts, 1);
		assert.equal(attempts, 1);

		database.close();
		database = new IdDatabase(databasePath);
		service = new AccountService(database, config, {
			clock: () => now,
			provisioner: { ensureLocalUser: async (input) => { attempts++; assert.equal(input.localpart, "alice"); return { created: true }; } }
		});
		await service.processPending();
		assert.equal(attempts, 1);
		now += identityConfiguration.worker.initialRetryMilliseconds;
		await service.processPending();
		assert.equal(attempts, 2);
		assert.equal(database.connection.prepare("SELECT 1 FROM matrix_provisioning_outbox").get(), undefined);
	} finally {
		database.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("concurrent worker calls do not send the same email twice", async () => {
	const database = new IdDatabase(":memory:");
	let deliveries = 0;
	const mailer: Mailer = { send: async () => { deliveries++; await Promise.resolve(); } };
	const service = new AccountService(database, createIdConfig(), { mailer });

	try {
		service.outbox.enqueue({ kind: "login_alert", to: "alice@example.com", subject: "Hello", text: "Hello" });
		await Promise.all([service.processPending(), service.processPending()]);
		assert.equal(deliveries, 1);
		assert.equal(service.outbox.allPending().length, 0);
	} finally {
		database.close();
	}
});

test("closing an account cancels queued provisioning before its turn", async () => {
	const database = new IdDatabase(":memory:");
	const config = createIdConfig();
	const initial = new AccountService(database, config);
	const firstStarted = Promise.withResolvers<void>();
	const releaseFirst = Promise.withResolvers<void>();
	const calls: string[] = [];

	try {
		await initial.createOAuthAccount({ provider: "discord", subject: "first", username: "alice", email: "alice@example.com", handle: "alice" });
		const second = await initial.createOAuthAccount({ provider: "discord", subject: "second", username: "bob", email: "bob@example.com", handle: "bob" });
		const service = new AccountService(database, config, { provisioner: { ensureLocalUser: async ({ localpart }) => {
			calls.push(localpart);
			if (localpart === "alice") {
				firstStarted.resolve();
				await releaseFirst.promise;
			}
			return { created: true };
		} } });

		const work = service.processPending();
		await firstStarted.promise;
		service.closeAccount(second.account.id);
		releaseFirst.resolve();
		await work;

		assert.deepEqual(calls, ["alice"]);
		assert.equal(database.connection.prepare("SELECT 1 FROM matrix_provisioning_outbox WHERE localpart = 'bob'").get(), undefined);
	} finally {
		releaseFirst.resolve();
		database.close();
	}
});

test("closing an account cannot recall a provisioning request already sent", async () => {
	const database = new IdDatabase(":memory:");
	const config = createIdConfig();
	const initial = new AccountService(database, config);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const provisioned = new Set<string>();
	let work: Promise<void> | undefined;

	try {
		const { account } = await initial.createOAuthAccount({ provider: "discord", subject: "first", username: "alice", email: "alice@example.com", handle: "alice" });
		const service = new AccountService(database, config, { provisioner: { ensureLocalUser: async ({ localpart }) => {
			started.resolve();
			await release.promise;
			provisioned.add(localpart);
			return { created: true };
		} } });

		work = service.processPending();
		await started.promise;
		service.closeAccount(account.id);
		release.resolve();
		await work;

		assert.equal(service.getAccount(account.id)?.status, "closed");
		assert.equal(database.connection.prepare("SELECT 1 FROM matrix_provisioning_outbox WHERE localpart = 'alice'").get(), undefined);
		assert.equal(provisioned.has("alice"), true);
	} finally {
		release.resolve();
		await work?.catch(() => undefined);
		database.close();
	}
});

test("a failed worker waits for concurrent email delivery before returning", async () => {
	const database = new IdDatabase(":memory:");
	const deliveryStarted = Promise.withResolvers<void>();
	const releaseDelivery = Promise.withResolvers<void>();
	const service = new AccountService(database, createIdConfig(), {
		mailer: { send: async () => { deliveryStarted.resolve(); await releaseDelivery.promise; } },
		provisioner: { ensureLocalUser: async () => ({ created: true }) }
	});

	try {
		service.outbox.enqueue({ kind: "login_alert", to: "alice@example.com", subject: "Hello", text: "Hello" });
		database.connection.exec("DROP TABLE matrix_provisioning_outbox");
		const work = service.processPending();
		let finished = false;
		void work.finally(() => { finished = true; }).catch(() => undefined);
		await deliveryStarted.promise;
		await Promise.resolve();
		assert.equal(finished, false);
		releaseDelivery.resolve();
		await assert.rejects(work, /Pending identity work failed/);
		assert.equal(service.outbox.allPending().length, 0);
	} finally {
		releaseDelivery.resolve();
		database.close();
	}
});
