import type { Handler, Service } from "../../../Server/src/main.ts";

import { configuration } from "../config.ts";
import type { HomeserverService } from "../homeserver/main.ts";

let homeserver: HomeserverService | undefined;
let ready = false;

export const handler: Handler = {
	domain: configuration.homeserver.domain,
	origin: "*",
	handle: (logger, request) => ready && homeserver ? homeserver.server.handle(logger, request) : new Response("Homeserver is starting.", { status: 503 })
};

export const service: Service = {
	name: "FLow Core",
	order: configuration.services.homeserverOrder,
	required: true,
	start: async () => {
		homeserver = (await import("../homeserver/main.ts")).homeserver;
		await homeserver.start();
		ready = true;
	},
	stop: () => {
		ready = false;
		return homeserver?.stop();
	},
	close: () => {
		homeserver?.close();
		homeserver = undefined;
	}
};
