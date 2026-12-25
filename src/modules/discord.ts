import type { Service } from "../../../Server/src/main.ts";

import { configuration } from "../config.ts";
import { bridgeConfiguration } from "../discord/config.ts";
import { BridgeService } from "../discord/main.ts";

const bridge = new BridgeService();

export const service: Service = {
	name: "FLow Bridge",
	order: configuration.services.bridgeOrder,
	start: (logger) => {
		if (!bridgeConfiguration.autoStartWithServer) {
			logger.info("FLow Bridge automatic startup is disabled.");
			return;
		}
		bridge.start();
	},
	stop: () => bridge.stop()
};
