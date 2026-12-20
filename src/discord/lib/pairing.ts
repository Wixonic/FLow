import { createHash, randomBytes, randomUUID } from "node:crypto";

import { PermissionFlagsBits, type Guild, type GuildMember, type TextChannel } from "discord.js";

import type { BridgeContext } from "./context.ts";

const codeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const codeTtlMilliseconds = 10 * 60_000;
const maxAttempts = 5;

export const hashCode = (code: string): string => createHash("sha256").update(code).digest("hex");

export const hashShort = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 32);

const generateCode = (prefix: "D" | "M"): string => {
	const bytes = randomBytes(6);
	let suffix = "";
	for (const byte of bytes) suffix += codeAlphabet[byte % codeAlphabet.length];
	return `${prefix}-${suffix}`;
};

export const normalizeCode = (value: string): string => {
	const compact = value.trim().toUpperCase().replace(/[\s-]/g, "");
	return compact.length === 7 ? `${compact[0]}-${compact.slice(1)}` : compact;
};

export const ghostUserId = (ctx: BridgeContext, discordUserId: string): string => `@_discord_${discordUserId}:${ctx.config.serverName}`;

// Send a private Matrix DM from @system, creating/reusing the direct room.
// Used for pairing codes so nothing about the link appears in public rooms.
export const sendDirectMessage = async (ctx: BridgeContext, matrixUserId: string, text: string): Promise<void> => {
	let roomId = ctx.db.getDirectRoom(matrixUserId);

	if (!roomId) roomId = await ctx.matrix.getDirectRoomId(matrixUserId).catch(() => undefined);
	if (!roomId) roomId = await ctx.matrix.createDirectRoom(matrixUserId);

	ctx.db.setDirectRoom(matrixUserId, roomId);
	await ctx.internal.sendMessage(roomId, ctx.config.systemUserId, { msgtype: "m.text", body: text }, `dm_${randomUUID()}`);
};

export const adminStrictError = "You must be a strict admin (power level 100) in this Matrix room.";

const checkMatrixRoomForLink = async (ctx: BridgeContext, roomId: string, userId: string): Promise<string | undefined> => {
	let info;

	try {
		info = await ctx.internal.roomInfo(roomId, userId);
	} catch {
		return "Matrix room not found.";
	}

	if (info.encrypted) return "This Matrix room is encrypted (E2EE): encrypted rooms cannot be mirrored.";
	if (info.membership !== "join") return "You are not a member of this Matrix room.";
	if ((info.power_level ?? 0) < 100) return adminStrictError;
	if (!info.system_joined) return `@system:${ctx.config.serverName} is not in this room yet: invite it first.`;
	return undefined;
};

export const startDiscordLink = (ctx: BridgeContext, guildId: string, channelId: string, userId: string): string => {
	ctx.db.pruneExpiredCodes();
	ctx.db.clearPendingDiscordCodes(channelId, userId);

	const code = generateCode("D");
	ctx.db.createCode({
		code_hash: hashCode(code),
		side: "discord",
		guild_id: guildId,
		discord_channel_id: channelId,
		discord_user_id: userId,
		matrix_room_id: null,
		matrix_user_id: null,
		expires_at: Date.now() + codeTtlMilliseconds
	});

	return code;
};

// Step 2: the admin runs `!mirror link <Code D>` inside the Matrix room.
// The reply (code M) is only ever sent by DM, never in the public room.
export const handleMatrixLink = async (ctx: BridgeContext, roomId: string, userId: string, rawCode: string): Promise<string> => {
	const matrixError = await checkMatrixRoomForLink(ctx, roomId, userId);
	if (matrixError) return matrixError;

	if (ctx.db.getByMatrixRoom(roomId)) return "This Matrix room is already linked to a Discord channel.";

	const row = ctx.db.findCode(hashCode(normalizeCode(rawCode)), "discord");
	if (!row) return "Invalid Discord code. Start again with /mirror link on Discord.";

	if (row.expires_at <= Date.now()) {
		ctx.db.deleteCode(row.code_hash);
		return "Discord code expired. Start again with /mirror link on Discord.";
	}

	if (row.attempts >= maxAttempts) {
		ctx.db.deleteCode(row.code_hash);
		return "Too many attempts for this code. Start again with /mirror link on Discord.";
	}

	if (ctx.db.getByDiscordChannel(row.discord_channel_id ?? "")) {
		ctx.db.incrementAttempts(row.code_hash);
		return "This Discord channel is already linked to a Matrix room.";
	}

	ctx.db.deleteCode(row.code_hash);

	const code = generateCode("M");
	ctx.db.createCode({
		code_hash: hashCode(code),
		side: "matrix",
		guild_id: row.guild_id,
		discord_channel_id: row.discord_channel_id,
		discord_user_id: row.discord_user_id,
		matrix_room_id: roomId,
		matrix_user_id: userId,
		expires_at: Date.now() + codeTtlMilliseconds
	});

	return [
		"FLow confirmation code:",
		"",
		code,
		"",
		"Paste this code on Discord in the channel to link with: /mirror confirm code:<code>",
		"The code expires in 10 minutes and can only be used once."
	].join("\n");
};

// Step 4: the admin runs `/mirror confirm code:<Code M>` on Discord.
export const confirmDiscordLink = async (
	ctx: BridgeContext,
	guild: Guild,
	channel: TextChannel,
	member: GuildMember,
	rawCode: string
): Promise<{ ok: boolean; message: string }> => {
	if (!member.permissions.has(PermissionFlagsBits.ManageChannels) || !member.permissions.has(PermissionFlagsBits.ManageWebhooks)) {
		return { ok: false, message: "You need the Manage Channels and Manage Webhooks permissions on Discord." };
	}

	const row = ctx.db.findCode(hashCode(normalizeCode(rawCode)), "matrix");
	if (!row) return { ok: false, message: "Invalid Matrix code. Check the code you received by DM on Matrix." };

	if (row.expires_at <= Date.now()) {
		ctx.db.deleteCode(row.code_hash);
		return { ok: false, message: "Matrix code expired. Restart the linking flow (first /mirror link on Discord, then !mirror link <code> on Matrix)." };
	}

	if (row.attempts >= maxAttempts || row.guild_id !== guild.id || row.discord_channel_id !== channel.id || row.discord_user_id !== member.id) {
		ctx.db.incrementAttempts(row.code_hash);
		if (row.attempts + 1 >= maxAttempts) ctx.db.deleteCode(row.code_hash);
		return { ok: false, message: "This code does not match this channel or this request." };
	}

	const matrixRoomId = row.matrix_room_id ?? "";
	const matrixUserId = row.matrix_user_id ?? "";

	const matrixError = await checkMatrixRoomForLink(ctx, matrixRoomId, matrixUserId);
	if (matrixError) return { ok: false, message: `Matrix verification failed: ${matrixError}` };

	if (ctx.db.getByDiscordChannel(channel.id) || ctx.db.getByMatrixRoom(matrixRoomId)) {
		return { ok: false, message: "One of the two rooms is already linked." };
	}

	let webhookId: string | null = null;
	let webhookToken: string | null = null;

	try {
		const webhook = await channel.createWebhook({ name: "FLow Mirror", reason: "Linking this channel to the FLow mirror (Matrix)" });
		webhookId = webhook.id;
		webhookToken = webhook.token;
	} catch (error) {
		ctx.logger.warn(`Could not create webhook in #${channel.name}, bot-only mode:`, error);
	}

	ctx.db.linkChannel({
		discord_channel_id: channel.id,
		guild_id: guild.id,
		matrix_room_id: matrixRoomId,
		webhook_id: webhookId,
		webhook_token: webhookToken,
		linked_by_discord: member.id,
		linked_by_matrix: matrixUserId
	});
	ctx.db.deleteCode(row.code_hash);

	await sendDirectMessage(ctx, matrixUserId, `Successfully linked: #${channel.name} (Discord) <-> ${matrixRoomId} (Matrix).`).catch((error) => {
		ctx.logger.warn("Could not send the Matrix DM confirmation:", error);
	});

	return { ok: true, message: `Linked to ${matrixRoomId}.${webhookId ? "" : " (webhook unavailable, the bot will relay messages)"}` };
};

const deleteWebhook = async (ctx: BridgeContext, webhookId: string | null): Promise<void> => {
	if (!webhookId || !ctx.discord.client) return;
	await ctx.discord.client.fetchWebhook(webhookId).then((webhook) => webhook.delete("FLow mirror removed")).catch(() => undefined);
};

export const unlinkByDiscord = async (
	ctx: BridgeContext,
	channel: TextChannel,
	member: GuildMember
): Promise<{ ok: boolean; message: string }> => {
	if (!member.permissions.has(PermissionFlagsBits.ManageChannels)) return { ok: false, message: "You need the Manage Channels permission on Discord." };

	const link = ctx.db.getByDiscordChannel(channel.id);
	if (!link) return { ok: false, message: "This channel is not linked to a Matrix room." };

	await deleteWebhook(ctx, link.webhook_id);
	ctx.db.deleteChannel(channel.id);

	if (link.linked_by_matrix) {
		await sendDirectMessage(ctx, link.linked_by_matrix, `The mirror for ${link.matrix_room_id} was removed from Discord.`).catch(() => undefined);
	}

	return { ok: true, message: "Link removed. The bot-created webhook was deleted." };
};

export const unlinkByMatrix = async (ctx: BridgeContext, roomId: string, userId: string): Promise<string> => {
	const info = await ctx.internal.roomInfo(roomId, userId).catch(() => undefined);
	if (!info || (info.power_level ?? 0) < 100) return adminStrictError;

	const link = ctx.db.getByMatrixRoom(roomId);
	if (!link) return "This Matrix room is not linked to any Discord channel.";

	await deleteWebhook(ctx, link.webhook_id);
	ctx.db.deleteChannel(link.discord_channel_id);
	return "Link removed.";
};

export const matrixLinkStatus = async (ctx: BridgeContext, roomId: string, userId: string): Promise<string> => {
	const link = ctx.db.getByMatrixRoom(roomId);
	if (!link) return "This Matrix room is not linked to any Discord channel. Use /mirror link on Discord to get started.";

	void userId;
	return `This room is linked to Discord channel ${link.discord_channel_id} (guild ${link.guild_id})${link.webhook_id ? " via webhook" : " via the bot"}.`;
};