import { Events, type Typing } from "discord.js";

import type { BridgeEvent } from "../lib/discord-client.ts";
import { syncDiscordTyping } from "../lib/bridge.ts";

export const event: BridgeEvent = {
	type: Events.TypingStart,
	async execute(ctx, typing: Typing) {
		if (!typing?.user || !typing.channel?.id) return;
		await syncDiscordTyping(ctx, typing.user.id, typing.channel.id);
	}
};
