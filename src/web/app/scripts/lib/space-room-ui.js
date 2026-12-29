import { ConfirmDialog, NoticeDialog, showDialog } from "./dialogs.js";
import { AvatarPicker, toggleField } from "./settings-dialog-fields.js";
import { store } from "../matrix/store.js";
import { element } from "./element.js";
import { SPACE_SECTION_FIELD, canManageSpaceSections, spaceChildEntry } from "../matrix/mapping.js";

import { openSectionDialog, sendSpaceChildAssignment } from "./space-section-dialog.js";

export { openSectionDialog };

// --- 1. Create Space Dialog ---
export const openCreateSpaceDialog = (client, on_created) => {
	const dialog = element("dialog", "media-cache-dialog dialog-compact");
	dialog.addEventListener("close", () => dialog.remove(), { once: true });

	const head = element("div", "settings-top");
	const h4 = element("h4", null, "Create Space");
	const close_btn = element("button", "button", "×");
	close_btn.type = "button";
	close_btn.addEventListener("click", () => dialog.close());
	head.append(h4, close_btn);

	const body = element("div", "settings-body");

	const avatar = new AvatarPicker(dialog, { label: "Space avatar (optional)", initials: "S" });

	const name_field = element("div", "s-field");
	const name_label = element("label", null, "Space name *");
	const name_input = element("input", "s-inp");
	name_input.type = "text";
	name_input.placeholder = "e.g. Design & Development";
	name_field.append(name_label, name_input);

	const topic_field = element("div", "s-field");
	const topic_label = element("label", null, "Topic (optional)");
	const topic_input = element("textarea", "s-inp");
	topic_input.rows = 2;
	topic_input.placeholder = "Short description of this space…";
	topic_field.append(topic_label, topic_input);

	const { row: public_row, input: public_toggle } = toggleField("Public directory listing", "Visible in public space exploration");
	public_toggle.checked = true;

	body.append(avatar.field, name_field, topic_field, public_row);

	const foot = element("div", "settings-foot");
	const cancel_btn = element("button", "button", "Cancel");
	cancel_btn.type = "button";
	cancel_btn.addEventListener("click", () => dialog.close());

	const submit_btn = element("button", "button media-cache-primary", "Create space");
	submit_btn.type = "button";
	submit_btn.disabled = true;

	name_input.addEventListener("input", () => {
		submit_btn.disabled = !name_input.value.trim();
	});

	submit_btn.addEventListener("click", async () => {
		submit_btn.disabled = true;
		submit_btn.textContent = "Creating…";
		try {
			let avatar_mxc = null;
			if (avatar.file && client?.uploadContent) {
				const uploaded = await client.uploadContent(avatar.file);
				avatar_mxc = uploaded?.content_uri ?? null;
			}
			const name = name_input.value.trim();
			const topic = topic_input.value.trim();
			const is_public = public_toggle.checked;

			const created = await client.createRoom({
				name,
				topic: topic || undefined,
				preset: is_public ? "public_chat" : "private_chat",
				visibility: is_public ? "public" : "private",
				creation_content: { type: "m.space" }
			});
			const room_id = created?.room_id;
			if (room_id && avatar_mxc) {
				await client.sendStateEvent(room_id, "m.room.avatar", { url: avatar_mxc }, "");
			}
			if (room_id && is_public) {
				await client.setRoomDirectoryVisibility?.(room_id, "public").catch(() => {});
			}
			dialog.close();
			if (room_id) on_created?.(room_id);
		} catch (err) {
			submit_btn.disabled = false;
			submit_btn.textContent = "Create space";
			await NoticeDialog.open({ title: "Failed to create space", message: err?.message || String(err) });
		}
	});

	foot.append(cancel_btn, submit_btn);
	dialog.append(head, body, foot);
	showDialog(dialog);
};

// --- 2. Create Room Dialog ---
export const openCreateRoomDialog = (client, space_id, on_created, { sectionId: section_id = null } = {}) => {
	const dialog = element("dialog", "media-cache-dialog dialog-compact");
	dialog.addEventListener("close", () => dialog.remove(), { once: true });

	const space = space_id ? store.getSpace(space_id) : null;
	const space_name = space ? space.name : "FLow";

	const head = element("div", "settings-top");
	const h4 = element("h4", null, `Create Room in ${space_name}`);
	const close_btn = element("button", "button", "×");
	close_btn.type = "button";
	close_btn.addEventListener("click", () => dialog.close());
	head.append(h4, close_btn);

	const body = element("div", "settings-body");

	const avatar = new AvatarPicker(dialog, { label: "Room avatar (optional)", initials: "#", colour: "green" });

	const name_field = element("div", "s-field");
	const name_label = element("label", null, "Room name *");
	const name_input = element("input", "s-inp");
	name_input.type = "text";
	name_input.placeholder = "e.g. general, announcements";
	name_field.append(name_label, name_input);

	const topic_field = element("div", "s-field");
	const topic_label = element("label", null, "Topic (optional)");
	const topic_input = element("textarea", "s-inp");
	topic_input.rows = 2;
	topic_input.placeholder = "What is this room about?";
	topic_field.append(topic_label, topic_input);

	const { row: public_row, input: public_toggle } = toggleField("Public directory listing", "Publish this room in the public room directory");

	const { row: e2ee_row, input: e2ee_toggle } = toggleField("End-to-end encryption (E2EE)", "Secure messages with Megolm");

	body.append(avatar.field, name_field, topic_field, public_row, e2ee_row);

	const foot = element("div", "settings-foot");
	const cancel_btn = element("button", "button", "Cancel");
	cancel_btn.type = "button";
	cancel_btn.addEventListener("click", () => dialog.close());

	const submit_btn = element("button", "button media-cache-primary", "Create room");
	submit_btn.type = "button";
	submit_btn.disabled = true;

	name_input.addEventListener("input", () => {
		submit_btn.disabled = !name_input.value.trim();
	});

	submit_btn.addEventListener("click", async () => {
		submit_btn.disabled = true;
		submit_btn.textContent = "Creating…";
		try {
			let avatar_mxc = null;
			if (avatar.file && client?.uploadContent) {
				const uploaded = await client.uploadContent(avatar.file);
				avatar_mxc = uploaded?.content_uri ?? null;
			}
			const name = name_input.value.trim();
			const topic = topic_input.value.trim();
			const is_public = public_toggle.checked;
			const encrypted = e2ee_toggle.checked;

			const initial_state = [];
			if (encrypted) {
				initial_state.push({
					type: "m.room.encryption",
					state_key: "",
					content: { algorithm: "m.megolm.v1.aes-sha2" }
				});
			}

			const created = await client.createRoom({
				name,
				topic: topic || undefined,
				preset: is_public ? "public_chat" : "private_chat",
				visibility: is_public ? "public" : "private",
				...(initial_state.length > 0 ? { initial_state: initial_state } : {})
			});
			const room_id = created?.room_id;
			if (room_id && avatar_mxc) {
				await client.sendStateEvent(room_id, "m.room.avatar", { url: avatar_mxc }, "");
			}
			if (room_id && is_public) {
				await client.setRoomDirectoryVisibility?.(room_id, "public").catch(() => {});
			}
			// Attach to space if valid real spaceId
			if (room_id && space_id && space_id !== "home") {
				const server_name = client.getDomain?.() || "";
				await client.sendStateEvent(space_id, "m.space.child", { via: [server_name], suggested: true, ...(section_id ? { [SPACE_SECTION_FIELD]: section_id } : {}) }, room_id).catch(() => {});
			}
			dialog.close();
			if (room_id) on_created?.(room_id);
		} catch (err) {
			submit_btn.disabled = false;
			submit_btn.textContent = "Create room";
			await NoticeDialog.open({ title: "Failed to create room", message: err?.message || String(err) });
		}
	});

	foot.append(cancel_btn, submit_btn);
	dialog.append(head, body, foot);
	showDialog(dialog);
};

// --- 3. Room Settings (Modify / Delete / Remove) ---
export const openRoomSettingsDialog = (client, room_id, { spaceId: space_id, onUpdated: on_updated } = {}) => {
	const room = store.getRoomView(room_id);
	if (!room) return;

	const dialog = element("dialog", "media-cache-dialog dialog-medium");
	dialog.addEventListener("close", () => dialog.remove(), { once: true });

	const head = element("div", "settings-top");
	const h4 = element("h4", null, `Room Settings - #${room.name}`);
	const close_btn = element("button", "button", "×");
	close_btn.type = "button";
	close_btn.addEventListener("click", () => dialog.close());
	head.append(h4, close_btn);

	const body = element("div", "settings-body");

	let current_avatar_mxc = room.avatarUrl ? null : null; // we can track state events if needed
	const avatar = new AvatarPicker(dialog, { label: "Room avatar", initials: room.name[0]?.toUpperCase() ?? "#", existing_url: room.avatarUrl, editable: true });

	const name_field = element("div", "s-field");
	const name_label = element("label", null, "Room name");
	const name_input = element("input", "s-inp");
	name_input.type = "text";
	name_input.value = room.name;
	name_field.append(name_label, name_input);

	const topic_field = element("div", "s-field");
	const topic_label = element("label", null, "Topic");
	const topic_input = element("textarea", "s-inp");
	topic_input.rows = 2;
	topic_input.value = room.topic ?? "";
	topic_field.append(topic_label, topic_input);

	// Section assignment within the current space (shared state).
	let section_field = null;
	let section_select = null;
	let section_initial_id = null;
	if (space_id && space_id !== "home") {
		const parent_space = store.getSpace(space_id);
		if (parent_space && !parent_space.virtual) {
			section_initial_id = spaceChildEntry(store.getRoom(space_id), room_id)?.sectionId ?? null;
			section_field = element("div", "s-field");
			section_field.append(element("label", null, "Section"));
			section_select = element("select", "s-inp");
			const unsectioned_option = element("option", null, "Unsectioned");
			unsectioned_option.value = "";
			section_select.append(unsectioned_option);
			for (const section of parent_space.sections.filter((candidate) => candidate.name)) {
				const option = element("option", null, section.name);
				option.value = section.id;
				if (section.id === section_initial_id) option.selected = true;
				section_select.append(option);
			}
			if (!canManageSpaceSections(client, space_id)) section_select.disabled = true;
			section_field.append(section_select);
		}
	}

	const { row: public_row, input: public_toggle } = toggleField("Public directory listing", "Publish this room in the public room directory");
	// Fetch current directory visibility if possible
	try {
		client.getRoomDirectoryVisibility?.(room_id).then((res) => {
			if (res?.visibility === "public") public_toggle.checked = true;
		}).catch(() => {});
	} catch {}

	const danger_zone = element("div", "danger-zone");
	danger_zone.append(element("b", null, "Danger Zone"));
	danger_zone.append(element("p", null, "Removing this room from the space or leaving it will revoke your active access."));

	const danger_btns = element("div", "dialog-danger-actions");

	if (space_id && space_id !== "home") {
		const remove_from_space_btn = element("button", "button sm danger", "Remove from space");
		remove_from_space_btn.type = "button";
		remove_from_space_btn.addEventListener("click", async () => {
			if (!await ConfirmDialog.open({ message: `Remove #${room.name} from this space?`, confirm_label: "Remove from space", danger: true }) || !dialog.open) return;
			remove_from_space_btn.disabled = true;
			try {
				const server_name = client.getDomain?.() || "";
				await client.sendStateEvent(space_id, "m.space.child", { via: [server_name] }, room_id);
				dialog.close();
				on_updated?.();
			} catch (err) {
				await NoticeDialog.open({ title: "Failed", message: err?.message || String(err) });
				remove_from_space_btn.disabled = false;
			}
		});
		danger_btns.append(remove_from_space_btn);
	}

	const leave_btn = element("button", "button sm danger", "Leave & forget room");
	leave_btn.type = "button";
	leave_btn.addEventListener("click", async () => {
		if (!await ConfirmDialog.open({ message: `Leave and forget #${room.name}?`, confirm_label: "Leave room", danger: true }) || !dialog.open) return;
		leave_btn.disabled = true;
		try {
			await client.leave(room_id);
			await client.forget(room_id).catch(() => {});
			dialog.close();
			on_updated?.();
		} catch (err) {
			await NoticeDialog.open({ title: "Failed", message: err?.message || String(err) });
			leave_btn.disabled = false;
		}
	});
	danger_btns.append(leave_btn);
	danger_zone.append(danger_btns);

	body.append(avatar.field, name_field, topic_field, ...(section_field ? [section_field] : []), public_row, danger_zone);

	const foot = element("div", "settings-foot");
	const cancel_btn = element("button", "button", "Cancel");
	cancel_btn.type = "button";
	cancel_btn.addEventListener("click", () => dialog.close());

	const save_btn = element("button", "button media-cache-primary", "Save changes");
	save_btn.type = "button";
	save_btn.addEventListener("click", async () => {
		save_btn.disabled = true;
		save_btn.textContent = "Saving…";
		try {
			const new_name = name_input.value.trim();
			const new_topic = topic_input.value.trim();

			if (new_name && new_name !== room.name) {
				await client.setRoomName(room_id, new_name);
			}
			if (new_topic !== (room.topic ?? "")) {
				await client.setRoomTopic(room_id, new_topic);
			}
			if (avatar.file && client?.uploadContent) {
				const uploaded = await client.uploadContent(avatar.file);
				if (uploaded?.content_uri) {
					await client.sendStateEvent(room_id, "m.room.avatar", { url: uploaded.content_uri }, "");
				}
			} else if (avatar.removed) {
				await client.sendStateEvent(room_id, "m.room.avatar", {}, "").catch(() => {});
			}
			if (client.setRoomDirectoryVisibility) {
				await client.setRoomDirectoryVisibility(room_id, public_toggle.checked ? "public" : "private").catch(() => {});
			}
			if (section_select && !section_select.disabled && space_id && (section_select.value || null) !== section_initial_id) {
				await sendSpaceChildAssignment(client, space_id, room_id, { sectionId: section_select.value || null });
			}
			dialog.close();
			on_updated?.();
		} catch (err) {
			save_btn.disabled = false;
			save_btn.textContent = "Save changes";
			await NoticeDialog.open({ title: "Failed to save", message: err?.message || String(err) });
		}
	});

	foot.append(cancel_btn, save_btn);
	dialog.append(head, body, foot);
	showDialog(dialog);
};

// --- 4. Space Settings (Modify / Leave & Forget Space) ---
export const openSpaceSettingsDialog = (client, space_id, { onUpdated: on_updated } = {}) => {
	const space = store.getSpace(space_id);
	if (!space || space.virtual) return;

	const dialog = element("dialog", "media-cache-dialog dialog-medium");
	dialog.addEventListener("close", () => dialog.remove(), { once: true });

	const head = element("div", "settings-top");
	const h4 = element("h4", null, `Space Settings - ${space.name}`);
	const close_btn = element("button", "button", "×");
	close_btn.type = "button";
	close_btn.addEventListener("click", () => dialog.close());
	head.append(h4, close_btn);

	const body = element("div", "settings-body");

	const avatar = new AvatarPicker(dialog, { label: "Space avatar", initials: space.initials, existing_url: space.avatarUrl, editable: true });

	const name_field = element("div", "s-field");
	const name_label = element("label", null, "Space name");
	const name_input = element("input", "s-inp");
	name_input.type = "text";
	name_input.value = space.name;
	name_field.append(name_label, name_input);

	const raw_room = store.getRoom(space_id);
	const topic_state = raw_room?.currentState?.getStateEvents?.("m.room.topic", "")?.getContent?.()?.topic ?? "";

	const topic_field = element("div", "s-field");
	const topic_label = element("label", null, "Topic");
	const topic_input = element("textarea", "s-inp");
	topic_input.rows = 2;
	topic_input.value = topic_state;
	topic_field.append(topic_label, topic_input);

	const { row: public_row, input: public_toggle } = toggleField("Public directory listing", "Visible in public space exploration");
	try {
		client.getRoomDirectoryVisibility?.(space_id).then((res) => {
			if (res?.visibility === "public") public_toggle.checked = true;
		}).catch(() => {});
	} catch {}

	const sections_field = element("div", "s-field");
	sections_field.append(element("label", null, "Sections"));
	const sections_notice = element("div", "mono", "You need permission to manage sections of this space.");
	const sections_list = element("div", "section-room-list");
	const new_section_button = element("button", "button sm", "New section");
	new_section_button.type = "button";
	const openSectionEditor = (section_id) => {
		openSectionDialog(client, space_id, section_id, {
			onUpdated: () => {
				refreshSections();
				on_updated?.();
			}
		});
	};
	const refreshSections = () => {
		const fresh_space = store.getSpace(space_id);
		const can_manage = canManageSpaceSections(client, space_id);
		sections_notice.hidden = can_manage;
		new_section_button.disabled = !can_manage;
		const named_sections = (fresh_space?.sections ?? []).filter((candidate) => candidate.name);
		sections_list.replaceChildren(...named_sections.map((section) => {
			const row = element("div", "section-room-row");
			const configure_button = element("button", "button sm", "Configure");
			configure_button.type = "button";
			configure_button.disabled = !can_manage;
			configure_button.addEventListener("click", () => openSectionEditor(section.id));
			row.append(element("span", "section-room-name", section.name), configure_button);
			return row;
		}));
		if (named_sections.length === 0) sections_list.append(element("div", "mono", "No sections yet."));
	};
	new_section_button.addEventListener("click", () => openSectionEditor(null));
	sections_field.append(sections_notice, sections_list, new_section_button);
	refreshSections();

	const danger_zone = element("div", "danger-zone");
	danger_zone.append(element("b", null, "Danger Zone"));
	danger_zone.append(element("p", null, "Leaving this space will remove your access to it."));

	const leave_btn = element("button", "button sm danger", "Leave & forget space");
	leave_btn.type = "button";
	leave_btn.addEventListener("click", async () => {
		if (!await ConfirmDialog.open({ message: `Leave and forget space ${space.name}?`, confirm_label: "Leave space", danger: true }) || !dialog.open) return;
		leave_btn.disabled = true;
		try {
			await client.leave(space_id);
			await client.forget(space_id).catch(() => {});
			dialog.close();
			on_updated?.();
		} catch (err) {
			await NoticeDialog.open({ title: "Failed", message: err?.message || String(err) });
			leave_btn.disabled = false;
		}
	});
	danger_zone.append(leave_btn);

	body.append(avatar.field, name_field, topic_field, public_row, sections_field, danger_zone);

	const foot = element("div", "settings-foot");
	const cancel_btn = element("button", "button", "Cancel");
	cancel_btn.type = "button";
	cancel_btn.addEventListener("click", () => dialog.close());

	const save_btn = element("button", "button media-cache-primary", "Save changes");
	save_btn.type = "button";
	save_btn.addEventListener("click", async () => {
		save_btn.disabled = true;
		save_btn.textContent = "Saving…";
		try {
			const new_name = name_input.value.trim();
			const new_topic = topic_input.value.trim();

			if (new_name && new_name !== space.name) {
				await client.setRoomName(space_id, new_name);
			}
			if (new_topic !== topic_state) {
				await client.setRoomTopic(space_id, new_topic);
			}
			if (avatar.file && client?.uploadContent) {
				const uploaded = await client.uploadContent(avatar.file);
				if (uploaded?.content_uri) {
					await client.sendStateEvent(space_id, "m.room.avatar", { url: uploaded.content_uri }, "");
				}
			} else if (avatar.removed) {
				await client.sendStateEvent(space_id, "m.room.avatar", {}, "").catch(() => {});
			}
			if (client.setRoomDirectoryVisibility) {
				await client.setRoomDirectoryVisibility(space_id, public_toggle.checked ? "public" : "private").catch(() => {});
			}
			dialog.close();
			on_updated?.();
		} catch (err) {
			save_btn.disabled = false;
			save_btn.textContent = "Save changes";
			await NoticeDialog.open({ title: "Failed to save", message: err?.message || String(err) });
		}
	});

	foot.append(cancel_btn, save_btn);
	dialog.append(head, body, foot);
	showDialog(dialog);
};
