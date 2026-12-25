import { openEmojiPicker } from "../../../../scripts/lib/emoji-picker.js";
import { markdownToMatrixContent } from "../../../../scripts/lib/formatting.js";
import { getIcon } from "../../../../scripts/lib/icon.js";
import { createRoomModerationButton, openReportDialog } from "../../../../scripts/lib/moderation.js";
import { setRoomsToggleIcon, syncDrawerBackdrop } from "../../../../scripts/lib/drawers.js";
import { getFlowProfiles } from "../../../../scripts/lib/flow-profile.js";
import { openProfilePopover } from "../../../../scripts/lib/profile-popover.js";
import { BACKWARD, hasEarlierHistory, hasRoomCreateEvent, messageView, oldestTimeline, timelineChainEvents, timelineMessageViews } from "../../../../scripts/matrix/mapping.js";
import { store, uiState } from "../../../../scripts/matrix/store.js";

import { buildReactionPills, renderMessage } from "./message.js";
import { avatarFallback, userAvatar } from "./user.js";
import { element } from "../../../../scripts/lib/element.js";

const INITIAL_WINDOW = 100;
const PAGE_SIZE = 50;
const GROUP_WINDOW_MS = 5 * 60_000;
const PAGINATION_THRESHOLD_PX = 160;
const PIN_BOTTOM_RELEASE_PX = 36;
const PIN_BOTTOM_SNAP_PX = 8;
const SHORT_ROOM_MAX_PAGES = 6;

const isGroupedWith = (previous, message) => previous !== null
	&& previous.authorId === message.authorId
	&& message.timestamp - previous.timestamp < GROUP_WINDOW_MS
	&& !message.replyToId;

const roomIcon = (room) => {
	const icon = element("span", "room-icon");
	if (room.kind === "dm") {
		icon.append(userAvatar(store.getUserView(room.id, room.peer)));
	} else if (room.avatarUrl) {
		const avatar = element("span", "avatar");
		avatar.append(avatarFallback({ id: room.id, name: room.name, avatarUrl: room.avatarUrl }));
		icon.append(avatar);
	} else if (room.bridged) {
		icon.classList.add("bridged");
		getIcon("discord").then((svg) => { icon.innerHTML = svg; });
	} else {
		getIcon(room.encrypted ? "lock-key-open" : "hash").then((svg) => { icon.innerHTML = svg; });
	}
	return icon;
};

const renderHeader = (header, room) => {
	header.innerHTML = "";
	header.append(roomIcon(room), element("div", "name", room.name));

	if (room.topic) {
		header.append(element("div", "separator", "•"), element("div", "topic", room.topic));
	}

	// No member count in the header: the count lives in the members
	// panel title only (see renderMembers). The members button shows
	// in drawer modes only (see room-container.css) and toggles the
	// members panel, mutually exclusive with the rooms drawer.
	const membersButton = element("button", "header-members-button");
	membersButton.type = "button";
	membersButton.setAttribute("tooltip", "Members");
	membersButton.setAttribute("aria-label", "Members");
	getIcon("user-list").then((svg) => { membersButton.innerHTML = svg; });
	membersButton.addEventListener("click", () => {
		const root = header.closest(".room-container");
		const panel = root?.querySelector(".members");
		if (!panel) return;
		const open = panel.classList.toggle("open");
		if (open) {
			root.querySelector(".rooms")?.classList.remove("open");
			setRoomsToggleIcon(root, false);
		}
		syncDrawerBackdrop(root);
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
	membersHead.append(element("div", "members-title", `${joinedCount} member${joinedCount === 1 ? "" : "s"} • ${onlineCount} online`));
	const closeButton = element("button", "members-close");
	closeButton.type = "button";
	closeButton.setAttribute("tooltip", "Close members");
	closeButton.setAttribute("aria-label", "Close members");
	getIcon("arrow-line-right").then((svg) => { closeButton.innerHTML = svg; });
	membersHead.append(closeButton);
	members.append(membersHead);

	for (const member of views) {
		const invited = member.membership === "invite";
		const row = element("div", `member${member.presence === "offline" || invited ? " offline" : ""}`);
		row.setAttribute("tooltip", `${member.id}${member.ghost ? " (Discord ghost)" : ""}${invited ? " (invited)" : ""}`);

		const nameElement = element("span", "name", member.name);
		nameElement.dataset.userId = member.id;
		row.append(userAvatar(member), nameElement);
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

	const authorFor = (message) => store.getUserView(roomId, message.authorId);

	const replyFor = (message) => {
		if (!message.replyToId) return null;
		const parent = store.getMessageView(roomId, message.replyToId);
		if (!parent || parent.pending) return null;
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
			grouped: isGroupedWith(previous, message),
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

		const views = timelineMessageViews(timelineChainEvents(sdkRoom)).slice(-INITIAL_WINDOW);
		let previous = null;
		for (const view of views) {
			const node = nodeFor(view, previous);
			messages.append(node);
			nodeById.set(view.id, node);
			rendered.push(view);
			previous = view;
		}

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

	const appendLive = (message) => {
		const isOwn = message.authorId === selfId;
		const shouldStick = pinned || isOwn;
		const node = nodeFor(message, rendered[rendered.length - 1] ?? null);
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
	};

	const removeRendered = (eventId) => {
		const index = rendered.findIndex((candidate) => candidate.id === eventId);
		if (index < 0) return;
		rendered.splice(index, 1);
		nodeById.get(eventId)?.remove();
		nodeById.delete(eventId);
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
			return;
		}
		rendered[index] = view;
		const replacement = nodeFor(view, rendered[index - 1] ?? null);
		const node = nodeById.get(previousId);
		if (node) node.replaceWith(replacement);
		nodeById.delete(previousId);
		nodeById.set(view.id, replacement);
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
			const node = nodeFor(view, previous);
			messages.insertBefore(node, insertBeforeNode);
			nodeById.set(view.id, node);
			previous = view;
		}
		// The previously-first message was rendered ungrouped; if it
		// now groups with the chunk's last message, swap its node
		// (grouped rendering hides its avatar/header).
		const oldFirst = rendered[0];
		if (oldFirst && isGroupedWith(chunk[chunk.length - 1], oldFirst)) {
			const replacement = nodeFor(oldFirst, chunk[chunk.length - 1]);
			nodeById.get(oldFirst.id)?.replaceWith(replacement);
			nodeById.set(oldFirst.id, replacement);
		}
		rendered = [...chunk, ...rendered];
	};

	const replaceMessage = (eventId, eventHint) => {
		const index = rendered.findIndex((candidate) => candidate.id === eventId);
		if (index < 0) return false;
		const event = eventHint ?? sdkRoom.findEventById?.(eventId);
		const view = event ? messageView(event) : null;
		if (!view) return false;
		rendered[index] = view;
		const replacement = nodeFor(view, rendered[index - 1] ?? null);
		nodeById.get(eventId)?.replaceWith(replacement);
		nodeById.set(eventId, replacement);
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
		const renderedIds = new Set(rendered.map((view) => view.id));
		const candidates = timelineMessageViews(timelineChainEvents(sdkRoom))
			.filter((view) => !renderedIds.has(view.id));
		// Only the chunk adjacent to what is on screen (plus any
		// fetched-but-unrendered older events ahead of it), capped.
		const firstRenderedId = rendered[0]?.id;
		const all = timelineMessageViews(timelineChainEvents(sdkRoom));
		const firstIndex = firstRenderedId ? all.findIndex((view) => view.id === firstRenderedId) : all.length;
		const chunk = (firstIndex >= 0 ? all.slice(0, firstIndex) : candidates).slice(-PAGE_SIZE)
			.filter((view) => !renderedIds.has(view.id));
		prependChunk(chunk);
		ensureHistoryStart();
		if (pinned) setScrollTopProgrammatic(content.scrollHeight - content.clientHeight);
		else restoreScrollAnchor(anchor);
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
	};

	const onScrollToBottomClick = () => {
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
		const signature = [view.name, view.topic ?? "", view.encrypted ? 1 : 0, view.kind, view.avatarUrl ?? "", view.peer ? (store.getUserView(roomId, view.peer)?.presence ?? "") : ""].join("|");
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
	const attachButton = container.querySelector(".attach");
	const emojiButton = container.querySelector(".emoji-button");
	const fileInput = container.querySelector(".file-input");
	const sendButton = container.querySelector(".send-button");
	const depositBar = container.querySelector(".files-deposit-bar");
	const depositText = depositBar?.querySelector(".files-deposit-text");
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

	const defaultPlaceholder = () => (room.kind === "dm" ? `Message ${room.name}` : `Message #${room.name}`);

	const renderComposerBar = () => {
		if (!composerBar) return;
		if (composer) composer.placeholder = editTarget ? "Edit message" : defaultPlaceholder();
		if (composerBarIcon) composerBarIcon.hidden = composerBar.dataset.note ? true : !replyTarget;
		if (composerBar.dataset.note) composerBarText.textContent = composerBar.dataset.note;
		else if (editTarget) composerBarText.textContent = "Editing message";
		else if (replyTarget) composerBarText.textContent = `Replying to ${replyTarget.authorName} • ${replyTarget.text}`;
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
			composer.value = "";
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

	const submitComposer = async () => {
		const text = composer?.value.trim() ?? "";
		if (!text || sending || !store.client) return;
		sending = true;
		stopTyping();

		// Build the content from the current modes, then clear the
		// composer optimistically (the local echo shows the message
		// right away); restore everything if the send fails.
		const failedEditTarget = editTarget;
		const failedReplyTarget = replyTarget;
		const baseContent = markdownToMatrixContent(text, pendingCustomEmojis);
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
		if (composer) composer.value = "";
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
				composer.value = text;
				autoresize();
			}
			renderComposerBar();
			flashNote("Failed to send message");
		} finally {
			sending = false;
		}
	};

	const onComposerInput = () => {
		autoresize();
		if (!store.client || disposed) return;
		if (composer?.value.trim()) {
			if (!typingSent || Date.now() - lastTypingAt > 2500) {
				typingSent = true;
				lastTypingAt = Date.now();
				store.client.sendTyping(roomId, true, 4000).catch(() => { typingSent = false; });
			}
		} else {
			stopTyping();
		}
	};

	const onComposerKeydown = (event) => {
		if (event.key === "Enter" && !event.shiftKey) {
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
		const permalinkUser = contentLink?.href?.match(/^https:\/\/matrix\.to\/#\/(@[\w.-]+:[\w.-]+)\/?$/);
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
					?? store.getMembers(roomId).find((member) => member.id.replace(/^@/, "").split(":")[0] === localpart)?.id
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
					composer.value = view.text;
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

	const onMembersClick = (event) => {
		if (!event.target.closest(".members-close")) return;
		members.classList.remove("open");
		syncDrawerBackdrop(container);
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
				const start = composer.selectionStart ?? composer.value.length;
				const end = composer.selectionEnd ?? composer.value.length;
				composer.value = composer.value.slice(0, start) + char + composer.value.slice(end);
				composer.selectionStart = composer.selectionEnd = start + char.length;
				composer.focus();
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
			renderInitial({ atBottom: pinned });
			void fillIfShort();
		} else if (descriptor.type === "local-echo" && descriptor.roomId === roomId) {
			handleLocalEcho(descriptor);
		} else if (descriptor.type === "relations" && descriptor.roomId === roomId) {
			refreshReactions(descriptor);
		} else if (descriptor.type === "typing" && descriptor.roomId === roomId) {
			renderTypingBar();
		} else if (descriptor.type === "message" && descriptor.roomId === roomId && descriptor.eventId) {
			if (!replaceMessage(descriptor.eventId, descriptor.event) && descriptor.event) {
				// Decrypted after all (e.g. own encrypted echo that
				// was not renderable while encrypting): append it.
				const view = messageView(descriptor.event);
				if (view && !rendered.some((candidate) => candidate.id === view.id)) appendLive(view);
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
		composer.placeholder = defaultPlaceholder();
	}

	composerBar?.querySelector(".composer-bar-cancel")?.addEventListener("click", onComposerBarCancel);
	composer?.addEventListener("input", onComposerInput);
	composer?.addEventListener("keydown", onComposerKeydown);
	composer?.addEventListener("blur", stopTyping);
	attachButton?.addEventListener("click", onAttachClick);
	emojiButton?.addEventListener("click", onEmojiButtonClick);
	sendButton?.addEventListener("click", onSendClick);
	scrollToBottomButton?.addEventListener("click", onScrollToBottomClick);
	depositBar?.addEventListener("click", onDepositBarClick);
	fileInput?.addEventListener("change", onFilesSelected);
	messages.addEventListener("click", onMessagesClick);
	messages.addEventListener("keydown", onMessagesKeydown);
	messages.addEventListener("load", onMediaLoad, true);
	members.addEventListener("click", onMembersClick);
	document.addEventListener("visibilitychange", onVisibilityChange);
	content.addEventListener("scroll", onScroll, { passive: true });
	content.addEventListener("scrollend", onScrollEnd, { passive: true });

	return () => {
		disposed = true;
		unsubscribe();
		stopTyping();
		clearTimeout(noteTimer);
		clearTimeout(programmaticTimer);
		resizeObserver?.disconnect();
		composerBar?.querySelector(".composer-bar-cancel")?.removeEventListener("click", onComposerBarCancel);
		composer?.removeEventListener("input", onComposerInput);
		composer?.removeEventListener("keydown", onComposerKeydown);
		composer?.removeEventListener("blur", stopTyping);
		attachButton?.removeEventListener("click", onAttachClick);
		emojiButton?.removeEventListener("click", onEmojiButtonClick);
		sendButton?.removeEventListener("click", onSendClick);
		scrollToBottomButton?.removeEventListener("click", onScrollToBottomClick);
		depositBar?.removeEventListener("click", onDepositBarClick);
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
		members.removeEventListener("click", onMembersClick);
		document.removeEventListener("visibilitychange", onVisibilityChange);
		content.removeEventListener("scroll", onScroll);
		content.removeEventListener("scrollend", onScrollEnd);
		if (composerBar) {
			composerBar.hidden = true;
			delete composerBar.dataset.note;
		}
		if (editTarget && composer) {
			composer.value = "";
			autoresize();
		}
		if (typingBar) typingBar.hidden = true;
		header.innerHTML = "";
		messages.innerHTML = "";
		members.innerHTML = "";
		if (uiState.roomId === roomId) uiState.roomId = null;
	};
};
