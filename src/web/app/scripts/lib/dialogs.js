import { element } from "./element.js";

// Mount inside .flow-app when available so CSS custom properties remain defined.
export const showDialog = (dialog, { replace = true } = {}) => {
	if (replace) {
		const previous_dialog = document.querySelector("dialog.media-cache-dialog[open]");
		previous_dialog?.close();
		previous_dialog?.remove();
	}
	(document.querySelector(".flow-app") ?? document.body).append(dialog);
	dialog.addEventListener("click", (event) => {
		if (event.target === dialog) dialog.close();
	});
	if (typeof dialog.showModal === "function") dialog.showModal();
	else dialog.setAttribute("open", "");
	return dialog;
};

export class ConfirmDialog {
	static open({ title = "Confirm", message, confirm_label = "Confirm", cancel_label = "Cancel", danger = false }) {
		return new Promise((resolve) => {
			let settled = false;
			const finish = (confirmed) => {
				if (settled) return;
				settled = true;
				resolve(confirmed);
			};

			const dialog = element("dialog", "media-cache-dialog flow-confirm-dialog");
			dialog.append(element("h2", null, title), element("p", "media-cache-note", message));

			const actions = element("div", "media-cache-actions");
			const cancel_button = element("button", "button", cancel_label);
			cancel_button.type = "button";
			cancel_button.autofocus = true;
			cancel_button.addEventListener("click", () => {
				finish(false);
				dialog.close();
			});

			const confirm_button = element("button", `button ${danger ? "media-cache-danger" : "media-cache-primary"}`, confirm_label);
			confirm_button.type = "button";
			confirm_button.addEventListener("click", () => {
				finish(true);
				dialog.close();
			});

			dialog.addEventListener("close", () => {
				finish(false);
				dialog.remove();
			});

			actions.append(cancel_button, confirm_button);
			dialog.append(actions);
			showDialog(dialog, { replace: false });
		});
	}
}

export class NoticeDialog {
	static open({ title = "Notice", message, button_label = "Close" }) {
		return new Promise((resolve) => {
			const dialog = element("dialog", "media-cache-dialog flow-notice-dialog");
			dialog.append(element("h2", null, title), element("p", "media-cache-note", message));

			const actions = element("div", "media-cache-actions");
			const close_button = element("button", "button media-cache-primary", button_label);
			close_button.type = "button";
			close_button.addEventListener("click", () => dialog.close());
			dialog.addEventListener("close", () => {
				dialog.remove();
				resolve();
			});

			actions.append(close_button);
			dialog.append(actions);
			showDialog(dialog, { replace: false });
		});
	}
}
