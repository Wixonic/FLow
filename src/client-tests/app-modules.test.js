import assert from "node:assert/strict";
import test from "node:test";
import { getFlowProfiles, invalidateFlowProfile, renderFlowAbout, saveFlowProfile } from "../web/app/scripts/lib/flow-profile.js";
import { markdownToMatrixContent, renderMarkdownHtml, textLinkSegments } from "../web/app/scripts/lib/formatting.js";
import { applyIcon } from "../web/app/scripts/lib/icon.js";
import { classifyMediaFetch, createMemoryStorage, MediaCache, mediaCacheKey, MemoryBackend } from "../web/app/scripts/lib/media-cache.js";
import { ModerationApi } from "../web/app/scripts/lib/moderation-api.js";
import { actionLabel, activityText, powerSummaryText, profileName } from "../web/app/scripts/lib/moderation-formatters.js";
import { messageView, stripDiscordEmbedTranscription } from "../web/app/scripts/matrix/message-mapping.js";
import { extractUrls, instagramEmbedUrl, platformForUrl, tiktokEmbedUrl, twitchEmbedUrl } from "../web/app/scripts/lib/link-embeds.js";

test("FLow profile saves invalidate the batch cache and preserve wire fields", async (context) => {
	const user_id = "@maya:example.org";
	const client = { baseUrl: "https://example.org", getUserId: () => user_id };
	context.after(() => invalidateFlowProfile(user_id));
	let profile = { bio: "Original", publicPage: true };
	const request = context.mock.method(globalThis, "fetch", async (url, options) => {
		if (url.pathname.endsWith("/batch")) {
			assert.deepEqual(JSON.parse(options.body), { user_ids: [user_id] });
			return Response.json({ profiles: { [user_id]: profile } });
		}
		assert.equal(options.method, "PUT");
		profile = JSON.parse(options.body);
		return Response.json({ profile });
	});
	assert.deepEqual((await getFlowProfiles(client, [user_id, user_id])).get(user_id), profile);
	await getFlowProfiles(client, [user_id]);
	assert.equal(request.mock.callCount(), 1);
	const updated = { bio: "Updated", publicPage: false };
	assert.deepEqual(await saveFlowProfile(client, updated), updated);
	assert.deepEqual((await getFlowProfiles(client, [user_id])).get(user_id), updated);
	assert.equal(request.mock.callCount(), 3);
});

test("FLow About and Matrix message formatting keep their distinct markup", () => {
	assert.equal(renderFlowAbout("- **bold**\n- *italic*\n\n`<tag>`"),
		"<ul><li><b>bold</b></li><li><i>italic</i></li></ul><p><code>&lt;tag&gt;</code></p>");
	assert.equal(renderMarkdownHtml("> hello\n> **world**\n```js\n<x>\n```"),
		'<blockquote>hello<br><b>world</b></blockquote><pre><code class="language-js">&lt;x&gt;</code></pre>');
	assert.deepEqual(markdownToMatrixContent("plain"), { msgtype: "m.text", body: "plain" });
	assert.deepEqual(markdownToMatrixContent("**bold**"), {
		msgtype: "m.text", body: "**bold**", format: "org.matrix.custom.html", formatted_body: "<b>bold</b>"
	});
	// A <url> destination keeps parentheses inside the URL and renders as
	// one plain markdown link, never as literal brackets around an autolink.
	assert.equal(renderMarkdownHtml("[notes](<https://example.org/a_(b)>)"),
		'<a class="link unlink" data-angle-destination="1" href="https://example.org/a_(b)" target="_blank" rel="noopener noreferrer">notes</a>');
	assert.deepEqual(markdownToMatrixContent("[notes](<https://example.org/a>)"), {
		msgtype: "m.text", body: "[notes](<https://example.org/a>)", format: "org.matrix.custom.html",
		formatted_body: '<a data-angle-destination="1" href="https://example.org/a" target="_blank" rel="noopener noreferrer">notes</a>'
	});
});

test("literal markdown links in stored formatted text heal into link segments", () => {
	// Shape of the old bridge output on already-stored Discord messages.
	assert.deepEqual(textLinkSegments("les [releases](<https://github.com/a_(b)>) et https://youtube.com/watch?v=XoDY9vFAaG8"), [
		{ kind: "text", text: "les " },
		{ kind: "link", label: "releases", href: "https://github.com/a_(b)" },
		{ kind: "text", text: " et " },
		{ kind: "url", text: "https://youtube.com/watch?v=XoDY9vFAaG8" }
	]);
	assert.deepEqual(textLinkSegments("[site](https://example.org) [mail](mailto:a@example.org)"), [
		{ kind: "link", label: "site", href: "https://example.org" },
		{ kind: "text", text: " " },
		{ kind: "link", label: "mail", href: "mailto:a@example.org" }
	]);
	assert.deepEqual(textLinkSegments("plain text"), [{ kind: "text", text: "plain text" }]);
});

test("rich cards come from bare URLs and plain []() destinations, never from <> forms", () => {
	assert.deepEqual(extractUrls("[video](https://www.youtube.com/watch?v=XoDY9vFAaG8)"), ["https://www.youtube.com/watch?v=XoDY9vFAaG8"]);
	assert.deepEqual(extractUrls("[notes](<https://github.com/wixonic/flow>)"), []);
	assert.deepEqual(extractUrls("<https://www.youtube.com/watch?v=XoDY9vFAaG8>"), []);
	assert.deepEqual(extractUrls("`[x](https://example.org/code)`"), []);
	assert.deepEqual(extractUrls("[wiki](https://en.wikipedia.org/wiki/PC_Tools_(Central_Point_Software))"),
		["https://en.wikipedia.org/wiki/PC_Tools_(Central_Point_Software)"]);
	// <> forms are skipped without consuming the cap; a bare occurrence of
	// the same URL still embeds.
	assert.deepEqual(extractUrls("see [a](<https://example.org/1>), <https://example.org/hidden>, https://example.org/2 and [b](https://example.org/3)"),
		["https://example.org/2", "https://example.org/3"]);
	assert.deepEqual(extractUrls("[a](<https://example.org/1>) https://example.org/1"), ["https://example.org/1"]);
});

test("media cache skips history originals and deduplicates and persists requested bytes", async (context) => {
	const backend = new MemoryBackend();
	const storage = createMemoryStorage();
	const bytes = new Uint8Array([1, 2, 3]);
	const fetcher = { async fetchBytes() { return { bytes, contentType: "image/jpeg" }; } };
	const fetch_bytes = context.mock.method(fetcher, "fetchBytes");
	const cache = new MediaCache({ backend, storage, fetchBytes: fetch_bytes });
	const media = { mxcUrl: "mxc://EXAMPLE.org/media", fetchUrl: "https://example.org/media" };
	assert.equal(mediaCacheKey({ ...media, kind: "avatar" }), "mxc:example.org/media:thumb:64x64:crop");
	assert.equal(classifyMediaFetch("history-original", { pinned: true }).action, "archive");
	assert.equal(await cache.resolveBytes({ ...media, context: "history-original" }), null);
	const records = await Promise.all([cache.resolveBytes(media), cache.resolveBytes(media)]);
	assert.equal(fetch_bytes.mock.callCount(), 1);
	assert.deepEqual(records.map((record) => record.bytes), [bytes, bytes]);
	const reopened = new MediaCache({ backend, storage, fetchBytes: fetch_bytes });
	assert.deepEqual(await reopened.resolveBytes(media), { bytes, key: mediaCacheKey(media), contentType: "image/jpeg", fromCache: true });
	assert.equal(fetch_bytes.mock.callCount(), 1);
});

test("moderation formatters keep singular labels, actor fallbacks and permission summaries", () => {
	assert.equal(profileName(null, "@maya:example.org"), "maya");
	assert.equal(actionLabel("redact"), "Remove message");
	assert.equal(actionLabel("redact", 2), "Remove messages");
	assert.equal(activityText({ type: "resolved", detail: { action: "kick" } }), "Kicked by A moderator");
	assert.equal(powerSummaryText({ can_redact: true, can_kick: true }, "Lobby"),
		"In Lobby you can remove messages and kick members. Banning members requires higher permissions in this room.");
});

test("moderation overviews are cached per client and invalidated after changes", async (context) => {
	const base_url = "https://example.org";
	const first = ModerationApi.forClient({ baseUrl: base_url, getAccessToken: () => "first" });
	const second = ModerationApi.forClient({ baseUrl: base_url, getAccessToken: () => "second" });
	const request = context.mock.method(globalThis, "fetch", async (url, options) => {
		assert.equal(url.pathname, "/_flow/v1/rooms/!room%3Aexample.org/moderation");
		return Response.json({ counts: { open: options.headers.authorization === "Bearer first" ? 1 : 2 } });
	});
	const room_id = "!room:example.org";
	assert.deepEqual(await first.roomOverview(room_id), { counts: { open: 1 } });
	assert.deepEqual(await first.roomOverview(room_id), { counts: { open: 1 } });
	assert.deepEqual(await second.roomOverview(room_id), { counts: { open: 2 } });
	assert.equal(request.mock.callCount(), 2);
	first.invalidate(room_id);
	await first.roomOverview(room_id);
	await second.roomOverview(room_id);
	assert.equal(request.mock.callCount(), 3);
});

test("a late icon response does not overwrite the latest icon or fallback", async (context) => {
	const target = { textContent: "", innerHTML: "" };
	const delayed = Promise.withResolvers();
	context.mock.method(globalThis, "fetch", async (url) => url.endsWith("/test-delayed.svg") ? delayed.promise : new Response(null, { status: 404 }));
	const pending = applyIcon(target, "test-delayed");
	await applyIcon(target, "test-missing", "Play");
	delayed.resolve(new Response("late icon"));
	await pending;
	assert.equal(target.textContent, "Play");
	assert.equal(target.innerHTML, "");
});

const fakeMessageEvent = ({ id = "$evt:example.org", sender = "@_discord_123:example.org", content = {}, original_content = null } = {}) => ({
	getId: () => id,
	getType: () => "m.room.message",
	getWireType: () => "m.room.message",
	getSender: () => sender,
	getTs: () => 1700000000000,
	getContent: () => content,
	getOriginalContent: () => original_content ?? content,
	getPrevContent: () => ({}),
	isBeingDecrypted: () => false,
	isDecryptionFailure: () => false,
	isRedacted: () => false,
	status: null
});

test("edit relays and thread replies are not timeline messages", () => {
	const base = { msgtype: "m.text", body: "edited body" };
	const edit = fakeMessageEvent({ content: { ...base, "m.relates_to": { rel_type: "m.replace", event_id: "$orig:example.org" } } });
	const thread = fakeMessageEvent({ content: { ...base, "m.relates_to": { rel_type: "m.thread", event_id: "$root:example.org" } } });
	const plain = fakeMessageEvent({ content: base });
	assert.equal(messageView(edit), null);
	assert.equal(messageView(thread), null);
	assert.equal(messageView(plain).text, "edited body");
});

test("Discord embed transcription is stripped only from bare-URL ghost messages", () => {
	const youtube_url = "https://www.youtube.com/watch?v=Db2jegBZCGk";
	const youtube_body = `${youtube_url}\nFINALE - Lumen.K\nEDM - anime style made on Ableton Live 12.\n\nRelease on platforms soon!\n\nLumen.K\n${youtube_url}`;
	const youtube_formatted = youtube_body.replaceAll("\n", "<br>");
	assert.deepEqual(stripDiscordEmbedTranscription(youtube_body, youtube_formatted), { body: youtube_url, formattedBody: youtube_url });
	assert.deepEqual(stripDiscordEmbedTranscription(youtube_body, youtube_url), { body: youtube_url, formattedBody: youtube_url });
	assert.deepEqual(stripDiscordEmbedTranscription(`* https://pipedeck.2c2t.dev/fr/\nPipedeck\nLe mixeur.\nhttps://pipedeck.2c2t.dev/fr/`, null),
		{ body: "https://pipedeck.2c2t.dev/fr/", formattedBody: null });
	// Text before the URL, or a URL merely repeated, is author content.
	assert.equal(stripDiscordEmbedTranscription(`see ${youtube_url}\nmy thoughts\n${youtube_url}`, null).body, `see ${youtube_url}\nmy thoughts\n${youtube_url}`);
	assert.equal(stripDiscordEmbedTranscription(`${youtube_url}\n${youtube_url}`, null).body, `${youtube_url}\n${youtube_url}`);
	// Non-ghost senders keep their body verbatim through messageView.
	const own = fakeMessageEvent({ sender: "@maya:example.org", content: { msgtype: "m.text", body: youtube_body, format: "org.matrix.custom.html", formatted_body: youtube_url } });
	assert.equal(messageView(own).text, youtube_body);
	// Ghost senders get the sole-URL shape the embed-only rendering expects.
	const ghost = fakeMessageEvent({ content: { msgtype: "m.text", body: youtube_body, format: "org.matrix.custom.html", formatted_body: youtube_url } });
	const ghost_view = messageView(ghost);
	assert.equal(ghost_view.text, youtube_url);
	assert.equal(ghost_view.formattedBody, youtube_url);
});

test("embed platforms are recognized by hostname and never by page metadata", () => {
	assert.deepEqual(platformForUrl("https://www.youtube.com/watch?v=Db2jegBZCGk"), { id: "youtube", label: "YouTube", icon: "youtube", domain: "youtube.com" });
	assert.equal(platformForUrl("https://youtu.be/Db2jegBZCGk").domain, "youtu.be");
	assert.equal(platformForUrl("https://clips.twitch.tv/Clip-abc").id, "twitch");
	assert.equal(platformForUrl("https://www.reddit.com/r/flow/comments/abc/title/").id, "reddit");
	assert.equal(platformForUrl("https://github.com/wixonic/flow").id, "github");
	assert.equal(platformForUrl("https://flow.wixonic.fr/app/").id, "flow");
	assert.equal(platformForUrl("https://id.flow.wixonic.fr/account").domain, "id.flow.wixonic.fr");
	assert.equal(platformForUrl("https://matrix.org/blog/").id, "matrix");
	assert.equal(platformForUrl("https://en.wikipedia.org/wiki/Kshmr"), null);
	assert.equal(platformForUrl("https://matrix.to/#/!room:example.org"), null);
	assert.equal(platformForUrl("not a url"), null);
});

test("Twitch, TikTok and Instagram embed URLs are derived from the shared link", () => {
	assert.equal(twitchEmbedUrl("https://clips.twitch.tv/FunnyClip-abc123", "flow.wixonic.fr"),
		"https://clips.twitch.tv/embed?clip=FunnyClip-abc123&parent=flow.wixonic.fr&autoplay=true");
	assert.equal(twitchEmbedUrl("https://www.twitch.tv/shroud/clip/SomeClip-xyz", "127.0.0.1"),
		"https://clips.twitch.tv/embed?clip=SomeClip-xyz&parent=127.0.0.1&autoplay=true");
	assert.equal(twitchEmbedUrl("https://www.twitch.tv/videos/123456789", "flow.wixonic.fr"),
		"https://player.twitch.tv/?video=123456789&parent=flow.wixonic.fr&autoplay=true");
	assert.equal(twitchEmbedUrl("https://www.twitch.tv/shroud", "flow.wixonic.fr"),
		"https://player.twitch.tv/?channel=shroud&parent=flow.wixonic.fr&autoplay=true");
	assert.equal(twitchEmbedUrl("https://www.twitch.tv/directory", "flow.wixonic.fr"), null);
	assert.equal(twitchEmbedUrl("https://www.twitch.tv/", "flow.wixonic.fr"), null);
	assert.equal(tiktokEmbedUrl("https://www.tiktok.com/@wixonic/video/7543210987654321"), "https://www.tiktok.com/embed/v2/7543210987654321/");
	assert.equal(tiktokEmbedUrl("https://vm.tiktok.com/ZMabc/"), null);
	assert.equal(instagramEmbedUrl("https://www.instagram.com/reel/C8abc123XYZ/"), "https://www.instagram.com/reel/C8abc123XYZ/embed/captioned/");
	assert.equal(instagramEmbedUrl("https://www.instagram.com/p/C8abc123XYZ/"), "https://www.instagram.com/p/C8abc123XYZ/embed/captioned/");
	assert.equal(instagramEmbedUrl("https://www.instagram.com/wixonic/"), null);
});
