import { element } from "./element.js";
import { store } from "../matrix/store.js";
import { ModerationApi } from "./moderation-api.js";
import { localpartOf } from "../../../shared/identifiers.js";
import { moderationIcon, showToast } from "./moderation-notices.js";

const reportPreview = (room_id, event_id) => {
	const view = store.getMessageView?.(room_id, event_id);
	if (!view) return "Reported message";
	if (view.pending) return "Decrypting…";
	if (view.decryptionFailure) return "Encrypted message";
	if (view.redacted) return "Message removed";
	if (view.text && view.text.trim() !== "") return view.text.split("\n")[0];
	if (view.file?.name) return view.file.name;
	return "Reported message";
};

export class ReportDialog {
	static open({ roomId: room_id, eventId: event_id }) {
		const app = document.querySelector(".flow-app") ?? document.body;
		app.querySelector(".moderation-report-overlay")?.remove();
		const api = ModerationApi.forClient(store.client);
		const room_view = store.getRoomView(room_id);
		const room_name = `#${room_view?.name ?? localpartOf(room_id)}`;
		const self_name = store.getUserView(room_id, store.selfId)?.name ?? localpartOf(store.selfId);
		const sender_id = store.getMessageView?.(room_id, event_id)?.authorId ?? null;
		const sender_name = sender_id ? (store.getUserView(room_id, sender_id)?.name ?? localpartOf(sender_id)) : "this message";
		const reasons = ["Spam", "Harassment or abuse", "Illegal content", "Other"];

		const overlay = element("div", "moderation-overlay moderation-report-overlay");
		overlay.dataset.roomId = room_id;
		const modal = element("div", "moderation-modal");
		modal.setAttribute("role", "dialog");
		modal.setAttribute("aria-label", "Report message");

		const head = element("div", "moderation-modal-head");
		head.append(element("h3", null, "Report message"));
		const close = element("button", "moderation-modal-close");
		close.type = "button";
		close.setAttribute("aria-label", "Close");
		close.append(moderationIcon("x"));
		head.append(close);

		const sub = element("div", "moderation-modal-sub");
		sub.append(element("span", null, room_name), element("span", null, sender_name));

		const quote = element("div", "moderation-modal-quote", reportPreview(room_id, event_id));

		const fine = element("p", "moderation-modal-fine");
		const fine_strong = element("b", null, `Moderators of ${room_name} will see your name`);
		fine.append(fine_strong, ` (${self_name}) and this report. It stays private and is never posted in the room.`);

		let selected_reason = "Spam";
		const reason_label = element("div", "moderation-modal-label", "Reason");
		const options = element("div", "moderation-options");
		const reason_rows = [];
		for (const reason of reasons) {
			const row = element("label", "moderation-option");
			const input = element("input");
			input.type = "radio";
			input.name = "moderation-report-reason";
			input.checked = reason === selected_reason;
			const body = element("div", "body");
			const title = element("div", "t");
			title.append(element("b", null, reason));
			body.append(title);
			row.append(input, body);
			if (reason === selected_reason) row.classList.add("selected");
			row.addEventListener("click", () => {
				selected_reason = reason;
				for (const other of reason_rows) {
					other.row.classList.toggle("selected", other.reason === selected_reason);
					other.input.checked = other.reason === selected_reason;
				}
			});
			reason_rows.push({ reason, row, input });
			options.append(row);
		}

		const note_line = element("div", "moderation-modal-line moderation-modal-note");
		const note_input = element("input");
		note_input.type = "text";
		note_input.placeholder = "Add a note for moderators (optional)";
		note_input.autocomplete = "off";
		note_line.append(note_input);

		const error_line = element("p", "moderation-modal-fine");
		error_line.hidden = true;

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
			error_line.hidden = true;
			try {
				await api.reportMessage(room_id, event_id, {
					reason: selected_reason,
					...(note_input.value.trim() !== "" ? { note: note_input.value.trim() } : {})
				});
				api.invalidate(room_id);
				closeDialog();
				showToast(`Report sent. Only moderators of ${room_name} can see your name.`);
			} catch (error) {
				error_line.textContent = error?.message || "Could not send the report.";
				error_line.hidden = false;
				submit.disabled = false;
				submit.textContent = "Submit report";
			}
		});

		modal.append(head, sub, quote, fine, reason_label, options, note_line, error_line, foot);
		overlay.append(modal);
		app.append(overlay);

	}
}
