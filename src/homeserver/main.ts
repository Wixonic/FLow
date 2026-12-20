import { logger } from "../shared/logger.ts";

import { FederationOutboxWorker } from "./components/federation.ts";
import { Media } from "./components/media.ts";
import { Server } from "./components/server.ts";
import { configuration } from "./config.ts";
import { InternalApi } from "./lib/internal-api.ts";
import { Signing } from "./lib/signing.ts";

export const server = new Server();

Signing.currentKey();

const runRetention = (): void => {
	void Media.cleanupExpired().catch((error) => logger.error("[Media] Retention job failed:", error));
	void Media.cleanupOrphans().catch((error) => logger.error("[Media] Orphan cleanup failed:", error));
};

runRetention();

const retentionTimer = setInterval(runRetention, configuration.media.retentionIntervalMilliseconds);
retentionTimer.unref();

if (configuration.federation.enabled) FederationOutboxWorker.start();

void InternalApi.start().catch((error) => logger.error("[Internal] Failed to start:", error));