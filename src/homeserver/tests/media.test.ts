import assert from "node:assert/strict";
import { after, test } from "node:test";

import {
	Media,
	assertError,
	closeHomeserver,
	configuration,
	registerUser,
	request,
	requestJson
} from "./helpers.ts";

after(closeHomeserver);

const onePixelPng = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64"
);

async function upload(session: Awaited<ReturnType<typeof registerUser>>, options: {
	filename?: string;
	contentType: string;
	body: RequestInit["body"];
}): Promise<string> {
	const query = options.filename === undefined ? "" : `?filename=${encodeURIComponent(options.filename)}`;
	const result = await requestJson("POST", `/_matrix/media/v3/upload${query}`, {
		token: session.accessToken,
		headers: {
			"content-type": options.contentType
		},
		rawBody: options.body
	});

	assert.equal(result.status, 200, JSON.stringify(result.body));

	return result.body.content_uri as string;
};

function identifierOf(contentUri: string): string {
	return contentUri.slice(contentUri.lastIndexOf("/") + 1);
};

test("media configuration and uploads require authentication", async () => {
	const missing = await requestJson("GET", "/_matrix/media/v3/config");
	assertError(missing, 401, "M_MISSING_TOKEN");

	const session = await registerUser("media");

	const config = await requestJson("GET", "/_matrix/media/v3/config", {
		token: session.accessToken
	});
	assert.equal(config.status, 200);
	assert.deepEqual(config.body, {
		"m.upload.size": configuration.media.maximumUploadBytes
	});

	const unauthorizedUpload = await requestJson("POST", "/_matrix/media/v3/upload", {
		headers: {
			"content-type": "text/plain"
		},
		rawBody: "no token"
	});
	assertError(unauthorizedUpload, 401, "M_MISSING_TOKEN");
});

test("uploads store media and downloads expose hardened headers", async () => {
	const session = await registerUser("media-download");

	const contentUri = await upload(session, {
		filename: "hello.txt",
		contentType: "text/plain",
		body: "hello world"
	});
	const mediaIdentifier = identifierOf(contentUri);

	assert.equal(contentUri, `mxc://${configuration.server.name}/${mediaIdentifier}`);

	const download = await request("GET", `/_matrix/media/v3/download/${configuration.server.name}/${mediaIdentifier}`);
	assert.equal(download.status, 200);
	assert.equal(await download.text(), "hello world");
	assert.equal(download.headers.get("content-type"), "text/plain");
	assert.equal(download.headers.get("accept-ranges"), "bytes");
	assert.equal(download.headers.get("content-security-policy"), "sandbox");
	assert.equal(download.headers.get("x-content-type-options"), "nosniff");
	assert.match(download.headers.get("cache-control") ?? "", /immutable/);
	assert.match(download.headers.get("content-disposition") ?? "", /^attachment;/);
	assert.match(download.headers.get("content-disposition") ?? "", /filename="hello\.txt"/);

	const override = await request("GET", `/_matrix/media/v3/download/${configuration.server.name}/${mediaIdentifier}/renamed.txt`);
	assert.equal(override.status, 200);
	assert.match(override.headers.get("content-disposition") ?? "", /filename="renamed\.txt"/);
	await override.body?.cancel();

	const clientRoute = await request("GET", `/_matrix/client/v1/media/download/${configuration.server.name}/${mediaIdentifier}`, {
		token: session.accessToken
	});
	assert.equal(clientRoute.status, 200);
	await clientRoute.body?.cancel();

	const unauthenticatedClientRoute = await request("GET", `/_matrix/client/v1/media/download/${configuration.server.name}/${mediaIdentifier}`, {
		token: undefined
	});
	assert.equal(unauthenticatedClientRoute.status, 401);
	await unauthenticatedClientRoute.body?.cancel();

	const missing = await requestJson("GET", `/_matrix/media/v3/download/${configuration.server.name}/doesnotexist`);
	assertError(missing, 404, "M_NOT_FOUND");

	const otherServer = await requestJson("GET", `/_matrix/media/v3/download/other.example/doesnotexist`);
	assert.notEqual(otherServer.status, 200);

	const anonymousUpload = await upload(session, {
		contentType: "text/plain",
		body: "no filename"
	});
	assert.ok(anonymousUpload.startsWith("mxc://"));
});

test("range requests are honoured and invalid ranges handled", async () => {
	const session = await registerUser("media-range");

	const contentUri = await upload(session, {
		filename: "range.txt",
		contentType: "text/plain",
		body: "0123456789"
	});
	const mediaIdentifier = identifierOf(contentUri);
	const path = `/_matrix/media/v3/download/${configuration.server.name}/${mediaIdentifier}`;

	const partial = await request("GET", path, {
		headers: {
			range: "bytes=0-4"
		}
	});
	assert.equal(partial.status, 206);
	assert.equal(partial.headers.get("content-range"), "bytes 0-4/10");
	assert.equal(await partial.text(), "01234");

	const suffix = await request("GET", path, {
		headers: {
			range: "bytes=-3"
		}
	});
	assert.equal(suffix.status, 206);
	assert.equal(suffix.headers.get("content-range"), "bytes 7-9/10");
	assert.equal(await suffix.text(), "789");

	const openEnded = await request("GET", path, {
		headers: {
			range: "bytes=5-"
		}
	});
	assert.equal(openEnded.status, 206);
	assert.equal(await openEnded.text(), "56789");

	const outOfBounds = await request("GET", path, {
		headers: {
			range: "bytes=100-200"
		}
	});
	assert.equal(outOfBounds.status, 416);
	assert.equal(outOfBounds.headers.get("content-range"), "bytes */10");
	assert.equal(await outOfBounds.text(), "");

	const malformed = await request("GET", path, {
		headers: {
			range: "bytes=abc"
		}
	});
	assert.equal(malformed.status, 200);
	assert.equal(await malformed.text(), "0123456789");

	const multiRange = await request("GET", path, {
		headers: {
			range: "bytes=0-1,4-5"
		}
	});
	assert.equal(multiRange.status, 200);
	assert.equal(await multiRange.text(), "0123456789");
});

test("uploads validate filenames, content types and reject SVG", async () => {
	const session = await registerUser("media-validation");

	const invalidFilename = await requestJson("POST", "/_matrix/media/v3/upload?filename=bad%2Fname.txt", {
		token: session.accessToken,
		headers: {
			"content-type": "text/plain"
		},
		rawBody: "content"
	});
	assertError(invalidFilename, 400, "M_INVALID_PARAM");

	const svg = await requestJson("POST", "/_matrix/media/v3/upload", {
		token: session.accessToken,
		headers: {
			"content-type": "image/svg+xml"
		},
		rawBody: "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"
	});
	assertError(svg, 403, "M_FORBIDDEN");

	const disguisedSvg = await requestJson("POST", "/_matrix/media/v3/upload", {
		token: session.accessToken,
		headers: {
			"content-type": "text/plain"
		},
		rawBody: "<?xml version=\"1.0\"?><svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"
	});
	assertError(disguisedSvg, 403, "M_FORBIDDEN");

	const invalidContentType = await requestJson("POST", "/_matrix/media/v3/upload", {
		token: session.accessToken,
		headers: {
			"content-type": "not a content type"
		},
		rawBody: "content"
	});
	assertError(invalidContentType, 400, "M_INVALID_PARAM");

	await assert.rejects(
		() => Media.upload({
			uploader: session.userId,
			filename: null,
			declaredContentType: "text/plain",
			declaredLength: configuration.media.maximumUploadBytes + 1,
			body: null
		}),
		(error: any) => error?.errcode === "M_TOO_LARGE"
	);

	await assert.rejects(
		() => Media.upload({
			uploader: session.userId,
			filename: null,
			declaredContentType: "text/plain",
			declaredLength: undefined,
			body: new ReadableStream({
				start(controller) {
					controller.error(new Error("Stream failure"));
				}
			})
		}),
		(error: any) => error?.errcode === "M_BAD_JSON"
	);
});

test("thumbnails validate query parameters and non-images return 404", async () => {
	const session = await registerUser("media-thumbnail");

	const textUri = await upload(session, {
		filename: "notes.txt",
		contentType: "text/plain",
		body: "not an image"
	});
	const textIdentifier = identifierOf(textUri);

	const notFound = await requestJson("GET", `/_matrix/media/v3/thumbnail/${configuration.server.name}/${textIdentifier}?width=32&height=32`, {
		token: session.accessToken
	});
	assertError(notFound, 404, "M_NOT_FOUND");

	const missingWidth = await requestJson("GET", `/_matrix/media/v3/thumbnail/${configuration.server.name}/${textIdentifier}?height=32`, {
		token: session.accessToken
	});
	assertError(missingWidth, 400, "M_INVALID_PARAM");

	for (const query of ["width=0&height=32", "width=32&height=0", "width=1025&height=32", "width=32&height=1025"]) {
		const invalid = await requestJson("GET", `/_matrix/media/v3/thumbnail/${configuration.server.name}/${textIdentifier}?${query}`, {
			token: session.accessToken
		});
		assertError(invalid, 400, "M_INVALID_PARAM");
	}

	const invalidMethod = await requestJson("GET", `/_matrix/media/v3/thumbnail/${configuration.server.name}/${textIdentifier}?width=32&height=32&method=stretch`, {
		token: session.accessToken
	});
	assertError(invalidMethod, 400, "M_INVALID_PARAM");

	const imageUri = await upload(session, {
		filename: "pixel.png",
		contentType: "image/png",
		body: onePixelPng
	});
	const imageIdentifier = identifierOf(imageUri);

	const thumbnail = await request("GET", `/_matrix/media/v3/thumbnail/${configuration.server.name}/${imageIdentifier}?width=32&height=32&method=crop`, {
		token: session.accessToken
	});
	assert.equal(thumbnail.status, 200, "Thumbnail generation failed");
	assert.equal(thumbnail.headers.get("content-type"), "image/png");
	assert.equal(thumbnail.headers.get("x-content-type-options"), "nosniff");
	assert.ok((await thumbnail.arrayBuffer()).byteLength > 0);

	const download = await request("GET", `/_matrix/media/v3/download/${configuration.server.name}/${imageIdentifier}`);
	assert.equal(download.status, 200);
	assert.equal(download.headers.get("content-type"), "image/png");
	assert.match(download.headers.get("content-disposition") ?? "", /^inline;/);
	await download.body?.cancel();
});

test("preview URLs validate protocols and block local targets", async () => {
	const session = await registerUser("media-preview");
	const path = "/_matrix/media/v3/preview_url";

	const missing = await requestJson("GET", path, {
		token: session.accessToken
	});
	assertError(missing, 400, "M_INVALID_PARAM");

	const invalid = await requestJson("GET", `${path}?url=not%20a%20url`, {
		token: session.accessToken
	});
	assertError(invalid, 400, "M_INVALID_PARAM");

	const fileProtocol = await requestJson("GET", `${path}?url=${encodeURIComponent("file:///etc/passwd")}`, {
		token: session.accessToken
	});
	assertError(fileProtocol, 403, "M_FORBIDDEN");

	const localhost = await requestJson("GET", `${path}?url=${encodeURIComponent("http://localhost:8008/_matrix/client/versions")}`, {
		token: session.accessToken
	});
	assertError(localhost, 403, "M_FORBIDDEN");

	const privateAddress = await requestJson("GET", `${path}?url=${encodeURIComponent("http://192.168.1.1/")}`, {
		token: session.accessToken
	});
	assertError(privateAddress, 403, "M_FORBIDDEN");

	const loopback = await requestJson("GET", `${path}?url=${encodeURIComponent("http://127.0.0.1/")}`, {
		token: session.accessToken
	});
	assertError(loopback, 403, "M_FORBIDDEN");

	const unresolvable = await requestJson("GET", `${path}?url=${encodeURIComponent("https://this-host-does-not-exist.invalid/")}`, {
		token: session.accessToken
	});
	assertError(unresolvable, 404, "M_NOT_FOUND");
});

test("remote media caching serves cached bodies and sanitised headers", async () => {
	const serverName = "remote.example";
	const mediaIdentifier = "RemoteMedia123";

	const upstream = new Response("remote body", {
		status: 200,
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"content-disposition": "attachment; filename=\"remote.txt\"",
			"x-evil-header": "ignored"
		}
	});

	const cached = await Media.cacheRemoteMedia(serverName, mediaIdentifier, upstream);
	assert.equal(cached.status, 200);
	assert.equal(cached.headers.get("content-type"), "text/plain");
	assert.equal(cached.headers.get("x-content-type-options"), "nosniff");
	assert.equal(cached.headers.get("x-evil-header"), null);
	assert.equal(await cached.text(), "remote body");

	const fromCache = await Media.remoteCachedResponse(serverName, mediaIdentifier);
	assert.ok(fromCache);
	assert.equal(fromCache.status, 200);
	assert.equal(fromCache.headers.get("content-type"), "text/plain");
	assert.match(fromCache.headers.get("content-disposition") ?? "", /filename="remote\.txt"/);
	assert.equal(await fromCache.text(), "remote body");

	const ranged = await Media.remoteCachedResponse(serverName, mediaIdentifier, "bytes=0-5");
	assert.ok(ranged);
	assert.equal(ranged.status, 206);
	assert.equal(ranged.headers.get("content-range"), "bytes 0-5/11");
	assert.equal(await ranged.text(), "remote");

	const missing = await Media.remoteCachedResponse(serverName, "NeverCached1");
	assert.equal(missing, undefined);

	const invalidIdentifier = await Media.remoteCachedResponse(serverName, "../etc/passwd");
	assert.equal(invalidIdentifier, undefined);

	const failingBody = new Response(new ReadableStream({
		start(controller) {
			controller.error(new Error("Upstream failure"));
		}
	}), {
		status: 200,
		headers: {
			"content-type": "text/plain"
		}
	});

	const failureIdentifier = "FailingBody1";
	const failing = await Media.cacheRemoteMedia(serverName, failureIdentifier, failingBody);
	assert.equal(failing.status, 200);
	await assert.rejects(async () => {
		await failing.text();
	});

	assert.equal(await Media.remoteCachedResponse(serverName, failureIdentifier), undefined);

	const partialUpstream = new Response("partial", {
		status: 206,
		headers: {
			"content-type": "text/plain",
			"content-range": "bytes 0-6/20"
		}
	});
	const partial = await Media.cacheRemoteMedia(serverName, "PartialBody1", partialUpstream);
	assert.equal(partial.status, 206);
	assert.equal(partial.headers.get("content-range"), "bytes 0-6/20");
	assert.equal(await partial.text(), "partial");
	assert.equal(await Media.remoteCachedResponse(serverName, "PartialBody1"), undefined);
});
