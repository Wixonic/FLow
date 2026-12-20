import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface BridgeConfig {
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
	secretsPath: string;
}

interface SecretsFile {
	discord?: {
		token?: string;
		clientId?: string;
		client_id?: string;
		guildId?: string;
		guild_id?: string;
	};
	internal?: {
		secret?: string;
		killSwitch?: boolean;
		port?: number;
	};
	flow?: {
		homeserverUrl?: string;
		internalUrl?: string;
		serverName?: string;
		systemPassword?: string;
	};
	[key: string]: unknown;
}

const secretsPath = path.resolve(import.meta.dirname, "../secrets.json");

export const readSecrets = (): SecretsFile => {
	try {
		return JSON.parse(readFileSync(secretsPath, "utf8")) as SecretsFile;
	} catch {
		return {};
	}
};

export const loadConfig = (): BridgeConfig => {
	const secrets = readSecrets();
	const serverName = (secrets.flow?.serverName ?? process.env.FLOW_SERVER_NAME ?? "flow.wixonic.fr").trim().toLowerCase();

	return {
		discordToken: secrets.discord?.token ?? process.env.DISCORD_TOKEN ?? "",
		discordApplicationId: secrets.discord?.clientId ?? secrets.discord?.client_id ?? process.env.DISCORD_CLIENT_ID,
		discordGuildId: secrets.discord?.guildId ?? secrets.discord?.guild_id ?? process.env.DISCORD_GUILD_ID,
		homeserverUrl: (secrets.flow?.homeserverUrl ?? "http://localhost:3073").replace(/\/$/, ""),
		internalUrl: (secrets.flow?.internalUrl ?? "http://127.0.0.1:3074").replace(/\/$/, ""),
		internalSecret: secrets.internal?.secret ?? process.env.FLOW_INTERNAL_SECRET ?? "",
		serverName,
		systemUserId: `@system:${serverName}`,
		systemPassword: secrets.flow?.systemPassword ?? process.env.FLOW_SYSTEM_PASSWORD,
		storageDirectory: process.env.FLOW_BRIDGE_STORAGE ?? path.resolve(import.meta.dirname, "../../storage"),
		secretsPath
	};
};

// The @system Matrix password lives in secrets.json next to the Discord token. Generate and persist one on first boot so restarts keep working.
export const ensureSystemPassword = (config: BridgeConfig): string => {
	if (config.systemPassword) return config.systemPassword;

	const password = randomBytes(24).toString("hex");
	const secrets = readSecrets();
	secrets.flow = { ...(secrets.flow ?? {}), systemPassword: password };
	writeFileSync(config.secretsPath, `${JSON.stringify(secrets, null, "\t")}\n`);
	config.systemPassword = password;
	return password;
};