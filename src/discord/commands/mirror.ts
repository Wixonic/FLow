import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder, type GuildMember, type TextChannel } from "discord.js";

import type { BridgeCommand } from "../lib/discord-client.ts";
import { backfillChannel } from "../lib/mirror.ts";
import { confirmDiscordLink, startDiscordLink, unlinkByDiscord } from "../lib/pairing.ts";

const ephemeral = { flags: MessageFlags.Ephemeral } as const;

export const command: BridgeCommand = {
	data: new SlashCommandBuilder()
		.setName("mirror")
		.setDescription("Link this channel to a FLow Matrix room (bidirectional mirror)")
		.addSubcommand((sub) => sub
			.setName("link")
			.setDescription("Start linking with a Matrix room (one-time code)"))
		.addSubcommand((sub) => sub
			.setName("confirm")
			.setDescription("Confirm the link with the code received by DM on Matrix")
			.addStringOption((option) => option
				.setName("code")
				.setDescription("Code M received by DM from @system:flow.wixonic.fr on Matrix")
				.setRequired(true)))
		.addSubcommand((sub) => sub
			.setName("unlink")
			.setDescription("Remove this channel's link (the bot webhook is deleted)"))
		.addSubcommand((sub) => sub
			.setName("status")
			.setDescription("Show this channel's link status"))
		.addSubcommand((sub) => sub
			.setName("backfill")
			.setDescription("Fill history: mirror recent messages that are already here")
			.addIntegerOption((option) => option
				.setName("limit")
				.setDescription("Number of messages to mirror (1 to 100, default 50)")
				.setMinValue(1)
				.setMaxValue(100)))
		.addSubcommand((sub) => sub
			.setName("sync")
			.setDescription("Sync name and topic between Discord and Matrix (opt-in)")
			.addBooleanOption((option) => option
				.setName("metadata")
				.setDescription("Enable name and topic sync")
				.setRequired(true))),
	async execute(ctx, interaction) {
		if (!interaction.inGuild() || !interaction.guild || !interaction.channel?.isTextBased()) {
			await interaction.reply({ content: "Use this command in a guild text channel.", ...ephemeral });
			return;
		}

		const channel = interaction.channel as TextChannel;
		const member = interaction.member;
		if (!member || !("permissions" in member)) {
			await interaction.reply({ content: "Could not check your permissions.", ...ephemeral });
			return;
		}

		const subcommand = interaction.options.getSubcommand();
		const memberPermissions = (member as GuildMember).permissions;
		const isAdmin = memberPermissions.has(PermissionFlagsBits.ManageChannels) || memberPermissions.has(PermissionFlagsBits.Administrator);
		const manageChannelsError = "You need the Manage Channels permission on Discord.";
		const notLinkedError = "This channel is not linked to a Matrix room.";

		switch (subcommand) {
			case "link": {
				if (!isAdmin) {
					await interaction.reply({ content: manageChannelsError, ...ephemeral });
					return;
				}

				if (interaction.channel.isThread()) {
					await interaction.reply({ content: "Threads are not mirrored: link the parent channel instead.", ...ephemeral });
					return;
				}

				const botPermissions = channel.permissionsFor(ctx.discord.client?.user?.id ?? "");
				const missing: string[] = [];
				if (!botPermissions?.has(PermissionFlagsBits.ViewChannel)) missing.push("View Channel");
				if (!botPermissions?.has(PermissionFlagsBits.SendMessages)) missing.push("Send Messages");
				if (!botPermissions?.has(PermissionFlagsBits.ReadMessageHistory)) missing.push("Read Message History");
				if (missing.length > 0) {
					await interaction.reply({ content: `The bot is missing required permissions in this channel: ${missing.join(", ")}.`, ...ephemeral });
					return;
				}

				if (ctx.db.getByDiscordChannel(channel.id)) {
					await interaction.reply({ content: "This channel is already linked to a Matrix room.", ...ephemeral });
					return;
				}

				const code = startDiscordLink(ctx, interaction.guildId ?? "", channel.id, interaction.user.id);
				await interaction.reply({
					content: [
						"Link code (valid for 10 minutes, one-time use):",
						"",
						`\`${code}\``,
						"",
						"1. Invite `@system:flow.wixonic.fr` into the Matrix room to link.",
						`2. In that Matrix room, send: \`!mirror link ${code}\``,
						"3. @system will send you a second code by private DM (nothing appears in the public room).",
						"4. Come back here with `/mirror confirm code:<code received by DM>`."
					].join("\n"),
					...ephemeral
				});
				return;
			}

			case "confirm": {
				const code = interaction.options.getString("code", true);
				const guildMember = await interaction.guild.members.fetch(interaction.user.id).catch(() => undefined);
				if (!guildMember) {
					await interaction.reply({ content: "Member not found.", ...ephemeral });
					return;
				}

				const result = await confirmDiscordLink(ctx, interaction.guild, channel, guildMember, code);
				await interaction.reply({ content: result.message, ...ephemeral });
				return;
			}

			case "unlink": {
				const guildMember = await interaction.guild.members.fetch(interaction.user.id).catch(() => undefined);
				if (!guildMember) {
					await interaction.reply({ content: "Member not found.", ...ephemeral });
					return;
				}

				const result = await unlinkByDiscord(ctx, channel, guildMember);
				await interaction.reply({ content: result.message, ...ephemeral });
				return;
			}

			case "status": {
				const link = ctx.db.getByDiscordChannel(channel.id);
				await interaction.reply({
					content: link
						? `This channel is linked to \`${link.matrix_room_id}\` ${link.webhook_id ? "(via webhook)" : "(via the bot)"}; metadata sync is ${link.sync_metadata === 1 ? "enabled" : "disabled"}.`
						: "This channel is not linked to any Matrix room. Use `/mirror link` to get started.",
					...ephemeral
				});
				return;
			}

			case "backfill": {
				if (!isAdmin) {
					await interaction.reply({ content: manageChannelsError, ...ephemeral });
					return;
				}

				if (!ctx.db.getByDiscordChannel(channel.id)) {
					await interaction.reply({ content: notLinkedError, ...ephemeral });
					return;
				}

				await interaction.deferReply(ephemeral);
				const limit = interaction.options.getInteger("limit") ?? 50;
				const mirrored = await backfillChannel(ctx, channel, limit);
				await interaction.editReply(`${mirrored} message(s) mirrored from Discord history.`);
				return;
			}

			case "sync": {
				if (!isAdmin) {
					await interaction.reply({ content: manageChannelsError, ...ephemeral });
					return;
				}

				const enabled = interaction.options.getBoolean("metadata", true);
				if (!ctx.db.getByDiscordChannel(channel.id)) {
					await interaction.reply({ content: notLinkedError, ...ephemeral });
					return;
				}

				ctx.db.setSyncMetadata(channel.id, enabled);
				await interaction.reply({ content: `Name/topic sync ${enabled ? "enabled" : "disabled"} for this channel.`, ...ephemeral });
				return;
			}

			default:
				await interaction.reply({ content: "Unknown subcommand.", ...ephemeral });
		}
	}
};