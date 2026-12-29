export const toUint8Array = async (value) => {
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (typeof Blob !== "undefined" && value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
	if (Array.isArray(value)) return Uint8Array.from(value);
	throw new Error("media-cache: unsupported byte payload");
};

export const sha256Hex = async (text) => {
	const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

const streamBytes = async (bytes, transform) => {
	const stream = new Blob([bytes]).stream().pipeThrough(transform);
	return new Uint8Array(await new Response(stream).arrayBuffer());
};

export const compress = async (bytes) => streamBytes(bytes, new CompressionStream("gzip"));
export const decompress = async (bytes) => streamBytes(bytes, new DecompressionStream("gzip"));

// fetchBytes contract: (url) => Uint8Array | ArrayBuffer | Blob |
// { bytes, contentType }. Plain fetch with an optional bearer token is
// the default for matrix media URLs produced by mxcUrlToHttp.
export const createFetchBytes = ({ accessToken: access_token } = {}) => async (url) => {
	const response = await fetch(url, {
		headers: access_token ? { Authorization: `Bearer ${access_token}` } : undefined
	});
	if (!response.ok) {
		const error = new Error(`media-cache: HTTP ${response.status} for ${url}`);
		error.httpStatus = response.status;
		throw error;
	}
	return { bytes: new Uint8Array(await response.arrayBuffer()), contentType: response.headers.get("content-type") };
};
