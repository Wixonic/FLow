import { Events, type GuildTextBasedChannel, type TextChannel } from "discord.js";

import type { BridgeEvent } from "../lib/discord-client.ts";
import { syncPinsToMatrix } from "../lib/bridge.ts";

export const event: BridgeEvent = {
	type: Events.ChannelPinsUpdate,
	async execute(ctx, channel: GuildTextBasedChannel) {
		if (!channel.isTextBased()) return;
		await syncPinsToMatrix(ctx, channel as TextChannel);
	}
};