import { setTimeout as wait } from "node:timers/promises";

import { bridgeConfiguration, ensureSystemPassword, loadConfig, type BridgeConfig } from "./config.ts";
import { createLogger, type BridgeContext } from "./lib/context.ts";
import { BridgeDatabase } from "./lib/database.ts";
import { BridgeDiscordClient } from "./lib/discord-client.ts";
import { InternalClient } from "./lib/internal.ts";
import { MatrixApiError, MatrixSystemClient } from "./lib/matrix.ts";
import { BridgeSynchronizer } from "./lib/sync.ts";

export class BridgeService {
	private readonly logger = createLogger();
	private controller: AbortController | undefined;
	private running: Promise<void> | undefined;
	private synchronizer: BridgeSynchronizer | undefined;

	start(): boolean {
		if (this.running) return true;

		const config = loadConfig();
		if (!config.enabled) {
			this.logger.info("Discord bridge is disabled in configuration.");
			return false;
		}
		if (!config.discordToken || !config.internalSecret) {
			this.logger.warn("Discord bridge is disabled: discord.token and internal.secret are required in src/secrets.json.");
			return false;
		}

		const controller = new AbortController();
		this.controller = controller;
		const running = this.run(config, controller.signal);
		this.running = running;
		void running.finally(() => {
			if (this.running === running) this.running = undefined;
		}).catch((error) => this.logger.error("Bridge stopped unexpectedly:", error));
		return true;
	}

	async stop(): Promise<void> {
		this.controller?.abort();
		try {
			await this.synchronizer?.stop();
		} finally {
			await this.running;
			this.controller = undefined;
		}
	}

	private async pause(milliseconds: number, signal: AbortSignal): Promise<void> {
		try {
			await wait(milliseconds, undefined, { signal });
		} catch (error) {
			if (!signal.aborted) throw error;
		}
	}

	private async run(config: BridgeConfig, signal: AbortSignal): Promise<void> {
		let failures = 0;
		while (!signal.aborted) {
			try {
				await this.runSession(config, signal);
				failures = 0;
			} catch (error) {
				failures++;
				if (!signal.aborted) this.logger.error("Bridge session failed; it will be restarted:", error);
			}
			if (!signal.aborted) {
				const backoff = Math.min(
					bridgeConfiguration.sync.maximumRetryMilliseconds,
					bridgeConfiguration.startup.retryIntervalMilliseconds * 2 ** Math.min(failures, 10)
				);
				await this.pause(backoff, signal);
			}
		}
	}

	private async runSession(config: BridgeConfig, signal: AbortSignal): Promise<void> {
		const systemPassword = ensureSystemPassword(config);
		const database = new BridgeDatabase(config.storageDirectory, config.internalSecret);
		const internal = InternalClient.fromConfig(config);
		const matrix = new MatrixSystemClient(config);
		const discord = new BridgeDiscordClient();
		const context: BridgeContext = { config, db: database, internal, matrix, discord, logger: this.logger };
		const synchronizer = new BridgeSynchronizer(context);
		this.synchronizer = synchronizer;
		let retryTimer: NodeJS.Timeout | undefined;
		let presenceEnabled = false;

		try {
			database.pruneExpiredCodes();
			database.pruneProcessedEvents();

			for (let attempt = 1; !signal.aborted; attempt++) {
				if (await internal.health(signal)) break;
				if (signal.aborted) return;
				if (attempt >= bridgeConfiguration.startup.maximumAttempts) throw new Error("The FLow internal API is unavailable.");
				this.logger.warn(`FLow internal API unreachable (attempt ${attempt}/${bridgeConfiguration.startup.maximumAttempts}).`);
				await this.pause(bridgeConfiguration.startup.retryIntervalMilliseconds, signal);
			}
			if (signal.aborted) return;

			await internal.ensureSystemUser(config.systemUserId, systemPassword, signal);
			await matrix.login(systemPassword, signal);
			if (signal.aborted) return;

			const directRooms = await matrix.directRooms(signal);
			synchronizer.updateDirectRooms(directRooms);
			await internal.setPresence(config.systemUserId, "online", "FLow Bridge", null, signal).then(() => { presenceEnabled = true; }).catch((error) => {
				if (!signal.aborted) this.logger.warn("Could not set @system presence:", error);
			});
			if (signal.aborted) return;
			await discord.init(context, signal);
			if (signal.aborted) return;

			this.logger.info(`Logged into Matrix as ${config.systemUserId} and Discord as ${discord.user?.tag ?? "unknown"}.`);
			await this.registerCommands(context, signal);
			retryTimer = setInterval(() => void synchronizer.processPending().catch((error) => this.logger.error("Pending Matrix events failed:", error)), bridgeConfiguration.sync.retryIntervalMilliseconds);
			retryTimer.unref();
			await synchronizer.processPending();

			let since = database.getState("sync_since");
			let failures = 0;
			while (!signal.aborted) {
				try {
					const sync = await matrix.sync(since, bridgeConfiguration.sync.timeoutMilliseconds, signal);
					if (signal.aborted) break;
					await synchronizer.process(sync);
					if (typeof sync.next_batch === "string") since = sync.next_batch;
					failures = 0;
				} catch (error) {
					if (signal.aborted) break;
					if (since !== undefined && error instanceof MatrixApiError && error.errcode === "M_UNKNOWN_POS") {
						this.logger.warn("Matrix sync token was rejected; restarting from a full sync.");
						since = undefined;
						database.clearState("sync_since");
						continue;
					}

					failures++;
					const delay = Math.min(bridgeConfiguration.sync.maximumRetryMilliseconds, failures * bridgeConfiguration.sync.retryIntervalMilliseconds);
					this.logger.error(`Matrix sync failed (attempt ${failures}); retrying in ${delay} ms:`, error);
					await this.pause(delay, signal);
				}
			}
		} finally {
			if (retryTimer) clearInterval(retryTimer);
			try {
				await synchronizer.stop().catch((error) => this.logger.warn("Could not stop Matrix synchronization:", error));
				await discord.destroy().catch((error) => this.logger.warn("Could not disconnect Discord:", error));
				if (presenceEnabled) {
					await Promise.allSettled([
						internal.setPresence(config.systemUserId, "offline"),
						...database.listGhosts().map((ghost) => internal.setPresence(ghost.matrix_user_id, "offline"))
					]);
				}
			} finally {
				database.close();
				if (this.synchronizer === synchronizer) this.synchronizer = undefined;
			}
		}
	}

	private async registerCommands(context: BridgeContext, signal: AbortSignal): Promise<void> {
		try {
			const client = context.discord.client;
			const applicationId = context.config.discordApplicationId ?? client?.application?.id;
			if (!applicationId || !client) return;

			const route = context.config.discordGuildId ? `/applications/${applicationId}/guilds/${context.config.discordGuildId}/commands` : `/applications/${applicationId}/commands`;
			await client.rest.put(route as `/${string}`, { body: context.discord.commandDefinitions(), signal });
			this.logger.info(`Discord commands registered ${context.config.discordGuildId ? "for the configured guild" : "globally"}.`);
		} catch (error) {
			if (!signal.aborted) this.logger.error("Failed to register Discord commands:", error);
		}
	}
}
