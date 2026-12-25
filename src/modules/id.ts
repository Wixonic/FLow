import type { Handler, Service } from "../../../Server/src/main.ts";

import { configuration } from "../config.ts";
import { IdentityService } from "../id/main.ts";

const identity = new IdentityService();

// The server takes one path per module: id-oauth.ts and id-discovery.ts serve the others.
export const identityHandler = (path: string): Handler => ({
	domain: configuration.identity.domain,
	origin: "*",
	// Cookie-authenticated API: only the ID website (and the issuer origin itself) may be reflected with credentials.
	corsOrigins: [configuration.identity.webOrigin, configuration.identity.issuer],
	path,
	handle: (_logger, request) => identity.getApp().handle(request)
});

export const handler = identityHandler("/api/*");

export const service: Service = {
	name: "FLow ID",
	order: configuration.services.identityOrder,
	start: () => identity.start(),
	stop: () => identity.stop(),
	close: () => identity.close()
};
