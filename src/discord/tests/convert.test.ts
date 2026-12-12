import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
	attachmentKind,
	convertDiscordText,
	embedsToText,
	reactionEmojiKey,
	type MentionResolvers
} from "../lib/convert.ts";

const resolvers: MentionResolvers = {
	userMention: (id) => ({
		userId: `@_discord_${id}:flow.wixonic.fr`,
		label: id === "123" ? "Mara" : `@_discord_${id}`
	}),
	channelMention: (id) => `#channel-${id}`,
	roleMention: (id) => `@role-${id}`
};

describe("convertDiscordText", () => {
	test("plain body resolves mentions, channels and custom emoji", () => {
		const converted = convertDiscordText("hey <@123> and <@!456>, see <#789> <@&42> <:wave:555> <a:party:556>", resolvers);

		assert.equal(
			converted.body,
			"hey @_discord_123:flow.wixonic.fr and @_discord_456:flow.wixonic.fr, see #channel-789 @role-42 :wave: :party:"
		);
	});

	test("formatted body links user mentions to matrix.to without double-linkifying", () => {
		const converted = convertDiscordText("hey <@123>", resolvers);

		assert.equal(
			converted.formattedBody,
			'hey <a href="https://matrix.to/#/@_discord_123:flow.wixonic.fr">Mara</a>'
		);
	});

	test("markdown subset becomes HTML, code stays literal and escaped", () => {
		const converted = convertDiscordText(
			"**bold** *italic* __under__ ~~gone~~ `a <b> c`",
			resolvers
		);

		assert.ok(converted.formattedBody.includes("<strong>bold</strong>"));
		assert.ok(converted.formattedBody.includes("<em>italic</em>"));
		assert.ok(converted.formattedBody.includes("<u>under</u>"));
		assert.ok(converted.formattedBody.includes("<del>gone</del>"));
		assert.ok(converted.formattedBody.includes("<code>a &lt;b&gt; c</code>"));
	});

	test("html injection in plain text is escaped, bare URLs linkified", () => {
		const converted = convertDiscordText('<script>alert(1)</script> see https://example.com/a?x=1&y=2.', resolvers);

		assert.ok(!converted.formattedBody.includes("<script>"));
		assert.ok(converted.formattedBody.includes("&lt;script&gt;"));
		assert.ok(converted.formattedBody.includes('<a href="https://example.com/a?x=1&y=2">https://example.com/a?x=1&amp;y=2</a>.'));
	});

	test("code blocks keep their content literal across lines", () => {
		const converted = convertDiscordText("before\n```\n**not bold** <tag>\n```\nafter", resolvers);

		assert.ok(converted.formattedBody.includes("<pre><code>**not bold** &lt;tag&gt;</code></pre>"));
		assert.ok(!converted.formattedBody.includes("<strong>not bold</strong>"));
	});

	test("line blockquotes group consecutive lines, >>> quotes the rest", () => {
		const converted = convertDiscordText("> first\n> second\nplain", resolvers);
		assert.ok(converted.formattedBody.includes("<blockquote>first<br>second</blockquote>"));
		assert.ok(converted.formattedBody.includes("plain"));

		const rest = convertDiscordText(">>> quoted\nstill quoted", resolvers);
		assert.ok(rest.formattedBody.includes("<blockquote>quoted<br>still quoted</blockquote>"));
	});

	test("suppressed links lose the angle brackets and still linkify", () => {
		const converted = convertDiscordText("look <https://example.com>", resolvers);
		assert.equal(converted.formattedBody, 'look <a href="https://example.com">https://example.com</a>');
	});
});

describe("misc conversion helpers", () => {
	test("reactionEmojiKey distinguishes unicode and custom emoji", () => {
		assert.equal(reactionEmojiKey({ name: "🔥" }), "🔥");
		assert.equal(reactionEmojiKey({ id: "555", name: "wave" }), "wave:555");
		assert.equal(reactionEmojiKey({}), "");
	});

	test("attachmentKind classifies by content type then filename", () => {
		assert.equal(attachmentKind({ id: "1", filename: "x", url: "u", content_type: "image/png" }), "image");
		assert.equal(attachmentKind({ id: "1", filename: "clip.MP4", url: "u" }), "video");
		assert.equal(attachmentKind({ id: "1", filename: "song.ogg", url: "u" }), "audio");
		assert.equal(attachmentKind({ id: "1", filename: "notes.txt", url: "u", content_type: "text/plain" }), "file");
	});

	test("embedsToText joins title, description and url", () => {
		assert.equal(
			embedsToText([{ title: "Deploy", description: "v2 is live", url: "https://example.com" }]),
			"Deploy\nv2 is live\nhttps://example.com"
		);
		assert.equal(embedsToText(undefined), "");
		assert.equal(embedsToText([]), "");
	});
});
