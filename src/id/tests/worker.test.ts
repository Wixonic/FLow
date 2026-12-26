import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { InternalApiError } from "../../shared/internal-client.ts";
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

test("a refused profile sync does not unlink a manually linked local Matrix account", async () => {
	const database = new IdDatabase(":memory:");
	const config = createIdConfig();
	const refusing = { ensureLocalUser: async () => { throw new InternalApiError("Refused by the homeserver.", 409); } };
	const pending = new AccountService(database, config, { provisioner: refusing });

	try {
		const { account } = await pending.createOAuthAccount({ provider: "discord", subject: "1234", username: "alice", email: "alice@example.com", handle: "alice" });
		// The pending auto-provisioning link is dropped on refusal, as before.
		assert.equal(database.connection.prepare("SELECT 1 FROM matrix_accounts WHERE user_id = ?").get(`@alice:${config.matrixServerName}`), undefined);
		assert.equal(database.connection.prepare("SELECT 1 FROM matrix_provisioning_outbox WHERE localpart = 'alice'").get(), undefined);

		pending.linkMatrixAccount(account.id, { homeserver: config.matrixServerName, userId: `@alice:${config.matrixServerName}` });
		const linked = database.connection.prepare("SELECT provisioned_at FROM matrix_accounts WHERE user_id = ?").get(`@alice:${config.matrixServerName}`) as { provisioned_at: number | null };
		assert.notEqual(linked.provisioned_at, null);

		const service = new AccountService(database, config, { provisioner: refusing });
		service.updateProfile(account.id, { displayName: "Alice Cooper" });
		await service.processPending();

		const after = database.connection.prepare("SELECT provisioned_at FROM matrix_accounts WHERE user_id = ?").get(`@alice:${config.matrixServerName}`) as { provisioned_at: number | null } | undefined;
		assert.equal(after?.provisioned_at, linked.provisioned_at);
		assert.equal(database.connection.prepare("SELECT 1 FROM matrix_provisioning_outbox WHERE localpart = 'alice'").get(), undefined);
	} finally {
		database.close();
	}
});

test("migration backfills established manual links but not pending auto-provisioning", async () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), "flow-id-worker-test-"));
	const databasePath = path.join(directory, "id.sqlite");
	const config = createIdConfig({ databasePath });
	let database = new IdDatabase(databasePath);
	const service = new AccountService(database, config);

	try {
		await service.createOAuthAccount({ provider: "discord", subject: "alice", username: "alice", email: "alice@example.com", handle: "alice" });
		await service.createOAuthAccount({ provider: "discord", subject: "bob", username: "bob", email: "bob@example.com", handle: "bob" });
		// Bob simulates a pre-fix manual link: established, with no provisioning outbox row.
		database.connection.prepare("DELETE FROM matrix_provisioning_outbox WHERE localpart = 'bob'").run();
		database.connection.prepare("DELETE FROM id_migrations WHERE version = 6").run();

		database.close();
		database = new IdDatabase(databasePath);

		const alice = database.connection.prepare("SELECT provisioned_at FROM matrix_accounts WHERE user_id = ?").get(`@alice:${config.matrixServerName}`) as { provisioned_at: number | null };
		const bob = database.connection.prepare("SELECT linked_at, provisioned_at FROM matrix_accounts WHERE user_id = ?").get(`@bob:${config.matrixServerName}`) as { linked_at: number; provisioned_at: number | null };
		assert.equal(alice.provisioned_at, null);
		assert.equal(bob.provisioned_at, bob.linked_at);
	} finally {
		database.close();
		rmSync(directory, { recursive: true, force: true });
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
