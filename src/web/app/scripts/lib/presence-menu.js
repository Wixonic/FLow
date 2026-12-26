// Status list of the profile panel, with the Do Not Disturb duration as a second screen.

import { element } from "./element.js";
import { getIcon } from "./icon.js";
import { DND_DURATIONS, PRESENCE_STATUSES, getPresenceState, setDndDuration, setPresenceStatus } from "./presence.js";

export class PresenceMenu {
	#root;
	#onDone;
	#statusView = element("div", "pm-view");
	#durationView = element("div", "pm-view");
	#statusButtons = new Map();
	#durationButtons = new Map();
	#durationHint = element("span", "pm-hint");

	constructor(root, { onDone } = {}) {
		this.#root = root;
		this.#onDone = onDone;
		this.#buildStatusView();
		this.#buildDurationView();
		root.replaceChildren(this.#statusView, this.#durationView);
		root.addEventListener("click", (event) => event.stopPropagation());
		root.addEventListener("keydown", (event) => this.#moveFocus(event));
	}

	open() {
		this.#show(this.#statusView);
		this.render();
		this.#statusButtons.get(getPresenceState().status)?.focus({ preventScroll: true });
	}

	// Returns true when Escape only had to leave the duration screen.
	back() {
		if (this.#durationView.hidden || !this.#root.classList.contains("is-open")) return false;
		this.#show(this.#statusView);
		this.#statusButtons.get("dnd")?.focus({ preventScroll: true });
		return true;
	}

	render(state = getPresenceState()) {
		for (const [status, button] of this.#statusButtons) this.#setChecked(button, status === state.status);
		for (const [duration, button] of this.#durationButtons) this.#setChecked(button, state.status === "dnd" && duration === state.duration);
		this.#durationHint.textContent = state.status === "dnd" ? state.durationLabel : "";
	}

	#setChecked(button, checked) {
		button.classList.toggle("is-active", checked);
		button.setAttribute("aria-checked", String(checked));
	}

	#show(view) {
		this.#statusView.hidden = view !== this.#statusView;
		this.#durationView.hidden = view !== this.#durationView;
	}

	#buildStatusView() {
		for (const status of PRESENCE_STATUSES.filter((entry) => !entry.disabled)) {
			const button = this.#buildItem(status.label, () => {
				setPresenceStatus(status.id);
				if (status.id !== "dnd") {
					this.#onDone?.();
					return;
				}
				this.#show(this.#durationView);
				this.render();
				this.#durationButtons.get(getPresenceState().duration)?.focus({ preventScroll: true });
			});
			const status_icon_slot = element("span", `pm-icon ${status.id}`);
			status_icon_slot.setAttribute("aria-hidden", "true");
			this.#loadIcon(status_icon_slot, status.icon);
			button.prepend(status_icon_slot);
			if (status.id === "dnd") {
				button.setAttribute("aria-haspopup", "menu");
				const chevron_slot = element("span", "pm-chevron");
				chevron_slot.setAttribute("aria-hidden", "true");
				this.#loadIcon(chevron_slot, "caret-right");
				button.append(this.#durationHint, chevron_slot);
			}
			this.#statusButtons.set(status.id, button);
			this.#statusView.append(button);
		}
	}

	#loadIcon(icon_slot, icon_name) {
		void getIcon(icon_name).then((icon_svg) => { if (icon_slot.isConnected) icon_slot.innerHTML = icon_svg; });
	}

	#buildDurationView() {
		const back = element("button", "pm-row pm-back");
		const back_icon_slot = element("span", "pm-back-icon");
		back_icon_slot.setAttribute("aria-hidden", "true");
		this.#loadIcon(back_icon_slot, "caret-right");
		back.append(back_icon_slot, element("span", "pm-label", "Do Not Disturb"));
		back.type = "button";
		back.setAttribute("role", "menuitem");
		back.setAttribute("aria-label", "Back to statuses");
		back.addEventListener("click", () => this.back());
		this.#durationView.append(back);

		for (const duration of DND_DURATIONS) {
			const button = this.#buildItem(duration.label, () => {
				setDndDuration(duration.id);
				this.#onDone?.();
			});
			this.#durationButtons.set(duration.id, button);
			this.#durationView.append(button);
		}
	}

	#buildItem(label, onSelect) {
		const button = element("button", "pm-row");
		button.type = "button";
		button.setAttribute("role", "menuitemradio");
		button.append(element("span", "pm-label", label));
		button.addEventListener("click", onSelect);
		return button;
	}

	#moveFocus(event) {
		const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
		if (!step) return;
		const buttons = [...this.#root.querySelectorAll(".pm-view:not([hidden]) .pm-row")];
		if (buttons.length === 0) return;
		const index = buttons.indexOf(document.activeElement);
		const nextIndex = index < 0 ? (step > 0 ? 0 : buttons.length - 1) : ((index + step) % buttons.length + buttons.length) % buttons.length;
		buttons.at(nextIndex)?.focus();
		event.preventDefault();
	}
}
