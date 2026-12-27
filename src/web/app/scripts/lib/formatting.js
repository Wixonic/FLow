// Matrix HTML sanitizer, Markdown renderer, and outgoing Markdown -> HTML converter.
import { mediaCache } from "./media-cache.js";
import { store, uiState } from "../matrix/store.js";

const escapeHtml = (text = "") => String(text)
	.replaceAll("&", "&amp;")
	.replaceAll("<", "&lt;")
	.replaceAll(">", "&gt;")
	.replaceAll('"', "&quot;");

const safeHref = (raw = "") => {
	const value = String(raw).trim();
	if (/^(https?:\/\/|mailto:)/i.test(value)) return value;
	return null;
};

// Resolve a mention to its room member when possible so pills show the
// display name (a Discord ghost reads "@Wixonic", not its long MXID).
const resolveMention = (localpart, server) => {
	const userId = server ? `@${localpart}:${server}` : null;
	try {
		const members = uiState.roomId ? store.getMembers(uiState.roomId) : [];
		const member = members.find((candidate) => userId
			? candidate.id === userId
			: candidate.id.replace(/^@/, "").split(":")[0].toLowerCase() === localpart.toLowerCase());
		if (member) return { userId: member.id, label: member.name };
		if (userId) {
			const view = store.getUserView(uiState.roomId, userId);
			if (view?.name && view.name !== localpart) return { userId, label: view.name };
		}
	} catch {
		// Store unavailable (tests/native contexts): fall back below.
	}
	return { userId, label: localpart };
};

const mentionSpan = (localpart, server) => {
	const { userId, label } = resolveMention(localpart, server);
	return `<span class="mention" data-localpart="${escapeHtml(localpart)}"${userId ? ` data-user-id="${escapeHtml(userId)}"` : ""}>@${escapeHtml(label)}</span>`;
};

const decodeHref = (href) => {
	if (!href) return href;
	try { return decodeURIComponent(href); } catch { return href; }
};

// ---- Plain-text Markdown -> HTML (fallback & outgoing) --------------

const renderInline = (text) => {
	const placeholders = [];
	const stash = (html) => {
		placeholders.push(html);
		return `\u0000PLH${placeholders.length - 1}\u0000`;
	};
	const emphasis = (value) => value
		.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
		.replace(/__([^_]+)__/g, "<u>$1</u>")
		.replace(/~~([^~]+)~~/g, "<del>$1</del>")
		.replace(/\*([^*]+)\*/g, "<i>$1</i>")
		.replace(/\|\|([^|]+)\|\|/g, '<span class="mx-spoiler" data-mx-spoiler role="button" tabindex="0" aria-label="Spoiler, click to reveal">$1</span>');

	let work = escapeHtml(text);
	const hrefFor = (url) => url.startsWith("www.") ? `https://${url}` : url;
	work = work.replace(/`([^`]+)`/g, (_match, code) => stash(`<code>${code}</code>`));
	// Angle-bracketed URLs stay clickable but are stashed before autolinking
	// so link-embed extraction can suppress their embed (Discord behaviour).
	work = work.replace(/&lt;((?:https?:\/\/|www\.)[^\s]+?)&gt;/g, (_match, url) => {
		const clean = url.replace(/[.,;:!?]+$/, "");
		return stash(`<a class="link unlink" data-autolink="1" data-angle="1" href="${hrefFor(clean)}" target="_blank" rel="noopener noreferrer">${clean}</a>`);
	});
	work = work.replace(/\[([^\]]+)\]\(((?:https?:\/\/|www\.)[^\s)]+|mailto:[^\s)]+)\)/g, (_match, label, url) =>
		stash(`<a class="link unlink" href="${hrefFor(url)}" target="_blank" rel="noopener noreferrer">${emphasis(label)}</a>`));
	work = work.replace(/((?:(?:https?:\/\/|www\.)[^\s<]+)|(?<![\w.-])@([\w.-]+)(?::([\w.-]+))?)/g, (match, url, mentionUser, mentionServer) => {
		if (mentionUser) return stash(mentionSpan(mentionUser, mentionServer));
		const clean = url.replace(/[.,;:!?]+$/, "");
		const href = hrefFor(clean);
		const permalink = decodeHref(href).match(/^https:\/\/matrix\.to\/#\/@([\w.-]+):([\w.-]+)\/?$/);
		if (permalink) return stash(mentionSpan(permalink[1], permalink[2])) + url.slice(clean.length);
		return stash(`<a class="link unlink" data-autolink="1" href="${href}" target="_blank" rel="noopener noreferrer">${clean}</a>`) + url.slice(clean.length);
	});
	work = emphasis(work);
	return work.replace(/\u0000PLH(\d+)\u0000/g, (match, index) => placeholders[Number(index)] ?? match);
};

export const renderMarkdownHtml = (text = "") => {
	const lines = String(text).split("\n");
	let html = "";
	let quote = [];
	let codeBlock = null;
	let codeLang = "";

	const flushQuote = () => {
		if (quote.length === 0) return;
		html += `<blockquote>${quote.map(renderInline).join("<br>")}</blockquote>`;
		quote = [];
	};

	const flushCode = () => {
		if (codeBlock === null) return;
		const langAttr = codeLang ? ` class="language-${escapeHtml(codeLang)}"` : "";
		html += `<pre><code${langAttr}>${escapeHtml(codeBlock.join("\n"))}</code></pre>`;
		codeBlock = null;
		codeLang = "";
	};

	for (const line of lines) {
		const fenceMatch = line.match(/^```([\w.+-]*)\s*$/);
		if (fenceMatch) {
			if (codeBlock === null) {
				flushQuote();
				codeBlock = [];
				codeLang = fenceMatch[1] ?? "";
			} else {
				flushCode();
			}
			continue;
		}
		if (codeBlock !== null) {
			codeBlock.push(line);
			continue;
		}
		if (line.startsWith(">")) {
			quote.push(line.replace(/^>\s?/, ""));
			continue;
		}
		flushQuote();
		if (line.startsWith("-#")) {
			html += `<div class="footnote">${renderInline(line.slice(2).trim())}</div>`;
		} else {
			html += `${renderInline(line)}<br>`;
		}
	}
	flushQuote();
	flushCode();
	return html.replace(/<br>$/, "");
};

// Detect whether outgoing text contains Markdown formatting worth sending
// as org.matrix.custom.html (plain messages stay plain m.text).
const MARKDOWN_HINT = /(\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|\*[^*\s][^*]*\*|\|\|[^|]+\|\||`[^`]+`|```|^>\s?|^-#\s?|\[[^\]]+\]\((?:https?:\/\/|mailto:))/m;

export const markdownToMatrixContent = (text, customEmojiMap = null) => {
	const hasCustomEmoji = customEmojiMap && customEmojiMap.size > 0;
	if (!MARKDOWN_HINT.test(text) && !hasCustomEmoji) {
		return { msgtype: "m.text", body: text };
	}

	let body = text;
	let html = renderMarkdownHtml(text).replace(/ class="link unlink"/g, "").replace(/ class="mx-spoiler"/g, "");

	if (hasCustomEmoji) {
		for (const [token, item] of customEmojiMap.entries()) {
			const imgHtml = `<img data-mx-emoticon src="${escapeHtml(item.mxcUrl)}" alt=":${escapeHtml(item.shortcode)}:" title=":${escapeHtml(item.shortcode)}:" height="24">`;
			html = html.replaceAll(escapeHtml(token), imgHtml);
		}
	}

	return {
		msgtype: "m.text",
		body,
		format: "org.matrix.custom.html",
		formatted_body: html
	};
};

// ---- Matrix HTML sanitizer (DOMParser allowlist) --------------------

const ALLOWED_TAGS = new Set([
	"h1", "h2", "h3", "h4", "h5", "h6",
	"p", "br", "hr",
	"b", "strong", "i", "em", "u", "s", "del", "strike",
	"sup", "sub",
	"blockquote",
	"ul", "ol", "li",
	"pre", "code",
	"table", "thead", "tbody", "tr", "th", "td",
	"a", "span", "img", "div"
]);

const DROP_SUBTREE_TAGS = new Set([
	"mx-reply", "script", "style", "iframe", "object", "embed", "svg", "math", "form", "input", "button", "textarea", "select"
]);

const sanitizeNode = (node, outDoc) => {
	if (node.nodeType === Node.TEXT_NODE) {
		return outDoc.createTextNode(node.textContent ?? "");
	}
	if (node.nodeType !== Node.ELEMENT_NODE) return null;

	const tag = node.tagName.toLowerCase();
	if (DROP_SUBTREE_TAGS.has(tag)) return null;

	if (!ALLOWED_TAGS.has(tag)) {
		const frag = outDoc.createDocumentFragment();
		for (const child of node.childNodes) {
			const clean = sanitizeNode(child, outDoc);
			if (clean) frag.append(clean);
		}
		return frag;
	}

	// matrix.to user permalinks -> native FLow mention span. Hrefs are
	// usually percent-encoded (%40user%3Aserver): decode before matching.
	if (tag === "a") {
		const href = safeHref(node.getAttribute("href") ?? "");
		const permalink = decodeHref(href)?.match(/^https:\/\/matrix\.to\/#\/@([\w.-]+):([\w.-]+)\/?$/);
		if (permalink) {
			const span = outDoc.createElement("span");
			span.className = "mention";
			span.dataset.localpart = permalink[1];
			span.dataset.userId = `@${permalink[1]}:${permalink[2]}`;
			const linkText = node.textContent?.trim() ?? "";
			const { label } = resolveMention(permalink[1], permalink[2]);
			span.textContent = linkText && !/^@[\w.-]+(?::[\w.-]+)?$/.test(linkText) ? linkText : `@${label}`;
			return span;
		}
		const a = outDoc.createElement("a");
		if (href) {
			a.href = href;
			a.target = "_blank";
			a.rel = "noopener noreferrer";
			a.className = "link unlink";
		}
		for (const child of node.childNodes) {
			const clean = sanitizeNode(child, outDoc);
			if (clean) a.append(clean);
		}
		return a;
	}

	// Matrix custom emoji (MSC2545 / Element / Discord bridge)
	if (tag === "img") {
		const src = node.getAttribute("src") ?? "";
		const isEmoticon = node.hasAttribute("data-mx-emoticon");
		if (!src.startsWith("mxc://") || !isEmoticon) {
			const alt = node.getAttribute("alt") ?? "";
			return alt ? outDoc.createTextNode(alt) : null;
		}
		const img = outDoc.createElement("img");
		img.className = "emoji";
		img.alt = node.getAttribute("alt") ?? ":emoji:";
		img.title = node.getAttribute("title") ?? img.alt;
		img.dataset.mxEmoticon = "";
		img.dataset.mxcUrl = src;
		try {
			const httpUrl = store.client?.mxcUrlToHttp?.(src, 64, 64, "scale", false, false, true) ?? null;
			if (httpUrl) {
				void mediaCache.bindAnimatedImage(img, httpUrl, { mxcUrl: src, kind: "thumbnail", width: 64, height: 64, method: "scale" }, { kind: "gif", hoverContext: ".message" });
			}
		} catch {
			// leave alt text
		}
		img.addEventListener("error", () => {
			img.replaceWith(outDoc.createTextNode(img.alt));
		});
		return img;
	}

	const el = outDoc.createElement(tag);

	if (tag === "span" && node.classList.contains("mention")) {
		// FLow's own formatted mention pills: keep class + routing data
		// (the generic span path below would drop both).
		el.className = "mention";
		const localpart = node.getAttribute("data-localpart");
		const mentionUserId = node.getAttribute("data-user-id");
		if (localpart) el.dataset.localpart = localpart;
		if (mentionUserId) el.dataset.userId = mentionUserId;
	} else if (tag === "span" && node.hasAttribute("data-mx-spoiler")) {
		el.className = "mx-spoiler";
		el.dataset.mxSpoiler = node.getAttribute("data-mx-spoiler") ?? "";
		el.setAttribute("role", "button");
		el.setAttribute("tabindex", "0");
		el.setAttribute("aria-label", "Spoiler, click to reveal");
	} else if (tag === "code") {
		const cls = node.getAttribute("class") ?? "";
		const lang = cls.split(/\s+/).find((name) => /^language-[\w.+-]+$/.test(name));
		if (lang) el.className = lang;
	} else if (tag === "ol") {
		const start = node.getAttribute("start");
		if (start && /^\d+$/.test(start)) el.setAttribute("start", start);
	} else if (tag === "th" || tag === "td") {
		const colspan = node.getAttribute("colspan");
		const rowspan = node.getAttribute("rowspan");
		if (colspan && /^\d+$/.test(colspan)) el.setAttribute("colspan", colspan);
		if (rowspan && /^\d+$/.test(rowspan)) el.setAttribute("rowspan", rowspan);
	}

	for (const child of node.childNodes) {
		const clean = sanitizeNode(child, outDoc);
		if (clean) el.append(clean);
	}
	return el;
};

const enhanceCodeBlocks = (container) => {
	container.querySelectorAll("pre").forEach((pre) => {
		const code = pre.querySelector("code");
		if (!code) return;
		const wrapper = document.createElement("div");
		wrapper.className = "code-block";

		const langClass = [...code.classList].find((cls) => cls.startsWith("language-"));
		const langLabel = langClass ? langClass.slice("language-".length) : "";

		const header = document.createElement("div");
		header.className = "code-block-header";
		const lang = document.createElement("span");
		lang.className = "code-block-lang";
		lang.textContent = langLabel || "code";

		const copyBtn = document.createElement("button");
		copyBtn.type = "button";
		copyBtn.className = "code-block-copy";
		copyBtn.textContent = "Copy";
		copyBtn.addEventListener("click", async () => {
			try {
				await navigator.clipboard.writeText(code.textContent ?? "");
				copyBtn.textContent = "Copied";
				setTimeout(() => { copyBtn.textContent = "Copy"; }, 1400);
			} catch {
				// clipboard unavailable
			}
		});

		header.append(lang, copyBtn);
		pre.replaceWith(wrapper);
		wrapper.append(header, pre);
	});
};

const bindSpoilers = (container) => {
	container.querySelectorAll("[data-mx-spoiler]").forEach((spoiler) => {
		const toggle = () => spoiler.classList.toggle("revealed");
		spoiler.addEventListener("click", toggle);
		spoiler.addEventListener("keydown", (event) => {
			if (event.key === "Enter" || event.key === " ") {
				event.preventDefault();
				toggle();
			}
		});
	});
};

export const renderFormattedInto = (target, { text = "", format = null, formattedBody = null } = {}) => {
	if (format === "org.matrix.custom.html" && typeof formattedBody === "string" && formattedBody.trim()) {
		const parsed = new DOMParser().parseFromString(formattedBody, "text/html");
		const frag = document.createDocumentFragment();
		for (const child of parsed.body.childNodes) {
			const clean = sanitizeNode(child, document);
			if (clean) frag.append(clean);
		}
		target.append(frag);
	} else if (text) {
		const wrapper = document.createElement("div");
		wrapper.innerHTML = renderMarkdownHtml(text);
		while (wrapper.firstChild) target.append(wrapper.firstChild);
	}
	enhanceCodeBlocks(target);
	bindSpoilers(target);
};
