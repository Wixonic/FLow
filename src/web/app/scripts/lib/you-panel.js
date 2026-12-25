// YouBar profile panel: Send a DM, presence selector row and the
// Switch account submenu (design validated on the v4 board).

import { getPresenceState, subscribePresence } from "./presence.js";
import { element } from "./element.js";
import { PresenceMenu } from "./presence-menu.js";
import { configuration } from "../../../shared/configuration.js";

const CHECK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';

export const setupYouPanel = ({ container, selfId, onSendDm }) => {
	const trigger = container.querySelector("#you-trigger");
	const panel = container.querySelector("#you-panel");
	const presenceButton = container.querySelector("#you-presence-btn");
	const presenceMenu = container.querySelector("#you-presence-menu");
	const presenceLabel = container.querySelector("#you-presence-label");
	const presenceDot = container.querySelector("#you-presence-dot");
	const switchButton = container.querySelector("#you-switch-account-btn");
	const switcher = container.querySelector("#you-switcher");
	const switcherAccounts = container.querySelector("#you-switcher-accounts");
	const sendDm = container.querySelector("#you-send-dm");

	const manageAccounts = container.querySelector("#you-manage-accounts");
	if (manageAccounts) manageAccounts.href = `${configuration.identityWebUrl}/account/`;

	let open = false;
	let accountsSignature = "";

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
		if (presenceDot) {
			const dotStatus = state.status === "invisible" ? "invisible" : state.afk ? "idle" : state.status;
			presenceDot.className = `yp-status-dot ${dotStatus}`;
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

	sendDm?.addEventListener("click", (event) => {
		event.stopPropagation();
		closePanel();
		onSendDm?.();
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

		const panelAvatar = container.querySelector("#you-panel-avatar");
		const selfAvatar = container.querySelector("#self-avatar");
		if (panelAvatar) {
			panelAvatar.replaceChildren();
			if (selfAvatar && selfAvatar.childNodes.length > 0) {
				panelAvatar.innerHTML = selfAvatar.innerHTML;
			} else {
				panelAvatar.textContent = (name.trim()[0] || "?").toUpperCase();
			}
			panelAvatar.style.background = selfAvatar?.style.background || "";
		}

		if (!switcherAccounts) return;
		const signature = `${selfId}|${name}|${server}`;
		if (signature === accountsSignature) return;
		accountsSignature = signature;
		const row = element("button", "sw-row is-active");
		row.type = "button";
		row.setAttribute("role", "menuitemradio");
		row.setAttribute("aria-checked", "true");
		const avatar = element("span", "avatar");
		const fallback = element("span", "avatar-fallback", (name.trim()[0] || "?").toUpperCase());
		fallback.style.background = `hsl(${(selfId ?? "").split("").reduce((total, char) => (total * 31 + char.charCodeAt(0)) % 360, 0)} 45% 40%)`;
		avatar.append(fallback);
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
