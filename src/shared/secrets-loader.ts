import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import { logger } from "./logger.ts";

// Local secrets file (`src/secrets.json`, git-ignored): the one place to
// paste the Discord bot token and the internal-API secret instead of
// juggling environment variables. Environment variables still win when
// set, which keeps tests and CI hermetic.
//
// The file is re-read when its mtime changes, so filling in the internal
// secret or flipping `internal.killSwitch` takes effect without a
// restart on either side (homeserver internal API and Discord bridge).

export interface FlowSecrets {
	discord: {
		token: string;
	};
	internal: {
		secret: string;
		killSwitch: boolean;
	};
	bridge: {
		botPassword: string;
	};
};

const defaultSecrets: FlowSecrets = {
	discord: { token: "" },
	internal: { secret: "", killSwitch: false },
	bridge: { botPassword: "" }
};

const secretsFilePath = (): string => process.env.FLOW_SECRETS_FILE
	?? path.resolve(import.meta.dirname, "..", "secrets.json");

let cachedMtimeMs: number | undefined;
let cachedSecrets: FlowSecrets = defaultSecrets;

const asRecord = (value: unknown): Record<string, unknown> => (
	typeof value === "object" && value !== null && !Array.isArray(value)
		? value as Record<string, unknown>
		: {}
);

const asString = (value: unknown): string => (typeof value === "string" ? value : "");

const parseSecrets = (raw: string): FlowSecrets => {
	let parsed: unknown;

	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		logger.warn("[Secrets] Ignoring malformed secrets file:", error instanceof Error ? error.message : error);
		return defaultSecrets;
	}

	const root = asRecord(parsed);
	const discord = asRecord(root.discord);
	const internal = asRecord(root.internal);
	const bridge = asRecord(root.bridge);

	return {
		discord: { token: asString(discord.token) },
		internal: {
			secret: asString(internal.secret),
			killSwitch: internal.killSwitch === true
		},
		bridge: { botPassword: asString(bridge.botPassword) }
	};
};

export function loadSecrets(): FlowSecrets {
	const filePath = secretsFilePath();

	let mtimeMs: number;

	try {
		mtimeMs = statSync(filePath).mtimeMs;
	} catch {
		cachedMtimeMs = undefined;
		cachedSecrets = defaultSecrets;
		return cachedSecrets;
	}

	if (cachedMtimeMs === mtimeMs) return cachedSecrets;

	try {
		cachedSecrets = parseSecrets(readFileSync(filePath, "utf8"));
	} catch {
		cachedSecrets = defaultSecrets;
	}

	cachedMtimeMs = mtimeMs;

	return cachedSecrets;
};

export function resolveInternalSecret(): string | undefined {
	const fromEnv = process.env.FLOW_INTERNAL_SECRET ?? "";

	if (fromEnv.length >= 16) return fromEnv;

	const fromFile = loadSecrets().internal.secret;

	return fromFile.length >= 16 ? fromFile : undefined;
};

export function resolveInternalKillSwitch(): boolean {
	return process.env.FLOW_INTERNAL_KILL_SWITCH === "1" || loadSecrets().internal.killSwitch;
};

export function resolveDiscordToken(): string {
	const fromEnv = (process.env.DISCORD_TOKEN ?? "").trim();

	if (fromEnv !== "") return fromEnv;

	return loadSecrets().discord.token.trim();
};

export function resolveBridgeBotPassword(): string | undefined {
	const fromEnv = process.env.FLOW_BOT_PASSWORD ?? "";

	if (fromEnv !== "") return fromEnv;

	const fromFile = loadSecrets().bridge.botPassword;

	return fromFile === "" ? undefined : fromFile;
};
