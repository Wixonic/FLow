// YouBar profile panel: Edit profile shortcut, presence selector row
// and the Switch account submenu over the stored accounts.

import { getPresenceState, subscribePresence } from "./presence.js";
import { element } from "./element.js";
import { getIcon } from "./icon.js";
import { PresenceMenu } from "./presence-menu.js";
import { avatarFallback } from "../../components/app/views/shared/user.js";
import { configuration } from "../../../shared/configuration.js";
import { saveAccountMeta } from "../matrix/client.js";

export const setupYouPanel = ({ container, selfId, accounts, onSwitchAccount, onAddAccount }) => {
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
	const addAccountButton = container.querySelector("#you-add-account");

	const manageAccounts = container.querySelector("#you-manage-accounts");
	if (manageAccounts) manageAccounts.href = `${configuration.identityWebUrl}/account/`;

	let open = false;
	let accountsSignature = "";
	let currentPresenceIconName = null;

	const closeSubmenus = () => {
		switcher?.classList.remove("is-open");
		if (switcher) switcher.inert = true;
		switchButton?.setAttribute("aria-expanded", "false");
		presenceMenu?.classList.remove("is-open");
		if (presenceMenu) presenceMenu.inert = true;
		presenceButton?.setAttribute("aria-expanded", "false");
	};

	const menu = presenceMenu ? new PresenceMenu(presenceMenu, {
		onDone: () => {
			closeSubmenus();
			presenceButton?.focus({ preventScroll: true });
		}
	}) : null;

	// Closed popovers start inert (renderApp clears the markup inert behind auth); each opener below lifts it.
	if (panel) panel.inert = true;
	closeSubmenus();

	const closePanel = () => {
		open = false;
		panel?.classList.remove("is-open");
		panel?.setAttribute("aria-hidden", "true");
		if (panel) panel.inert = true;
		trigger?.setAttribute("aria-expanded", "false");
		closeSubmenus();
	};

	const openPanel = () => {
		open = true;
		panel?.classList.add("is-open");
		panel?.setAttribute("aria-hidden", "false");
		if (panel) panel.inert = false;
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
		if (presenceMenu) presenceMenu.inert = !next;
		presenceMenu?.classList.toggle("is-open", next);
		presenceButton.setAttribute("aria-expanded", next ? "true" : "false");
		if (next) menu?.open();
	});

	switchButton?.addEventListener("click", (event) => {
		event.stopPropagation();
		const next = !switcher?.classList.contains("is-open");
		closeSubmenus();
		if (switcher) switcher.inert = !next;
		switcher?.classList.toggle("is-open", next);
		switchButton.setAttribute("aria-expanded", next ? "true" : "false");
	});

	editProfileButton?.addEventListener("click", (event) => {
		event.stopPropagation();
		closePanel();
		document.dispatchEvent(new CustomEvent("flow:open-profile-settings"));
	});

	addAccountButton?.addEventListener("click", (event) => {
		event.stopPropagation();
		onAddAccount?.();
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

		// The stored accounts carry the last known profile of every
		// account; the active one is refreshed from the live self view
		// and persisted back so inactive rows keep a name and avatar.
		const storedAccounts = accounts?.length ? accounts : [{ userId: selfId }];
		const knownAccounts = storedAccounts.map((account) => account.userId === selfId
			? { ...account, name: self?.name ?? account.name ?? name, avatarUrl: self?.avatarUrl ?? account.avatarUrl }
			: account);
		if (!knownAccounts.some((account) => account.userId === selfId)) {
			knownAccounts.push({ userId: selfId, name, avatarUrl: self?.avatarUrl });
		}
		const sortedAccounts = [...knownAccounts].sort((left, right) => {
			if ((left.userId === selfId) !== (right.userId === selfId)) return left.userId === selfId ? -1 : 1;
			return (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0);
		});

		const signature = JSON.stringify(sortedAccounts.map((account) => [account.userId, account.name ?? "", account.avatarUrl ?? ""]));
		if (signature === accountsSignature) return;
		accountsSignature = signature;
		saveAccountMeta(selfId, { name: self?.name, avatarUrl: self?.avatarUrl });

		const accountRow = (account) => {
			const isActive = account.userId === selfId;
			const accountName = account.name ?? String(account.userId ?? "").replace(/^@/, "").split(":")[0] ?? name;
			const row = element("button", `sw-row${isActive ? " is-active" : ""}`);
			row.type = "button";
			row.setAttribute("role", "menuitemradio");
			row.setAttribute("aria-checked", String(isActive));
			const avatar = element("span", "avatar");
			avatar.append(avatarFallback({ id: account.userId, name: accountName, avatarUrl: account.avatarUrl }));
			const info = element("span", "sw-info");
			info.append(element("span", "sw-name", accountName), element("span", "sw-mx", account.userId));
			row.append(avatar, info);
			if (isActive) {
				const check = element("span", "sw-state");
				void getIcon("check").then((checkSvg) => { if (check.isConnected) check.innerHTML = checkSvg; });
				row.append(check);
			}
			row.addEventListener("click", (event) => {
				event.stopPropagation();
				if (isActive || !onSwitchAccount) closePanel();
				else onSwitchAccount(account.userId);
			});
			return row;
		};
		switcherAccounts.replaceChildren(...sortedAccounts.map(accountRow));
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
