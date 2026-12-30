import assert from "node:assert/strict";
import test from "node:test";
import { HttpClient, HttpRequestError } from "../web/shared/http-client.js";
import { localpartOf } from "../web/shared/identifiers.js";
import { formatInline, safeHref } from "../web/shared/markup.js";
import { StorageStore } from "../web/shared/storage.js";
import { formatRelativeTime } from "../web/shared/time.js";

test("Matrix identifiers display their localpart independently of the server or port", () => {
	assert.equal(localpartOf("@maya:example.org:8448"), "maya");
	assert.equal(localpartOf("maya"), "maya");
	assert.equal(localpartOf(), "");
});

test("relative time respects unit boundaries, future times, and long dates", () => {
	const now = Date.UTC(2026, 0, 31);
	const day = 86_400_000;
	assert.equal(formatRelativeTime(now + 60_000, { now }), "just now");
	assert.equal(formatRelativeTime(now - 59_999, { now }), "just now");
	assert.equal(formatRelativeTime(now - 60_000, { now, style: "long" }), "1 minute ago");
	assert.equal(formatRelativeTime(now - 3_600_000, { now }), "1h ago");
	assert.equal(formatRelativeTime(now - day, { now, style: "long" }), "1 day ago");
	assert.equal(formatRelativeTime(now - 30 * day, { now, style: "long" }), "2026-01-01");
	assert.equal(formatRelativeTime("invalid", { now, style: "long" }), "");
});

test("storage preserves JSON and handles malformed or unavailable storage", (context) => {
	const values = new Map();
	const storage = new StorageStore();
	const get_storage = context.mock.method(storage, "getStorage", () => ({
		getItem: (key) => values.get(key),
		setItem: (key, value) => values.set(key, value),
		removeItem: (key) => values.delete(key)
	}));
	assert.equal(storage.setJson("settings", { enabled: false }), true);
	assert.deepEqual(storage.getJson("settings"), { enabled: false });
	storage.setItem("settings", "{");
	assert.equal(storage.getJson("settings", "fallback"), "fallback");
	assert.equal(storage.removeItem("settings"), true);
	assert.equal(storage.getItem("settings"), null);

	get_storage.mock.mockImplementation(() => null);
	assert.equal(storage.getItem("settings"), null);
	assert.equal(storage.setItem("settings", "test"), false);
	assert.equal(storage.removeItem("settings"), false);
});

test("HTTP requests send JSON and surface server errors and empty responses", async (context) => {
	const client = new HttpClient({ baseUrl: "https://example.org", getAccessToken: () => "test-token" });
	const request = context.mock.method(globalThis, "fetch", async () => Response.json({ saved: true }));
	assert.deepEqual(await client.request("PUT", "/profile", { body: { bio: "hello" } }), { saved: true });
	const [url, options] = request.mock.calls[0].arguments;
	assert.equal(url.href, "https://example.org/profile");
	assert.equal(options.headers.authorization, "Bearer test-token");
	assert.equal(options.headers["content-type"], "application/json");
	assert.deepEqual(JSON.parse(options.body), { bio: "hello" });

	request.mock.mockImplementation(async () => Response.json({ error: "Denied", errcode: "M_FORBIDDEN" }, { status: 403 }));
	await assert.rejects(client.request("GET", "/profile"), (error) => error instanceof HttpRequestError
		&& error.status === 403 && error.errcode === "M_FORBIDDEN" && error.message === "Denied");
	request.mock.mockImplementation(async () => new Response(null, { status: 204 }));
	assert.deepEqual(await client.request("DELETE", "/profile"), {});
	await assert.rejects(new HttpClient({ baseUrl: "https://example.org" }).request("GET", "/profile"), /Not signed in/);
	assert.equal(request.mock.callCount(), 3);
});

test("inline markup escapes labels and leaves non-web links as text", () => {
	assert.equal(formatInline('[<label>](https://example.org/?q="name"&a=1)'),
		'<a href="https://example.org/?q=%22name%22&amp;a=1" target="_blank" rel="noopener noreferrer">&lt;label&gt;</a>');
	assert.equal(formatInline("[site](http://example.org)"), "[site](http://example.org)");
	assert.equal(formatInline("[notes](<https://example.org/a_(b)>)"),
		'<a href="https://example.org/a_(b)" target="_blank" rel="noopener noreferrer">notes</a>');
	assert.match(formatInline("[*site*](http://example.org)", { allow_http: true, rich: true }), /<i>site<\/i>/);
	assert.equal(safeHref("/relative"), null);
	assert.equal(safeHref("mailto:maya@example.org"), "mailto:maya@example.org");
});
