import { getIcon } from "../../scripts/lib/icon.js";
import { mediaCache } from "../../scripts/lib/media-cache.js";
import { closeAllDrawers, setRoomsToggleIcon, syncDrawerBackdrop } from "../../scripts/lib/drawers.js";
import { store, uiState } from "../../scripts/matrix/store.js";

import { hueOf, initialsOf, presenceDot } from "./views/shared/user.js";
import { openSettings } from "../../scripts/lib/settings.js";
import { renderDirectMessages } from "./views/direct-messages/direct-messages.js";
import { openCreateSpaceDialog, openExploreRoomsDialog } from "../../scripts/lib/space-room-ui.js";
import { selectRoom } from "./views/shared/room-list.js";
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
			// Coloured background only behind the initials (see user.js).
			const initialsBackground = `hsl(${hueOf(selfId)} 45% 40%)`;
			selfAvatar.style.background = "";
			selfAvatar.textContent = initialsOf(self?.name, selfId) || (localpart[0] ?? "?").toUpperCase();
			if (self?.avatarUrl) {
				selfAvatar.textContent = "";
				const img = document.createElement("img");
				void mediaCache.bindImage(img, self.avatarUrl, { kind: "avatar" });
				img.alt = "";
				img.addEventListener("error", () => {
					img.remove();
					selfAvatar.style.background = initialsBackground;
					selfAvatar.textContent = initialsOf(self?.name, selfId) || (localpart[0] ?? "?").toUpperCase();
				});
				selfAvatar.append(img);
			} else {
				selfAvatar.style.background = initialsBackground;
			}
		}

		const selfName = container.querySelector("#self-name");
		if (selfName) selfName.textContent = self?.name ?? localpart;

		const selfStatus = container.querySelector("#self-status");
		if (selfStatus) selfStatus.textContent = selfId;

		const selfPresence = container.querySelector("#self-presence");
		if (selfPresence) {
			const dot = presenceDot(self?.presence ?? "online");
			dot.id = "self-presence";
			if (dot.classList.contains("online")) dot.classList.add("calm-pulse");
			selfPresence.replaceWith(dot);
		}
	};

	// Server indicator (board C0): no sync text; the logo before the
	// domain carries the state. FLow-ness is probed via the public
	// /_flow/v1/info marker (endpoint not built yet: until it exists
	// every server reports as not-FLow, which is the honest answer).
	let serverIsFlow = false;
	let probeDone = false;

	const updateConnectionState = () => {
		const state = container.querySelector("#connection-state");
		const hostEl = container.querySelector("#server-host");
		const logo = container.querySelector("#server-logo");
		const pop = container.querySelector("#disconnect-pop");
		const discHost = container.querySelector("#disconnect-host");
		if (hostEl) hostEl.textContent = host;
		if (discHost) discHost.textContent = host;

		const disconnected = store.syncState === "ERROR" || store.syncState === "RECONNECTING";
		state?.classList.toggle("disconnected", disconnected);
		if (pop) pop.hidden = true; // CSS shows it on hover/focus while disconnected

		if (logo) {
			logo.classList.toggle("flow", serverIsFlow && !disconnected);
			logo.classList.toggle("notflow", probeDone && !serverIsFlow && !disconnected);
			logo.setAttribute("aria-disabled", String(!serverIsFlow));
			logo.title = disconnected
				? "Disconnected"
				: serverIsFlow
					? "FLow server: FLow features"
					: probeDone
						? "Not a FLow server"
						: "FLow";
		}
	};

	void (async () => {
		if (!session?.baseUrl) {
			probeDone = true;
			updateConnectionState();
			return;
		}
		try {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), 4000);
			const response = await fetch(new URL("/_flow/v1/info", session.baseUrl), { signal: controller.signal });
			clearTimeout(timer);
			serverIsFlow = response.ok;
		} catch {
			serverIsFlow = false;
		}
		probeDone = true;
		updateConnectionState();
	})();

	const faqPanel = container.querySelector("#faq-panel");
	const faqPath = container.querySelector("#faq-path");
	if (faqPath && host) faqPath.textContent = `${host}/features • public page, rendered in-app`;
	const serverLogo = container.querySelector("#server-logo");
	const faqCloseButton = container.querySelector("#faq-close");
	const setFaqOpen = (open) => {
		if (!faqPanel) return;
		faqPanel.hidden = !open;
		serverLogo?.setAttribute("aria-expanded", String(open));
	};
	const handleServerLogoClick = () => {
		if (serverIsFlow && faqPanel) setFaqOpen(faqPanel.hidden);
	};
	const handleFaqClose = () => setFaqOpen(false);
	const handleFaqOutsideClick = (event) => {
		if (!faqPanel || faqPanel.hidden) return;
		if (!faqPanel.contains(event.target) && !serverLogo?.contains(event.target)) setFaqOpen(false);
	};
	serverLogo?.setAttribute("aria-expanded", "false");
	serverLogo?.addEventListener("click", handleServerLogoClick);
	faqCloseButton?.addEventListener("click", handleFaqClose);
	document.addEventListener("pointerdown", handleFaqOutsideClick);

	let railSignature = "";
	const renderRail = () => {
		if (!spacesContainer) return;
		// Skip identical rebuilds: structure events fire on every
		// sync, and recreating the space buttons flashed their icons.
		const signature = JSON.stringify([
			uiState.view,
			uiState.spaceId,
			store.getSpaces().map((space) => [space.id, space.name, space.avatarUrl ?? "", space.initials]),
		]);
		if (signature === railSignature && spacesContainer.children.length > 0) return;
		railSignature = signature;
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

	// Mobile rooms drawer (titlebar toggle, phone only): mutually
	// exclusive with the members drawer, closes on backdrop/Escape.
	const roomsToggle = container.querySelector("#rooms-toggle");
	const handleRoomsToggle = () => {
		const rooms = container.querySelector(".rooms");
		if (!rooms) return;
		const open = rooms.classList.toggle("open");
		if (open) container.querySelector(".members")?.classList.remove("open");
		setRoomsToggleIcon(container, open);
		syncDrawerBackdrop(container);
	};
	const handleDrawerBackdrop = () => closeAllDrawers(container);
	const handleDrawerEscape = (event) => {
		if (event.key === "Escape") {
			closeAllDrawers(container);
			setFaqOpen(false);
		}
	};
	const drawerBackdrop = container.querySelector(".drawer-backdrop");
	roomsToggle?.addEventListener("click", handleRoomsToggle);
	drawerBackdrop?.addEventListener("click", handleDrawerBackdrop);
	document.addEventListener("keydown", handleDrawerEscape);

	const createSpaceButton = container.querySelector("#create-space");
	const exploreRoomsButton = container.querySelector("#explore-rooms");

	createSpaceButton?.addEventListener("click", () => {
		openCreateSpaceDialog(client, async (spaceId) => {
			await showView(() => renderSpace(main, spaceId));
			renderRail();
		});
	});
	exploreRoomsButton?.addEventListener("click", () => {
		openExploreRoomsDialog(client, async (roomId) => {
			renderRail();
			if (uiState.view === "space") {
				await showView(() => renderSpace(main, uiState.spaceId));
			}
			selectRoom(main, roomId);
		});
	});

	const selectionValid = () => {
		if (!store.ready) return true;
		if (uiState.view === "dm") return true;
		if (store.getSpaces().length === 0) return true;
		const space = uiState.spaceId !== null ? store.getSpace(uiState.spaceId) : null;
		if (!space) return store.getDirectMessages().length === 0;
		// An empty space must not strand the app on "No rooms yet"
		// when DMs exist: the DM list is the landing view.
		const roomCount = space.sections.reduce((total, section) => total + section.rooms.length, 0);
		return roomCount > 0 || store.getDirectMessages().length === 0;
	};

	let refreshingView = false;
	const refreshView = async () => {
		if (refreshingView) return;
		refreshingView = true;
		try {
			// Fall back to the DM list when the current space is gone
			// or empty and DMs are available (default landing).
			if (uiState.view !== "dm") {
				const space = uiState.spaceId !== null ? store.getSpace(uiState.spaceId) : null;
				const roomCount = space ? space.sections.reduce((total, section) => total + section.rooms.length, 0) : 0;
				if ((!space || roomCount === 0) && store.getDirectMessages().length > 0) uiState.view = "dm";
			}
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

	// Log out lives in the settings panel, not the you-bar toolbar.
	const handleSettingsClick = () => void openSettings(mediaCache, { client, session, onLogout: handleLogoutClick });
	settingsButton?.addEventListener("click", handleSettingsClick);

	// Profile popover actions (see profile-popover.js).
	const handleOpenDm = async (event) => {
		const { userId, roomId } = event.detail ?? {};
		if (!userId && !roomId) return;
		let target = roomId;
		try {
			if (!target && client && userId) {
				const created = await client.createRoom({ invite: [userId], is_direct: true });
				target = created?.room_id ?? null;
				if (target) {
					const current = client.getAccountData?.("m.direct")?.getContent?.() ?? {};
					const rooms = Array.isArray(current[userId]) ? current[userId] : [];
					if (!rooms.includes(target)) {
						await client.setAccountData("m.direct", { ...current, [userId]: [target, ...rooms] }).catch(() => {});
					}
				}
			}
		} catch {
			return;
		}
		if (!target) return;
		await showView(() => renderDirectMessages(main));
		renderRail();
		selectRoom(main, target);
	};
	const handleOpenProfileSettings = () => {
		void openSettings(mediaCache, { client, session, onLogout: handleLogoutClick, initialTab: "profile" });
	};
	document.addEventListener("flow:open-dm", handleOpenDm);
	document.addEventListener("flow:open-profile-settings", handleOpenProfileSettings);

	updateSelfBar();
	updateConnectionState();
	renderRail();
	showView(() => renderSpace(main, uiState.spaceId));

	return () => {
		document.removeEventListener("flow:open-dm", handleOpenDm);
		document.removeEventListener("flow:open-profile-settings", handleOpenProfileSettings);
		serverLogo?.removeEventListener("click", handleServerLogoClick);
		faqCloseButton?.removeEventListener("click", handleFaqClose);
		document.removeEventListener("pointerdown", handleFaqOutsideClick);
		setFaqOpen(false);
		roomsToggle?.removeEventListener("click", handleRoomsToggle);
		drawerBackdrop?.removeEventListener("click", handleDrawerBackdrop);
		document.removeEventListener("keydown", handleDrawerEscape);
		unsubscribe();
		directMessagesButton?.removeEventListener("click", handleDirectMessagesClick);
		settingsButton?.removeEventListener("click", handleSettingsClick);
		createSpaceButton?.replaceWith(createSpaceButton.cloneNode(true));
		exploreRoomsButton?.replaceWith(exploreRoomsButton.cloneNode(true));
		currentCleanup?.();
		currentCleanup = null;
	};
};
