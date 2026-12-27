import { getIcon } from "../../scripts/lib/icon.js";
import { mediaCache } from "../../scripts/lib/media-cache.js";
import { closeAllDrawers, setRoomsToggleIcon, syncDrawerBackdrop, syncMembersToggleExpanded } from "../../scripts/lib/drawers.js";
import { store, uiState } from "../../scripts/matrix/store.js";
import { getPresenceState, setFlowServerSupported, startPresence, stopPresence } from "../../scripts/lib/presence.js";
import { setupYouPanel } from "../../scripts/lib/you-panel.js";

import { hueOf, initialsOf, presenceIcon } from "./views/shared/user.js";
import { openSettings } from "../../scripts/lib/settings.js";
import { renderDirectMessages } from "./views/direct-messages/direct-messages.js";
import { openCreateSpaceDialog } from "../../scripts/lib/space-room-ui.js";
import { RoomDirectoryDialog } from "../../scripts/lib/room-directory.js";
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

export const renderApp = (container, { client, session, onLogout, onSwitchAccount, onAddAccount, accounts } = {}) => {
	// The shell markup ships inert so nothing behind the auth screen is tabbable or announced; the auth overlay is gone by the time we render.
	for (const child of container.children) { child.inert = false; child.removeAttribute("inert"); }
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
	let youPanel = null;
	startPresence({ userId: selfId });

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
		const presenceState = getPresenceState();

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
				void mediaCache.bindAnimatedImage(img, self.avatarUrl, { kind: "avatar" }, { kind: "avatar" });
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
		if (selfStatus) selfStatus.textContent = presenceState.label;

		const youTrigger = container.querySelector("#you-trigger");
		if (youTrigger) youTrigger.setAttribute("aria-label", `Profile: ${self?.name ?? localpart}`);
		youPanel?.update(self);

		const selfPresence = container.querySelector("#self-presence");
		if (selfPresence) {
			const presence_indicator_element = presenceIcon(presenceState.dot);
			presence_indicator_element.id = "self-presence";
			if (presence_indicator_element.classList.contains("online") && !presenceState.afk) presence_indicator_element.classList.add("calm-pulse");
			selfPresence.replaceWith(presence_indicator_element);
		}
	};

	// Server indicator (board C0): no sync text; the mark before the
	// domain carries the state. FLow-ness is probed via the public
	// /_flow/v1/info marker (endpoint not built yet: until it exists
	// every server reports as not-FLow, which is the honest answer).
	// A FLow server shows nothing extra; a non-FLow server gets the
	// usual tooltip saying some FLow features will not be available.
	let serverIsFlow = false;
	let probeDone = false;
	let disposed = false;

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

		const notFlow = probeDone && !serverIsFlow && !disconnected;
		if (logo) {
			logo.classList.toggle("flow", serverIsFlow && !disconnected);
			logo.classList.toggle("notflow", notFlow);
			// Usual tooltip popup (scripts/lib/tooltip.js), bottom
			// oriented in the markup; no tooltip on a FLow server.
			if (notFlow) logo.setAttribute("tooltip", "Some FLow features unavailable");
			else logo.removeAttribute("tooltip");
		}
	};

	void (async () => {
		if (!session?.baseUrl) {
			probeDone = true;
			setFlowServerSupported(false);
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
		if (!disposed) {
			setFlowServerSupported(serverIsFlow);
			updateConnectionState();
		}
	})();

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
				void mediaCache.bindAnimatedImage(img, space.avatarUrl, { kind: "avatar" }, { kind: "avatar" });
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
		if (open) {
			container.querySelector(".members")?.classList.remove("open");
			syncMembersToggleExpanded(container);
		}
		setRoomsToggleIcon(container, open);
		syncDrawerBackdrop(container);
	};
	const handleDrawerBackdrop = () => closeAllDrawers(container);
	const handleDrawerEscape = (event) => {
		if (event.key === "Escape") {
			closeAllDrawers(container);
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
	const spaceContaining = (roomId) => store.getSpaces().find((space) => space.sections.some((section) => section.rooms.includes(roomId)));

	// Joining resolves before the sync that delivers the room.
	const waitForRoom = (roomId) => new Promise((resolve) => {
		const joined = () => client.getRoom(roomId)?.getMyMembership() === "join";
		if (joined()) return resolve();

		const finish = () => {
			clearTimeout(timer);
			unsubscribe();
			resolve();
		};
		const unsubscribe = store.subscribe(() => {
			if (joined()) finish();
		});
		const timer = setTimeout(finish, 10_000);
	});

	exploreRoomsButton?.addEventListener("click", () => {
		new RoomDirectoryDialog(client, {
			onJoined: async (roomId, { isSpace }) => {
				await waitForRoom(roomId);
				const spaceId = isSpace ? roomId : spaceContaining(roomId)?.id;
				if (spaceId) await showView(() => renderSpace(main, spaceId));
				renderRail();
				if (!isSpace) selectRoom(main, roomId);
			}
		}).open();
	});

	const selectionValid = () => {
		if (!store.ready) return true;
		if (uiState.view === "dm") return true;
		if (store.getSpaces().length === 0) return true;
		const space = uiState.spaceId !== null ? store.getSpace(uiState.spaceId) : null;
		// Spaces arrived after the first render: none is selected yet.
		if (!space) return false;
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
			else await showView(() => renderSpace(main, store.getSpace(uiState.spaceId)?.id));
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

	youPanel = setupYouPanel({ container, selfId, accounts, onSwitchAccount, onAddAccount });

	updateSelfBar();
	updateConnectionState();
	renderRail();
	showView(() => renderSpace(main, uiState.spaceId));

	return () => {
		disposed = true;
		youPanel?.destroy();
		youPanel = null;
		stopPresence();
		document.removeEventListener("flow:open-dm", handleOpenDm);
		document.removeEventListener("flow:open-profile-settings", handleOpenProfileSettings);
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
