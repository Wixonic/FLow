// Emoji picker: standard Unicode emojis + FLow custom emojis (with Unicode
// fallback so Matrix standard clients and the Discord bridge keep working).
import { mediaCache } from "./media-cache.js";
import { store } from "../matrix/store.js";

const RECENTS_KEY = "flow.emoji.recents.v1";
const MAX_RECENTS = 16;

export const STANDARD_EMOJIS = [
	{
		category: "Smileys & Emotion",
		emojis: [
			"😀", "😃", "😄", "😁", "😆", "😅", "😂", "🤣", "😊", "😇",
			"🙂", "🙃", "😉", "😌", "😍", "🥰", "😘", "😗", "😙", "😚",
			"😋", "😛", "😝", "😜", "🤪", "🤨", "🧐", "🤓", "😎", "🤩",
			"🥳", "😏", "😒", "😞", "😔", "😕", "🙁", "☹️", "😣", "😖",
			"😫", "😩", "🥺", "😢", "😭", "😤", "😠", "😡", "🤬", "🤯",
			"😳", "🥵", "🥶", "😱", "😨", "😰", "😥", "😓", "🤗", "🤔",
			"🫣", "🤭", "🤫", "🤥", "😶", "😐", "😑", "😬", "🙄", "😴"
		]
	},
	{
		category: "Gestures & Hearts",
		emojis: [
			"👋", "🤚", "🖐️", "✋", "🖖", "👌", "🤌", "🤏", "✌️", "🤞",
			"🫰", "🤟", "🤘", "🤙", "👈", "👉", "👆", "👇", "👍", "👎",
			"✊", "👊", "🤛", "🤜", "👏", "🙌", "🙏", "🤝", "❤️", "🧡",
			"💛", "💚", "💙", "💜", "🖤", "🤍", "💔", "💖", "✨", "🔥",
			"⭐", "💯", "🎉", "🎊", "✅", "❌", "👀", "💀"
		]
	},
	{
		category: "Animals & Nature",
		emojis: [
			"🐶", "🐱", "🐭", "🐹", "🐰", "🦊", "🐻", "🐼", "🐨", "🐯",
			"🦁", "🐮", "🐷", "🐸", "🐵", "🐔", "🐧", "🐦", "🐤", "🦆",
			"🦅", "🦉", "🦇", "🐺", "🐴", "🦄", "🐝", "🐛", "🦋", "🐌",
			"🐞", "🌱", "🌲", "🌸", "🌹", "🌻", "🌙", "☀️", "⚡", "🌈"
		]
	},
	{
		category: "Activities & Objects",
		emojis: [
			"⚽", "🏀", "🏈", "⚾", "🎾", "🏐", "🛹", "🏆", "🥇", "🎨",
			"🎬", "🎤", "🎧", "🎼", "🎸", "🎹", "🥁", "🎲", "🧩", "🎮",
			"💻", "📱", "📷", "☕", "🍕", "🍔", "🍣", "🚀", "💡"
		]
	}
];

// FLow custom emojis: `fallback` is the standard Unicode emoji sent in
// m.relates_to.key (Matrix/Discord compatible); FLow clients read
// fr.wixonic.flow.emoji and render this emoji on its own pill.
export const FLOW_CUSTOM_EMOJIS = [
	{ id: "flow_blob", shortcode: "flow_blob", name: "FLow Blob", mxcUrl: "mxc://flow.local/flow_blob", fallback: "🐱" },
	{ id: "flow_heart", shortcode: "flow_heart", name: "FLow Heart", mxcUrl: "mxc://flow.local/flow_heart", fallback: "💖" },
	{ id: "flow_fire", shortcode: "flow_fire", name: "FLow Fire", mxcUrl: "mxc://flow.local/flow_fire", fallback: "🔥" }
];

const loadRecents = () => {
	try {
		const parsed = JSON.parse(globalThis.localStorage?.getItem(RECENTS_KEY) ?? "[]");
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
};

const recentKey = (item) => item.type === "custom" ? `flow:${item.id}` : item.emoji;

const saveRecent = (item) => {
	try {
		const next = [item, ...loadRecents().filter((entry) => recentKey(entry) !== recentKey(item))].slice(0, MAX_RECENTS);
		globalThis.localStorage?.setItem(RECENTS_KEY, JSON.stringify(next));
	} catch { /* best effort */ }
};

const renderEmojiButton = (item, onPick) => {
	const btn = document.createElement("button");
	btn.type = "button";
	btn.className = item.type === "custom" ? "emoji-item custom" : "emoji-item";

	if (item.type === "custom") {
		btn.title = `:${item.shortcode}: (fallback ${item.fallback})`;
		btn.setAttribute("aria-label", item.name ?? item.shortcode);
		let url = null;
		try {
			url = store.client?.mxcUrlToHttp?.(item.mxcUrl, 64, 64, "scale", false, false, true) ?? null;
		} catch { url = null; }
		if (url) {
			const img = document.createElement("img");
			img.className = "emoji-item-img";
			img.alt = item.fallback;
			img.addEventListener("error", () => {
				img.remove();
				btn.textContent = item.fallback;
			});
			void mediaCache.bindAnimatedImage(img, url, { mxcUrl: item.mxcUrl, kind: "thumbnail", width: 64, height: 64, method: "scale" });
			btn.append(img);
		} else {
			btn.textContent = item.fallback;
		}
	} else {
		btn.title = item.emoji;
		btn.setAttribute("aria-label", item.emoji);
		btn.textContent = item.emoji;
	}

	btn.addEventListener("click", () => {
		saveRecent(item);
		onPick(item);
	});
	return btn;
};

export const openEmojiPicker = ({ anchor, onSelect }) => {
	const existing = document.querySelector(".emoji-picker-popover");
	if (existing) {
		const sameAnchor = existing._anchor === anchor;
		existing._cleanup?.();
		existing.remove();
		if (sameAnchor) return;
	}

	const popover = document.createElement("div");
	popover.classList.add("emoji-picker-popover");
	popover._anchor = anchor;
	popover.setAttribute("role", "dialog");
	popover.setAttribute("aria-label", "Emoji picker");

	const searchInput = document.createElement("input");
	searchInput.type = "search";
	searchInput.className = "emoji-picker-search";
	searchInput.placeholder = "Search emoji…";
	searchInput.setAttribute("aria-label", "Search emoji");

	const content = document.createElement("div");
	content.classList.add("emoji-picker-content");

	const close = ({ restoreFocus = false } = {}) => {
		document.removeEventListener("pointerdown", onOutside, true);
		document.removeEventListener("keydown", onKey);
		popover.remove();
		if (restoreFocus) anchor?.focus?.();
	};
	popover._cleanup = close;

	const pick = (item) => {
		onSelect(item);
		// The composer picker focuses the composer in onSelect; the reaction picker does not, so only restore the anchor when focus would otherwise be lost with the popover.
		const focusMoved = document.activeElement && document.activeElement !== document.body && !popover.contains(document.activeElement);
		close({ restoreFocus: !focusMoved });
	};

	const renderSection = (title, items) => {
		if (items.length === 0) return;
		const sectionEl = document.createElement("div");
		sectionEl.classList.add("emoji-section");
		const titleEl = document.createElement("div");
		titleEl.className = "emoji-section-title";
		titleEl.textContent = title;
		const grid = document.createElement("div");
		grid.classList.add("emoji-grid");
		for (const item of items) grid.append(renderEmojiButton(item, pick));
		sectionEl.append(titleEl, grid);
		content.append(sectionEl);
	};

	const renderList = (filter = "") => {
		content.innerHTML = "";
		const query = filter.toLowerCase().trim();

		if (!query) renderSection("Recents", loadRecents());

		renderSection("FLow Custom", FLOW_CUSTOM_EMOJIS
			.filter((item) => !query || item.name.toLowerCase().includes(query) || item.shortcode.toLowerCase().includes(query) || item.fallback.includes(query))
			.map((item) => ({ type: "custom", ...item })));

		for (const sec of STANDARD_EMOJIS) {
			renderSection(sec.category, sec.emojis
				.filter((emoji) => !query || emoji.includes(query) || sec.category.toLowerCase().includes(query))
				.map((emoji) => ({ type: "unicode", emoji })));
		}

		if (content.children.length === 0) {
			const empty = document.createElement("div");
			empty.className = "emoji-empty";
			empty.textContent = "No matching emoji";
			content.append(empty);
		}
	};

	renderList();
	searchInput.addEventListener("input", (event) => renderList(event.target.value));
	popover.append(searchInput, content);

	const onOutside = (event) => {
		if (!popover.contains(event.target) && !anchor.contains(event.target)) close();
	};
	const onKey = (event) => {
		if (event.key === "Escape") {
			event.stopPropagation();
			close({ restoreFocus: true });
		}
	};
	document.addEventListener("pointerdown", onOutside, true);
	document.addEventListener("keydown", onKey);

	(document.querySelector(".flow-app") ?? document.body).append(popover);

	const rect = anchor.getBoundingClientRect();
	const popWidth = 320;
	const popHeight = 360;
	popover.style.left = `${Math.max(8, Math.min(rect.right - popWidth, window.innerWidth - popWidth - 8))}px`;
	if (rect.top >= popHeight + 12 || rect.top >= window.innerHeight - rect.bottom) {
		popover.style.bottom = `${Math.max(8, window.innerHeight - rect.top + 8)}px`;
		popover.style.top = "";
	} else {
		popover.style.top = `${Math.max(8, rect.bottom + 8)}px`;
		popover.style.bottom = "";
	}

	searchInput.focus();
};
