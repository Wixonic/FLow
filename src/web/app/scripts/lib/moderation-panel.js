import { element } from "./element.js";
import { store, uiState } from "../matrix/store.js";
import { ModerationApi } from "./moderation-api.js";
import { localpartOf } from "../../../shared/identifiers.js";
import { formatRelativeTime as timeAgo } from "../../../shared/time.js";
import { moderationIcon, showToast } from "./moderation-notices.js";
import { activityText, joinWords, powerSummaryText, profileName, resolvedPhrase } from "./moderation-formatters.js";
import { renderResolveDialog } from "./moderation-resolve-dialog.js";

const eventTextFor = (room_id, event) => {
	const view = store.getMessageView?.(room_id, event.event_id);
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

export class ModerationPanel {
	static open(container, { roomId: room_id = null, spaceId: space_id = null, onChanged: on_changed, onClose: on_close } = {}) {
		const app = container?.closest?.(".flow-app") ?? container?.querySelector?.(".flow-app") ?? container ?? document.querySelector(".flow-app");
		const host = container?.matches?.(".room-container") ? container : (container?.querySelector?.(".room-container") ?? app?.querySelector?.(".room-container"));
		if (!host || !app) return;

		const previous_panel = host.querySelector(".moderation-panel");
		if (previous_panel) {
			previous_panel.__moderationCleanup?.();
			previous_panel.remove();
		}

		const api = ModerationApi.forClient(store.client);
		const is_space = Boolean(space_id);
		const ctx = {
			status: "open",
			counts: { open: 0, resolved: 0, dismissed: 0 },
			rooms: [],
			dossiers: [],
			selected_id: null,
			detail: null,
			show_history: false,
			loading: true,
			detail_loading: false,
			error: null,
			modal: null
		};

		const roomNameOf = (id) => {
			if (id === uiState.roomId) {
				const view = store.getRoomView(id);
				if (view?.name) return `#${view.name}`;
			}
			const from_space = ctx.rooms.find((room) => room.room_id === id);
			if (from_space?.room_name) return from_space.room_name.startsWith("#") ? from_space.room_name : `#${from_space.room_name}`;
			const view = store.getRoomView(id);
			if (view?.name) return `#${view.name}`;
			return "this room";
		};

		const panel = element("div", "moderation-panel");
		const head = element("header", "moderation-panel-head");
		const head_left = element("div", "moderation-head-left");
		const head_hash = element("span", "hash", is_space ? "" : "#");
		const head_name = element("span", "name", is_space ? (store.getSpace?.(space_id)?.name ?? "Space") : (store.getRoomView(room_id)?.name ?? localpartOf(room_id)));
		const head_sep = element("span", "sep", "/");
		const head_title = element("span", "title", "Moderation");
		head_left.append(head_hash, head_name, head_sep, head_title);
		const head_grow = element("span", "grow");
		const head_close = element("button", "moderation-icon-button");
		head_close.type = "button";
		head_close.setAttribute("aria-label", "Close moderation");
		head_close.setAttribute("tooltip", "Close");
		head_close.append(moderationIcon("x"));
		head.append(head_left, head_grow, head_close);

		const body = element("div", "moderation-panel-body");
		const queue = element("div", "moderation-queue");
		const tabs = element("div", "moderation-tabs");
		const list = element("div", "moderation-list");
		queue.append(tabs, list);
		const detail = element("div", "moderation-detail");
		const overlay_root = element("div", "moderation-overlay-root");
		body.append(queue, detail);
		panel.append(head, body, overlay_root);
		host.append(panel);


		const closePanel = () => {
			panel.__moderationCleanup?.();
			panel.remove();
			on_close?.();
		};

		const onKeyDown = (event) => {
			if (event.key !== "Escape" || !panel.isConnected) return;
			if (ctx.modal) {
				ctx.modal = null;
				overlay_root.replaceChildren();

				return;
			}
			closePanel();
		};
		document.addEventListener("keydown", onKeyDown);
		panel.__moderationCleanup = () => { document.removeEventListener("keydown", onKeyDown); };
		head_close.addEventListener("click", closePanel);

		const refreshOverview = () => {
			api.invalidate(is_space ? null : room_id);
			on_changed?.();
		};

		const notify = (message) => showToast(message);

		const currentSummary = () => ctx.dossiers.find((dossier) => dossier.dossier_id === ctx.selected_id) ?? null;

		let detail_request = 0;
		let list_request = 0;
		const loadDetail = async (summary) => {
			const request = ++detail_request;
			if (!summary) {
				ctx.detail = null;
				ctx.detail_loading = false;
				renderAll();
				return;
			}
			ctx.selected_id = summary.dossier_id;
			ctx.detail_loading = true;
			ctx.detail = null;
			ctx.show_history = false;
			renderAll();
			try {
				const detail_data = await api.fetchDossier(summary.room_id, summary.dossier_id);
				if (!panel.isConnected || request !== detail_request) return;
				ctx.detail = detail_data;
				ctx.detail_loading = false;
				renderAll();
			} catch (error) {
				if (!panel.isConnected || request !== detail_request) return;
				ctx.detail_loading = false;
				ctx.detail = null;
				ctx.error = error?.message || "Could not load this report.";
				renderAll();
			}
		};

		const loadList = async ({ status = ctx.status, selectId: select_id = null, preferFirst: prefer_first = true } = {}) => {
			const request = ++list_request;
			detail_request += 1;
			ctx.status = status;
			ctx.loading = true;
			ctx.error = null;
			ctx.detail = null;
			ctx.detail_loading = false;
			renderAll();

			try {
				const data = is_space
					? await api.listSpaceDossiers(space_id, status)
					: await api.listRoomDossiers(room_id, status);
				if (!panel.isConnected || request !== list_request) return;
				ctx.counts = data.counts ?? ctx.counts;
				ctx.rooms = data.rooms ?? [];
				ctx.dossiers = data.dossiers ?? [];
				ctx.loading = false;

				const target = ctx.dossiers.find((entry) => entry.dossier_id === select_id)
					?? (prefer_first ? ctx.dossiers[0] : null)
					?? null;
				if (target) {
					ctx.selected_id = target.dossier_id;
					renderAll();
					await loadDetail(target);
				} else {
					ctx.selected_id = null;
					renderAll();
				}
			} catch (error) {
				if (!panel.isConnected || request !== list_request) return;
				ctx.loading = false;
				ctx.error = error?.message || "Could not load moderation reports.";
				renderAll();
			}
		};

		const renderTabs = () => {
			tabs.replaceChildren();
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
			list.replaceChildren();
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
				const row = element("article", `moderation-row${summary.dossier_id === ctx.selected_id ? " selected" : ""}`);
				const top = element("div", "moderation-row-top");
				top.append(element("span", "moderation-row-name", profileName(summary.target, summary.target?.user_id)));
				top.append(element("span", "moderation-row-time", timeAgo(summary.updated_at)));
				const handle = element("div", "moderation-row-handle", summary.target?.user_id ?? "");
				const meta = element("div", "moderation-row-meta");
				if (is_space && summary.room_id) meta.append(element("span", null, roomNameOf(summary.room_id)));
				meta.append(element("span", null, summary.reason || "Reported"));
				meta.append(element("span", null, `${summary.report_count} report${summary.report_count === 1 ? "" : "s"}`));
				row.append(top, handle, meta);
				row.addEventListener("click", () => { void loadDetail(summary); });
				list.append(row);
			}
		};

		const actionButtons = (detail_data) => {
			const wrap = element("div", "moderation-detail-actions");
			if (detail_data.status === "open") {
				const dismiss = element("button", "moderation-link-button", "Dismiss");
				dismiss.type = "button";
				dismiss.addEventListener("click", async () => {
					if (dismiss.disabled) return;
					dismiss.disabled = true;
					try {
						await api.dismissDossier(detail_data.room_id, detail_data.dossier_id);
						refreshOverview();
						notify("Closed without action.");
						await loadList({ status: "dismissed", selectId: detail_data.dossier_id });
					} catch (error) {
						dismiss.disabled = false;
						notify(error?.message || "Could not dismiss this report.");
					}
				});
				const resolve = element("button", "moderation-button primary", "Resolve");
				resolve.type = "button";
				resolve.addEventListener("click", () => {
					const permissions = detail_data.permissions ?? {};
					const default_action = permissions.can_ban ? "ban" : permissions.can_kick ? "kick" : "redact";
					ctx.modal = { type: "resolve", detail: detail_data, action: default_action, reason: "", error: null, busy: false };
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
						await api.reopenDossier(detail_data.room_id, detail_data.dossier_id);
						refreshOverview();
						notify("Report reopened.");
						await loadList({ status: "open", selectId: detail_data.dossier_id });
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
			detail.replaceChildren();
			if (ctx.detail_loading) {
				detail.append(element("div", "moderation-empty", "Loading report…"));
				return;
			}
			const data = ctx.detail;
			if (!data) {
				if (ctx.error) detail.append(element("div", "moderation-empty", ctx.error));
				else detail.append(element("div", "moderation-empty", "Select a report to see details."));
				return;
			}

			const target_name = profileName(data.target, data.target?.user_id);
			const room_label = roomNameOf(data.room_id);
			const head_el = element("div", "moderation-detail-head");
			const who = element("div", "moderation-detail-who");
			const name_el = element("div", "moderation-detail-name");
			name_el.append(document.createTextNode(target_name));
			const status_plain = data.status === "open" && data.reopened ? "Reopened" : `${data.status.charAt(0).toUpperCase()}${data.status.slice(1)}`;
			name_el.append(element("span", `moderation-status ${data.status}`, status_plain));
			who.append(name_el, element("div", "moderation-detail-handle", data.target?.user_id ?? ""));
			const back = element("button", "moderation-link-button moderation-back", "Back");
			back.type = "button";
			back.addEventListener("click", () => {
				ctx.selected_id = null;
				ctx.detail = null;
				renderAll();
			});
			head_el.append(back, who, actionButtons(data));

			const note_lines = [];
			if (data.status === "resolved" && data.resolved) {
				const line = element("div", "moderation-note-line");
				line.append(moderationIcon("shield-check"));
				const text = element("span");
				const strong = element("b", null, resolvedPhrase(data.resolved.action, profileName(data.resolved.by)));
				text.append(strong, `, ${timeAgo(data.resolved.at)}`);
				line.append(text);
				note_lines.push(line);
			} else if (data.status === "dismissed" && data.dismissed) {
				const line = element("div", "moderation-note-line");
				line.append(moderationIcon("x"));
				const text = element("span");
				const strong = element("b", null, `Dismissed by ${profileName(data.dismissed.by)}`);
				text.append(strong, `, ${timeAgo(data.dismissed.at)}`);
				line.append(text);
				note_lines.push(line);
			}

			const power_line = is_space ? element("div", "moderation-power") : null;
			if (power_line) {
				const strong = element("b", null, powerSummaryText(data.permissions, room_label));
				power_line.append(strong);
			}

			const events_section = element("div", "moderation-section");
			const events_label = element("h4", "moderation-label");
			events_label.append(document.createTextNode("Reported messages "));
			events_label.append(element("span", null, String(data.events?.length ?? 0)));
			events_section.append(events_label);
			for (const event of data.events ?? []) {
				const item = element("div", "moderation-event");
				const content = eventTextFor(data.room_id, event);
				if (content.encrypted) {
					const encrypted = element("div", "moderation-event-text encrypted");
					encrypted.append(moderationIcon("lock-key-open"));
					encrypted.append(document.createTextNode("Encrypted message. It can only be read in the room on your device."));
					item.append(encrypted);
				} else {
					item.append(element("div", "moderation-event-text", content.text));
				}
				const reporters = (event.reporters ?? []).map((profile) => profileName(profile));
				const meta = element("div", "moderation-event-meta");
				const reason_text = (event.reasons ?? []).join(", ") || "Reported";
				meta.textContent = `${reason_text}, reported by ${joinWords(reporters) || "a member"}, ${event.report_count} report${event.report_count === 1 ? "" : "s"}`;
				item.append(meta);
				events_section.append(item);
			}

			const reports_section = element("div", "moderation-section");
			const reports_label = element("h4", "moderation-label");
			reports_label.append(document.createTextNode("Reports "));
			reports_label.append(element("span", null, String(data.reports?.length ?? 0)));
			reports_section.append(reports_label);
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
				reports_section.append(item);
			}

			const notes_section = element("div", "moderation-section");
			notes_section.append(element("h4", "moderation-label", "Internal notes"));
			const notes = data.notes ?? [];
			if (notes.length === 0) notes_section.append(element("div", "moderation-note-empty", "No internal notes."));
			for (const note of notes) {
				const item = element("div", "moderation-note");
				item.append(document.createTextNode(note.content));
				item.append(element("div", "meta", `${profileName(note.author)}, ${timeAgo(note.created_at)}`));
				notes_section.append(item);
			}
			const note_input_wrap = element("div", "moderation-note-input");
			const note_input = element("input");
			note_input.type = "text";
			note_input.placeholder = `Add a note only moderators of ${room_label} can see…`;
			note_input.autocomplete = "off";
			const note_save = element("button", null, "Save");
			note_save.type = "button";
			const saveNote = async () => {
				const text = note_input.value.trim();
				if (text === "" || note_save.disabled) return;
				note_save.disabled = true;
				try {
					await api.addDossierNote(data.room_id, data.dossier_id, text);
					note_input.value = "";
					refreshOverview();
					notify("Note saved.");
					if (panel.isConnected && ctx.selected_id === data.dossier_id) await loadDetail(currentSummary());
				} catch (error) {
					note_save.disabled = false;
					notify(error?.message || "Could not save this note.");
				}
			};
			note_save.addEventListener("click", () => { void saveNote(); });
			note_input.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); void saveNote(); } });
			note_input_wrap.append(note_input, note_save);
			notes_section.append(note_input_wrap);

			const history_toggle = element("div", "moderation-history-toggle");
			const history_button = element("button", "moderation-link-button", ctx.show_history ? "Hide history" : `History (${(data.activity ?? []).length})`);
			history_button.type = "button";
			history_button.addEventListener("click", () => {
				ctx.show_history = !ctx.show_history;
				renderDetail();

			});
			history_toggle.append(history_button);
			if (ctx.show_history) {
				const history = element("div", "moderation-history");
				for (const entry of data.activity ?? []) {
					const row = element("div", `moderation-history-row ${entry.type}`);
					row.append(element("span", "hd"), element("span", null, activityText(entry)));
					row.append(element("time", null, timeAgo(entry.created_at)));
					history.append(row);
				}
				history_toggle.append(history);
			}

			detail.append(head_el, ...note_lines, ...(power_line ? [power_line] : []), events_section, reports_section, notes_section, history_toggle);
		};

		const closeModal = () => {
			ctx.modal = null;
			overlay_root.replaceChildren();

		};

		const renderModal = () => {
			if (!ctx.modal) {
				overlay_root.replaceChildren();

				return;
			}
			const modal = ctx.modal;
			renderResolveDialog({
				modalState: modal, api, overlayRoot: overlay_root, roomNameOf,
				onClose: () => { closeModal(); renderDetail(); },
				onSuccess: async (message, dossier_id) => {
					if (ctx.modal === modal) closeModal();
					refreshOverview();
					notify(message);
					if (panel.isConnected) await loadList({ status: "resolved", selectId: dossier_id });
				},
				onError: () => { if (ctx.modal === modal) renderModal(); }
			});
		};

		const renderAll = () => {
			renderTabs();
			renderList();
			body.classList.toggle("has-detail", Boolean(ctx.selected_id || ctx.detail_loading));
			renderDetail();
			renderModal();

		};

		renderAll();
		void loadList({ status: "open" });
	}
}
