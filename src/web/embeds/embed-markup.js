import { escapeHtml, formatInline as formatSharedInline, safeHref } from "../shared/markup.js";

export { escapeHtml };

export const icon = (name, extra_class = "") => `<svg class="ic${extra_class ? ` ${extra_class}` : ""}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;

export const safeHttps = (value) => safeHref(value, { allowed_protocols: ["https:"] });

export const formatInline = (value, bold_tag = "strong") => formatSharedInline(value, { bold_tag });

export const renderMarkdown = (value) => {
	const blocks = String(value ?? "").trim().split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);
	return blocks.map((block) => {
		const lines = block.split("\n").map((line) => line.trim());
		if (lines.every((line) => line.startsWith("- "))) {
			return `<ul>${lines.map((line) => `<li>${formatInline(line.slice(2))}</li>`).join("")}</ul>`;
		}
		if (lines.every((line) => line.startsWith("> "))) {
			return `<blockquote>${lines.map((line) => formatInline(line.slice(2))).join("<br>")}</blockquote>`;
		}
		return `<p>${lines.map((line) => formatInline(line)).join("<br>")}</p>`;
	}).join("");
};

export const createEmbedIcon = (name) => {
	const namespace = "http://www.w3.org/2000/svg";
	const icon = document.createElementNS(namespace, "svg");
	icon.setAttribute("class", "ic");
	icon.setAttribute("aria-hidden", "true");
	const use = document.createElementNS(namespace, "use");
	use.setAttribute("href", `#i-${name}`);
	icon.append(use);
	return icon;
};

export const mediaUrl = (value) => {
	if (typeof value !== "string" || !value.trim()) return null;
	try {
		const url = new URL(value, location.href);
		return url.protocol === "https:" || url.origin === location.origin ? url.href : null;
	} catch {
		return null;
	}
};
