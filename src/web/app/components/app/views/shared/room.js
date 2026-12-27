import { openEmojiPicker } from "../../../../scripts/lib/emoji-picker.js";
import { markdownToMatrixContent, renderMarkdownHtml } from "../../../../scripts/lib/formatting.js";
import { getIcon } from "../../../../scripts/lib/icon.js";
import { createRoomModerationButton, openReportDialog } from "../../../../scripts/lib/moderation.js";
import { closeAllDrawers, setRoomsToggleIcon, syncDrawerBackdrop } from "../../../../scripts/lib/drawers.js";
import { getFlowProfiles } from "../../../../scripts/lib/flow-profile.js";
import { maybeShowRecoveryUnlock } from "../../../../scripts/lib/recovery-ui.js";
import { openProfilePopover } from "../../../../scripts/lib/profile-popover.js";
import { BACKWARD, hasEarlierHistory, hasRoomCreateEvent, messageView, messageVisibleInRoom, oldestTimeline, timelineChainEvents, timelineMessageViews } from "../../../../scripts/matrix/mapping.js";
import { store, uiState } from "../../../../scripts/matrix/store.js";

import { buildReactionPills, formatTimestamp, hoverDatelineLabel, renderMessage } from "./message.js";
import { roomIcon } from "./room-icon.js";
import { userAvatar } from "./user.js";
import { element } from "../../../../scripts/lib/element.js";

const INITIAL_WINDOW = 100;
const PAGE_SIZE = 50;
const GROUP_WINDOW_MS = 5 * 60_000;
const PAGINATION_THRESHOLD_PX = 160;
const PIN_BOTTOM_RELEASE_PX = 36;
const PIN_BOTTOM_SNAP_PX = 8;
const SHORT_ROOM_MAX_PAGES = 6;
const MEMBERS_MIN_WIDTH_PX = 192;
const MEMBERS_MAX_WIDTH_PX = 320; // matches --members-max-width (20rem) in main.css
const MEMBERS_MIN_CHANNEL_WIDTH_PX = 320; // matches --members-min-channel-width (20rem) in main.css
const MEMBERS_WIDTH_STORAGE_KEY = "flow:members-width";
const MEMBERS_VISIBLE_STORAGE_KEY = "flow:members-visible";
const MEMBERS_DRAWER_MEDIA_QUERY = "(max-width: 50rem)";

const isGroupedWith = (previous, message) => previous !== null
	&& !previous.system && !message.system
	&& !previous.redacted && !message.redacted
	&& previous.authorId === message.authorId
	&& message.timestamp - previous.timestamp < GROUP_WINDOW_MS
	&& !message.replyToId;

const sameLocalDay = (a, b) => {
	const da = new Date(a);
	const db = new Date(b);
	return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
};

// A time divider separates two consecutive messages when they are at
// least an hour apart, or fall on different local days.
const hasTimeGap = (previous, message) => previous !== null
	&& (message.timestamp - previous.timestamp >= 3600_000 || !sameLocalDay(previous.timestamp, message.timestamp));

// Members panel preferences (desktop), persisted like the room
// list width in bindRoomList.
const persistMembersWidth = () => {
	try {
		localStorage.setItem(MEMBERS_WIDTH_STORAGE_KEY, document.querySelector(".flow-app")?.style.getPropertyValue("--members-width") ?? "");
	} catch { /* storage unavailable */ }
};

const persistMembersVisible = (visible) => {
	try {
		localStorage.setItem(MEMBERS_VISIBLE_STORAGE_KEY, String(visible));
	} catch { /* storage unavailable */ }
};

const restoreMembersPreferences = (roomContainer) => {
	try {
		const savedWidth = localStorage.getItem(MEMBERS_WIDTH_STORAGE_KEY);
		if (savedWidth && /^\d+px$/.test(savedWidth)) {
			const clampedWidth = Math.min(MEMBERS_MAX_WIDTH_PX, Math.max(MEMBERS_MIN_WIDTH_PX, Number.parseInt(savedWidth, 10)));
			document.querySelector(".flow-app")?.style.setProperty("--members-width", `${clampedWidth}px`);
		}
		roomContainer?.classList.toggle("members-collapsed", localStorage.getItem(MEMBERS_VISIBLE_STORAGE_KEY) === "false");
	} catch { /* storage unavailable */ }
};

// Desktop drag handle for the members panel width (fixed-positioned and
// styled like the rooms resizer so it does not scroll with the list;
// hidden in drawer modes). Dragging left widens the right-anchored panel,
// capped so a minimum strip of the channel stays visible.
const createMembersResizer = (members) => {
	const roomContainer = members.parentElement;
	const resizer = element("span", "panel-resizer members-resizer");
	resizer.setAttribute("aria-hidden", "true");
	resizer.addEventListener("pointerdown", (event) => {
		if (!window.matchMedia("(min-width: 50.01rem)").matches) return;
		event.preventDefault();
		const startX = event.clientX;
		const startWidth = members.getBoundingClientRect().width;
		const roomsWidth = roomContainer.querySelector(".rooms")?.getBoundingClientRect().width ?? 0;
		const maxWidth = Math.min(MEMBERS_MAX_WIDTH_PX, Math.max(MEMBERS_MIN_WIDTH_PX, roomContainer.clientWidth - roomsWidth - MEMBERS_MIN_CHANNEL_WIDTH_PX));
		const appRoot = document.querySelector(".flow-app");

		roomContainer.classList.add("members-dragging");
		const onMove = (moveEvent) => {
			const width = Math.min(maxWidth, Math.max(MEMBERS_MIN_WIDTH_PX, Math.round(startWidth + startX - moveEvent.clientX)));
			appRoot?.style.setProperty("--members-width", `${width}px`);
		};
		const onUp = () => {
			document.removeEventListener("pointermove", onMove);
			document.removeEventListener("pointerup", onUp);
			roomContainer.classList.remove("members-dragging");
			persistMembersWidth();
		};
		document.addEventListener("pointermove", onMove);
		document.addEventListener("pointerup", onUp);
	});
	return resizer;
};

const renderHeader = (header, room) => {
	header.innerHTML = "";
	header.append(roomIcon(room), element("div", "name", room.name));

	if (room.topic) {
		header.append(element("div", "separator", "|"), element("div", "topic", room.topic));
	}

	// No member count in the header: the count lives in the members
	// panel title only (see renderMembers). The members button toggles
	// the panel at every width: column collapse on desktop, drawer
	// mutually exclusive with the rooms drawer on tablet/phone.
	const membersButton = element("button", "header-members-button");
	membersButton.type = "button";
	membersButton.setAttribute("tooltip", "Members");
	membersButton.setAttribute("aria-label", "Members");
	getIcon("user-list").then((svg) => { membersButton.innerHTML = svg; });
	const initialRoomContainer = header.closest(".room-container");
	const membersInitiallyVisible = window.matchMedia(MEMBERS_DRAWER_MEDIA_QUERY).matches
		? initialRoomContainer?.querySelector(".members")?.classList.contains("open") ?? false
		: !(initialRoomContainer?.classList.contains("members-collapsed") ?? false);
	membersButton.setAttribute("aria-expanded", String(membersInitiallyVisible));
	membersButton.addEventListener("click", () => {
		const root = header.closest(".room-container");
		const panel = root?.querySelector(".members");
		if (!panel) return;
		if (window.matchMedia(MEMBERS_DRAWER_MEDIA_QUERY).matches) {
			const open = panel.classList.toggle("open");
			membersButton.setAttribute("aria-expanded", String(open));
			if (open) {
				root.querySelector(".rooms")?.classList.remove("open");
				setRoomsToggleIcon(root, false);
			}
			syncDrawerBackdrop(root);
		} else {
			const collapsed = root.classList.toggle("members-collapsed");
			membersButton.setAttribute("aria-expanded", String(!collapsed));
			persistMembersVisible(!collapsed);
		}
	});
	const moderationButton = createRoomModerationButton(store.client, room.id);
	header.append(element("div", "spacer"), ...(moderationButton ? [moderationButton] : []), membersButton);
};

const renderMembers = (members, roomId) => {
	members.innerHTML = "";
	const views = store.getMembers(roomId);
	const joinedCount = store.getRoomView(roomId)?.membersCount ?? views.length;
	const onlineCount = views.filter((member) => member.presence === "online" || member.presence === "dnd" || member.presence === "live").length;
	const membersHead = element("div", "members-head");
	membersHead.append(element("div", "members-title", `${joinedCount} member${joinedCount === 1 ? "" : "s"} - ${onlineCount} online`));
	// Drawer modes only (CSS): on phone/tablet the header's members
	// toggle sits under this panel, so the panel needs its own exit.
	const membersClose = element("button", "members-close");
	membersClose.type = "button";
	membersClose.setAttribute("aria-label", "Close members");
	getIcon("x").then((svg) => { membersClose.innerHTML = svg; });
	membersClose.addEventListener("click", () => closeAllDrawers(members.closest(".room-container") ?? members));
	membersHead.append(membersClose);
	members.append(membersHead);
	// Re-appended on every render: innerHTML="" above wiped the previous one.
	members.append(createMembersResizer(members));

	for (const member of views) {
		const invited = member.membership === "invite";
		const row = element("button", `member${member.presence === "offline" || invited ? " offline" : ""}`);
		row.type = "button";
		row.setAttribute("tooltip", `${member.id}${invited ? " (invited)" : ""}`);

		const nameElement = element("span", "name", member.name);
		nameElement.dataset.userId = member.id;
		row.append(userAvatar(member), nameElement);
		if (member.ghost) {
			const discordGhost = element("span", "discord-ghost");
			discordGhost.setAttribute("role", "img");
			discordGhost.setAttribute("aria-label", "Discord ghost");
			getIcon("discord").then((svg) => { discordGhost.innerHTML = svg; });
			row.append(discordGhost);
		}
		row.addEventListener("click", () => { void openProfilePopover({ anchor: row, userId: member.id, roomId }); });

		// Power levels replace Discord roles; only admins get a mark.
		if (member.powerLevel >= 100) {
			const powerLevel = element("span", "power-level");
			powerLevel.setAttribute("tooltip", "Room admin");
			getIcon("shield").then((svg) => { powerLevel.innerHTML = svg; });
			row.append(powerLevel);
		}

		members.append(row);
	}

	// FLow name colours when the member has a profile colour (lazy
	// batch fetch, cached; absent until the profile endpoint exists).
	void getFlowProfiles(store.client, views.map((member) => member.id)).then((profiles) => {
		if (!members.isConnected) return;
		members.querySelectorAll(".member .name").forEach((nameElement) => {
			const record = profiles.get(nameElement.dataset.userId);
			if (record?.nameColour) nameElement.style.color = record.nameColour;
		});
	}).catch(() => {});
};

const historyStartElement = (room) => {
	const historyStart = element("div", "history-start");
	historyStart.append(
		element("h3", null, room.kind === "dm" ? "It started here" : `Welcome to #${room.name}!`),
		element("p", null, room.kind === "dm"
			? "This is the beginning of your conversation."
			: `This is the beginning of the history for the room #${room.name}.`)
	);
	return historyStart;
};

// Composer state (reply/edit targets, typing, uploads) lives in the
// displayRoom closure below and its listeners are removed on cleanup:
// the composer DOM node is shared across rooms, the logic is not.

export const displayRoom = (container, roomId) => {
	const sdkRoom = store.getRoom(roomId);
	const room = store.getRoomView(roomId);
	if (!sdkRoom || !room) return () => {};

	const header = container.querySelector(".header");
	const content = container.querySelector(":scope > .content") ?? container.querySelector(".content");
	const messages = container.querySelector(".messages");
	const members = container.querySelector(".members");
	const actionbar = container.querySelector(".actionbar");
	const composer = container.querySelector(".message-input");
	const scrollToBottomButton = container.querySelector(".scroll-to-bottom");
	const scrollToBottomLabel = scrollToBottomButton?.querySelector(".scroll-to-bottom-label");
	const decryptionBanner = container.querySelector(".decryption-banner");
	const decryptionBannerText = decryptionBanner?.querySelector(".decryption-banner-text");
	const decryptionBannerAction = decryptionBanner?.querySelector(".decryption-banner-action");
	const decryptionBannerDismiss = decryptionBanner?.querySelector(".decryption-banner-dismiss");
	const roomContainer = members.parentElement;

	restoreMembersPreferences(roomContainer);

	uiState.roomId = roomId;

	let disposed = false;
	let paginating = false;
	let historyExhausted = false;
	let rendered = []; // message view models currently in the DOM, in order
	const nodeById = new Map();
	let historyStart = null;
	let historyLoader = null;
	let pinned = true;
	let unseenCount = 0;
	let programmaticScroll = false;
	let programmaticTimer = null;
	let scrollAnchor = null; // { id, top } relative to content viewport top
	let editingNodeId = null;
	let fillRunning = false;
	let decryptionBannerDismissed = false;

	const authorFor = (message) => store.getUserView(roomId, message.authorId);

	// Public rooms hide system lines and removed messages everywhere
	// in the timeline (initial window, pagination, live, edits,
	// redactions, local echoes); the room view is re-read so a
	// join_rules change applies without reopening the room.
	const visibleInRoom = (view) => messageVisibleInRoom(view, store.getRoomView(roomId));

	const replyFor = (message) => {
		if (!message.replyToId) return null;
		const parent = store.getMessageView(roomId, message.replyToId);
		if (!parent || parent.pending) return null;
		if (!visibleInRoom(parent)) return null;
		const text = parent.redacted
			? "Message removed"
			: (parent.text.split("\n")[0] || parent.file?.name || "");
		return { eventId: parent.id, authorId: parent.authorId, author: store.getUserView(roomId, parent.authorId), text };
	};

	const selfId = store.selfId;
	const myPowerLevel = () => store.getUserView(roomId, selfId)?.powerLevel ?? 0;

	const nodeFor = (message, previous) => {
		const settled = !message.sendStatus || message.sendStatus === "sent";
		const node = renderMessage({
			message,
			author: authorFor(message),
			grouped: !hasTimeGap(previous, message) && isGroupedWith(previous, message),
			reply: replyFor(message),
			reactions: store.getReactions(roomId, message.id),
			canEdit: settled && message.authorId === selfId && !message.redacted && !message.pending && !message.decryptionFailure,
			canRedact: settled && (message.authorId === selfId || myPowerLevel() >= 50) && !message.redacted && !message.pending && !message.decryptionFailure,
			canReport: settled && message.authorId !== selfId && !message.redacted && !message.pending && !message.decryptionFailure,
			encrypted: store.getRoomView(roomId)?.encrypted ?? false
		});
		if (editingNodeId && message.id === editingNodeId) node.classList.add("editing");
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
		let runNode = null;
		let runCount = 0;
		let previousView = null;
		const flushRun = () => {
			const line = runNode?.querySelector(".decryption-line");
			if (line) line.textContent = runCount === 1 ? "Unable to decrypt this message" : `${runCount} messages could not be decrypted`;
			runNode = null;
			runCount = 0;
		};
		for (const view of rendered) {
			if (previousView && hasTimeGap(previousView, view)) flushRun();
			previousView = view;
			const node = nodeById.get(view.id);
			if (!view.decryptionFailure) {
				flushRun();
				node?.classList.remove("decryption-grouped");
				continue;
			}
			total += 1;
			if (!node) continue;
			if (runCount === 0) {
				runNode = node;
				runCount = 1;
				node.classList.remove("decryption-grouped");
			} else {
				runCount += 1;
				node.classList.add("decryption-grouped");
			}
		}
		flushRun();
		if (decryptionBanner) {
			decryptionBanner.hidden = total === 0 || decryptionBannerDismissed;
			if (decryptionBannerText) decryptionBannerText.textContent = `${total} encrypted message${total === 1 ? "" : "s"} could not be decrypted`;
		}
	};

	const prefersReducedMotion = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;

	const distanceFromBottom = () => Math.max(0, content.scrollHeight - content.scrollTop - content.clientHeight);

	const updateScrollButton = () => {
		if (!scrollToBottomButton) return;
		if (pinned) {
			scrollToBottomButton.hidden = true;
			scrollToBottomButton.classList.remove("has-count");
			if (scrollToBottomLabel) scrollToBottomLabel.textContent = "";
			return;
		}
		if (scrollToBottomLabel) scrollToBottomLabel.textContent = unseenCount > 0 ? `${unseenCount} new` : "";
		scrollToBottomButton.classList.toggle("has-count", unseenCount > 0);
		scrollToBottomButton.hidden = false;
	};

	const captureScrollAnchor = () => {
		const contentRect = content.getBoundingClientRect();
		for (const child of messages.children) {
			const id = child.dataset?.messageId;
			if (!id) continue;
			const rect = child.getBoundingClientRect();
			if (rect.bottom > contentRect.top + 1) {
				scrollAnchor = { id, top: rect.top - contentRect.top };
				return scrollAnchor;
			}
		}
		scrollAnchor = null;
		return null;
	};

	const setScrollTopProgrammatic = (value, { smooth = false } = {}) => {
		const max = Math.max(0, content.scrollHeight - content.clientHeight);
		const target = Math.max(0, Math.min(value, max));
		programmaticScroll = true;
		clearTimeout(programmaticTimer);
		const useSmooth = smooth && !prefersReducedMotion();
		programmaticTimer = setTimeout(() => { programmaticScroll = false; }, useSmooth ? 600 : 120);
		if (useSmooth) {
			content.scrollTo({ top: target, behavior: "smooth" });
		} else {
			content.scrollTop = target;
		}
	};

	const restoreScrollAnchor = (anchor = scrollAnchor) => {
		if (!anchor) return false;
		const node = nodeById.get(anchor.id);
		if (!node || !node.isConnected) return false;
		const contentRect = content.getBoundingClientRect();
		const currentTop = node.getBoundingClientRect().top - contentRect.top;
		const delta = currentTop - anchor.top;
		if (Math.abs(delta) >= 0.5) {
			setScrollTopProgrammatic(content.scrollTop + delta);
		}
		return true;
	};

	const scrollToBottom = ({ smooth = false } = {}) => {
		pinned = true;
		unseenCount = 0;
		scrollAnchor = null;
		updateScrollButton();
		setScrollTopProgrammatic(content.scrollHeight - content.clientHeight, { smooth });
	};

	const applyEditingHighlight = (eventId) => {
		if (editingNodeId && editingNodeId !== eventId) {
			nodeById.get(editingNodeId)?.classList.remove("editing");
		}
		editingNodeId = eventId ?? null;
		if (editingNodeId) {
			nodeById.get(editingNodeId)?.classList.add("editing");
		}
	};

	const ensureMessageVisible = (eventId) => {
		if (!eventId) return;
		requestAnimationFrame(() => {
			if (disposed) return;
			const target = nodeById.get(eventId);
			if (!target || !target.isConnected) return;
			const contentRect = content.getBoundingClientRect();
			const rect = target.getBoundingClientRect();
			const margin = 12;
			if (rect.top < contentRect.top + margin) {
				const delta = rect.top - (contentRect.top + margin);
				setScrollTopProgrammatic(content.scrollTop + delta);
			} else if (rect.bottom > contentRect.bottom - margin) {
				const delta = rect.bottom - (contentRect.bottom - margin);
				setScrollTopProgrammatic(content.scrollTop + delta);
			}
			const dist = distanceFromBottom();
			if (dist <= PIN_BOTTOM_SNAP_PX) {
				pinned = true;
				unseenCount = 0;
				scrollAnchor = null;
			} else {
				pinned = false;
				captureScrollAnchor();
			}
			updateScrollButton();
		});
	};

	const isHistoryStartReached = () => historyExhausted || hasRoomCreateEvent(sdkRoom) || !hasEarlierHistory(sdkRoom);

	const showHistoryLoader = () => {
		if (!historyLoader) historyLoader = element("div", "history-loader", "Loading earlier messages…");
		if (historyStart?.parentElement === messages) historyStart.after(historyLoader);
		else if (historyLoader.parentElement !== messages) messages.prepend(historyLoader);
	};

	const hideHistoryLoader = () => {
		historyLoader?.remove();
	};

	// The history-start header appears once backwards pagination is
	// exhausted, empty, or m.room.create is already in the timeline.
	const ensureHistoryStart = () => {
		if (disposed || !isHistoryStartReached()) return;
		historyExhausted = true;
		hideHistoryLoader();
		if (!historyStart) historyStart = historyStartElement(store.getRoomView(roomId) ?? room);
		if (historyStart.parentElement !== messages || messages.firstChild !== historyStart) {
			messages.prepend(historyStart);
		}
	};

	const renderInitial = ({ atBottom = true } = {}) => {
		const previousAnchor = !atBottom ? (captureScrollAnchor() ?? scrollAnchor) : null;
		messages.innerHTML = "";
		rendered = [];
		nodeById.clear();
		historyStart = null;
		historyLoader = null;
		historyExhausted = false;

		if (isHistoryStartReached()) {
			historyExhausted = true;
			historyStart = historyStartElement(store.getRoomView(roomId) ?? room);
			messages.append(historyStart);
		}

		const views = timelineMessageViews(timelineChainEvents(sdkRoom)).filter(visibleInRoom).slice(-INITIAL_WINDOW);
		let previous = null;
		for (const view of views) {
			const divider = dividerFor(previous, view);
			if (divider) messages.append(divider);
			const node = nodeFor(view, previous);
			messages.append(node);
			nodeById.set(view.id, node);
			rendered.push(view);
			previous = view;
		}
		syncDecryptionNotices();

		if (atBottom) {
			scrollToBottom({ smooth: false });
		} else {
			requestAnimationFrame(() => {
				if (disposed) return;
				if (!restoreScrollAnchor(previousAnchor)) scrollToBottom({ smooth: false });
			});
		}
	};

	let lastReceiptId = null;
	const maybeSendReceipt = () => {
		if (!store.client || document.hidden || !pinned) return;
		const last = rendered[rendered.length - 1];
		if (!last || last.id === lastReceiptId) return;
		const event = sdkRoom.findEventById?.(last.id);
		if (!event) return;
		lastReceiptId = last.id;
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
		const atEnd = index === rendered.length;
		const previous = rendered[index - 1] ?? null;
		const node = nodeFor(message, previous);
		const next = rendered[index];
		const nextNode = next ? nodeById.get(next.id) : null;
		// Recompute the dividers around the insertion point: any divider
		// that preceded the next message described the gap without this one.
		const staleDivider = nextNode?.previousElementSibling?.classList.contains("time-divider") ? nextNode.previousElementSibling : null;
		staleDivider?.remove();
		if (nextNode) nextNode.before(node);
		else messages.append(node);
		const dividerBefore = dividerFor(previous, message);
		if (dividerBefore) node.before(dividerBefore);
		if (next && nextNode) {
			const dividerAfter = dividerFor(message, next);
			if (dividerAfter) nextNode.before(dividerAfter);
		}
		rendered.splice(index, 0, message);
		nodeById.set(message.id, node);
		if (next) {
			// The following message's grouping may have changed.
			const replacement = nodeFor(next, message);
			nodeById.get(next.id)?.replaceWith(replacement);
			nodeById.set(next.id, replacement);
		}
		if (atEnd) {
			const isOwn = message.authorId === selfId;
			if (pinned || isOwn) {
				scrollToBottom({ smooth: false });
				maybeSendReceipt();
			} else {
				unseenCount += 1;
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
		const isOwn = message.authorId === selfId;
		const shouldStick = pinned || isOwn;
		const previous = rendered[rendered.length - 1] ?? null;
		const divider = dividerFor(previous, message);
		if (divider) messages.append(divider);
		const node = nodeFor(message, previous);
		messages.append(node);
		nodeById.set(message.id, node);
		rendered.push(message);
		if (shouldStick) {
			scrollToBottom({ smooth: !isOwn && !document.hidden && distanceFromBottom() < 400 });
			maybeSendReceipt();
		} else {
			unseenCount += 1;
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
		const tailId = rendered[rendered.length - 1].id;
		const chainEvents = timelineChainEvents(sdkRoom);
		const tailIndex = chainEvents.findIndex((event) => event?.getId?.() === tailId);
		if (tailIndex < 0 || tailIndex === chainEvents.length - 1) return 0;
		const missing = chainEvents.slice(tailIndex + 1)
			.map((event) => messageView(event))
			.filter(Boolean)
			.filter(visibleInRoom)
			.filter((view) => !nodeById.has(view.id));
		if (missing.length === 0) return 0;
		let previous = rendered[rendered.length - 1];
		for (const view of missing) {
			const divider = dividerFor(previous, view);
			if (divider) messages.append(divider);
			const node = nodeFor(view, previous);
			messages.append(node);
			nodeById.set(view.id, node);
			rendered.push(view);
			previous = view;
		}
		syncDecryptionNotices();
		if (pinned) {
			setScrollTopProgrammatic(content.scrollHeight - content.clientHeight);
			maybeSendReceipt();
		} else {
			unseenCount += missing.length;
			updateScrollButton();
		}
		return missing.length;
	};

	const removeRendered = (eventId) => {
		const index = rendered.findIndex((candidate) => candidate.id === eventId);
		if (index < 0) return;
		const node = nodeById.get(eventId) ?? null;
		const staleDivider = node?.previousElementSibling?.classList.contains("time-divider") ? node.previousElementSibling : null;
		rendered.splice(index, 1);
		node?.remove();
		nodeById.delete(eventId);
		// The divider before the removed message described its gap; drop
		// it and let the neighbours' own gap decide below.
		staleDivider?.remove();
		const previous = rendered[index - 1] ?? null;
		const next = rendered[index] ?? null;
		if (previous && next) {
			const divider = dividerFor(previous, next);
			const nextNode = nodeById.get(next.id);
			if (divider && nextNode) nextNode.before(divider);
		}
		syncDecryptionNotices();
	};

	// Own sends appear first as local echoes (transaction id, sending
	// status). Re-key and re-render the existing node when the SDK
	// reports the echo's fate; drop it if the server echo also
	// arrived as a separate timeline entry.
	const handleLocalEcho = ({ event, oldEventId }) => {
		const newId = event.getId?.();
		const index = rendered.findIndex((candidate) =>
			(oldEventId && candidate.id === oldEventId) || (newId && candidate.id === newId));
		if (index < 0) return;
		const previousId = rendered[index].id;
		if (newId && newId !== previousId && rendered.some((candidate) => candidate.id === newId)) {
			removeRendered(previousId);
			return;
		}
		const view = messageView(event);
		if (!view) {
			if (newId && newId !== previousId) {
				rendered[index] = { ...rendered[index], id: newId };
				const node = nodeById.get(previousId);
				nodeById.delete(previousId);
				if (node) {
					nodeById.set(newId, node);
					node.dataset.messageId = newId;
				}
			}
			syncDecryptionNotices();
			return;
		}
		if (!visibleInRoom(view)) {
			removeRendered(previousId);
			return;
		}
		rendered[index] = view;
		const replacement = nodeFor(view, rendered[index - 1] ?? null);
		const node = nodeById.get(previousId);
		if (node) node.replaceWith(replacement);
		nodeById.delete(previousId);
		nodeById.set(view.id, replacement);
		syncDecryptionNotices();
	};

	const prependChunk = (chunk) => {
		if (chunk.length === 0) return;
		// Always insert older messages AFTER historyStart / loader so
		// the room-start banner can never end up below older messages.
		let insertBeforeNode = messages.firstChild;
		if (historyStart?.parentElement === messages) insertBeforeNode = historyStart.nextSibling;
		if (historyLoader?.parentElement === messages) insertBeforeNode = historyLoader.nextSibling;
		let previous = null;
		for (const view of chunk) {
			const divider = dividerFor(previous, view);
			if (divider) messages.insertBefore(divider, insertBeforeNode);
			const node = nodeFor(view, previous);
			messages.insertBefore(node, insertBeforeNode);
			nodeById.set(view.id, node);
			previous = view;
		}
		// The previously-first message was rendered ungrouped; if it
		// now groups with the chunk's last message, swap its node
		// (grouped rendering hides its avatar/header). A time gap at
		// the seam gets its divider instead (and keeps it ungrouped).
		const oldFirst = rendered[0];
		if (oldFirst) {
			const gapDivider = dividerFor(chunk[chunk.length - 1], oldFirst);
			const oldNode = nodeById.get(oldFirst.id);
			if (gapDivider && oldNode) messages.insertBefore(gapDivider, oldNode);
			if (gapDivider || isGroupedWith(chunk[chunk.length - 1], oldFirst)) {
				const replacement = nodeFor(oldFirst, chunk[chunk.length - 1]);
				oldNode?.replaceWith(replacement);
				nodeById.set(oldFirst.id, replacement);
			}
		}
		rendered = [...chunk, ...rendered];
		syncDecryptionNotices();
	};

	const replaceMessage = (eventId, eventHint) => {
		const index = rendered.findIndex((candidate) => candidate.id === eventId);
		if (index < 0) return false;
		const event = eventHint ?? sdkRoom.findEventById?.(eventId);
		const view = event ? messageView(event) : null;
		if (!view) return false;
		// A redaction (or system transition) in a public room removes
		// the rendered node instead of swapping its content.
		if (!visibleInRoom(view)) {
			removeRendered(eventId);
			return true;
		}
		rendered[index] = view;
		const replacement = nodeFor(view, rendered[index - 1] ?? null);
		nodeById.get(eventId)?.replaceWith(replacement);
		nodeById.set(eventId, replacement);
		syncDecryptionNotices();
		return true;
	};

	// Update only the reaction pills inside the existing node: a full
	// replaceWith flashed the whole message (avatar, images) on every
	// reaction toggle.
	const updateReactionsInPlace = (eventId) => {
		const node = nodeById.get(eventId);
		const body = node?.querySelector(".message-body");
		if (!body) return;
		const reactions = store.getReactions(roomId, eventId);
		const existing = body.querySelector(":scope > .reactions");
		if (reactions.length === 0) {
			existing?.remove();
			return;
		}
		const pills = buildReactionPills(reactions, eventId);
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
		if (paginating || disposed || historyExhausted) return;
		if (isHistoryStartReached()) {
			ensureHistoryStart();
			return;
		}
		const oldest = oldestTimeline(sdkRoom);
		const anchor = !pinned ? captureScrollAnchor() : null;
		paginating = true;
		showHistoryLoader();
		if (pinned) setScrollTopProgrammatic(content.scrollHeight - content.clientHeight);
		else if (anchor) restoreScrollAnchor(anchor);
		try {
			const more = await store.client.paginateEventTimeline(oldest, { backwards: true, limit: PAGE_SIZE });
			if (!more) historyExhausted = true;
		} catch (error) {
			console.error("flow: pagination failed", error);
		}
		paginating = false;
		if (disposed) return;

		hideHistoryLoader();
		// Recapture the anchor now, just before mutating the DOM: the
		// anchor taken before the fetch is stale if the user scrolled
		// meanwhile, and restoring it would teleport the view back.
		const freshAnchor = !pinned ? captureScrollAnchor() : null;
		const renderedIds = new Set(rendered.map((view) => view.id));
		const candidates = timelineMessageViews(timelineChainEvents(sdkRoom))
			.filter(visibleInRoom)
			.filter((view) => !renderedIds.has(view.id));
		// Only the chunk adjacent to what is on screen (plus any
		// fetched-but-unrendered older events ahead of it), capped.
		const firstRenderedId = rendered[0]?.id;
		const all = timelineMessageViews(timelineChainEvents(sdkRoom)).filter(visibleInRoom);
		const firstIndex = firstRenderedId ? all.findIndex((view) => view.id === firstRenderedId) : all.length;
		// After a timeline reset the oldest rendered message may no
		// longer be in the chain (firstIndex < 0): only prepend chain
		// events older than it, never the newer post-reset chunk.
		const olderCandidates = candidates.filter((view) => !rendered[0] || view.timestamp < rendered[0].timestamp);
		const chunk = (firstIndex >= 0 ? all.slice(0, firstIndex) : olderCandidates).slice(-PAGE_SIZE)
			.filter((view) => !renderedIds.has(view.id));
		prependChunk(chunk);
		ensureHistoryStart();
		if (pinned) setScrollTopProgrammatic(content.scrollHeight - content.clientHeight);
		else restoreScrollAnchor(freshAnchor ?? anchor);
	};

	// Auto-load older pages when a room is shorter than the viewport so
	// the "Welcome to #..." banner appears without requiring a scroll
	// that cannot happen.
	const fillIfShort = async () => {
		if (fillRunning || disposed || historyExhausted) return;
		fillRunning = true;
		let guard = 0;
		try {
			while (!disposed && !historyExhausted && guard++ < SHORT_ROOM_MAX_PAGES) {
				if (isHistoryStartReached()) {
					ensureHistoryStart();
					break;
				}
				if (content.scrollHeight > content.clientHeight + PAGINATION_THRESHOLD_PX) break;
				const beforeId = rendered[0]?.id;
				await paginateUpwards();
				if (rendered[0]?.id === beforeId && isHistoryStartReached()) {
					ensureHistoryStart();
					break;
				}
			}
		} finally {
			fillRunning = false;
		}
	};

	const onScroll = () => {
		if (disposed) return;
		if (!programmaticScroll) {
			const dist = distanceFromBottom();
			if (pinned && dist > PIN_BOTTOM_RELEASE_PX) {
				pinned = false;
			} else if (!pinned && dist <= PIN_BOTTOM_SNAP_PX) {
				pinned = true;
				unseenCount = 0;
				scrollAnchor = null;
				maybeSendReceipt();
			}
			if (!pinned) captureScrollAnchor();
			updateScrollButton();
			if (content.scrollTop < PAGINATION_THRESHOLD_PX) void paginateUpwards();
		}
	};

	const onScrollEnd = () => {
		clearTimeout(programmaticTimer);
		programmaticScroll = false;
		if (disposed) return;
		// Wheel/trackpad stops often land in the 9-36px dead zone
		// between the snap and release thresholds, leaving the view
		// visually at the bottom but unpinned (new messages would not
		// stick and the button state would lie). A stop that close to
		// the bottom counts as pinned.
		if (!pinned && distanceFromBottom() <= PIN_BOTTOM_RELEASE_PX) {
			pinned = true;
			unseenCount = 0;
			scrollAnchor = null;
			setScrollTopProgrammatic(content.scrollHeight - content.clientHeight);
			maybeSendReceipt();
		}
		if (distanceFromBottom() <= PAGINATION_THRESHOLD_PX) reconcileTail();
		updateScrollButton();
	};

	const onScrollToBottomClick = () => {
		reconcileTail();
		scrollToBottom({ smooth: true });
		maybeSendReceipt();
	};

	// Signature guards: structure/user events fire on every sync and
	// presence change; rebuilding identical header/members flashed
	// every avatar on screen.
	let lastHeaderSignature = "";
	let lastMembersSignature = "";

	const refreshHeader = () => {
		const view = store.getRoomView(roomId);
		if (!view) return;
		const signature = [view.name, view.topic ?? "", view.encrypted ? 1 : 0, view.public ? 1 : 0, view.bridged ? 1 : 0, view.kind, view.avatarUrl ?? "", view.peer ? (store.getUserView(roomId, view.peer)?.presence ?? "") : ""].join("|");
		if (signature === lastHeaderSignature) return;
		lastHeaderSignature = signature;
		renderHeader(header, view);
	};

	const refreshMembers = () => {
		const views = store.getMembers(roomId);
		const signature = JSON.stringify({
			count: store.getRoomView(roomId)?.membersCount ?? views.length,
			members: views.map((member) => [member.id, member.name, member.presence, member.powerLevel, member.avatarUrl ?? "", member.membership ?? "", member.ghost ? 1 : 0]),
		});
		if (signature === lastMembersSignature) return;
		lastMembersSignature = signature;
		renderMembers(members, roomId);
	};

	const refreshHeaderAndMembers = () => {
		refreshHeader();
		refreshMembers();
	};

	// ---- Composer: send / reply / edit / typing / upload ----------

	const composerBar = container.querySelector(".composer-bar");
	const composerBarText = composerBar?.querySelector(".composer-bar-text");
	const composerBarIcon = composerBar?.querySelector(".composer-bar-icon");
	const typingBar = container.querySelector(".typing-bar");
	const suggestionsEl = container.querySelector(".mention-suggestions");
	const attachButton = container.querySelector(".attach");
	const emojiButton = container.querySelector(".emoji-button");
	const fileInput = container.querySelector(".file-input");
	const sendButton = container.querySelector(".send-button");
	const depositBar = container.querySelector(".files-deposit-bar");
	const depositText = depositBar?.querySelector(".files-deposit-text");
	const onDecryptionBannerUnlock = async () => {
		if (!store.client) return;
		// No dialog appeared (already unlocked / no backup to unlock): nothing more to do here, so retire the banner for this room view.
		const shown = await maybeShowRecoveryUnlock(store.client);
		if (!shown) {
			decryptionBannerDismissed = true;
			syncDecryptionNotices();
		}
	};
	const onDecryptionBannerDismiss = () => {
		decryptionBannerDismissed = true;
		syncDecryptionNotices();
	};
	const pendingCustomEmojis = new Map();
	let pendingBigFile = null;
	let depositExpiryDays = 7;
	const renderDepositText = () => {
		if (depositText && pendingBigFile) {
			depositText.textContent = `${pendingBigFile.name} is over 256 MiB and would be shared via FLow Files, expiring in ${depositExpiryDays} day${depositExpiryDays === 1 ? "" : "s"}`;
		}
	};

	let replyTarget = null; // { eventId, authorName, text }
	let editTarget = null; // { eventId }
	let noteTimer = null;
	let sending = false;
	let typingSent = false;
	let lastTypingAt = 0;
	let suggestionMembers = [];
	let activeSuggestionIndex = 0;

	const defaultPlaceholder = () => (room.kind === "dm" ? `Message ${room.name}` : `Message #${room.name}`);

	const renderComposerBar = () => {
		if (!composerBar) return;
		setComposerPlaceholder(editTarget ? "Edit message" : defaultPlaceholder());
		if (composerBarIcon) composerBarIcon.hidden = composerBar.dataset.note ? true : !replyTarget;
		if (composerBar.dataset.note) composerBarText.textContent = composerBar.dataset.note;
		else if (editTarget) composerBarText.textContent = "Editing message";
		else if (replyTarget) composerBarText.textContent = `Replying to ${replyTarget.authorName} - ${replyTarget.text}`;
		else {
			composerBar.hidden = true;
			return;
		}
		composerBar.hidden = false;
	};

	const flashNote = (text) => {
		if (!composerBar) return;
		composerBar.dataset.note = text;
		renderComposerBar();
		clearTimeout(noteTimer);
		noteTimer = setTimeout(() => {
			delete composerBar.dataset.note;
			renderComposerBar();
		}, 4000);
	};

	const autoresize = () => {
		if (!composer) return;
		composer.style.height = "auto";
		composer.style.height = `${Math.min(composer.scrollHeight, 200)}px`;
	};

	// Rich composer: the editable surface re-renders markdown and mention
	// pills from its markdown source on every change; serialization walks
	// the DOM back to that source (pills become their MXID token). Caret
	// positions are tracked in serialized-source offsets throughout.
	const composerModel = (root) => {
		const segments = [];
		let text = "";
		const push = (segment) => { segments.push(segment); text += segment.value; };
		const pushMarker = (value) => push({ kind: "marker", node: null, value });
		const walk = (node, inQuote = false) => {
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
			const kids = () => { for (const child of node.childNodes) walk(child, inQuote); };
			if (tag === "BR") { pushMarker(inQuote ? "\n> " : "\n"); return; }
			if (tag === "PRE") {
				const code = node.querySelector("code");
				const langClass = [...(code?.classList ?? [])].find((name) => name.startsWith("language-"));
				pushMarker(`\n\`\`\`${langClass ? langClass.slice("language-".length) : ""}\n`);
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

	const composerRawText = () => composer ? composerModel(composer).text : "";
	const getComposerText = () => composerRawText().replace(/\n+$/, "");

	const serializedOffsetAt = (targetNode, targetOffset) => {
		if (!composer || !targetNode || !composer.contains(targetNode)) return null;
		const range = document.createRange();
		range.selectNodeContents(composer);
		range.setEnd(targetNode, targetOffset);
		return composerModel(range.cloneContents()).text.length;
	};

	const composerCaretOffset = () => {
		const selection = window.getSelection();
		if (!selection?.rangeCount) return null;
		return serializedOffsetAt(selection.anchorNode, selection.anchorOffset);
	};

	const composerSelectionOffsets = () => {
		const selection = window.getSelection();
		const text = composerRawText();
		if (!selection?.rangeCount) return { start: text.length, end: text.length };
		const anchor = serializedOffsetAt(selection.anchorNode, selection.anchorOffset);
		const focus = serializedOffsetAt(selection.focusNode, selection.focusOffset);
		if (anchor === null || focus === null) return { start: text.length, end: text.length };
		return { start: Math.min(anchor, focus), end: Math.max(anchor, focus) };
	};

	const restoreComposerCaret = (offset) => {
		if (!composer) return;
		const selection = window.getSelection();
		if (!selection) return;
		const place = (node, nodeOffset) => {
			const range = document.createRange();
			range.setStart(node, nodeOffset);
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
		for (const segment of composerModel(composer).segments) {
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
		const { segments } = composerModel(composer);
		const lastText = [...segments].reverse().find((segment) => segment.kind === "text");
		if (lastText) place(lastText.node, lastText.value.length);
		else place(composer, 0);
	};

	const applyComposerFormatting = (caretOffset = null) => {
		if (!composer) return;
		const source = composerRawText();
		const offset = caretOffset ?? composerCaretOffset();
		composer.innerHTML = source ? renderMarkdownHtml(source) : "";
		restoreComposerCaret(offset);
	};

	const setComposerText = (text, caretOffset = null) => {
		if (!composer) return;
		composer.textContent = text;
		applyComposerFormatting(caretOffset ?? text.length);
	};

	const setComposerPlaceholder = (text) => {
		if (!composer) return;
		composer.placeholder = text;
		if (text) composer.dataset.placeholder = text;
		else delete composer.dataset.placeholder;
	};

	// Mention autocomplete: typing @<query> lists room members (ghosts
	// flagged with the Discord icon); selecting inserts the full MXID,
	// which submitComposer turns into a mention pill + m.mentions.
	const closeSuggestions = () => {
		if (!suggestionsEl) return;
		suggestionsEl.hidden = true;
		suggestionsEl.replaceChildren();
		suggestionMembers = [];
		activeSuggestionIndex = 0;
	};

	const mentionQueryAtCaret = () => {
		if (!composer) return null;
		const text = composerRawText();
		const caret = composerCaretOffset() ?? text.length;
		const match = text.slice(0, caret).match(/(^|\s)@([\w.-]*)$/);
		return match ? { start: caret - match[2].length - 1, query: match[2].toLowerCase(), caret } : null;
	};

	const openSuggestions = () => {
		if (!suggestionsEl || !composer || composer.disabled) return closeSuggestions();
		const found = mentionQueryAtCaret();
		if (!found) return closeSuggestions();
		suggestionMembers = store.getMembers(roomId)
			.filter((member) => member.membership !== "invite")
			.filter((member) => member.name.toLowerCase().includes(found.query) || member.id.replace(/^@/, "").split(":")[0].toLowerCase().includes(found.query))
			.slice(0, 8);
		if (suggestionMembers.length === 0) return closeSuggestions();
		activeSuggestionIndex = Math.min(activeSuggestionIndex, suggestionMembers.length - 1);
		suggestionsEl.replaceChildren(...suggestionMembers.map((member, index) => {
			const option = element("div", `mention-option${index === activeSuggestionIndex ? " active" : ""}`);
			option.setAttribute("role", "option");
			const texts = element("span", "mention-option-texts");
			texts.append(element("span", "mention-option-name", member.name), element("span", "mention-option-id", member.id));
			option.append(userAvatar(member, { presence: false }), texts);
			if (member.ghost) {
				const glyph = element("span", "discord-glyph");
				glyph.title = "ghost Discord";
				glyph.setAttribute("role", "img");
				glyph.setAttribute("aria-label", "ghost Discord");
				getIcon("discord").then((svg) => { if (glyph.isConnected) glyph.innerHTML = svg; });
				option.append(glyph);
			}
			option.addEventListener("mousedown", (event) => { event.preventDefault(); insertSuggestion(member); });
			return option;
		}));
		suggestionsEl.hidden = false;
	};

	const insertSuggestion = (member) => {
		const found = mentionQueryAtCaret();
		if (!found || !composer) return closeSuggestions();
		const text = composerRawText();
		const caret = found.start + member.id.length + 1;
		closeSuggestions();
		setComposerText(`${text.slice(0, found.start)}${member.id} ${text.slice(found.caret)}`, caret);
		autoresize();
		composer.focus();
		restoreComposerCaret(caret);
	};

	const clearComposerModes = () => {
		replyTarget = null;
		editTarget = null;
		applyEditingHighlight(null);
		renderComposerBar();
	};

	const onComposerBarCancel = () => {
		const wasEdit = Boolean(editTarget);
		clearComposerModes();
		if (wasEdit && composer) {
			setComposerText("");
			autoresize();
		}
		composer?.focus();
	};

	const renderTypingBar = () => {
		if (!typingBar) return;
		const ids = store.getTypingUserIds(roomId);
		if (ids.length === 0) {
			typingBar.hidden = true;
			typingBar.innerHTML = "";
			return;
		}
		// First typist avatar + name, then bouncing dots (no sentence).
		const first = store.getUserView(roomId, ids[0]);
		const rest = ids.length - 1;
		const label = rest > 0
			? `${first?.name ?? ids[0]} and ${rest} other${rest === 1 ? "" : "s"}`
			: (first?.name ?? ids[0]);
		const dots = element("span", "typing-dots");
		for (let i = 0; i < 3; i++) dots.append(element("span", "typing-dot"));
		typingBar.replaceChildren(userAvatar(first, { presence: false }), element("span", "typing-name", label), dots);
		typingBar.hidden = false;
	};

	const stopTyping = () => {
		if (!typingSent || !store.client) return;
		typingSent = false;
		store.client.sendTyping(roomId, false, 0).catch(() => {});
	};

	const onComposerBlur = () => {
		stopTyping();
		setTimeout(closeSuggestions, 120);
	};

	const onComposerClick = () => openSuggestions();

	const onComposerPaste = (event) => {
		const text = event.clipboardData?.getData("text/plain") ?? "";
		if (!text) return;
		event.preventDefault();
		// Prefer the native insertion (the following input event
		// re-renders formatting); fall back to a serialized splice.
		if (document.execCommand?.("insertText", false, text)) return;
		const { start, end } = composerSelectionOffsets();
		const raw = composerRawText();
		setComposerText(`${raw.slice(0, start)}${text}${raw.slice(end)}`, start + text.length);
		autoresize();
	};

	const submitComposer = async () => {
		const text = getComposerText().trim();
		if (!text || sending || !store.client) return;
		sending = true;
		stopTyping();
		closeSuggestions();

		// Build the content from the current modes, then clear the
		// composer optimistically (the local echo shows the message
		// right away); restore everything if the send fails.
		const failedEditTarget = editTarget;
		const failedReplyTarget = replyTarget;
		const baseContent = markdownToMatrixContent(text, pendingCustomEmojis);
		// Full MXIDs ping as-is; bare @localpart resolves against the room
		// members (what the suggestion dropdown inserts is always full).
		const members = store.getMembers(roomId);
		const mentionedUserIds = [...new Set([...text.matchAll(/(?<![\w.-])@([\w.-]+)(?::([\w.-]+))?/g)].map(([, localpart, server]) => {
			if (server) return `@${localpart}:${server}`;
			return members.find((member) => member.id.replace(/^@/, "").split(":")[0].toLowerCase() === localpart.toLowerCase())?.id ?? null;
		}).filter((userId) => userId && userId !== selfId))];
		if (mentionedUserIds.length > 0) baseContent["m.mentions"] = { user_ids: mentionedUserIds };
		let content;
		if (editTarget) {
			content = {
				...baseContent,
				"m.new_content": { ...baseContent },
				"m.relates_to": { rel_type: "m.replace", event_id: editTarget.eventId }
			};
		} else if (replyTarget) {
			const parent = store.getMessageView(roomId, replyTarget.eventId);
			const quoted = parent && !parent.redacted && parent.text
				? `${parent.text.split("\n").map((line) => `> ${line}`).join("\n")}\n\n`
				: "";
			content = {
				...baseContent,
				body: quoted + baseContent.body,
				"m.relates_to": { "m.in_reply_to": { event_id: replyTarget.eventId } }
			};
		} else {
			content = baseContent;
		}
		clearComposerModes();
		pendingCustomEmojis.clear();
		setComposerText("");
		autoresize();

		try {
			if (failedEditTarget) await store.client.sendEvent(roomId, "m.room.message", content);
			else await store.client.sendMessage(roomId, content);
		} catch (error) {
			console.error("flow: send failed", error);
			editTarget = failedEditTarget;
			replyTarget = failedReplyTarget;
			applyEditingHighlight(editTarget?.eventId ?? null);
			if (composer) {
				setComposerText(text);
				autoresize();
			}
			renderComposerBar();
			flashNote("Failed to send message");
		} finally {
			sending = false;
		}
	};

	const onComposerInput = (event) => {
		if (!event.isComposing) applyComposerFormatting();
		autoresize();
		if (!store.client || disposed) return;
		if (getComposerText().trim()) {
			if (!typingSent || Date.now() - lastTypingAt > 2500) {
				typingSent = true;
				lastTypingAt = Date.now();
				store.client.sendTyping(roomId, true, 4000).catch(() => { typingSent = false; });
			}
		} else {
			stopTyping();
		}
		activeSuggestionIndex = 0;
		openSuggestions();
	};

	const onComposerKeydown = (event) => {
		if (!suggestionsEl?.hidden && suggestionMembers.length > 0) {
			if (event.key === "ArrowDown") { event.preventDefault(); activeSuggestionIndex = (activeSuggestionIndex + 1) % suggestionMembers.length; openSuggestions(); return; }
			if (event.key === "ArrowUp") { event.preventDefault(); activeSuggestionIndex = (activeSuggestionIndex - 1 + suggestionMembers.length) % suggestionMembers.length; openSuggestions(); return; }
			if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); insertSuggestion(suggestionMembers[activeSuggestionIndex]); return; }
			if (event.key === "Escape") { closeSuggestions(); return; }
		}
		if (event.key === "Enter" && event.shiftKey) {
			event.preventDefault();
			const { start, end } = composerSelectionOffsets();
			const text = composerRawText();
			setComposerText(`${text.slice(0, start)}\n${text.slice(end)}`, start + 1);
			autoresize();
		} else if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			void submitComposer();
		} else if (event.key === "Escape" && (replyTarget || editTarget)) {
			onComposerBarCancel();
		}
	};

	const sendReaction = async (eventId, emojiData) => {
		try {
			const content = {
				"m.relates_to": {
					rel_type: "m.annotation",
					event_id: eventId,
					key: emojiData.type === "custom" ? emojiData.fallback : emojiData.emoji
				}
			};
			if (emojiData.type === "custom") {
				content["fr.wixonic.flow.emoji"] = {
					id: emojiData.id,
					shortcode: emojiData.shortcode,
					mxcUrl: emojiData.mxcUrl
				};
			}
			await store.client.sendEvent(roomId, "m.reaction", content);
		} catch (error) {
			console.error("flow: reaction failed", error);
		}
	};

	// Reply preview click: scroll to the replied-to message, loading
	// older pages (backwards pagination) until it is rendered, then
	// flash it. Gives up quietly when history is exhausted.
	const jumpToMessage = async (eventId) => {
		let guard = 0;
		while (!nodeById.has(eventId) && !disposed && guard++ < 40) {
			const before = rendered[0]?.id;
			await paginateUpwards();
			if (rendered[0]?.id === before) break;
		}
		const target = nodeById.get(eventId);
		if (!target || disposed) return;
		const contentRect = content.getBoundingClientRect();
		const targetRect = target.getBoundingClientRect();
		const desiredTop = contentRect.height * 0.35;
		const nextScrollTop = content.scrollTop + (targetRect.top - contentRect.top) - desiredTop;
		setScrollTopProgrammatic(nextScrollTop, { smooth: true });
		const dist = Math.max(0, content.scrollHeight - Math.max(0, Math.min(nextScrollTop, content.scrollHeight - content.clientHeight)) - content.clientHeight);
		pinned = dist <= PIN_BOTTOM_SNAP_PX;
		if (pinned) {
			unseenCount = 0;
			scrollAnchor = null;
		} else {
			scrollAnchor = { id: eventId, top: desiredTop };
		}
		updateScrollButton();
		target.classList.remove("flash");
		void target.offsetWidth;
		target.classList.add("flash");
		setTimeout(() => target.classList.remove("flash"), 1500);
	};

	const onMessagesClick = (event) => {
		if (!store.client || disposed) return;
		const pill = event.target.closest(".reaction");
		if (pill) {
			const eventId = pill.dataset.messageId;
			const reaction = store.getReactions(roomId, eventId).find((candidate) => candidate.key === pill.dataset.key);
			if (reaction?.mine && reaction.mineEventId) {
				store.client.redactEvent(roomId, reaction.mineEventId).catch((error) => console.error("flow: unreact failed", error));
			} else if (reaction?.flowEmoji?.id) {
				void sendReaction(eventId, {
					type: "custom",
					id: reaction.flowEmoji.id,
					shortcode: reaction.flowEmoji.shortcode,
					mxcUrl: reaction.flowEmoji.mxcUrl,
					fallback: reaction.fallback ?? pill.dataset.fallback
				});
			} else {
				void sendReaction(eventId, { type: "unicode", emoji: reaction?.fallback ?? pill.dataset.fallback ?? pill.dataset.key });
			}
			return;
		}
		// Replied-to author/avatar inside a reply preview opens THAT
		// user's profile (not the replying sender's). Must run before
		// the generic .avatar handling below.
		const replyTrigger = event.target.closest(".reply [data-user-id]");
		if (replyTrigger?.dataset.userId) {
			void openProfilePopover({ anchor: replyTrigger, userId: replyTrigger.dataset.userId, roomId });
			return;
		}

		// Rest of the reply preview: jump to the target message.
		const replyPreview = event.target.closest(".reply");
		if (replyPreview?.dataset.replyTo) {
			void jumpToMessage(replyPreview.dataset.replyTo);
			return;
		}

		// matrix.to user permalinks that survived as plain anchors
		// (e.g. markdown links): profile popover, not a new tab.
		const contentLink = event.target.closest(".message .content a");
		let linkHref = contentLink?.href ?? "";
		try { linkHref = decodeURIComponent(linkHref); } catch { /* keep raw href */ }
		const permalinkUser = linkHref.match(/^https:\/\/matrix\.to\/#\/(@[\w.-]+:[\w.-]+)\/?$/);
		if (permalinkUser) {
			event.preventDefault();
			void openProfilePopover({ anchor: contentLink, userId: permalinkUser[1], roomId });
			return;
		}

		const popoverTrigger = event.target.closest(".author, .avatar, .mention");
		if (popoverTrigger) {
			const article = event.target.closest(".message");
			const triggerView = rendered.find((candidate) => candidate.id === article?.dataset.messageId);
			let userId = triggerView?.authorId;
			if (popoverTrigger.classList.contains("mention")) {
				// Exact mxid first, then the room member with that
				// localpart. Never fall back to the message author:
				// that opened the wrong profile for unknown mentions.
				const localpart = popoverTrigger.dataset.localpart;
				userId = popoverTrigger.dataset.userId
					?? store.getMembers(roomId).find((member) => member.id.replace(/^@/, "").split(":")[0].toLowerCase() === localpart?.toLowerCase())?.id
					?? (localpart ? `@${localpart}` : userId);
			}
			if (userId) {
				void openProfilePopover({ anchor: popoverTrigger, userId, roomId });
				return;
			}
		}
		const button = event.target.closest("[data-action]");
		if (!button) return;
		const eventId = button.closest(".message")?.dataset.messageId;
		const view = rendered.find((candidate) => candidate.id === eventId);
		if (!eventId || !view) return;
		switch (button.dataset.action) {
			case "reply":
				replyTarget = {
					eventId,
					authorName: authorFor(view)?.name ?? view.authorId ?? "",
					text: view.redacted ? "Message removed" : (view.text.split("\n")[0] || view.file?.name || "")
				};
				editTarget = null;
				applyEditingHighlight(null);
				renderComposerBar();
				ensureMessageVisible(eventId);
				composer?.focus();
				break;
			case "react-picker":
				openEmojiPicker({
					anchor: button,
					onSelect: (emojiData) => {
						void sendReaction(eventId, emojiData);
					}
				});
				break;
			case "edit":
				editTarget = { eventId };
				replyTarget = null;
				applyEditingHighlight(eventId);
				if (composer) {
					setComposerText(view.text);
					autoresize();
				}
				renderComposerBar();
				ensureMessageVisible(eventId);
				composer?.focus();
				break;
			case "redact":
				if (globalThis.confirm("Delete this message? This cannot be undone.")) {
					store.client.redactEvent(roomId, eventId).catch((error) => console.error("flow: redact failed", error));
				}
				break;
			case "report":
				openReportDialog({ roomId, eventId });
				break;
			case "resend": {
				const localEvent = sdkRoom.findEventById?.(eventId);
				const resend = localEvent && store.client.resendEvent
					? store.client.resendEvent(localEvent, sdkRoom)
					: (view.text ? store.client.sendMessage(roomId, { msgtype: "m.text", body: view.text }) : Promise.reject(new Error("nothing to resend")));
				resend.catch((error) => {
					console.error("flow: resend failed", error);
					flashNote("Resend failed: check your connection");
				});
				break;
			}
			case "failed-details": {
				const detail = button.closest(".message")?.querySelector(".send-failed-detail");
				if (detail) detail.hidden = !detail.hidden;
				break;
			}
		}
	};

	const onMessagesKeydown = (event) => {
		if (event.key !== "Enter" && event.key !== " ") return;
		const replyPreview = event.target.closest?.(".reply");
		if (!replyPreview?.dataset.replyTo) return;
		event.preventDefault();
		void jumpToMessage(replyPreview.dataset.replyTo);
	};

	const imageInfo = async (file) => {
		try {
			const url = URL.createObjectURL(file);
			const img = new Image();
			await new Promise((resolve, reject) => {
				img.onload = resolve;
				img.onerror = reject;
				img.src = url;
			});
			const info = { width: img.naturalWidth, height: img.naturalHeight };
			URL.revokeObjectURL(url);
			return info;
		} catch {
			return {};
		}
	};

	const uploadAndSend = async (file) => {
		const { content_uri: mxcUrl } = await store.client.uploadContent(file);
		const type = file.type || "";
		let msgtype = "m.file";
		const info = { size: file.size };
		if (type) info.mimetype = type;
		if (type.startsWith("image/")) {
			msgtype = "m.image";
			Object.assign(info, await imageInfo(file));
		} else if (type.startsWith("video/")) {
			msgtype = "m.video";
		} else if (type.startsWith("audio/")) {
			msgtype = "m.audio";
		}
		const content = { msgtype, body: file.name, url: mxcUrl, info };
		if (replyTarget) {
			content["m.relates_to"] = { "m.in_reply_to": { event_id: replyTarget.eventId } };
			replyTarget = null;
			renderComposerBar();
		}
		await store.client.sendMessage(roomId, content);
	};

	const onFilesSelected = async (event) => {
		const files = [...(event.target.files ?? [])];
		event.target.value = "";
		// Files over the Matrix limit belong to FLow Files: show the
		// deposit bar (expiry choice) instead of a doomed Matrix
		// upload. The Files server endpoint is not implemented yet,
		// so nothing is sent from this bar for now.
		const bigFiles = files.filter((file) => file.size > 256 * 1024 * 1024);
		const regularFiles = files.filter((file) => file.size <= 256 * 1024 * 1024);

		if (bigFiles.length > 0) {
			pendingBigFile = bigFiles[0];
			renderDepositText();
			if (depositBar) depositBar.hidden = false;
			if (bigFiles.length > 1) flashNote(`${bigFiles.length - 1} large file(s) skipped: FLow Files is not available yet`);
		}

		for (const file of regularFiles) {
			try {
				flashNote(`Uploading ${file.name}…`);
				await uploadAndSend(file);
			} catch (error) {
				console.error("flow: upload failed", error);
				flashNote(`Upload failed: ${file.name}`);
			}
		}
	};

	const onAttachClick = () => fileInput?.click();
	const onEmojiButtonClick = () => {
		if (!emojiButton || !composer) return;
		openEmojiPicker({
			anchor: emojiButton,
			onSelect: (emojiData) => {
				const char = emojiData.type === "custom" ? emojiData.fallback : emojiData.emoji;
				if (emojiData.type === "custom") pendingCustomEmojis.set(char, emojiData);
				const { start, end } = composerSelectionOffsets();
				const raw = composerRawText();
				setComposerText(`${raw.slice(0, start)}${char}${raw.slice(end)}`, start + char.length);
				composer.focus();
				restoreComposerCaret(start + char.length);
				autoresize();
			}
		});
	};
	const onSendClick = () => void submitComposer();
	const onDepositBarClick = (event) => {
		const chip = event.target.closest(".files-deposit-chip");

		if (chip) {
			depositExpiryDays = Number(chip.dataset.expiryDays) || 7;
			depositBar?.querySelectorAll(".files-deposit-chip").forEach((candidate) => candidate.classList.toggle("selected", candidate === chip));
			renderDepositText();
			return;
		}

		if (event.target.closest(".files-deposit-cancel")) {
			pendingBigFile = null;
			if (depositBar) depositBar.hidden = true;
		}
	};
	const onVisibilityChange = () => {
		if (!document.hidden) maybeSendReceipt();
	};

	const unsubscribe = store.subscribe((descriptor) => {
		if (disposed) return;
		if (descriptor.type === "timeline" && descriptor.roomId === roomId) {
			if (descriptor.removed) {
				removeRendered(descriptor.event.getId());
				return;
			}
			// Backwards pagination is inserted by paginateUpwards()
			// itself; live appends arrive here incrementally.
			if (descriptor.toStartOfTimeline) return;
			const view = messageView(descriptor.event);
			if (view && !rendered.some((candidate) => candidate.id === view.id)) appendLive(view);
		} else if (descriptor.type === "timeline-reset" && descriptor.roomId === roomId) {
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
		} else if (descriptor.type === "local-echo" && descriptor.roomId === roomId) {
			handleLocalEcho(descriptor);
		} else if (descriptor.type === "relations" && descriptor.roomId === roomId) {
			refreshReactions(descriptor);
		} else if (descriptor.type === "typing" && descriptor.roomId === roomId) {
			renderTypingBar();
		} else if (descriptor.type === "message" && descriptor.roomId === roomId && descriptor.eventId) {
			if (!replaceMessage(descriptor.eventId, descriptor.event) && descriptor.event) {
				// Decrypted after all (e.g. own encrypted echo that
				// was not renderable while encrypting), or an edit of a
				// not-yet-rendered message: insert it chronologically.
				const view = messageView(descriptor.event);
				if (view && !rendered.some((candidate) => candidate.id === view.id)) insertRendered(view);
			}
		} else if (descriptor.type === "members" && descriptor.roomId === roomId) {
			refreshMembers();
			renderTypingBar();
		} else if (descriptor.type === "user" && sdkRoom.getMember?.(descriptor.userId)) {
			refreshHeaderAndMembers();
		} else if (descriptor.type === "structure" && descriptor.roomId === roomId) {
			refreshHeaderAndMembers();
		}
	});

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

	const resizeObserver = typeof ResizeObserver === "function"
		? new ResizeObserver(() => {
			syncScrollAfterLayout();
		})
		: null;
	if (resizeObserver) {
		resizeObserver.observe(messages);
		resizeObserver.observe(content);
		if (actionbar) resizeObserver.observe(actionbar);
	}

	refreshHeader();
	renderInitial();
	refreshMembers();
	renderTypingBar();
	maybeSendReceipt();
	void fillIfShort();

	if (composer) {
		composer.disabled = false;
		composer.title = "";
		setComposerPlaceholder(defaultPlaceholder());
	}

	composerBar?.querySelector(".composer-bar-cancel")?.addEventListener("click", onComposerBarCancel);
	composer?.addEventListener("input", onComposerInput);
	composer?.addEventListener("keydown", onComposerKeydown);
	composer?.addEventListener("click", onComposerClick);
	composer?.addEventListener("paste", onComposerPaste);
	composer?.addEventListener("blur", onComposerBlur);
	attachButton?.addEventListener("click", onAttachClick);
	emojiButton?.addEventListener("click", onEmojiButtonClick);
	sendButton?.addEventListener("click", onSendClick);
	scrollToBottomButton?.addEventListener("click", onScrollToBottomClick);
	depositBar?.addEventListener("click", onDepositBarClick);
	decryptionBannerAction?.addEventListener("click", onDecryptionBannerUnlock);
	decryptionBannerDismiss?.addEventListener("click", onDecryptionBannerDismiss);
	fileInput?.addEventListener("change", onFilesSelected);
	messages.addEventListener("click", onMessagesClick);
	messages.addEventListener("keydown", onMessagesKeydown);
	messages.addEventListener("load", onMediaLoad, true);
	document.addEventListener("visibilitychange", onVisibilityChange);
	content.addEventListener("scroll", onScroll, { passive: true });
	content.addEventListener("scrollend", onScrollEnd, { passive: true });

	return () => {
		disposed = true;
		unsubscribe();
		stopTyping();
		closeSuggestions();
		clearTimeout(noteTimer);
		clearTimeout(programmaticTimer);
		resizeObserver?.disconnect();
		composerBar?.querySelector(".composer-bar-cancel")?.removeEventListener("click", onComposerBarCancel);
		composer?.removeEventListener("input", onComposerInput);
		composer?.removeEventListener("keydown", onComposerKeydown);
		composer?.removeEventListener("click", onComposerClick);
		composer?.removeEventListener("paste", onComposerPaste);
		composer?.removeEventListener("blur", onComposerBlur);
		attachButton?.removeEventListener("click", onAttachClick);
		emojiButton?.removeEventListener("click", onEmojiButtonClick);
		sendButton?.removeEventListener("click", onSendClick);
		scrollToBottomButton?.removeEventListener("click", onScrollToBottomClick);
		depositBar?.removeEventListener("click", onDepositBarClick);
		decryptionBannerAction?.removeEventListener("click", onDecryptionBannerUnlock);
		decryptionBannerDismiss?.removeEventListener("click", onDecryptionBannerDismiss);
		if (decryptionBanner) decryptionBanner.hidden = true;
		if (depositBar) depositBar.hidden = true;
		if (scrollToBottomButton) {
			scrollToBottomButton.hidden = true;
			scrollToBottomButton.classList.remove("has-count");
		}
		if (scrollToBottomLabel) scrollToBottomLabel.textContent = "";
		pendingBigFile = null;
		applyEditingHighlight(null);
		fileInput?.removeEventListener("change", onFilesSelected);
		messages.removeEventListener("click", onMessagesClick);
		messages.removeEventListener("keydown", onMessagesKeydown);
		messages.removeEventListener("load", onMediaLoad, true);
		document.removeEventListener("visibilitychange", onVisibilityChange);
		content.removeEventListener("scroll", onScroll);
		content.removeEventListener("scrollend", onScrollEnd);
		if (composerBar) {
			composerBar.hidden = true;
			delete composerBar.dataset.note;
		}
		if (editTarget && composer) {
			setComposerText("");
			autoresize();
		}
		if (typingBar) typingBar.hidden = true;
		header.innerHTML = "";
		messages.innerHTML = "";
		members.innerHTML = "";
		if (uiState.roomId === roomId) uiState.roomId = null;
	};
};
