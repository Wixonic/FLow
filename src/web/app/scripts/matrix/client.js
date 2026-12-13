import { createClient, IndexedDBStore, preloadRustCrypto } from "matrix-js-sdk";
import { initAsync } from "@matrix-org/matrix-sdk-crypto-wasm";
// Not re-exported from the SDK entry point in this version; deep imports
// (the package has no "exports" map) keep recovery-key decoding exact.
import { deriveRecoveryKeyFromPassphrase } from "matrix-js-sdk/lib/crypto-api/key-passphrase.js";
import { decodeRecoveryKey } from "matrix-js-sdk/lib/crypto-api/recovery-key.js";

// The WASM is copied to /app/pkg/ at Website build time (see .eleventy.js
// eleventy.after). Pass its URL explicitly: once bundled, the SDK's default
// URL would resolve next to the emitted chunk, not under /app/pkg/.
const WASM_URL = new URL("/app/pkg/matrix_sdk_crypto_wasm_bg.wasm", globalThis.location.href).href;

let cryptoReady = null;

export const preloadCrypto = async () => {
	cryptoReady ??= (async () => {
		await initAsync(WASM_URL);
		await preloadRustCrypto();
	})();
	return cryptoReady;
};

const SESSION_KEY = "flow.session.v1";

export const loadSession = () => {
	try {
		const raw = localStorage.getItem(SESSION_KEY);
		return raw ? JSON.parse(raw) : null;
	} catch {
		return null;
	}
};

const saveSession = (session) => {
	try {
		localStorage.setItem(SESSION_KEY, JSON.stringify(session));
	} catch {
		// Storage unavailable (private mode): session just won't persist.
	}
};

export const clearSession = () => {
	try {
		localStorage.removeItem(SESSION_KEY);
	} catch {
		// Ignore.
	}
};

// -- Secret storage (recovery key) --------------------------------------
//
// The account's megolm key backup is encrypted with a backup key kept
// in server-side secret storage under the default recovery key. The
// SDK asks for that key through the cryptoCallbacks below; we cache it
// in sessionStorage (tab-scoped: survives reloads, gone when the tab
// closes) so the user only has to unlock once per tab session. The
// restored room keys themselves live in the crypto IndexedDB store.

const SECRET_KEY_STORAGE_KEY = "flow.secretStorageKey.v1";

let cachedSecretStorageKey = null; // { keyId, key: Uint8Array } | null

const readStoredSecretStorageKey = () => {
	try {
		const raw = globalThis.sessionStorage?.getItem(SECRET_KEY_STORAGE_KEY);
		if (!raw) return null;
		const { keyId, key } = JSON.parse(raw);
		if (typeof keyId !== "string" || typeof key !== "string") return null;
		return { keyId, key: Uint8Array.from(atob(key), (char) => char.charCodeAt(0)) };
	} catch {
		return null;
	}
};

const cacheSecretStorageKeyBytes = (keyId, key) => {
	cachedSecretStorageKey = { keyId, key };
	try {
		globalThis.sessionStorage?.setItem(SECRET_KEY_STORAGE_KEY, JSON.stringify({
			keyId,
			key: btoa(String.fromCharCode(...key))
		}));
	} catch {
		// In-memory cache above still serves this page load.
	}
};

const clearSecretStorageKey = () => {
	cachedSecretStorageKey = null;
	try {
		globalThis.sessionStorage?.removeItem(SECRET_KEY_STORAGE_KEY);
	} catch {
		// Ignore.
	}
};

const cryptoCallbacks = {
	getSecretStorageKey: async ({ keys }) => {
		cachedSecretStorageKey ??= readStoredSecretStorageKey();
		if (cachedSecretStorageKey && keys[cachedSecretStorageKey.keyId]) {
			return [cachedSecretStorageKey.keyId, cachedSecretStorageKey.key];
		}
		return null;
	},
	cacheSecretStorageKey: (keyId, _keyInfo, key) => {
		cacheSecretStorageKeyBytes(keyId, key);
	}
};

// E2EE unlock state: whether secret storage can be used right now, and
// whether a key backup exists to restore. Null when crypto is absent.
export const getSecretStorageState = async (client) => {
	const crypto = client?.getCrypto?.();
	if (!crypto) return null;
	const [status, check] = await Promise.all([
		crypto.getSecretStorageStatus(),
		crypto.checkKeyBackupAndEnable().catch(() => null)
	]);
	return {
		ready: status.ready,
		defaultKeyId: status.defaultKeyId,
		backupVersion: check?.backupInfo?.version ?? null,
		// True once the backup decryption key is in the local crypto
		// store (unlocked in a previous session): secret-storage
		// "ready" above only means the secrets exist server-side.
		hasBackupKey: check?.trustInfo?.matchesDecryptionKey ?? false
	};
};

// Accept either a recovery key (Matrix key representation, detected by
// a successful decode incl. checksum) or a passphrase to derive from
// the default key's PBKDF2 parameters.
const secretStorageKeyFromInput = async (client, input) => {
	const trimmed = input.trim();
	try {
		return decodeRecoveryKey(trimmed);
	} catch {
		// Not a recovery key: treat as passphrase.
	}
	const crypto = client.getCrypto();
	const defaultKeyId = await client.secretStorage.getDefaultKeyId();
	const tuple = defaultKeyId ? await client.secretStorage.getKey(defaultKeyId) : null;
	const passphraseInfo = tuple?.[1]?.passphrase;
	if (!crypto || !passphraseInfo) {
		throw new Error("This account has no passphrase-based recovery set up. Enter the recovery key instead.");
	}
	return deriveRecoveryKeyFromPassphrase(trimmed, passphraseInfo.salt, passphraseInfo.iterations, passphraseInfo.bits ?? 256);
};

// Validate the key against the default secret-storage key description,
// cache it for the SDK callbacks, load the backup decryption key from
// secret storage, then download and import the backed-up room keys so
// previously undecryptable timeline events become readable.
export const unlockSecretStorage = async (client, input, { onProgress } = {}) => {
	const crypto = client?.getCrypto?.();
	if (!crypto) throw new Error("Encryption is not available on this client.");

	const defaultKeyId = await client.secretStorage.getDefaultKeyId();
	if (!defaultKeyId) throw new Error("No recovery key is set up for this account.");

	const keyBytes = await secretStorageKeyFromInput(client, input);

	const tuple = await client.secretStorage.getKey(defaultKeyId);
	if (tuple?.[1] && !(await client.secretStorage.checkKey(keyBytes, tuple[1]))) {
		throw new Error("Incorrect recovery key or passphrase.");
	}

	cacheSecretStorageKeyBytes(defaultKeyId, keyBytes);
	try {
		await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
	} catch (error) {
		clearSecretStorageKey();
		throw error;
	}

	return crypto.restoreKeyBackup({
		progressCallback: (stage) => onProgress?.(stage?.total ?? stage?.numKeys ?? null)
	});
};

// Silent path on later loads in the same tab: a cached key from
// sessionStorage is loaded into the crypto store (which then enables
// automatic per-key backup restore on decryption failures) without
// prompting. Returns false when no usable key is cached.
export const tryUnlockSecretStorageFromCache = async (client) => {
	const crypto = client?.getCrypto?.();
	if (!crypto) return false;
	cachedSecretStorageKey ??= readStoredSecretStorageKey();
	if (!cachedSecretStorageKey) return false;
	try {
		await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
		return true;
	} catch {
		clearSecretStorageKey();
		return false;
	}
};

// Resolve a preset/server name/URL to a client base URL, following
// .well-known/matrix/client where possible.
const resolveBaseUrl = async (rawValue) => {
	const value = rawValue.trim().replace(/\/+$/, "");

	let base = value;
	if (!/^https?:\/\//.test(base)) {
		base = (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(base) ? "http://" : "https://") + base;
	}

	if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) return base;

	try {
		const response = await fetch(`${base}/.well-known/matrix/client`);
		if (response.ok) {
			const wellKnown = await response.json();
			const discovered = wellKnown?.["m.homeserver"]?.base_url;
			if (discovered) return discovered.replace(/\/+$/, "");
		}
	} catch {
		// Fall through to the raw value as base URL.
	}

	return base;
};

const buildIdentifier = (rawUserId, baseUrl) => {
	const trimmed = rawUserId.trim();
	if (trimmed.startsWith("@")) return trimmed;

	let host = "";
	try {
		host = new URL(baseUrl).hostname;
	} catch {
		// Keep localpart-only identifier below.
	}

	if (!host || host === "localhost" || host === "127.0.0.1") return trimmed;
	return `@${trimmed}:${host}`;
};

const localpartOf = (rawUserId) => {
	const trimmed = rawUserId.trim();
	if (!trimmed.startsWith("@")) return trimmed;
	return trimmed.slice(1).split(":")[0];
};

const createAuthedClient = async ({ baseUrl, accessToken, userId, deviceId }) => {
	const store = new IndexedDBStore({
		indexedDB: globalThis.indexedDB,
		dbName: `flow-store:${userId}`
	});
	const client = createClient({
		baseUrl,
		accessToken,
		userId,
		deviceId,
		store,
		cryptoCallbacks
	});
	await store.startup();
	await preloadCrypto();
	await client.initRustCrypto({ useIndexedDB: true, cryptoDatabasePrefix: `${userId}:${deviceId}` });
	return client;
};

const finishAuth = async (baseUrl, response) => {
	const session = {
		baseUrl,
		accessToken: response.access_token,
		userId: response.user_id,
		deviceId: response.device_id
	};
	const client = await createAuthedClient(session);
	saveSession(session);
	return { client, session };
};

export const loginToHomeserver = async ({ server, userId, password }) => {
	const baseUrl = await resolveBaseUrl(server);
	const identifier = buildIdentifier(userId, baseUrl);
	const unauthenticated = createClient({ baseUrl });
	const response = await unauthenticated.login("m.login.password", {
		identifier: { type: "m.id.user", user: identifier },
		password,
		initial_device_display_name: "FLow Web"
	});
	return finishAuth(baseUrl, response);
};

export const registerToHomeserver = async ({ server, userId, password }) => {
	const baseUrl = await resolveBaseUrl(server);
	const unauthenticated = createClient({ baseUrl });
	const response = await unauthenticated.register(localpartOf(userId), password, null, { type: "m.login.dummy" });
	return finishAuth(baseUrl, response);
};

export const restoreSession = async (session) => {
	const client = await createAuthedClient(session);
	await client.whoami();
	return client;
};

export const logout = async (client) => {
	clearSecretStorageKey();
	try {
		// Stop polling first so a revoked token does not spin /sync.
		client?.stopClient();
	} catch {
		// Already stopped.
	}
	try {
		await client?.logout();
	} catch {
		// Token may already be invalid; local state is cleared regardless.
	}
	clearSession();
};

export const errorMessage = (error) => error?.data?.error || error?.message || String(error);
