import assert from "node:assert/strict";
import test from "node:test";

const setLocation = (address) => {
	globalThis.location = new URL(address);
};

// The configuration reads the location once, on import.
const loadConfiguration = async (address) => {
	setLocation(address);
	const { configuration } = await import(`../web/shared/configuration.js?${encodeURIComponent(address)}`);
	return configuration;
};

test("configuration targets local services only on a local web origin", async () => {
	const local = await loadConfiguration("http://127.0.0.1:2011/app/");
	assert.equal(local.development, true);
	assert.equal(local.identityApiUrl, "http://127.0.0.1:3075");

	for (const address of ["https://flow.wixonic.fr/app/", "tauri://localhost/"]) {
		const production = await loadConfiguration(address);
		assert.equal(production.development, false, address);
		assert.equal(production.identityApiUrl, "https://api.flow.wixonic.fr");
		assert.equal(production.identityWebUrl, "https://id.flow.wixonic.fr");
	}
});

test("inline formatting escapes markup and only links to HTTPS", async () => {
	const { formatInline } = await import("../web/shared/markup.js");

	assert.equal(formatInline("<img src=x> **bold**"), "&lt;img src=x&gt; <b>bold</b>");
	assert.match(formatInline("[site](https://example.org)"), /<a href="https:\/\/example\.org\/"/);
	assert.doesNotMatch(formatInline("[bad](javascript:alert(1))"), /<a /);
});

test("public profiles are fetched by valid handle and missing ones are null", async (context) => {
	setLocation("https://flow.wixonic.fr/user/someone");
	const { fetchPublicProfile, renderPublicProfileCard } = await import("../web/shared/public-profile.js");
	const request = context.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));

	assert.equal(await fetchPublicProfile("../me"), null);
	assert.equal(request.mock.callCount(), 0);
	assert.equal(await fetchPublicProfile(" Someone "), null);
	assert.equal(String(request.mock.calls[0].arguments[0]), "https://api.flow.wixonic.fr/api/public/users/someone");

	request.mock.mockImplementation(async () => new Response(null, { status: 500 }));
	await assert.rejects(fetchPublicProfile("someone"), /500/);

	const card = renderPublicProfileCard({ handle: "someone", displayName: "<script>", bio: "" }, { messageButton: true });
	assert.doesNotMatch(card, /<script>/);
	assert.match(card, /https:\/\/matrix\.to\/#\/%40someone%3Aflow\.wixonic\.fr/);
});

test("sign-in only returns to FLow ID or the OAuth pages of its API", async () => {
	setLocation("https://id.flow.wixonic.fr/id/");
	const { safeReturnTo } = await import("../identity-web/id/api.js");

	assert.equal(safeReturnTo("/account/?tab=methods"), "https://id.flow.wixonic.fr/account/?tab=methods");
	assert.equal(safeReturnTo("https://api.flow.wixonic.fr/oauth2/authorize?state=1"), "https://api.flow.wixonic.fr/oauth2/authorize?state=1");
	assert.equal(safeReturnTo("https://api.flow.wixonic.fr/_matrix/client/v3/logout"), null);
	assert.equal(safeReturnTo("https://example.org/"), null);
	assert.equal(safeReturnTo("//example.org/"), null);
	assert.equal(safeReturnTo("javascript:alert(1)"), null);
});

test("link tooltips strip the scheme and ignore non-displayable hrefs", async () => {
	const { linkTooltipText } = await import("../web/app/scripts/lib/tooltip.js");

	assert.equal(linkTooltipText("https://example.com/a/b?x=1#y"), "example.com/a/b?x=1#y");
	assert.equal(linkTooltipText("http://example.com"), "example.com");
	assert.equal(linkTooltipText("mailto:someone@example.com"), "someone@example.com");
	assert.equal(linkTooltipText("blob:https://example.com/id"), null);
	assert.equal(linkTooltipText("javascript:alert(1)"), null);
	assert.equal(linkTooltipText(""), null);
	assert.equal(linkTooltipText(undefined), null);
});

test("animation policy gates gifs, avatars and reduced motion", async () => {
	const { shouldAnimateMedia } = await import("../web/app/scripts/lib/animation-policy.js");

	// Window inactive: nothing animates.
	assert.equal(shouldAnimateMedia({ kind: "gif", windowActive: false, reducedMotion: false }), false);
	assert.equal(shouldAnimateMedia({ kind: "avatar", hoverActive: true, windowActive: false, reducedMotion: false }), false);
	// GIFs run by default while the window is active.
	assert.equal(shouldAnimateMedia({ kind: "gif", windowActive: true, reducedMotion: false }), true);
	// Avatars need an interaction (hover) or an open profile.
	assert.equal(shouldAnimateMedia({ kind: "avatar", windowActive: true, reducedMotion: false }), false);
	assert.equal(shouldAnimateMedia({ kind: "avatar", hoverActive: true, windowActive: true, reducedMotion: false }), true);
	assert.equal(shouldAnimateMedia({ kind: "avatar", profileActive: true, windowActive: true, reducedMotion: false }), true);
	// Reduced motion: hover only, an open profile alone is not enough.
	assert.equal(shouldAnimateMedia({ kind: "gif", windowActive: true, reducedMotion: true }), false);
	assert.equal(shouldAnimateMedia({ kind: "gif", hoverActive: true, windowActive: true, reducedMotion: true }), true);
	assert.equal(shouldAnimateMedia({ kind: "avatar", profileActive: true, windowActive: true, reducedMotion: true }), false);
	assert.equal(shouldAnimateMedia({ kind: "avatar", hoverActive: true, windowActive: false, reducedMotion: true }), true);
});

const fakeStateEvent = (type, stateKey, content) => ({
	getType: () => type,
	getStateKey: () => stateKey,
	getContent: () => content,
	getPrevContent: () => ({}),
	getSender: () => "@someone:example.com",
	getId: () => `${type}/${stateKey}`,
	getTs: () => 1
});

const fakeRoom = (roomId, { name = roomId, isSpaceRoom = false, states = [] } = {}) => ({
	roomId,
	name,
	getMyMembership: () => "join",
	isSpaceRoom: () => isSpaceRoom,
	getType: () => (isSpaceRoom ? "m.space" : undefined),
	getCanonicalAlias: () => null,
	getMxcAvatarUrl: () => null,
	getJoinedMemberCount: () => 1,
	getUnreadNotificationCount: () => 0,
	getLiveTimeline: () => ({ getEvents: () => [] }),
	getMember: () => null,
	currentState: {
		getStateEvents: (type, stateKey) => {
			const matching = states.filter(([stateType]) => stateType === type);
			if (stateKey === undefined) return matching.map(([, key, content]) => fakeStateEvent(type, key, content));
			const found = matching.find(([, key]) => key === stateKey);
			return found ? fakeStateEvent(type, stateKey, found[2]) : null;
		}
	}
});

const fakeClient = (rooms) => ({
	getRooms: () => rooms,
	getUserId: () => "@me:example.com",
	getRoom: (roomId) => rooms.find((room) => room.roomId === roomId) ?? null,
	getAccountData: () => ({ getContent: () => ({}) }),
	getUser: () => null,
	mxcUrlToHttp: () => null
});

test("public rooms are flagged from join_rule and hide system/redacted views", async () => {
	const { messageVisibleInRoom, roomView } = await import("../web/app/scripts/matrix/mapping.js");

	const publicRoom = fakeRoom("!pub:example.com", { states: [["m.room.join_rules", "", { join_rule: "public" }]] });
	const inviteRoom = fakeRoom("!inv:example.com", { states: [["m.room.join_rules", "", { join_rule: "invite" }]] });
	assert.equal(roomView(fakeClient([publicRoom]), publicRoom).public, true);
	assert.equal(roomView(fakeClient([inviteRoom]), inviteRoom).public, false);

	const publicView = roomView(fakeClient([publicRoom]), publicRoom);
	const systemView = { system: { kind: "member-join" }, redacted: false };
	const redactedView = { system: null, redacted: true };
	const normalView = { system: null, redacted: false };
	assert.equal(messageVisibleInRoom(systemView, publicView), false);
	assert.equal(messageVisibleInRoom(redactedView, publicView), false);
	assert.equal(messageVisibleInRoom(normalView, publicView), true);
	assert.equal(messageVisibleInRoom(redactedView, roomView(fakeClient([inviteRoom]), inviteRoom)), true);
	assert.equal(messageVisibleInRoom(null, publicView), false);
});

test("only animated raster bytes request a still frame", async () => {
	const { isAnimatedImageBytes } = await import("../web/app/scripts/lib/media-cache.js");
	const ascii = (text) => [...text].map((character) => character.charCodeAt(0));
	const png = (chunkType) => new Uint8Array([...ascii("\x89PNG\r\n\x1a\n"), 0, 0, 0, 0, ...ascii(chunkType), 0, 0, 0, 0]);
	const webp = (chunks) => {
		const body = chunks.flatMap(([id, data]) => [...ascii(id), data.length, 0, 0, 0, ...data]);
		return new Uint8Array([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP"), ...body]);
	};
	const gif = (controls) => new Uint8Array([...ascii("GIF89a"), ...controls.flatMap(() => [0x21, 0xf9, 0x04])]);

	assert.equal(isAnimatedImageBytes(png("IHDR"), "image/png"), false);
	assert.equal(isAnimatedImageBytes(png("acTL"), "image/png"), true);
	assert.equal(isAnimatedImageBytes(webp([["VP8X", [0, 0, 0, 0]]]), "image/webp"), false);
	assert.equal(isAnimatedImageBytes(webp([["VP8X", [0, 0, 0, 0]], ["ANIM", []]]), "image/webp"), true);
	assert.equal(isAnimatedImageBytes(gif([]), "image/gif"), false);
	assert.equal(isAnimatedImageBytes(gif([1]), "image/gif"), false);
	assert.equal(isAnimatedImageBytes(gif([1, 2]), "image/gif"), true);
	assert.equal(isAnimatedImageBytes(new Uint8Array([1, 2, 3]), "image/jpeg"), false);
});

test("computeSpaces groups children into named sections plus an unsectioned tail", async () => {
	const { computeSpaces, spaceOrderForIndex } = await import("../web/app/scripts/matrix/mapping.js");
	assert.equal(spaceOrderForIndex(2), "0002");
	assert.equal(spaceOrderForIndex(12), "0012");

	const rooms = [
		fakeRoom("!r1:example.com", { name: "one" }),
		fakeRoom("!r2:example.com", { name: "two" }),
		fakeRoom("!r3:example.com", { name: "three" }),
		fakeRoom("!r4:example.com", { name: "four" }),
		fakeRoom("!r5:example.com", { name: "five" }),
		fakeRoom("!space:example.com", {
			name: "Space",
			isSpaceRoom: true,
			states: [
				["fr.wixonic.flow.space_section", "sec-b", { name: "Beta", order: "0002" }],
				["fr.wixonic.flow.space_section", "sec-a", { name: "Alpha", order: "0001" }],
				["fr.wixonic.flow.space_section", "sec-empty", { name: "Empty", order: "0003" }],
				["fr.wixonic.flow.space_section", "sec-deleted", {}],
				["m.space.child", "!r1:example.com", { via: ["example.com"], "fr.wixonic.flow.section": "sec-a" }],
				["m.space.child", "!r2:example.com", { via: ["example.com"], "fr.wixonic.flow.section": "sec-a" }],
				["m.space.child", "!r3:example.com", { via: ["example.com"] }],
				["m.space.child", "!r4:example.com", { via: ["example.com"], "fr.wixonic.flow.section": "sec-b" }],
				["m.space.child", "!r5:example.com", { via: ["example.com"], "fr.wixonic.flow.section": "sec-deleted" }]
			]
		})
	];
	const spaces = computeSpaces(fakeClient(rooms));
	const space = spaces.find((candidate) => candidate.id === "!space:example.com");
	assert.deepEqual(
		space.sections.map((section) => [section.id, section.name, section.rooms]),
		[
			["sec-a", "Alpha", ["!r1:example.com", "!r2:example.com"]],
			["sec-b", "Beta", ["!r4:example.com"]],
			["sec-empty", "Empty", []],
			[null, null, ["!r3:example.com", "!r5:example.com"]]
		]
	);
});
