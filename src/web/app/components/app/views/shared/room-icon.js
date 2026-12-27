import { getIcon } from "../../../../scripts/lib/icon.js";
import { store } from "../../../../scripts/matrix/store.js";

import { avatarFallback, userAvatar } from "./user.js";
import { element } from "../../../../scripts/lib/element.js";

// Generic (no custom avatar) room glyph: encrypted rooms keep the
// lock, public rooms get the globe, everything else the hash. A
// Discord-mirrored room keeps that glyph and gains the small Discord
// badge overlay; rooms with a custom avatar and DMs never get it.
export const genericRoomIconName = (room) =>
	room.encrypted ? "lock-key-open" : room.public ? "globe" : "hash";

const platformMark = () => {
	const mark = element("span", "platform-mark");
	mark.setAttribute("role", "img");
	mark.setAttribute("aria-label", "Mirrored from Discord");
	mark.setAttribute("tooltip", "Mirrored from Discord");
	// Set unconditionally: the mark joins the icon only once the base
	// glyph arrives, which may be after the Discord icon resolved.
	getIcon("discord").then((svg) => { mark.innerHTML = svg; });
	return mark;
};

export const roomIcon = (room) => {
	const icon = element("span", "room-icon");
	if (room.kind === "dm") {
		icon.append(userAvatar(store.getUserView(room.id, room.peer)));
		return icon;
	}
	if (room.avatarUrl) {
		const avatar = element("span", "avatar");
		avatar.append(avatarFallback({ id: room.id, name: room.name, avatarUrl: room.avatarUrl }));
		icon.append(avatar);
		return icon;
	}
	const base = element("span", "room-icon-base");
	const mark = room.bridged ? platformMark() : null;
	if (mark) icon.classList.add("has-platform");
	getIcon(genericRoomIconName(room)).then((svg) => {
		if (!icon.isConnected) return;
		base.innerHTML = svg;
		icon.replaceChildren(base, ...(mark ? [mark] : []));
	});
	icon.append(base);
	return icon;
};
