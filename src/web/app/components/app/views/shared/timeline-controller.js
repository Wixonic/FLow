import { store } from "../../../../scripts/matrix/store.js";
import { element } from "../../../../scripts/lib/element.js";
import { TIMELINE_CONFIG } from "../../../../scripts/config.js";
import { maybeShowRecoveryUnlock } from "../../../../scripts/lib/recovery-ui.js";
import { BACKWARD, hasEarlierHistory, hasRoomCreateEvent, messageView, messageVisibleInRoom, oldestTimeline, timelineChainEvents, timelineMessageViews } from "../../../../scripts/matrix/mapping.js";
import { renderMessage } from "./message.js";
import { formatTimestamp, hoverDatelineLabel } from "./message-dates.js";
import { buildReactionPills } from "./message-reactions.js";

const isGroupedWith = (previous, message) => previous !== null
	&& !previous.system && !message.system
	&& !previous.redacted && !message.redacted
	&& previous.authorId === message.authorId
	&& message.timestamp - previous.timestamp < TIMELINE_CONFIG.group_window_ms
	&& !message.replyToId;

const sameLocalDay = (a, b) => {
	const da = new Date(a);
	const db = new Date(b);
	return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
};

// A time divider separates two consecutive messages when they are at
// least an hour apart, or fall on different local days.
const hasTimeGap = (previous, message) => previous !== null
	&& (message.timestamp - previous.timestamp >= TIMELINE_CONFIG.time_divider_gap_ms || !sameLocalDay(previous.timestamp, message.timestamp));

const historyStartElement = (room) => {
	const history_start = element("div", "history-start");
	history_start.append(
		element("h3", null, room.kind === "dm" ? "It started here" : `Welcome to #${room.name}!`),
		element("p", null, room.kind === "dm"
			? "This is the beginning of your conversation."
			: `This is the beginning of the history for the room #${room.name}.`)
	);
	return history_start;
};

export class TimelineController {
	constructor(container, room_id, sdk_room, room) {
		const content = container.querySelector(":scope > .content") ?? container.querySelector(".content");
		const messages = container.querySelector(".messages");

		const actionbar = container.querySelector(".actionbar");

		const scroll_to_bottom_button = container.querySelector(".scroll-to-bottom");
		const scroll_to_bottom_label = scroll_to_bottom_button?.querySelector(".scroll-to-bottom-label");
		const decryption_banner = container.querySelector(".decryption-banner");
		const decryption_banner_text = decryption_banner?.querySelector(".decryption-banner-text");
		const decryption_banner_action = decryption_banner?.querySelector(".decryption-banner-action");
		const decryption_banner_dismiss = decryption_banner?.querySelector(".decryption-banner-dismiss");

		let disposed = false;
		let paginating = false;
		let history_exhausted = false;
		let rendered = []; // message view models currently in the DOM, in order
		const node_by_id = new Map();
		let history_start = null;
		let history_loader = null;
		let pinned = true;
		let unseen_count = 0;
		let programmatic_scroll = false;
		let programmatic_timer = null;
		let scroll_anchor = null; // { id, top } relative to content viewport top
		let editing_node_id = null;
		let fill_running = false;
		let decryption_banner_dismissed = false;

		const authorFor = (message) => store.getUserView(room_id, message.authorId);

		// Public rooms hide system lines and removed messages everywhere
		// in the timeline (initial window, pagination, live, edits,
		// redactions, local echoes); the room view is re-read so a
		// join_rules change applies without reopening the room.
		const visibleInRoom = (view) => messageVisibleInRoom(view, store.getRoomView(room_id));

		const replyFor = (message) => {
			if (!message.replyToId) return null;
			const parent = store.getMessageView(room_id, message.replyToId);
			if (!parent || parent.pending) return null;
			if (!visibleInRoom(parent)) return null;
			const text = parent.redacted
				? "Message removed"
				: (parent.text.split("\n")[0] || parent.file?.name || "");
			return { eventId: parent.id, authorId: parent.authorId, author: store.getUserView(room_id, parent.authorId), text };
		};

		const self_id = store.selfId;
		const myPowerLevel = () => store.getUserView(room_id, self_id)?.powerLevel ?? 0;

		const nodeFor = (message, previous) => {
			const settled = !message.sendStatus || message.sendStatus === "sent";
			const node = renderMessage({
				message,
				author: authorFor(message),
				grouped: !hasTimeGap(previous, message) && isGroupedWith(previous, message),
				reply: replyFor(message),
				reactions: store.getReactions(room_id, message.id),
				canEdit: settled && message.authorId === self_id && !message.redacted && !message.pending && !message.decryptionFailure,
				canRedact: settled && (message.authorId === self_id || myPowerLevel() >= 50) && !message.redacted && !message.pending && !message.decryptionFailure,
				canReport: settled && message.authorId !== self_id && !message.redacted && !message.pending && !message.decryptionFailure,
				encrypted: store.getRoomView(room_id)?.encrypted ?? false
			});
			if (editing_node_id && message.id === editing_node_id) node.classList.add("editing");
			return node;
		};

		const dividerFor = (previous, message) => {
			if (!hasTimeGap(previous, message)) return null;
			const divider = element("div", "time-divider");
			const label = hoverDatelineLabel(message.timestamp);
			const time = formatTimestamp(message.timestamp);
			divider.append(element("span", "time-divider-label", label ? `${label} - ${time}` : time));
			return divider;
		};

		// Collapse each run of consecutive decryption failures into its
		// first article (later ones get .decryption-grouped, display:none)
		// and mirror the total into the composer banner. Runs break at
		// time dividers too, otherwise a run crossing a divider leaves
		// empty date sections with nothing between them. Recomputed from
		// `rendered` after every timeline mutation, so late decryptions,
		// redactions and pagination all re-group correctly.
		const syncDecryptionNotices = () => {
			let total = 0;
			let run_node = null;
			let run_count = 0;
			let previous_view = null;
			const flushRun = () => {
				const line = run_node?.querySelector(".decryption-line");
				if (line) line.textContent = run_count === 1 ? "Unable to decrypt this message" : `${run_count} messages could not be decrypted`;
				run_node = null;
				run_count = 0;
			};
			for (const view of rendered) {
				if (previous_view && hasTimeGap(previous_view, view)) flushRun();
				previous_view = view;
				const node = node_by_id.get(view.id);
				if (!view.decryptionFailure) {
					flushRun();
					node?.classList.remove("decryption-grouped");
					continue;
				}
				total += 1;
				if (!node) continue;
				if (run_count === 0) {
					run_node = node;
					run_count = 1;
					node.classList.remove("decryption-grouped");
				} else {
					run_count += 1;
					node.classList.add("decryption-grouped");
				}
			}
			flushRun();
			if (decryption_banner) {
				decryption_banner.hidden = total === 0 || decryption_banner_dismissed;
				if (decryption_banner_text) decryption_banner_text.textContent = `${total} encrypted message${total === 1 ? "" : "s"} could not be decrypted`;
			}
		};

		const prefersReducedMotion = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;

		const distanceFromBottom = () => Math.max(0, content.scrollHeight - content.scrollTop - content.clientHeight);

		const updateScrollButton = () => {
			if (!scroll_to_bottom_button) return;
			if (pinned) {
				scroll_to_bottom_button.hidden = true;
				scroll_to_bottom_button.classList.remove("has-count");
				if (scroll_to_bottom_label) scroll_to_bottom_label.textContent = "";
				return;
			}
			if (scroll_to_bottom_label) scroll_to_bottom_label.textContent = unseen_count > 0 ? `${unseen_count} new` : "";
			scroll_to_bottom_button.classList.toggle("has-count", unseen_count > 0);
			scroll_to_bottom_button.hidden = false;
		};

		const captureScrollAnchor = () => {
			const content_rect = content.getBoundingClientRect();
			for (const child of messages.children) {
				const id = child.dataset?.messageId;
				if (!id) continue;
				const rect = child.getBoundingClientRect();
				if (rect.bottom > content_rect.top + 1) {
					scroll_anchor = { id, top: rect.top - content_rect.top };
					return scroll_anchor;
				}
			}
			scroll_anchor = null;
			return null;
		};

		const setScrollTopProgrammatic = (value, { smooth = false } = {}) => {
			const max = Math.max(0, content.scrollHeight - content.clientHeight);
			const target = Math.max(0, Math.min(value, max));
			programmatic_scroll = true;
			clearTimeout(programmatic_timer);
			const use_smooth = smooth && !prefersReducedMotion();
			programmatic_timer = setTimeout(() => { programmatic_scroll = false; }, use_smooth ? 600 : 120);
			if (use_smooth) {
				content.scrollTo({ top: target, behavior: "smooth" });
			} else {
				content.scrollTop = target;
			}
		};

		const restoreScrollAnchor = (anchor = scroll_anchor) => {
			if (!anchor) return false;
			const node = node_by_id.get(anchor.id);
			if (!node || !node.isConnected) return false;
			const content_rect = content.getBoundingClientRect();
			const current_top = node.getBoundingClientRect().top - content_rect.top;
			const delta = current_top - anchor.top;
			if (Math.abs(delta) >= 0.5) {
				setScrollTopProgrammatic(content.scrollTop + delta);
			}
			return true;
		};

		const scrollToBottom = ({ smooth = false } = {}) => {
			pinned = true;
			unseen_count = 0;
			scroll_anchor = null;
			updateScrollButton();
			setScrollTopProgrammatic(content.scrollHeight - content.clientHeight, { smooth });
		};

		const applyEditingHighlight = (event_id) => {
			if (editing_node_id && editing_node_id !== event_id) {
				node_by_id.get(editing_node_id)?.classList.remove("editing");
			}
			editing_node_id = event_id ?? null;
			if (editing_node_id) {
				node_by_id.get(editing_node_id)?.classList.add("editing");
			}
		};

		const ensureMessageVisible = (event_id) => {
			if (!event_id) return;
			requestAnimationFrame(() => {
				if (disposed) return;
				const target = node_by_id.get(event_id);
				if (!target || !target.isConnected) return;
				const content_rect = content.getBoundingClientRect();
				const rect = target.getBoundingClientRect();
				const margin = 12;
				if (rect.top < content_rect.top + margin) {
					const delta = rect.top - (content_rect.top + margin);
					setScrollTopProgrammatic(content.scrollTop + delta);
				} else if (rect.bottom > content_rect.bottom - margin) {
					const delta = rect.bottom - (content_rect.bottom - margin);
					setScrollTopProgrammatic(content.scrollTop + delta);
				}
				const dist = distanceFromBottom();
				if (dist <= TIMELINE_CONFIG.pin_bottom_snap_px) {
					pinned = true;
					unseen_count = 0;
					scroll_anchor = null;
				} else {
					pinned = false;
					captureScrollAnchor();
				}
				updateScrollButton();
			});
		};

		const isHistoryStartReached = () => history_exhausted || hasRoomCreateEvent(sdk_room) || !hasEarlierHistory(sdk_room);

		const showHistoryLoader = () => {
			if (!history_loader) history_loader = element("div", "history-loader", "Loading earlier messages…");
			if (history_start?.parentElement === messages) history_start.after(history_loader);
			else if (history_loader.parentElement !== messages) messages.prepend(history_loader);
		};

		const hideHistoryLoader = () => {
			history_loader?.remove();
		};

		// The history-start header appears once backwards pagination is
		// exhausted, empty, or m.room.create is already in the timeline.
		const ensureHistoryStart = () => {
			if (disposed || !isHistoryStartReached()) return;
			history_exhausted = true;
			hideHistoryLoader();
			if (!history_start) history_start = historyStartElement(store.getRoomView(room_id) ?? room);
			if (history_start.parentElement !== messages || messages.firstChild !== history_start) {
				messages.prepend(history_start);
			}
		};

		const renderInitial = ({ atBottom: at_bottom = true } = {}) => {
			const previous_anchor = !at_bottom ? (captureScrollAnchor() ?? scroll_anchor) : null;
			messages.replaceChildren();
			rendered = [];
			node_by_id.clear();
			history_start = null;
			history_loader = null;
			history_exhausted = false;

			if (isHistoryStartReached()) {
				history_exhausted = true;
				history_start = historyStartElement(store.getRoomView(room_id) ?? room);
				messages.append(history_start);
			}

			const views = timelineMessageViews(timelineChainEvents(sdk_room)).filter(visibleInRoom).slice(-TIMELINE_CONFIG.initial_window);
			let previous = null;
			for (const view of views) {
				const divider = dividerFor(previous, view);
				if (divider) messages.append(divider);
				const node = nodeFor(view, previous);
				messages.append(node);
				node_by_id.set(view.id, node);
				rendered.push(view);
				previous = view;
			}
			syncDecryptionNotices();

			if (at_bottom) {
				scrollToBottom({ smooth: false });
			} else {
				requestAnimationFrame(() => {
					if (disposed) return;
					if (!restoreScrollAnchor(previous_anchor)) scrollToBottom({ smooth: false });
				});
			}
		};

		let last_receipt_id = null;
		const maybeSendReceipt = () => {
			if (!store.client || document.hidden || !pinned) return;
			const last = rendered[rendered.length - 1];
			if (!last || last.id === last_receipt_id) return;
			const event = sdk_room.findEventById?.(last.id);
			if (!event) return;
			last_receipt_id = last.id;
			store.client.sendReadReceipt(event).catch(() => {});
		};

		// Insert a message at its chronological position instead of always
		// appending at the end. Late decrypts/edits of not-yet-rendered
		// messages arrive here (the "message" descriptor fallback below);
		// appending them blindly strands the tail at a wrong page end —
		// during backwards pagination they fire in descending order,
		// before the page chunk is prepended.
		const insertRendered = (message) => {
			if (!visibleInRoom(message)) return;
			let index = rendered.length;
			while (index > 0 && rendered[index - 1].timestamp > message.timestamp) index--;
			const at_end = index === rendered.length;
			const previous = rendered[index - 1] ?? null;
			const node = nodeFor(message, previous);
			const next = rendered[index];
			const next_node = next ? node_by_id.get(next.id) : null;
			// Recompute the dividers around the insertion point: any divider
			// that preceded the next message described the gap without this one.
			const stale_divider = next_node?.previousElementSibling?.classList.contains("time-divider") ? next_node.previousElementSibling : null;
			stale_divider?.remove();
			if (next_node) next_node.before(node);
			else messages.append(node);
			const divider_before = dividerFor(previous, message);
			if (divider_before) node.before(divider_before);
			if (next && next_node) {
				const divider_after = dividerFor(message, next);
				if (divider_after) next_node.before(divider_after);
			}
			rendered.splice(index, 0, message);
			node_by_id.set(message.id, node);
			if (next) {
				// The following message's grouping may have changed.
				const replacement = nodeFor(next, message);
				node_by_id.get(next.id)?.replaceWith(replacement);
				node_by_id.set(next.id, replacement);
			}
			if (at_end) {
				const is_own = message.authorId === self_id;
				if (pinned || is_own) {
					scrollToBottom({ smooth: false });
					maybeSendReceipt();
				} else {
					unseen_count += 1;
					updateScrollButton();
				}
			}
			syncDecryptionNotices();
		};

		const appendLive = (message) => {
			if (!visibleInRoom(message)) return;
			if (rendered.length > 0 && message.timestamp < rendered[rendered.length - 1].timestamp) {
				insertRendered(message);
				return;
			}
			const is_own = message.authorId === self_id;
			const should_stick = pinned || is_own;
			const previous = rendered[rendered.length - 1] ?? null;
			const divider = dividerFor(previous, message);
			if (divider) messages.append(divider);
			const node = nodeFor(message, previous);
			messages.append(node);
			node_by_id.set(message.id, node);
			rendered.push(message);
			if (should_stick) {
				scrollToBottom({ smooth: !is_own && !document.hidden && distanceFromBottom() < 400 });
				maybeSendReceipt();
			} else {
				unseen_count += 1;
				updateScrollButton();
			}
			syncDecryptionNotices();
		};

		// The rendered tail can lag behind the SDK timeline tail (windowed
		// rebuilds, live appends missed in a flush gap, late decryptions):
		// append, in order, every chain message after the rendered tail
		// that is not already in the DOM. Without this, wheeling to the
		// bottom strands the view at a page boundary with no way forward,
		// since pagination only ever goes backwards.
		const reconcileTail = () => {
			if (disposed || rendered.length === 0) return 0;
			const tail_id = rendered[rendered.length - 1].id;
			const chain_events = timelineChainEvents(sdk_room);
			const tail_index = chain_events.findIndex((event) => event?.getId?.() === tail_id);
			if (tail_index < 0 || tail_index === chain_events.length - 1) return 0;
			const missing = chain_events.slice(tail_index + 1)
				.map((event) => messageView(event))
				.filter(Boolean)
				.filter(visibleInRoom)
				.filter((view) => !node_by_id.has(view.id));
			if (missing.length === 0) return 0;
			let previous = rendered[rendered.length - 1];
			for (const view of missing) {
				const divider = dividerFor(previous, view);
				if (divider) messages.append(divider);
				const node = nodeFor(view, previous);
				messages.append(node);
				node_by_id.set(view.id, node);
				rendered.push(view);
				previous = view;
			}
			syncDecryptionNotices();
			if (pinned) {
				setScrollTopProgrammatic(content.scrollHeight - content.clientHeight);
				maybeSendReceipt();
			} else {
				unseen_count += missing.length;
				updateScrollButton();
			}
			return missing.length;
		};

		const removeRendered = (event_id) => {
			const index = rendered.findIndex((candidate) => candidate.id === event_id);
			if (index < 0) return;
			const node = node_by_id.get(event_id) ?? null;
			const stale_divider = node?.previousElementSibling?.classList.contains("time-divider") ? node.previousElementSibling : null;
			rendered.splice(index, 1);
			node?.remove();
			node_by_id.delete(event_id);
			// The divider before the removed message described its gap; drop
			// it and let the neighbours' own gap decide below.
			stale_divider?.remove();
			const previous = rendered[index - 1] ?? null;
			const next = rendered[index] ?? null;
			if (previous && next) {
				const divider = dividerFor(previous, next);
				const next_node = node_by_id.get(next.id);
				if (divider && next_node) next_node.before(divider);
			}
			syncDecryptionNotices();
		};

		// Own sends appear first as local echoes (transaction id, sending
		// status). Re-key and re-render the existing node when the SDK
		// reports the echo's fate; drop it if the server echo also
		// arrived as a separate timeline entry.
		const handleLocalEcho = ({ event, oldEventId: old_event_id }) => {
			const new_id = event.getId?.();
			const index = rendered.findIndex((candidate) =>
				(old_event_id && candidate.id === old_event_id) || (new_id && candidate.id === new_id));
			if (index < 0) return;
			const previous_id = rendered[index].id;
			if (new_id && new_id !== previous_id && rendered.some((candidate) => candidate.id === new_id)) {
				removeRendered(previous_id);
				return;
			}
			const view = messageView(event);
			if (!view) {
				if (new_id && new_id !== previous_id) {
					rendered[index] = { ...rendered[index], id: new_id };
					const node = node_by_id.get(previous_id);
					node_by_id.delete(previous_id);
					if (node) {
						node_by_id.set(new_id, node);
						node.dataset.messageId = new_id;
					}
				}
				syncDecryptionNotices();
				return;
			}
			if (!visibleInRoom(view)) {
				removeRendered(previous_id);
				return;
			}
			rendered[index] = view;
			const replacement = nodeFor(view, rendered[index - 1] ?? null);
			const node = node_by_id.get(previous_id);
			if (node) node.replaceWith(replacement);
			node_by_id.delete(previous_id);
			node_by_id.set(view.id, replacement);
			syncDecryptionNotices();
		};

		const prependChunk = (chunk) => {
			if (chunk.length === 0) return;
			// Always insert older messages AFTER historyStart / loader so
			// the room-start banner can never end up below older messages.
			let insert_before_node = messages.firstChild;
			if (history_start?.parentElement === messages) insert_before_node = history_start.nextSibling;
			if (history_loader?.parentElement === messages) insert_before_node = history_loader.nextSibling;
			let previous = null;
			for (const view of chunk) {
				const divider = dividerFor(previous, view);
				if (divider) messages.insertBefore(divider, insert_before_node);
				const node = nodeFor(view, previous);
				messages.insertBefore(node, insert_before_node);
				node_by_id.set(view.id, node);
				previous = view;
			}
			// The previously-first message was rendered ungrouped; if it
			// now groups with the chunk's last message, swap its node
			// (grouped rendering hides its avatar/header). A time gap at
			// the seam gets its divider instead (and keeps it ungrouped).
			const old_first = rendered[0];
			if (old_first) {
				const gap_divider = dividerFor(chunk[chunk.length - 1], old_first);
				const old_node = node_by_id.get(old_first.id);
				if (gap_divider && old_node) messages.insertBefore(gap_divider, old_node);
				if (gap_divider || isGroupedWith(chunk[chunk.length - 1], old_first)) {
					const replacement = nodeFor(old_first, chunk[chunk.length - 1]);
					old_node?.replaceWith(replacement);
					node_by_id.set(old_first.id, replacement);
				}
			}
			rendered = [...chunk, ...rendered];
			syncDecryptionNotices();
		};

		const replaceMessage = (event_id, event_hint) => {
			const index = rendered.findIndex((candidate) => candidate.id === event_id);
			if (index < 0) return false;
			const event = event_hint ?? sdk_room.findEventById?.(event_id);
			const view = event ? messageView(event) : null;
			if (!view) return false;
			// A redaction (or system transition) in a public room removes
			// the rendered node instead of swapping its content.
			if (!visibleInRoom(view)) {
				removeRendered(event_id);
				return true;
			}
			rendered[index] = view;
			const replacement = nodeFor(view, rendered[index - 1] ?? null);
			node_by_id.get(event_id)?.replaceWith(replacement);
			node_by_id.set(event_id, replacement);
			syncDecryptionNotices();
			return true;
		};

		// Update only the reaction pills inside the existing node: a full
		// replaceWith flashed the whole message (avatar, images) on every
		// reaction toggle.
		const updateReactionsInPlace = (event_id) => {
			const node = node_by_id.get(event_id);
			const body = node?.querySelector(".message-body");
			if (!body) return;
			const reactions = store.getReactions(room_id, event_id);
			const existing = body.querySelector(":scope > .reactions");
			if (reactions.length === 0) {
				existing?.remove();
				return;
			}
			const pills = buildReactionPills(reactions, event_id);
			if (existing) existing.replaceWith(pills);
			else (body.querySelector(".send-failed") ?? body.querySelector(".content"))?.after(pills);
		};

		const refreshReactions = (descriptor) => {
			if (descriptor.eventId) {
				updateReactionsInPlace(descriptor.eventId);
			} else {
				// Target unknown (e.g. a reaction was redacted): refresh
				// every visible message's pills in place.
				for (const view of [...rendered]) updateReactionsInPlace(view.id);
			}
		};

		const paginateUpwards = async () => {
			if (paginating || disposed || history_exhausted) return;
			if (isHistoryStartReached()) {
				ensureHistoryStart();
				return;
			}
			const oldest = oldestTimeline(sdk_room);
			const anchor = !pinned ? captureScrollAnchor() : null;
			paginating = true;
			showHistoryLoader();
			if (pinned) setScrollTopProgrammatic(content.scrollHeight - content.clientHeight);
			else if (anchor) restoreScrollAnchor(anchor);
			try {
				const more = await store.client.paginateEventTimeline(oldest, { backwards: true, limit: TIMELINE_CONFIG.page_size });
				if (!more) history_exhausted = true;
			} catch (error) {
				console.error("flow: pagination failed", error);
			}
			paginating = false;
			if (disposed) return;

			hideHistoryLoader();
			// Recapture the anchor now, just before mutating the DOM: the
			// anchor taken before the fetch is stale if the user scrolled
			// meanwhile, and restoring it would teleport the view back.
			const fresh_anchor = !pinned ? captureScrollAnchor() : null;
			const rendered_ids = new Set(rendered.map((view) => view.id));
			const candidates = timelineMessageViews(timelineChainEvents(sdk_room))
				.filter(visibleInRoom)
				.filter((view) => !rendered_ids.has(view.id));
			// Only the chunk adjacent to what is on screen (plus any
			// fetched-but-unrendered older events ahead of it), capped.
			const first_rendered_id = rendered[0]?.id;
			const all = timelineMessageViews(timelineChainEvents(sdk_room)).filter(visibleInRoom);
			const first_index = first_rendered_id ? all.findIndex((view) => view.id === first_rendered_id) : all.length;
			// After a timeline reset the oldest rendered message may no
			// longer be in the chain (firstIndex < 0): only prepend chain
			// events older than it, never the newer post-reset chunk.
			const older_candidates = candidates.filter((view) => !rendered[0] || view.timestamp < rendered[0].timestamp);
			const chunk = (first_index >= 0 ? all.slice(0, first_index) : older_candidates).slice(-TIMELINE_CONFIG.page_size)
				.filter((view) => !rendered_ids.has(view.id));
			prependChunk(chunk);
			ensureHistoryStart();
			if (pinned) setScrollTopProgrammatic(content.scrollHeight - content.clientHeight);
			else restoreScrollAnchor(fresh_anchor ?? anchor);
		};

		// Auto-load older pages when a room is shorter than the viewport so
		// the "Welcome to #..." banner appears without requiring a scroll
		// that cannot happen.
		const fillIfShort = async () => {
			if (fill_running || disposed || history_exhausted) return;
			fill_running = true;
			let guard = 0;
			try {
				while (!disposed && !history_exhausted && guard++ < TIMELINE_CONFIG.short_room_max_pages) {
					if (isHistoryStartReached()) {
						ensureHistoryStart();
						break;
					}
					if (content.scrollHeight > content.clientHeight + TIMELINE_CONFIG.pagination_threshold_px) break;
					const before_id = rendered[0]?.id;
					await paginateUpwards();
					if (rendered[0]?.id === before_id && isHistoryStartReached()) {
						ensureHistoryStart();
						break;
					}
				}
			} finally {
				fill_running = false;
			}
		};

		const onScroll = () => {
			if (disposed) return;
			if (!programmatic_scroll) {
				const dist = distanceFromBottom();
				if (pinned && dist > TIMELINE_CONFIG.pin_bottom_release_px) {
					pinned = false;
				} else if (!pinned && dist <= TIMELINE_CONFIG.pin_bottom_snap_px) {
					pinned = true;
					unseen_count = 0;
					scroll_anchor = null;
					maybeSendReceipt();
				}
				if (!pinned) captureScrollAnchor();
				updateScrollButton();
				if (content.scrollTop < TIMELINE_CONFIG.pagination_threshold_px) void paginateUpwards();
			}
		};

		const onScrollEnd = () => {
			clearTimeout(programmatic_timer);
			programmatic_scroll = false;
			if (disposed) return;
			// Wheel/trackpad stops often land in the 9-36px dead zone
			// between the snap and release thresholds, leaving the view
			// visually at the bottom but unpinned (new messages would not
			// stick and the button state would lie). A stop that close to
			// the bottom counts as pinned.
			if (!pinned && distanceFromBottom() <= TIMELINE_CONFIG.pin_bottom_release_px) {
				pinned = true;
				unseen_count = 0;
				scroll_anchor = null;
				setScrollTopProgrammatic(content.scrollHeight - content.clientHeight);
				maybeSendReceipt();
			}
			if (distanceFromBottom() <= TIMELINE_CONFIG.pagination_threshold_px) reconcileTail();
			updateScrollButton();
		};

		const onScrollToBottomClick = () => {
			reconcileTail();
			scrollToBottom({ smooth: true });
			maybeSendReceipt();
		};

		const onDecryptionBannerUnlock = async () => {
			if (!store.client) return;
			// No dialog appeared (already unlocked / no backup to unlock): nothing more to do here, so retire the banner for this room view.
			const shown = await maybeShowRecoveryUnlock(store.client);
			if (!shown) {
				decryption_banner_dismissed = true;
				syncDecryptionNotices();
			}
		};
		const onDecryptionBannerDismiss = () => {
			decryption_banner_dismissed = true;
			syncDecryptionNotices();
		};

		// Reply preview click: scroll to the replied-to message, loading
		// older pages (backwards pagination) until it is rendered, then
		// flash it. Gives up quietly when history is exhausted.
		const jumpToMessage = async (event_id) => {
			let guard = 0;
			while (!node_by_id.has(event_id) && !disposed && guard++ < TIMELINE_CONFIG.jump_max_pages) {
				const before = rendered[0]?.id;
				await paginateUpwards();
				if (rendered[0]?.id === before) break;
			}
			const target = node_by_id.get(event_id);
			if (!target || disposed) return;
			const content_rect = content.getBoundingClientRect();
			const target_rect = target.getBoundingClientRect();
			const desired_top = content_rect.height * 0.35;
			const next_scroll_top = content.scrollTop + (target_rect.top - content_rect.top) - desired_top;
			setScrollTopProgrammatic(next_scroll_top, { smooth: true });
			const dist = Math.max(0, content.scrollHeight - Math.max(0, Math.min(next_scroll_top, content.scrollHeight - content.clientHeight)) - content.clientHeight);
			pinned = dist <= TIMELINE_CONFIG.pin_bottom_snap_px;
			if (pinned) {
				unseen_count = 0;
				scroll_anchor = null;
			} else {
				scroll_anchor = { id: event_id, top: desired_top };
			}
			updateScrollButton();
			target.classList.remove("flash");
			void target.offsetWidth;
			target.classList.add("flash");
			setTimeout(() => target.classList.remove("flash"), 1500);
		};

		const onVisibilityChange = () => {
			if (!document.hidden) maybeSendReceipt();
		};

		// Keep pinned views stuck to the bottom (and unpinned views anchored
		// to the same visible message) whenever the composer bar, textarea,
		// typing bar, images, videos, or link embeds change size.
		const syncScrollAfterLayout = () => {
			if (disposed) return;
			if (pinned) {
				setScrollTopProgrammatic(content.scrollHeight - content.clientHeight);
			} else if (!paginating) {
				restoreScrollAnchor();
			}
		};

		const onMediaLoad = (event) => {
			const tag = event.target?.tagName;
			if (tag === "IMG" || tag === "VIDEO" || tag === "IFRAME") {
				syncScrollAfterLayout();
			}
		};

		const resize_observer = typeof ResizeObserver === "function"
			? new ResizeObserver(() => {
				syncScrollAfterLayout();
			})
			: null;
		if (resize_observer) {
			resize_observer.observe(messages);
			resize_observer.observe(content);
			if (actionbar) resize_observer.observe(actionbar);
		}

		const update = (descriptor) => {
			if (disposed) return;
			if (descriptor.type === "timeline" && descriptor.roomId === room_id) {
				if (descriptor.removed) {
					removeRendered(descriptor.event.getId());
					return;
				}
				// Backwards pagination is inserted by paginateUpwards()
				// itself; live appends arrive here incrementally.
				if (descriptor.toStartOfTimeline) return;
				const view = messageView(descriptor.event);
				if (view && !rendered.some((candidate) => candidate.id === view.id)) appendLive(view);
			} else if (descriptor.type === "timeline-reset" && descriptor.roomId === room_id) {
				// The SDK fires reset before adding the post-gap chunk (and,
				// with timeline support disabled, forgets the old live
				// timeline): rebuilding now would slice a momentarily empty
				// chain and wipe paginated history, stranding the tail at a
				// page boundary. Keep the DOM instead: chunk events arrive
				// as live timeline descriptors and appendLive dedups by id,
				// then the tail is reconciled once they have landed.
				if (rendered.length === 0) {
					renderInitial({ atBottom: pinned });
					void fillIfShort();
				} else {
					requestAnimationFrame(() => {
						if (!disposed) reconcileTail();
					});
				}
			} else if (descriptor.type === "local-echo" && descriptor.roomId === room_id) {
				handleLocalEcho(descriptor);
			} else if (descriptor.type === "relations" && descriptor.roomId === room_id) {
				refreshReactions(descriptor);
			} else if (descriptor.type === "message" && descriptor.roomId === room_id && descriptor.eventId) {
				if (!replaceMessage(descriptor.eventId, descriptor.event) && descriptor.event) {
					// Decrypted after all (e.g. own encrypted echo that
					// was not renderable while encrypting), or an edit of a
					// not-yet-rendered message: insert it chronologically.
					const view = messageView(descriptor.event);
					if (view && !rendered.some((candidate) => candidate.id === view.id)) insertRendered(view);
				}
			}
		};

		renderInitial();
		maybeSendReceipt();
		void fillIfShort();
		scroll_to_bottom_button?.addEventListener("click", onScrollToBottomClick);
		decryption_banner_action?.addEventListener("click", onDecryptionBannerUnlock);
		decryption_banner_dismiss?.addEventListener("click", onDecryptionBannerDismiss);
		messages.addEventListener("load", onMediaLoad, true);
		document.addEventListener("visibilitychange", onVisibilityChange);
		content.addEventListener("scroll", onScroll, { passive: true });
		content.addEventListener("scrollend", onScrollEnd, { passive: true });

		const dispose = () => {
			disposed = true;
			clearTimeout(programmatic_timer);
			resize_observer?.disconnect();
			scroll_to_bottom_button?.removeEventListener("click", onScrollToBottomClick);
			decryption_banner_action?.removeEventListener("click", onDecryptionBannerUnlock);
			decryption_banner_dismiss?.removeEventListener("click", onDecryptionBannerDismiss);
			messages.removeEventListener("load", onMediaLoad, true);
			document.removeEventListener("visibilitychange", onVisibilityChange);
			content.removeEventListener("scroll", onScroll);
			content.removeEventListener("scrollend", onScrollEnd);
			if (decryption_banner) decryption_banner.hidden = true;
			if (scroll_to_bottom_button) {
				scroll_to_bottom_button.hidden = true;
				scroll_to_bottom_button.classList.remove("has-count");
			}
			if (scroll_to_bottom_label) scroll_to_bottom_label.textContent = "";
			messages.replaceChildren();
		};
		Object.assign(this, { update, dispose, applyEditingHighlight, ensureMessageVisible, jumpToMessage, findMessage: (id) => rendered.find((view) => view.id === id) });
	}
}
