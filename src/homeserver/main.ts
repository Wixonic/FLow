import { logger } from "../shared/logger.ts";

import { FederationOutboxWorker } from "./components/federation.ts";
import { Media } from "./components/media.ts";
import { OAuth } from "./components/oauth.ts";
import { Rendezvous } from "./components/rendezvous.ts";
import { Server } from "./components/server.ts";
import { configuration } from "./config.ts";
import { database } from "./lib/database.ts";
import { InternalApi } from "./lib/internal-api.ts";
import { Signing } from "./lib/signing.ts";

export class HomeserverService {
	readonly server = new Server();
	private retentionTimer: NodeJS.Timeout | undefined;
	private retentionTask: Promise<void> | undefined;
	private started = false;

	async start(): Promise<void> {
		if (this.started) return;
		Signing.currentKey();
		await InternalApi.start();
		this.started = true;

		this.scheduleRetention();
		this.retentionTimer = setInterval(() => this.scheduleRetention(), configuration.media.retentionIntervalMilliseconds);
		this.retentionTimer.unref();
		if (configuration.federation.enabled) FederationOutboxWorker.start();
	}

	async stop(): Promise<void> {
		if (this.retentionTimer) clearInterval(this.retentionTimer);
		this.retentionTimer = undefined;
		await this.retentionTask;
		await FederationOutboxWorker.stop();
		await InternalApi.stop();
		this.started = false;
	}

	close(): void {
		database.close();
	}

	private scheduleRetention(): void {
		if (this.retentionTask) return;

		const task = this.runRetention();
		this.retentionTask = task;
		void task.finally(() => {
			if (this.retentionTask === task) this.retentionTask = undefined;
		}).catch((error) => logger.error("[Homeserver] Retention job failed:", error));
	}

	private async runRetention(): Promise<void> {
		await Promise.all([
			Media.cleanupExpired().catch((error) => logger.error("[Media] Retention job failed:", error)),
			Media.cleanupOrphans().catch((error) => logger.error("[Media] Orphan cleanup failed:", error))
		]);

		try {
			Rendezvous.cleanupExpired();
			OAuth.cleanupExpired();
		} catch (error) {
			logger.error("[OAuth] Retention job failed:", error);
		}
	}
}

export const homeserver = new HomeserverService();
export const server = homeserver.server;
