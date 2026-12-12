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
	fallback.style.background = `hsl(${hueOf(user.id)} 45% 40%)`;
	if (user.avatarUrl) {
		const img = document.createElement("img");
		img.alt = "";
		img.loading = "lazy";
		img.addEventListener("error", () => img.remove());
		void mediaCache.bindImage(img, user.avatarUrl, { kind: "avatar" });
		fallback.append(img);
	}
	return fallback;
};

export const userAvatar = (user, { presence = true } = {}) => {
	const avatar = document.createElement("span");
	avatar.classList.add("avatar");
	avatar.append(avatarFallback(user));

	if (presence && user) {
		const dot = document.createElement("span");
		dot.classList.add("presence", user.presence);
		avatar.append(dot);
	}

	return avatar;
};
