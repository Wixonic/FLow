import { Freezer } from "../shared/freezer.ts";

export const configuration = Freezer.deepFreeze({
	server: {
		versions: [
			"v1.1"
		],
		unstableFeatures: {}
	},

	request: {
		identifierPattern: Object.freeze(/^[A-Za-z0-9._-]{8,128}$/)
	},

	authentication: {
		tokenPrefix: "flow_",
		tokenBytes: 32,
		deviceIdentifierBytes: 8
	},

	rateLimiting: {
		enabled: true,
		sourceAddress: {
			capacity: 120,
			windowMilliseconds: 60_000
		},
		account: {
			capacity: 300,
			windowMilliseconds: 60_000
		}
	}
} as const);