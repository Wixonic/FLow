import { resolveStorage } from "./media-cache-settings.js";

const KEY_MATERIAL_KEY = "flow.mediaCache.encryptionKey.v1";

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

// Matrix encrypted attachment decryption (AES-CTR, key/iv/hashes from
// content.file). The counter increments the last 64 bits (spec); if a
// sha256 hash is present it is verified, with a 128-bit fallback.
const base64UrlToBytes = (value) => {
	const base64 = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
	return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
};

export const decryptAttachment = async (ciphertext, encrypted_file) => {
	const subtle = globalThis.crypto?.subtle;
	if (!subtle || !encrypted_file?.key?.k || !encrypted_file?.iv) {
		throw new Error("media-cache: cannot decrypt attachment (missing key/iv)");
	}
	const key = await subtle.importKey(
		"jwk",
		{ kty: "oct", k: encrypted_file.key.k },
		{ name: "AES-CTR" },
		false,
		["decrypt"]
	);
	const iv = base64UrlToBytes(encrypted_file.iv);
	const expected_hash = encrypted_file.hashes?.sha256;
	const expected = expected_hash ? base64UrlToBytes(expected_hash) : null;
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

	let last_error = null;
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
		last_error = new Error("media-cache: attachment hash mismatch");
	} catch (error) {
		last_error = error;
	}
	try {
		const plain = await viaLittleEndian64();
		if (!expected || await matchesHash(plain)) return plain;
	} catch (error) {
		last_error = error;
	}
	throw last_error ?? new Error("media-cache: attachment decryption failed");
};
