import { initialsOf } from "../../../../scripts/matrix/mapping.js";
import { mediaCache } from "../../../../scripts/lib/media-cache.js";
import { getIcon } from "../../../../scripts/lib/icon.js";

export { initialsOf };

export const hueOf = (seed) => {
	let hash = 0;
	for (const char of seed ?? "") hash = (hash * 31 + char.charCodeAt(0)) % 360;
	return hash;
};

// Coloured initials, with the real mxc avatar image on top when the
// view model carries one (the image removes itself on error so the
// initials show through).
export const avatarFallback = (user) => {
	const fallback = document.createElement("span");
	fallback.classList.add("avatar-fallback");
	if (!user) {
		fallback.textContent = "?";
		return fallback;
	}
	fallback.textContent = initialsOf(user.name, user.id);
	// The coloured background is only for the initials fallback: with a
	// real avatar image it stays transparent (the image may itself have
	// transparency) and only reappears if the image fails to load.
	const initialsBackground = `hsl(${hueOf(user.id)} 45% 40%)`;
	if (user.avatarUrl) {
		const img = document.createElement("img");
		img.alt = "";
		img.loading = "lazy";
		img.addEventListener("error", () => {
			img.remove();
			fallback.style.background = initialsBackground;
		});
		void mediaCache.bindAnimatedImage(img, user.avatarUrl, { kind: "avatar" }, { kind: "avatar" });
		fallback.append(img);
	} else {
		fallback.style.background = initialsBackground;
	}
	return fallback;
};

const PRESENCE_STATES = ["online", "unavailable", "offline", "live", "busy", "dnd", "invisible"];

// Presence icon for a state (full set defined in main.css; the Matrix
// mapping emits online/unavailable/offline plus FLow dnd). Offline has
// no indicator at all; live/busy keep their legacy CSS rendering.
const PRESENCE_ICON_BY_STATE = {
	online: "circle",
	unavailable: "moon",
	dnd: "minus-circle",
	invisible: "circle-dashed"
};

export const presenceIcon = (state) => {
	const presence_indicator_element = document.createElement("span");
	const resolved_state_name = PRESENCE_STATES.includes(state) ? state : "offline";
	presence_indicator_element.classList.add("presence", resolved_state_name);
	presence_indicator_element.setAttribute("aria-hidden", "true");
	const presence_icon_name = PRESENCE_ICON_BY_STATE[resolved_state_name];
	if (presence_icon_name) {
		void getIcon(presence_icon_name).then((icon_svg) => { if (presence_indicator_element.isConnected) presence_indicator_element.innerHTML = icon_svg; });
	}
	return presence_indicator_element;
};

export const userAvatar = (user, { presence = true } = {}) => {
	const avatar = document.createElement("span");
	avatar.classList.add("avatar");
	avatar.append(avatarFallback(user));

	if (presence && user) avatar.append(presenceIcon(user.presence));

	return avatar;
};
