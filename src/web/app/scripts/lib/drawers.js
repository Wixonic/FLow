import { getIcon } from "./icon.js";

// Mobile/tablet drawers: the rooms list (phone, toggled from the
// titlebar) and the members panel (tablet/phone, toggled from the
// room header). Drawers start right of the rail so spaces stay
// visible, and are mutually exclusive. `root` is any ancestor of the
// panels (room container or the whole .flow-app shell).

const appRoot = (root) => root?.closest?.(".flow-app") ?? root;

export const setRoomsToggleIcon = (root, open) => {
	const toggle = appRoot(root)?.querySelector("#rooms-toggle");
	if (!toggle) return;
	toggle.setAttribute("aria-expanded", String(open));
	getIcon(open ? "x" : "list").then((svg) => { toggle.innerHTML = svg; });
};

export const syncDrawerBackdrop = (root) => {
	const backdrop = root?.querySelector(".drawer-backdrop");
	if (!backdrop) return;
	backdrop.hidden = !(root.querySelector(".rooms.open") || root.querySelector(".members.open"));
};

export const closeAllDrawers = (root) => {
	if (!root) return;
	root.querySelector(".rooms")?.classList.remove("open");
	root.querySelector(".members")?.classList.remove("open");
	syncDrawerBackdrop(root);
	setRoomsToggleIcon(root, false);
};
