import "./scripts/lib/tooltip.js";

import { renderApp } from "./components/app/app.js";
import { renderAuth } from "./components/auth/auth.js";
import { configureMediaCache, createFetchBytes, createLocalKeyProvider, mediaCache } from "./scripts/lib/media-cache.js";
import { maybeShowEncryptionPopup, maybeShowQuotaPopup } from "./scripts/lib/media-cache-ui.js";
import { attachVerificationListeners } from "./scripts/lib/verification-ui.js";
import { maybeShowRecoveryUnlock } from "./scripts/lib/recovery-ui.js";
import { clearSession, loadSession, logout, restoreSession } from "./scripts/matrix/client.js";
import { store } from "./scripts/matrix/store.js";

const configureCacheForSession = (session) => configureMediaCache({
	fetchBytes: createFetchBytes({ accessToken: session?.accessToken }),
	encryptionKeyProvider: createLocalKeyProvider(),
	onQuotaExceeded: () => void maybeShowQuotaPopup(mediaCache),
	onEncryptionNeeded: () => void maybeShowEncryptionPopup(mediaCache)
});

const start = async (container) => {
	const handleLogout = async (client) => {
		store.stop();
		await logout(client);
		location.reload();
	};

	const showAuth = (session) => {
		let cleanupAuth = null;
		cleanupAuth = renderAuth(container, {
			onSuccess: async ({ client, session: nextSession }) => {
				cleanupAuth?.();
				await configureCacheForSession(nextSession);
				attachVerificationListeners(client);
				renderApp(container, { client, session: nextSession, onLogout: handleLogout });
				void maybeShowRecoveryUnlock(client);
			}
		});
	};

	const session = loadSession();
	if (!session) {
		showAuth(null);
		return;
	}

	try {
		const client = await restoreSession(session);
		await configureCacheForSession(session);
		attachVerificationListeners(client);
		container.querySelector(".auth")?.remove();
		renderApp(container, { client, session, onLogout: handleLogout });
		void maybeShowRecoveryUnlock(client);
	} catch (error) {
		console.error("flow: session restore failed", error);
		if (error?.httpStatus === 401 || error?.status === 401) clearSession();
		showAuth(session);
	}
};

// Two tabs share one device id, one crypto store and one sync stream, so the second tab used to fail its session restore and fall back to the login screen. Elect a single leader tab with the Web Locks API: followers wait for the lock and reload to take over when the leader closes.
const LEADER_LOCK = "flow-web-leader";

const showAlreadyOpen = (container) => {
	container.innerHTML = "";
	const notice = document.createElement("div");
	notice.style.cssText = "display:flex;align-items:center;justify-content:center;min-height:100vh;padding:2rem;text-align:center;";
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
