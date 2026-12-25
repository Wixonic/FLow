// Moderation workspace (per-room queue and aggregated space view).
// Backed by the FLow homeserver moderation API and standard Matrix
// actions executed by the server on the moderator's behalf.

import { getIcon } from "./icon.js";
import { store, uiState } from "../matrix/store.js";
import { element } from "./element.js";

const enc = encodeURIComponent;

const localpartOf = (userId = "") => String(userId).replace(/^@/, "").split(":")[0] ?? "";

const iconSlot = (name, className = "ic") => `<span class="${className}" data-mod-icon="${name}"></span>`;

const hydrateIcons = (root) => {
	for (const slot of root.querySelectorAll("[data-mod-icon]")) {
		if (slot.dataset.loaded === "true") continue;
		const name = slot.dataset.modIcon;
		slot.dataset.loaded = "true";
		void getIcon(name).then((svg) => {
			if (slot.isConnected) slot.innerHTML = svg;
		});
	}
};

const timeAgo = (timestamp) => {
	const diff = Math.max(0, Date.now() - Number(timestamp));
	if (diff < 60_000) return "just now";
	if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
	if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
	return `${Math.floor(diff / 86_400_000)}d ago`;
};

const profileName = (profile, fallbackUserId = "") => {
	if (profile?.display_name && String(profile.display_name).trim() !== "") return String(profile.display_name);
	return localpartOf(profile?.user_id ?? fallbackUserId) || "Unknown";
};

const joinWords = (items) => {
	if (items.length < 2) return items.join("");
	if (items.length === 2) return `${items[0]} and ${items[1]}`;
	return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
};

const actionLabel = (action, eventCount = 1) => {
	if (action === "redact") return `Remove message${eventCount > 1 ? "s" : ""}`;
	if (action === "kick") return "Kick member";
	return "Ban member";
};

const resolvedPhrase = (action, actorName) => {
	if (action === "redact") return `Messages removed by ${actorName}`;
	if (action === "kick") return `Kicked by ${actorName}`;
	return `Banned by ${actorName}`;
};

const resolveToast = (action, targetName, roomName) => {
	if (action === "redact") return `Reported messages removed in ${roomName}.`;
	if (action === "kick") return `${targetName} was kicked from ${roomName}.`;
	return `${targetName} was banned from ${roomName}.`;
};

const activityText = (entry) => {
	const actorName = entry.actor ? profileName(entry.actor) : "A moderator";
	if (entry.type === "report") return `${actorName} reported this for ${String(entry.detail?.reason ?? "a rule").toLowerCase()}`;
	if (entry.type === "reopened") return entry.detail?.report_id ? `Reopened by a new report from ${actorName}` : `Reopened by ${actorName}`;
	if (entry.type === "resolved") return resolvedPhrase(entry.detail?.action, actorName);
	if (entry.type === "dismissed") return `Dismissed by ${actorName}`;
	if (entry.type === "note") return `Note added by ${actorName}`;
	return `${actorName} updated this report`;
};

const powerSummaryText = (permissions, roomName) => {
	const canDo = { redact: "remove messages", kick: "kick members", ban: "ban members" };
	const doing = { redact: "removing messages", kick: "kicking members", ban: "banning members" };
	const allowed = [];
	const denied = [];
	if (permissions?.can_redact) allowed.push("redact"); else denied.push("redact");
	if (permissions?.can_kick) allowed.push("kick"); else denied.push("kick");
	if (permissions?.can_ban) allowed.push("ban"); else denied.push("ban");

	if (allowed.length === 0) return `You don't have permission to act in ${roomName}.`;
	if (denied.length === 0) return `In ${roomName} you can remove messages, kick and ban members.`;
	return `In ${roomName} you can ${joinWords(allowed.map((key) => canDo[key]))}. ${joinWords(denied.map((key) => doing[key])).replace(/^./, (c) => c.toUpperCase())} ${denied.length === 1 ? "requires" : "require"} higher permissions in this room.`;
};

// ---- API -----------------------------------------------------------------

const apiRequest = async (client, method, path, body) => {
	const token = client?.getAccessToken?.();
	const baseUrl = client?.baseUrl ?? client?.getHomeserverUrl?.();
	if (!token || !baseUrl) throw new Error("Not signed in.");

	const response = await fetch(new URL(path, baseUrl), {
		method,
		headers: {
			authorization: `Bearer ${token}`,
			...(body !== undefined ? { "content-type": "application/json" } : {})
		},
		...(body !== undefined ? { body: JSON.stringify(body) } : {})
	});

	let data = null;
	try {
		data = await response.json();
	} catch {
		data = null;
	}

	if (!response.ok) {
		const error = new Error(data?.error || `Request failed (${response.status}).`);
		error.status = response.status;
		error.errcode = data?.errcode;
		throw error;
	}

	return data ?? {};
};

const roomOverviewCache = new Map();
const spaceOverviewCache = new Map();

export const invalidateModerationCache = (roomId = null) => {
	if (roomId) {
		roomOverviewCache.delete(roomId);
		for (const [key, value] of spaceOverviewCache) {
			if (!value?.rooms || value.rooms.some((room) => room.room_id === roomId)) spaceOverviewCache.delete(key);
		}
	} else {
		roomOverviewCache.clear();
		spaceOverviewCache.clear();
	}
};

const fetchRoomOverview = async (client, roomId, { force = false } = {}) => {
	if (!force && roomOverviewCache.has(roomId)) return await roomOverviewCache.get(roomId);
	const promise = apiRequest(client, "GET", `/_flow/v1/rooms/${enc(roomId)}/moderation`);
	roomOverviewCache.set(roomId, promise);
	try {
		return await promise;
	} catch (error) {
		roomOverviewCache.delete(roomId);
		throw error;
	}
};

const fetchSpaceOverview = async (client, spaceId, { force = false } = {}) => {
	if (!force && spaceOverviewCache.has(spaceId)) return await spaceOverviewCache.get(spaceId);
	const promise = apiRequest(client, "GET", `/_flow/v1/spaces/${enc(spaceId)}/moderation`);
	spaceOverviewCache.set(spaceId, promise);
	try {
		return await promise;
	} catch (error) {
		spaceOverviewCache.delete(spaceId);
		throw error;
	}
};

const reportMessage = (client, roomId, eventId, body) =>
	apiRequest(client, "POST", `/_matrix/client/v3/rooms/${enc(roomId)}/report/${enc(eventId)}`, body);

const listRoomDossiers = (client, roomId, status) =>
	apiRequest(client, "GET", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers?status=${enc(status)}`);

const listSpaceDossiers = (client, spaceId, status) =>
	apiRequest(client, "GET", `/_flow/v1/spaces/${enc(spaceId)}/moderation/dossiers?status=${enc(status)}`);

const fetchDossier = (client, roomId, dossierId) =>
	apiRequest(client, "GET", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(dossierId)}`);

const resolveDossier = (client, roomId, dossierId, body) =>
	apiRequest(client, "POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(dossierId)}/resolve`, body);

const dismissDossier = (client, roomId, dossierId) =>
	apiRequest(client, "POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(dossierId)}/dismiss`, {});

const reopenDossier = (client, roomId, dossierId) =>
	apiRequest(client, "POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(dossierId)}/reopen`, {});

const addDossierNote = (client, roomId, dossierId, text) =>
	apiRequest(client, "POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(dossierId)}/notes`, { text });

// ---- Toasts --------------------------------------------------------------

const showToast = (message) => {
	const app = document.querySelector(".flow-app") ?? document.body;
	app.querySelector(".moderation-toast")?.remove();
	const toast = element("div", "moderation-toast");
	const text = element("span", null, message);
	const close = element("button", "close");
	close.type = "button";
	close.setAttribute("aria-label", "Close");
	close.innerHTML = iconSlot("x");
	hydrateIcons(close);
	close.addEventListener("click", () => toast.remove());
	toast.append(text, close);
	app.append(toast);
	setTimeout(() => toast.remove(), 5500);
};

// ---- Permissions ---------------------------------------------------------

const localCanModerate = (roomId, userId = store.selfId) => {
	const room = store.getRoom?.(roomId);
	if (!room || !userId) return false;

	let power = 0;
	try {
		const member = room.getMember?.(userId);
		power = typeof member?.powerLevel === "number" ? member.powerLevel : 0;
	} catch {
		power = 0;
	}

	let levels = {};
	try {
		levels = room.currentState?.getStateEvents?.("m.room.power_levels", "")?.getContent?.() ?? {};
	} catch {
		levels = {};
	}

	const numberOr = (value, fallback) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
	const redactLevel = numberOr(levels.events?.["m.room.redaction"], numberOr(levels.redact, 50));
	const kickLevel = numberOr(levels.kick, 50);
	const banLevel = numberOr(levels.ban, 50);
	return power >= redactLevel || power >= kickLevel || power >= banLevel;
};

// ---- Header buttons ------------------------------------------------------

const updateShieldButton = async (button, hasOpen) => {
	if (!button.isConnected && button.dataset.keepAlive !== "true") return;
	button.classList.toggle("warning", hasOpen);
	button.classList.toggle("clear", !hasOpen);
	button.setAttribute("aria-label", hasOpen ? "Moderation: open reports" : "Moderation: nothing to review");
	button.setAttribute("tooltip", hasOpen ? "Moderation: open reports" : "Moderation: nothing to review");
	const svg = await getIcon(hasOpen ? "shield-warning" : "shield-check");
	if (button.isConnected) button.innerHTML = svg;
};

export const decorateRoomModerationRow = (row, client, roomId) => {
	if (!localCanModerate(roomId)) return;
	void fetchRoomOverview(client, roomId).then((overview) => {
		const openCount = Number(overview?.counts?.open ?? 0);
		if (openCount <= 0 || !row.isConnected || row.querySelector(".moderation-room-warning")) return;
		const warning = element("span", "moderation-room-warning");
		warning.setAttribute("tooltip", "Moderation: open reports");
		warning.setAttribute("aria-label", "Moderation: open reports");
		row.classList.add("has-moderation");
		row.insertBefore(warning, row.querySelector(".settings"));
		void getIcon("shield-warning").then((svg) => { if (warning.isConnected) warning.innerHTML = svg; });
	}).catch(() => {
		// No access or FLow API unavailable: no warning marker in the room list.
	});
};

export const createRoomModerationButton = (client, roomId) => {
	if (!localCanModerate(roomId)) return null;

	const button = element("button", "moderation-header-button clear");
	button.type = "button";
	button.dataset.roomModeration = roomId;
	button.setAttribute("aria-label", "Moderation");
	button.setAttribute("tooltip", "Moderation");

	void getIcon("shield-check").then((svg) => { if (button.isConnected) button.innerHTML = svg; });

	const refresh = async ({ force = false } = {}) => {
		try {
			const overview = await fetchRoomOverview(client, roomId, { force });
			if (button.isConnected) await updateShieldButton(button, Number(overview?.counts?.open ?? 0) > 0);
		} catch {
			// No moderation access or FLow API unavailable: leave the button in its calm state.
		}
	};

	void refresh();

	button.addEventListener("click", () => {
		const app = button.closest(".flow-app") ?? document.querySelector(".flow-app");
		if (!app) return;
		openModerationPanel(app, {
			roomId,
			onChanged: () => { void refresh({ force: true }); },
			onClose: () => { void refresh({ force: true }); }
		});
	});

	return button;
};

export const createSpaceModerationButton = (client, spaceId) => {
	const space = store.getSpace?.(spaceId);
	if (!space || space.virtual) return null;
	const childRoomIds = space.sections.flatMap((section) => section.rooms);
	if (!childRoomIds.some((roomId) => localCanModerate(roomId))) return null;

	const button = element("button", "space-moderation-button clear");
	button.type = "button";
	button.setAttribute("aria-label", "Moderation");
	button.setAttribute("tooltip", "Moderation");

	void getIcon("shield-check").then((svg) => { if (button.isConnected) button.innerHTML = svg; });

	const refresh = async ({ force = false } = {}) => {
		try {
			const overview = await fetchSpaceOverview(client, spaceId, { force });
			if (button.isConnected) await updateShieldButton(button, Number(overview?.counts?.open ?? 0) > 0);
		} catch {
			// Ignore: the button stays in its calm state.
		}
	};

	void refresh();

	button.addEventListener("click", (event) => {
		event.stopPropagation();
		const app = button.closest(".flow-app") ?? document.querySelector(".flow-app");
		if (!app) return;
		openModerationPanel(app, {
			spaceId,
			onChanged: () => { void refresh({ force: true }); },
			onClose: () => { void refresh({ force: true }); }
		});
	});

	return button;
};

// ---- Report dialog -------------------------------------------------------

const reportPreview = (roomId, eventId) => {
	const view = store.getMessageView?.(roomId, eventId);
	if (!view) return "Reported message";
	if (view.pending) return "Decrypting…";
	if (view.decryptionFailure) return "Encrypted message";
	if (view.redacted) return "Message removed";
	if (view.text && view.text.trim() !== "") return view.text.split("\n")[0];
	if (view.file?.name) return view.file.name;
	return "Reported message";
};

export const openReportDialog = ({ roomId, eventId }) => {
	const app = document.querySelector(".flow-app") ?? document.body;
	app.querySelector(".moderation-report-overlay")?.remove();
	const client = store.client;
	const roomView = store.getRoomView(roomId);
	const roomName = `#${roomView?.name ?? localpartOf(roomId)}`;
	const selfName = store.getUserView(roomId, store.selfId)?.name ?? localpartOf(store.selfId);
	const senderId = store.getMessageView?.(roomId, eventId)?.authorId ?? null;
	const senderName = senderId ? (store.getUserView(roomId, senderId)?.name ?? localpartOf(senderId)) : "this message";
	const reasons = ["Spam", "Harassment or abuse", "Illegal content", "Other"];

	const overlay = element("div", "moderation-overlay moderation-report-overlay");
	overlay.dataset.roomId = roomId;
	const modal = element("div", "moderation-modal");
	modal.setAttribute("role", "dialog");
	modal.setAttribute("aria-label", "Report message");

	const head = element("div", "moderation-modal-head");
	head.append(element("h3", null, "Report message"));
	const close = element("button", "moderation-modal-close");
	close.type = "button";
	close.setAttribute("aria-label", "Close");
	close.innerHTML = iconSlot("x");
	head.append(close);

	const sub = element("div", "moderation-modal-sub");
	sub.append(element("span", null, roomName), element("span", null, senderName));

	const quote = element("div", "moderation-modal-quote", reportPreview(roomId, eventId));

	const fine = element("p", "moderation-modal-fine");
	const fineStrong = element("b", null, `Moderators of ${roomName} will see your name`);
	fine.append(fineStrong, ` (${selfName}) and this report. It stays private and is never posted in the room.`);

	let selectedReason = "Spam";
	const reasonLabel = element("div", "moderation-modal-label", "Reason");
	const options = element("div", "moderation-options");
	const reasonRows = [];
	for (const reason of reasons) {
		const row = element("label", "moderation-option");
		const input = element("input");
		input.type = "radio";
		input.name = "moderation-report-reason";
		input.checked = reason === selectedReason;
		const body = element("div", "body");
		const title = element("div", "t");
		title.append(element("b", null, reason));
		body.append(title);
		row.append(input, body);
		if (reason === selectedReason) row.classList.add("selected");
		row.addEventListener("click", () => {
			selectedReason = reason;
			for (const other of reasonRows) {
				other.row.classList.toggle("selected", other.reason === selectedReason);
				other.input.checked = other.reason === selectedReason;
			}
		});
		reasonRows.push({ reason, row, input });
		options.append(row);
	}

	const noteLine = element("div", "moderation-modal-line");
	noteLine.style.marginTop = "12px";
	const noteInput = element("input");
	noteInput.type = "text";
	noteInput.placeholder = "Add a note for moderators (optional)";
	noteInput.autocomplete = "off";
	noteLine.append(noteInput);

	const errorLine = element("p", "moderation-modal-fine");
	errorLine.hidden = true;

	const foot = element("div", "moderation-modal-foot");
	const hint = element("span", "hint", "Stays visible until a moderator acts.");
	const grow = element("span", "grow");
	const cancel = element("button", "moderation-link-button", "Cancel");
	cancel.type = "button";
	const submit = element("button", "moderation-button primary", "Submit report");
	submit.type = "button";
	foot.append(hint, grow, cancel, submit);

	const closeDialog = () => overlay.remove();
	close.addEventListener("click", closeDialog);
	cancel.addEventListener("click", closeDialog);
	overlay.addEventListener("click", (event) => { if (event.target === overlay) closeDialog(); });

	submit.addEventListener("click", async () => {
		if (submit.disabled) return;
		submit.disabled = true;
		submit.textContent = "Sending…";
		errorLine.hidden = true;
		try {
			await reportMessage(client, roomId, eventId, {
				reason: selectedReason,
				...(noteInput.value.trim() !== "" ? { note: noteInput.value.trim() } : {})
			});
			invalidateModerationCache(roomId);
			closeDialog();
			showToast(`Report sent. Only moderators of ${roomName} can see your name.`);
		} catch (error) {
			errorLine.textContent = error?.message || "Could not send the report.";
			errorLine.hidden = false;
			submit.disabled = false;
			submit.textContent = "Submit report";
		}
	});

	modal.append(head, sub, quote, fine, reasonLabel, options, noteLine, errorLine, foot);
	overlay.append(modal);
	app.append(overlay);
	hydrateIcons(overlay);
};

// ---- Moderation panel ----------------------------------------------------

const eventTextFor = (roomId, event) => {
	const view = store.getMessageView?.(roomId, event.event_id);
	if (event.encrypted) {
		if (view && !view.pending && !view.decryptionFailure && !view.redacted && view.text) return { text: view.text };
		return { encrypted: true };
	}
	if (view) {
		if (view.redacted) return { text: "Message removed" };
		if (view.text && view.text.trim() !== "") return { text: view.text };
		if (view.file?.name) return { text: view.file.name };
	}
	return { text: "Reported message" };
};

export const closeModerationPanel = (container) => {
	const root = container?.querySelector?.(".room-container") ?? container;
	const panel = root?.querySelector?.(".moderation-panel");
	if (!panel) return;
	panel.__moderationCleanup?.();
	panel.remove();
};

export const openModerationPanel = (container, { roomId = null, spaceId = null, onChanged, onClose } = {}) => {
	const app = container?.closest?.(".flow-app") ?? container?.querySelector?.(".flow-app") ?? container ?? document.querySelector(".flow-app");
	const host = container?.matches?.(".room-container") ? container : (container?.querySelector?.(".room-container") ?? app?.querySelector?.(".room-container"));
	if (!host || !app) return;

	const previousPanel = host.querySelector(".moderation-panel");
	if (previousPanel) {
		previousPanel.__moderationCleanup?.();
		previousPanel.remove();
	}

	const client = store.client;
	const isSpace = Boolean(spaceId);
	const ctx = {
		status: "open",
		counts: { open: 0, resolved: 0, dismissed: 0 },
		rooms: [],
		dossiers: [],
		selectedId: null,
		selectedRoomId: null,
		detail: null,
		showHistory: false,
		loading: true,
		detailLoading: false,
		error: null,
		modal: null
	};

	const roomNameOf = (id) => {
		if (id === uiState.roomId) {
			const view = store.getRoomView(id);
			if (view?.name) return `#${view.name}`;
		}
		const fromSpace = ctx.rooms.find((room) => room.room_id === id);
		if (fromSpace?.room_name) return fromSpace.room_name.startsWith("#") ? fromSpace.room_name : `#${fromSpace.room_name}`;
		const view = store.getRoomView(id);
		if (view?.name) return `#${view.name}`;
		return "this room";
	};

	const panel = element("div", "moderation-panel");
	const head = element("header", "moderation-panel-head");
	const headLeft = element("div");
	headLeft.style.display = "flex";
	headLeft.style.alignItems = "baseline";
	headLeft.style.gap = "8px";
	headLeft.style.minWidth = "0";
	const headHash = element("span", "hash", isSpace ? "" : "#");
	const headName = element("span", "name", isSpace ? (store.getSpace?.(spaceId)?.name ?? "Space") : (store.getRoomView(roomId)?.name ?? localpartOf(roomId)));
	const headSep = element("span", "sep", "/");
	const headTitle = element("span", "title", "Moderation");
	headLeft.append(headHash, headName, headSep, headTitle);
	const headGrow = element("span", "grow");
	const headClose = element("button", "moderation-icon-button");
	headClose.type = "button";
	headClose.setAttribute("aria-label", "Close moderation");
	headClose.setAttribute("tooltip", "Close");
	headClose.innerHTML = iconSlot("x");
	head.append(headLeft, headGrow, headClose);

	const body = element("div", "moderation-panel-body");
	const queue = element("div", "moderation-queue");
	const tabs = element("div", "moderation-tabs");
	const list = element("div", "moderation-list");
	queue.append(tabs, list);
	const detail = element("div", "moderation-detail");
	const overlayRoot = element("div");
	body.append(queue, detail);
	panel.append(head, body, overlayRoot);
	host.append(panel);
	hydrateIcons(panel);

	const closePanel = () => {
		panel.__moderationCleanup?.();
		panel.remove();
		onClose?.();
	};

	const onKeyDown = (event) => {
		if (event.key !== "Escape" || !panel.isConnected) return;
		if (ctx.modal) {
			ctx.modal = null;
			overlayRoot.innerHTML = "";
			overlayRoot.style.position = "";
			return;
		}
		closePanel();
	};
	document.addEventListener("keydown", onKeyDown);
	panel.__moderationCleanup = () => { document.removeEventListener("keydown", onKeyDown); };
	headClose.addEventListener("click", closePanel);

	const refreshOverview = () => {
		invalidateModerationCache(isSpace ? null : roomId);
		onChanged?.();
	};

	const notify = (message) => showToast(message);

	const currentSummary = () => ctx.dossiers.find((dossier) => dossier.dossier_id === ctx.selectedId) ?? null;

	const loadDetail = async (summary) => {
		if (!summary) {
			ctx.detail = null;
			ctx.detailLoading = false;
			renderAll();
			return;
		}
		ctx.selectedId = summary.dossier_id;
		ctx.selectedRoomId = summary.room_id;
		ctx.detailLoading = true;
		ctx.detail = null;
		ctx.showHistory = false;
		renderAll();
		try {
			const detailData = await fetchDossier(client, summary.room_id, summary.dossier_id);
			if (!panel.isConnected || ctx.selectedId !== summary.dossier_id) return;
			ctx.detail = detailData;
			ctx.detailLoading = false;
			renderAll();
		} catch (error) {
			if (!panel.isConnected) return;
			ctx.detailLoading = false;
			ctx.detail = null;
			ctx.error = error?.message || "Could not load this report.";
			renderAll();
		}
	};

	const loadList = async ({ status = ctx.status, selectId = null, preferFirst = true } = {}) => {
		ctx.status = status;
		ctx.loading = true;
		ctx.error = null;
		ctx.detail = null;
		ctx.detailLoading = false;
		renderAll();

		try {
			const data = isSpace
				? await listSpaceDossiers(client, spaceId, status)
				: await listRoomDossiers(client, roomId, status);
			if (!panel.isConnected) return;
			ctx.counts = data.counts ?? ctx.counts;
			ctx.rooms = data.rooms ?? [];
			ctx.dossiers = data.dossiers ?? [];
			ctx.loading = false;

			const target = ctx.dossiers.find((entry) => entry.dossier_id === selectId)
				?? (preferFirst ? ctx.dossiers[0] : null)
				?? null;
			if (target) {
				ctx.selectedId = target.dossier_id;
				ctx.selectedRoomId = target.room_id;
				renderAll();
				await loadDetail(target);
			} else {
				ctx.selectedId = null;
				ctx.selectedRoomId = null;
				renderAll();
			}
		} catch (error) {
			if (!panel.isConnected) return;
			ctx.loading = false;
			ctx.error = error?.message || "Could not load moderation reports.";
			renderAll();
		}
	};

	const renderTabs = () => {
		tabs.innerHTML = "";
		for (const status of ["open", "resolved", "dismissed"]) {
			const button = element("button", `moderation-tab${ctx.status === status ? " active" : ""}`);
			button.type = "button";
			button.dataset.status = status;
			button.append(document.createTextNode(`${status.charAt(0).toUpperCase()}${status.slice(1)} `));
			button.append(element("span", "n", String(ctx.counts?.[status] ?? 0)));
			button.addEventListener("click", () => { void loadList({ status }); });
			tabs.append(button);
		}
	};

	const renderList = () => {
		list.innerHTML = "";
		if (ctx.loading) {
			list.append(element("div", "moderation-empty", "Loading reports…"));
			return;
		}
		if (ctx.error && ctx.dossiers.length === 0) {
			list.append(element("div", "moderation-empty", ctx.error));
			return;
		}
		if (ctx.dossiers.length === 0) {
			const empty = element("div", "moderation-empty");
			empty.append(element("b", null, `No ${ctx.status} reports`));
			empty.append(ctx.status === "open" ? "New reports will appear here." : ctx.status === "resolved" ? "Resolved reports will appear here." : "Reports closed without action will appear here.");
			list.append(empty);
			return;
		}
		for (const summary of ctx.dossiers) {
			const row = element("article", `moderation-row${summary.dossier_id === ctx.selectedId ? " selected" : ""}`);
			const top = element("div", "moderation-row-top");
			top.append(element("span", "moderation-row-name", profileName(summary.target, summary.target?.user_id)));
			top.append(element("span", "moderation-row-time", timeAgo(summary.updated_at)));
			const handle = element("div", "moderation-row-handle", summary.target?.user_id ?? "");
			const meta = element("div", "moderation-row-meta");
			if (isSpace && summary.room_id) meta.append(element("span", null, roomNameOf(summary.room_id)));
			meta.append(element("span", null, summary.reason || "Reported"));
			meta.append(element("span", null, `${summary.report_count} report${summary.report_count === 1 ? "" : "s"}`));
			row.append(top, handle, meta);
			row.addEventListener("click", () => { void loadDetail(summary); });
			list.append(row);
		}
	};

	const actionButtons = (detailData) => {
		const wrap = element("div", "moderation-detail-actions");
		if (detailData.status === "open") {
			const dismiss = element("button", "moderation-link-button", "Dismiss");
			dismiss.type = "button";
			dismiss.addEventListener("click", async () => {
				if (dismiss.disabled) return;
				dismiss.disabled = true;
				try {
					await dismissDossier(client, detailData.room_id, detailData.dossier_id);
					refreshOverview();
					notify("Closed without action.");
					await loadList({ status: "dismissed", selectId: detailData.dossier_id });
				} catch (error) {
					dismiss.disabled = false;
					notify(error?.message || "Could not dismiss this report.");
				}
			});
			const resolve = element("button", "moderation-button primary", "Resolve");
			resolve.type = "button";
			resolve.addEventListener("click", () => {
				const permissions = detailData.permissions ?? {};
				const defaultAction = permissions.can_ban ? "ban" : permissions.can_kick ? "kick" : "redact";
				ctx.modal = { type: "resolve", detail: detailData, action: defaultAction, reason: "", error: null, busy: false };
				renderModal();
			});
			wrap.append(dismiss, resolve);
		} else {
			const reopen = element("button", "moderation-link-button", "Reopen");
			reopen.type = "button";
			reopen.addEventListener("click", async () => {
				if (reopen.disabled) return;
				reopen.disabled = true;
				try {
					await reopenDossier(client, detailData.room_id, detailData.dossier_id);
					refreshOverview();
					notify("Report reopened.");
					await loadList({ status: "open", selectId: detailData.dossier_id });
				} catch (error) {
					reopen.disabled = false;
					notify(error?.message || "Could not reopen this report.");
				}
			});
			wrap.append(reopen);
		}
		return wrap;
	};

	const renderDetail = () => {
		detail.innerHTML = "";
		if (ctx.detailLoading) {
			detail.append(element("div", "moderation-empty", "Loading report…"));
			return;
		}
		const data = ctx.detail;
		if (!data) {
			if (ctx.error) detail.append(element("div", "moderation-empty", ctx.error));
			else detail.append(element("div", "moderation-empty", "Select a report to see details."));
			return;
		}

		const targetName = profileName(data.target, data.target?.user_id);
		const roomLabel = roomNameOf(data.room_id);
		const headEl = element("div", "moderation-detail-head");
		const who = element("div", "moderation-detail-who");
		const nameEl = element("div", "moderation-detail-name");
		nameEl.append(document.createTextNode(targetName));
		const statusPlain = data.status === "open" && data.reopened ? "Reopened" : `${data.status.charAt(0).toUpperCase()}${data.status.slice(1)}`;
		nameEl.append(element("span", `moderation-status ${data.status}`, statusPlain));
		who.append(nameEl, element("div", "moderation-detail-handle", data.target?.user_id ?? ""));
		const back = element("button", "moderation-link-button moderation-back", "Back");
		back.type = "button";
		back.addEventListener("click", () => {
			ctx.selectedId = null;
			ctx.detail = null;
			renderAll();
		});
		headEl.append(back, who, actionButtons(data));

		const noteLines = [];
		if (data.status === "resolved" && data.resolved) {
			const line = element("div", "moderation-note-line");
			line.innerHTML = iconSlot("shield-check");
			const text = element("span");
			const strong = element("b", null, resolvedPhrase(data.resolved.action, profileName(data.resolved.by)));
			text.append(strong, `, ${timeAgo(data.resolved.at)}`);
			line.append(text);
			noteLines.push(line);
		} else if (data.status === "dismissed" && data.dismissed) {
			const line = element("div", "moderation-note-line");
			line.innerHTML = iconSlot("x");
			const text = element("span");
			const strong = element("b", null, `Dismissed by ${profileName(data.dismissed.by)}`);
			text.append(strong, `, ${timeAgo(data.dismissed.at)}`);
			line.append(text);
			noteLines.push(line);
		}

		const powerLine = isSpace ? element("div", "moderation-power") : null;
		if (powerLine) {
			const strong = element("b", null, powerSummaryText(data.permissions, roomLabel));
			powerLine.append(strong);
		}

		const eventsSection = element("div", "moderation-section");
		const eventsLabel = element("h4", "moderation-label");
		eventsLabel.append(document.createTextNode("Reported messages "));
		eventsLabel.append(element("span", null, String(data.events?.length ?? 0)));
		eventsSection.append(eventsLabel);
		for (const event of data.events ?? []) {
			const item = element("div", "moderation-event");
			const content = eventTextFor(data.room_id, event);
			if (content.encrypted) {
				const encrypted = element("div", "moderation-event-text encrypted");
				encrypted.innerHTML = iconSlot("lock-key-open");
				encrypted.append(document.createTextNode("Encrypted message. It can only be read in the room on your device."));
				item.append(encrypted);
			} else {
				item.append(element("div", "moderation-event-text", content.text));
			}
			const reporters = (event.reporters ?? []).map((profile) => profileName(profile));
			const meta = element("div", "moderation-event-meta");
			const reasonText = (event.reasons ?? []).join(", ") || "Reported";
			meta.textContent = `${reasonText}, reported by ${joinWords(reporters) || "a member"}, ${event.report_count} report${event.report_count === 1 ? "" : "s"}`;
			item.append(meta);
			eventsSection.append(item);
		}

		const reportsSection = element("div", "moderation-section");
		const reportsLabel = element("h4", "moderation-label");
		reportsLabel.append(document.createTextNode("Reports "));
		reportsLabel.append(element("span", null, String(data.reports?.length ?? 0)));
		reportsSection.append(reportsLabel);
		for (const report of data.reports ?? []) {
			const item = element("div", "moderation-report");
			const top = element("div", "moderation-report-top");
			top.append(element("b", null, profileName(report.reporter, report.reporter?.user_id)));
			top.append(element("span", "handle", report.reporter?.user_id ?? ""));
			const time = element("time", null, timeAgo(report.created_at));
			top.append(time);
			item.append(top);
			item.append(element("div", "moderation-report-text", report.reason || "Reported"));
			if (report.note) item.append(element("div", "moderation-report-note", report.note));
			reportsSection.append(item);
		}

		const notesSection = element("div", "moderation-section");
		notesSection.append(element("h4", "moderation-label", "Internal notes"));
		const notes = data.notes ?? [];
		if (notes.length === 0) notesSection.append(element("div", "moderation-note-empty", "No internal notes."));
		for (const note of notes) {
			const item = element("div", "moderation-note");
			item.append(document.createTextNode(note.content));
			item.append(element("div", "meta", `${profileName(note.author)}, ${timeAgo(note.created_at)}`));
			notesSection.append(item);
		}
		const noteInputWrap = element("div", "moderation-note-input");
		const noteInput = element("input");
		noteInput.type = "text";
		noteInput.placeholder = `Add a note only moderators of ${roomLabel} can see…`;
		noteInput.autocomplete = "off";
		const noteSave = element("button", null, "Save");
		noteSave.type = "button";
		const saveNote = async () => {
			const text = noteInput.value.trim();
			if (text === "" || noteSave.disabled) return;
			noteSave.disabled = true;
			try {
				await addDossierNote(client, data.room_id, data.dossier_id, text);
				noteInput.value = "";
				refreshOverview();
				notify("Note saved.");
				await loadDetail(currentSummary() ?? { room_id: data.room_id, dossier_id: data.dossier_id });
			} catch (error) {
				noteSave.disabled = false;
				notify(error?.message || "Could not save this note.");
			}
		};
		noteSave.addEventListener("click", () => { void saveNote(); });
		noteInput.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); void saveNote(); } });
		noteInputWrap.append(noteInput, noteSave);
		notesSection.append(noteInputWrap);

		const historyToggle = element("div", "moderation-history-toggle");
		const historyButton = element("button", "moderation-link-button", ctx.showHistory ? "Hide history" : `History (${(data.activity ?? []).length})`);
		historyButton.type = "button";
		historyButton.addEventListener("click", () => {
			ctx.showHistory = !ctx.showHistory;
			renderDetail();
			hydrateIcons(detail);
		});
		historyToggle.append(historyButton);
		if (ctx.showHistory) {
			const history = element("div", "moderation-history");
			for (const entry of data.activity ?? []) {
				const row = element("div", `moderation-history-row ${entry.type}`);
				row.append(element("span", "hd"), element("span", null, activityText(entry)));
				row.append(element("time", null, timeAgo(entry.created_at)));
				history.append(row);
			}
			historyToggle.append(history);
		}

		detail.append(headEl, ...noteLines, ...(powerLine ? [powerLine] : []), eventsSection, reportsSection, notesSection, historyToggle);
	};

	const closeModal = () => {
		ctx.modal = null;
		overlayRoot.innerHTML = "";
		overlayRoot.style.position = "";
	};

	const renderResolveModal = () => {
		const modalState = ctx.modal;
		if (!modalState || modalState.type !== "resolve") return;
		const data = modalState.detail;
		const permissions = data.permissions ?? {};
		const targetName = profileName(data.target, data.target?.user_id);
		const roomLabel = roomNameOf(data.room_id);
		const allowed = { redact: Boolean(permissions.can_redact), kick: Boolean(permissions.can_kick), ban: Boolean(permissions.can_ban) };
		if (!allowed[modalState.action]) {
			modalState.action = allowed.ban ? "ban" : allowed.kick ? "kick" : "redact";
		}

		const overlay = element("div", "moderation-overlay moderation-resolve-overlay");
		const modal = element("div", "moderation-modal");
		modal.setAttribute("role", "dialog");
		modal.setAttribute("aria-label", "Resolve report");

		const headBox = element("div", "moderation-modal-head");
		headBox.append(element("h3", null, `Resolve ${targetName}`));
		const close = element("button", "moderation-modal-close");
		close.type = "button";
		close.setAttribute("aria-label", "Close");
		close.innerHTML = iconSlot("x");
		headBox.append(close);

		const sub = element("div", "moderation-modal-sub");
		sub.append(element("span", null, roomLabel), element("span", null, data.target?.user_id ?? ""));

		const actionLabelEl = element("div", "moderation-modal-label", "Action");
		const options = element("div", "moderation-options");
		const definitions = [
			{
				key: "redact",
				label: actionLabel("redact", data.events?.length ?? 1),
				desc: `Remove the reported message${(data.events?.length ?? 1) > 1 ? "s" : ""} from the room.`
			},
			{
				key: "kick",
				label: "Kick member",
				desc: `Remove ${targetName} from ${roomLabel}. They can rejoin if the room allows it.`
			},
			{
				key: "ban",
				label: "Ban member",
				desc: `Block ${targetName} from ${roomLabel}. They will not be able to rejoin.`
			}
		];
		const optionRefs = [];
		const confirm = element("button", "moderation-button primary", actionLabel(modalState.action, data.events?.length ?? 1));
		confirm.type = "button";

		const syncSelection = () => {
			for (const ref of optionRefs) {
				const selected = ref.key === modalState.action;
				ref.row.classList.toggle("selected", selected);
				ref.input.checked = selected;
			}
			confirm.textContent = actionLabel(modalState.action, data.events?.length ?? 1);
			confirm.classList.toggle("danger", modalState.action === "ban");
			confirm.classList.toggle("primary", modalState.action !== "ban");
		};

		for (const definition of definitions) {
			const ok = allowed[definition.key];
			const row = element("label", `moderation-option${modalState.action === definition.key ? " selected" : ""}${ok ? "" : " disabled"}`);
			const input = element("input");
			input.type = "radio";
			input.name = "moderation-resolve-action";
			input.checked = modalState.action === definition.key;
			input.disabled = !ok;
			const body = element("div", "body");
			const title = element("div", "t");
			title.append(element("b", null, definition.label));
			body.append(title, element("div", "d", definition.desc));
			if (!ok) body.append(element("div", "req", `You don't have permission to do this in ${roomLabel}.`));
			row.append(input, body);
			if (ok) row.addEventListener("click", () => {
				modalState.action = definition.key;
				syncSelection();
			});
			optionRefs.push({ key: definition.key, row, input });
			options.append(row);
		}

		const reasonLine = element("div", "moderation-modal-line");
		reasonLine.style.marginTop = "12px";
		const reasonInput = element("input");
		reasonInput.type = "text";
		reasonInput.placeholder = "Reason (optional)";
		reasonInput.value = modalState.reason ?? "";
		reasonInput.autocomplete = "off";
		reasonInput.addEventListener("input", () => { modalState.reason = reasonInput.value; });
		reasonLine.append(reasonInput);

		const errorLine = element("p", "moderation-modal-fine");
		errorLine.hidden = true;
		if (modalState.error) {
			errorLine.textContent = typeof modalState.error === "string" ? modalState.error : modalState.error?.message || "Could not resolve this report.";
			errorLine.hidden = false;
		}

		const foot = element("div", "moderation-modal-foot");
		const selfName = store.getUserView(data.room_id, store.selfId)?.name ?? localpartOf(store.selfId);
		const hint = element("span", "hint", `Acting as ${selfName}`);
		const grow = element("span", "grow");
		const cancel = element("button", "moderation-link-button", "Cancel");
		cancel.type = "button";
		foot.append(hint, grow, cancel, confirm);

		const closeResolve = () => {
			closeModal();
			renderDetail();
			hydrateIcons(detail);
		};
		close.addEventListener("click", closeResolve);
		cancel.addEventListener("click", closeResolve);
		overlay.addEventListener("click", (event) => { if (event.target === overlay) closeResolve(); });

		confirm.addEventListener("click", async () => {
			if (confirm.disabled) return;
			confirm.disabled = true;
			confirm.textContent = "Applying…";
			modalState.error = null;
			try {
				const reason = reasonInput.value.trim();
				await resolveDossier(client, data.room_id, data.dossier_id, {
					action: modalState.action,
					...(reason !== "" ? { reason } : {})
				});
				const appliedAction = modalState.action;
				closeModal();
				refreshOverview();
				notify(resolveToast(appliedAction, targetName, roomLabel));
				await loadList({ status: "resolved", selectId: data.dossier_id });
			} catch (error) {
				modalState.error = error;
				modalState.reason = reasonInput.value;
				renderModal();
			}
		});

		syncSelection();
		modal.append(headBox, sub, actionLabelEl, options, reasonLine, errorLine, foot);
		overlay.append(modal);
		overlayRoot.replaceChildren(overlay);
		overlayRoot.style.position = "absolute";
		overlayRoot.style.inset = "0";
		hydrateIcons(overlayRoot);
	};

	const renderModal = () => {
		if (!ctx.modal) {
			overlayRoot.innerHTML = "";
			overlayRoot.style.position = "";
			return;
		}
		if (ctx.modal.type === "resolve") renderResolveModal();
	};

	const renderAll = () => {
		renderTabs();
		renderList();
		body.classList.toggle("has-detail", Boolean(ctx.selectedId || ctx.detailLoading));
		renderDetail();
		renderModal();
		hydrateIcons(panel);
	};

	renderAll();
	void loadList({ status: "open" });
};
