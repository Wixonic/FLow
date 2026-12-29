import { localpartOf } from "../../../shared/identifiers.js";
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
const ACCOUNTS_KEY = "flow.accounts.v1";

// Multi-account registry: every signed-in account keeps its own session
// (token + device) under its userId, one of them is active. The sync
// store and crypto store are already namespaced per userId, so accounts
// stay isolated; only the active account is ever restored at startup.
const readRegistry = () => {
	try {
		const raw = localStorage.getItem(ACCOUNTS_KEY);
		if (raw) {
			const parsed = JSON.parse(raw);
			const accounts = (Array.isArray(parsed?.accounts) ? parsed.accounts : [])
				.filter((account) => account?.userId && account?.accessToken);
			const activeUserId = accounts.some((account) => account.userId === parsed?.activeUserId)
				? parsed.activeUserId
				: mostRecentAccount(accounts)?.userId ?? null;
			return { activeUserId, accounts };
		}
	} catch {
		return { activeUserId: null, accounts: [] };
	}

	// Migrate the pre-multi-account single session.
	try {
		const legacyRaw = localStorage.getItem(SESSION_KEY);
		const legacy = legacyRaw ? JSON.parse(legacyRaw) : null;
		if (legacy?.userId && legacy?.accessToken) {
			const registry = {
				activeUserId: legacy.userId,
				accounts: [{ ...legacy, lastUsedAt: Date.now() }]
			};
			writeRegistry(registry);
			localStorage.removeItem(SESSION_KEY);
			return registry;
		}
	} catch {
		// Ignore: no legacy session to migrate.
	}
	return { activeUserId: null, accounts: [] };
};

const mostRecentAccount = (accounts) => accounts.reduce(
	(mostRecent, account) => (!mostRecent || (account.lastUsedAt ?? 0) > (mostRecent.lastUsedAt ?? 0) ? account : mostRecent),
	null
);

const writeRegistry = (registry) => {
	try {
		localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(registry));
	} catch {
		// Storage unavailable (private mode): sessions just won't persist.
	}
};

const toSession = (account) => account ? {
	baseUrl: account.baseUrl,
	accessToken: account.accessToken,
	userId: account.userId,
	deviceId: account.deviceId
} : null;

export const listAccounts = () => [...readRegistry().accounts]
	.sort((left, right) => (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0));

export const loadSession = () => {
	const { activeUserId, accounts } = readRegistry();
	return toSession(accounts.find((account) => account.userId === activeUserId) ?? null);
};

export const saveSession = (session) => {
	if (!session?.userId || !session?.accessToken) return;
	const registry = readRegistry();
	const existing = registry.accounts.find((account) => account.userId === session.userId);
	// A fresh login mints a new device, so re-adding an account replaces
	// its stored device/token; profile meta from earlier sessions is kept.
	const account = {
		...existing,
		baseUrl: session.baseUrl,
		accessToken: session.accessToken,
		userId: session.userId,
		deviceId: session.deviceId,
		name: session.name ?? existing?.name,
		avatarUrl: session.avatarUrl ?? existing?.avatarUrl,
		lastUsedAt: Date.now()
	};
	registry.accounts = [account, ...registry.accounts.filter((candidate) => candidate.userId !== session.userId)];
	registry.activeUserId = session.userId;
	writeRegistry(registry);
};

export const saveAccountMeta = (userId, { name, avatarUrl } = {}) => {
	if (!userId) return;
	const registry = readRegistry();
	const account = registry.accounts.find((candidate) => candidate.userId === userId);
	if (!account) return;
	if (account.name === name && account.avatarUrl === (avatarUrl ?? undefined)) return;
	account.name = name ?? account.name;
	account.avatarUrl = avatarUrl ?? account.avatarUrl;
	writeRegistry(registry);
};

export const switchAccount = (userId) => {
	const registry = readRegistry();
	const account = registry.accounts.find((candidate) => candidate.userId === userId);
	if (!account) return null;
	account.lastUsedAt = Date.now();
	registry.activeUserId = userId;
	writeRegistry(registry);
	return toSession(account);
};

export const removeAccount = (userId) => {
	const registry = readRegistry();
	registry.accounts = registry.accounts.filter((account) => account.userId !== userId);
	if (registry.activeUserId === userId) registry.activeUserId = mostRecentAccount(registry.accounts)?.userId ?? null;
	writeRegistry(registry);
	return registry;
};

export const clearSession = (userId) => {
	removeAccount(userId ?? readRegistry().activeUserId);
};

// -- Secret storage (recovery key) --------------------------------------
//
// The account's megolm key backup is encrypted with a backup key kept
// in server-side secret storage under the default recovery key. The
// SDK asks for that key through the crypto callbacks below; we cache it
// in sessionStorage (tab-scoped: survives reloads, gone when the tab
// closes) so the user only has to unlock once per tab session. The
// restored room keys themselves live in the crypto IndexedDB store.

const SECRET_KEY_STORAGE_KEY = "flow.secretStorageKey.v1";

let cachedSecretStorageKey = null; // { userId, keyId, key: Uint8Array } | null

// The cached recovery key is namespaced per account: unlocking one
// account must never silently unlock the next account switched to.
const secretStorageKeyFor = (userId) => `${SECRET_KEY_STORAGE_KEY}:${userId}`;

const readStoredSecretStorageKey = (userId) => {
	if (!userId) return null;
	try {
		const raw = globalThis.sessionStorage?.getItem(secretStorageKeyFor(userId));
		if (!raw) return null;
		const { keyId, key } = JSON.parse(raw);
		if (typeof keyId !== "string" || typeof key !== "string") return null;
		return { userId, keyId, key: Uint8Array.from(atob(key), (char) => char.charCodeAt(0)) };
	} catch {
		return null;
	}
};

const cacheSecretStorageKeyBytes = (userId, keyId, key) => {
	cachedSecretStorageKey = { userId, keyId, key };
	if (!userId) return;
	try {
		globalThis.sessionStorage?.setItem(secretStorageKeyFor(userId), JSON.stringify({
			keyId,
			key: btoa(String.fromCharCode(...key))
		}));
	} catch {
		// In-memory cache above still serves this page load.
	}
};

const clearSecretStorageKey = (userId) => {
	if (!userId || cachedSecretStorageKey?.userId === userId) cachedSecretStorageKey = null;
	if (!userId) return;
	try {
		globalThis.sessionStorage?.removeItem(secretStorageKeyFor(userId));
	} catch {
		// Ignore.
	}
};

const cryptoCallbacksFor = (userId) => ({
	getSecretStorageKey: async ({ keys }) => {
		if (cachedSecretStorageKey?.userId !== userId) cachedSecretStorageKey = readStoredSecretStorageKey(userId);
		if (cachedSecretStorageKey && keys[cachedSecretStorageKey.keyId]) {
			return [cachedSecretStorageKey.keyId, cachedSecretStorageKey.key];
		}
		return null;
	},
	cacheSecretStorageKey: (keyId, _keyInfo, key) => {
		cacheSecretStorageKeyBytes(userId, keyId, key);
	}
});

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

	cacheSecretStorageKeyBytes(client.getUserId(), defaultKeyId, keyBytes);
	try {
		await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
	} catch (error) {
		clearSecretStorageKey(client.getUserId());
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
	const userId = client.getUserId();
	if (cachedSecretStorageKey?.userId !== userId) cachedSecretStorageKey = readStoredSecretStorageKey(userId);
	if (!cachedSecretStorageKey) return false;
	try {
		await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
		return true;
	} catch {
		clearSecretStorageKey(userId);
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

const registrationLocalpart = (raw_user_id) => {
	const trimmed = raw_user_id.trim();
	return trimmed.startsWith("@") ? localpartOf(trimmed) : trimmed;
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
		cryptoCallbacks: cryptoCallbacksFor(userId)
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
	const trimmed = userId.trim();
	const identifierUser = trimmed.includes(":") ? trimmed : `@${trimmed.replace(/^@/, "")}:${new URL(baseUrl).host}`;
	const unauthenticated = createClient({ baseUrl });
	const response = await unauthenticated.login("m.login.password", {
		identifier: { type: "m.id.user", user: identifierUser },
		password,
		initial_device_display_name: "FLow Web"
	});
	return finishAuth(baseUrl, response);
};

export const registerToHomeserver = async ({ server, userId, password }) => {
	const baseUrl = await resolveBaseUrl(server);
	const unauthenticated = createClient({ baseUrl });
	const response = await unauthenticated.register(registrationLocalpart(userId), password, null, { type: "m.login.dummy" });
	return finishAuth(baseUrl, response);
};

export const restoreSession = async (session) => {
	const client = await createAuthedClient(session);
	await client.whoami();
	return client;
};

export const logout = async (client) => {
	const userId = client?.getUserId?.() ?? null;
	clearSecretStorageKey(userId);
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
	// Only this account is signed out locally; other stored accounts
	// become active again on the reload that follows a logout.
	clearSession(userId);
};

export const errorMessage = (error) => error?.data?.error || error?.message || String(error);
