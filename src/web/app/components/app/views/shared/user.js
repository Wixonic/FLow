export const initialsOf = (name) => name.split(/\s+/).map((word) => word[0]).join("").slice(0, 2).toUpperCase();

export const hueOf = (seed) => {
	let hash = 0;
	for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) % 360;
	return hash;
};

// Textual fallback instead of mxc:// avatars until media wiring lands.
export const avatarFallback = (user) => {
	const fallback = document.createElement("span");
	fallback.classList.add("avatar-fallback");
	fallback.textContent = initialsOf(user.name);
	fallback.style.background = `hsl(${hueOf(user.id)} 45% 40%)`;
	return fallback;
};

export const userAvatar = (user, { presence = true } = {}) => {
	const avatar = document.createElement("span");
	avatar.classList.add("avatar");
	avatar.append(avatarFallback(user));

	if (presence) {
		const dot = document.createElement("span");
		dot.classList.add("presence", user.presence);
		avatar.append(dot);
	}

	return avatar;
};