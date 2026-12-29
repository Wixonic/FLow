import { element } from "./element.js";
import { store } from "../matrix/store.js";
import { localpartOf } from "../../../shared/identifiers.js";
import { moderationIcon } from "./moderation-notices.js";
import { actionLabel, profileName, resolveToast } from "./moderation-formatters.js";

export const renderResolveDialog = ({ modalState: modal_state, api, overlayRoot: overlay_root, roomNameOf: room_name_of, onClose: on_close, onSuccess: on_success, onError: on_error }) => {
	const data = modal_state.detail;
	const permissions = data.permissions ?? {};
	const target_name = profileName(data.target, data.target?.user_id);
	const room_label = room_name_of(data.room_id);
	const allowed = { redact: Boolean(permissions.can_redact), kick: Boolean(permissions.can_kick), ban: Boolean(permissions.can_ban) };
	if (!allowed[modal_state.action]) {
		modal_state.action = allowed.ban ? "ban" : allowed.kick ? "kick" : "redact";
	}

	const overlay = element("div", "moderation-overlay moderation-resolve-overlay");
	const modal = element("div", "moderation-modal");
	modal.setAttribute("role", "dialog");
	modal.setAttribute("aria-label", "Resolve report");

	const head_box = element("div", "moderation-modal-head");
	head_box.append(element("h3", null, `Resolve ${target_name}`));
	const close = element("button", "moderation-modal-close");
	close.type = "button";
	close.setAttribute("aria-label", "Close");
	close.append(moderationIcon("x"));
	head_box.append(close);

	const sub = element("div", "moderation-modal-sub");
	sub.append(element("span", null, room_label), element("span", null, data.target?.user_id ?? ""));

	const action_label_el = element("div", "moderation-modal-label", "Action");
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
			desc: `Remove ${target_name} from ${room_label}. They can rejoin if the room allows it.`
		},
		{
			key: "ban",
			label: "Ban member",
			desc: `Block ${target_name} from ${room_label}. They will not be able to rejoin.`
		}
	];
	const option_refs = [];
	const confirm = element("button", "moderation-button primary", actionLabel(modal_state.action, data.events?.length ?? 1));
	confirm.type = "button";

	const syncSelection = () => {
		for (const ref of option_refs) {
			const selected = ref.key === modal_state.action;
			ref.row.classList.toggle("selected", selected);
			ref.input.checked = selected;
		}
		confirm.textContent = actionLabel(modal_state.action, data.events?.length ?? 1);
		confirm.classList.toggle("danger", modal_state.action === "ban");
		confirm.classList.toggle("primary", modal_state.action !== "ban");
	};

	for (const definition of definitions) {
		const ok = allowed[definition.key];
		const row = element("label", `moderation-option${modal_state.action === definition.key ? " selected" : ""}${ok ? "" : " disabled"}`);
		const input = element("input");
		input.type = "radio";
		input.name = "moderation-resolve-action";
		input.checked = modal_state.action === definition.key;
		input.disabled = !ok;
		const body = element("div", "body");
		const title = element("div", "t");
		title.append(element("b", null, definition.label));
		body.append(title, element("div", "d", definition.desc));
		if (!ok) body.append(element("div", "req", `You don't have permission to do this in ${room_label}.`));
		row.append(input, body);
		if (ok) row.addEventListener("click", () => {
			modal_state.action = definition.key;
			syncSelection();
		});
		option_refs.push({ key: definition.key, row, input });
		options.append(row);
	}

	const reason_line = element("div", "moderation-modal-line moderation-modal-note");
	const reason_input = element("input");
	reason_input.type = "text";
	reason_input.placeholder = "Reason (optional)";
	reason_input.value = modal_state.reason ?? "";
	reason_input.autocomplete = "off";
	reason_input.addEventListener("input", () => { modal_state.reason = reason_input.value; });
	reason_line.append(reason_input);

	const error_line = element("p", "moderation-modal-fine");
	error_line.hidden = true;
	if (modal_state.error) {
		error_line.textContent = typeof modal_state.error === "string" ? modal_state.error : modal_state.error?.message || "Could not resolve this report.";
		error_line.hidden = false;
	}

	const foot = element("div", "moderation-modal-foot");
	const self_name = store.getUserView(data.room_id, store.selfId)?.name ?? localpartOf(store.selfId);
	const hint = element("span", "hint", `Acting as ${self_name}`);
	const grow = element("span", "grow");
	const cancel = element("button", "moderation-link-button", "Cancel");
	cancel.type = "button";
	foot.append(hint, grow, cancel, confirm);

	close.addEventListener("click", on_close);
	cancel.addEventListener("click", on_close);
	overlay.addEventListener("click", (event) => { if (event.target === overlay) on_close(); });

	confirm.addEventListener("click", async () => {
		if (confirm.disabled) return;
		confirm.disabled = true;
		confirm.textContent = "Applying…";
		modal_state.error = null;
		try {
			const reason = reason_input.value.trim();
			await api.resolveDossier(data.room_id, data.dossier_id, {
				action: modal_state.action,
				...(reason !== "" ? { reason } : {})
			});
			await on_success(resolveToast(modal_state.action, target_name, room_label), data.dossier_id);
		} catch (error) {
			modal_state.error = error;
			modal_state.reason = reason_input.value;
			on_error();
		}
	});

	syncSelection();
	modal.append(head_box, sub, action_label_el, options, reason_line, error_line, foot);
	overlay.append(modal);
	overlay_root.replaceChildren(overlay);



};
