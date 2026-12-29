import { element } from "./element.js";
import { store } from "../matrix/store.js";
import { ModerationApi } from "./moderation-api.js";
import { applyIcon } from "./icon.js";
import { ModerationPanel } from "./moderation-panel.js";
import { ReportDialog } from "./report-dialog.js";

const localCanModerate = (room_id, user_id = store.selfId) => {
	const room = store.getRoom?.(room_id);
	if (!room || !user_id) return false;

	let power = 0;
	try {
		const member = room.getMember?.(user_id);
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
	const redact_level = numberOr(levels.events?.["m.room.redaction"], numberOr(levels.redact, 50));
	const kick_level = numberOr(levels.kick, 50);
	const ban_level = numberOr(levels.ban, 50);
	return power >= redact_level || power >= kick_level || power >= ban_level;
};

// ---- Header buttons ------------------------------------------------------

const updateShieldButton = async (button, has_open) => {
	if (!button.isConnected && button.dataset.keepAlive !== "true") return;
	button.classList.toggle("warning", has_open);
	button.classList.toggle("clear", !has_open);
	button.setAttribute("aria-label", has_open ? "Moderation: open reports" : "Moderation: nothing to review");
	button.setAttribute("tooltip", has_open ? "Moderation: open reports" : "Moderation: nothing to review");
	await applyIcon(button, has_open ? "shield-warning" : "shield-check");
};

export const decorateRoomModerationRow = (row, client, room_id) => {
	if (!localCanModerate(room_id)) return;
	void ModerationApi.forClient(client).roomOverview(room_id).then((overview) => {
		const open_count = Number(overview?.counts?.open ?? 0);
		if (open_count <= 0 || !row.isConnected || row.querySelector(".moderation-room-warning")) return;
		const warning = element("span", "moderation-room-warning");
		warning.setAttribute("tooltip", "Moderation: open reports");
		warning.setAttribute("aria-label", "Moderation: open reports");
		row.classList.add("has-moderation");
		row.insertBefore(warning, row.querySelector(".settings"));
		void applyIcon(warning, "shield-warning");
	}).catch(() => {
		// No access or FLow API unavailable: no warning marker in the room list.
	});
};

export const createRoomModerationButton = (client, room_id) => {
	if (!localCanModerate(room_id)) return null;

	const button = element("button", "moderation-header-button clear");
	button.type = "button";
	button.dataset.roomModeration = room_id;
	button.setAttribute("aria-label", "Moderation");
	button.setAttribute("tooltip", "Moderation");

	void applyIcon(button, "shield-check");

	const refresh = async ({ force = false } = {}) => {
		try {
			const overview = await ModerationApi.forClient(client).roomOverview(room_id, { force });
			if (button.isConnected) await updateShieldButton(button, Number(overview?.counts?.open ?? 0) > 0);
		} catch {
			// No moderation access or FLow API unavailable: leave the button in its calm state.
		}
	};

	void refresh();

	button.addEventListener("click", () => {
		const app = button.closest(".flow-app") ?? document.querySelector(".flow-app");
		if (!app) return;
		ModerationPanel.open(app, {
			roomId: room_id,
			onChanged: () => { void refresh({ force: true }); },
			onClose: () => { void refresh({ force: true }); }
		});
	});

	return button;
};

export const createSpaceModerationButton = (client, space_id) => {
	const space = store.getSpace?.(space_id);
	if (!space || space.virtual) return null;
	const child_room_ids = space.sections.flatMap((section) => section.rooms);
	if (!child_room_ids.some((room_id) => localCanModerate(room_id))) return null;

	const button = element("button", "space-moderation-button clear");
	button.type = "button";
	button.setAttribute("aria-label", "Moderation");
	button.setAttribute("tooltip", "Moderation");

	void applyIcon(button, "shield-check");

	const refresh = async ({ force = false } = {}) => {
		try {
			const overview = await ModerationApi.forClient(client).spaceOverview(space_id, { force });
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
		ModerationPanel.open(app, {
			spaceId: space_id,
			onChanged: () => { void refresh({ force: true }); },
			onClose: () => { void refresh({ force: true }); }
		});
	});

	return button;
};

export { closeModerationPanel } from "./moderation-panel.js";
export const openModerationPanel = (container, options) => ModerationPanel.open(container, options);
export const openReportDialog = (options) => ReportDialog.open(options);
export const invalidateModerationCache = (room_id) => ModerationApi.forClient(store.client).invalidate(room_id);
