export const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	"\"": "&quot;",
	"'": "&#39;"
})[character]);

// Escaped text with **bold** and [label](https://…) links.
export const formatInline = (value) => {
	const escaped = escapeHtml(value);
	const bold = (text) => text.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
	const linkPattern = /\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g;
	let output = "";
	let lastIndex = 0;
	let match;
	while ((match = linkPattern.exec(escaped))) {
		output += bold(escaped.slice(lastIndex, match.index));
		output += `<a href="${match[2]}" target="_blank" rel="noopener noreferrer">${match[1]}</a>`;
		lastIndex = linkPattern.lastIndex;
	}
	return output + bold(escaped.slice(lastIndex));
};
