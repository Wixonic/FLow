import type { Handler } from "../../../Server/src/main.ts";
import { config } from "../../../Server/src/config.ts";

const homeserverBaseUrl = config.isDevEnvironment ? "http://localhost:3073" : "https://api.flow.wixonic.fr";

export const handler: Handler = {
	domain: config.isDevEnvironment ? "localhost:3073" : "flow.wixonic.fr",
	origin: "*",
	path: "/.well-known/matrix/client",
	handle: () => Response.json({
		"m.homeserver": {
			base_url: homeserverBaseUrl
		}
	}, {
		headers: {
			"Cache-Control": "public, max-age=3600"
		}
	})
};