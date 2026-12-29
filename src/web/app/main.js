import { session_storage } from "../shared/storage.js";
import { STORAGE_KEYS } from "./scripts/config.js";
import "./scripts/lib/tooltip.js";

import { renderApp } from "./components/app/app.js";
import { renderAuth } from "./components/auth/auth.js";
import { configureMediaCache, createFetchBytes, createLocalKeyProvider, mediaCache } from "./scripts/lib/media-cache.js";
import { maybeShowEncryptionPopup, maybeShowQuotaPopup } from "./scripts/lib/media-cache-ui.js";
import { attachVerificationListeners } from "./scripts/lib/verification-ui.js";
import { maybeShowRecoveryUnlock } from "./scripts/lib/recovery-ui.js";
import { clearSession, listAccounts, loadSession, logout, restoreSession, switchAccount } from "./scripts/matrix/client.js";
import { store } from "./scripts/matrix/store.js";

const configureCacheForSession = (session) => configureMediaCache({
	fetchBytes: createFetchBytes({ accessToken: session?.accessToken }),
	encryptionKeyProvider: createLocalKeyProvider(),
	onQuotaExceeded: () => void maybeShowQuotaPopup(mediaCache),
	onEncryptionNeeded: () => void maybeShowEncryptionPopup(mediaCache)
});

// Set right before reloading into the auth screen to add an account;
// the stored accounts are untouched, so cancelling there reloads back
// into the previously active account.

const start = async (container) => {
	const handleLogout = async (client) => {
		store.stop();
		await logout(client);
		location.reload();
	};

	// Switching accounts reloads the page: the store, crypto and media
	// cache are all bound to the active session's token, so a clean
	// restart is safer than swapping the client in place.
	const appCallbacks = (client) => ({
		onLogout: handleLogout,
		onSwitchAccount: (user_id) => {
			if (!switchAccount(user_id)) return;
			store.stop();
			try { client?.stopClient(); } catch { /* Already stopped. */ }
			location.reload();
		},
		onAddAccount: () => {
			try { client?.stopClient(); } catch { /* Already stopped. */ }
			session_storage.setItem(STORAGE_KEYS.add_account, "1");
			location.reload();
		}
	});

	const showAuth = (previous_session) => {
		let cleanup_auth = null;
		cleanup_auth = renderAuth(container, {
			onSuccess: async ({ client, session: next_session }) => {
				cleanup_auth?.();
				await configureCacheForSession(next_session);
				attachVerificationListeners(client);
				renderApp(container, { client, session: next_session, ...appCallbacks(client), accounts: listAccounts() });
				void maybeShowRecoveryUnlock(client);
			},
			onCancel: previous_session ? () => location.reload() : null
		});
	};

	const adding_account = session_storage.getItem(STORAGE_KEYS.add_account) === "1";
	if (adding_account) session_storage.removeItem(STORAGE_KEYS.add_account);

	const session = loadSession();
	if (adding_account) {
		showAuth(session);
		return;
	}
	if (!session) {
		showAuth(null);
		return;
	}

	try {
		const client = await restoreSession(session);
		await configureCacheForSession(session);
		attachVerificationListeners(client);
		container.querySelector(".auth")?.remove();
		renderApp(container, { client, session, ...appCallbacks(client), accounts: listAccounts() });
		void maybeShowRecoveryUnlock(client);
	} catch (error) {
		console.error("flow: session restore failed", error);
		const unauthorized = error?.httpStatus === 401 || error?.status === 401;
		if (unauthorized) {
			// Drop only the rejected account; reload onto the next one.
			clearSession(session.userId);
			if (listAccounts().length) {
				location.reload();
				return;
			}
		}
		showAuth(unauthorized ? null : session);
	}
};

// Two tabs share one device id, one crypto store and one sync stream, so the second tab used to fail its session restore and fall back to the login screen. Elect a single leader tab with the Web Locks API: followers wait for the lock and reload to take over when the leader closes.
const LEADER_LOCK = "flow-web-leader";

const showAlreadyOpen = (container) => {
	container.replaceChildren();
	const notice = document.createElement("div");
	notice.className = "flow-already-open";
	notice.textContent = "FLow is already open in another tab. Close that tab to use this one.";
	container.append(notice);
};

addEventListener("DOMContentLoaded", async () => {
	const container = document.getElementById("app");
	if (!container || !("locks" in navigator)) {
		if (container) await start(container);
		return;
	}

	let leader = false;
	await navigator.locks.request(LEADER_LOCK, { ifAvailable: true }, async (lock) => {
		if (lock === null) return;
		leader = true;
		try {
			await start(container);
		} catch (error) {
			console.error("flow: startup failed", error);
		}
		await new Promise(() => { });
	});

	if (leader) return;

	showAlreadyOpen(container);
	await navigator.locks.request(LEADER_LOCK, async () => {
		location.reload();
		await new Promise(() => { });
	});
});
