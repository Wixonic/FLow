import { logger, type Logger } from "../../shared/logger.ts";

import type { BridgeConfig } from "../config.ts";
import type { BridgeDiscordClient } from "./discord-client.ts";
import { BridgeDatabase } from "./database.ts";
import { InternalClient } from "./internal.ts";
import { MatrixSystemClient } from "./matrix.ts";

export interface BridgeContext {
	config: BridgeConfig;
	db: BridgeDatabase;
	internal: InternalClient;
	matrix: MatrixSystemClient;
	discord: BridgeDiscordClient;
	logger: Logger;
}

export const createLogger = (): Logger => logger.clone("[Bridge]");