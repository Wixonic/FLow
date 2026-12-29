// YouBar profile panel: Edit profile shortcut, presence selector row
// and the Switch account submenu over the stored accounts.

import { getPresenceState, subscribePresence } from "./presence.js";
import { element } from "./element.js";
import { applyIcon } from "./icon.js";
import { PresenceMenu } from "./presence-menu.js";
import { avatarFallback } from "../../components/app/views/shared/user.js";
import { configuration } from "../../../shared/configuration.js";
import { saveAccountMeta } from "../matrix/client.js";

export const setupYouPanel = ({ container, selfId: self_id, accounts, onSwitchAccount: on_switch_account, onAddAccount: on_add_account }) => {
	const trigger = container.querySelector("#you-trigger");
	const panel = container.querySelector("#you-panel");
	const presence_button = container.querySelector("#you-presence-btn");
	const presence_menu = container.querySelector("#you-presence-menu");
	const presence_label = container.querySelector("#you-presence-label");
	const presence_icon = container.querySelector("#you-presence-icon");
	const switch_button = container.querySelector("#you-switch-account-btn");
	const switcher = container.querySelector("#you-switcher");
	const switcher_accounts = container.querySelector("#you-switcher-accounts");
	const edit_profile_button = container.querySelector("#you-edit-profile");
	const add_account_button = container.querySelector("#you-add-account");

	const manage_accounts = container.querySelector("#you-manage-accounts");
	if (manage_accounts) manage_accounts.href = `${configuration.identityWebUrl}/account/`;

	let open = false;
	let accounts_signature = "";
	let current_presence_icon_name = null;

	const closeSubmenus = () => {
		switcher?.classList.remove("is-open");
		if (switcher) switcher.inert = true;
		switch_button?.setAttribute("aria-expanded", "false");
		presence_menu?.classList.remove("is-open");
		if (presence_menu) presence_menu.inert = true;
		presence_button?.setAttribute("aria-expanded", "false");
	};

	const menu = presence_menu ? new PresenceMenu(presence_menu, {
		onDone: () => {
			closeSubmenus();
			presence_button?.focus({ preventScroll: true });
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
		if (presence_label) presence_label.textContent = state.label;
		if (presence_icon) {
			const presence_status_name = state.status === "invisible" ? "invisible" : state.afk ? "idle" : state.status;
			presence_icon.className = `yp-status-icon ${presence_status_name}`;
			if (state.icon && state.icon !== current_presence_icon_name) {
				current_presence_icon_name = state.icon;
				void applyIcon(presence_icon, state.icon);
			}
		}
		menu?.render(state);
	};

	trigger?.addEventListener("click", (event) => {
		event.stopPropagation();
		if (open) closePanel();
		else openPanel();
	});

	presence_button?.addEventListener("click", (event) => {
		event.stopPropagation();
		const next = !presence_menu?.classList.contains("is-open");
		closeSubmenus();
		if (presence_menu) presence_menu.inert = !next;
		presence_menu?.classList.toggle("is-open", next);
		presence_button.setAttribute("aria-expanded", next ? "true" : "false");
		if (next) menu?.open();
	});

	switch_button?.addEventListener("click", (event) => {
		event.stopPropagation();
		const next = !switcher?.classList.contains("is-open");
		closeSubmenus();
		if (switcher) switcher.inert = !next;
		switcher?.classList.toggle("is-open", next);
		switch_button.setAttribute("aria-expanded", next ? "true" : "false");
	});

	edit_profile_button?.addEventListener("click", (event) => {
		event.stopPropagation();
		closePanel();
		document.dispatchEvent(new CustomEvent("flow:open-profile-settings"));
	});

	add_account_button?.addEventListener("click", (event) => {
		event.stopPropagation();
		on_add_account?.();
	});

	const onOutside = (event) => {
		if (!open) return;
		if (panel?.contains(event.target) || trigger?.contains(event.target) || presence_menu?.contains(event.target) || switcher?.contains(event.target)) return;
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
	const unsubscribe_presence = subscribePresence(syncPresence);
	syncPresence();

	const update = (self) => {
		const localpart = String(self_id ?? "").replace(/^@/, "").split(":")[0];
		const name = self?.name ?? localpart;
		const name_el = container.querySelector("#you-panel-name");
		const mxid_el = container.querySelector("#you-panel-mxid");
		if (name_el) name_el.textContent = name;
		if (mxid_el) mxid_el.textContent = self_id;

		// Build the avatar from the user view instead of copying the
		// you-bar avatar's DOM: its image src is only set asynchronously
		// by mediaCache.bindImage, so a copy made here would lose it.
		const panel_avatar = container.querySelector("#you-panel-avatar");
		if (panel_avatar) {
			const fallback = avatarFallback({ id: self_id, name, avatarUrl: self?.avatarUrl });
			fallback.id = "you-panel-avatar";
			panel_avatar.replaceWith(fallback);
		}

		if (!switcher_accounts) return;

		// The stored accounts carry the last known profile of every
		// account; the active one is refreshed from the live self view
		// and persisted back so inactive rows keep a name and avatar.
		const stored_accounts = accounts?.length ? accounts : [{ userId: self_id }];
		const known_accounts = stored_accounts.map((account) => account.userId === self_id
			? { ...account, name: self?.name ?? account.name ?? name, avatarUrl: self?.avatarUrl ?? account.avatarUrl }
			: account);
		if (!known_accounts.some((account) => account.userId === self_id)) {
			known_accounts.push({ userId: self_id, name, avatarUrl: self?.avatarUrl });
		}
		const sorted_accounts = [...known_accounts].sort((left, right) => {
			if ((left.userId === self_id) !== (right.userId === self_id)) return left.userId === self_id ? -1 : 1;
			return (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0);
		});

		const signature = JSON.stringify(sorted_accounts.map((account) => [account.userId, account.name ?? "", account.avatarUrl ?? ""]));
		if (signature === accounts_signature) return;
		accounts_signature = signature;
		saveAccountMeta(self_id, { name: self?.name, avatarUrl: self?.avatarUrl });

		const accountRow = (account) => {
			const is_active = account.userId === self_id;
			const account_name = account.name ?? String(account.userId ?? "").replace(/^@/, "").split(":")[0] ?? name;
			const row = element("button", `sw-row${is_active ? " is-active" : ""}`);
			row.type = "button";
			row.setAttribute("role", "menuitemradio");
			row.setAttribute("aria-checked", String(is_active));
			const avatar = element("span", "avatar");
			avatar.append(avatarFallback({ id: account.userId, name: account_name, avatarUrl: account.avatarUrl }));
			const info = element("span", "sw-info");
			info.append(element("span", "sw-name", account_name), element("span", "sw-mx", account.userId));
			row.append(avatar, info);
			if (is_active) {
				const check = element("span", "sw-state");
				void applyIcon(check, "check");
				row.append(check);
			}
			row.addEventListener("click", (event) => {
				event.stopPropagation();
				if (is_active || !on_switch_account) closePanel();
				else on_switch_account(account.userId);
			});
			return row;
		};
		switcher_accounts.replaceChildren(...sorted_accounts.map(accountRow));
	};

	return {
		update,
		close: closePanel,
		destroy: () => {
			document.removeEventListener("pointerdown", onOutside, true);
			document.removeEventListener("keydown", onKey, true);
			unsubscribe_presence?.();
		}
	};
};
