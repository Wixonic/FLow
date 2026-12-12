import { createClient, IndexedDBStore, preloadRustCrypto } from "matrix-js-sdk";
import { initAsync } from "@matrix-org/matrix-sdk-crypto-wasm";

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

const isLocalPage = ["localhost", "127.0.0.1"].includes(globalThis.location.hostname);

// Resolve a preset/server name/URL to a client base URL, following
// .well-known/matrix/client where possible.
const resolveBaseUrl = async (rawValue) => {
	const value = rawValue.trim().replace(/\/+$/, "");

	if (value === "flow.wixonic.fr") {
		// In production flow.wixonic.fr is fronted by Firebase and does not
		// serve .well-known yet; the API lives on api.flow.wixonic.fr. When
		// developing locally the FLow homeserver runs on localhost:3073.
		return isLocalPage ? "http://localhost:3073" : "https://api.flow.wixonic.fr";
	}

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
		store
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
