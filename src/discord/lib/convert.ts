// Pure Discord → Matrix content conversion. No I/O, no SDK imports: the
// bridge resolves mentions through the callbacks below, which keeps this
// module unit-testable with plain fakes.

import type { DiscordAttachment, DiscordEmbed } from "./types.ts";

export interface MentionResolvers {
	// Returns the Matrix ID a Discord user mention should link to, plus the
	// human-readable label to show before the link resolves.
	userMention(discordUserId: string): { userId: string; label: string };
	channelMention(discordChannelId: string): string;
	roleMention(discordRoleId: string): string;
};

export interface ConvertedText {
	body: string;
	formattedBody: string;
};

const escapeHtml = (text: string): string => text
	.replaceAll("&", "&amp;")
	.replaceAll("<", "&lt;")
	.replaceAll(">", "&gt;")
	.replaceAll('"', "&quot;");

const userMentionPattern = /<@!?(\d+)>/g;
const channelMentionPattern = /<#(\d+)>/g;
const roleMentionPattern = /<@&(\d+)>/g;
const customEmojiPattern = /<a?:([A-Za-z0-9_]+):(\d+)>/g;
const suppressedLinkPattern = /<(https?:\/\/[^\s<>]+)>/g;

// Reaction identity: unicode emoji use the character itself, custom emoji
// use `name:id` (mirrors how Matrix clients key m.annotation relations).
export function reactionEmojiKey(emoji: { id?: string | null; name?: string | null }): string {
	if (emoji.id) return `${emoji.name ?? "emoji"}:${emoji.id}`;
	return emoji.name ?? "";
};

export function embedsToText(embeds: DiscordEmbed[] | undefined): string {
	if (!embeds || embeds.length === 0) return "";

	const lines: string[] = [];

	for (const embed of embeds) {
		if (embed.title) lines.push(embed.title);
		if (embed.description) lines.push(embed.description);
		if (embed.url && !embed.description?.includes(embed.url)) lines.push(embed.url);
	}

	return lines.join("\n");
};

const replaceMentionsPlain = (content: string, resolvers: MentionResolvers): string => content
	.replace(userMentionPattern, (_match, id: string) => resolvers.userMention(id).userId)
	.replace(channelMentionPattern, (_match, id: string) => resolvers.channelMention(id))
	.replace(roleMentionPattern, (_match, id: string) => resolvers.roleMention(id))
	.replace(customEmojiPattern, (_match, name: string) => `:${name}:`);

// Inline HTML conversion for one logical line (no newline handling, code
// spans already extracted by the caller). Input is already HTML-escaped,
// so Discord's `<@…>` syntax arrives as `&lt;@…&gt;` and the patterns
// below match the escaped forms. Bare URLs are linkified first so the
// matrix.to hrefs generated for mentions are never re-wrapped.
const inlineHtml = (escapedLine: string, resolvers: MentionResolvers): string => escapedLine
	.replace(/(https?:\/\/[^\s<]+)/g, (match) => {
		const url = match.replace(/[.,;:!?]+$/, "");
		const trailing = match.slice(url.length);
		const href = url.replaceAll("&amp;", "&").replaceAll("&quot;", '"');
		return `<a href="${href}">${url}</a>${trailing}`;
	})
	.replace(/&lt;@!?(\d+)&gt;/g, (_match, id: string) => {
		const mention = resolvers.userMention(id);
		return `<a href="https://matrix.to/#/${escapeHtml(mention.userId)}">${escapeHtml(mention.label)}</a>`;
	})
	.replace(/&lt;#(\d+)&gt;/g, (_match, id: string) => escapeHtml(resolvers.channelMention(id)))
	.replace(/&lt;@&amp;(\d+)&gt;/g, (_match, id: string) => escapeHtml(resolvers.roleMention(id)))
	.replace(/&lt;a?:([A-Za-z0-9_]+):(\d+)&gt;/g, (_match, name: string) => `:${name}:`)
	.replace(/\*\*\*([^*]+)\*\*\*/g, "<strong><em>$1</em></strong>")
	.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
	.replace(/__([^_]+)__/g, "<u>$1</u>")
	.replace(/~~([^~]+)~~/g, "<del>$1</del>")
	.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
	.replace(/(^|[^_\w])_([^_\n]+)_(?![\w])/g, "$1<em>$2</em>");

export function convertDiscordText(content: string, resolvers: MentionResolvers): ConvertedText {
	const body = replaceMentionsPlain(content, resolvers);

	// Extract code blocks and inline code first so their contents stay
	// literal (escaped only), then restore them after inline conversion.
	const codeSegments: string[] = [];
	const stash = (html: string): string => {
		codeSegments.push(html);
		return `\u0000${codeSegments.length - 1}\u0000`;
	};

	let working = content
		.replace(suppressedLinkPattern, "$1")
		.replace(/```[A-Za-z0-9_-]*\n?([\s\S]*?)```/g, (_match, code: string) => stash(`<pre><code>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`))
		.replace(/`([^`\n]+)`/g, (_match, code: string) => stash(`<code>${escapeHtml(code)}</code>`));

	// Discord blockquotes: `>>>` quotes the rest of the message, `>` lines
	// quote consecutively. Handle them line-by-line over escaped text.
	const lines = working.split("\n").map((line) => escapeHtml(line));
	const htmlLines: string[] = [];
	let quoteBuffer: string[] = [];

	const flushQuote = (): void => {
		if (quoteBuffer.length > 0) {
			htmlLines.push(`<blockquote>${quoteBuffer.join("<br>")}</blockquote>`);
			quoteBuffer = [];
		}
	};

	let restIsQuoted = false;

	for (const line of lines) {
		if (line.startsWith("&gt;&gt;&gt;")) {
			// `>>>` quotes this line and everything after it.
			restIsQuoted = true;
			quoteBuffer.push(inlineHtml(line.slice("&gt;&gt;&gt;".length).trim(), resolvers));
			continue;
		}

		if (restIsQuoted) {
			quoteBuffer.push(inlineHtml(line, resolvers));
			continue;
		}

		if (line.startsWith("&gt; ") || line.startsWith("&gt;&gt;")) {
			quoteBuffer.push(inlineHtml(line.replace(/^(?:&gt;){1,2}\s?/, ""), resolvers));
			continue;
		}

		flushQuote();
		htmlLines.push(inlineHtml(line, resolvers));
	}

	flushQuote();
	working = htmlLines.join("<br>");

	const formattedBody = working.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => codeSegments[Number(index)] ?? "");

	return { body, formattedBody };
};

export type AttachmentKind = "image" | "video" | "audio" | "file";

export function attachmentKind(attachment: DiscordAttachment): AttachmentKind {
	const contentType = attachment.content_type ?? "";
	const filename = attachment.filename.toLowerCase();

	if (contentType.startsWith("image/") || /\.(png|jpe?g|gif|webp|avif|bmp)$/.test(filename)) return "image";
	if (contentType.startsWith("video/") || /\.(mp4|mov|webm|mkv)$/.test(filename)) return "video";
	if (contentType.startsWith("audio/") || /\.(mp3|ogg|wav|flac|m4a|opus)$/.test(filename)) return "audio";

	return "file";
};

export const snowflakeIsAfter = (a: string, b: string): boolean => {
	try {
		return BigInt(a) > BigInt(b);
	} catch {
		return a > b;
	}
};
