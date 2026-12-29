import { ConfirmDialog, NoticeDialog, showDialog } from "./dialogs.js";
import { store } from "../matrix/store.js";
import { element } from "./element.js";
import { EVENT_TYPE, SPACE_SECTION_FIELD, canManageSpaceSections, spaceChildEntry, spaceOrderForIndex } from "../matrix/mapping.js";

// Re-send a room's m.space.child assignment (section and/or order),
// preserving its existing via/suggested/order unless overridden.
export const sendSpaceChildAssignment = async (client, space_id, room_id, { sectionId: section_id = null, order } = {}) => {
	const current = spaceChildEntry(store.getRoom(space_id), room_id);
	const via = current?.via?.length ? current.via : [client.getDomain?.()].filter(Boolean);
	const content = { via };
	if (current?.suggested) content.suggested = true;
	const next_order = order ?? current?.order;
	if (next_order) content.order = next_order;
	if (section_id) content[SPACE_SECTION_FIELD] = section_id;
	await client.sendStateEvent(space_id, EVENT_TYPE.spaceChild, content, room_id);
};

const writeSectionRoomOrder = async (client, space_id, section_id, room_ids) => {
	for (const [index, room_id] of room_ids.entries()) {
		await sendSpaceChildAssignment(client, space_id, room_id, { sectionId: section_id, order: spaceOrderForIndex(index) });
	}
};

const writeSectionOrder = async (client, space_id, named_sections) => {
	for (const [index, section] of named_sections.entries()) {
		await client.sendStateEvent(space_id, EVENT_TYPE.spaceSection, { name: section.name, order: spaceOrderForIndex(index) }, section.id);
	}
};

const sectionRoomName = (room_id) => store.getRoomView(room_id)?.name ?? room_id;

// Section editor: rename, reorder and delete a named section, and
// manage which rooms belong to it. With sectionId = null it creates
// a new section appended after the existing ones.
export const openSectionDialog = (client, space_id, section_id, { onUpdated: on_updated } = {}) => {
	const space = store.getSpace(space_id);
	if (!space || space.virtual || !canManageSpaceSections(client, space_id)) return;
	const named_sections = space.sections.filter((section) => section.name);
	const existing = section_id ? named_sections.find((section) => section.id === section_id) ?? null : null;
	if (section_id && !existing) return;
	const creating = !existing;
	let section_room_ids = existing ? [...existing.rooms] : [];

	const dialog = element("dialog", "media-cache-dialog dialog-wide");
	dialog.addEventListener("close", () => dialog.remove(), { once: true });

	const head = element("div", "settings-top");
	const h4 = element("h4", null, creating ? "New section" : `Section - ${existing.name}`);
	const close_btn = element("button", "button", "×");
	close_btn.type = "button";
	close_btn.addEventListener("click", () => dialog.close());
	head.append(h4, close_btn);

	const body = element("div", "settings-body");

	const name_field = element("div", "s-field");
	const name_label = element("label", null, "Section name *");
	const name_input = element("input", "s-inp");
	name_input.type = "text";
	name_input.value = existing?.name ?? "";
	name_input.placeholder = "e.g. Projects";
	name_field.append(name_label, name_input);
	body.append(name_field);

	let rooms_field = null;
	let room_rows = null;
	let add_select = null;
	if (!creating) {
		rooms_field = element("div", "s-field");
		rooms_field.append(element("label", null, "Rooms in this section"));
		room_rows = element("div", "section-room-list");
		rooms_field.append(room_rows);

		const add_row = element("div", "s-row");
		add_select = element("select", "s-inp");
		const add_button = element("button", "button sm", "Add room");
		add_button.type = "button";

		let room_busy = false;
		const refreshAddOptions = () => {
			const fresh_space = store.getSpace(space_id);
			const in_section = new Set(section_room_ids);
			const available = fresh_space ? fresh_space.sections.flatMap((section) => section.rooms).filter((room_id) => !in_section.has(room_id)) : [];
			const previous_value = add_select.value;
			add_select.replaceChildren(...available.map((room_id) => {
				const option = element("option", null, sectionRoomName(room_id));
				option.value = room_id;
				return option;
			}));
			if (available.includes(previous_value)) add_select.value = previous_value;
			add_select.disabled = room_busy || available.length === 0;
			add_button.disabled = room_busy || available.length === 0;
		};
		const refreshRoomRows = () => {
			room_rows.replaceChildren(...section_room_ids.map((room_id, index) => {
				const row = element("div", "section-room-row");
				const up_button = element("button", "button sm", "↑");
				up_button.type = "button";
				up_button.setAttribute("aria-label", `Move ${sectionRoomName(room_id)} up`);
				up_button.disabled = room_busy || index === 0;
				const down_button = element("button", "button sm", "↓");
				down_button.type = "button";
				down_button.setAttribute("aria-label", `Move ${sectionRoomName(room_id)} down`);
				down_button.disabled = room_busy || index === section_room_ids.length - 1;
				const remove_button = element("button", "button sm", "Remove");
				remove_button.type = "button";
				remove_button.disabled = room_busy;
				up_button.addEventListener("click", () => {
					if (index === 0) return;
					void runRoomAction(async () => {
						const next = [...section_room_ids];
						[next[index - 1], next[index]] = [next[index], next[index - 1]];
						await writeSectionRoomOrder(client, space_id, existing.id, next);
						section_room_ids = next;
					});
				});
				down_button.addEventListener("click", () => {
					if (index >= section_room_ids.length - 1) return;
					void runRoomAction(async () => {
						const next = [...section_room_ids];
						[next[index + 1], next[index]] = [next[index], next[index + 1]];
						await writeSectionRoomOrder(client, space_id, existing.id, next);
						section_room_ids = next;
					});
				});
				remove_button.addEventListener("click", () => {
					void runRoomAction(async () => {
						await sendSpaceChildAssignment(client, space_id, room_id, { sectionId: null });
						section_room_ids = section_room_ids.filter((candidate) => candidate !== room_id);
					});
				});
				row.append(element("span", "section-room-name", sectionRoomName(room_id)), up_button, down_button, remove_button);
				return row;
			}));
			if (section_room_ids.length === 0) room_rows.append(element("div", "mono", "No rooms yet."));
			refreshAddOptions();
		};
		const runRoomAction = async (action) => {
			if (room_busy) return;
			room_busy = true;
			refreshRoomRows();
			try {
				await action();
				on_updated?.();
			} catch (error) {
				await NoticeDialog.open({ title: "Failed", message: error?.message || String(error) });
			} finally {
				room_busy = false;
				refreshRoomRows();
			}
		};
		add_button.addEventListener("click", () => {
			const room_id = add_select.value;
			if (!room_id) return;
			void runRoomAction(async () => {
				const next = [...section_room_ids, room_id];
				await writeSectionRoomOrder(client, space_id, existing.id, next);
				section_room_ids = next;
			});
		});
		add_row.append(add_select, add_button);
		rooms_field.append(add_row);
		body.append(rooms_field);
		refreshRoomRows();
	}

	if (!creating && named_sections.length > 1) {
		const order_field = element("div", "s-field");
		order_field.append(element("label", null, "Section order"));
		const order_row = element("div", "s-row");
		const up_button = element("button", "button sm", "Move section up");
		up_button.type = "button";
		const down_button = element("button", "button sm", "Move section down");
		down_button.type = "button";
		let section_busy = false;
		const refreshOrderButtons = () => {
			const fresh = (store.getSpace(space_id)?.sections ?? []).filter((section) => section.name);
			const index = fresh.findIndex((section) => section.id === existing.id);
			up_button.disabled = section_busy || index <= 0;
			down_button.disabled = section_busy || index < 0 || index >= fresh.length - 1;
		};
		const moveSection = async (delta) => {
			if (section_busy) return;
			section_busy = true;
			refreshOrderButtons();
			try {
				const fresh = (store.getSpace(space_id)?.sections ?? []).filter((section) => section.name);
				const from = fresh.findIndex((section) => section.id === existing.id);
				const to = from + delta;
				if (from < 0 || to < 0 || to >= fresh.length) return;
				[fresh[from], fresh[to]] = [fresh[to], fresh[from]];
				await writeSectionOrder(client, space_id, fresh);
				on_updated?.();
			} catch (error) {
				await NoticeDialog.open({ title: "Failed", message: error?.message || String(error) });
			} finally {
				section_busy = false;
				refreshOrderButtons();
			}
		};
		up_button.addEventListener("click", () => { void moveSection(-1); });
		down_button.addEventListener("click", () => { void moveSection(1); });
		order_row.append(up_button, down_button);
		order_field.append(order_row);
		refreshOrderButtons();
		body.append(order_field);
	}

	if (!creating) {
		const delete_button = element("button", "button sm danger", "Delete section");
		delete_button.type = "button";
		delete_button.addEventListener("click", async () => {
			if (!await ConfirmDialog.open({ message: `Delete section "${existing.name}"? Its rooms stay in the space, unsectioned.`, confirm_label: "Delete section", danger: true }) || !dialog.open) return;
			delete_button.disabled = true;
			try {
				for (const room_id of section_room_ids) {
					await sendSpaceChildAssignment(client, space_id, room_id, { sectionId: null });
				}
				await client.sendStateEvent(space_id, EVENT_TYPE.spaceSection, {}, existing.id);
			} catch (error) {
				await NoticeDialog.open({ title: "Failed", message: error?.message || String(error) });
				delete_button.disabled = false;
				return;
			}
			dialog.close();
			on_updated?.();
		});
		body.append(delete_button);
	}

	const foot = element("div", "settings-foot");
	const cancel_btn = element("button", "button", "Cancel");
	cancel_btn.type = "button";
	cancel_btn.addEventListener("click", () => dialog.close());

	const save_btn = element("button", "button media-cache-primary", creating ? "Create section" : "Save changes");
	save_btn.type = "button";
	save_btn.disabled = !name_input.value.trim();
	name_input.addEventListener("input", () => { save_btn.disabled = !name_input.value.trim(); });
	save_btn.addEventListener("click", async () => {
		save_btn.disabled = true;
		save_btn.textContent = "Saving…";
		try {
			const name = name_input.value.trim();
			if (creating) {
				const id = globalThis.crypto?.randomUUID?.() ?? `section-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
				await client.sendStateEvent(space_id, EVENT_TYPE.spaceSection, { name, order: spaceOrderForIndex(named_sections.length) }, id);
			} else if (name !== existing.name) {
				const order = typeof existing.order === "string" && existing.order ? existing.order : spaceOrderForIndex(named_sections.findIndex((section) => section.id === existing.id));
				await client.sendStateEvent(space_id, EVENT_TYPE.spaceSection, { name, order }, existing.id);
			}
			dialog.close();
			on_updated?.();
		} catch (error) {
			save_btn.disabled = false;
			save_btn.textContent = creating ? "Create section" : "Save changes";
			await NoticeDialog.open({ title: "Failed", message: error?.message || String(error) });
		}
	});

	foot.append(cancel_btn, save_btn);
	dialog.append(head, body, foot);
	// Keep a parent dialog (Space Settings) alive underneath.
	showDialog(dialog, { replace: false });
};
