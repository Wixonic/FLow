import { Events, type Message } from "discord.js";

import type { BridgeEvent } from "../lib/discord-client.ts";
import { discordMessageToMatrix } from "../lib/mirror.ts";

export const event: BridgeEvent = {
	type: Events.MessageCreate,
	async execute(ctx, message: Message) {
		if (!message.guildId) return;
		await discordMessageToMatrix(ctx, message);
	}
};