import { renderMarkdownHtml } from "../../../../scripts/lib/formatting.js";

// Rich composer: the editable surface re-renders markdown and mention
// pills from its markdown source on every change; serialization walks
// the DOM back to that source (pills become their MXID token). Caret
// positions are tracked in serialized-source offsets throughout.
const composerModel = (root) => {
	const segments = [];
	let text = "";
	const push = (segment) => { segments.push(segment); text += segment.value; };
	const pushMarker = (value) => push({ kind: "marker", node: null, value });
	const walk = (node, in_quote = false) => {
		if (node.nodeType === Node.TEXT_NODE) {
			push({ kind: "text", node, value: node.textContent ?? "" });
			return;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) return;
		if (node.classList?.contains("mention")) {
			const token = node.dataset.userId ?? (node.dataset.localpart ? `@${node.dataset.localpart}` : node.textContent ?? "");
			push({ kind: "pill", node, value: token });
			return;
		}
		const tag = node.tagName;
		const kids = () => { for (const child of node.childNodes) walk(child, in_quote); };
		if (tag === "BR") { pushMarker(in_quote ? "\n> " : "\n"); return; }
		if (tag === "PRE") {
			const code = node.querySelector("code");
			const lang_class = [...(code?.classList ?? [])].find((name) => name.startsWith("language-"));
			pushMarker(`\n\`\`\`${lang_class ? lang_class.slice("language-".length) : ""}\n`);
			for (const child of code?.childNodes ?? []) walk(child);
			pushMarker("\n```\n");
			return;
		}
		if (tag === "STRONG" || tag === "B") { pushMarker("**"); kids(); pushMarker("**"); return; }
		if (tag === "EM" || tag === "I") { pushMarker("*"); kids(); pushMarker("*"); return; }
		if (tag === "U") { pushMarker("__"); kids(); pushMarker("__"); return; }
		if (tag === "DEL" || tag === "S" || tag === "STRIKE") { pushMarker("~~"); kids(); pushMarker("~~"); return; }
		if (tag === "CODE") { pushMarker("`"); kids(); pushMarker("`"); return; }
		if (tag === "A") {
			// Autolinks are stashed with data-autolink by the renderer:
			// their text is the URL (href may lag one keystroke behind
			// the label while typing inside the link, which must not
			// turn the source into a markdown link).
			const href = node.getAttribute("href") ?? "";
			if (node.hasAttribute("data-angle")) { pushMarker("<"); kids(); pushMarker(">"); return; }
			if (node.hasAttribute("data-angle-destination")) { pushMarker("["); kids(); pushMarker(`](<${href}>)`); return; }
			if (node.hasAttribute("data-autolink")) { kids(); return; }
			const label = node.textContent ?? "";
			if (!href || label === href || href === `https://${label}`) { kids(); return; }
			pushMarker("["); kids(); pushMarker(`](${href})`);
			return;
		}
		if (node.classList?.contains("mx-spoiler")) { pushMarker("||"); kids(); pushMarker("||"); return; }
		if (tag === "BLOCKQUOTE") { pushMarker("> "); for (const child of node.childNodes) walk(child, true); pushMarker("\n"); return; }
		if (node.classList?.contains("footnote")) { pushMarker("-# "); kids(); pushMarker("\n"); return; }
		if (tag === "DIV" || tag === "P") { kids(); pushMarker("\n"); return; }
		kids();
	};
	for (const child of root.childNodes) walk(child);
	return { text, segments };
};

export class ComposerEditor {
	constructor(root) {
		this.root = root;
	}

	composerRawText() {
		return this.root ? composerModel(this.root).text : "";
	}
	getComposerText() {
		return this.composerRawText().replace(/\n+$/, "");
	}

	serializedOffsetAt(target_node, target_offset) {
		if (!this.root || !target_node || !this.root.contains(target_node)) return null;
		const range = document.createRange();
		range.selectNodeContents(this.root);
		range.setEnd(target_node, target_offset);
		return composerModel(range.cloneContents()).text.length;
	}

	composerCaretOffset() {
		const selection = window.getSelection();
		if (!selection?.rangeCount) return null;
		return this.serializedOffsetAt(selection.anchorNode, selection.anchorOffset);
	}

	composerSelectionOffsets() {
		const selection = window.getSelection();
		const text = this.composerRawText();
		if (!selection?.rangeCount) return { start: text.length, end: text.length };
		const anchor = this.serializedOffsetAt(selection.anchorNode, selection.anchorOffset);
		const focus = this.serializedOffsetAt(selection.focusNode, selection.focusOffset);
		if (anchor === null || focus === null) return { start: text.length, end: text.length };
		return { start: Math.min(anchor, focus), end: Math.max(anchor, focus) };
	}

	restoreComposerCaret(offset) {
		if (!this.root) return;
		const selection = window.getSelection();
		if (!selection) return;
		const place = (node, node_offset) => {
			const range = document.createRange();
			range.setStart(node, node_offset);
			range.collapse(true);
			selection.removeAllRanges();
			selection.addRange(range);
		};
		const placeBefore = (node) => {
			const range = document.createRange();
			range.setStartBefore(node);
			range.collapse(true);
			selection.removeAllRanges();
			selection.addRange(range);
		};
		const placeAfter = (node) => {
			const range = document.createRange();
			range.setStartAfter(node);
			range.collapse(true);
			selection.removeAllRanges();
			selection.addRange(range);
		};
		let remaining = offset ?? Number.MAX_SAFE_INTEGER;
		for (const segment of composerModel(this.root).segments) {
			if (segment.kind === "text") {
				if (remaining <= segment.value.length) { place(segment.node, remaining); return; }
				remaining -= segment.value.length;
			} else if (segment.kind === "pill") {
				if (remaining === 0) { placeBefore(segment.node); return; }
				if (remaining <= segment.value.length) { placeAfter(segment.node); return; }
				remaining -= segment.value.length;
			} else if (remaining < segment.value.length) {
				remaining = 0;
			} else {
				remaining -= segment.value.length;
			}
		}
		const { segments } = composerModel(this.root);
		const last_text = [...segments].reverse().find((segment) => segment.kind === "text");
		if (last_text) place(last_text.node, last_text.value.length);
		else place(this.root, 0);
	}

	applyComposerFormatting(caret_offset = null) {
		if (!this.root) return;
		const source = this.composerRawText();
		const offset = caret_offset ?? this.composerCaretOffset();
		if (source) this.root.innerHTML = renderMarkdownHtml(source);
		else this.root.replaceChildren();
		this.restoreComposerCaret(offset);
	}

	setComposerText(text, caret_offset = null) {
		if (!this.root) return;
		this.root.textContent = text;
		this.applyComposerFormatting(caret_offset ?? text.length);
	}

	setComposerPlaceholder(text) {
		if (!this.root) return;
		this.root.placeholder = text;
		if (text) this.root.dataset.placeholder = text;
		else delete this.root.dataset.placeholder;
	}
}
