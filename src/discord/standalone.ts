import { BridgeService } from "./main.ts";

const bridge = new BridgeService();
if (!bridge.start()) process.exitCode = 1;

const stop = (): void => {
	process.off("SIGINT", stop);
	process.off("SIGTERM", stop);
	void bridge.stop().catch((error) => {
		console.error("Could not stop the Discord bridge:", error);
		process.exitCode = 1;
	});
};

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
