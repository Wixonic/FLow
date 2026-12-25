import type { Handler } from "../../../Server/src/main.ts";
import { configuration } from "../config.ts";

const homeserverBaseUrl = configuration.homeserver.baseUrl;

export const handler: Handler = {
	domain: configuration.development ? configuration.homeserver.domain : configuration.serverName,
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
