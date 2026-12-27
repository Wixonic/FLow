// Modal & UI helper for Spaces, Rooms, Settings and Explore Directory.
// Implements the exact design validated in docs/mockup-features.html.

import { showDialog } from "./media-cache-ui.js";
import { store } from "../matrix/store.js";
import { element } from "./element.js";
import { EVENT_TYPE, SPACE_SECTION_FIELD, canManageSpaceSections, spaceChildEntry, spaceOrderForIndex } from "../matrix/mapping.js";

// Re-send a room's m.space.child assignment (section and/or order),
// preserving its existing via/suggested/order unless overridden.
const sendSpaceChildAssignment = async (client, spaceId, roomId, { sectionId = null, order } = {}) => {
	const current = spaceChildEntry(store.getRoom(spaceId), roomId);
	const via = current?.via?.length ? current.via : [client.getDomain?.()].filter(Boolean);
	const content = { via };
	if (current?.suggested) content.suggested = true;
	const nextOrder = order ?? current?.order;
	if (nextOrder) content.order = nextOrder;
	if (sectionId) content[SPACE_SECTION_FIELD] = sectionId;
	await client.sendStateEvent(spaceId, EVENT_TYPE.spaceChild, content, roomId);
};

const writeSectionRoomOrder = async (client, spaceId, sectionId, roomIds) => {
	for (const [index, roomId] of roomIds.entries()) {
		await sendSpaceChildAssignment(client, spaceId, roomId, { sectionId, order: spaceOrderForIndex(index) });
	}
};

const writeSectionOrder = async (client, spaceId, namedSections) => {
	for (const [index, section] of namedSections.entries()) {
		await client.sendStateEvent(spaceId, EVENT_TYPE.spaceSection, { name: section.name, order: spaceOrderForIndex(index) }, section.id);
	}
};

const sectionRoomName = (roomId) => store.getRoomView(roomId)?.name ?? roomId;

// Section editor: rename, reorder and delete a named section, and
// manage which rooms belong to it. With sectionId = null it creates
// a new section appended after the existing ones.
export const openSectionDialog = (client, spaceId, sectionId, { onUpdated } = {}) => {
	const space = store.getSpace(spaceId);
	if (!space || space.virtual || !canManageSpaceSections(client, spaceId)) return;
	const namedSections = space.sections.filter((section) => section.name);
	const existing = sectionId ? namedSections.find((section) => section.id === sectionId) ?? null : null;
	if (sectionId && !existing) return;
	const creating = !existing;
	let sectionRoomIds = existing ? [...existing.rooms] : [];

	const dialog = element("dialog", "media-cache-dialog");
	dialog.style.width = "min(540px, calc(100vw - 2rem))";

	const head = element("div", "settings-top");
	const h4 = element("h4", null, creating ? "New section" : `Section - ${existing.name}`);
	const closeBtn = element("button", "button", "×");
	closeBtn.type = "button";
	closeBtn.addEventListener("click", () => dialog.close());
	head.append(h4, closeBtn);

	const body = element("div", "settings-body");

	const nameField = element("div", "s-field");
	const nameLabel = element("label", null, "Section name *");
	const nameInput = element("input", "s-inp");
	nameInput.type = "text";
	nameInput.value = existing?.name ?? "";
	nameInput.placeholder = "e.g. Projects";
	nameField.append(nameLabel, nameInput);
	body.append(nameField);

	let roomsField = null;
	let roomRows = null;
	let addSelect = null;
	if (!creating) {
		roomsField = element("div", "s-field");
		roomsField.append(element("label", null, "Rooms in this section"));
		roomRows = element("div", "section-room-list");
		roomsField.append(roomRows);

		const addRow = element("div", "s-row");
		addSelect = element("select", "s-inp");
		const addButton = element("button", "button sm", "Add room");
		addButton.type = "button";

		let roomBusy = false;
		const refreshAddOptions = () => {
			const freshSpace = store.getSpace(spaceId);
			const inSection = new Set(sectionRoomIds);
			const available = freshSpace ? freshSpace.sections.flatMap((section) => section.rooms).filter((roomId) => !inSection.has(roomId)) : [];
			const previousValue = addSelect.value;
			addSelect.replaceChildren(...available.map((roomId) => {
				const option = element("option", null, sectionRoomName(roomId));
				option.value = roomId;
				return option;
			}));
			if (available.includes(previousValue)) addSelect.value = previousValue;
			addSelect.disabled = roomBusy || available.length === 0;
			addButton.disabled = roomBusy || available.length === 0;
		};
		const refreshRoomRows = () => {
			roomRows.replaceChildren(...sectionRoomIds.map((roomId, index) => {
				const row = element("div", "section-room-row");
				const upButton = element("button", "button sm", "↑");
				upButton.type = "button";
				upButton.setAttribute("aria-label", `Move ${sectionRoomName(roomId)} up`);
				upButton.disabled = roomBusy || index === 0;
				const downButton = element("button", "button sm", "↓");
				downButton.type = "button";
				downButton.setAttribute("aria-label", `Move ${sectionRoomName(roomId)} down`);
				downButton.disabled = roomBusy || index === sectionRoomIds.length - 1;
				const removeButton = element("button", "button sm", "Remove");
				removeButton.type = "button";
				removeButton.disabled = roomBusy;
				upButton.addEventListener("click", () => {
					if (index === 0) return;
					void runRoomAction(async () => {
						const next = [...sectionRoomIds];
						[next[index - 1], next[index]] = [next[index], next[index - 1]];
						await writeSectionRoomOrder(client, spaceId, existing.id, next);
						sectionRoomIds = next;
					});
				});
				downButton.addEventListener("click", () => {
					if (index >= sectionRoomIds.length - 1) return;
					void runRoomAction(async () => {
						const next = [...sectionRoomIds];
						[next[index + 1], next[index]] = [next[index], next[index + 1]];
						await writeSectionRoomOrder(client, spaceId, existing.id, next);
						sectionRoomIds = next;
					});
				});
				removeButton.addEventListener("click", () => {
					void runRoomAction(async () => {
						await sendSpaceChildAssignment(client, spaceId, roomId, { sectionId: null });
						sectionRoomIds = sectionRoomIds.filter((candidate) => candidate !== roomId);
					});
				});
				row.append(element("span", "section-room-name", sectionRoomName(roomId)), upButton, downButton, removeButton);
				return row;
			}));
			if (sectionRoomIds.length === 0) roomRows.append(element("div", "mono", "No rooms yet."));
			refreshAddOptions();
		};
		const runRoomAction = async (action) => {
			if (roomBusy) return;
			roomBusy = true;
			refreshRoomRows();
			try {
				await action();
				onUpdated?.();
			} catch (error) {
				alert(`Failed: ${error?.message || error}`);
			} finally {
				roomBusy = false;
				refreshRoomRows();
			}
		};
		addButton.addEventListener("click", () => {
			const roomId = addSelect.value;
			if (!roomId) return;
			void runRoomAction(async () => {
				const next = [...sectionRoomIds, roomId];
				await writeSectionRoomOrder(client, spaceId, existing.id, next);
				sectionRoomIds = next;
			});
		});
		addRow.append(addSelect, addButton);
		roomsField.append(addRow);
		body.append(roomsField);
		refreshRoomRows();
	}

	if (!creating && namedSections.length > 1) {
		const orderField = element("div", "s-field");
		orderField.append(element("label", null, "Section order"));
		const orderRow = element("div", "s-row");
		const upButton = element("button", "button sm", "Move section up");
		upButton.type = "button";
		const downButton = element("button", "button sm", "Move section down");
		downButton.type = "button";
		let sectionBusy = false;
		const refreshOrderButtons = () => {
			const fresh = (store.getSpace(spaceId)?.sections ?? []).filter((section) => section.name);
			const index = fresh.findIndex((section) => section.id === existing.id);
			upButton.disabled = sectionBusy || index <= 0;
			downButton.disabled = sectionBusy || index < 0 || index >= fresh.length - 1;
		};
		const moveSection = async (delta) => {
			if (sectionBusy) return;
			sectionBusy = true;
			refreshOrderButtons();
			try {
				const fresh = (store.getSpace(spaceId)?.sections ?? []).filter((section) => section.name);
				const from = fresh.findIndex((section) => section.id === existing.id);
				const to = from + delta;
				if (from < 0 || to < 0 || to >= fresh.length) return;
				[fresh[from], fresh[to]] = [fresh[to], fresh[from]];
				await writeSectionOrder(client, spaceId, fresh);
				onUpdated?.();
			} catch (error) {
				alert(`Failed: ${error?.message || error}`);
			} finally {
				sectionBusy = false;
				refreshOrderButtons();
			}
		};
		upButton.addEventListener("click", () => { void moveSection(-1); });
		downButton.addEventListener("click", () => { void moveSection(1); });
		orderRow.append(upButton, downButton);
		orderField.append(orderRow);
		refreshOrderButtons();
		body.append(orderField);
	}

	if (!creating) {
		const deleteButton = element("button", "button sm danger", "Delete section");
		deleteButton.type = "button";
		deleteButton.addEventListener("click", async () => {
			if (!confirm(`Delete section "${existing.name}"? Its rooms stay in the space, unsectioned.`)) return;
			deleteButton.disabled = true;
			try {
				for (const roomId of sectionRoomIds) {
					await sendSpaceChildAssignment(client, spaceId, roomId, { sectionId: null });
				}
				await client.sendStateEvent(spaceId, EVENT_TYPE.spaceSection, {}, existing.id);
			} catch (error) {
				alert(`Failed: ${error?.message || error}`);
				deleteButton.disabled = false;
				return;
			}
			dialog.close();
			onUpdated?.();
		});
		body.append(deleteButton);
	}

	const foot = element("div", "settings-foot");
	const cancelBtn = element("button", "button", "Cancel");
	cancelBtn.type = "button";
	cancelBtn.addEventListener("click", () => dialog.close());

	const saveBtn = element("button", "button media-cache-primary", creating ? "Create section" : "Save changes");
	saveBtn.type = "button";
	saveBtn.disabled = !nameInput.value.trim();
	nameInput.addEventListener("input", () => { saveBtn.disabled = !nameInput.value.trim(); });
	saveBtn.addEventListener("click", async () => {
		saveBtn.disabled = true;
		saveBtn.textContent = "Saving…";
		try {
			const name = nameInput.value.trim();
			if (creating) {
				const id = globalThis.crypto?.randomUUID?.() ?? `section-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
				await client.sendStateEvent(spaceId, EVENT_TYPE.spaceSection, { name, order: spaceOrderForIndex(namedSections.length) }, id);
			} else if (name !== existing.name) {
				const order = typeof existing.order === "string" && existing.order ? existing.order : spaceOrderForIndex(namedSections.findIndex((section) => section.id === existing.id));
				await client.sendStateEvent(spaceId, EVENT_TYPE.spaceSection, { name, order }, existing.id);
			}
			dialog.close();
			onUpdated?.();
		} catch (error) {
			saveBtn.disabled = false;
			saveBtn.textContent = creating ? "Create section" : "Save changes";
			alert(`Failed: ${error?.message || error}`);
		}
	});

	foot.append(cancelBtn, saveBtn);
	dialog.append(head, body, foot);
	// Keep a parent dialog (Space Settings) alive underneath.
	showDialog(dialog, { replace: false });
};

// --- 1. Create Space Dialog ---
export const openCreateSpaceDialog = (client, onCreated) => {
	const dialog = element("dialog", "media-cache-dialog");
	dialog.style.width = "min(480px, calc(100vw - 2rem))";

	const head = element("div", "settings-top");
	const h4 = element("h4", null, "Create Space");
	const closeBtn = element("button", "button", "×");
	closeBtn.type = "button";
	closeBtn.addEventListener("click", () => dialog.close());
	head.append(h4, closeBtn);

	const body = element("div", "settings-body");

	let avatarFile = null;
	let avatarPreviewUrl = null;

	const avatarField = element("div", "s-field");
	const avatarLabel = element("label", null, "Space avatar (optional)");
	const avatarRow = element("div", "s-row");
	const avatarPreview = element("div", "s-preview-av", "S");
	avatarPreview.style.background = "hsl(210 45% 40%)";
	avatarPreview.style.marginTop = "0";

	const avatarInput = element("input");
	avatarInput.type = "file";
	avatarInput.accept = "image/*";
	avatarInput.hidden = true;

	const chooseAvatarBtn = element("button", "button", "Choose image…");
	chooseAvatarBtn.type = "button";
	chooseAvatarBtn.addEventListener("click", () => avatarInput.click());

	avatarInput.addEventListener("change", () => {
		if (avatarPreviewUrl) URL.revokeObjectURL(avatarPreviewUrl);
		avatarPreviewUrl = null;
		avatarFile = avatarInput.files?.[0] ?? null;
		if (avatarFile) {
			avatarPreviewUrl = URL.createObjectURL(avatarFile);
			avatarPreview.style.backgroundImage = `url("${avatarPreviewUrl}")`;
			avatarPreview.style.backgroundSize = "cover";
			avatarPreview.textContent = "";
		}
	});

	avatarRow.append(avatarPreview, chooseAvatarBtn, avatarInput);
	avatarField.append(avatarLabel, avatarRow);

	const nameField = element("div", "s-field");
	const nameLabel = element("label", null, "Space name *");
	const nameInput = element("input", "s-inp");
	nameInput.type = "text";
	nameInput.placeholder = "e.g. Design & Development";
	nameField.append(nameLabel, nameInput);

	const topicField = element("div", "s-field");
	const topicLabel = element("label", null, "Topic (optional)");
	const topicInput = element("textarea", "s-inp");
	topicInput.rows = 2;
	topicInput.placeholder = "Short description of this space…";
	topicField.append(topicLabel, topicInput);

	const publicRow = element("div", "s-row s-toggle-row");
	publicRow.style.justifyContent = "space-between";
	const publicInfo = element("div");
	publicInfo.append(
		element("div", null, "Public directory listing"),
		element("div", "mono", "Visible in public space exploration")
	);
	publicInfo.lastChild.style.fontSize = "11.5px";
	publicInfo.lastChild.style.color = "var(--text-dim)";
	const publicToggle = element("input", "toggle-sw");
	publicToggle.type = "checkbox";
	publicToggle.checked = true;
	publicRow.append(publicInfo, publicToggle);

	body.append(avatarField, nameField, topicField, publicRow);

	const foot = element("div", "settings-foot");
	const cancelBtn = element("button", "button", "Cancel");
	cancelBtn.type = "button";
	cancelBtn.addEventListener("click", () => dialog.close());

	const submitBtn = element("button", "button media-cache-primary", "Create space");
	submitBtn.type = "button";
	submitBtn.disabled = true;

	nameInput.addEventListener("input", () => {
		submitBtn.disabled = !nameInput.value.trim();
	});

	submitBtn.addEventListener("click", async () => {
		submitBtn.disabled = true;
		submitBtn.textContent = "Creating…";
		try {
			let avatarMxc = null;
			if (avatarFile && client?.uploadContent) {
				const uploaded = await client.uploadContent(avatarFile);
				avatarMxc = uploaded?.content_uri ?? null;
			}
			const name = nameInput.value.trim();
			const topic = topicInput.value.trim();
			const isPublic = publicToggle.checked;

			const created = await client.createRoom({
				name,
				topic: topic || undefined,
				preset: isPublic ? "public_chat" : "private_chat",
				visibility: isPublic ? "public" : "private",
				creation_content: { type: "m.space" }
			});
			const roomId = created?.room_id;
			if (roomId && avatarMxc) {
				await client.sendStateEvent(roomId, "m.room.avatar", { url: avatarMxc }, "");
			}
			if (roomId && isPublic) {
				await client.setRoomDirectoryVisibility?.(roomId, "public").catch(() => {});
			}
			dialog.close();
			if (roomId) onCreated?.(roomId);
		} catch (err) {
			submitBtn.disabled = false;
			submitBtn.textContent = "Create space";
			alert(`Failed to create space: ${err?.message || err}`);
		}
	});

	foot.append(cancelBtn, submitBtn);
	dialog.append(head, body, foot);
	showDialog(dialog);
};

// --- 2. Create Room Dialog ---
export const openCreateRoomDialog = (client, spaceId, onCreated, { sectionId = null } = {}) => {
	const dialog = element("dialog", "media-cache-dialog");
	dialog.style.width = "min(480px, calc(100vw - 2rem))";

	const space = spaceId ? store.getSpace(spaceId) : null;
	const spaceName = space ? space.name : "FLow";

	const head = element("div", "settings-top");
	const h4 = element("h4", null, `Create Room in ${spaceName}`);
	const closeBtn = element("button", "button", "×");
	closeBtn.type = "button";
	closeBtn.addEventListener("click", () => dialog.close());
	head.append(h4, closeBtn);

	const body = element("div", "settings-body");

	let avatarFile = null;
	let avatarPreviewUrl = null;

	const avatarField = element("div", "s-field");
	const avatarLabel = element("label", null, "Room avatar (optional)");
	const avatarRow = element("div", "s-row");
	const avatarPreview = element("div", "s-preview-av", "#");
	avatarPreview.style.background = "hsl(150 40% 32%)";
	avatarPreview.style.marginTop = "0";

	const avatarInput = element("input");
	avatarInput.type = "file";
	avatarInput.accept = "image/*";
	avatarInput.hidden = true;

	const chooseAvatarBtn = element("button", "button", "Choose image…");
	chooseAvatarBtn.type = "button";
	chooseAvatarBtn.addEventListener("click", () => avatarInput.click());

	avatarInput.addEventListener("change", () => {
		if (avatarPreviewUrl) URL.revokeObjectURL(avatarPreviewUrl);
		avatarPreviewUrl = null;
		avatarFile = avatarInput.files?.[0] ?? null;
		if (avatarFile) {
			avatarPreviewUrl = URL.createObjectURL(avatarFile);
			avatarPreview.style.backgroundImage = `url("${avatarPreviewUrl}")`;
			avatarPreview.style.backgroundSize = "cover";
			avatarPreview.textContent = "";
		}
	});

	avatarRow.append(avatarPreview, chooseAvatarBtn, avatarInput);
	avatarField.append(avatarLabel, avatarRow);

	const nameField = element("div", "s-field");
	const nameLabel = element("label", null, "Room name *");
	const nameInput = element("input", "s-inp");
	nameInput.type = "text";
	nameInput.placeholder = "e.g. general, announcements";
	nameField.append(nameLabel, nameInput);

	const topicField = element("div", "s-field");
	const topicLabel = element("label", null, "Topic (optional)");
	const topicInput = element("textarea", "s-inp");
	topicInput.rows = 2;
	topicInput.placeholder = "What is this room about?";
	topicField.append(topicLabel, topicInput);

	const publicRow = element("div", "s-row s-toggle-row");
	publicRow.style.justifyContent = "space-between";
	const publicInfo = element("div");
	publicInfo.append(
		element("div", null, "Public directory listing"),
		element("div", "mono", "Publish this room in the public room directory")
	);
	publicInfo.lastChild.style.fontSize = "11.5px";
	publicInfo.lastChild.style.color = "var(--text-dim)";
	const publicToggle = element("input", "toggle-sw");
	publicToggle.type = "checkbox";
	publicToggle.checked = false;
	publicRow.append(publicInfo, publicToggle);

	const e2eeRow = element("div", "s-row s-toggle-row");
	e2eeRow.style.justifyContent = "space-between";
	const e2eeInfo = element("div");
	e2eeInfo.append(
		element("div", null, "End-to-end encryption (E2EE)"),
		element("div", "mono", "Secure messages with Megolm")
	);
	e2eeInfo.lastChild.style.fontSize = "11.5px";
	e2eeInfo.lastChild.style.color = "var(--text-dim)";
	const e2eeToggle = element("input", "toggle-sw");
	e2eeToggle.type = "checkbox";
	e2eeToggle.checked = false;
	e2eeRow.append(e2eeInfo, e2eeToggle);

	body.append(avatarField, nameField, topicField, publicRow, e2eeRow);

	const foot = element("div", "settings-foot");
	const cancelBtn = element("button", "button", "Cancel");
	cancelBtn.type = "button";
	cancelBtn.addEventListener("click", () => dialog.close());

	const submitBtn = element("button", "button media-cache-primary", "Create room");
	submitBtn.type = "button";
	submitBtn.disabled = true;

	nameInput.addEventListener("input", () => {
		submitBtn.disabled = !nameInput.value.trim();
	});

	submitBtn.addEventListener("click", async () => {
		submitBtn.disabled = true;
		submitBtn.textContent = "Creating…";
		try {
			let avatarMxc = null;
			if (avatarFile && client?.uploadContent) {
				const uploaded = await client.uploadContent(avatarFile);
				avatarMxc = uploaded?.content_uri ?? null;
			}
			const name = nameInput.value.trim();
			const topic = topicInput.value.trim();
			const isPublic = publicToggle.checked;
			const encrypted = e2eeToggle.checked;

			const initialState = [];
			if (encrypted) {
				initialState.push({
					type: "m.room.encryption",
					state_key: "",
					content: { algorithm: "m.megolm.v1.aes-sha2" }
				});
			}

			const created = await client.createRoom({
				name,
				topic: topic || undefined,
				preset: isPublic ? "public_chat" : "private_chat",
				visibility: isPublic ? "public" : "private",
				...(initialState.length > 0 ? { initial_state: initialState } : {})
			});
			const roomId = created?.room_id;
			if (roomId && avatarMxc) {
				await client.sendStateEvent(roomId, "m.room.avatar", { url: avatarMxc }, "");
			}
			if (roomId && isPublic) {
				await client.setRoomDirectoryVisibility?.(roomId, "public").catch(() => {});
			}
			// Attach to space if valid real spaceId
			if (roomId && spaceId && spaceId !== "home") {
				const serverName = client.getDomain?.() || "";
				await client.sendStateEvent(spaceId, "m.space.child", { via: [serverName], suggested: true, ...(sectionId ? { [SPACE_SECTION_FIELD]: sectionId } : {}) }, roomId).catch(() => {});
			}
			dialog.close();
			if (roomId) onCreated?.(roomId);
		} catch (err) {
			submitBtn.disabled = false;
			submitBtn.textContent = "Create room";
			alert(`Failed to create room: ${err?.message || err}`);
		}
	});

	foot.append(cancelBtn, submitBtn);
	dialog.append(head, body, foot);
	showDialog(dialog);
};

// --- 3. Room Settings (Modify / Delete / Remove) ---
export const openRoomSettingsDialog = (client, roomId, { spaceId, onUpdated } = {}) => {
	const room = store.getRoomView(roomId);
	if (!room) return;

	const dialog = element("dialog", "media-cache-dialog");
	dialog.style.width = "min(520px, calc(100vw - 2rem))";

	const head = element("div", "settings-top");
	const h4 = element("h4", null, `Room Settings - #${room.name}`);
	const closeBtn = element("button", "button", "×");
	closeBtn.type = "button";
	closeBtn.addEventListener("click", () => dialog.close());
	head.append(h4, closeBtn);

	const body = element("div", "settings-body");

	let currentAvatarMxc = room.avatarUrl ? null : null; // we can track state events if needed
	let avatarFile = null;
	let avatarPreviewUrl = null;
	let avatarRemoved = false;

	const avatarField = element("div", "s-field");
	const avatarLabel = element("label", null, "Room avatar");
	const avatarRow = element("div", "s-row");
	const avatarPreview = element("div", "s-preview-av", room.name[0]?.toUpperCase() ?? "#");
	avatarPreview.style.background = "hsl(210 45% 40%)";
	avatarPreview.style.marginTop = "0";
	if (room.avatarUrl) {
		avatarPreview.style.backgroundImage = `url("${room.avatarUrl}")`;
		avatarPreview.style.backgroundSize = "cover";
		avatarPreview.textContent = "";
	}

	const avatarInput = element("input");
	avatarInput.type = "file";
	avatarInput.accept = "image/*";
	avatarInput.hidden = true;

	const changeAvatarBtn = element("button", "button sm", "Change image…");
	changeAvatarBtn.type = "button";
	changeAvatarBtn.addEventListener("click", () => avatarInput.click());

	const removeAvatarBtn = element("button", "button sm", "Remove");
	removeAvatarBtn.type = "button";
	removeAvatarBtn.style.color = "#ff7a6b";
	removeAvatarBtn.addEventListener("click", () => {
		if (avatarPreviewUrl) URL.revokeObjectURL(avatarPreviewUrl);
		avatarPreviewUrl = null;
		avatarFile = null;
		avatarRemoved = true;
		avatarPreview.style.backgroundImage = "";
		avatarPreview.textContent = room.name[0]?.toUpperCase() ?? "#";
	});

	avatarInput.addEventListener("change", () => {
		if (avatarPreviewUrl) URL.revokeObjectURL(avatarPreviewUrl);
		avatarPreviewUrl = null;
		avatarFile = avatarInput.files?.[0] ?? null;
		avatarRemoved = false;
		if (avatarFile) {
			avatarPreviewUrl = URL.createObjectURL(avatarFile);
			avatarPreview.style.backgroundImage = `url("${avatarPreviewUrl}")`;
			avatarPreview.style.backgroundSize = "cover";
			avatarPreview.textContent = "";
		}
	});

	avatarRow.append(avatarPreview, changeAvatarBtn, removeAvatarBtn, avatarInput);
	avatarField.append(avatarLabel, avatarRow);

	const nameField = element("div", "s-field");
	const nameLabel = element("label", null, "Room name");
	const nameInput = element("input", "s-inp");
	nameInput.type = "text";
	nameInput.value = room.name;
	nameField.append(nameLabel, nameInput);

	const topicField = element("div", "s-field");
	const topicLabel = element("label", null, "Topic");
	const topicInput = element("textarea", "s-inp");
	topicInput.rows = 2;
	topicInput.value = room.topic ?? "";
	topicField.append(topicLabel, topicInput);

	// Section assignment within the current space (shared state).
	let sectionField = null;
	let sectionSelect = null;
	let sectionInitialId = null;
	if (spaceId && spaceId !== "home") {
		const parentSpace = store.getSpace(spaceId);
		if (parentSpace && !parentSpace.virtual) {
			sectionInitialId = spaceChildEntry(store.getRoom(spaceId), roomId)?.sectionId ?? null;
			sectionField = element("div", "s-field");
			sectionField.append(element("label", null, "Section"));
			sectionSelect = element("select", "s-inp");
			const unsectionedOption = element("option", null, "Unsectioned");
			unsectionedOption.value = "";
			sectionSelect.append(unsectionedOption);
			for (const section of parentSpace.sections.filter((candidate) => candidate.name)) {
				const option = element("option", null, section.name);
				option.value = section.id;
				if (section.id === sectionInitialId) option.selected = true;
				sectionSelect.append(option);
			}
			if (!canManageSpaceSections(client, spaceId)) sectionSelect.disabled = true;
			sectionField.append(sectionSelect);
		}
	}

	const publicRow = element("div", "s-row s-toggle-row");
	publicRow.style.justifyContent = "space-between";
	const publicInfo = element("div");
	publicInfo.append(
		element("div", null, "Public directory listing"),
		element("div", "mono", "Publish this room in the public room directory")
	);
	publicInfo.lastChild.style.fontSize = "11.5px";
	publicInfo.lastChild.style.color = "var(--text-dim)";
	const publicToggle = element("input", "toggle-sw");
	publicToggle.type = "checkbox";
	// Fetch current directory visibility if possible
	let initialVisibility = false;
	try {
		client.getRoomDirectoryVisibility?.(roomId).then((res) => {
			if (res?.visibility === "public") publicToggle.checked = true;
		}).catch(() => {});
	} catch {}
	publicRow.append(publicInfo, publicToggle);

	const dangerZone = element("div", "danger-zone");
	dangerZone.append(element("b", null, "Danger Zone"));
	dangerZone.append(element("p", null, "Removing this room from the space or leaving it will revoke your active access."));

	const dangerBtns = element("div");
	dangerBtns.style.display = "flex";
	dangerBtns.style.gap = "8px";
	dangerBtns.style.marginTop = "4px";

	if (spaceId && spaceId !== "home") {
		const removeFromSpaceBtn = element("button", "button sm danger", "Remove from space");
		removeFromSpaceBtn.type = "button";
		removeFromSpaceBtn.addEventListener("click", async () => {
			if (!confirm(`Remove #${room.name} from this space?`)) return;
			try {
				const serverName = client.getDomain?.() || "";
				await client.sendStateEvent(spaceId, "m.space.child", { via: [serverName] }, roomId);
				dialog.close();
				onUpdated?.();
			} catch (err) {
				alert(`Failed: ${err?.message || err}`);
			}
		});
		dangerBtns.append(removeFromSpaceBtn);
	}

	const leaveBtn = element("button", "button sm danger", "Leave & forget room");
	leaveBtn.type = "button";
	leaveBtn.addEventListener("click", async () => {
		if (!confirm(`Leave and forget #${room.name}?`)) return;
		try {
			await client.leave(roomId);
			await client.forget(roomId).catch(() => {});
			dialog.close();
			onUpdated?.();
		} catch (err) {
			alert(`Failed: ${err?.message || err}`);
		}
	});
	dangerBtns.append(leaveBtn);
	dangerZone.append(dangerBtns);

	body.append(avatarField, nameField, topicField, ...(sectionField ? [sectionField] : []), publicRow, dangerZone);

	const foot = element("div", "settings-foot");
	const cancelBtn = element("button", "button", "Cancel");
	cancelBtn.type = "button";
	cancelBtn.addEventListener("click", () => dialog.close());

	const saveBtn = element("button", "button media-cache-primary", "Save changes");
	saveBtn.type = "button";
	saveBtn.addEventListener("click", async () => {
		saveBtn.disabled = true;
		saveBtn.textContent = "Saving…";
		try {
			const sdkRoom = store.getRoom(roomId);
			const newName = nameInput.value.trim();
			const newTopic = topicInput.value.trim();

			if (newName && newName !== room.name) {
				await client.setRoomName(roomId, newName);
			}
			if (newTopic !== (room.topic ?? "")) {
				await client.setRoomTopic(roomId, newTopic);
			}
			if (avatarFile && client?.uploadContent) {
				const uploaded = await client.uploadContent(avatarFile);
				if (uploaded?.content_uri) {
					await client.sendStateEvent(roomId, "m.room.avatar", { url: uploaded.content_uri }, "");
				}
			} else if (avatarRemoved) {
				await client.sendStateEvent(roomId, "m.room.avatar", {}, "").catch(() => {});
			}
			if (client.setRoomDirectoryVisibility) {
				await client.setRoomDirectoryVisibility(roomId, publicToggle.checked ? "public" : "private").catch(() => {});
			}
			if (sectionSelect && !sectionSelect.disabled && spaceId && (sectionSelect.value || null) !== sectionInitialId) {
				await sendSpaceChildAssignment(client, spaceId, roomId, { sectionId: sectionSelect.value || null });
			}
			dialog.close();
			onUpdated?.();
		} catch (err) {
			saveBtn.disabled = false;
			saveBtn.textContent = "Save changes";
			alert(`Failed to save: ${err?.message || err}`);
		}
	});

	foot.append(cancelBtn, saveBtn);
	dialog.append(head, body, foot);
	showDialog(dialog);
};

// --- 4. Space Settings (Modify / Leave & Forget Space) ---
export const openSpaceSettingsDialog = (client, spaceId, { onUpdated } = {}) => {
	const space = store.getSpace(spaceId);
	if (!space || space.virtual) return;

	const dialog = element("dialog", "media-cache-dialog");
	dialog.style.width = "min(520px, calc(100vw - 2rem))";

	const head = element("div", "settings-top");
	const h4 = element("h4", null, `Space Settings - ${space.name}`);
	const closeBtn = element("button", "button", "×");
	closeBtn.type = "button";
	closeBtn.addEventListener("click", () => dialog.close());
	head.append(h4, closeBtn);

	const body = element("div", "settings-body");

	let avatarFile = null;
	let avatarPreviewUrl = null;
	let avatarRemoved = false;

	const avatarField = element("div", "s-field");
	const avatarLabel = element("label", null, "Space avatar");
	const avatarRow = element("div", "s-row");
	const avatarPreview = element("div", "s-preview-av", space.initials);
	avatarPreview.style.background = "hsl(210 45% 40%)";
	avatarPreview.style.marginTop = "0";
	if (space.avatarUrl) {
		avatarPreview.style.backgroundImage = `url("${space.avatarUrl}")`;
		avatarPreview.style.backgroundSize = "cover";
		avatarPreview.textContent = "";
	}

	const avatarInput = element("input");
	avatarInput.type = "file";
	avatarInput.accept = "image/*";
	avatarInput.hidden = true;

	const changeAvatarBtn = element("button", "button sm", "Change image…");
	changeAvatarBtn.type = "button";
	changeAvatarBtn.addEventListener("click", () => avatarInput.click());

	const removeAvatarBtn = element("button", "button sm", "Remove");
	removeAvatarBtn.type = "button";
	removeAvatarBtn.style.color = "#ff7a6b";
	removeAvatarBtn.addEventListener("click", () => {
		if (avatarPreviewUrl) URL.revokeObjectURL(avatarPreviewUrl);
		avatarPreviewUrl = null;
		avatarFile = null;
		avatarRemoved = true;
		avatarPreview.style.backgroundImage = "";
		avatarPreview.textContent = space.initials;
	});

	avatarInput.addEventListener("change", () => {
		if (avatarPreviewUrl) URL.revokeObjectURL(avatarPreviewUrl);
		avatarPreviewUrl = null;
		avatarFile = avatarInput.files?.[0] ?? null;
		avatarRemoved = false;
		if (avatarFile) {
			avatarPreviewUrl = URL.createObjectURL(avatarFile);
			avatarPreview.style.backgroundImage = `url("${avatarPreviewUrl}")`;
			avatarPreview.style.backgroundSize = "cover";
			avatarPreview.textContent = "";
		}
	});

	avatarRow.append(avatarPreview, changeAvatarBtn, removeAvatarBtn, avatarInput);
	avatarField.append(avatarLabel, avatarRow);

	const nameField = element("div", "s-field");
	const nameLabel = element("label", null, "Space name");
	const nameInput = element("input", "s-inp");
	nameInput.type = "text";
	nameInput.value = space.name;
	nameField.append(nameLabel, nameInput);

	const rawRoom = store.getRoom(spaceId);
	const topicState = rawRoom?.currentState?.getStateEvents?.("m.room.topic", "")?.getContent?.()?.topic ?? "";

	const topicField = element("div", "s-field");
	const topicLabel = element("label", null, "Topic");
	const topicInput = element("textarea", "s-inp");
	topicInput.rows = 2;
	topicInput.value = topicState;
	topicField.append(topicLabel, topicInput);

	const publicRow = element("div", "s-row s-toggle-row");
	publicRow.style.justifyContent = "space-between";
	const publicInfo = element("div");
	publicInfo.append(
		element("div", null, "Public directory listing"),
		element("div", "mono", "Visible in public space exploration")
	);
	publicInfo.lastChild.style.fontSize = "11.5px";
	publicInfo.lastChild.style.color = "var(--text-dim)";
	const publicToggle = element("input", "toggle-sw");
	publicToggle.type = "checkbox";
	try {
		client.getRoomDirectoryVisibility?.(spaceId).then((res) => {
			if (res?.visibility === "public") publicToggle.checked = true;
		}).catch(() => {});
	} catch {}
	publicRow.append(publicInfo, publicToggle);

	const sectionsField = element("div", "s-field");
	sectionsField.append(element("label", null, "Sections"));
	const sectionsNotice = element("div", "mono", "You need permission to manage sections of this space.");
	const sectionsList = element("div", "section-room-list");
	const newSectionButton = element("button", "button sm", "New section");
	newSectionButton.type = "button";
	const openSectionEditor = (sectionId) => {
		openSectionDialog(client, spaceId, sectionId, {
			onUpdated: () => {
				refreshSections();
				onUpdated?.();
			}
		});
	};
	const refreshSections = () => {
		const freshSpace = store.getSpace(spaceId);
		const canManage = canManageSpaceSections(client, spaceId);
		sectionsNotice.hidden = canManage;
		newSectionButton.disabled = !canManage;
		const namedSections = (freshSpace?.sections ?? []).filter((candidate) => candidate.name);
		sectionsList.replaceChildren(...namedSections.map((section) => {
			const row = element("div", "section-room-row");
			const configureButton = element("button", "button sm", "Configure");
			configureButton.type = "button";
			configureButton.disabled = !canManage;
			configureButton.addEventListener("click", () => openSectionEditor(section.id));
			row.append(element("span", "section-room-name", section.name), configureButton);
			return row;
		}));
		if (namedSections.length === 0) sectionsList.append(element("div", "mono", "No sections yet."));
	};
	newSectionButton.addEventListener("click", () => openSectionEditor(null));
	sectionsField.append(sectionsNotice, sectionsList, newSectionButton);
	refreshSections();

	const dangerZone = element("div", "danger-zone");
	dangerZone.append(element("b", null, "Danger Zone"));
	dangerZone.append(element("p", null, "Leaving this space will remove your access to it."));

	const leaveBtn = element("button", "button sm danger", "Leave & forget space");
	leaveBtn.type = "button";
	leaveBtn.addEventListener("click", async () => {
		if (!confirm(`Leave and forget space ${space.name}?`)) return;
		try {
			await client.leave(spaceId);
			await client.forget(spaceId).catch(() => {});
			dialog.close();
			onUpdated?.();
		} catch (err) {
			alert(`Failed: ${err?.message || err}`);
		}
	});
	dangerZone.append(leaveBtn);

	body.append(avatarField, nameField, topicField, publicRow, sectionsField, dangerZone);

	const foot = element("div", "settings-foot");
	const cancelBtn = element("button", "button", "Cancel");
	cancelBtn.type = "button";
	cancelBtn.addEventListener("click", () => dialog.close());

	const saveBtn = element("button", "button media-cache-primary", "Save changes");
	saveBtn.type = "button";
	saveBtn.addEventListener("click", async () => {
		saveBtn.disabled = true;
		saveBtn.textContent = "Saving…";
		try {
			const newName = nameInput.value.trim();
			const newTopic = topicInput.value.trim();

			if (newName && newName !== space.name) {
				await client.setRoomName(spaceId, newName);
			}
			if (newTopic !== topicState) {
				await client.setRoomTopic(spaceId, newTopic);
			}
			if (avatarFile && client?.uploadContent) {
				const uploaded = await client.uploadContent(avatarFile);
				if (uploaded?.content_uri) {
					await client.sendStateEvent(spaceId, "m.room.avatar", { url: uploaded.content_uri }, "");
				}
			} else if (avatarRemoved) {
				await client.sendStateEvent(spaceId, "m.room.avatar", {}, "").catch(() => {});
			}
			if (client.setRoomDirectoryVisibility) {
				await client.setRoomDirectoryVisibility(spaceId, publicToggle.checked ? "public" : "private").catch(() => {});
			}
			dialog.close();
			onUpdated?.();
		} catch (err) {
			saveBtn.disabled = false;
			saveBtn.textContent = "Save changes";
			alert(`Failed to save: ${err?.message || err}`);
		}
	});

	foot.append(cancelBtn, saveBtn);
	dialog.append(head, body, foot);
	showDialog(dialog);
};
