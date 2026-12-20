import { Events, type TextChannel } from "discord.js";

import type { BridgeEvent } from "../lib/discord-client.ts";
import { syncDiscordMetadataToMatrix } from "../lib/bridge.ts";

export const event: BridgeEvent = {
	type: Events.ChannelUpdate,
	async execute(ctx, _oldChannel: unknown, newChannel: any) {
		if (!newChannel?.isTextBased?.()) return;
		await syncDiscordMetadataToMatrix(ctx, newChannel as TextChannel);
	}
};