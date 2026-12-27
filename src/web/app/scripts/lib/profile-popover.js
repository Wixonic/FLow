// Profile popover: opened from a member row, a message author or
// avatar, or a mention. Shows the FLow profile record (banner or
// gradient, coloured name, bio, About excerpt) with Send a DM /
// Public page actions and the website quick link at the bottom.
// The status icon reflects presence (always shown; detailed presence
// such as custom status is not shown in v1).

import { getFlowProfiles, renderFlowAbout } from "./flow-profile.js";
import { store } from "../matrix/store.js";
import { mxcToHttp } from "../matrix/mapping.js";
import { mediaCache } from "./media-cache.js";
import { getIcon } from "./icon.js";

import { hueOf, userAvatar } from "../../components/app/views/shared/user.js";
import { element } from "./element.js";

const linkify = (text) => text
	.replaceAll("&", "&amp;")
	.replaceAll("<", "&lt;")
	.replaceAll(">", "&gt;")
	.replaceAll('"', "&quot;")
	.replace(/((?:https?:\/\/|www\.)[^\s<]+)/g, (match) => {
		const url = match.replace(/[.,;:!?]+$/, "");
		const href = url.startsWith("www.") ? `https://${url}` : url;
		return `<a class="unlink" href="${href}" target="_blank" rel="noopener noreferrer">${url}</a>${match.slice(url.length)}`;
	});

let currentClose = null;

export const closeProfilePopover = () => {
	currentClose?.();
	currentClose = null;
};

export const openProfilePopover = async ({ anchor, userId, roomId }) => {
	const client = store.client;
	if (!anchor || !userId || !client) return;
	closeProfilePopover();

	const user = store.getUserView(roomId, userId);
	if (!user) return;

	const root = document.createElement("div");
	root.classList.add("profile-popover");
	root.setAttribute("role", "dialog");
	root.setAttribute("aria-label", user.name || userId);

	// The popover renders immediately with the Matrix user view; the
	// FLow profile record (bio, About, banner, ...) fills in when the
	// batch fetch resolves, so a slow/absent endpoint never makes the
	// click feel dead.
	let record = null;

	const banner = element("div", "profile-popover-banner");
	const hue = hueOf(user.id);
	banner.style.background = `linear-gradient(100deg, hsl(${hue} 38% 26%), hsl(${(hue + 50) % 360} 38% 20%))`;
	root.append(banner);

	const body = element("div", "profile-popover-body");
	const avatarShell = element("div", "profile-popover-av-shell");
	const avatar = userAvatar(user);
	avatar.classList.add("profile-popover-avatar");
	avatarShell.append(avatar);
	body.append(avatarShell);

	const name = element("div", "profile-popover-name", user.name);
	body.append(name, element("div", "profile-popover-handle", userId));

	const actions = element("div", "profile-popover-actions");
	const selfId = client.getUserId?.() ?? store.selfId;
	if (userId === selfId) {
		const edit = element("button", "button profile-popover-primary", "Edit profile");
		edit.type = "button";
		edit.addEventListener("click", () => {
			closeProfilePopover();
			document.dispatchEvent(new CustomEvent("flow:open-profile-settings"));
		});
		actions.append(edit);
		body.append(actions);
	} else if (user.ghost) {
		// Ghosts are mirror accounts: they cannot receive DMs. Say so in
		// the bio area, with the Discord icon instead of a text badge.
		const note = element("div", "profile-popover-bio profile-popover-ghost-note");
		const icon = element("span", "profile-popover-ghost-icon");
		icon.setAttribute("role", "img");
		icon.setAttribute("aria-label", "Discord ghost");
		getIcon("discord").then((svg) => { if (icon.isConnected) icon.innerHTML = svg; });
		note.append(icon, document.createTextNode("Discord ghost: this message was sent by a Discord user on the mirror."));
		body.append(note);
	} else {
		const dm = element("button", "button profile-popover-primary", "Send a DM");
		dm.type = "button";
		// A bare "@localpart" mention (no server) cannot be invited.
		if (!userId.includes(":")) dm.disabled = true;
		dm.addEventListener("click", () => {
			const existing = store.getDirectMessages().find((room) => room.peer === userId);
			closeProfilePopover();
			document.dispatchEvent(new CustomEvent("flow:open-dm", { detail: { userId, roomId: existing?.roomId ?? null } }));
		});
		actions.append(dm);
		body.append(actions);
	}

	root.append(body);

	const positionPopover = () => {
		const rect = anchor.getBoundingClientRect();
		const width = Math.min(320, window.innerWidth - 16);
		const height = root.offsetHeight || 280;
		const fitsRight = rect.right + 8 + width <= window.innerWidth - 8;
		const fitsLeft = rect.left - 8 - width >= 8;
		const left = fitsRight
			? rect.right + 8
			: fitsLeft
				? rect.left - width - 8
				: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
		root.style.left = `${left}px`;
		root.style.top = `${Math.max(8, Math.min(rect.top, window.innerHeight - height - 8))}px`;
	};

	(document.querySelector(".flow-app") ?? document.body).append(root);
	positionPopover();

	const onOutside = (event) => {
		if (!root.contains(event.target) && !anchor.contains(event.target)) closeProfilePopover();
	};
	const onEscape = (event) => {
		if (event.key === "Escape") closeProfilePopover();
	};
	currentClose = () => {
		root.remove();
		document.removeEventListener("pointerdown", onOutside, true);
		document.removeEventListener("keydown", onEscape, true);
		if (currentClose === closeSelf) currentClose = null;
	};
	const closeSelf = currentClose;
	// Defer so the opening click does not immediately close it.
	setTimeout(() => {
		document.addEventListener("pointerdown", onOutside, true);
		document.addEventListener("keydown", onEscape, true);
	}, 0);

	// Fill in the FLow profile record when it arrives (banner image or
	// gradient, name colour, bio, About excerpt, Public page action,
	// website quick link). Absent record: the popover stays as built.
	const applyRecord = () => {
		if (record?.nameColour) name.style.color = record.nameColour;

		if (record?.bannerMxc) {
			try {
				const img = element("img", "profile-popover-banner-img");
				void mediaCache.bindAnimatedImage(img, mxcToHttp(client, record.bannerMxc, 640, 170), { kind: "thumbnail" }, { kind: "gif", hoverContext: ".profile-popover" });
				img.alt = "";
				banner.replaceChildren(img);
			} catch {
				banner.style.background = record.gradient ? `linear-gradient(100deg, ${record.gradient[0]}, ${record.gradient[1]})` : "";
			}
		} else if (record?.gradient) {
			banner.style.background = `linear-gradient(100deg, ${record.gradient[0]}, ${record.gradient[1]})`;
		}

		if (record?.bio) {
			const bio = element("div", "profile-popover-bio");
			bio.innerHTML = linkify(record.bio);
			body.insertBefore(bio, actions);
		}

		if (record?.about) {
			const about = element("div", "profile-popover-about");
			about.innerHTML = renderFlowAbout(record.about);
			body.insertBefore(about, actions);
			// Long About excerpts collapse to 54px with a Read more toggle.
			if (about.scrollHeight > 56) {
				const more = element("button", "profile-popover-more", "Read more");
				more.type = "button";
				more.addEventListener("click", () => {
					const expanded = about.classList.toggle("expanded");
					more.textContent = expanded ? "Show less" : "Read more";
					positionPopover();
				});
				body.insertBefore(more, actions);
			}
		}

		if (record?.publicPage && userId.includes(":")) {
			const localpart = userId.replace(/^@/, "").split(":")[0];
			const server = userId.split(":").slice(1).join(":");
			const scheme = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(server) ? "http:" : "https:";
			const page = element("a", "button profile-popover-page", "Public page");
			page.href = `${scheme}//${server}/user/${encodeURIComponent(localpart)}`;
			page.target = "_blank";
			page.rel = "noopener noreferrer";
			actions.append(page);
			if (!actions.isConnected) body.append(actions);
		}

		if (record?.website) {
			let hostname = record.website;
			try { hostname = new URL(record.website).hostname; } catch { /* keep raw */ }
			const quick = element("a", "profile-popover-quicklink unlink");
			quick.href = record.website;
			quick.target = "_blank";
			quick.rel = "noopener noreferrer";
			quick.append(element("span", null, "↗"), element("span", null, hostname), element("span", "profile-popover-quicklink-label", "WEBSITE"));
			body.append(quick);
		}
	};

	void getFlowProfiles(client, [userId]).then((profiles) => {
		if (!root.isConnected) return;
		record = profiles.get(userId) ?? null;
		applyRecord();
		positionPopover();
	}).catch(() => {});
};
