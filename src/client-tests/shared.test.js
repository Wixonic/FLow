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
	assert.match(formatInline("[site](https://example.org)"), /<a href="https:\/\/example\.org"/);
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
