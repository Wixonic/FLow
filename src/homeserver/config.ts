import { existsSync } from "node:fs";

import { configuration as sharedConfiguration } from "../config.ts";
import { Freezer } from "../shared/freezer.ts";

const resolveBinary = (fallbackName: string, candidates: readonly string[]): string => candidates.find((candidate) => existsSync(candidate)) ?? fallbackName;

export interface HomeserverConfigurationOverrides {
	serverName?: string;
	storageDirectory?: string;
	registrationEnabled?: boolean;
}

const resolveServerName = (overrides: HomeserverConfigurationOverrides): string => (overrides.serverName ?? sharedConfiguration.serverName).trim().toLowerCase();

const resolveApiBaseUrl = (overrides: HomeserverConfigurationOverrides): string => {
	const serverName = (overrides.serverName ?? sharedConfiguration.serverName).trim().toLowerCase();
	if (sharedConfiguration.development && overrides.serverName === undefined) return sharedConfiguration.homeserver.baseUrl;
	return serverName.includes("localhost") || serverName.startsWith("127.") ? `http://${serverName}` : `https://api.${serverName}`;
};

export const createConfiguration = (overrides: HomeserverConfigurationOverrides = {}) => Freezer.deepFreeze({
	server: {
		name: resolveServerName(overrides),
		versions: [
			"v1.1",
			"v1.2",
			"v1.3",
			"v1.4",
			"v1.5",
			"v1.6",
			"v1.7",
			"v1.8",
			"v1.9",
			"v1.10",
			"v1.11"
		],
		unstableFeatures: {
			// Simplified Sliding Sync (MSC4186) in both shapes: the historical
			// native endpoint used by currently published Element X builds
			// (POST /_matrix/client/unstable/org.matrix.simplified_msc3575/sync)
			// and the stable v4 endpoint (POST /_matrix/client/v4/sync). The
			// two shapes are not wire-compatible; both share one engine.
			"org.matrix.simplified_msc3575": true,
			"org.matrix.simplified_msc3575.stable": true,
			// MSC4108 QR-code login: homeserver-hosted rendezvous channel plus
			// the OAuth 2.0 device authorization grant. Browsers are sent to
			// the web interface (flow.wixonic.fr) for login/consent; the core
			// only exposes JSON APIs.
			"org.matrix.msc4108": true
		}
	},

	request: {
		identifierPattern: Object.freeze(/^[A-Za-z0-9._-]{8,128}$/),
		maximumBodyBytes: 2 ** 20 // 1 Mo
	},

	registration: {
		enabled: overrides.registrationEnabled ?? sharedConfiguration.development,
		sessionLifetimeMilliseconds: 10 * 60_000
	},

	oauth: {
		// Base URL of the web interface hosting the QR-login and OAuth
		// consent pages (verification_uri / authorization_endpoint). The
		// core itself serves no HTML.
		webBaseUrl: sharedConfiguration.client.webOrigin.replace(/\/+$/, ""),
		// Base URL of this API (the issuer): token, registration, device
		// authorization and revocation endpoints live here, unlike the
		// consent pages above. The server name is the MXID domain, whose
		// well-known delegation points at the api.* host, so the default
		// prefixes it when no development endpoint is selected.
		apiBaseUrl: resolveApiBaseUrl(overrides).replace(/\/+$/, ""),
		rendezvousTtlMilliseconds: 10 * 60_000,
		rendezvousMaximumPayloadBytes: 64 * 1024,
		deviceAuthorizationTtlMilliseconds: 10 * 60_000,
		deviceAuthorizationPollIntervalSeconds: 5,
		authorizationCodeTtlMilliseconds: 10 * 60_000,
		refreshTokenTtlMilliseconds: 365 * 24 * 60 * 60_000
	},

	media: {
		identifierBytes: 16,
		filenamePattern: Object.freeze(/^[^\u0000-\u001f\u007f/\\]{1,255}$/),
		maximumUploadBytes: 256 * 1024 * 1024,
		maximumImagePixels: 100_000_000,
		maximumImageDimension: 4096,
		imageQuality: 85,
		thumbnail: {
			defaultWidth: 96,
			defaultHeight: 96,
			maximumWidth: 1024,
			maximumHeight: 1024
		},
		imagemagick: {
			binary: resolveBinary("magick", [
				"/opt/homebrew/bin/magick",
				"/usr/local/bin/magick"
			]),
			timeoutMilliseconds: 20_000,
			maximumConcurrentJobs: 2,
			// Coalescing a large animation (e.g. a 1024² × 121 frames
			// avatar) needs several GiB of pixel cache; keep these in
			// sync with imagemagick/policy.xml, which caps them too.
			memoryLimit: "512MiB",
			mapLimit: "2GiB",
			diskLimit: "6GiB"
		},
		ffmpeg: {
			binary: resolveBinary("ffmpeg", [
				"/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg",
				"/opt/homebrew/bin/ffmpeg",
				"/usr/local/bin/ffmpeg"
			]),
			timeoutMilliseconds: 20_000
		},
		// Local uploads that no event, avatar or account data ever referenced
		// are deleted once they are older than this. Remote media cached on
		// disk is evicted on the same age; evicting it loses nothing because
		// the origin server stays authoritative.
		orphanMaximumAgeMilliseconds: 30 * 24 * 60 * 60_000,
		previewUrl: {
			timeoutMilliseconds: 10_000,
			maximumBytes: 2 * 1024 * 1024,
			maximumRedirects: 3,
			allowedHosts: [] as string[]
		},
		retentionIntervalMilliseconds: 60_000
	},

	room: {
		defaultVersion: "10",
		availableVersions: {
			"6": "stable",
			"7": "stable",
			"8": "stable",
			"9": "stable",
			"10": "stable",
			"11": "stable",
			"12": "stable"
		},
		identifierBytes: 16,
		aliasPattern: Object.freeze(/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/),
		maximumNameLength: 256,
		maximumTopicLength: 1024,
		maximumAliasLength: 255,
		maximumTagLength: 255,
		powerLevels: {
			ban: 50,
			events: {},
			eventsDefault: 0,
			invite: 0,
			kick: 50,
			redact: 50,
			stateDefault: 50,
			usersDefault: 0
		}
	},

	event: {
		maximumTypeLength: 255,
		maximumStateKeyLength: 255,
		maximumTransactionIdentifierLength: 255,
		maximumReasonLength: 1024
	},

	authentication: {
		tokenPrefix: "flow_",
		tokenBytes: 32,
		deviceIdentifierBytes: 8,
		deviceIdentifierPattern: Object.freeze(/^[A-Za-z0-9._-]{1,64}$/),
		password: {
			minimumLength: 8,
			maximumLength: 128,
			saltBytes: 16,
			keyLength: 32,
			scrypt: {
				N: 32768,
				r: 8,
				p: 1,
				maxmem: 64 * 1024 * 1024
			}
		}
	},

	user: {
		localpartPattern: Object.freeze(/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/),
		reservedLocalparts: [
			"admin",
			"system"
		],
		reservedLocalpartPrefixes: [
			"_discord_",
			"_flow_"
		]
	},

	internal: {
		host: sharedConfiguration.internal.host,
		port: sharedConfiguration.internal.port,
		killSwitch: sharedConfiguration.internal.killSwitch
	},

	profile: {
		maximumDisplayNameLength: 256
	},

	storage: {
		directory: overrides.storageDirectory ?? sharedConfiguration.storageDirectory,
		databaseFileName: "flow.sqlite"
	},

	sync: {
		defaultTimelineLimit: 20,
		maximumTimelineLimit: 100,
		maximumTimeoutMilliseconds: 30_000,
		slidingSync: {
			maximumLists: 100,
			maximumSubscriptions: 100,
			maximumTimelineLimit: 100,
			maximumConnectionsPerDevice: 16,
			connectionTtlMilliseconds: 3_600_000,
			defaultToDeviceLimit: 100,
			maximumToDeviceLimit: 100
		}
	},

	messages: {
		defaultLimit: 10,
		maximumLimit: 100
	},

	moderation: {
		maximumReasonLength: 256,
		maximumNoteLength: 2000,
		maximumPageSize: 100
	},

	directory: {
		defaultLimit: 20,
		maximumLimit: 100
	},

	userDirectory: {
		defaultLimit: 20,
		maximumLimit: 100
	},

	typing: {
		defaultTimeoutMilliseconds: 30_000,
		maximumTimeoutMilliseconds: 120_000
	},

	presence: {
		enabled: true,
		federate: true,
		defaultTimeoutMilliseconds: 5 * 60_000
	},

	rateLimiting: {
		enabled: true,
		trustClientAddressHeader: true,
		sourceAddress: {
			capacity: 120,
			windowMilliseconds: 60_000
		},
		account: {
			capacity: 300,
			windowMilliseconds: 60_000
		}
	},

	federation: {
		enabled: true,
		// Keys are advertised for a week and refreshed in the background.
		keyValidityMilliseconds: 7 * 24 * 60 * 60 * 1_000,
		keyRefreshMilliseconds: 6 * 60 * 60 * 1_000,
		requestTimeoutMilliseconds: 30_000,
		mediaTimeoutMilliseconds: 5 * 60_000,
		discoveryTimeoutMilliseconds: 5_000,
		maximumTransactionEvents: 50,
		maximumBackfillEvents: 100,
		maximumMissingEvents: 50,
		outboxIntervalMilliseconds: 1_000,
		outboxMaximumAttempts: 20,
		outboxMaximumBackoffMilliseconds: 5 * 60_000,
		maximumPendingEventAttempts: 20,
		backfillLimit: 50,
		// Servers listed here are ignored in both directions. The room-level
		// m.room.server_acl state event is enforced on top of this list.
		blockedServers: [] as string[],
		// Development hosts may be reached over plain HTTP. Everything else must
		// use HTTPS, exactly like the specification requires.
		insecureHosts: [
			"localhost",
			"127.0.0.1",
			"::1"
		] as string[],
		// Default federation port when no .well-known file is served.
		port: 8448
	}
} as const);

export let configuration = createConfiguration();

export const configureHomeserver = (overrides: HomeserverConfigurationOverrides): void => {
	configuration = createConfiguration(overrides);
};
