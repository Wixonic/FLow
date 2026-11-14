import type { Handler } from "../../../Server/src/main.ts";
import { config } from "../../../Server/src/config.ts";

import { server } from "../homeserver/main.ts";

export const handler: Handler = {
	domain: config.isDevEnvironment ? "localhost:3073" : "api.flow.wixonic.fr",
	origin: "*",
	handle: server.handle.bind(server)
};