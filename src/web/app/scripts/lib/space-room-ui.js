// Modal & UI helper for Spaces, Rooms, Settings and Explore Directory.
// Implements the exact design validated in docs/mockup-features.html.

import { showDialog } from "./media-cache-ui.js";
import { store } from "../matrix/store.js";

const element = (tag, className, text) => {
	const node = document.createElement(tag);
	if (className) node.classList.add(...className.split(" "));
	if (text !== undefined) node.textContent = text;
	return node;
};

const mxcHttp = (client, mxc, width = 96, height = 96) => {
	if (!mxc || !client?.mxcUrlToHttp) return null;
	try {
		return client.mxcUrlToHttp(mxc, width, height, "crop", false, false, true);
	} catch {
		return null;
	}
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
export const openCreateRoomDialog = (client, spaceId, onCreated) => {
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
				await client.sendStateEvent(spaceId, "m.space.child", { via: [serverName], suggested: true }, roomId).catch(() => {});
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
	const h4 = element("h4", null, `Room Settings • #${room.name}`);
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

	body.append(avatarField, nameField, topicField, publicRow, dangerZone);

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
	const h4 = element("h4", null, `Space Settings • ${space.name}`);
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

	body.append(avatarField, nameField, topicField, publicRow, dangerZone);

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

// --- 5. Explore Rooms / Spaces Directory Dialog ---
export const openExploreRoomsDialog = (client, { onJoined } = {}) => {
	const dialog = element("dialog", "media-cache-dialog");
	dialog.style.width = "min(680px, calc(100vw - 2rem))";
	dialog.style.height = "min(560px, calc(100vh - 2rem))";

	const head = element("div", "settings-top");
	const h4 = element("h4", null, "Explore Rooms & Spaces");
	const closeBtn = element("button", "button", "×");
	closeBtn.type = "button";
	closeBtn.addEventListener("click", () => dialog.close());
	head.append(h4, closeBtn);

	const body = element("div", "settings-body");
	body.style.padding = "14px";

	const toolbar = element("div", "explore-topbar");
	toolbar.style.display = "flex";
	toolbar.style.gap = "10px";
	toolbar.style.marginBottom = "12px";

	const searchInput = element("input", "s-inp");
	searchInput.type = "text";
	searchInput.placeholder = "Search public spaces or rooms…";
	searchInput.style.flex = "1";

	const filterSeg = element("div", "seg");
	const spacesTab = element("button", "button active", "Spaces");
	const allTab = element("button", "button", "All Rooms");
	filterSeg.append(spacesTab, allTab);
	toolbar.append(searchInput, filterSeg);

	let activeFilter = "spaces"; // "spaces" | "all"
	spacesTab.addEventListener("click", () => {
		spacesTab.classList.add("active");
		allTab.classList.remove("active");
		activeFilter = "spaces";
		fetchRooms();
	});
	allTab.addEventListener("click", () => {
		allTab.classList.add("active");
		spacesTab.classList.remove("active");
		activeFilter = "all";
		fetchRooms();
	});

	const grid = element("div");
	grid.style.display = "grid";
	grid.style.gridTemplateColumns = "repeat(auto-fill, minmax(280px, 1fr))";
	grid.style.gap = "12px";
	grid.style.maxHeight = "400px";
	grid.style.overflowY = "auto";

	body.append(toolbar, grid);

	let currentSince = undefined;

	const fetchRooms = async (searchTerm = "") => {
		grid.innerHTML = "<div style='color:var(--text-dim); padding:20px; grid-column:1/-1; text-align:center;'>Loading public directory…</div>";
		try {
			const query = {};
			if (searchTerm.trim()) {
				query.filter = { generic_search_term: searchTerm.trim() };
			}
			const response = await client.publicRooms(query);
			const chunk = response?.chunk ?? [];

			const filtered = chunk.filter((room) => {
				const isSp = room.room_type === "m.space" || room.space === true;
				if (activeFilter === "spaces") return isSp;
				return true;
			});

			grid.innerHTML = "";
			if (filtered.length === 0) {
				grid.innerHTML = "<div style='color:var(--text-dim); padding:30px; grid-column:1/-1; text-align:center;'>No public spaces or rooms found.</div>";
				return;
			}

			for (const room of filtered) {
				const card = element("div", "explore-card");
				card.style.border = "1px solid var(--line)";
				card.style.borderRadius = "var(--radius-md)";
				card.style.padding = "12px";
				card.style.background = "var(--surface-1)";
				card.style.display = "flex";
				card.style.flexDirection = "column";
				card.style.gap = "8px";

				const ecHeader = element("div");
				ecHeader.style.display = "flex";
				ecHeader.style.alignItems = "flex-start";
				ecHeader.style.gap = "10px";

				const av = element("div", null, (room.name || room.canonical_alias || "?")[0]?.toUpperCase());
				av.style.width = "36px";
				av.style.height = "36px";
				av.style.borderRadius = "var(--radius-md)";
				av.style.background = "hsl(210 45% 40%)";
				av.style.display = "flex";
				av.style.alignItems = "center";
				av.style.justifyContent = "center";
				av.style.fontWeight = "700";
				av.style.flex = "none";
				if (room.avatar_url) {
					const httpUrl = mxcHttp(client, room.avatar_url, 64, 64);
					if (httpUrl) {
						av.style.backgroundImage = `url("${httpUrl}")`;
						av.style.backgroundSize = "cover";
						av.textContent = "";
					}
				}

				const meta = element("div");
				meta.style.minWidth = "0";
				meta.style.flex = "1";
				const nameEl = element("div", null, room.name || room.canonical_alias || room.room_id);
				nameEl.style.fontWeight = "700";
				nameEl.style.fontSize = "13px";
				nameEl.style.whiteSpace = "nowrap";
				nameEl.style.overflow = "hidden";
				nameEl.style.textOverflow = "ellipsis";

				const serverEl = element("div", "mono", room.room_id.split(":")[1] || "flow.wixonic.fr");
				serverEl.style.fontSize = "10px";
				serverEl.style.color = "var(--text-dim)";
				meta.append(nameEl, serverEl);
				ecHeader.append(av, meta);

				const topicEl = element("div", null, room.topic || "No description provided.");
				topicEl.style.fontSize = "11.5px";
				topicEl.style.color = "var(--text-dim)";
				topicEl.style.lineHeight = "1.35";
				topicEl.style.display = "-webkit-box";
				topicEl.style.webkitLineClamp = "3";
				topicEl.style.webkitBoxOrient = "vertical";
				topicEl.style.overflow = "hidden";

				const foot = element("div");
				foot.style.display = "flex";
				foot.style.alignItems = "center";
				foot.style.justifyContent = "space-between";
				foot.style.marginTop = "auto";
				foot.style.paddingTop = "8px";
				foot.style.borderTop = "1px solid var(--line)";
				foot.style.fontSize = "11px";
				foot.style.color = "var(--text-dim)";

				const membersCount = element("span", null, `${room.num_joined_members ?? 1} members`);

				const isJoined = store.getRoom(room.room_id) != null;
				const joinBtn = element("button", "button sm", isJoined ? "Open" : "Join");
				if (!isJoined) joinBtn.classList.add("media-cache-primary");

				joinBtn.addEventListener("click", async () => {
					joinBtn.disabled = true;
					joinBtn.textContent = "Joining…";
					try {
						if (!isJoined) {
							await store.joinRoom(room.room_id);
						}
						dialog.close();
						onJoined?.(room.room_id);
					} catch (err) {
						joinBtn.disabled = false;
						joinBtn.textContent = "Retry";
						alert(`Failed to join: ${err?.message || err}`);
					}
				});

				foot.append(membersCount, joinBtn);
				card.append(ecHeader, topicEl, foot);
				grid.append(card);
			}
		} catch (err) {
			grid.innerHTML = `<div style='color:var(--error); padding:20px; grid-column:1/-1; text-align:center;'>Failed to load directory: ${err?.message || err}</div>`;
		}
	};

	let debounceTimer = null;
	searchInput.addEventListener("input", () => {
		clearTimeout(debounceTimer);
		debounceTimer = setTimeout(() => {
			fetchRooms(searchInput.value);
		}, 300);
	});

	fetchRooms();

	dialog.append(head, body);
	showDialog(dialog);
};
