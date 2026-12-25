import type { Handler } from "../../../Server/src/main.ts";
import { configuration } from "../config.ts";

const federationServerName = configuration.development ? configuration.homeserver.domain : `${configuration.homeserver.domain}:443`;

export const handler: Handler = {
	domain: configuration.development ? configuration.homeserver.domain : configuration.serverName,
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
