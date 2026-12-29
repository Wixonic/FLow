import { element } from "./element.js";
import { applyIcon } from "./icon.js";

export const moderationIcon = (name) => {
	const slot = element("span", "ic");
	slot.setAttribute("aria-hidden", "true");
	void applyIcon(slot, name);
	return slot;
};

export const showToast = (message) => {
	const app = document.querySelector(".flow-app") ?? document.body;
	app.querySelector(".moderation-toast")?.remove();
	const toast = element("div", "moderation-toast");
	const text = element("span", null, message);
	const close = element("button", "close");
	close.type = "button";
	close.setAttribute("aria-label", "Close");
	close.append(moderationIcon("x"));

	close.addEventListener("click", () => toast.remove());
	toast.append(text, close);
	app.append(toast);
	setTimeout(() => toast.remove(), 5500);
};
