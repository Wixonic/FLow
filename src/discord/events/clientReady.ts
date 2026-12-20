import type { BridgeEvent } from "../lib/discord-client.ts";
import { syncDiscordPresenceFromPresence } from "../lib/bridge.ts";

// bindEvents maps type "ready" to Events.ClientReady. Sweep the
// gateway presence cache once at startup so known ghosts reflect
// their Discord status immediately instead of waiting for a change.
export const event: BridgeEvent = {
	type: "ready",
	async execute(ctx) {
		// The deploy script binds events with a minimal context (no discord/db/internal): there is nothing to sweep there.
		const client = ctx.discord?.client;
		if (!client || !ctx.db || !ctx.internal) return;

		for (const guild of client.guilds.cache.values()) {
			for (const presence of guild.presences.cache.values()) {
				await syncDiscordPresenceFromPresence(ctx, presence);
			}
		}
	}
};
