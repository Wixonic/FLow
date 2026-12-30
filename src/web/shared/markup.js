export const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	"\"": "&quot;",
	"'": "&#39;"
})[character]);

export const safeHref = (raw_value = "", { allowed_protocols = ["https:", "http:", "mailto:"] } = {}) => {
	const trimmed = String(raw_value).trim();
	if (!trimmed) return null;
	try {
		const parsed = new URL(trimmed);
		if (allowed_protocols.includes(parsed.protocol)) return parsed.href;
	} catch {
		return null;
	}
	return null;
};

export const formatInline = (value, { allow_http = false, rich = false, bold_tag = "b" } = {}) => {
	const source = String(value ?? "");
	const tag = bold_tag === "strong" ? "strong" : "b";
	const formatText = (text) => {
		const formatted = escapeHtml(text).replace(/\*\*([^*]+)\*\*/g, `<${tag}>$1</${tag}>`);
		return rich ? formatted.replace(/\*([^*]+)\*/g, "<i>$1</i>").replace(/`([^`]+)`/g, "<code>$1</code>") : formatted;
	};
	const link_pattern = allow_http
		? /\[([^\]]+)\]\((?:<((?:https?:\/\/)[^\s>]+)>|((?:https?:\/\/)(?:[^\s()]|\([^\s()]*\))+))\)/g
		: /\[([^\]]+)\]\((?:<(https:\/\/[^\s>]+)>|(https:\/\/(?:[^\s()]|\([^\s()]*\))+))\)/g;
	const allowed_protocols = allow_http ? ["https:", "http:"] : ["https:"];
	let output = "";
	let last_index = 0;
	let match;
	while ((match = link_pattern.exec(source))) {
		output += formatText(source.slice(last_index, match.index));
		const label = rich ? formatText(match[1]) : escapeHtml(match[1]);
		const href = safeHref(match[2] ?? match[3], { allowed_protocols });
		output += href ? `<a href="${escapeHtml(href)}"${rich ? "" : ' target="_blank"'} rel="noopener noreferrer">${label}</a>` : label;
		last_index = link_pattern.lastIndex;
	}
	return output + formatText(source.slice(last_index));
};
