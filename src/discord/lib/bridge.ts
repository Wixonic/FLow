import { createHash } from "node:crypto";

import { ActivityType, AttachmentBuilder, PermissionFlagsBits, WebhookClient, type Attachment, type GuildMember, type Message, type Presence, type TextChannel } from "discord.js";

import { bridgeConfiguration } from "../config.ts";
import type { BridgeContext } from "./context.ts";
import type { MatrixMessageDelivery } from "./database.ts";
import type { FlowPresenceStatus, InternalRoomInfo, MatrixPresenceState } from "./internal.ts";
import { ghostUserId, hashShort } from "./pairing.ts";
import { RemoteMedia } from "./remote-media.ts";

const ORIGIN_MARKER = "fr.wixonic.bridge.origin";

const escapeHtml = (value: string): string => value
	.replaceAll("&", "&amp;")
	.replaceAll("<", "&lt;")
	.replaceAll(">", "&gt;")
	.replaceAll('"', "&quot;")
	.replaceAll("'", "&#39;");

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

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

const extensionByContentType: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/gif": "gif",
	"image/webp": "webp",
	"image/avif": "avif",
	"video/mp4": "mp4",
	"video/webm": "webm",
	"video/quicktime": "mov",
	"audio/ogg": "ogg",
	"audio/mpeg": "mp3",
	"audio/mp4": "m4a",
	"application/pdf": "pdf"
};

// Animated avatars must be fetched as GIF: forcing png strips the
// animation client-side (Discord serves a single static frame then).
const discordAvatarUrl = (user: Message["author"]): string =>
	user.displayAvatarURL({ extension: user.avatar?.startsWith("a_") ? "gif" : "png", size: 128 });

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
			const bytes = await RemoteMedia.download(avatarUrl, bridgeConfiguration.maximumDiscordAvatarBytes);
			const hash = sha256(bytes);

			if (!cached || cached.avatar_hash !== hash) {
				const contentType = sniffContentType(bytes, "image/png");
				const extension = extensionByContentType[contentType];
				const filename = extension ? `avatar-${discordUserId}.${extension}` : `avatar-${discordUserId}`;
				const uploaded = await ctx.internal.uploadMedia(bytes, filename, contentType, matrixUserId).catch(async () => {
					// Avatar uploads may be detected with their real type by the server sniffing; retry once.
					return ctx.internal.uploadMedia(bytes, filename, contentType, matrixUserId);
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
// refreshed whenever they post, and swept once at startup. Idle and
// DND share the Matrix `unavailable` state, so `flowStatus` carries
// the distinction FLow clients render.
const discordPresenceToMatrix = (status: string): { presence: MatrixPresenceState; flowStatus: FlowPresenceStatus | null; fallbackMessage: string | null } | undefined => {
	switch (status) {
		case "online": return { presence: "online", flowStatus: "online", fallbackMessage: null };
		case "idle": return { presence: "unavailable", flowStatus: "idle", fallbackMessage: "Idle" };
		case "dnd": return { presence: "unavailable", flowStatus: "dnd", fallbackMessage: "Do not disturb" };
		case "invisible":
		case "offline": return { presence: "offline", flowStatus: null, fallbackMessage: null };
		default: return undefined;
	}
};

export const syncDiscordPresence = async (ctx: BridgeContext, discordUserId: string, status: string | undefined, statusMessage?: string | null): Promise<void> => {
	if (!status || !ctx.db || !ctx.internal || discordUserId === ctx.discord?.user?.id) return;

	const mapped = discordPresenceToMatrix(status);
	if (!mapped || !ctx.db.getGhost(discordUserId)) return;

	await ctx.internal.setPresence(ghostUserId(ctx, discordUserId), mapped.presence, statusMessage ?? mapped.fallbackMessage, mapped.flowStatus)
		.catch((error) => ctx.logger.warn(`Could not sync Discord presence for ${discordUserId}:`, error));
};

export const syncDiscordPresenceFromPresence = async (ctx: BridgeContext, presence: Presence): Promise<void> => {
	const user = presence.user;
	if (!user || user.bot) return;

	const customStatus = presence.activities.find((activity) => activity.type === ActivityType.Custom)?.state?.trim();
	const activityName = presence.activities.find((activity) => activity.type !== ActivityType.Custom)?.name?.trim();
	await syncDiscordPresence(ctx, user.id, presence.status, customStatus || activityName || undefined);
};

// Discord typing -> Matrix m.typing for an existing ghost. Typing alone
// must never provision a ghost or join it to a room, so unknown ghosts
// are ignored (least surprise, same rule as presence above). The
// internal API also rejects typing for ghosts not joined to the room.
export const syncDiscordTyping = async (ctx: BridgeContext, discordUserId: string, channelId: string): Promise<void> => {
	if (!ctx.db || !ctx.internal || discordUserId === ctx.discord?.user?.id) return;

	const link = ctx.db.getByDiscordChannel(channelId);
	if (!link || !ctx.db.getGhost(discordUserId)) return;

	await ctx.internal.setTyping(link.matrix_room_id, ghostUserId(ctx, discordUserId), true, 30_000)
		.catch((error) => ctx.logger.debug(`Could not sync Discord typing for ${discordUserId}:`, error));
};

const clearDiscordTyping = async (ctx: BridgeContext, roomId: string, ghostId: string): Promise<void> => {
	await ctx.internal.setTyping(roomId, ghostId, false)
		.catch((error) => ctx.logger.debug(`Could not clear typing for ${ghostId}:`, error));
};

interface FormattedText {
	body: string;
	formattedBody: string;
	mentionedUserIds: string[];
	mentionsRoom: boolean;
}

// Matrix has no native markdown: clients send the plain body plus an
// optional formatted_body HTML part (org.matrix.custom.html). Convert
// Discord markdown to that HTML subset (FLow Web renders the plain
// body with its own mini-markdown, Element and other clients render
// the HTML). Code spans/blocks and links are stashed first so their
// contents are never reinterpreted as emphasis.
const discordMarkdownToHtml = (html: string): string => {
	const stashes: string[] = [];
	const stash = (value: string): string => {
		stashes.push(value);
		return `@@FLOWHTML${stashes.length - 1}@@`;
	};

	let work = html
		.replace(/```(\w*)\n?([\s\S]*?)```/g, (_whole, language: string, code: string) => stash(`<pre><code class="language-${escapeHtml(language)}">${code.replace(/^\n/, "").replace(/\n$/, "")}</code></pre>`))
		.replace(/`([^`\n]+)`/g, (_whole, code: string) => stash(`<code>${code}</code>`))
		.replace(/\[([^\]]+)\]\((?:&lt;(https?:\/\/[^\s]+?)&gt;|(https?:\/\/(?:[^\s()]|\([^\s()]*\])+))\)/g, (_whole, label: string, angle_url: string | undefined, plain_url: string | undefined) => stash(`<a${angle_url ? ' data-angle-destination="1"' : ""} href="${escapeHtml((angle_url ?? plain_url ?? "").replaceAll("&amp;", "&"))}">${label}</a>`))
		.replace(/\*\*\*([^*]+)\*\*\*/g, "<strong><em>$1</em></strong>")
		.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
		.replace(/__([^_]+)__/g, "<u>$1</u>")
		.replace(/~~([^~]+)~~/g, "<del>$1</del>")
		.replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
		.replace(/\b_([^_\n]+)_\b/g, "<em>$1</em>")
		.replace(/\|\|([^|]+)\|\|/g, "<span data-mx-spoiler>$1</span>");

	const lines = work.split("\n");
	const out: string[] = [];
	let quote: string[] = [];
	let listItems: string[] = [];
	let listTag = "";

	const flushQuote = (): void => {
		if (quote.length === 0) return;
		out.push(`<blockquote>${quote.join("<br>")}</blockquote>`);
		quote = [];
	};

	const flushList = (): void => {
		if (listItems.length === 0) return;
		out.push(`<${listTag}>${listItems.map((item) => `<li>${item}</li>`).join("")}</${listTag}>`);
		listItems = [];
		listTag = "";
	};

	for (const line of lines) {
		if (line.startsWith("&gt;")) {
			flushList();
			quote.push(line.replace(/^&gt; ?/, ""));
			continue;
		}
		flushQuote();

		if (line.startsWith("-#")) {
			flushList();
			out.push(`<div class="footnote">${line.slice(2).trim()}</div>`);
			continue;
		}

		const heading = /^(#{1,6})\s+(.*)$/.exec(line);
		if (heading) {
			flushList();
			const level = heading[1]?.length ?? 1;
			out.push(`<h${level}>${heading[2] ?? ""}</h${level}>`);
			continue;
		}

		const item = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
		if (item) {
			const tag = /^\s*\d+\./.test(line) ? "ol" : "ul";
			if (listTag !== "" && listTag !== tag) flushList();
			listTag = tag;
			listItems.push(item[1] ?? "");
			continue;
		}

		flushList();
		out.push(line);
	}
	flushQuote();
	flushList();

	return out.join("\n").replace(/@@FLOWHTML(\d+)@@/g, (whole, index: string) => stashes[Number(index)] ?? whole);
};

const formatDiscordText = (ctx: BridgeContext, message: Message): FormattedText => {
	const canPingEveryone = ((message.member as GuildMember | null)?.permissions?.has(PermissionFlagsBits.MentionEveryone) ?? false);
	let body = message.content;
	let html = escapeHtml(body);

	// User mentions -> Matrix mentions of the ghost user or system bot.
	body = body.replace(/<@!?(\d+)>/g, (whole, id: string) => {
		void whole;
		return id === ctx.discord.user?.id ? ctx.config.systemUserId : ghostUserId(ctx, id);
	});
	html = html.replace(/&lt;@!?(\d+)&gt;/g, (_whole, id: string) => {
		const targetId = id === ctx.discord.user?.id ? ctx.config.systemUserId : ghostUserId(ctx, id);
		return `<a href="https://matrix.to/#/${encodeURIComponent(targetId)}">${escapeHtml(targetId)}</a>`;
	});

	// Channel mentions -> #name, linked to the Matrix room this
	// channel is bridged to (matrix.to) or, when unlinked, to the
	// Discord channel itself.
	html = html.replace(/&lt;#(\d+)&gt;/g, (_whole, id: string) => {
		const channel = ctx.discord.client?.channels.cache.get(id) as { name?: string } | undefined;
		if (!channel?.name) return `#${id}`;

		const bridgedRoomId = ctx.db.getByDiscordChannel(id)?.matrix_room_id;
		const href = bridgedRoomId
			? `https://matrix.to/#/${encodeURIComponent(bridgedRoomId)}`
			: message.guildId
				? `https://discord.com/channels/${message.guildId}/${id}`
				: undefined;

		return href ? `<a href="${href}">#${escapeHtml(channel.name)}</a>` : `#${escapeHtml(channel.name)}`;
	});
	body = body.replace(/<#(\d+)>/g, (_whole, id: string) => {
		const channel = ctx.discord.client?.channels.cache.get(id) as { name?: string } | undefined;
		return channel?.name ? `#${channel.name}` : `#${id}`;
	});

	// Role mentions stay textual (no ping on Matrix), with the real
	// role name when the guild cache knows it.
	const roleName = (id: string): string => {
		const guild = message.guildId ? ctx.discord.client?.guilds.cache.get(message.guildId) : undefined;
		return (guild as { roles?: { cache: Map<string, { name?: string }> } } | undefined)?.roles?.cache.get(id)?.name ?? "role";
	};
	body = body.replace(/<@&(\d+)>/g, (_whole, id: string) => `@${roleName(id)}`);
	html = html.replace(/&lt;@&amp;(\d+)&gt;/g, (_whole, id: string) => `@${escapeHtml(roleName(id))}`);

	// @everyone/@here: only kept as-is when the author may ping everyone,
	// otherwise neutralised so the mirror never grants extra pings.
	if (!canPingEveryone) {
		body = body.replaceAll("@everyone", "everyone").replaceAll("@here", "here");
		html = html.replaceAll("@everyone", "everyone").replaceAll("@here", "here");
	}

	// Custom emoji -> :name:
	body = body.replace(/<(a)?:(\w+):\d+>/g, ":$2:");
	html = html.replace(/&lt;(a)?:(\w+):\d+&gt;/g, ":$2:");

	const mentionedUserIds = [...message.mentions.users.keys()]
		.filter((id) => id !== message.author.id)
		.map((id) => (id === ctx.discord.user?.id ? ctx.config.systemUserId : ghostUserId(ctx, id)));

	return {
		body,
		formattedBody: discordMarkdownToHtml(html).replaceAll("\n", "<br>"),
		mentionedUserIds,
		mentionsRoom: canPingEveryone && message.mentions.everyone
	};
};

const embedsToText = (message: Message, excludedIndexes: ReadonlySet<number> = new Set()): string => {
	const parts: string[] = [];

	message.embeds.forEach((embed, index) => {
		if (excludedIndexes.has(index)) return;
		if (embed.title) parts.push(embed.title);
		if (embed.description) parts.push(embed.description);
		for (const field of embed.fields) parts.push(`${field.name} : ${field.value}`);
		if (embed.url && embed.title) parts.push(embed.url);
	});

	return parts.join("\n");
};

interface EmbedMedia {
	url: string;
	width: number | null;
	height: number | null;
	title: string | null;
	// The chosen video source replaces a GIF (gifv/provider embed or a
	// .gif still): the client plays it looped/muted like a GIF.
	gifv: boolean;
}

const mediaUrlExtension = /\.(gif|png|jpe?g|webp|avif|mp4|webm|mov)(?:[?#].*)?$/i;

// GIF/media link unfurls (Klipy/Tenor/Giphy, direct image links) arrive
// as embeds, not attachments: without this they were flattened to the
// page URL and title as text and the actual GIF was lost. Only embeds
// whose main media is direct media are extracted, so ordinary link
// embeds (YouTube pages, articles, site icons) stay textual.
const extractEmbedMedia = (message: Message): { media: EmbedMedia[]; embedIndexes: Set<number>; pageUrls: Set<string> } => {
	const media: EmbedMedia[] = [];
	const embedIndexes = new Set<number>();
	const pageUrls = new Set<string>();
	const seen = new Set<string>();

	message.embeds.forEach((embed, index) => {
		const provider = embed.provider?.name ?? "";
		const isGifProvider = /tenor|giphy|klipy/i.test(provider);
		const video = embed.video?.url ? embed.video : null;
		const image = embed.image?.url ? embed.image : null;
		const thumbnail = embed.thumbnail?.url ? embed.thumbnail : null;

		const embedType = embed.data.type ?? "";
		let chosen: { url: string; width?: number; height?: number } | null = null;
		let gifv = false;
		// GIF providers serve the animation as a video file (often without
		// a media extension in the URL): prefer it over the .gif still.
		if (video && (isGifProvider || embedType === "gifv" || mediaUrlExtension.test(video.url))) {
			chosen = video;
			gifv = isGifProvider || embedType === "gifv" || (image !== null && /\.gif(?:[?#].*)?$/i.test(image.url));
		} else if (image && (embedType === "image" || embedType === "gifv" || isGifProvider)) {
			chosen = image;
		} else if (thumbnail && (embedType === "gifv" || isGifProvider) && mediaUrlExtension.test(thumbnail.url)) {
			chosen = thumbnail;
		}

		if (!chosen || seen.has(chosen.url)) return;

		seen.add(chosen.url);
		embedIndexes.add(index);
		if (embed.url) pageUrls.add(embed.url);
		media.push({ url: chosen.url, width: chosen.width ?? null, height: chosen.height ?? null, title: embed.title, gifv });
	});

	return { media, embedIndexes, pageUrls };
};

interface RemoteMediaSource {
	url: string;
	name: string;
	width?: number | null;
	height?: number | null;
	declaredContentType?: string | null;
	size?: number;
	durationMs?: number;
	gifv?: boolean;
}

const mediaEventContent = async (
	ctx: BridgeContext,
	ghostId: string,
	source: RemoteMediaSource
): Promise<Record<string, unknown> | undefined> => {
	if (source.size !== undefined && source.size > bridgeConfiguration.maximumAttachmentBytes) {
		ctx.logger.warn(`Media ${source.name} is too large (${source.size} bytes), skipping.`);
		return undefined;
	}

	let bytes: Buffer;
	try {
		bytes = await RemoteMedia.download(source.url, bridgeConfiguration.maximumAttachmentBytes);
	} catch (error) {
		ctx.logger.warn(`Could not download ${source.name}:`, error);
		return undefined;
	}

	const declaredContentType = source.declaredContentType ?? "application/octet-stream";
	const contentType = sniffContentType(bytes, declaredContentType);
	const uploaded = await ctx.internal.uploadMedia(bytes, source.name, contentType, ghostId).catch((error) => {
		ctx.logger.warn(`Media upload failed for ${source.name}:`, error);
		return undefined;
	});
	if (!uploaded) return undefined;

	// Trust the type the server actually stored (it re-sniffs the bytes);
	// a declared/stored mismatch breaks thumbnails and strict clients.
	const storedContentType = uploaded.contentType;
	const contentUri = uploaded.contentUri;

	// Keep the filename extension in sync with the stored type: clients
	// (and Discord on the way back) infer rendering from it.
	let name = source.name;
	const extension = extensionByContentType[storedContentType];
	if (extension) {
		name = /\.[a-z0-9]{2,5}$/i.test(name) ? name.replace(/\.[a-z0-9]{2,5}$/i, `.${extension}`) : `${name}.${extension}`;
	}

	const info: Record<string, unknown> = {
		size: bytes.length,
		mimetype: storedContentType
	};
	if (source.width) info.w = source.width;
	if (source.height) info.h = source.height;

	if (storedContentType.startsWith("image/")) return { msgtype: "m.image", body: name, url: contentUri, info };
	if (storedContentType.startsWith("video/")) {
		const content: Record<string, unknown> = { msgtype: "m.video", body: name, url: contentUri, info };
		if (source.gifv) content["fr.wixonic.flow.gifv"] = true;
		return content;
	}
	if (storedContentType.startsWith("audio/")) {
		const content: Record<string, unknown> = { msgtype: "m.audio", body: name, url: contentUri, info };
		if (source.durationMs !== undefined) {
			info.duration = source.durationMs;
			content["org.matrix.msc1767.audio"] = { duration: source.durationMs };
			// Voice messages on Discord become voice messages on Matrix.
			content["org.matrix.msc3245.voice"] = { duration_ms: source.durationMs };
		}
		return content;
	}

	return { msgtype: "m.file", body: name, url: contentUri, info, filename: name };
};

const attachmentEventContent = async (
	ctx: BridgeContext,
	ghostId: string,
	attachment: Attachment
): Promise<Record<string, unknown> | undefined> =>
	mediaEventContent(ctx, ghostId, {
		url: attachment.url,
		name: attachment.name,
		width: attachment.width,
		height: attachment.height,
		declaredContentType: attachment.contentType,
		size: attachment.size,
		durationMs: attachment.duration !== null && attachment.duration !== undefined ? Math.round(attachment.duration * 1000) : undefined
	});

const contentTypeByExtension: Record<string, string> = {
	gif: "image/gif",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	avif: "image/avif",
	mp4: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime"
};

const sanitizeMediaName = (value: string, fallback: string): string => {
	const cleaned = value.replace(/[\u0000-\u001f\u007f/\\?%*:|"<>]/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+|\.+$/g, "").slice(0, 80);
	return cleaned === "" ? fallback : cleaned;
};

const embedMediaEventContent = async (
	ctx: BridgeContext,
	ghostId: string,
	media: EmbedMedia
): Promise<Record<string, unknown> | undefined> => {
	let baseName = "media";
	let declaredContentType: string | null = null;
	try {
		const parsed = new URL(media.url);
		const file = decodeURIComponent(parsed.pathname.split("/").pop() ?? "");
		baseName = file.replace(/\.[a-z0-9]{2,5}$/i, "") || baseName;
		const extension = /\.(gif|png|jpe?g|webp|avif|mp4|webm|mov)$/i.exec(file)?.[1]?.toLowerCase();
		if (extension) declaredContentType = contentTypeByExtension[extension] ?? null;
	} catch {
		// Keep the generic name/type; sniffing still identifies the bytes.
	}

	return mediaEventContent(ctx, ghostId, {
		url: media.url,
		name: sanitizeMediaName(media.title ?? "", sanitizeMediaName(baseName, "media")),
		width: media.width,
		height: media.height,
		declaredContentType,
		gifv: media.gifv
	});
};

export const discordMessageToMatrix = async (ctx: BridgeContext, message: Message, options: { syncReadState?: boolean } = {}): Promise<void> => {
	if (!message.guildId || !message.channel.isTextBased()) return;

	const link = ctx.db.getByDiscordChannel(message.channelId);
	if (!link) return;

	if (message.author.id === ctx.discord.user?.id) return;
	// Webhooks (ours or third-party) are never mirrored: their author is
	// not a user, and relaying them would create/join a ghost in the room.
	if (message.webhookId) return;
	if (ctx.db.getByDiscordMessage(message.id)) return;

	const displayName = (message.member as GuildMember | null)?.displayName ?? message.author.globalName ?? message.author.username;
	const ghostId = await ensureDiscordGhost(ctx, message.author.id, displayName, discordAvatarUrl(message.author));

	const authorPresence = (message.member as GuildMember | null)?.presence;
	if (authorPresence) await syncDiscordPresenceFromPresence(ctx, authorPresence);

	const formatted = formatDiscordText(ctx, message);
	const embedMedia = extractEmbedMedia(message);
	const embedText = embedsToText(message, embedMedia.embedIndexes);
	const textBody = [formatted.body.trim(), embedText.trim()].filter((part) => part !== "").join("\n");
	const textHtml = [formatted.formattedBody.trim(), escapeHtml(embedText).replaceAll("\n", "<br>")].filter((part) => part !== "").join("<br>");
	// Unsuppressed variant, only used when every embed media failed to
	// download: the original page URL/title must not be lost then.
	const fallbackEmbedText = embedsToText(message);
	const fallbackTextBody = [formatted.body.trim(), fallbackEmbedText.trim()].filter((part) => part !== "").join("\n");
	const fallbackTextHtml = [formatted.formattedBody.trim(), escapeHtml(fallbackEmbedText).replaceAll("\n", "<br>")].filter((part) => part !== "").join("<br>");
	// A lone pasted GIF page URL is replaced by the GIF itself on
	// Discord; keep Matrix just as clean (no URL text above the GIF).
	const isEmbedPageOnly = embedMedia.media.length > 0 && embedMedia.pageUrls.has(formatted.body.trim());

	const replyTo = message.reference?.messageId ? ctx.db.getByDiscordMessage(message.reference.messageId) : undefined;
	const relatesTo = replyTo && replyTo.matrix_room_id === link.matrix_room_id
		? { "m.in_reply_to": { event_id: replyTo.matrix_event_id } }
		: undefined;

	let primaryEventId: string | undefined;
	let lastEventId: string | undefined;

	const rememberPrimary = (eventId: string): void => {
		if (primaryEventId) return;
		primaryEventId = eventId;
		ctx.db.rememberMessage({
			discord_message_id: message.id,
			matrix_event_id: eventId,
			discord_channel_id: message.channelId,
			matrix_room_id: link.matrix_room_id,
			origin: "discord"
		});
	};

	const sendTextEvent = async (bodyText: string, htmlText: string): Promise<void> => {
		const content: Record<string, unknown> = {
			msgtype: "m.text",
			body: bodyText === "" ? "(empty message)" : bodyText,
			[ORIGIN_MARKER]: "discord"
		};
		if (htmlText !== "") {
			content.format = "org.matrix.custom.html";
			content.formatted_body = htmlText;
		}
		if (relatesTo) content["m.relates_to"] = relatesTo;

		const mentions: Record<string, unknown> = {};
		if (formatted.mentionedUserIds.length > 0) mentions.user_ids = formatted.mentionedUserIds;
		if (formatted.mentionsRoom) mentions.room = true;
		if (Object.keys(mentions).length > 0) content["m.mentions"] = mentions;

		const eventId = await ctx.internal.sendMessage(link.matrix_room_id, ghostId, content, `dc_${message.id}`);
		lastEventId = eventId;
		rememberPrimary(eventId);
	};

	if (!isEmbedPageOnly && (textBody !== "" || (message.attachments.size === 0 && embedMedia.media.length === 0))) {
		await sendTextEvent(textBody, textHtml);
	}

	for (const attachment of message.attachments.values()) {
		try {
			const content = await attachmentEventContent(ctx, ghostId, attachment);
			if (!content) continue;
			content[ORIGIN_MARKER] = "discord";
			if (relatesTo && !primaryEventId) content["m.relates_to"] = relatesTo;

			const eventId = await ctx.internal.sendMessage(link.matrix_room_id, ghostId, content, `dc_att_${hashShort(`${message.id}:${attachment.id}`)}`);
			lastEventId = eventId;
			rememberPrimary(eventId);
		} catch (error) {
			ctx.logger.warn(`Could not relay attachment ${attachment.id} of Discord message ${message.id}:`, error);
		}
	}

	for (const media of embedMedia.media) {
		try {
			const content = await embedMediaEventContent(ctx, ghostId, media);
			if (!content) continue;
			content[ORIGIN_MARKER] = "discord";
			if (relatesTo && !primaryEventId) content["m.relates_to"] = relatesTo;

			const eventId = await ctx.internal.sendMessage(link.matrix_room_id, ghostId, content, `dc_emb_${hashShort(`${message.id}:${media.url}`)}`);
			lastEventId = eventId;
			rememberPrimary(eventId);
		} catch (error) {
			ctx.logger.warn(`Could not relay embed media of Discord message ${message.id}:`, error);
		}
	}

	if (!primaryEventId && fallbackTextBody !== "") await sendTextEvent(fallbackTextBody, fallbackTextHtml);

	// Writing on Discord implies the author read the room up to now:
	// stop their typing indicator and mark the room read for the ghost
	// up to the message just sent (the most reliable read signal a
	// bot-side bridge has -- Discord sends no read receipts to bots).
	// Backfill passes syncReadState: false so historical messages do
	// not churn receipts/typing.
	if (options.syncReadState !== false && lastEventId) {
		await clearDiscordTyping(ctx, link.matrix_room_id, ghostId);
		await ctx.internal.sendReceipt(link.matrix_room_id, ghostId, lastEventId)
			.catch((error) => ctx.logger.warn(`Could not mark room read for ${ghostId}:`, error));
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
	// Same for webhook-relayed messages (including our own webhook edits):
	// never create/join a @_discord_<webhook id> ghost for them.
	if (message.webhookId) return;

	const formatted = formatDiscordText(ctx, message);
	const embedText = embedsToText(message);
	const newBody = [formatted.body.trim(), embedText.trim()].filter((part) => part !== "").join("\n");

	const displayName = (message.member as GuildMember | null)?.displayName ?? message.author.globalName ?? message.author.username;
	const ghostId = await ensureDiscordGhost(ctx, message.author.id, displayName, discordAvatarUrl(message.author));

	const newContent: Record<string, unknown> = { msgtype: "m.text", body: newBody === "" ? "(empty message)" : newBody };
	if (formatted.formattedBody !== "") {
		newContent.format = "org.matrix.custom.html";
		newContent.formatted_body = formatted.formattedBody;
	}

	const mentions: Record<string, unknown> = {};
	if (formatted.mentionedUserIds.length > 0) mentions.user_ids = formatted.mentionedUserIds;
	if (formatted.mentionsRoom) mentions.room = true;
	if (Object.keys(mentions).length > 0) newContent["m.mentions"] = mentions;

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

	try {
		await ctx.internal.redact(original.matrix_room_id, original.matrix_event_id, ctx.config.systemUserId, `dc_del_${messageId}`, "Deleted on Discord");
	} catch (error) {
		ctx.logger.warn(`Could not redact message ${messageId}:`, error);
		return;
	}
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
	let failed = false;
	for (const message of collected) {
		if (ctx.db.getByDiscordMessage(message.id)) continue;
		await discordMessageToMatrix(ctx, message, { syncReadState: false }).catch((error) => {
			failed = true;
			ctx.logger.warn(`Backfill of message ${message.id} failed:`, error);
		});
		if (ctx.db.getByDiscordMessage(message.id)) mirrored++;
	}

	if (!failed && collected.length > 0) ctx.db.setBackfillCursor(channel.id, collected[0]?.id ?? null);
	return mirrored;
};

// --- Matrix -> Discord ---------------------------------------------------

const profileCache = new Map<string, { displayName: string; avatarUrl: string | undefined; expiresAt: number }>();
const roomInfoCache = new Map<string, { info: InternalRoomInfo; expiresAt: number }>();

const getRoomInfo = async (ctx: BridgeContext, roomId: string): Promise<InternalRoomInfo> => {
	const cached = roomInfoCache.get(roomId);
	if (cached && cached.expiresAt > Date.now()) return cached.info;

	const info = await ctx.internal.roomInfo(roomId);
	roomInfoCache.set(roomId, { info, expiresAt: Date.now() + bridgeConfiguration.roomInfoCacheMilliseconds });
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
				const { bytes, contentType } = await ctx.matrix.downloadMedia(profile.avatar_url, bridgeConfiguration.maximumMatrixAvatarBytes);
				avatarUrl = `data:${contentType};base64,${bytes.toString("base64")}`;
			}
		}
	} catch {
		// Fall back to the raw user id as display name.
	}

	const value = { displayName, avatarUrl, expiresAt: Date.now() + bridgeConfiguration.profileCacheMilliseconds };
	profileCache.set(userId, value);
	return value;
};

const chunkText = (text: string, maximumCharacters: number = bridgeConfiguration.maximumDiscordMessageCharacters): string[] => {
	if (!Number.isSafeInteger(maximumCharacters) || maximumCharacters < 2) throw new Error("The Discord message limit is too small.");
	if (text.length <= maximumCharacters) return [text];

	const chunks: string[] = [];
	let rest = text;
	while (rest.length > maximumCharacters) {
		let cut = rest.lastIndexOf("\n", maximumCharacters - 1);
		if (cut < maximumCharacters / 2) cut = rest.lastIndexOf(" ", maximumCharacters - 1);
		cut = cut < 1 ? maximumCharacters : cut + 1;
		if (cut < rest.length && /[\uD800-\uDBFF]/.test(rest[cut - 1] ?? "") && /[\uDC00-\uDFFF]/.test(rest[cut] ?? "")) cut--;
		chunks.push(rest.slice(0, cut));
		rest = rest.slice(cut);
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
		throw error;
	}
};

// --- Matrix text -> Discord markdown ---------------------------------------
// Matrix messages carry a plain body plus optional formatted_body HTML
// (Element/Web send the HTML, FLow Web sends plain markdown-ish text).
// Prefer the HTML when present and rebuild Discord markdown from it;
// otherwise rewrite the plain body: ghost MXIDs become real Discord
// mentions, other MXIDs lose their server part, and linked room ids /
// aliases become <#channel> mentions.

const decodeCodePoint = (code: number): string => Number.isSafeInteger(code) && code >= 0 && code <= 0x10FFFF && !(code >= 0xD800 && code <= 0xDFFF)
	? String.fromCodePoint(code)
	: "�";

const decodeHtmlEntities = (value: string): string => value
	.replace(/&#x([0-9a-fA-F]+);/g, (_whole, code: string) => decodeCodePoint(Number.parseInt(code, 16)))
	.replace(/&#(\d+);/g, (_whole, code: string) => decodeCodePoint(Number(code)))
	.replaceAll("&nbsp;", " ")
	.replaceAll("&quot;", '"')
	.replaceAll("&apos;", "'")
	.replaceAll("&#39;", "'")
	.replaceAll("&lt;", "<")
	.replaceAll("&gt;", ">")
	.replaceAll("&amp;", "&");

const stripHtmlTags = (value: string): string => value.replace(/<[^>]+>/g, "");

const matrixToTarget = (href: string): string | undefined => {
	const match = /^https:\/\/matrix\.to\/#\/(.+)$/.exec(href);
	if (!match) return undefined;

	const raw = match[1] ?? "";
	let decoded = raw;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		// Keep the raw target when it is not valid percent-encoding.
	}

	// Event permalinks append /$eventid after the room/user target.
	return decoded.split("/")[0] ?? decoded;
};

const channelForRoomTarget = async (ctx: BridgeContext, target: string): Promise<string | undefined> => {
	let roomId = target;
	if (target.startsWith("#")) {
		roomId = await ctx.matrix.resolveRoomAlias(target).catch(() => undefined) ?? "";
	}
	if (roomId === "") return undefined;
	return ctx.db.getByMatrixRoom(roomId)?.discord_channel_id;
};

const matrixUserToDiscord = (ctx: BridgeContext, userId: string): string => {
	if (userId === ctx.config.systemUserId && ctx.discord.user?.id) return `<@${ctx.discord.user.id}>`;

	const ghost = /^@_discord_(\d+):/.exec(userId);
	if (ghost) return `<@${ghost[1] ?? ""}>`;

	return userId;
};

const matrixHtmlToDiscord = async (ctx: BridgeContext, html: string): Promise<string> => {
	// Reply quotes are rendered by Discord itself (native reply or the
	// webhook quote built in matrixMessageToDiscord): drop the Matrix
	// <mx-reply> subtree instead of re-quoting the replied-to text.
	html = html.replace(/<mx-reply\b[^>]*>[\s\S]*?<\/mx-reply>/gi, "");
	// Resolve room aliases in matrix.to links up front (async lookup
	// cannot run inside a regex replacement).
	const aliasChannels = new Map<string, string | undefined>();
	for (const match of html.matchAll(/href="(https:\/\/matrix\.to\/#\/[^"]+)"/gi)) {
		const target = matrixToTarget(decodeHtmlEntities(match[1] ?? ""));
		if (target?.startsWith("#") && !aliasChannels.has(target)) {
			aliasChannels.set(target, await channelForRoomTarget(ctx, target));
		}
	}

	const stashes: string[] = [];
	const stash = (value: string): string => {
		stashes.push(value);
		return `@@FLOWHTML${stashes.length - 1}@@`;
	};

	let work = html
		.replace(/<pre[^>]*(?:class="[^"]*language-([A-Za-z0-9+-]+)[^"]*")?[^>]*>([\s\S]*?)<\/pre>/gi, (_whole, language: string | undefined, code: string) => stash("```" + (language ?? "") + "\n" + decodeHtmlEntities(stripHtmlTags(code)).replace(/\n$/, "") + "\n```"))
		.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_whole, code: string) => stash("`" + decodeHtmlEntities(stripHtmlTags(code)) + "`"));

	// FLow mention pills carry the target in data-user-id (no matrix.to
	// link to convert): turn them into real Discord mentions.
	work = work.replace(/<span\b[^>]*data-user-id="([^"]*)"[^>]*>[\s\S]*?<\/span>/gi, (_whole, rawUserId: string) =>
		stash(matrixUserToDiscord(ctx, decodeHtmlEntities(rawUserId))));

	work = work.replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_whole, rawHref: string, inner: string) => {
		const href = decodeHtmlEntities(rawHref);
		const text = decodeHtmlEntities(stripHtmlTags(inner)).trim();
		const target = matrixToTarget(href);

		if (target?.startsWith("@")) return stash(matrixUserToDiscord(ctx, target));
		if (target?.startsWith("!")) {
			const channelId = ctx.db.getByMatrixRoom(target)?.discord_channel_id;
			return stash(channelId ? `<#${channelId}>` : text || target);
		}
		if (target?.startsWith("#")) {
			const channelId = aliasChannels.get(target);
			return stash(channelId ? `<#${channelId}>` : text || target);
		}
		if (href.startsWith("mailto:")) return text || href.slice("mailto:".length);
		return text === "" || text === href ? href : `[${text}](${href})`;
	});

	work = work
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_whole, inner: string) => {
			const text = decodeHtmlEntities(stripHtmlTags(inner.replace(/<br\s*\/?>/gi, "\n")));
			return "\n" + text.split("\n").map((line) => `> ${line}`).join("\n") + "\n";
		})
		.replace(/<span[^>]*data-mx-spoiler[^>]*>([\s\S]*?)<\/span>/gi, "||$1||")
		.replace(/<\/(p|div|h[1-6]|ul|ol)>/gi, "\n\n")
		.replace(/<li[^>]*>/gi, "\n- ")
		.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, "**$2**")
		.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, "*$2*")
		.replace(/<u[^>]*>([\s\S]*?)<\/u>/gi, "__$1__")
		.replace(/<(del|s|strike)[^>]*>([\s\S]*?)<\/\1>/gi, "~~$2~~")
		.replace(/<[^>]+>/g, "");

	return decodeHtmlEntities(work)
		.replace(/@@FLOWHTML(\d+)@@/g, (whole, index: string) => stashes[Number(index)] ?? whole)
		.replace(/\n{3,}/g, "\n\n")
		.trim();
};

const matrixPlainToDiscord = async (ctx: BridgeContext, body: string): Promise<string> => {
	let text = body;

	// Linked rooms -> <#channel> (room ids synchronously, aliases via
	// the directory lookup). Unlinked targets keep their Matrix form.
	for (const match of text.matchAll(/(?<![\w/])!([\w+/=-]+:[\w.-]+)/g)) {
		const roomId = `!${match[1] ?? ""}`;
		const channelId = ctx.db.getByMatrixRoom(roomId)?.discord_channel_id;
		if (channelId) text = text.replaceAll(roomId, `<#${channelId}>`);
	}

	const aliases = new Set([...text.matchAll(/(?<![\w./-])#([\w.-]+:[\w.-]+)/g)].map((match) => `#${match[1] ?? ""}`));
	for (const alias of aliases) {
		const channelId = await channelForRoomTarget(ctx, alias);
		if (channelId) text = text.replaceAll(alias, `<#${channelId}>`);
	}

	return text.replace(/(?<![\w.-])@(?:_discord_\d+|[\w.-]+):[\w.-]+/g, (whole) => matrixUserToDiscord(ctx, whole));
};

// Matrix replies carry the quoted parent as leading "> " lines in the
// plain body (the client's own rendering strips them). Discord shows
// the reply itself, so the fallback must not be relayed as a quote too.
const stripMatrixReplyFallback = (body: string): string => {
	const lines = body.split("\n");
	let index = 0;
	let line = lines[index] as string | undefined;
	while (line === ">" || line?.startsWith("> ")) {
		index++;
		line = lines[index] as string | undefined;
	}
	if (index === 0) return body;
	if (lines[index] === "") index++;
	const text = lines.slice(index).join("\n");
	return text.trim() ? text : body;
};

const matrixContentToDiscordText = async (ctx: BridgeContext, content: Record<string, any>): Promise<string> => {
	const formatted = typeof content.formatted_body === "string" ? content.formatted_body : "";
	if (content.format === "org.matrix.custom.html" && formatted.trim() !== "") {
		return matrixHtmlToDiscord(ctx, formatted);
	}
	const body = typeof content.body === "string" ? content.body : "";
	const inReply = typeof content["m.relates_to"]?.["m.in_reply_to"]?.event_id === "string";
	return matrixPlainToDiscord(ctx, inReply ? stripMatrixReplyFallback(body) : body);
};

const escapeDiscordMarkdown = (value: string): string =>
	value.replace(/([\\`*_~|>\[\]])/g, "\\$1");

// Discord webhooks cannot send native replies (Execute Webhook has no
// message_reference). Replies still go through the webhook so the
// message keeps the Matrix sender's name and avatar, with a clickable
// quote of the original message above the body instead of a bot
// message prefixed by "**Sender** :".
const buildDiscordReplyQuote = async (
	ctx: BridgeContext,
	channel: TextChannel,
	link: { guild_id: string; discord_channel_id: string },
	discordMessageId: string
): Promise<string> => {
	const url = `https://discord.com/channels/${link.guild_id}/${link.discord_channel_id}/${discordMessageId}`;
	const referenced = await channel.messages.fetch(discordMessageId).catch(() => undefined);
	if (!referenced) return `> ↪ [Message](${url})`;

	let author = referenced.author.globalName ?? referenced.author.username;
	let body = referenced.cleanContent;
	const relayed = /^\*\*(.+?)\*\*\s*:\s*([\s\S]*)$/.exec(referenced.content);
	if (referenced.author.id === ctx.discord.user?.id && relayed) {
		author = relayed[1] ?? author;
		body = relayed[2] ?? "";
	}

	body = body.replace(/\s+/g, " ").trim();
	if (body === "") {
		if (referenced.attachments.size > 0) body = "[attachment]";
		else if (referenced.stickers.size > 0) body = "[sticker]";
		else body = "[message]";
	}
	if (body.length > 120) body = `${body.slice(0, 119).trimEnd()}…`;

	return `> ↪ **${escapeDiscordMarkdown(author.slice(0, 80))}** : [${escapeDiscordMarkdown(body)}](${url})`;
};

export const matrixMessageToDiscord = async (
	ctx: BridgeContext,
	roomId: string,
	event: { event_id: string; sender: string; content: Record<string, any> }
): Promise<void> => {
	const link = ctx.db.getByMatrixRoom(roomId);
	if (!link) return;
	if (!ctx.discord.client) throw new Error("Discord client is not available.");

	// Already relayed (e.g. replayed by an initial /sync after a token
	// reset): never send the same Matrix event to Discord twice.
	if (ctx.db.getByMatrixEvent(event.event_id)) return;

	const channel = await ctx.discord.client.channels.fetch(link.discord_channel_id);
	if (!channel || !channel.isTextBased()) throw new Error(`Discord channel ${link.discord_channel_id} is not available.`);

	const textChannel = channel as TextChannel;
	const content = event.content;
	const senderId = event.sender;
	const profile = await getSenderProfile(ctx, senderId);
	const deliveryKind = link.webhook_id && link.webhook_token ? "webhook" : "bot";
	const savedFirstPart = ctx.db.getMatrixMessagePart(event.event_id, 0);
	let delivery = ctx.db.getMatrixMessageDelivery(event.event_id);
	if ((savedFirstPart && (savedFirstPart.discord_channel_id !== link.discord_channel_id || savedFirstPart.delivery_kind !== deliveryKind)) ||
		(delivery && (delivery.discordChannelId !== link.discord_channel_id || delivery.deliveryKind !== deliveryKind))) {
		throw new Error("The Discord channel or delivery mode changed during a partially sent message.");
	}

	const file = (!savedFirstPart || !delivery) && ["m.file", "m.image", "m.video", "m.audio"].includes(content.msgtype) ? await matrixFileAttachment(ctx, content) : undefined;
	if (!delivery) {
		const replyReference = typeof content["m.relates_to"]?.["m.in_reply_to"]?.event_id === "string"
			? ctx.db.getByMatrixEvent(content["m.relates_to"]["m.in_reply_to"].event_id)
			: undefined;
		const rawBody = await matrixContentToDiscordText(ctx, content);
		const baseText = file && rawBody === file.name ? "" : rawBody;
		if (baseText === "" && !file && !savedFirstPart) return;

		const username = profile.displayName.slice(0, 80);
		const botPrefix = `**${username}** : `;
		const replyQuote = deliveryKind === "webhook" && replyReference ? await buildDiscordReplyQuote(ctx, textChannel, link, replyReference.discord_message_id) : "";
		const text = replyQuote === "" ? baseText : baseText === "" ? replyQuote : `${replyQuote}\n${baseText}`;
		delivery = {
			discordChannelId: link.discord_channel_id,
			deliveryKind,
			username,
			botPrefix,
			bodies: chunkText(text, bridgeConfiguration.maximumDiscordMessageCharacters - botPrefix.length),
			replyQuote,
			replyMessageId: replyReference?.discord_message_id,
			containsRoomPing: rawBody.includes("@room")
		} satisfies MatrixMessageDelivery;
		ctx.db.saveMatrixMessageDelivery(event.event_id, delivery);
	}

	// Fresh AttachmentBuilder per attempt: builders carry the explicit
	// name + content type Discord needs to render images inline, and a
	// builder should not be reused after a failed send.
	const makeFile = (): AttachmentBuilder | undefined => file ? new AttachmentBuilder(file.bytes, { name: file.name }) : undefined;

	const sendViaBot = async (text: string, withFile: boolean) => {
		return textChannel.send({
			content: text === "" ? undefined : `${delivery.botPrefix}${text}`,
			files: withFile ? [makeFile()].filter((entry): entry is AttachmentBuilder => entry !== undefined) : undefined,
			...(delivery.replyMessageId ? { reply: { messageReference: delivery.replyMessageId } } : {}),
			allowedMentions: { parse: ["users"] }
		});
	};

	let sentId = savedFirstPart?.discord_message_id;

	if (deliveryKind === "webhook" && link.webhook_id && link.webhook_token) {
		const webhook = new WebhookClient({ id: link.webhook_id, token: link.webhook_token });
		const allowRoomPing = delivery.containsRoomPing && await canPingRoom(ctx, roomId, senderId);

		for (let index = 0; index < delivery.bodies.length; index++) {
			if (ctx.db.getMatrixMessagePart(event.event_id, index)) continue;
			const text = delivery.bodies[index] ?? "";
			let partId: string;
			try {
				const sent = await webhook.send({
					content: text === "" ? undefined : text,
					username: delivery.username,
					avatarURL: profile.avatarUrl,
					files: index === 0 ? [makeFile()].filter((entry): entry is AttachmentBuilder => entry !== undefined) : undefined,
					allowedMentions: { parse: allowRoomPing ? ["users", "roles"] : ["users"] }
				});
				partId = sent.id;
			} catch (error) {
				ctx.logger.warn("Webhook send failed, falling back to the bot:", error);
				const fallbackText = index === 0 && delivery.replyQuote !== "" && text.startsWith(delivery.replyQuote)
					? text.slice(delivery.replyQuote.length).replace(/^\n/, "")
					: text;
				const sent = await sendViaBot(fallbackText, index === 0);
				partId = sent.id;
			}
			ctx.db.rememberMatrixMessagePart(event.event_id, index, partId, link.discord_channel_id, deliveryKind);
			if (!sentId) sentId = partId;
		}
	} else {
		for (let index = 0; index < delivery.bodies.length; index++) {
			if (ctx.db.getMatrixMessagePart(event.event_id, index)) continue;
			const sent = await sendViaBot(delivery.bodies[index] ?? "", index === 0);
			ctx.db.rememberMatrixMessagePart(event.event_id, index, sent.id, link.discord_channel_id, deliveryKind);
			if (!sentId) sentId = sent.id;
		}
	}

	if (sentId) {
		ctx.db.completeMatrixMessage({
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
	if (!link) return;
	if (!ctx.discord.client) throw new Error("Discord client is not available.");

	const originalEventId = event.content["m.relates_to"]?.event_id;
	if (typeof originalEventId !== "string") return;

	const mapped = ctx.db.getByMatrixEvent(originalEventId);
	if (!mapped) return;

	const newContent = (typeof event.content["m.new_content"] === "object" && event.content["m.new_content"] !== null ? event.content["m.new_content"] : {}) as Record<string, any>;
	const newBody = chunkText(await matrixContentToDiscordText(ctx, newContent)).join("\n");
	const channel = await ctx.discord.client.channels.fetch(link.discord_channel_id);
	if (!channel || !channel.isTextBased()) throw new Error(`Discord channel ${link.discord_channel_id} is not available.`);

	const text = newBody.slice(0, bridgeConfiguration.maximumDiscordMessageCharacters);

	try {
		if (link.webhook_id && link.webhook_token && mapped.origin === "matrix") {
			const webhook = new WebhookClient({ id: link.webhook_id, token: link.webhook_token });
			try {
				await webhook.editMessage(mapped.discord_message_id, { content: text, allowedMentions: { parse: ["users"] } });
				return;
			} catch (error) {
				// Older replies and webhook-failure fallbacks were sent by the
				// bot, so the webhook cannot edit them; try the bot below.
				ctx.logger.debug(`Webhook edit failed for ${mapped.discord_message_id}, trying the bot:`, error);
			}
		}

		const message = await (channel as TextChannel).messages.fetch(mapped.discord_message_id);
		if (message.author.id === ctx.discord.user?.id) {
			const profile = await getSenderProfile(ctx, event.sender);
			const prefix = `**${profile.displayName.slice(0, 80)}** : `;
			await message.edit(`${prefix}${text.slice(0, bridgeConfiguration.maximumDiscordMessageCharacters - prefix.length)}`);
		}
	} catch (error) {
		ctx.logger.warn(`Matrix -> Discord edit failed for ${mapped.discord_message_id}:`, error);
		throw error;
	}
};

export const matrixPinsToDiscord = async (ctx: BridgeContext, roomId: string, pinnedEventIds: string[]): Promise<void> => {
	const link = ctx.db.getByMatrixRoom(roomId);
	if (!link) return;
	if (!ctx.discord.client) throw new Error("Discord client is not available.");

	const channel = await ctx.discord.client.channels.fetch(link.discord_channel_id);
	if (!channel || !channel.isTextBased()) throw new Error(`Discord channel ${link.discord_channel_id} is not available.`);

	for (const eventId of pinnedEventIds) {
		const mapped = ctx.db.getByMatrixEvent(eventId);
		if (!mapped) continue;

		try {
			const message = await (channel as TextChannel).messages.fetch(mapped.discord_message_id);
			await message.pin();
		} catch (error) {
			if (typeof error === "object" && error !== null && ("code" in error && error.code === 10008 || "status" in error && error.status === 404)) continue;
			throw error;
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
