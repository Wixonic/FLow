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

addEventListener("DOMContentLoaded", async () => {
	const container = document.getElementById("app");

	const handleLogout = async (client) => {
		store.stop();
		await logout(client);
		location.reload();
	};

	const showAuth = (session) => {
		renderAuth(container, {
			onSuccess: async ({ client, session: nextSession }) => {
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
});
