import { Events, type Presence } from "discord.js";

import type { BridgeEvent } from "../lib/discord-client.ts";
import { syncDiscordPresenceFromPresence } from "../lib/bridge.ts";

const signature = (presence: Presence | null): string | undefined => presence === null
	? undefined
	: `${presence.status}:${presence.activities.map((activity) => `${activity.type}:${activity.name}:${activity.state ?? ""}`).join("|")}`;

export const event: BridgeEvent = {
	type: Events.PresenceUpdate,
	async execute(ctx, oldPresence: Presence | null, newPresence: Presence) {
		if (!newPresence) return;
		// Activity-only changes (same status, new game/custom status)
		// still update the ghost's Matrix status message.
		if (signature(oldPresence ?? null) === signature(newPresence)) return;
		await syncDiscordPresenceFromPresence(ctx, newPresence);
	}
};
