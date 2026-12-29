import { element } from "./element.js";

export class AvatarPicker {
	file = null;
	removed = false;

	constructor(dialog, { label, initials, colour = "blue", existing_url, editable = false }) {
		this.field = element("div", "s-field");
		const row = element("div", "s-row");
		const preview = element("div", `s-preview-av dialog-avatar dialog-avatar-${colour}`);
		const input = element("input");
		input.type = "file";
		input.accept = "image/*";
		input.hidden = true;

		let preview_url = null;
		const releasePreview = () => {
			if (preview_url) URL.revokeObjectURL(preview_url);
			preview_url = null;
		};
		const showPreview = (url) => {
			preview.style.backgroundImage = url ? `url(${JSON.stringify(url)})` : "";
			preview.textContent = url ? "" : initials;
		};
		showPreview(existing_url);
		const choose_button = element("button", "button", editable ? "Change image…" : "Choose image…");
		choose_button.type = "button";
		choose_button.addEventListener("click", () => input.click());
		input.addEventListener("change", () => {
			const next_file = input.files?.[0];
			if (!next_file) return;
			releasePreview();
			this.file = next_file;
			this.removed = false;
			preview_url = URL.createObjectURL(next_file);
			showPreview(preview_url);
		});
		row.append(preview, choose_button);
		if (editable) {
			const remove_button = element("button", "button sm dialog-danger-text", "Remove");
			remove_button.type = "button";
			remove_button.addEventListener("click", () => {
				releasePreview();
				input.value = "";
				this.file = null;
				this.removed = true;
				showPreview(null);
			});
			row.append(remove_button);
		}
		row.append(input);
		this.field.append(element("label", null, label), row);
		dialog.addEventListener("close", releasePreview, { once: true });
	}
}

export const toggleField = (caption, description) => {
	const row = element("label", "s-row s-toggle-row");
	const info = element("span");
	info.append(element("span", "dialog-toggle-caption", caption), element("span", "mono dialog-info-dim", description));
	const input = element("input", "toggle-sw");
	input.type = "checkbox";
	row.append(info, input);
	return { row, input };
};
