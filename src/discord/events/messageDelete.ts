import { Events, type Message } from "discord.js";

import type { BridgeEvent } from "../lib/discord-client.ts";
import { discordDeleteToMatrix } from "../lib/mirror.ts";

export const event: BridgeEvent = {
	type: Events.MessageDelete,
	async execute(ctx, message: Message) {
		await discordDeleteToMatrix(ctx, message.id, message.channelId);
	}
};