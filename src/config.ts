import { Freezer } from "./shared/freezer.ts";

const development = process.env.CLIENT === "dev";
const serverName = "flow.wixonic.fr";

export const configuration = Freezer.deepFreeze({
	development,
	serverName,
	storageDirectory: "storage",
	homeserver: {
		domain: development ? "localhost:3073" : `api.${serverName}`,
		baseUrl: development ? "http://localhost:3073" : `https://api.${serverName}`
	},
	client: {
		webOrigin: development ? "http://127.0.0.1:2011" : `https://${serverName}`
	},
	// id.<serverName> is the static FLow ID website: the identity API shares the homeserver domain.
	identity: {
		domain: development ? "127.0.0.1:3075" : `api.${serverName}`,
		issuer: development ? "http://127.0.0.1:3075" : `https://api.${serverName}`,
		webOrigin: development ? "http://127.0.0.1:2014" : `https://id.${serverName}`
	},
	internal: {
		host: "127.0.0.1",
		port: 3074,
		killSwitch: false,
		healthTimeoutMilliseconds: 5_000,
		requestTimeoutMilliseconds: 30_000,
		mediaTimeoutMilliseconds: 120_000
	},
	services: {
		homeserverOrder: 10,
		identityOrder: 20,
		bridgeOrder: 30
	}
});
