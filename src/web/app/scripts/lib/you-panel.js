// YouBar profile panel: Edit profile shortcut, presence selector row
// and the Switch account submenu (design validated on the v4 board).

import { getPresenceState, subscribePresence } from "./presence.js";
import { element } from "./element.js";
import { getIcon } from "./icon.js";
import { PresenceMenu } from "./presence-menu.js";
import { avatarFallback } from "../../components/app/views/shared/user.js";
import { configuration } from "../../../shared/configuration.js";

const CHECK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';

export const setupYouPanel = ({ container, selfId }) => {
	const trigger = container.querySelector("#you-trigger");
	const panel = container.querySelector("#you-panel");
	const presenceButton = container.querySelector("#you-presence-btn");
	const presenceMenu = container.querySelector("#you-presence-menu");
	const presenceLabel = container.querySelector("#you-presence-label");
	const presenceIcon = container.querySelector("#you-presence-icon");
	const switchButton = container.querySelector("#you-switch-account-btn");
	const switcher = container.querySelector("#you-switcher");
	const switcherAccounts = container.querySelector("#you-switcher-accounts");
	const editProfileButton = container.querySelector("#you-edit-profile");

	const manageAccounts = container.querySelector("#you-manage-accounts");
	if (manageAccounts) manageAccounts.href = `${configuration.identityWebUrl}/account/`;

	let open = false;
	let accountsSignature = "";
	let currentPresenceIconName = null;

	const closeSubmenus = () => {
		switcher?.classList.remove("is-open");
		switchButton?.setAttribute("aria-expanded", "false");
		presenceMenu?.classList.remove("is-open");
		presenceButton?.setAttribute("aria-expanded", "false");
	};

	const menu = presenceMenu ? new PresenceMenu(presenceMenu, {
		onDone: () => {
			closeSubmenus();
			presenceButton?.focus({ preventScroll: true });
		}
	}) : null;

	const closePanel = () => {
		open = false;
		panel?.classList.remove("is-open");
		panel?.setAttribute("aria-hidden", "true");
		trigger?.setAttribute("aria-expanded", "false");
		closeSubmenus();
	};

	const openPanel = () => {
		open = true;
		panel?.classList.add("is-open");
		panel?.setAttribute("aria-hidden", "false");
		trigger?.setAttribute("aria-expanded", "true");
		closeSubmenus();
	};

	const syncPresence = (state = getPresenceState()) => {
		if (presenceLabel) presenceLabel.textContent = state.label;
		if (presenceIcon) {
			const presence_status_name = state.status === "invisible" ? "invisible" : state.afk ? "idle" : state.status;
			presenceIcon.className = `yp-status-icon ${presence_status_name}`;
			if (state.icon && state.icon !== currentPresenceIconName) {
				currentPresenceIconName = state.icon;
				const requested_icon_name = state.icon;
				void getIcon(requested_icon_name).then((icon_svg) => {
					if (presenceIcon.isConnected && currentPresenceIconName === requested_icon_name) presenceIcon.innerHTML = icon_svg;
				});
			}
		}
		menu?.render(state);
	};

	trigger?.addEventListener("click", (event) => {
		event.stopPropagation();
		if (open) closePanel();
		else openPanel();
	});

	presenceButton?.addEventListener("click", (event) => {
		event.stopPropagation();
		const next = !presenceMenu?.classList.contains("is-open");
		closeSubmenus();
		presenceMenu?.classList.toggle("is-open", next);
		presenceButton.setAttribute("aria-expanded", next ? "true" : "false");
		if (next) menu?.open();
	});

	switchButton?.addEventListener("click", (event) => {
		event.stopPropagation();
		const next = !switcher?.classList.contains("is-open");
		closeSubmenus();
		switcher?.classList.toggle("is-open", next);
		switchButton.setAttribute("aria-expanded", next ? "true" : "false");
	});

	editProfileButton?.addEventListener("click", (event) => {
		event.stopPropagation();
		closePanel();
		document.dispatchEvent(new CustomEvent("flow:open-profile-settings"));
	});

	const onOutside = (event) => {
		if (!open) return;
		if (panel?.contains(event.target) || trigger?.contains(event.target) || presenceMenu?.contains(event.target) || switcher?.contains(event.target)) return;
		closePanel();
	};
	const onKey = (event) => {
		if (event.key !== "Escape" || !open) return;
		event.stopPropagation();
		if (menu?.back()) return;
		closePanel();
		trigger?.focus?.();
	};

	document.addEventListener("pointerdown", onOutside, true);
	document.addEventListener("keydown", onKey, true);
	const unsubscribePresence = subscribePresence(syncPresence);
	syncPresence();

	const update = (self) => {
		const localpart = String(selfId ?? "").replace(/^@/, "").split(":")[0];
		const name = self?.name ?? localpart;
		const server = String(selfId ?? "").split(":").slice(1).join(":") || configuration.serverName;
		const nameEl = container.querySelector("#you-panel-name");
		const mxidEl = container.querySelector("#you-panel-mxid");
		if (nameEl) nameEl.textContent = name;
		if (mxidEl) mxidEl.textContent = selfId;

		// Build the avatar from the user view instead of copying the
		// you-bar avatar's DOM: its image src is only set asynchronously
		// by mediaCache.bindImage, so a copy made here would lose it.
		const panelAvatar = container.querySelector("#you-panel-avatar");
		if (panelAvatar) {
			const fallback = avatarFallback({ id: selfId, name, avatarUrl: self?.avatarUrl });
			fallback.id = "you-panel-avatar";
			panelAvatar.replaceWith(fallback);
		}

		if (!switcherAccounts) return;
		const signature = `${selfId}|${name}|${server}|${self?.avatarUrl ?? ""}`;
		if (signature === accountsSignature) return;
		accountsSignature = signature;
		const row = element("button", "sw-row is-active");
		row.type = "button";
		row.setAttribute("role", "menuitemradio");
		row.setAttribute("aria-checked", "true");
		const avatar = element("span", "avatar");
		avatar.append(avatarFallback({ id: selfId, name, avatarUrl: self?.avatarUrl }));
		const info = element("span", "sw-info");
		const nameLine = element("span", "sw-name");
		nameLine.append(document.createTextNode(name));
		nameLine.append(element("span", "sw-host-tag", server));
		const mx = element("span", "sw-mx", selfId);
		info.append(nameLine, mx);
		const check = element("span", "sw-state");
		check.innerHTML = CHECK_SVG;
		row.append(avatar, info, check);
		row.addEventListener("click", () => closePanel());
		switcherAccounts.replaceChildren(row);
	};

	return {
		update,
		close: closePanel,
		destroy: () => {
			document.removeEventListener("pointerdown", onOutside, true);
			document.removeEventListener("keydown", onKey, true);
			unsubscribePresence?.();
		}
	};
};
