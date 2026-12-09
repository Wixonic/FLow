import type { Handler } from "../../../Server/src/main.ts";
import { config } from "../../../Server/src/config.ts";

const federationServerName = config.isDevEnvironment ? "localhost:3073" : "api.flow.wixonic.fr:443";

export const handler: Handler = {
	domain: config.isDevEnvironment ? "localhost:3073" : "flow.wixonic.fr",
	origin: "*",
	path: "/.well-known/matrix/server",
	handle: () => Response.json({
		"m.server": federationServerName
	}, {
		headers: {
			"Cache-Control": "public, max-age=3600"
		}
	})
};