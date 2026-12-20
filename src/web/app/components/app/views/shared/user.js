import { initialsOf } from "../../../../scripts/matrix/mapping.js";
import { mediaCache } from "../../../../scripts/lib/media-cache.js";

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
		void mediaCache.bindImage(img, user.avatarUrl, { kind: "avatar" });
		fallback.append(img);
	} else {
		fallback.style.background = initialsBackground;
	}
	return fallback;
};

const PRESENCE_STATES = ["online", "unavailable", "offline", "live", "busy", "invisible"];

// Presence dot for a state (full set defined in main.css; the Matrix
// mapping only emits online/unavailable/offline today, live/busy/
// invisible arrive with custom presence). Idle renders its crescent
// as an inline svg: a yellow crescent alone on transparent.
export const presenceDot = (state) => {
	const dot = document.createElement("span");
	const resolved = PRESENCE_STATES.includes(state) ? state : "offline";
	dot.classList.add("presence", resolved);
	if (resolved === "unavailable") {
		const svgNS = "http://www.w3.org/2000/svg";
		const svg = document.createElementNS(svgNS, "svg");
		svg.setAttribute("viewBox", "3.2 3.4 17.4 17.4");
		svg.setAttribute("aria-hidden", "true");
		const path = document.createElementNS(svgNS, "path");
		path.setAttribute("d", "M20.6 13.9A8.8 8.8 0 1 1 10.1 3.4a7.4 7.4 0 0 0 10.5 10.5Z");
		svg.append(path);
		dot.append(svg);
	}
	return dot;
};

export const userAvatar = (user, { presence = true } = {}) => {
	const avatar = document.createElement("span");
	avatar.classList.add("avatar");
	avatar.append(avatarFallback(user));

	if (presence && user) avatar.append(presenceDot(user.presence));

	return avatar;
};
