import path from "node:path";

import { logger } from "../shared/logger.ts";

import { loadConfig, type BridgeConfig } from "./config.ts";
import { BridgeDatabase } from "./lib/database.ts";
import { BridgeService } from "./lib/bridge.ts";
import { DiscordGateway, type GatewaySession } from "./lib/discord-gateway.ts";
import { DiscordRest } from "./lib/discord-rest.ts";
import { InternalClient } from "./lib/internal-client.ts";
import { MatrixBotClient } from "./lib/matrix-client.ts";
import type { DiscordChannel, DiscordGuild, DiscordInteraction, DiscordMessage, DiscordPartialMessage } from "./lib/types.ts";

const bridgeLogger = logger.clone("[Bridge]");

interface ReactionGatewayPayload {
	message_id: string;
	channel_id: string;
	user_id: string;
	guild_id?: string;
	emoji: { id?: string | null; name?: string | null };
	member?: { user?: { id: string; username: string; global_name?: string | null; avatar?: string | null }; nick?: string | null };
}

const buildService = (config: BridgeConfig): { service: BridgeService; database: BridgeDatabase } => {
	const database = new BridgeDatabase(path.join(config.storageDirectory, "bridge.sqlite"));
	const internal = new InternalClient(config.internalUrl, config.internalSecret);
	const matrix = new MatrixBotClient(config.matrixUrl);
	const rest = new DiscordRest(config.discordToken, bridgeLogger);
	const service = new BridgeService({
		config,
		database,
		internal,
		matrix,
		rest,
		logger: bridgeLogger
	});

	return { service, database };
};

const runCheck = async (config: BridgeConfig): Promise<void> => {
	const { service, database } = buildService(config);

	try {
		const internal = new InternalClient(config.internalUrl, config.internalSecret);
		const health = await internal.health();
		bridgeLogger.info(`Internal API at ${config.internalUrl}: enabled=${health.enabled} kill_switch=${health.kill_switch}`);

		const botUserId = await service.ensureBot();
		bridgeLogger.info(`Bridge bot provisioned and logged in as ${botUserId}.`);

		const rest = new DiscordRest(config.discordToken, bridgeLogger);
		const gateway = await rest.getGatewayBot();
		bridgeLogger.info(`Discord gateway reachable: ${gateway.url}`);

		// The bot needs View Channel + Read Message History in every
		// Discord guild it will mirror (no Administrator required), and
		// must be an administrator (PL 100) in every Matrix space/room.
		const failures: string[] = [];
		const discordAccess = await service.checkDiscordAccess();

		if (discordAccess.length === 0) {
			bridgeLogger.warn("The Discord bot is not a member of any guild in scope. Invite it (View Channel + Read Message History, permissions=66560) first.");
			failures.push("bot is in no in-scope Discord guild");
		}

		for (const guild of discordAccess) {
			bridgeLogger.info(`Discord guild ${guild.name} (${guild.guildId}): canMirror=${guild.access}${guild.missing.length > 0 ? ` (missing: ${guild.missing.join(", ")})` : ""}`);
			if (!guild.access) failures.push(`bot lacks ${guild.missing.join(" + ")} in Discord guild ${guild.name} (${guild.guildId})`);

			if (guild.recommendedMissing.length > 0) {
				bridgeLogger.warn(`Discord guild ${guild.name} (${guild.guildId}): optional permissions missing for the upcoming Matrix → Discord direction: ${guild.recommendedMissing.join(", ")}`);
			}
		}

		const matrixAdmins = await service.checkMatrixAdmins();

		for (const room of matrixAdmins) {
			bridgeLogger.info(`Matrix ${room.label} ${room.roomId}: bridge bot administrator=${room.admin}`);
			if (!room.admin) failures.push(`bridge bot is not an administrator in Matrix ${room.label} ${room.roomId}`);
		}

		if (failures.length > 0) {
			throw new Error(`Permission preflight failed: ${failures.join("; ")}`);
		}

		bridgeLogger.info("Check complete; the bridge configuration looks sane.");
	} finally {
		database.close();
	}
};

const runStatus = (config: BridgeConfig): void => {
	const { service, database } = buildService(config);

	try {
		const status = service.status();
		const botPasswordStored = database.getMeta("bot_password") !== null;
		const botTokenStored = database.getMeta("bot_access_token") !== null;

		console.log(JSON.stringify({
			...status,
			bot: {
				localpart: config.botLocalpart,
				passwordStored: botPasswordStored,
				tokenStored: botTokenStored
			},
			killSwitch: config.isKillSwitchOn()
		}, null, 2));
	} finally {
		database.close();
	}
};

const runBackfill = async (config: BridgeConfig, channelId: string | undefined): Promise<void> => {
	const { service, database } = buildService(config);

	try {
		await service.ensureBot();
		const result = await service.backfill(channelId);
		bridgeLogger.info(`Backfill done: ${result.enqueued} enqueued across ${result.channels} channel(s).`);
	} finally {
		database.close();
	}
};

const runGateway = async (config: BridgeConfig): Promise<void> => {
	const { service, database } = buildService(config);
	const internal = new InternalClient(config.internalUrl, config.internalSecret);
	const rest = new DiscordRest(config.discordToken, bridgeLogger);

	const health = await internal.health();

	if (!health.enabled) {
		database.close();
		throw new Error(
			`The homeserver internal API is disabled at ${config.internalUrl}. ` +
			"Set internal.secret in src/secrets.json (16+ characters, matching this bridge's secret) — the homeserver picks it up live, no restart needed."
		);
	}

	await service.ensureBot();
	bridgeLogger.info("Bridge bot ready; connecting to the Discord gateway.");

	const readSession = (): GatewaySession | null => {
		const sessionId = database.getMeta("gateway_session_id");
		const resumeUrl = database.getMeta("gateway_resume_url");

		if (sessionId === null || resumeUrl === null) return null;

		const seqValue = database.getMeta("gateway_seq");

		return {
			sessionId,
			resumeUrl,
			seq: seqValue === null ? null : Number(seqValue)
		};
	};

	const writeSession = (session: GatewaySession | null): void => {
		if (session === null) {
			database.setMeta("gateway_session_id", "");
			database.setMeta("gateway_resume_url", "");
			database.setMeta("gateway_seq", "");
			return;
		}

		database.setMeta("gateway_session_id", session.sessionId);
		database.setMeta("gateway_resume_url", session.resumeUrl);
		database.setMeta("gateway_seq", session.seq === null ? "" : String(session.seq));
	};

	const gateway = new DiscordGateway(
		config.discordToken,
		async () => (await rest.getGatewayBot()).url,
		{
			getSession: () => {
				const session = readSession();
				return session !== null && session.sessionId !== "" ? session : null;
			},
			setSession: writeSession,
			onReady: (data) => {
				service.setBotDiscordId(data.user.id);
				bridgeLogger.info(`Connected to Discord as bot ${data.user.id}.`);
			},
			onDispatch: (eventName, data) => {
				switch (eventName) {
					case "GUILD_CREATE":
						service.onGuildCreate(data as DiscordGuild);
						return;

					case "CHANNEL_CREATE":
					case "CHANNEL_UPDATE": {
						const channel = data as DiscordChannel;
						service.onChannelUpsert(channel.guild_id, channel);
						return;
					}

					case "MESSAGE_CREATE":
						service.onMessageCreate(data as DiscordMessage);
						return;

					case "MESSAGE_UPDATE":
						service.onMessageUpdate(data as DiscordPartialMessage);
						return;

					case "MESSAGE_DELETE":
						service.onMessageDelete(data as { id: string; channel_id: string; guild_id?: string });
						return;

					case "MESSAGE_REACTION_ADD":
						service.onReactionAdd(data as ReactionGatewayPayload);
						return;

					case "MESSAGE_REACTION_REMOVE":
						service.onReactionRemove(data as ReactionGatewayPayload);
						return;

					case "INTERACTION_CREATE":
						service.onInteractionCreate(data as DiscordInteraction);
						return;

					default:
						return;
				}
			}
		},
		bridgeLogger
	);

	service.startWorker();

	let shuttingDown = false;
	const shutdown = (signal: string): void => {
		if (shuttingDown) return;
		shuttingDown = true;
		bridgeLogger.info(`Received ${signal}; shutting down.`);
		service.stopWorker();
		gateway.stop();
		database.close();
		process.exit(0);
	};

	process.on("SIGINT", () => shutdown("SIGINT"));
	process.on("SIGTERM", () => shutdown("SIGTERM"));

	await gateway.start();
};

const main = async (): Promise<void> => {
	const mode = process.argv[2] ?? "start";
	const argument = process.argv[3];

	let config: BridgeConfig;

	try {
		config = loadConfig();
	} catch (error) {
		bridgeLogger.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}

	switch (mode) {
		case "start":
			await runGateway(config);
			return;

		case "check":
			await runCheck(config);
			return;

		case "status":
			runStatus(config);
			return;

		case "backfill":
			await runBackfill(config, argument);
			return;

		default:
			bridgeLogger.error(`Unknown mode "${mode}". Usage: node main.ts [start|check|status|backfill [channelId]]`);
			process.exit(1);
	}
};

main().catch((error) => {
	bridgeLogger.error("Bridge failed:", error);
	process.exit(1);
});
