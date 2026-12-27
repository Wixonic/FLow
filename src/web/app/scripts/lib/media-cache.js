// Persistent media cache shared by FLow Web and the Tauri desktop app.
//
// Two layers, mirroring Mercury's Collection dedup:
//   L1 (memory)  — concurrent resolves of the same key share one fetch;
//                  object URLs are reused until purge/eviction.
//   L2 (disk)    — blob bytes in a pluggable backend: Tauri appData files
//                  on desktop (survives the app), Cache Storage on web
//                  (best-effort, may be evicted by the browser).
//
// Entries are keyed by mxc URL + variant (thumbnail dimensions/method or
// original). The local index tracks size, kind, last access, pinned flag
// and a server-missing flag so quota/LRU/purge/stats never need the
// network. Because homeserver retention deletes media blobs, cached
// entries double as an archive: fetch policy is hybrid (see
// classifyMediaFetch) — thumbnails/avatars on render, originals on
// open/play, low-priority archival of synced-timeline originals, and
// never a proactive original fetch while paginating history.
//
// Storage pipeline (opt-in encryption, on by default the bytes are
// stored after an opportunistic compression pass):
//   plaintext -> gzip (only if the mime is compressible and smaller)
//             -> AES-GCM (only when encryption is enabled and a key
//                provider is configured; key management — OS keychain
//                on desktop — is injected by the host, see
//                createLocalKeyProvider for the webview-local fallback)

import { registerAnimatedMedia } from "./animation-policy.js";

export const DEFAULT_QUOTA_BYTES = 10 * 1024 ** 3; // 10 GiB
export const QUOTA_POPUP_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;
export const ENCRYPTION_PROMPT_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;

const SETTINGS_KEY = "flow.mediaCache.settings.v1";
const INDEX_KEY = "flow.mediaCache.index.v1";
const KEY_MATERIAL_KEY = "flow.mediaCache.encryptionKey.v1";
const STILL_MAX_DIMENSION = 1024;

const matchesAscii = (bytes, offset, text) => {
	if (offset < 0 || offset + text.length > bytes.length) return false;
	for (let index = 0; index < text.length; index += 1) {
		if (bytes[offset + index] !== text.charCodeAt(index)) return false;
	}
	return true;
};

const hasRiffChunk = (bytes, chunkId) => {
	let offset = 12;
	while (offset + 8 <= bytes.length) {
		if (matchesAscii(bytes, offset, chunkId)) return true;
		const size = (bytes[offset + 4] | (bytes[offset + 5] << 8) | (bytes[offset + 6] << 16) | (bytes[offset + 7] << 24)) >>> 0;
		offset += 8 + size + (size & 1);
	}
	return false;
};

const hasPngChunk = (bytes, chunkId) => {
	let offset = 8;
	while (offset + 12 <= bytes.length) {
		if (matchesAscii(bytes, offset + 4, chunkId)) return true;
		const length = ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
		offset += 12 + length;
	}
	return false;
};

// Only animated raster images need a first-frame still: static PNG/WebP
// and static GIFs keep their normal single-source rendering.
export const isAnimatedImageBytes = (input, contentType = "") => {
	const bytes = input instanceof Uint8Array ? input : new Uint8Array(input ?? []);
	const mime = String(contentType ?? "").split(";")[0].trim().toLowerCase();
	if (mime === "image/gif") {
		if (!(matchesAscii(bytes, 0, "GIF87a") || matchesAscii(bytes, 0, "GIF89a"))) return false;
		let graphicsControls = 0;
		for (let offset = 0; offset + 2 < bytes.length; offset += 1) {
			if (bytes[offset] === 0x21 && bytes[offset + 1] === 0xf9 && bytes[offset + 2] === 0x04) {
				graphicsControls += 1;
				if (graphicsControls > 1) return true;
			}
		}
		return false;
	}
	if (mime === "image/webp") {
		if (!(matchesAscii(bytes, 0, "RIFF") && matchesAscii(bytes, 8, "WEBP"))) return false;
		return hasRiffChunk(bytes, "ANIM");
	}
	if (mime === "image/png" || mime === "image/apng") {
		if (!matchesAscii(bytes, 0, "\x89PNG\r\n\x1a\n")) return false;
		return hasPngChunk(bytes, "acTL");
	}
	return false;
};

const defaultSettings = () => ({
	quotaBytes: DEFAULT_QUOTA_BYTES, // null = unlimited
	autoArchive: true,
	encryptionEnabled: false,
	quotaPopupSnoozeUntil: 0,
	lastQuotaPopupAt: 0,
	encryptionPromptSnoozeUntil: 0,
	encryptionPromptDismissed: false
});

export const createMemoryStorage = () => {
	const map = new Map();
	return {
		getItem: (key) => map.get(key) ?? null,
		setItem: (key, value) => void map.set(key, String(value)),
		removeItem: (key) => void map.delete(key)
	};
};

const resolveStorage = (storage) => {
	if (storage) return storage;
	try {
		if (globalThis.localStorage) return globalThis.localStorage;
	} catch {
		// Access can throw in hardened contexts; fall through to memory.
	}
	return createMemoryStorage();
};

export const loadSettings = (storage) => {
	try {
		const raw = resolveStorage(storage).getItem(SETTINGS_KEY);
		return { ...defaultSettings(), ...(raw ? JSON.parse(raw) : {}) };
	} catch {
		return defaultSettings();
	}
};

export const saveSettings = (storage, settings) => {
	try {
		resolveStorage(storage).setItem(SETTINGS_KEY, JSON.stringify(settings));
	} catch {
		// Persistence is best-effort; in-memory settings still apply.
	}
};

export const shouldShowQuotaPopup = (settings, now = Date.now()) =>
	settings.quotaBytes !== null && now >= (settings.quotaPopupSnoozeUntil ?? 0);

export const shouldShowEncryptionPopup = (settings, now = Date.now()) =>
	!settings.encryptionEnabled
	&& !settings.encryptionPromptDismissed
	&& now >= (settings.encryptionPromptSnoozeUntil ?? 0);

// ---- Keys -----------------------------------------------------------

export const parseMxcUrl = (mxcUrl) => {
	if (typeof mxcUrl !== "string") return null;
	const match = /^mxc:\/\/([^/]+)\/(.+)$/.exec(mxcUrl.trim());
	if (!match) return null;
	return { server: match[1].toLowerCase(), mediaId: match[2] };
};

const variantOf = ({ kind, width, height, method } = {}) => {
	if (kind === "avatar") return `thumb:${width ?? 64}x${height ?? 64}:${method ?? "crop"}`;
	if (kind === "thumbnail" || width || height) return `thumb:${width ?? 96}x${height ?? 96}:${method ?? "scale"}`;
	return "original";
};

// Accepts { mxcUrl } / { server, mediaId } / { url } plus variant fields
// (kind/width/height/method). Generic http(s) media URLs (e.g. the
// thumbnail URLs produced by mapping.js avatarUrl) key on the full URL.
export const mediaCacheKey = (descriptor = {}) => {
	const parsed = descriptor.mxcUrl ? parseMxcUrl(descriptor.mxcUrl) : null;
	const server = (descriptor.server ?? parsed?.server ?? "").toLowerCase();
	const mediaId = descriptor.mediaId ?? parsed?.mediaId ?? "";
	if (server && mediaId) return `mxc:${server}/${encodeURIComponent(mediaId)}:${variantOf(descriptor)}`;
	if (descriptor.url) return `url:${descriptor.url}:${variantOf(descriptor)}`;
	if (descriptor.key) return descriptor.key;
	throw new Error("mediaCacheKey: descriptor needs mxcUrl, server+mediaId, or url");
};

const COMPRESSIBLE_PREFIXES = ["text/", "application/json", "application/xml", "application/javascript"];
const COMPRESSIBLE_EXACT = new Set(["application/pdf", "image/bmp", "image/x-icon", "image/vnd.microsoft.icon"]);

export const isCompressibleMime = (mimetype) => {
	if (!mimetype) return false;
	const mime = String(mimetype).split(";")[0].trim().toLowerCase();
	return COMPRESSIBLE_PREFIXES.some((prefix) => mime.startsWith(prefix)) || COMPRESSIBLE_EXACT.has(mime);
};

// ---- Hybrid fetch policy ---------------------------------------------

// context: where the media is needed. "archive" = fetch and persist now;
// "lazy" = fetch for display (the fetched bytes are still cached, but
// nothing is fetched proactively); "skip" = do not fetch for this
// context (background archival of a non-pinned history original).
export const classifyMediaFetch = (context, { autoArchive = true, pinned = false } = {}) => {
	switch (context) {
		case "avatar":
		case "thumbnail-render":
			return { action: "archive", variant: "thumbnail", priority: "high" };
		case "history-thumbnail":
			return { action: "archive", variant: "thumbnail", priority: "low" };
		case "original-open":
		case "original-play":
			return { action: "archive", variant: "original", priority: "high" };
		case "timeline-archive":
			return autoArchive
				? { action: "archive", variant: "original", priority: "low" }
				: { action: "skip", variant: "original", priority: "low" };
		case "history-original":
			return pinned
				? { action: "archive", variant: "original", priority: "low" }
				: { action: "skip", variant: "original", priority: "low" };
		default:
			return { action: "lazy", variant: "original", priority: "normal" };
	}
};

// ---- Backends ---------------------------------------------------------

const toUint8Array = async (value) => {
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (typeof Blob !== "undefined" && value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
	if (Array.isArray(value)) return Uint8Array.from(value);
	throw new Error("media-cache: unsupported byte payload");
};

const sha256Hex = async (text) => {
	const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

export class MemoryBackend {
	constructor() {
		this.map = new Map();
	}
	async get(storageId) {
		return this.map.get(storageId) ?? null;
	}
	async put(storageId, record) {
		this.map.set(storageId, record);
	}
	async delete(storageId) {
		this.map.delete(storageId);
	}
	async clear() {
		this.map.clear();
	}
}

export class CacheStorageBackend {
	constructor(name = "flow-media-v1") {
		this.name = name;
		this.cachePromise = null;
	}
	async cache() {
		this.cachePromise ??= globalThis.caches.open(this.name);
		return this.cachePromise;
	}
	requestId(storageId) {
		return `https://flow-cache.invalid/${encodeURIComponent(storageId)}`;
	}
	async get(storageId) {
		const response = await (await this.cache()).match(this.requestId(storageId));
		if (!response) return null;
		return { bytes: new Uint8Array(await response.arrayBuffer()), contentType: response.headers.get("content-type") };
	}
	async put(storageId, { bytes, contentType }) {
		await (await this.cache()).put(this.requestId(storageId), new Response(bytes, {
			headers: contentType ? { "content-type": contentType } : {}
		}));
	}
	async delete(storageId) {
		await (await this.cache()).delete(this.requestId(storageId));
	}
	async clear() {
		await globalThis.caches.delete(this.name);
		this.cachePromise = null;
	}
}

// Desktop backend: files under appData/cache/media via the Rust commands
// in src/app/src-tauri/src/lib.rs (media_cache_get/put/delete/clear).
// Keys travel as strings; filenames are hex-encoded key ids on the Rust
// side, so no path traversal is possible from JS.
export class TauriBackend {
	constructor(invoke) {
		this.invoke = invoke ?? globalThis.__TAURI__?.core?.invoke;
	}
	available() {
		return typeof this.invoke === "function";
	}
	async get(storageId) {
		const bytes = await this.invoke("media_cache_get", { key: storageId });
		if (!bytes) return null;
		return { bytes: await toUint8Array(bytes), contentType: null };
	}
	async put(storageId, { bytes }) {
		await this.invoke("media_cache_put", { key: storageId, bytes: [...bytes] });
	}
	async delete(storageId) {
		await this.invoke("media_cache_delete", { key: storageId });
	}
	async clear() {
		await this.invoke("media_cache_clear");
	}
}

export const createDefaultBackend = () => {
	const tauri = new TauriBackend();
	if (tauri.available()) return tauri;
	if (typeof globalThis.caches !== "undefined") return new CacheStorageBackend();
	return new MemoryBackend();
};

// ---- Byte pipelines (compression / encryption) ------------------------

const streamBytes = async (bytes, transform) => {
	const stream = new Blob([bytes]).stream().pipeThrough(transform);
	return new Uint8Array(await new Response(stream).arrayBuffer());
};

const compress = async (bytes) => streamBytes(bytes, new CompressionStream("gzip"));
const decompress = async (bytes) => streamBytes(bytes, new DecompressionStream("gzip"));

// WebCrypto AES-GCM key provider with the raw key kept in (webview-local)
// storage. This is the fallback; on desktop the key should move to the
// OS keychain (roadmap M10) — the provider interface is the seam.
export const createLocalKeyProvider = (storage) => async () => {
	const resolved = resolveStorage(storage);
	const existing = resolved.getItem(KEY_MATERIAL_KEY);
	if (existing) {
		const raw = Uint8Array.from(atob(existing), (char) => char.charCodeAt(0));
		return globalThis.crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
	}
	const key = await globalThis.crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
	const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", key));
	resolved.setItem(KEY_MATERIAL_KEY, btoa(String.fromCharCode(...raw)));
	return key;
};

// fetchBytes contract: (url) => Uint8Array | ArrayBuffer | Blob |
// { bytes, contentType }. Plain fetch with an optional bearer token is
// the default for matrix media URLs produced by mxcUrlToHttp.
export const createFetchBytes = ({ accessToken } = {}) => async (url) => {
	const response = await fetch(url, {
		headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined
	});
	if (!response.ok) {
		const error = new Error(`media-cache: HTTP ${response.status} for ${url}`);
		error.httpStatus = response.status;
		throw error;
	}
	return { bytes: new Uint8Array(await response.arrayBuffer()), contentType: response.headers.get("content-type") };
};

// Matrix encrypted attachment decryption (AES-CTR, key/iv/hashes from
// content.file). The counter increments the last 64 bits (spec); if a
// sha256 hash is present it is verified, with a 128-bit fallback.
const base64UrlToBytes = (value) => {
	const base64 = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
	return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
};

export const decryptAttachment = async (ciphertext, encryptedFile) => {
	const subtle = globalThis.crypto?.subtle;
	if (!subtle || !encryptedFile?.key?.k || !encryptedFile?.iv) {
		throw new Error("media-cache: cannot decrypt attachment (missing key/iv)");
	}
	const key = await subtle.importKey(
		"jwk",
		{ kty: "oct", k: encryptedFile.key.k },
		{ name: "AES-CTR" },
		false,
		["decrypt"]
	);
	const iv = base64UrlToBytes(encryptedFile.iv);
	const expectedHash = encryptedFile.hashes?.sha256;
	const expected = expectedHash ? base64UrlToBytes(expectedHash) : null;
	const matchesHash = async (bytes) => {
		if (!expected) return true;
		const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
		return expected.length === digest.length && expected.every((byte, index) => byte === digest[index]);
	};

	const viaWebCrypto = async () => new Uint8Array(await subtle.decrypt({ name: "AES-CTR", counter: iv, length: 64 }, key, ciphertext));

	// Manual CTR with a little-endian 64-bit counter (bytes 8..15,
	// least significant first): some senders use this instead of the
	// WebCrypto big-endian increment. Per-block AES via length:0
	// (counter used as-is for a single block), XOR locally.
	const viaLittleEndian64 = async () => {
		const plain = new Uint8Array(ciphertext.length);
		const counter = new Uint8Array(iv);
		const zeroes = new Uint8Array(16);
		for (let offset = 0; offset < ciphertext.length; offset += 16) {
			const keystream = new Uint8Array(await subtle.encrypt({ name: "AES-CTR", counter, length: 0 }, key, zeroes));
			const block = ciphertext.slice(offset, offset + 16);
			for (let i = 0; i < block.length; i++) plain[offset + i] = block[i] ^ keystream[i];
			for (let i = 8; i < 16; i++) {
				counter[i] += 1;
				if (counter[i] !== 0) break;
			}
		}
		return plain;
	};

	let lastError = null;
	// Fast path first (spec-mode increment, single call).
	try {
		const plain = await viaWebCrypto();
		if (!expected || await matchesHash(plain)) return plain;
		// Some senders hash the ciphertext by mistake; if that hash
		// matches, the decryption above is still the right plaintext.
		if (await matchesHash(ciphertext)) {
			console.warn("media-cache: attachment hash covers ciphertext, accepting decryption");
			return plain;
		}
		lastError = new Error("media-cache: attachment hash mismatch");
	} catch (error) {
		lastError = error;
	}
	try {
		const plain = await viaLittleEndian64();
		if (!expected || await matchesHash(plain)) return plain;
	} catch (error) {
		lastError = error;
	}
	throw lastError ?? new Error("media-cache: attachment decryption failed");
};

// ---- MediaCache --------------------------------------------------------

export class MediaCache {
	constructor({ backend, fetchBytes, storage, encryptionKeyProvider, onQuotaExceeded, onEncryptionNeeded, now } = {}) {
		this.backend = backend ?? null; // resolved lazily in init()
		this.fetchBytes = fetchBytes ?? createFetchBytes();
		this.storage = resolveStorage(storage);
		this.encryptionKeyProvider = encryptionKeyProvider ?? null;
		this.onQuotaExceeded = onQuotaExceeded ?? null;
		this.onEncryptionNeeded = onEncryptionNeeded ?? null;
		this.now = now ?? (() => Date.now());
		this.settings = loadSettings(this.storage);
		this.index = new Map();
		this.pending = new Map(); // L1 dedup: key -> Promise<record>
		this.objectUrls = new Map(); // L1: key -> blob URL
		this.stillObjectUrls = new Map(); // L1: key -> Promise<blob URL | null> (first frame)
		this.animatedKinds = new Map(); // L1: key -> whether the bytes are animated
		this.storageIds = new Map();
		this.initialized = false;
	}

	async init() {
		if (this.initialized) return this;
		this.backend ??= createDefaultBackend();
		this.settings = loadSettings(this.storage);
		try {
			const raw = this.storage.getItem(INDEX_KEY);
			for (const entry of raw ? JSON.parse(raw) : []) this.index.set(entry.key, entry);
		} catch {
			this.index.clear();
		}
		this.initialized = true;
		return this;
	}

	configure(options = {}) {
		if (options.backend) this.backend = options.backend;
		if (options.fetchBytes) this.fetchBytes = options.fetchBytes;
		if (options.encryptionKeyProvider) this.encryptionKeyProvider = options.encryptionKeyProvider;
		if (options.onQuotaExceeded) this.onQuotaExceeded = options.onQuotaExceeded;
		if (options.onEncryptionNeeded) this.onEncryptionNeeded = options.onEncryptionNeeded;
		if (options.storage && options.storage !== this.storage) {
			this.storage = resolveStorage(options.storage);
			this.settings = loadSettings(this.storage);
		}
		return this.init();
	}

	setEncryptionKeyProvider(provider) {
		this.encryptionKeyProvider = provider;
	}

	persistIndex() {
		try {
			this.storage.setItem(INDEX_KEY, JSON.stringify([...this.index.values()]));
		} catch {
			// Index persistence is best-effort (quota errors surface on use).
		}
	}

	updateSettings(patch) {
		this.settings = { ...this.settings, ...patch };
		saveSettings(this.storage, this.settings);
		return this.settings;
	}

	async storageId(key) {
		if (!this.storageIds.has(key)) this.storageIds.set(key, await sha256Hex(key));
		return this.storageIds.get(key);
	}

	stats() {
		let storedBytes = 0;
		let originalBytes = 0;
		let pinnedBytes = 0;
		const byKind = {};
		for (const entry of this.index.values()) {
			storedBytes += entry.storedBytes ?? 0;
			originalBytes += entry.sizeBytes ?? 0;
			if (entry.pinned) pinnedBytes += entry.storedBytes ?? 0;
			byKind[entry.kind ?? "original"] = (byKind[entry.kind ?? "original"] ?? 0) + 1;
		}
		return {
			count: this.index.size,
			storedBytes,
			originalBytes,
			pinnedBytes,
			evictableBytes: storedBytes - pinnedBytes,
			serverMissingCount: [...this.index.values()].filter((entry) => entry.serverMissing).length,
			byKind,
			quotaBytes: this.settings.quotaBytes
		};
	}

	async encodeForStore(bytes, contentType) {
		let data = bytes;
		let codec = "none";
		if (isCompressibleMime(contentType) && typeof CompressionStream !== "undefined") {
			try {
				const compressed = await compress(bytes);
				if (compressed.length < data.length) {
					data = compressed;
					codec = "gzip";
				}
			} catch {
				// Keep raw bytes; compression is opportunistic.
			}
		}
		let encrypted = false;
		if (this.settings.encryptionEnabled && this.encryptionKeyProvider && globalThis.crypto?.subtle) {
			const key = await this.encryptionKeyProvider();
			const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
			const cipher = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data));
			data = new Uint8Array([...iv, ...cipher]);
			encrypted = true;
		}
		return { bytes: data, codec, encrypted };
	}

	async decodeFromStore(storedBytes, entry) {
		let data = storedBytes;
		if (entry.encrypted) {
			const key = await this.encryptionKeyProvider?.();
			if (!key) throw new Error("media-cache: encrypted entry but no key provider configured");
			const iv = data.slice(0, 12);
			data = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data.slice(12)));
		}
		if (entry.codec === "gzip") data = await decompress(data);
		return data;
	}

	async enforceQuota() {
		const quota = this.settings.quotaBytes;
		if (quota === null || quota === undefined) return [];
		const evicted = [];
		let total = this.stats().storedBytes;
		if (total <= quota) return evicted;
		// Archive-only entries (server copy gone) are never auto-evicted:
		// exceeding the quota with only those left surfaces the popup
		// instead of silently destroying the sole copy.
		const candidates = [...this.index.values()]
			.filter((entry) => !entry.pinned && !entry.serverMissing)
			.sort((a, b) => (a.lastAccessAt ?? 0) - (b.lastAccessAt ?? 0));
		for (const entry of candidates) {
			if (total <= quota) break;
			await this.removeEntry(entry.key);
			total -= entry.storedBytes ?? 0;
			evicted.push(entry.key);
		}
		return evicted;
	}

	async checkQuota({ notify = true } = {}) {
		const stats = this.stats();
		if (stats.quotaBytes !== null && stats.storedBytes >= stats.quotaBytes) {
			if (notify && shouldShowQuotaPopup(this.settings, this.now()) && this.onQuotaExceeded) {
				this.onQuotaExceeded(stats);
			}
		}
		return stats;
	}

	async removeEntry(key) {
		const entry = this.index.get(key);
		if (!entry) return false;
		await this.backend.delete(entry.storageId);
		this.revokeObjectUrl(key);
		this.revokeStillObjectUrl(key);
		this.animatedKinds.delete(key);
		this.index.delete(key);
		this.persistIndex();
		return true;
	}

	revokeObjectUrl(key) {
		const url = this.objectUrls.get(key);
		if (url && typeof URL !== "undefined" && URL.revokeObjectURL) URL.revokeObjectURL(url);
		this.objectUrls.delete(key);
	}

	revokeStillObjectUrl(key) {
		const pending = this.stillObjectUrls.get(key);
		this.stillObjectUrls.delete(key);
		if (!pending) return;
		void Promise.resolve(pending).then((url) => {
			if (url && typeof URL !== "undefined" && URL.revokeObjectURL) URL.revokeObjectURL(url);
		}).catch(() => {});
	}

	isAnimatedRecord(record) {
		if (!record) return false;
		if (!this.animatedKinds.has(record.key)) {
			this.animatedKinds.set(record.key, isAnimatedImageBytes(record.bytes, record.contentType));
		}
		return this.animatedKinds.get(record.key);
	}

	ensureObjectUrl(record) {
		if (!record) return null;
		if (!this.objectUrls.has(record.key)) {
			if (typeof URL === "undefined" || !URL.createObjectURL) return null;
			this.objectUrls.set(record.key, URL.createObjectURL(new Blob([record.bytes], { type: record.contentType ?? undefined })));
		}
		return this.objectUrls.get(record.key);
	}

	// Core resolve: returns decoded plaintext bytes. `descriptor` carries
	// mxcUrl/url + variant fields + fetchUrl (the http(s) URL to fetch on
	// a miss) + context (hybrid policy) + contentType + encryptedSource
	// (plaintext obtained by decrypting an E2EE attachment).
	async resolveBytes(descriptor = {}) {
		await this.init();
		const key = mediaCacheKey(descriptor);
		if (this.pending.has(key)) return this.pending.get(key);

		const promise = (async () => {
			const policy = descriptor.context
				? classifyMediaFetch(descriptor.context, { autoArchive: this.settings.autoArchive, pinned: descriptor.pinned ?? false })
				: { action: "lazy", variant: "original" };
			const entry = this.index.get(key);
			if (entry) {
				const stored = await this.backend.get(entry.storageId);
				if (stored) {
					entry.lastAccessAt = this.now();
					if (descriptor.pinned) entry.pinned = true;
					this.persistIndex();
					const bytes = await this.decodeFromStore(await toUint8Array(stored.bytes), entry);
					return { bytes, contentType: entry.contentType ?? stored.contentType, key, fromCache: true };
				}
				this.index.delete(key); // index/backend divergence: treat as miss
			}
			// Background archival contexts skip the fetch entirely when
			// auto-archive is off (or the item is an unpinned history
			// original); cache hits above are still served.
			if (policy.action === "skip") return null;
			if (!descriptor.fetchUrl) return null;

			const fetched = await this.fetchBytes(descriptor.fetchUrl);
			const isRecord = fetched && typeof fetched === "object" && "bytes" in fetched;
			let bytes = await toUint8Array(isRecord ? fetched.bytes : fetched);
			// E2EE attachments arrive as ciphertext: decrypt before
			// caching/serving so the cache only holds plaintext.
			if (descriptor.encryptedFile) {
				bytes = await decryptAttachment(bytes, descriptor.encryptedFile);
			}
			const contentType = descriptor.contentType ?? (isRecord ? fetched.contentType : null) ?? null;

			if (descriptor.encryptedSource && !this.settings.encryptionEnabled) {
				this.onEncryptionNeeded?.({ key, contentType });
			}
			await this.storeBytes(key, bytes, { ...descriptor, contentType });
			return { bytes, contentType, key, fromCache: false };
		})().finally(() => this.pending.delete(key));

		this.pending.set(key, promise);
		return promise;
	}

	async storeBytes(key, bytes, descriptor = {}) {
		await this.init();
		const plain = await toUint8Array(bytes);
		const contentType = descriptor.contentType ?? null;
		const { bytes: stored, codec, encrypted } = await this.encodeForStore(plain, contentType);
		const storageId = await this.storageId(key);
		await this.backend.put(storageId, { bytes: stored, contentType });
		const parsed = descriptor.mxcUrl ? parseMxcUrl(descriptor.mxcUrl) : null;
		const now = this.now();
		this.index.set(key, {
			key,
			storageId,
			kind: descriptor.kind ?? (descriptor.width || descriptor.height ? "thumbnail" : "original"),
			server: descriptor.server ?? parsed?.server ?? null,
			mediaId: descriptor.mediaId ?? parsed?.mediaId ?? null,
			contentType,
			sizeBytes: plain.length,
			storedBytes: stored.length,
			codec,
			encrypted,
			pinned: descriptor.pinned ?? false,
			serverMissing: false,
			createdAt: now,
			lastAccessAt: now
		});
		this.persistIndex();
		// Popup first (pre-eviction stats), then LRU enforcement.
		await this.checkQuota();
		await this.enforceQuota();
	}

	async getObjectUrl(descriptor) {
		return this.ensureObjectUrl(await this.resolveBytes(descriptor));
	}

	// Augment an <img>: swap its src for the cached blob URL once
	// resolved; fall back to the direct URL when the cache is
	// unavailable (direct fetches still benefit from the server's
	// immutable Cache-Control on media).
	async bindImage(img, fetchUrl, descriptor = {}) {
		if (!img || !fetchUrl) return false;
		try {
			const url = await this.getObjectUrl({ ...descriptor, url: fetchUrl, fetchUrl, context: descriptor.context ?? "thumbnail-render" });
			if (url) {
				img.src = url;
				return true;
			}
		} catch (error) {
			// Cache failure: fall through to the direct URL.
			if (descriptor.encryptedFile) console.warn("media-cache: encrypted bindImage failed, falling back to direct URL", error);
		}
		img.src = fetchUrl;
		return false;
	}

	stillObjectUrlForRecord(record) {
		if (!record || !this.isAnimatedRecord(record)) return Promise.resolve(null);
		if (!this.stillObjectUrls.has(record.key)) {
			const extraction = (async () => {
				if (typeof createImageBitmap !== "function" || typeof document === "undefined") return null;
				const bitmap = await createImageBitmap(new Blob([record.bytes], { type: record.contentType ?? undefined }));
				try {
					const canvas = document.createElement("canvas");
					const scale = Math.min(1, STILL_MAX_DIMENSION / Math.max(bitmap.width || 1, bitmap.height || 1));
					canvas.width = Math.max(1, Math.round(bitmap.width * scale));
					canvas.height = Math.max(1, Math.round(bitmap.height * scale));
					const context = canvas.getContext("2d");
					if (!context) return null;
					context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
					const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
					return blob && typeof URL !== "undefined" && URL.createObjectURL ? URL.createObjectURL(blob) : null;
				} finally {
					bitmap.close?.();
				}
			})().catch(() => null);
			this.stillObjectUrls.set(record.key, extraction);
		}
		return this.stillObjectUrls.get(record.key);
	}

	// First-frame still for animated raster types only, extracted from
	// the cached bytes (GIF/WebP/APNG decode to their first frame
	// through createImageBitmap). Returns null for static types and
	// whenever extraction is unavailable; callers then keep the
	// animated/original rendering as-is.
	async getStillObjectUrl(descriptor = {}) {
		return this.stillObjectUrlForRecord(await this.resolveBytes(descriptor));
	}

	// Like bindImage, but animated images swap between their extracted
	// still frame and the animated original under the animation policy
	// (see animation-policy.js). Static images keep the plain bindImage
	// path (no canvas re-encode, no policy registration).
	// `options.kind` is "gif" (media) or "avatar"; `options.hoverContext`
	// overrides the hover container.
	async bindAnimatedImage(img, fetchUrl, descriptor = {}, { kind = "gif", hoverContext = null } = {}) {
		if (!img || !fetchUrl) return false;
		try {
			const resolvedDescriptor = { ...descriptor, url: fetchUrl, fetchUrl, context: descriptor.context ?? "thumbnail-render" };
			const record = await this.resolveBytes(resolvedDescriptor);
			const url = this.ensureObjectUrl(record);
			if (url) {
				if (!this.isAnimatedRecord(record)) {
					img.src = url;
					return true;
				}
				const stillUrl = await this.stillObjectUrlForRecord(record).catch(() => null);
				if (!stillUrl) {
					img.src = url;
					return true;
				}
				registerAnimatedMedia(img, {
					kind,
					hoverContext,
					onAnimate: (animate) => {
						const next = animate ? url : stillUrl;
						if (img.src !== next) img.src = next;
					}
				});
				return true;
			}
		} catch (error) {
			if (descriptor.encryptedFile) console.warn("media-cache: encrypted bindAnimatedImage failed, falling back to direct URL", error);
		}
		img.src = fetchUrl;
		return false;
	}

	async setPinned(keyOrDescriptor, pinned = true) {
		await this.init();
		const key = typeof keyOrDescriptor === "string" ? keyOrDescriptor : mediaCacheKey(keyOrDescriptor);
		const entry = this.index.get(key);
		if (!entry) return false;
		entry.pinned = pinned;
		this.persistIndex();
		return true;
	}

	async markServerMissing(keyOrDescriptor) {
		await this.init();
		const key = typeof keyOrDescriptor === "string" ? keyOrDescriptor : mediaCacheKey(keyOrDescriptor);
		const entry = this.index.get(key);
		if (!entry) return false;
		entry.serverMissing = true;
		this.persistIndex();
		return true;
	}

	// Re-encode every stored entry under the current settings (used when
	// the encryption opt-in is toggled). Entries are rewritten in place
	// under their existing storage id; reading stays format-based
	// (entry.codec / entry.encrypted), so a plain and an encrypted entry
	// can coexist while a migration is in flight.
	async migrateEncryption() {
		await this.init();
		let migrated = 0;
		for (const entry of [...this.index.values()]) {
			const stored = await this.backend.get(entry.storageId);
			if (!stored) {
				this.index.delete(entry.key);
				continue;
			}
			const bytes = await this.decodeFromStore(await toUint8Array(stored.bytes), entry);
			const encoded = await this.encodeForStore(bytes, entry.contentType);
			await this.backend.put(entry.storageId, { bytes: encoded.bytes, contentType: entry.contentType });
			entry.codec = encoded.codec;
			entry.encrypted = encoded.encrypted;
			entry.storedBytes = encoded.bytes.length;
			this.persistIndex();
			migrated++;
		}
		return migrated;
	}

	// mode: "all" | "thumbnails" | "unpinned" | "olderThan" | "server"
	async purge({ mode = "all", olderThan = null, server = null } = {}) {
		await this.init();
		const now = this.now();
		const victims = [];
		for (const entry of this.index.values()) {
			if (mode === "thumbnails" && entry.kind !== "thumbnail" && entry.kind !== "avatar") continue;
			if (mode === "unpinned" && entry.pinned) continue;
			if (mode === "olderThan" && (olderThan === null || (entry.lastAccessAt ?? 0) >= now - olderThan)) continue;
			if (mode === "server" && entry.server !== server) continue;
			victims.push(entry.key);
		}
		for (const key of victims) await this.removeEntry(key);
		if (mode === "all" && victims.length === 0) await this.backend.clear();
		this.persistIndex();
		return { removed: victims.length, stats: this.stats() };
	}

	async clear() {
		await this.init();
		await this.backend.clear();
		for (const key of new Set([...this.objectUrls.keys(), ...this.stillObjectUrls.keys()])) {
			this.revokeObjectUrl(key);
			this.revokeStillObjectUrl(key);
		}
		this.animatedKinds.clear();
		this.index.clear();
		this.persistIndex();
		return this.stats();
	}
}

// Shared singleton: configured once from main.js (backend + fetchBytes +
// popup callbacks), then used by avatars/message rendering/settings UI.
export const mediaCache = new MediaCache();

export const configureMediaCache = (options) => mediaCache.configure(options);
