// Matrix HTML sanitizer, Markdown renderer, and outgoing Markdown -> HTML converter.
import { localpartOf } from "../../../shared/identifiers.js";
import { escapeHtml, safeHref } from "../../../shared/markup.js";
import { mediaCache } from "./media-cache.js";
import { store, uiState } from "../matrix/store.js";

// Resolve a mention to its room member when possible so pills show the
// display name (a Discord ghost reads "@Wixonic", not its long MXID).
const resolveMention = (localpart, server) => {
	const user_id = server ? `@${localpart}:${server}` : null;
	try {
		const members = uiState.roomId ? store.getMembers(uiState.roomId) : [];
		const member = members.find((candidate) => user_id
			? candidate.id === user_id
			: localpartOf(candidate.id).toLowerCase() === localpart.toLowerCase());
		if (member) return { userId: member.id, label: member.name };
		if (user_id) {
			const view = store.getUserView(uiState.roomId, user_id);
			if (view?.name && view.name !== localpart) return { userId: user_id, label: view.name };
		}
	} catch {
		// Store unavailable (tests/native contexts): fall back below.
	}
	return { userId: user_id, label: localpart };
};

const mentionSpan = (localpart, server) => {
	const { userId: user_id, label } = resolveMention(localpart, server);
	return `<span class="mention" data-localpart="${escapeHtml(localpart)}"${user_id ? ` data-user-id="${escapeHtml(user_id)}"` : ""}>@${escapeHtml(label)}</span>`;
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
	// Markdown links first, including the <url> destination form, so the
	// angle autolink below cannot tear `[label](<url>)` apart.
	work = work.replace(/\[([^\]]+)\]\((?:&lt;((?:https?:\/\/|www\.)[^\s]+?)&gt;|((?:https?:\/\/|www\.)(?:[^\s()]|\([^\s()]*\))+|mailto:[^\s)]+))\)/g, (_match, label, angle_url, plain_url) => {
		const url = angle_url ?? plain_url;
		const angle_marker = angle_url ? ' data-angle-destination="1"' : "";
		return stash(`<a class="link unlink"${angle_marker} href="${hrefFor(url)}" target="_blank" rel="noopener noreferrer">${emphasis(label)}</a>`);
	});
	// Standalone angle-bracketed URLs stay clickable but are stashed before
	// autolinking so link-embed extraction can suppress their embed.
	work = work.replace(/&lt;((?:https?:\/\/|www\.)[^\s]+?)&gt;/g, (_match, url) => {
		const clean = url.replace(/[.,;:!?]+$/, "");
		return stash(`<a class="link unlink" data-autolink="1" data-angle="1" href="${hrefFor(clean)}" target="_blank" rel="noopener noreferrer">${clean}</a>`);
	});
	work = work.replace(/((?:(?:https?:\/\/|www\.)[^\s<]+)|(?<![\w.-])@([\w.-]+)(?::([\w.-]+))?)/g, (match, url, mention_user, mention_server) => {
		if (mention_user) return stash(mentionSpan(mention_user, mention_server));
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
	let code_block = null;
	let code_lang = "";

	const flushQuote = () => {
		if (quote.length === 0) return;
		html += `<blockquote>${quote.map(renderInline).join("<br>")}</blockquote>`;
		quote = [];
	};

	const flushCode = () => {
		if (code_block === null) return;
		const lang_attr = code_lang ? ` class="language-${escapeHtml(code_lang)}"` : "";
		html += `<pre><code${lang_attr}>${escapeHtml(code_block.join("\n"))}</code></pre>`;
		code_block = null;
		code_lang = "";
	};

	for (const line of lines) {
		const fence_match = line.match(/^```([\w.+-]*)\s*$/);
		if (fence_match) {
			if (code_block === null) {
				flushQuote();
				code_block = [];
				code_lang = fence_match[1] ?? "";
			} else {
				flushCode();
			}
			continue;
		}
		if (code_block !== null) {
			code_block.push(line);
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
const MARKDOWN_HINT = /(\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|\*[^*\s][^*]*\*|\|\|[^|]+\|\||`[^`]+`|```|^>\s?|^-#\s?|\[[^\]]+\]\(\s*<?(?:https?:\/\/|www\.|mailto:))/m;

export const markdownToMatrixContent = (text, custom_emoji_map = null) => {
	const has_custom_emoji = custom_emoji_map && custom_emoji_map.size > 0;
	if (!MARKDOWN_HINT.test(text) && !has_custom_emoji) {
		return { msgtype: "m.text", body: text };
	}

	let body = text;
	let html = renderMarkdownHtml(text).replace(/ class="link unlink"/g, "").replace(/ class="mx-spoiler"/g, "");

	if (has_custom_emoji) {
		for (const [token, item] of custom_emoji_map.entries()) {
			const img_html = `<img data-mx-emoticon src="${escapeHtml(item.mxcUrl)}" alt=":${escapeHtml(item.shortcode)}:" title=":${escapeHtml(item.shortcode)}:" height="24">`;
			html = html.replaceAll(escapeHtml(token), img_html);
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

const sanitizeNode = (node, out_doc) => {
	if (node.nodeType === Node.TEXT_NODE) {
		return out_doc.createTextNode(node.textContent ?? "");
	}
	if (node.nodeType !== Node.ELEMENT_NODE) return null;

	const tag = node.tagName.toLowerCase();
	if (DROP_SUBTREE_TAGS.has(tag)) return null;

	if (!ALLOWED_TAGS.has(tag)) {
		const frag = out_doc.createDocumentFragment();
		for (const child of node.childNodes) {
			const clean = sanitizeNode(child, out_doc);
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
			const span = out_doc.createElement("span");
			span.className = "mention";
			span.dataset.localpart = permalink[1];
			span.dataset.userId = `@${permalink[1]}:${permalink[2]}`;
			const link_text = node.textContent?.trim() ?? "";
			const { label } = resolveMention(permalink[1], permalink[2]);
			span.textContent = link_text && !/^@[\w.-]+(?::[\w.-]+)?$/.test(link_text) ? link_text : `@${label}`;
			return span;
		}
		const a = out_doc.createElement("a");
		if (href) {
			a.href = href;
			a.target = "_blank";
			a.rel = "noopener noreferrer";
			a.className = "link unlink";
		}
		for (const child of node.childNodes) {
			const clean = sanitizeNode(child, out_doc);
			if (clean) a.append(clean);
		}
		return a;
	}

	// Matrix custom emoji (MSC2545 / Element / Discord bridge)
	if (tag === "img") {
		const src = node.getAttribute("src") ?? "";
		const is_emoticon = node.hasAttribute("data-mx-emoticon");
		if (!src.startsWith("mxc://") || !is_emoticon) {
			const alt = node.getAttribute("alt") ?? "";
			return alt ? out_doc.createTextNode(alt) : null;
		}
		const img = out_doc.createElement("img");
		img.className = "emoji";
		img.alt = node.getAttribute("alt") ?? ":emoji:";
		img.title = node.getAttribute("title") ?? img.alt;
		img.dataset.mxEmoticon = "";
		img.dataset.mxcUrl = src;
		try {
			const http_url = store.client?.mxcUrlToHttp?.(src, 64, 64, "scale", false, false, true) ?? null;
			if (http_url) {
				void mediaCache.bindAnimatedImage(img, http_url, { mxcUrl: src, kind: "thumbnail", width: 64, height: 64, method: "scale" }, { kind: "gif", hoverContext: ".message" });
			}
		} catch {
			// leave alt text
		}
		img.addEventListener("error", () => {
			img.replaceWith(out_doc.createTextNode(img.alt));
		});
		return img;
	}

	const el = out_doc.createElement(tag);

	if (tag === "span" && node.classList.contains("mention")) {
		// FLow's own formatted mention pills: keep class + routing data
		// (the generic span path below would drop both).
		el.className = "mention";
		const localpart = node.getAttribute("data-localpart");
		const mention_user_id = node.getAttribute("data-user-id");
		if (localpart) el.dataset.localpart = localpart;
		if (mention_user_id) el.dataset.userId = mention_user_id;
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
		const clean = sanitizeNode(child, out_doc);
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

		const lang_class = [...code.classList].find((cls) => cls.startsWith("language-"));
		const lang_label = lang_class ? lang_class.slice("language-".length) : "";

		const header = document.createElement("div");
		header.className = "code-block-header";
		const lang = document.createElement("span");
		lang.className = "code-block-lang";
		lang.textContent = lang_label || "code";

		const copy_btn = document.createElement("button");
		copy_btn.type = "button";
		copy_btn.className = "code-block-copy";
		copy_btn.textContent = "Copy";
		copy_btn.addEventListener("click", async () => {
			try {
				await navigator.clipboard.writeText(code.textContent ?? "");
				copy_btn.textContent = "Copied";
				setTimeout(() => { copy_btn.textContent = "Copy"; }, 1400);
			} catch {
				// clipboard unavailable
			}
		});

		header.append(lang, copy_btn);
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

// Split a text node's content into literal text, markdown links, and
// bare URLs. Older Discord-bridged events carry `[label](<url>)` and
// `[label](url)` as literal formatted_body text (the bridge's link
// conversion was broken), so rendering heals them into anchors here
// instead of showing raw brackets on already-stored messages.
export const textLinkSegments = (text) => {
	const value = String(text);
	const segments = [];
	const pattern = /\[([^\]]+)\]\(\s*<((?:https?:\/\/|www\.)[^\s>]+)>\s*\)|\[([^\]]+)\]\(((?:https?:\/\/|www\.)(?:[^\s()]|\([^\s()]*\))+)\)|\[([^\]]+)\]\((mailto:[^\s)]+)\)|((?:https?:\/\/|www\.)[^\s<]+)/g;
	let last_index = 0;
	for (const match of value.matchAll(pattern)) {
		if (match.index > last_index) segments.push({ kind: "text", text: value.slice(last_index, match.index) });
		const label = match[1] ?? match[3] ?? match[5];
		const href = match[2] ?? match[4] ?? match[6];
		if (href) segments.push({ kind: "link", label, href });
		else segments.push({ kind: "url", text: match[7] });
		last_index = match.index + match[0].length;
	}
	if (last_index < value.length) segments.push({ kind: "text", text: value.slice(last_index) });
	return segments;
};

const linkOrMentionNode = (label, href) => {
	const permalink = decodeHref(href).match(/^https:\/\/matrix\.to\/#\/@([\w.-]+):([\w.-]+)\/?$/);
	if (permalink) {
		const { userId: user_id, label: resolved_label } = resolveMention(permalink[1], permalink[2]);
		const span = document.createElement("span");
		span.className = "mention";
		span.dataset.localpart = permalink[1];
		if (user_id) span.dataset.userId = user_id;
		const trimmed_label = label.trim();
		span.textContent = trimmed_label && trimmed_label !== href && !/^@[\w.-]+(?::[\w.-]+)?$/.test(trimmed_label) ? label : `@${resolved_label}`;
		return span;
	}
	const anchor = document.createElement("a");
	anchor.className = "link unlink";
	anchor.dataset.autolink = "1";
	anchor.href = href;
	anchor.target = "_blank";
	anchor.rel = "noopener noreferrer";
	anchor.textContent = label;
	return anchor;
};

// Sender HTML is rendered as-is, so bare URLs and markdown links a
// bridge left as plain text stay unclickable here (the plain-text
// fallback autolinks them). Wrap them in anchors, leaving links,
// code, and mentions untouched.
const autolinkBareUrls = (root) => {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	const text_nodes = [];
	let text_node;
	while ((text_node = walker.nextNode())) text_nodes.push(text_node);
	for (const node of text_nodes) {
		// Top-level text nodes of the fragment have no parentElement; only
		// an <a>/<code>/<pre> ancestor (none for those) excludes a node.
		if (node.parentElement?.closest("a, code, pre")) continue;
		const text = node.textContent ?? "";
		if (!text.includes("http") && !text.includes("www.") && !text.includes("mailto:")) continue;
		const fragment = document.createDocumentFragment();
		let changed = false;
		for (const segment of textLinkSegments(text)) {
			if (segment.kind === "text") {
				fragment.append(document.createTextNode(segment.text));
				continue;
			}
			if (segment.kind === "link") {
				const href = segment.href.startsWith("www.") ? `https://${segment.href}` : segment.href;
				fragment.append(linkOrMentionNode(segment.label, href));
				changed = true;
				continue;
			}
			const clean_url = segment.text.replace(/[.,;:!?>\]]+$/, "");
			if (!clean_url) {
				fragment.append(document.createTextNode(segment.text));
				continue;
			}
			const href = clean_url.startsWith("www.") ? `https://${clean_url}` : clean_url;
			fragment.append(linkOrMentionNode(clean_url, href));
			fragment.append(document.createTextNode(segment.text.slice(clean_url.length)));
			changed = true;
		}
		if (!changed) continue;
		node.replaceWith(fragment);
	}
};

export const renderFormattedInto = (target, { text = "", format = null, formattedBody: formatted_body = null } = {}) => {
	if (format === "org.matrix.custom.html" && typeof formatted_body === "string" && formatted_body.trim()) {
		const parsed = new DOMParser().parseFromString(formatted_body, "text/html");
		const frag = document.createDocumentFragment();
		for (const child of parsed.body.childNodes) {
			const clean = sanitizeNode(child, document);
			if (clean) frag.append(clean);
		}
		autolinkBareUrls(frag);
		target.append(frag);
	} else if (text) {
		const wrapper = document.createElement("div");
		wrapper.innerHTML = renderMarkdownHtml(text);
		while (wrapper.firstChild) target.append(wrapper.firstChild);
	}
	enhanceCodeBlocks(target);
	bindSpoilers(target);
};
