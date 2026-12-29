import { MEDIA_QUERIES } from "../config.js";
import { applyIcon } from "./icon.js";

// Mobile/tablet drawers: the rooms list (phone, toggled from the
// titlebar) and the members panel (tablet/phone, toggled from the
// room header). On phone the spaces rail only shows while the rooms
// drawer is open; drawers are mutually exclusive. `root` is any
// ancestor of the panels (room container or the whole .flow-app).

const appRoot = (root) => root?.closest?.(".flow-app") ?? root;

export const setRoomsToggleIcon = (root, open) => {
	const toggle = appRoot(root)?.querySelector("#rooms-toggle");
	if (!toggle) return;
	toggle.setAttribute("aria-expanded", String(open));
	void applyIcon(toggle, open ? "x" : "list");
};

export const syncDrawerBackdrop = (root) => {
	const backdrop = root?.querySelector(".drawer-backdrop");
	if (!backdrop) return;
	backdrop.hidden = !(root.querySelector(".rooms.open") || root.querySelector(".members.open"));
};

// Keep the header members button's aria-expanded in sync when drawers are
// closed without going through the button itself (backdrop, Escape, rooms
// drawer opening, room switch). Drawer modes only: on desktop the button
// reflects the collapse state set by the room header.
export const syncMembersToggleExpanded = (root) => {
	if (!window.matchMedia(MEDIA_QUERIES.tablet_or_smaller).matches) return;
	const open = root?.querySelector(".members")?.classList.contains("open") ?? false;
	root?.querySelector(".header-members-button")?.setAttribute("aria-expanded", String(open));
};

export const closeAllDrawers = (root) => {
	if (!root) return;
	root.querySelector(".rooms")?.classList.remove("open");
	root.querySelector(".members")?.classList.remove("open");
	syncMembersToggleExpanded(root);
	syncDrawerBackdrop(root);
	setRoomsToggleIcon(root, false);
};
