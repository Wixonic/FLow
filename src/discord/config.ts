import { randomBytes } from "node:crypto";
import path from "node:path";

import { configuration as sharedConfiguration } from "../config.ts";
import { Freezer } from "../shared/freezer.ts";
import { Secrets } from "../shared/secrets.ts";

export const bridgeConfiguration = Freezer.deepFreeze({
	enabled: true,
	autoStartWithServer: true,
	discordApplicationId: undefined as string | undefined,
	discordGuildId: undefined as string | undefined,
	storageDirectory: sharedConfiguration.storageDirectory,
	maximumAttachmentBytes: 256 * 1024 * 1024,
	maximumDiscordAvatarBytes: 8 * 1024 * 1024,
	maximumMatrixAvatarBytes: 256 * 1024,
	maximumDiscordMessageCharacters: 2_000,
	downloadTimeoutMilliseconds: 60_000,
	matrixRequestTimeoutMilliseconds: 30_000,
	matrixMediaTimeoutMilliseconds: 120_000,
	maximumRedirects: 3,
	profileCacheMilliseconds: 5 * 60_000,
	roomInfoCacheMilliseconds: 60_000,
	sync: {
		timeoutMilliseconds: 30_000,
		requestGraceMilliseconds: 15_000,
		retryIntervalMilliseconds: 2_000,
		maximumRetryMilliseconds: 60_000,
		maximumPendingEventsPerBatch: 100,
		processedEventRetentionMilliseconds: 30 * 24 * 60 * 60_000
	},
	startup: {
		maximumAttempts: 30,
		retryIntervalMilliseconds: 2_000
	},
	pairing: {
		codeLifetimeMilliseconds: 10 * 60_000,
		maximumAttempts: 5
	}
});

export interface BridgeConfig {
	enabled: boolean;
	discordToken: string;
	discordApplicationId: string | undefined;
	discordGuildId: string | undefined;
	homeserverUrl: string;
	internalUrl: string;
	internalSecret: string;
	serverName: string;
	systemUserId: string;
	systemPassword: string | undefined;
	storageDirectory: string;
}

export const loadConfig = (): BridgeConfig => {
	const secrets = Secrets.read();
	const serverName = (secrets.flow?.serverName ?? sharedConfiguration.serverName).trim().toLowerCase();
	const internalPort = secrets.internal?.port ?? sharedConfiguration.internal.port;

	return {
		enabled: bridgeConfiguration.enabled,
		discordToken: secrets.discord?.token ?? "",
		discordApplicationId: bridgeConfiguration.discordApplicationId ?? secrets.discord?.clientId ?? secrets.discord?.client_id,
		discordGuildId: bridgeConfiguration.discordGuildId ?? secrets.discord?.guildId ?? secrets.discord?.guild_id,
		homeserverUrl: (secrets.flow?.homeserverUrl ?? sharedConfiguration.homeserver.baseUrl).replace(/\/$/, ""),
		internalUrl: (secrets.flow?.internalUrl ?? `http://${sharedConfiguration.internal.host}:${internalPort}`).replace(/\/$/, ""),
		internalSecret: secrets.internal?.secret ?? "",
		serverName,
		systemUserId: `@system:${serverName}`,
		systemPassword: secrets.flow?.systemPassword,
		storageDirectory: path.resolve(import.meta.dirname, "../..", secrets.flow?.storageDirectory ?? bridgeConfiguration.storageDirectory)
	};
};

// The @system Matrix password lives in secrets.json next to the Discord token. Generate and persist one on first boot so restarts keep working.
export const ensureSystemPassword = (config: BridgeConfig): string => {
	if (config.systemPassword) return config.systemPassword;

	const password = randomBytes(24).toString("hex");
	const secrets = Secrets.read();
	secrets.flow = { ...(secrets.flow ?? {}), systemPassword: password };
	Secrets.write(secrets);
	config.systemPassword = password;
	return password;
};
