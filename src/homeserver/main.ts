import { logger } from "../shared/logger.ts";

import { Media } from "./components/media.ts";
import { Server } from "./components/server.ts";
import { configuration } from "./config.ts";

export const server = new Server();

const runRetention = (): void => {
	void Media.cleanupExpired().catch((error) => logger.error("[Media] Retention job failed:", error));
};

runRetention();

const retentionTimer = setInterval(runRetention, configuration.media.retentionIntervalMilliseconds);
retentionTimer.unref();