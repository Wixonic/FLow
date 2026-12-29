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
import { isAnimatedImageBytes } from "./media-animation.js";
import { createDefaultBackend } from "./media-cache-backends.js";
import { compress, createFetchBytes, decompress, sha256Hex, toUint8Array } from "./media-cache-bytes.js";
import { createLocalKeyProvider, decryptAttachment } from "./media-cache-encryption.js";
import { classifyMediaFetch, isCompressibleMime, mediaCacheKey, parseMxcUrl } from "./media-cache-policy.js";
import { loadSettings, resolveStorage, saveSettings, shouldShowQuotaPopup } from "./media-cache-settings.js";

export { isAnimatedImageBytes } from "./media-animation.js";
export { CacheStorageBackend, createDefaultBackend, MemoryBackend, TauriBackend } from "./media-cache-backends.js";
export { createFetchBytes } from "./media-cache-bytes.js";
export { createLocalKeyProvider, decryptAttachment } from "./media-cache-encryption.js";
export { classifyMediaFetch, isCompressibleMime, mediaCacheKey, parseMxcUrl } from "./media-cache-policy.js";
export { createMemoryStorage, DEFAULT_QUOTA_BYTES, ENCRYPTION_PROMPT_SNOOZE_MS, loadSettings, QUOTA_POPUP_SNOOZE_MS, saveSettings, shouldShowEncryptionPopup, shouldShowQuotaPopup } from "./media-cache-settings.js";

const INDEX_KEY = "flow.mediaCache.index.v1";
const STILL_MAX_DIMENSION = 1024;

export class MediaCache {
	constructor({ backend, fetchBytes: fetch_bytes, storage, encryptionKeyProvider: encryption_key_provider, onQuotaExceeded: on_quota_exceeded, onEncryptionNeeded: on_encryption_needed, now } = {}) {
		this.backend = backend ?? null; // resolved lazily in init()
		this.fetchBytes = fetch_bytes ?? createFetchBytes();
		this.storage = resolveStorage(storage);
		this.encryptionKeyProvider = encryption_key_provider ?? null;
		this.onQuotaExceeded = on_quota_exceeded ?? null;
		this.onEncryptionNeeded = on_encryption_needed ?? null;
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
		let stored_bytes = 0;
		let original_bytes = 0;
		let pinned_bytes = 0;
		const by_kind = {};
		for (const entry of this.index.values()) {
			stored_bytes += entry.storedBytes ?? 0;
			original_bytes += entry.sizeBytes ?? 0;
			if (entry.pinned) pinned_bytes += entry.storedBytes ?? 0;
			by_kind[entry.kind ?? "original"] = (by_kind[entry.kind ?? "original"] ?? 0) + 1;
		}
		return {
			count: this.index.size,
			storedBytes: stored_bytes,
			originalBytes: original_bytes,
			pinnedBytes: pinned_bytes,
			evictableBytes: stored_bytes - pinned_bytes,
			serverMissingCount: [...this.index.values()].filter((entry) => entry.serverMissing).length,
			byKind: by_kind,
			quotaBytes: this.settings.quotaBytes
		};
	}

	async encodeForStore(bytes, content_type) {
		let data = bytes;
		let codec = "none";
		if (isCompressibleMime(content_type) && typeof CompressionStream !== "undefined") {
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

	async decodeFromStore(stored_bytes, entry) {
		let data = stored_bytes;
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
			const is_record = fetched && typeof fetched === "object" && "bytes" in fetched;
			let bytes = await toUint8Array(is_record ? fetched.bytes : fetched);
			// E2EE attachments arrive as ciphertext: decrypt before
			// caching/serving so the cache only holds plaintext.
			if (descriptor.encryptedFile) {
				bytes = await decryptAttachment(bytes, descriptor.encryptedFile);
			}
			const content_type = descriptor.contentType ?? (is_record ? fetched.contentType : null) ?? null;

			if (descriptor.encryptedSource && !this.settings.encryptionEnabled) {
				this.onEncryptionNeeded?.({ key, contentType: content_type });
			}
			await this.storeBytes(key, bytes, { ...descriptor, contentType: content_type });
			return { bytes, contentType: content_type, key, fromCache: false };
		})().finally(() => this.pending.delete(key));

		this.pending.set(key, promise);
		return promise;
	}

	async storeBytes(key, bytes, descriptor = {}) {
		await this.init();
		const plain = await toUint8Array(bytes);
		const content_type = descriptor.contentType ?? null;
		const { bytes: stored, codec, encrypted } = await this.encodeForStore(plain, content_type);
		const storage_id = await this.storageId(key);
		await this.backend.put(storage_id, { bytes: stored, contentType: content_type });
		const parsed = descriptor.mxcUrl ? parseMxcUrl(descriptor.mxcUrl) : null;
		const now = this.now();
		this.index.set(key, {
			key,
			storageId: storage_id,
			kind: descriptor.kind ?? (descriptor.width || descriptor.height ? "thumbnail" : "original"),
			server: descriptor.server ?? parsed?.server ?? null,
			mediaId: descriptor.mediaId ?? parsed?.mediaId ?? null,
			contentType: content_type,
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
	async bindImage(img, fetch_url, descriptor = {}) {
		if (!img || !fetch_url) return false;
		try {
			const url = await this.getObjectUrl({ ...descriptor, url: fetch_url, fetchUrl: fetch_url, context: descriptor.context ?? "thumbnail-render" });
			if (url) {
				img.src = url;
				return true;
			}
		} catch (error) {
			// Cache failure: fall through to the direct URL.
			if (descriptor.encryptedFile) console.warn("media-cache: encrypted bindImage failed, falling back to direct URL", error);
		}
		img.src = fetch_url;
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
	async bindAnimatedImage(img, fetch_url, descriptor = {}, { kind = "gif", hoverContext: hover_context = null } = {}) {
		if (!img || !fetch_url) return false;
		try {
			const resolved_descriptor = { ...descriptor, url: fetch_url, fetchUrl: fetch_url, context: descriptor.context ?? "thumbnail-render" };
			const record = await this.resolveBytes(resolved_descriptor);
			const url = this.ensureObjectUrl(record);
			if (url) {
				if (!this.isAnimatedRecord(record)) {
					img.src = url;
					return true;
				}
				const still_url = await this.stillObjectUrlForRecord(record).catch(() => null);
				if (!still_url) {
					img.src = url;
					return true;
				}
				registerAnimatedMedia(img, {
					kind,
					hoverContext: hover_context,
					onAnimate: (animate) => {
						const next = animate ? url : still_url;
						if (img.src !== next) img.src = next;
					}
				});
				return true;
			}
		} catch (error) {
			if (descriptor.encryptedFile) console.warn("media-cache: encrypted bindAnimatedImage failed, falling back to direct URL", error);
		}
		img.src = fetch_url;
		return false;
	}

	async setPinned(key_or_descriptor, pinned = true) {
		await this.init();
		const key = typeof key_or_descriptor === "string" ? key_or_descriptor : mediaCacheKey(key_or_descriptor);
		const entry = this.index.get(key);
		if (!entry) return false;
		entry.pinned = pinned;
		this.persistIndex();
		return true;
	}

	async markServerMissing(key_or_descriptor) {
		await this.init();
		const key = typeof key_or_descriptor === "string" ? key_or_descriptor : mediaCacheKey(key_or_descriptor);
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
	async purge({ mode = "all", olderThan: older_than = null, server = null } = {}) {
		await this.init();
		const now = this.now();
		const victims = [];
		for (const entry of this.index.values()) {
			if (mode === "thumbnails" && entry.kind !== "thumbnail" && entry.kind !== "avatar") continue;
			if (mode === "unpinned" && entry.pinned) continue;
			if (mode === "olderThan" && (older_than === null || (entry.lastAccessAt ?? 0) >= now - older_than)) continue;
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
