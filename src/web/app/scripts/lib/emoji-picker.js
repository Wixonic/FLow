// Emoji picker: standard Unicode emojis + FLow custom emojis (with Unicode
// fallback so Matrix standard clients and the Discord bridge keep working).
import { local_storage } from "../../../shared/storage.js";
import { STORAGE_KEYS } from "../config.js";
import { mediaCache } from "./media-cache.js";
import { store } from "../matrix/store.js";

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
	const entries = local_storage.getJson(STORAGE_KEYS.emoji_recents);
	return Array.isArray(entries) ? entries.filter((entry) => entry && typeof entry === "object") : [];
};

const recentKey = (item) => item.type === "custom" ? `flow:${item.id}` : item.emoji;

const saveRecent = (item) => {
	const entries = [item, ...loadRecents().filter((entry) => recentKey(entry) !== recentKey(item))].slice(0, MAX_RECENTS);
	local_storage.setJson(STORAGE_KEYS.emoji_recents, entries);
};

const renderEmojiButton = (item, on_pick) => {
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
		on_pick(item);
	});
	return btn;
};

export const openEmojiPicker = ({ anchor, onSelect: on_select }) => {
	const existing = document.querySelector(".emoji-picker-popover");
	if (existing) {
		const same_anchor = existing._anchor === anchor;
		existing._cleanup?.();
		existing.remove();
		if (same_anchor) return;
	}

	const popover = document.createElement("div");
	popover.classList.add("emoji-picker-popover");
	popover._anchor = anchor;
	popover.setAttribute("role", "dialog");
	popover.setAttribute("aria-label", "Emoji picker");

	const search_input = document.createElement("input");
	search_input.type = "search";
	search_input.className = "emoji-picker-search";
	search_input.placeholder = "Search emoji…";
	search_input.setAttribute("aria-label", "Search emoji");

	const content = document.createElement("div");
	content.classList.add("emoji-picker-content");

	const close = ({ restoreFocus: restore_focus = false } = {}) => {
		document.removeEventListener("pointerdown", onOutside, true);
		document.removeEventListener("keydown", onKey);
		popover.remove();
		if (restore_focus) anchor?.focus?.();
	};
	popover._cleanup = close;

	const pick = (item) => {
		on_select(item);
		// The composer picker focuses the composer in onSelect; the reaction picker does not, so only restore the anchor when focus would otherwise be lost with the popover.
		const focus_moved = document.activeElement && document.activeElement !== document.body && !popover.contains(document.activeElement);
		close({ restoreFocus: !focus_moved });
	};

	const renderSection = (title, items) => {
		if (items.length === 0) return;
		const section_el = document.createElement("div");
		section_el.classList.add("emoji-section");
		const title_el = document.createElement("div");
		title_el.className = "emoji-section-title";
		title_el.textContent = title;
		const grid = document.createElement("div");
		grid.classList.add("emoji-grid");
		for (const item of items) grid.append(renderEmojiButton(item, pick));
		section_el.append(title_el, grid);
		content.append(section_el);
	};

	const renderList = (filter = "") => {
		content.replaceChildren();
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
	search_input.addEventListener("input", (event) => renderList(event.target.value));
	popover.append(search_input, content);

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
	const pop_width = 320;
	const pop_height = 360;
	popover.style.left = `${Math.max(8, Math.min(rect.right - pop_width, window.innerWidth - pop_width - 8))}px`;
	if (rect.top >= pop_height + 12 || rect.top >= window.innerHeight - rect.bottom) {
		popover.style.bottom = `${Math.max(8, window.innerHeight - rect.top + 8)}px`;
		popover.style.top = "";
	} else {
		popover.style.top = `${Math.max(8, rect.bottom + 8)}px`;
		popover.style.bottom = "";
	}

	search_input.focus();
};
