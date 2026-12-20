import { createHash } from "node:crypto";

import { ActivityType, AttachmentBuilder, PermissionFlagsBits, WebhookClient, type Attachment, type GuildMember, type Message, type Presence, type TextChannel } from "discord.js";

import type { BridgeContext } from "./context.ts";
import type { InternalRoomInfo, MatrixPresenceState } from "./internal.ts";
import { ghostUserId, hashShort } from "./pairing.ts";

const ORIGIN_MARKER = "fr.wixonic.bridge.origin";
const maximumAttachmentBytes = 256 * 1024 * 1024;
const discordMessageLimit = 2000;

const escapeHtml = (value: string): string => value
	.replaceAll("&", "&amp;")
	.replaceAll("<", "&lt;")
	.replaceAll(">", "&gt;");

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

const downloadBytes = async (url: string): Promise<Buffer> => {
	const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
	if (!response.ok) throw new Error(`Discord download failed (${response.status}).`);
	return Buffer.from(await response.arrayBuffer());
};

// Discord's declared content type can be missing or inaccurate; the real
// type matters because the homeserver stores (and serves) the sniffed
// type, and thumbnail generation keys off it.
const sniffContentType = (bytes: Buffer, declared: string): string => {
	if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	if (bytes.length >= 6 && (bytes.toString("ascii", 0, 6) === "GIF87a" || bytes.toString("ascii", 0, 6) === "GIF89a")) return "image/gif";
	if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
	if (bytes.length >= 12 && bytes.toString("ascii", 4, 8) === "ftyp") return bytes.toString("ascii", 8, 12) === "avif" || bytes.toString("ascii", 8, 12) === "avis" ? "image/avif" : "video/mp4";
	if (bytes.length >= 4 && bytes.toString("ascii", 0, 4) === "OggS") return "audio/ogg";
	if (bytes.length >= 3 && bytes.toString("ascii", 0, 3) === "ID3") return "audio/mpeg";
	if (bytes.length >= 5 && bytes.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
	return declared;
};

// Discord author -> Matrix ghost. The avatar is downloaded once and cached by content hash so unchanged avatars are never re-uploaded.
export const ensureDiscordGhost = async (
	ctx: BridgeContext,
	discordUserId: string,
	displayName: string,
	avatarUrl: string | null
): Promise<string> => {
	// Never provision (let alone join to a room) a ghost for the bridge
	// bot itself: its Discord messages are relays, not user content.
	if (discordUserId === ctx.discord.user?.id) throw new Error("Refusing to create a Matrix ghost for the bridge bot itself.");

	const matrixUserId = ghostUserId(ctx, discordUserId);
	const cached = ctx.db.getGhost(discordUserId);

	if (!cached) {
		await ctx.internal.ensureGhost(discordUserId, displayName, null);
		ctx.db.upsertGhost({ discord_user_id: discordUserId, matrix_user_id: matrixUserId, display_name: displayName, avatar_hash: null, avatar_url: null });
	} else if (cached.display_name !== displayName) {
		await ctx.internal.ensureGhost(discordUserId, displayName, cached.avatar_url);
		ctx.db.upsertGhost({ discord_user_id: discordUserId, matrix_user_id: matrixUserId, display_name: displayName, avatar_hash: cached.avatar_hash, avatar_url: cached.avatar_url });
	}

	if (avatarUrl) {
		try {
			const bytes = await downloadBytes(avatarUrl);
			const hash = sha256(bytes);

			if (!cached || cached.avatar_hash !== hash) {
				const uploaded = await ctx.internal.uploadMedia(bytes, `avatar-${discordUserId}`, sniffContentType(bytes, "image/png"), matrixUserId).catch(async () => {
					// Avatar uploads may be detected with their real type by the server sniffing; fall back to a generic name.
					return ctx.internal.uploadMedia(bytes, `avatar-${discordUserId}.png`, "image/png", matrixUserId);
				});
				const contentUri = uploaded.contentUri;
				await ctx.internal.ensureGhost(discordUserId, displayName, contentUri);
				ctx.db.upsertGhost({ discord_user_id: discordUserId, matrix_user_id: matrixUserId, display_name: displayName, avatar_hash: hash, avatar_url: contentUri });
			}
		} catch (error) {
			ctx.logger.warn(`Could not sync avatar for ${discordUserId}:`, error);
		}
	}

	return matrixUserId;
};

// Discord presence -> Matrix presence for a ghost. Only ghosts that
// already exist are synced (presence updates for users that never
// messaged through the bridge are ignored); their presence is also
// refreshed whenever they post, and swept once at startup.
const discordPresenceToMatrix = (status: string): { presence: MatrixPresenceState; fallbackMessage: string | null } | undefined => {
	switch (status) {
		case "online": return { presence: "online", fallbackMessage: null };
		case "idle": return { presence: "unavailable", fallbackMessage: "Idle" };
		case "dnd": return { presence: "unavailable", fallbackMessage: "Do not disturb" };
		case "invisible":
		case "offline": return { presence: "offline", fallbackMessage: null };
		default: return undefined;
	}
};

export const syncDiscordPresence = async (ctx: BridgeContext, discordUserId: string, status: string | undefined, statusMessage?: string | null): Promise<void> => {
	if (!status || !ctx.db || !ctx.internal || discordUserId === ctx.discord?.user?.id) return;

	const mapped = discordPresenceToMatrix(status);
	if (!mapped || !ctx.db.getGhost(discordUserId)) return;

	await ctx.internal.setPresence(ghostUserId(ctx, discordUserId), mapped.presence, statusMessage ?? mapped.fallbackMessage)
		.catch((error) => ctx.logger.warn(`Could not sync Discord presence for ${discordUserId}:`, error));
};

export const syncDiscordPresenceFromPresence = async (ctx: BridgeContext, presence: Presence): Promise<void> => {
	const user = presence.user;
	if (!user || user.bot) return;

	const customStatus = presence.activities.find((activity) => activity.type === ActivityType.Custom)?.state?.trim();
	const activityName = presence.activities.find((activity) => activity.type !== ActivityType.Custom)?.name?.trim();
	await syncDiscordPresence(ctx, user.id, presence.status, customStatus || activityName || undefined);
};

interface FormattedText {
	body: string;
	formattedBody: string;
}

const formatDiscordText = (ctx: BridgeContext, message: Message): FormattedText => {
	const canPingEveryone = ((message.member as GuildMember | null)?.permissions?.has(PermissionFlagsBits.MentionEveryone) ?? false);
	let body = message.content;
	let html = escapeHtml(body);

	// User mentions -> Matrix mentions of the ghost user.
	body = body.replace(/<@!?(\d+)>/g, (whole, id: string) => {
		void whole;
		return ghostUserId(ctx, id);
	});
	html = html.replace(/&lt;@!?(\d+)&gt;/g, (_whole, id: string) => {
		const ghost = ghostUserId(ctx, id);
		return `<a href="https://matrix.to/#/${encodeURIComponent(ghost)}">${escapeHtml(ghost)}</a>`;
	});

	// Channel mentions -> plain #name when known.
	html = html.replace(/&lt;#(\d+)&gt;/g, (_whole, id: string) => {
		const channel = ctx.discord.client?.channels.cache.get(id) as { name?: string } | undefined;
		return channel?.name ? `#${escapeHtml(channel.name)}` : `#${id}`;
	});
	body = body.replace(/<#(\d+)>/g, (_whole, id: string) => {
		const channel = ctx.discord.client?.channels.cache.get(id) as { name?: string } | undefined;
		return channel?.name ? `#${channel.name}` : `#${id}`;
	});

	// Role mentions stay textual (no ping on Matrix).
	body = body.replace(/<@&(\d+)>/g, "@role");
	html = html.replace(/&lt;@&amp;(\d+)&gt;/g, "@role");

	// @everyone/@here: only kept as-is when the author may ping everyone,
	// otherwise neutralised so the mirror never grants extra pings.
	if (!canPingEveryone) {
		body = body.replaceAll("@everyone", "everyone").replaceAll("@here", "here");
		html = html.replaceAll("@everyone", "everyone").replaceAll("@here", "here");
	}

	// Custom emoji -> :name:
	body = body.replace(/<(a)?:(\w+):\d+>/g, ":$2:");
	html = html.replace(/&lt;(a)?:(\w+):\d+&gt;/g, ":$2:");

	return {
		body,
		formattedBody: html.replaceAll("\n", "<br>")
	};
};

const embedsToText = (message: Message): string => {
	const parts: string[] = [];

	for (const embed of message.embeds) {
		if (embed.title) parts.push(embed.title);
		if (embed.description) parts.push(embed.description);
		for (const field of embed.fields) parts.push(`${field.name} : ${field.value}`);
		if (embed.url && embed.title) parts.push(embed.url);
	}

	return parts.join("\n");
};

const attachmentEventContent = async (
	ctx: BridgeContext,
	ghostId: string,
	attachment: Attachment
): Promise<Record<string, unknown> | undefined> => {
	if (attachment.size > maximumAttachmentBytes) {
		ctx.logger.warn(`Attachment ${attachment.name} is too large (${attachment.size} bytes), skipping.`);
		return undefined;
	}

	let bytes: Buffer;
	try {
		bytes = await downloadBytes(attachment.url);
	} catch (error) {
		ctx.logger.warn(`Could not download ${attachment.name}:`, error);
		return undefined;
	}

	const declaredContentType = attachment.contentType ?? "application/octet-stream";
	const contentType = sniffContentType(bytes, declaredContentType);
	const uploaded = await ctx.internal.uploadMedia(bytes, attachment.name, contentType, ghostId).catch((error) => {
		ctx.logger.warn(`Media upload failed for ${attachment.name}:`, error);
		return undefined;
	});
	if (!uploaded) return undefined;

	// Trust the type the server actually stored (it re-sniffs the bytes);
	// a declared/stored mismatch breaks thumbnails and strict clients.
	const storedContentType = uploaded.contentType;
	const contentUri = uploaded.contentUri;

	const name = attachment.name;
	const info: Record<string, unknown> = {
		size: attachment.size,
		mimetype: storedContentType
	};
	if (attachment.width) info.w = attachment.width;
	if (attachment.height) info.h = attachment.height;

	if (storedContentType.startsWith("image/")) return { msgtype: "m.image", body: name, url: contentUri, info };
	if (storedContentType.startsWith("video/")) return { msgtype: "m.video", body: name, url: contentUri, info };
	if (storedContentType.startsWith("audio/")) {
		const content: Record<string, unknown> = { msgtype: "m.audio", body: name, url: contentUri, info };
		const durationMs = attachment.duration !== null && attachment.duration !== undefined ? Math.round(attachment.duration * 1000) : undefined;
		if (durationMs !== undefined) {
			info.duration = durationMs;
			content["org.matrix.msc1767.audio"] = { duration: durationMs };
			// Voice messages on Discord become voice messages on Matrix.
			content["org.matrix.msc3245.voice"] = { duration_ms: durationMs };
		}
		return content;
	}

	return { msgtype: "m.file", body: name, url: contentUri, info, filename: name };
};

export const discordMessageToMatrix = async (ctx: BridgeContext, message: Message): Promise<void> => {
	if (!message.guildId || !message.channel.isTextBased()) return;

	const link = ctx.db.getByDiscordChannel(message.channelId);
	if (!link) return;

	if (message.author.id === ctx.discord.user?.id) return;
	if (message.webhookId && link.webhook_id === message.webhookId) return;
	if (ctx.db.getByDiscordMessage(message.id)) return;

	const displayName = (message.member as GuildMember | null)?.displayName ?? message.author.globalName ?? message.author.username;
	const ghostId = await ensureDiscordGhost(ctx, message.author.id, displayName, message.author.displayAvatarURL({ extension: "png", size: 128 }));

	const authorPresence = (message.member as GuildMember | null)?.presence;
	if (authorPresence) await syncDiscordPresenceFromPresence(ctx, authorPresence);

	const formatted = formatDiscordText(ctx, message);
	const embedText = embedsToText(message);
	const textBody = [formatted.body.trim(), embedText.trim()].filter((part) => part !== "").join("\n");
	const textHtml = [formatted.formattedBody.trim(), escapeHtml(embedText).replaceAll("\n", "<br>")].filter((part) => part !== "").join("<br>");

	const replyTo = message.reference?.messageId ? ctx.db.getByDiscordMessage(message.reference.messageId) : undefined;
	const relatesTo = replyTo && replyTo.matrix_room_id === link.matrix_room_id
		? { "m.in_reply_to": { event_id: replyTo.matrix_event_id } }
		: undefined;

	let primaryEventId: string | undefined;

	if (textBody !== "" || message.attachments.size === 0) {
		const content: Record<string, unknown> = {
			msgtype: "m.text",
			body: textBody === "" ? "(empty message)" : textBody,
			[ORIGIN_MARKER]: "discord"
		};
		if (textHtml !== "") {
			content.format = "org.matrix.custom.html";
			content.formatted_body = textHtml;
		}
		if (relatesTo) content["m.relates_to"] = relatesTo;

		primaryEventId = await ctx.internal.sendMessage(link.matrix_room_id, ghostId, content, `dc_${message.id}`);
		ctx.db.rememberMessage({
			discord_message_id: message.id,
			matrix_event_id: primaryEventId,
			discord_channel_id: message.channelId,
			matrix_room_id: link.matrix_room_id,
			origin: "discord"
		});
	}

	for (const attachment of message.attachments.values()) {
		const content = await attachmentEventContent(ctx, ghostId, attachment);
		if (!content) continue;
		content[ORIGIN_MARKER] = "discord";
		if (relatesTo && !primaryEventId) content["m.relates_to"] = relatesTo;

		const eventId = await ctx.internal.sendMessage(link.matrix_room_id, ghostId, content, `dc_att_${hashShort(`${message.id}:${attachment.id}`)}`);
		if (!primaryEventId) {
			primaryEventId = eventId;
			ctx.db.rememberMessage({
				discord_message_id: message.id,
				matrix_event_id: eventId,
				discord_channel_id: message.channelId,
				matrix_room_id: link.matrix_room_id,
				origin: "discord"
			});
		}
	}
};

export const discordEditToMatrix = async (ctx: BridgeContext, message: Message): Promise<void> => {
	if (!message.channel.isTextBased()) return;

	const link = ctx.db.getByDiscordChannel(message.channelId);
	if (!link) return;

	const original = ctx.db.getByDiscordMessage(message.id);
	if (!original || !message.author) return;
	// The bot's own relayed messages are never mirrored back (and must
	// never get a @_discord_<bot id> ghost created or joined).
	if (message.author.id === ctx.discord.user?.id) return;

	const formatted = formatDiscordText(ctx, message);
	const embedText = embedsToText(message);
	const newBody = [formatted.body.trim(), embedText.trim()].filter((part) => part !== "").join("\n");

	const displayName = (message.member as GuildMember | null)?.displayName ?? message.author.globalName ?? message.author.username;
	const ghostId = await ensureDiscordGhost(ctx, message.author.id, displayName, message.author.displayAvatarURL({ extension: "png", size: 128 }));

	const newContent: Record<string, unknown> = { msgtype: "m.text", body: newBody === "" ? "(empty message)" : newBody };
	if (formatted.formattedBody !== "") {
		newContent.format = "org.matrix.custom.html";
		newContent.formatted_body = formatted.formattedBody;
	}

	await ctx.internal.sendMessage(link.matrix_room_id, ghostId, {
		msgtype: "m.text",
		body: `* ${newContent.body as string}`,
		[ORIGIN_MARKER]: "discord",
		"m.new_content": newContent,
		"m.relates_to": { rel_type: "m.replace", event_id: original.matrix_event_id }
	}, `dc_edit_${message.id}_${message.editedTimestamp ?? Date.now()}`);
};

export const discordDeleteToMatrix = async (ctx: BridgeContext, messageId: string, channelId: string): Promise<void> => {
	const original = ctx.db.getByDiscordMessage(messageId);
	if (!original || original.discord_channel_id !== channelId) return;

	await ctx.internal.redact(original.matrix_room_id, original.matrix_event_id, ctx.config.systemUserId, `dc_del_${messageId}`, "Deleted on Discord")
		.catch((error) => ctx.logger.warn(`Could not redact message ${messageId}:`, error));
	ctx.db.deleteMessage(messageId);
};

export const syncPinsToMatrix = async (ctx: BridgeContext, channel: TextChannel): Promise<void> => {
	const link = ctx.db.getByDiscordChannel(channel.id);
	if (!link) return;

	try {
		const pinned = await channel.messages.fetchPinned();
		const eventIds: string[] = [];

		for (const pinnedMessage of pinned.values()) {
			const mapped = ctx.db.getByDiscordMessage(pinnedMessage.id);
			if (mapped) eventIds.push(mapped.matrix_event_id);
		}

		await ctx.internal.setState(link.matrix_room_id, "m.room.pinned_events", "", ctx.config.systemUserId, { pinned: eventIds });
	} catch (error) {
		ctx.logger.warn(`Pin sync failed for #${channel.name}:`, error);
	}
};

export const backfillChannel = async (ctx: BridgeContext, channel: TextChannel, limit: number): Promise<number> => {
	const link = ctx.db.getByDiscordChannel(channel.id);
	if (!link) return 0;

	const collected: Message[] = [];
	let before = link.backfill_cursor ?? undefined;

	while (collected.length < limit) {
		const batchSize = Math.min(100, limit - collected.length);
		const batch = await channel.messages.fetch({ limit: batchSize, ...(before ? { before } : {}) });
		if (batch.size === 0) break;
		collected.push(...batch.values());
		before = batch.last()?.id;
		if (batch.size < batchSize) break;
	}

	// Oldest first so the Matrix timeline stays chronological.
	collected.sort((left, right) => Number(BigInt(left.id) - BigInt(right.id)));

	let mirrored = 0;
	for (const message of collected) {
		if (ctx.db.getByDiscordMessage(message.id)) continue;
		await discordMessageToMatrix(ctx, message).catch((error) => ctx.logger.warn(`Backfill of message ${message.id} failed:`, error));
		if (ctx.db.getByDiscordMessage(message.id)) mirrored++;
	}

	if (collected.length > 0) ctx.db.setBackfillCursor(channel.id, collected[0]?.id ?? null);
	return mirrored;
};

// --- Matrix -> Discord ---------------------------------------------------

const profileCache = new Map<string, { displayName: string; avatarUrl: string | undefined; expiresAt: number }>();
const roomInfoCache = new Map<string, { info: InternalRoomInfo; expiresAt: number }>();

const getRoomInfo = async (ctx: BridgeContext, roomId: string): Promise<InternalRoomInfo> => {
	const cached = roomInfoCache.get(roomId);
	if (cached && cached.expiresAt > Date.now()) return cached.info;

	const info = await ctx.internal.roomInfo(roomId);
	roomInfoCache.set(roomId, { info, expiresAt: Date.now() + 60_000 });
	return info;
};

const getSenderProfile = async (ctx: BridgeContext, userId: string): Promise<{ displayName: string; avatarUrl: string | undefined }> => {
	const cached = profileCache.get(userId);
	if (cached && cached.expiresAt > Date.now()) return cached;

	let displayName = userId;
	let avatarUrl: string | undefined;

	try {
		const profile = await ctx.matrix.fetchProfile(userId);
		if (profile.displayname) displayName = profile.displayname;

		if (profile.avatar_url) {
			// Prefer a public URL Discord can fetch itself: the legacy
			// media download route needs no token. Data URIs are rejected
			// or ignored by webhook avatar handling in practice, which
			// left webhook messages with the default Discord avatar.
			const match = /^mxc:\/\/([^/]+)\/(.+)$/.exec(profile.avatar_url);
			const isLocalHomeserver = ctx.config.homeserverUrl.includes("localhost") || ctx.config.homeserverUrl.includes("127.0.0.1");

			if (match && !isLocalHomeserver) {
				avatarUrl = `${ctx.config.homeserverUrl}/_matrix/media/v3/download/${encodeURIComponent(match[1] ?? "")}/${encodeURIComponent(match[2] ?? "")}`;
			} else {
				const { bytes, contentType } = await ctx.matrix.downloadMedia(profile.avatar_url);
				if (bytes.length <= 256 * 1024) avatarUrl = `data:${contentType};base64,${bytes.toString("base64")}`;
			}
		}
	} catch {
		// Fall back to the raw user id as display name.
	}

	const value = { displayName, avatarUrl, expiresAt: Date.now() + 5 * 60_000 };
	profileCache.set(userId, value);
	return value;
};

const chunkText = (text: string): string[] => {
	if (text.length <= discordMessageLimit) return [text];

	const chunks: string[] = [];
	let rest = text;
	while (rest.length > discordMessageLimit) {
		let cut = rest.lastIndexOf("\n", discordMessageLimit);
		if (cut < discordMessageLimit / 2) cut = rest.lastIndexOf(" ", discordMessageLimit);
		if (cut < 1) cut = discordMessageLimit;
		chunks.push(rest.slice(0, cut));
		rest = rest.slice(cut).trimStart();
	}
	if (rest !== "") chunks.push(rest);
	return chunks;
};

const canPingRoom = async (ctx: BridgeContext, roomId: string, userId: string): Promise<boolean> => {
	try {
		const info = await ctx.internal.roomInfo(roomId, userId);
		return (info.power_level ?? 0) >= 50;
	} catch {
		return false;
	}
};

const matrixFileAttachment = async (ctx: BridgeContext, content: Record<string, any>): Promise<{ bytes: Buffer; name: string; contentType: string } | undefined> => {
	const url = typeof content.url === "string" ? content.url : undefined;
	if (!url) return undefined;

	try {
		const { bytes, contentType } = await ctx.matrix.downloadMedia(url);
		const declared = typeof content.info?.mimetype === "string" && content.info.mimetype !== "" ? content.info.mimetype : contentType;
		const resolvedType = sniffContentType(bytes, declared);
		let name = typeof content.body === "string" && content.body !== "" ? content.body : "file";
		// Discord infers the type from the filename extension (Buffer
		// uploads carry no content type), so guarantee a matching one.
		if (!/\.[a-z0-9]{2,5}$/i.test(name)) {
			const extensionByType: Record<string, string> = {
				"image/png": "png",
				"image/jpeg": "jpg",
				"image/gif": "gif",
				"image/webp": "webp",
				"image/avif": "avif",
				"image/svg+xml": "svg",
				"video/mp4": "mp4",
				"video/webm": "webm",
				"audio/ogg": "ogg",
				"audio/mpeg": "mp3",
				"audio/wav": "wav",
				"application/pdf": "pdf"
			};
			const extension = extensionByType[resolvedType];
			if (extension) name = `${name}.${extension}`;
		}
		return { bytes, name, contentType: resolvedType };
	} catch (error) {
		ctx.logger.warn("Matrix media download failed:", error);
		return undefined;
	}
};

export const matrixMessageToDiscord = async (
	ctx: BridgeContext,
	roomId: string,
	event: { event_id: string; sender: string; content: Record<string, any> }
): Promise<void> => {
	const link = ctx.db.getByMatrixRoom(roomId);
	if (!link || !ctx.discord.client) return;

	// Already relayed (e.g. replayed by an initial /sync after a token
	// reset): never send the same Matrix event to Discord twice.
	if (ctx.db.getByMatrixEvent(event.event_id)) return;

	const channel = await ctx.discord.client.channels.fetch(link.discord_channel_id).catch(() => undefined);
	if (!channel || !channel.isTextBased()) return;

	const textChannel = channel as TextChannel;
	const content = event.content;
	const senderId = event.sender;
	const profile = await getSenderProfile(ctx, senderId);

	// Replies go through the bot so Discord threads the message correctly.
	const replyReference = typeof content["m.relates_to"]?.["m.in_reply_to"]?.event_id === "string"
		? ctx.db.getByMatrixEvent(content["m.relates_to"]["m.in_reply_to"].event_id)
		: undefined;

	const file = ["m.file", "m.image", "m.video", "m.audio"].includes(content.msgtype) ? await matrixFileAttachment(ctx, content) : undefined;
	const rawBody = typeof content.body === "string" ? content.body : "";
	// For media events the body is the filename, not a caption: only send
	// it as text when it differs from the attachment name.
	const caption = file && rawBody === file.name ? "" : rawBody;
	const chunks = chunkText(caption === "" && file ? "" : caption);
	const bodies = chunks.length > 0 ? chunks : [""];

	// Fresh AttachmentBuilder per attempt: builders carry the explicit
	// name + content type Discord needs to render images inline, and a
	// builder should not be reused after a failed send.
	const makeFile = (): AttachmentBuilder | undefined => file ? new AttachmentBuilder(file.bytes, { name: file.name }) : undefined;

	const sendViaBot = async (text: string, withFile: boolean) => {
		return textChannel.send({
			content: text === "" ? undefined : `**${profile.displayName}** : ${text}`,
			files: withFile ? [makeFile()].filter((entry): entry is AttachmentBuilder => entry !== undefined) : undefined,
			...(replyReference ? { reply: { messageReference: replyReference.discord_message_id } } : {}),
			allowedMentions: { parse: [] }
		});
	};

	let sentId: string | undefined;

	if (link.webhook_id && link.webhook_token && !replyReference) {
		const webhook = new WebhookClient({ id: link.webhook_id, token: link.webhook_token });
		const allowRoomPing = rawBody.includes("@room") && await canPingRoom(ctx, roomId, senderId);

		for (let index = 0; index < bodies.length; index++) {
			const text = bodies[index] ?? "";
			try {
				const sent = await webhook.send({
					content: text,
					username: profile.displayName.slice(0, 80),
					avatarURL: profile.avatarUrl,
					files: index === 0 ? [makeFile()].filter((entry): entry is AttachmentBuilder => entry !== undefined) : undefined,
					allowedMentions: { parse: allowRoomPing ? ["users", "roles"] : ["users"] }
				});
				if (!sentId) sentId = sent.id;
			} catch (error) {
				ctx.logger.warn("Webhook send failed, falling back to the bot:", error);
				const sent = await sendViaBot(text, index === 0);
				if (!sentId) sentId = sent.id;
			}
		}
	} else {
		for (let index = 0; index < bodies.length; index++) {
			const sent = await sendViaBot(bodies[index] ?? "", index === 0);
			if (!sentId) sentId = sent.id;
		}
	}

	if (sentId) {
		ctx.db.rememberMessage({
			discord_message_id: sentId,
			matrix_event_id: event.event_id,
			discord_channel_id: link.discord_channel_id,
			matrix_room_id: roomId,
			origin: "matrix"
		});
	}
};

export const matrixEditToDiscord = async (
	ctx: BridgeContext,
	roomId: string,
	event: { event_id: string; sender: string; content: Record<string, any> }
): Promise<void> => {
	const link = ctx.db.getByMatrixRoom(roomId);
	if (!link || !ctx.discord.client) return;

	const originalEventId = event.content["m.relates_to"]?.event_id;
	if (typeof originalEventId !== "string") return;

	const mapped = ctx.db.getByMatrixEvent(originalEventId);
	if (!mapped) return;

	const newBody = typeof event.content["m.new_content"]?.body === "string" ? chunkText(event.content["m.new_content"].body).join("\n") : "";
	const channel = await ctx.discord.client.channels.fetch(link.discord_channel_id).catch(() => undefined);
	if (!channel || !channel.isTextBased()) return;

	const text = newBody.slice(0, discordMessageLimit);

	try {
		if (link.webhook_id && link.webhook_token && mapped.origin === "matrix") {
			const webhook = new WebhookClient({ id: link.webhook_id, token: link.webhook_token });
			await webhook.editMessage(mapped.discord_message_id, { content: text, allowedMentions: { parse: ["users"] } });
			return;
		}

		const message = await (channel as TextChannel).messages.fetch(mapped.discord_message_id);
		if (message.author.id === ctx.discord.user?.id) {
			const profile = await getSenderProfile(ctx, event.sender);
			await message.edit(`**${profile.displayName}** : ${text}`);
		}
	} catch (error) {
		ctx.logger.warn(`Matrix -> Discord edit failed for ${mapped.discord_message_id}:`, error);
	}
};

export const matrixPinsToDiscord = async (ctx: BridgeContext, roomId: string, pinnedEventIds: string[]): Promise<void> => {
	const link = ctx.db.getByMatrixRoom(roomId);
	if (!link || !ctx.discord.client) return;

	const channel = await ctx.discord.client.channels.fetch(link.discord_channel_id).catch(() => undefined);
	if (!channel || !channel.isTextBased()) return;

	for (const eventId of pinnedEventIds) {
		const mapped = ctx.db.getByMatrixEvent(eventId);
		if (!mapped) continue;

		try {
			const message = await (channel as TextChannel).messages.fetch(mapped.discord_message_id);
			await message.pin().catch(() => undefined);
		} catch {
			// Message may have been deleted on Discord; nothing to pin.
		}
	}
};

export const syncMatrixMetadataToDiscord = async (ctx: BridgeContext, roomId: string, type: string, content: Record<string, any>): Promise<void> => {
	const link = ctx.db.getByMatrixRoom(roomId);
	if (!link || link.sync_metadata !== 1 || !ctx.discord.client) return;

	const channel = await ctx.discord.client.channels.fetch(link.discord_channel_id).catch(() => undefined);
	if (!channel || !channel.isTextBased()) return;

	try {
		const textChannel = channel as TextChannel;
		if (type === "m.room.name" && typeof content.name === "string") {
			const name = content.name.replace(/^#+/, "").toLowerCase().replace(/\s+/g, "-").slice(0, 100);
			if (name !== "" && textChannel.name !== name) await textChannel.setName(name, "Synced from Matrix (FLow)");
		}
		if (type === "m.room.topic" && typeof content.topic === "string" && textChannel.topic !== content.topic) {
			await textChannel.setTopic(content.topic.slice(0, 1024), "Synced from Matrix (FLow)");
		}
	} catch (error) {
		ctx.logger.warn("Matrix -> Discord metadata sync failed:", error);
	}
};

export const syncDiscordMetadataToMatrix = async (ctx: BridgeContext, channel: TextChannel): Promise<void> => {
	const link = ctx.db.getByDiscordChannel(channel.id);
	if (!link || link.sync_metadata !== 1) return;

	try {
		await ctx.internal.setState(link.matrix_room_id, "m.room.name", "", ctx.config.systemUserId, { name: channel.name });
		if (channel.topic) await ctx.internal.setState(link.matrix_room_id, "m.room.topic", "", ctx.config.systemUserId, { topic: channel.topic });
	} catch (error) {
		ctx.logger.warn("Discord -> Matrix metadata sync failed:", error);
	}
};

export { getRoomInfo };