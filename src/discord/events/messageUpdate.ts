import { Events, type Message } from "discord.js";

import type { BridgeEvent } from "../lib/discord-client.ts";
import { discordEditToMatrix } from "../lib/mirror.ts";

export const event: BridgeEvent = {
	type: Events.MessageUpdate,
	async execute(ctx, _oldMessage: Message, newMessage: Message) {
		let message = newMessage;

		// Partials: fetch the full message when content is missing.
		if (!message.content && message.id && message.channelId) {
			try {
				message = await message.fetch();
			} catch {
				return;
			}
		}

		await discordEditToMatrix(ctx, message);
	}
};