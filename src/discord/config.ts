import path from "node:path";

import {
	resolveBridgeBotPassword,
	resolveDiscordToken,
	resolveInternalKillSwitch,
	resolveInternalSecret
} from "../shared/secrets-loader.ts";

export interface BridgeConfig {
	discordToken: string;
	internalUrl: string;
	internalSecret: string;
	matrixUrl: string;
	botLocalpart: string;
	botPassword: string | undefined;
	botDisplayName: string;
	storageDirectory: string;
	guildAllowlist: ReadonlySet<string> | null;
	backfillMaxMessages: number;
	maximumAttachmentBytes: number;
	isKillSwitchOn: () => boolean;
};

const stripTrailingSlashes = (value: string): string => value.replace(/\/+$/, "");

export function loadConfig(): BridgeConfig {
	const discordToken = resolveDiscordToken();
	const internalSecret = resolveInternalSecret() ?? "";

	const missing: string[] = [];

	if (discordToken === "") missing.push("discord.token in src/secrets.json (or DISCORD_TOKEN)");
	if (internalSecret.length < 16) missing.push("internal.secret in src/secrets.json (16+ characters, or FLOW_INTERNAL_SECRET)");

	if (missing.length > 0) throw new Error(
		`Missing bridge configuration: ${missing.join(", ")}. ` +
		"See docs/discord-bridge.md for the full variable list."
	);

	const internalUrl = stripTrailingSlashes(process.env.FLOW_INTERNAL_URL ?? "http://127.0.0.1:3073");
	const guildAllowlistRaw = (process.env.FLOW_BRIDGE_GUILD_IDS ?? "").trim();
	const guildAllowlist = guildAllowlistRaw === "" ? null : new Set(guildAllowlistRaw.split(",").map((value) => value.trim()).filter((value) => value !== ""));

	const backfillMaxMessages = Number(process.env.FLOW_BRIDGE_BACKFILL_MAX ?? "500");
	const maximumAttachmentBytes = Number(process.env.FLOW_BRIDGE_MAX_ATTACHMENT_BYTES ?? String(100 * 1024 * 1024));

	return {
		discordToken,
		internalUrl,
		internalSecret,
		matrixUrl: stripTrailingSlashes(process.env.FLOW_MATRIX_URL ?? internalUrl),
		botLocalpart: (process.env.FLOW_BOT_LOCALPART ?? "flow_bridge").trim().toLowerCase(),
		botPassword: resolveBridgeBotPassword(),
		botDisplayName: process.env.FLOW_BOT_DISPLAYNAME ?? "FLow Bridge",
		storageDirectory: process.env.BRIDGE_STORAGE_DIR ?? path.resolve(import.meta.dirname, "storage"),
		guildAllowlist,
		backfillMaxMessages: Number.isSafeInteger(backfillMaxMessages) && backfillMaxMessages > 0 ? backfillMaxMessages : 500,
		maximumAttachmentBytes: Number.isSafeInteger(maximumAttachmentBytes) && maximumAttachmentBytes > 0 ? maximumAttachmentBytes : 100 * 1024 * 1024,
		isKillSwitchOn: () => process.env.FLOW_BRIDGE_KILL_SWITCH === "1" || resolveInternalKillSwitch()
	};
};