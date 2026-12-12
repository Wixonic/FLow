import { getIcon } from "../../scripts/lib/icon.js";
import { mediaCache } from "../../scripts/lib/media-cache.js";
import { openStorageSettings } from "../../scripts/lib/media-cache-ui.js";
import { store, uiState } from "../../scripts/matrix/store.js";

import { hueOf, initialsOf } from "./views/shared/user.js";
import { renderDirectMessages } from "./views/direct-messages/direct-messages.js";
import { renderSpace } from "./views/space/space.js";

let currentCleanup = null;

const showView = async (render) => {
	currentCleanup?.();
	currentCleanup = null;

	const response = await render();
	if (response?.title) {
		const location = document.querySelector("header.titlebar .location");
		if (location) location.textContent = response.title;
	}
	currentCleanup = response?.cleanup ?? null;
};

export const renderApp = (container, { client, session, onLogout } = {}) => {
	const main = container.querySelector("main");
	const spacesContainer = container.querySelector(".sidebar .spaces");
	const directMessagesButton = container.querySelector("#direct-messages");
	const logoutButton = container.querySelector("#logout");
	const settingsButton = container.querySelector("#settings");

	container.querySelectorAll("[data-icon]").forEach((element) => {
		getIcon(element.dataset.icon).then((svg) => { element.innerHTML = svg; });
	});

	// Start /sync now: the shell renders immediately in its syncing
	// state and the store subscription below refreshes the rail, the
	// room list and this bar as soon as the first sync lands.
	store.start(client);

	const selfId = session?.userId ?? store.selfId ?? "";
	const host = (() => {
		try {
			return new URL(session?.baseUrl ?? "").host;
		} catch {
			return session?.baseUrl ?? "";
		}
	})();

	const updateSelfBar = () => {
		const self = store.getUserView(null, selfId);
		const localpart = selfId.replace(/^@/, "").split(":")[0];

		const selfAvatar = container.querySelector("#self-avatar");
		if (selfAvatar) {
			selfAvatar.innerHTML = "";
			selfAvatar.style.background = `hsl(${hueOf(selfId)} 45% 40%)`;
			selfAvatar.textContent = initialsOf(self?.name, selfId) || (localpart[0] ?? "?").toUpperCase();
			if (self?.avatarUrl) {
				selfAvatar.textContent = "";
				const img = document.createElement("img");
				void mediaCache.bindImage(img, self.avatarUrl, { kind: "avatar" });
				img.alt = "";
				img.addEventListener("error", () => {
					img.remove();
					selfAvatar.textContent = (localpart[0] ?? "?").toUpperCase();
				});
				selfAvatar.append(img);
			}
		}

		const selfName = container.querySelector("#self-name");
		if (selfName) selfName.textContent = self?.name ?? localpart;

		const selfStatus = container.querySelector("#self-status");
		if (selfStatus) selfStatus.textContent = selfId;

		const selfPresence = container.querySelector("#self-presence");
		if (selfPresence) selfPresence.className = `presence ${self?.presence ?? "online"}`;
	};

	const updateConnectionState = () => {
		const connectionState = container.querySelector("#connection-state span");
		if (!connectionState) return;
		let suffix = "";
		if (!store.ready) {
			suffix = store.syncState === "ERROR" ? " · connection lost" : " · syncing…";
		} else if (store.syncState === "RECONNECTING" || store.syncState === "CATCHUP") {
			suffix = " · reconnecting…";
		}
		connectionState.textContent = host ? `${host}${suffix}` : suffix.replace(/^ · /, "");
	};

	const renderRail = () => {
		if (!spacesContainer) return;
		spacesContainer.innerHTML = "";
		directMessagesButton?.classList.toggle("selected", uiState.view === "dm");

		for (const space of store.getSpaces()) {
			const button = document.createElement("button");
			button.classList.add("space");
			if (uiState.view === "space" && uiState.spaceId === space.id) button.classList.add("selected");
			button.setAttribute("tooltip", space.name);
			button.setAttribute("aria-label", space.name);

			const initials = document.createElement("span");
			initials.classList.add("icon");
			if (space.avatarUrl) {
				const img = document.createElement("img");
				void mediaCache.bindImage(img, space.avatarUrl, { kind: "avatar" });
				img.alt = "";
				img.loading = "lazy";
				img.addEventListener("error", () => {
					img.remove();
					initials.textContent = space.initials;
				});
				initials.append(img);
			} else {
				initials.textContent = space.initials;
			}
			button.append(initials);

			button.addEventListener("click", async () => {
				await showView(() => renderSpace(main, space.id));
				renderRail();
			});
			spacesContainer.append(button);
		}
	};

	const handleDirectMessagesClick = async () => {
		await showView(() => renderDirectMessages(main));
		renderRail();
	};
	directMessagesButton?.addEventListener("click", handleDirectMessagesClick);

	// Create Space / Explore Rooms have no views yet (same dead ends Mercury shipped) — tooltips only, deliberately unwired. Settings opens the media-cache storage panel.

	const selectionValid = () => {
		if (!store.ready) return true;
		if (uiState.view === "dm") return true;
		if (store.getSpaces().length === 0) return true;
		return uiState.spaceId !== null && store.getSpace(uiState.spaceId) !== null;
	};

	let refreshingView = false;
	const refreshView = async () => {
		if (refreshingView) return;
		refreshingView = true;
		try {
			if (uiState.view === "dm") await showView(() => renderDirectMessages(main));
			else await showView(() => renderSpace(main, uiState.spaceId));
			renderRail();
		} finally {
			refreshingView = false;
		}
	};

	const unsubscribe = store.subscribe((descriptor) => {
		if (descriptor.type === "sync") {
			updateConnectionState();
			if (store.ready && !selectionValid()) void refreshView();
		} else if (descriptor.type === "structure") {
			// The first sync populates the self profile (avatar) without a
			// dedicated user event when the User object is created with it.
			updateSelfBar();
			renderRail();
			if (store.ready && !selectionValid()) void refreshView();
		} else if (descriptor.type === "user" && descriptor.userId === selfId) {
			updateSelfBar();
		}
	});

	const handleLogoutClick = () => onLogout?.(client);
	logoutButton?.addEventListener("click", handleLogoutClick);

	const handleSettingsClick = () => void openStorageSettings(mediaCache);
	settingsButton?.addEventListener("click", handleSettingsClick);

	updateSelfBar();
	updateConnectionState();
	renderRail();
	showView(() => renderSpace(main, uiState.spaceId));

	return () => {
		unsubscribe();
		directMessagesButton?.removeEventListener("click", handleDirectMessagesClick);
		logoutButton?.removeEventListener("click", handleLogoutClick);
		settingsButton?.removeEventListener("click", handleSettingsClick);
		currentCleanup?.();
		currentCleanup = null;
	};
};
