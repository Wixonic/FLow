import { toUint8Array } from "./media-cache-bytes.js";

export class MemoryBackend {
	constructor() {
		this.map = new Map();
	}
	async get(storage_id) {
		return this.map.get(storage_id) ?? null;
	}
	async put(storage_id, record) {
		this.map.set(storage_id, record);
	}
	async delete(storage_id) {
		this.map.delete(storage_id);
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
	requestId(storage_id) {
		return `https://flow-cache.invalid/${encodeURIComponent(storage_id)}`;
	}
	async get(storage_id) {
		const response = await (await this.cache()).match(this.requestId(storage_id));
		if (!response) return null;
		return { bytes: new Uint8Array(await response.arrayBuffer()), contentType: response.headers.get("content-type") };
	}
	async put(storage_id, { bytes, contentType: content_type }) {
		await (await this.cache()).put(this.requestId(storage_id), new Response(bytes, {
			headers: content_type ? { "content-type": content_type } : {}
		}));
	}
	async delete(storage_id) {
		await (await this.cache()).delete(this.requestId(storage_id));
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
	async get(storage_id) {
		const bytes = await this.invoke("media_cache_get", { key: storage_id });
		if (!bytes) return null;
		return { bytes: await toUint8Array(bytes), contentType: null };
	}
	async put(storage_id, { bytes }) {
		await this.invoke("media_cache_put", { key: storage_id, bytes: [...bytes] });
	}
	async delete(storage_id) {
		await this.invoke("media_cache_delete", { key: storage_id });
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
