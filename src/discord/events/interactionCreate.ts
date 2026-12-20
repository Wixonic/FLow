import { Events, MessageFlags } from "discord.js";

import type { BridgeEvent } from "../lib/discord-client.ts";

export const event: BridgeEvent = {
	type: Events.InteractionCreate,
	async execute(ctx, interaction) {
		if (!interaction.isChatInputCommand()) return;

		const command = ctx.discord.getCommand(interaction.commandName);
		if (!command) {
			await interaction.reply({ content: "This command is not available.", flags: MessageFlags.Ephemeral }).catch(() => undefined);
			return;
		}

		try {
			await command.execute(ctx, interaction);
		} catch (error) {
			ctx.logger.error(`Command /${interaction.commandName} failed:`, error);
			const fail = async () => {
				if (interaction.deferred || interaction.replied) await interaction.editReply("Something went wrong while running the command.");
				else await interaction.reply({ content: "Something went wrong while running the command.", flags: MessageFlags.Ephemeral });
			};
			await fail().catch(() => undefined);
		}
	}
};