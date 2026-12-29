import { applyIcon } from "../../scripts/lib/icon.js";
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

let current_cleanup = null;

const showView = async (render) => {
	current_cleanup?.();
	current_cleanup = null;

	const response = await render();
	if (response?.title) {
		const location = document.querySelector("header.titlebar .location");
		if (location) location.textContent = response.title;
	}
	current_cleanup = response?.cleanup ?? null;
};

export const renderApp = (container, { client, session, onLogout: on_logout, onSwitchAccount: on_switch_account, onAddAccount: on_add_account, accounts } = {}) => {
	// The shell markup ships inert so nothing behind the auth screen is tabbable or announced; the auth overlay is gone by the time we render.
	for (const child of container.children) { child.inert = false; child.removeAttribute("inert"); }
	const main = container.querySelector("main");
	const spaces_container = container.querySelector(".sidebar .spaces");
	const direct_messages_button = container.querySelector("#direct-messages");
	const settings_button = container.querySelector("#settings");

	container.querySelectorAll("[data-icon]").forEach((element) => {
		void applyIcon(element, element.dataset.icon);
	});

	// Start /sync now: the shell renders immediately in its syncing
	// state and the store subscription below refreshes the rail, the
	// room list and this bar as soon as the first sync lands.
	store.start(client);

	const self_id = session?.userId ?? store.selfId ?? "";
	let you_panel = null;
	startPresence({ userId: self_id });

	const host = (() => {
		try {
			return new URL(session?.baseUrl ?? "").host;
		} catch {
			return session?.baseUrl ?? "";
		}
	})();

	const updateSelfBar = () => {
		const self = store.getUserView(null, self_id);
		const localpart = self_id.replace(/^@/, "").split(":")[0];
		const presence_state = getPresenceState();

		const self_avatar = container.querySelector("#self-avatar");
		if (self_avatar) {
			self_avatar.replaceChildren();
			// Coloured background only behind the initials (see user.js).
			const initials_background = `hsl(${hueOf(self_id)} 45% 40%)`;
			self_avatar.style.background = "";
			self_avatar.textContent = initialsOf(self?.name, self_id) || (localpart[0] ?? "?").toUpperCase();
			if (self?.avatarUrl) {
				self_avatar.textContent = "";
				const img = document.createElement("img");
				void mediaCache.bindAnimatedImage(img, self.avatarUrl, { kind: "avatar" }, { kind: "avatar" });
				img.alt = "";
				img.addEventListener("error", () => {
					img.remove();
					self_avatar.style.background = initials_background;
					self_avatar.textContent = initialsOf(self?.name, self_id) || (localpart[0] ?? "?").toUpperCase();
				});
				self_avatar.append(img);
			} else {
				self_avatar.style.background = initials_background;
			}
		}

		const self_name = container.querySelector("#self-name");
		if (self_name) self_name.textContent = self?.name ?? localpart;

		const self_status = container.querySelector("#self-status");
		if (self_status) self_status.textContent = presence_state.label;

		const you_trigger = container.querySelector("#you-trigger");
		if (you_trigger) you_trigger.setAttribute("aria-label", `Profile: ${self?.name ?? localpart}`);
		you_panel?.update(self);

		const self_presence = container.querySelector("#self-presence");
		if (self_presence) {
			const presence_indicator_element = presenceIcon(presence_state.dot);
			presence_indicator_element.id = "self-presence";
			if (presence_indicator_element.classList.contains("online") && !presence_state.afk) presence_indicator_element.classList.add("calm-pulse");
			self_presence.replaceWith(presence_indicator_element);
		}
	};

	// Server indicator (board C0): no sync text; the mark before the
	// domain carries the state. FLow-ness is probed via the public
	// /_flow/v1/info marker (endpoint not built yet: until it exists
	// every server reports as not-FLow, which is the honest answer).
	// A FLow server shows nothing extra; a non-FLow server gets the
	// usual tooltip saying some FLow features will not be available.
	let server_is_flow = false;
	let probe_done = false;
	let disposed = false;

	const updateConnectionState = () => {
		const state = container.querySelector("#connection-state");
		const host_el = container.querySelector("#server-host");
		const logo = container.querySelector("#server-logo");
		const pop = container.querySelector("#disconnect-pop");
		const disc_host = container.querySelector("#disconnect-host");
		if (host_el) host_el.textContent = host;
		if (disc_host) disc_host.textContent = host;

		const disconnected = store.syncState === "ERROR" || store.syncState === "RECONNECTING";
		state?.classList.toggle("disconnected", disconnected);
		if (pop) pop.hidden = true; // CSS shows it on hover/focus while disconnected

		const not_flow = probe_done && !server_is_flow && !disconnected;
		if (logo) {
			logo.classList.toggle("flow", server_is_flow && !disconnected);
			logo.classList.toggle("notflow", not_flow);
			// Usual tooltip popup (scripts/lib/tooltip.js), bottom
			// oriented in the markup; no tooltip on a FLow server.
			if (not_flow) logo.setAttribute("tooltip", "Some FLow features unavailable");
			else logo.removeAttribute("tooltip");
		}
	};

	void (async () => {
		if (!session?.baseUrl) {
			probe_done = true;
			setFlowServerSupported(false);
			updateConnectionState();
			return;
		}
		try {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), 4000);
			const response = await fetch(new URL("/_flow/v1/info", session.baseUrl), { signal: controller.signal });
			clearTimeout(timer);
			server_is_flow = response.ok;
		} catch {
			server_is_flow = false;
		}
		probe_done = true;
		if (!disposed) {
			setFlowServerSupported(server_is_flow);
			updateConnectionState();
		}
	})();

	let rail_signature = "";
	const renderRail = () => {
		if (!spaces_container) return;
		// Skip identical rebuilds: structure events fire on every
		// sync, and recreating the space buttons flashed their icons.
		const signature = JSON.stringify([
			uiState.view,
			uiState.spaceId,
			store.getSpaces().map((space) => [space.id, space.name, space.avatarUrl ?? "", space.initials]),
		]);
		if (signature === rail_signature && spaces_container.children.length > 0) return;
		rail_signature = signature;
		spaces_container.replaceChildren();
		direct_messages_button?.classList.toggle("selected", uiState.view === "dm");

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
			spaces_container.append(button);
		}
	};

	const handleDirectMessagesClick = async () => {
		await showView(() => renderDirectMessages(main));
		renderRail();
	};
	direct_messages_button?.addEventListener("click", handleDirectMessagesClick);

	// Mobile rooms drawer (titlebar toggle, phone only): mutually
	// exclusive with the members drawer, closes on backdrop/Escape.
	const rooms_toggle = container.querySelector("#rooms-toggle");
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
	const drawer_backdrop = container.querySelector(".drawer-backdrop");
	rooms_toggle?.addEventListener("click", handleRoomsToggle);
	drawer_backdrop?.addEventListener("click", handleDrawerBackdrop);
	document.addEventListener("keydown", handleDrawerEscape);

	const create_space_button = container.querySelector("#create-space");
	const explore_rooms_button = container.querySelector("#explore-rooms");

	create_space_button?.addEventListener("click", () => {
		openCreateSpaceDialog(client, async (space_id) => {
			await showView(() => renderSpace(main, space_id));
			renderRail();
		});
	});
	const spaceContaining = (room_id) => store.getSpaces().find((space) => space.sections.some((section) => section.rooms.includes(room_id)));

	// Joining resolves before the sync that delivers the room.
	const waitForRoom = (room_id) => new Promise((resolve) => {
		const joined = () => client.getRoom(room_id)?.getMyMembership() === "join";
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

	explore_rooms_button?.addEventListener("click", () => {
		new RoomDirectoryDialog(client, {
			onJoined: async (room_id, { isSpace: is_space }) => {
				await waitForRoom(room_id);
				const space_id = is_space ? room_id : spaceContaining(room_id)?.id;
				if (space_id) await showView(() => renderSpace(main, space_id));
				renderRail();
				if (!is_space) selectRoom(main, room_id);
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
		const room_count = space.sections.reduce((total, section) => total + section.rooms.length, 0);
		return room_count > 0 || store.getDirectMessages().length === 0;
	};

	let refreshing_view = false;
	const refreshView = async () => {
		if (refreshing_view) return;
		refreshing_view = true;
		try {
			// Fall back to the DM list when the current space is gone
			// or empty and DMs are available (default landing).
			if (uiState.view !== "dm") {
				const space = uiState.spaceId !== null ? store.getSpace(uiState.spaceId) : null;
				const room_count = space ? space.sections.reduce((total, section) => total + section.rooms.length, 0) : 0;
				if ((!space || room_count === 0) && store.getDirectMessages().length > 0) uiState.view = "dm";
			}
			if (uiState.view === "dm") await showView(() => renderDirectMessages(main));
			else await showView(() => renderSpace(main, store.getSpace(uiState.spaceId)?.id));
			renderRail();
		} finally {
			refreshing_view = false;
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
		} else if (descriptor.type === "user" && descriptor.userId === self_id) {
			updateSelfBar();
		}
	});

	const handleLogoutClick = () => on_logout?.(client);

	// Log out lives in the settings panel, not the you-bar toolbar.
	const handleSettingsClick = () => void openSettings(mediaCache, { client, session, onLogout: handleLogoutClick });
	settings_button?.addEventListener("click", handleSettingsClick);

	// Profile popover actions (see profile-popover.js).
	const handleOpenDm = async (event) => {
		const { userId: user_id, roomId: room_id } = event.detail ?? {};
		if (!user_id && !room_id) return;
		let target = room_id;
		try {
			if (!target && client && user_id) {
				const created = await client.createRoom({ invite: [user_id], is_direct: true });
				target = created?.room_id ?? null;
				if (target) {
					const current = client.getAccountData?.("m.direct")?.getContent?.() ?? {};
					const rooms = Array.isArray(current[user_id]) ? current[user_id] : [];
					if (!rooms.includes(target)) {
						await client.setAccountData("m.direct", { ...current, [user_id]: [target, ...rooms] }).catch(() => {});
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

	you_panel = setupYouPanel({ container, selfId: self_id, accounts, onSwitchAccount: on_switch_account, onAddAccount: on_add_account });

	updateSelfBar();
	updateConnectionState();
	renderRail();
	showView(() => renderSpace(main, uiState.spaceId));

	return () => {
		disposed = true;
		you_panel?.destroy();
		you_panel = null;
		stopPresence();
		document.removeEventListener("flow:open-dm", handleOpenDm);
		document.removeEventListener("flow:open-profile-settings", handleOpenProfileSettings);
		rooms_toggle?.removeEventListener("click", handleRoomsToggle);
		drawer_backdrop?.removeEventListener("click", handleDrawerBackdrop);
		document.removeEventListener("keydown", handleDrawerEscape);
		unsubscribe();
		direct_messages_button?.removeEventListener("click", handleDirectMessagesClick);
		settings_button?.removeEventListener("click", handleSettingsClick);
		create_space_button?.replaceWith(create_space_button.cloneNode(true));
		explore_rooms_button?.replaceWith(explore_rooms_button.cloneNode(true));
		current_cleanup?.();
		current_cleanup = null;
	};
};
