import { ensureSystemPassword, loadConfig } from "./config.ts";
import { createLogger, type BridgeContext } from "./lib/context.ts";
import { BridgeDatabase } from "./lib/database.ts";
import { BridgeDiscordClient } from "./lib/discord-client.ts";
import { InternalClient } from "./lib/internal.ts";
import { MatrixSystemClient } from "./lib/matrix.ts";
import { processSync } from "./lib/sync.ts";

const wait = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

const main = async (): Promise<void> => {
	const config = loadConfig();
	const logger = createLogger();

	if (!config.discordToken) throw new Error("Missing Discord token (secrets.json -> discord.token).");
	if (!config.internalSecret) throw new Error("Missing internal secret (secrets.json -> internal.secret).");

	const systemPassword = ensureSystemPassword(config);
	const db = new BridgeDatabase(config.storageDirectory);
	db.pruneExpiredCodes();

	const internal = InternalClient.fromConfig(config);
	const matrix = new MatrixSystemClient(config);
	const discord = new BridgeDiscordClient();

	const ctx: BridgeContext = { config, db, internal, matrix, discord, logger };

	// Wait for the homeserver internal API, then provision @system and log the Matrix bot in so its /sync loop can receive invites and commands.
	for (let attempt = 1; attempt <= 30; attempt++) {
		if (await internal.health()) break;
		logger.warn(`FLow internal API unreachable (attempt ${attempt}/30), retrying in 2s...`);
		await wait(2000);
		if (attempt === 30) throw new Error("FLow internal API unreachable after 30 attempts.");
	}

	await internal.ensureSystemUser(config.systemUserId, systemPassword);
	await matrix.login(systemPassword);
	// Mark @system present on Matrix while the bridge runs (the Discord
	// bot presence is set on the client itself in discord-client.ts).
	await internal.setPresence(config.systemUserId, "online", "FLow Bridge").catch((error) => logger.warn("Could not set @system presence:", error));
	logger.info(`Logged into Matrix as ${config.systemUserId}.`);

	await discord.init(ctx);
	logger.info(`Logged into Discord as ${discord.user?.tag ?? "?"}.`);

	// Register slash commands (guild-scoped for instant dev updates when a guild id is configured, global otherwise).
	try {
		const applicationId = config.discordApplicationId ?? discord.client?.application?.id;
		if (applicationId && discord.client) {
			const definitions = discord.commandDefinitions();
			if (config.discordGuildId) {
				await discord.client.rest.put(`/applications/${applicationId}/guilds/${config.discordGuildId}/commands`, { body: definitions });
				logger.info("Discord commands registered for the development guild.");
			} else {
				await discord.client.rest.put(`/applications/${applicationId}/commands`, { body: definitions });
				logger.info("Discord commands registered globally.");
			}
		}
	} catch (error) {
		logger.error("Failed to register Discord commands:", error);
	}

	let stopping = false;
	// Resume from the persisted /sync token so restarts do not replay the
	// whole timeline; processed_events in the DB is the second line of
	// defence if the token has to be reset.
	db.pruneProcessedEvents();
	let since: string | undefined = db.getState("sync_since");
	if (since !== undefined) logger.info("Resuming Matrix /sync from the persisted token.");
	let failures = 0;

	const stop = async () => {
		if (stopping) return;
		stopping = true;
		logger.info("Stopping bridge...");
		// Mark @system (and every ghost) offline so Matrix clients do
		// not keep showing the bridge as present after shutdown.
		await Promise.allSettled([
			internal.setPresence(config.systemUserId, "offline"),
			...db.listGhosts().map((ghost) => internal.setPresence(ghost.matrix_user_id, "offline"))
		]);
		await discord.destroy().catch(() => undefined);
		db.close();
		process.exit(0);
	};

	process.on("SIGINT", () => void stop());
	process.on("SIGTERM", () => void stop());

	// @system sync loop: invites, !bridge commands and Matrix -> Discord relay.
	while (!stopping) {
		try {
			const sync = await matrix.sync(since, 30_000);
			await processSync(ctx, sync);
			failures = 0;

			if (sync.next_batch !== undefined) {
				since = sync.next_batch;
				db.setState("sync_since", since);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);

			// The homeserver no longer knows our token (e.g. stream reset):
			// forget it and restart from a full sync instead of retrying
			// the same invalid token forever. processed_events prevents
			// the replayed timeline from being relayed twice.
			if (since !== undefined && message.includes("M_UNKNOWN_POS")) {
				logger.warn("Persisted /sync token rejected by the homeserver; restarting from a full sync (already-relayed events are skipped).");
				since = undefined;
				db.clearState("sync_since");
				continue;
			}

			failures++;
			const delay = Math.min(60, failures * 2) * 1000;
			logger.error(`Matrix /sync loop failed (attempt ${failures}), retrying in ${delay / 1000}s:`, error);
			await wait(delay);
		}
	}
};

main().catch((error) => {
	console.error("[Bridge] Startup failed:", error);
	process.exitCode = 1;
});