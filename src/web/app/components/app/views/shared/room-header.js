import { element } from "../../../../scripts/lib/element.js";
import { applyIcon } from "../../../../scripts/lib/icon.js";
import { store } from "../../../../scripts/matrix/store.js";
import { roomIcon } from "./room-icon.js";
import { MEDIA_QUERIES, STORAGE_KEYS } from "../../../../scripts/config.js";
import { local_storage } from "../../../../../shared/storage.js";
import { setRoomsToggleIcon, syncDrawerBackdrop } from "../../../../scripts/lib/drawers.js";
import { createRoomModerationButton } from "../../../../scripts/lib/moderation.js";

const renderHeader = (header, room) => {
	header.replaceChildren();
	header.append(roomIcon(room), element("div", "name", room.name));

	if (room.topic) {
		header.append(element("div", "separator", "|"), element("div", "topic", room.topic));
	}

	// No member count in the header: the count lives in the members
	// panel title only (see renderMembers). The members button toggles
	// the panel at every width: column collapse on desktop, drawer
	// mutually exclusive with the rooms drawer on tablet/phone.
	const members_button = element("button", "header-members-button");
	members_button.type = "button";
	members_button.setAttribute("tooltip", "Members");
	members_button.setAttribute("aria-label", "Members");
	void applyIcon(members_button, "user-list");
	const initial_room_container = header.closest(".room-container");
	const members_initially_visible = window.matchMedia(MEDIA_QUERIES.tablet_or_smaller).matches
		? initial_room_container?.querySelector(".members")?.classList.contains("open") ?? false
		: !(initial_room_container?.classList.contains("members-collapsed") ?? false);
	members_button.setAttribute("aria-expanded", String(members_initially_visible));
	members_button.addEventListener("click", () => {
		const root = header.closest(".room-container");
		const panel = root?.querySelector(".members");
		if (!panel) return;
		if (window.matchMedia(MEDIA_QUERIES.tablet_or_smaller).matches) {
			const open = panel.classList.toggle("open");
			members_button.setAttribute("aria-expanded", String(open));
			if (open) {
				root.querySelector(".rooms")?.classList.remove("open");
				setRoomsToggleIcon(root, false);
			}
			syncDrawerBackdrop(root);
		} else {
			const collapsed = root.classList.toggle("members-collapsed");
			members_button.setAttribute("aria-expanded", String(!collapsed));
			local_storage.setItem(STORAGE_KEYS.members_visible, !collapsed);
		}
	});
	const moderation_button = createRoomModerationButton(store.client, room.id);
	header.append(element("div", "spacer"), ...(moderation_button ? [moderation_button] : []), members_button);
};

export class RoomHeader {
	signature = "";

	constructor(root, room_id) {
		this.root = root;
		this.room_id = room_id;
	}

	refresh() {
		const { root: header, room_id: room_id } = this;
		const view = store.getRoomView(room_id);
		if (!view) return;
		const signature = [view.name, view.topic ?? "", view.encrypted ? 1 : 0, view.public ? 1 : 0, view.bridged ? 1 : 0, view.kind, view.avatarUrl ?? "", view.peer ? (store.getUserView(room_id, view.peer)?.presence ?? "") : ""].join("|");
		if (signature === this.signature) return;
		this.signature = signature;
		renderHeader(header, view);
	}
}
