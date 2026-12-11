import "./scripts/lib/tooltip.js";

import { renderApp } from "./components/app/app.js";
import { renderAuth } from "./components/auth/auth.js";
import { clearSession, loadSession, logout, restoreSession } from "./scripts/matrix/client.js";

addEventListener("DOMContentLoaded", async () => {
	const container = document.getElementById("app");

	const handleLogout = async (client) => {
		await logout(client);
		location.reload();
	};

	const showAuth = (session) => {
		renderAuth(container, {
			onSuccess: ({ client, session: nextSession }) => renderApp(container, { client, session: nextSession, onLogout: handleLogout })
		});
	};

	const session = loadSession();
	if (!session) {
		showAuth(null);
		return;
	}

	try {
		const client = await restoreSession(session);
		container.querySelector(".auth")?.remove();
		renderApp(container, { client, session, onLogout: handleLogout });
	} catch (error) {
		console.error("flow: session restore failed", error);
		if (error?.httpStatus === 401 || error?.status === 401) clearSession();
		showAuth(session);
	}
});
