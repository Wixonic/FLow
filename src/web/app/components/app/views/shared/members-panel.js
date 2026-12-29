import { element } from "../../../../scripts/lib/element.js";
import { applyIcon } from "../../../../scripts/lib/icon.js";
import { store } from "../../../../scripts/matrix/store.js";
import { userAvatar } from "./user.js";
import { MEDIA_QUERIES, PANEL_BOUNDS, PRESENCE_ONLINE_STATES, STORAGE_KEYS } from "../../../../scripts/config.js";
import { local_storage } from "../../../../../shared/storage.js";
import { PanelResizer } from "../../../../scripts/lib/panel-resizer.js";
import { closeAllDrawers } from "../../../../scripts/lib/drawers.js";
import { getFlowProfiles } from "../../../../scripts/lib/flow-profile.js";
import { openProfilePopover } from "../../../../scripts/lib/profile-popover.js";

const clampWidth = (width, maximum = PANEL_BOUNDS.members_max_width_px) => Math.min(maximum, Math.max(PANEL_BOUNDS.members_min_width_px, width));

const createMembersResizer = (members) => {
	const room_container = members.parentElement;
	return new PanelResizer({
		panel_element: members,
		class_name: "members-resizer",
		dragging_element: room_container,
		dragging_class: "members-dragging",
		css_variable: "--members-width",
		media_query: MEDIA_QUERIES.desktop_members,
		compute_width: (event, { start_x, start_width }) => {
			const rooms_width = room_container.querySelector(".rooms")?.getBoundingClientRect().width ?? 0;
			const maximum = clampWidth(room_container.clientWidth - rooms_width - PANEL_BOUNDS.members_min_channel_width_px);
			return clampWidth(Math.round(start_width + start_x - event.clientX), maximum);
		},
		on_resize_end: (width) => local_storage.setItem(STORAGE_KEYS.members_width, width)
	}).getElement();
};

const renderMembers = (members, room_id, views) => {
	members.replaceChildren();
	const joined_count = store.getRoomView(room_id)?.membersCount ?? views.length;
	const online_count = views.filter((member) => PRESENCE_ONLINE_STATES.includes(member.presence)).length;
	const members_head = element("div", "members-head");
	members_head.append(element("div", "members-title", `${joined_count} member${joined_count === 1 ? "" : "s"} - ${online_count} online`));
	// Drawer modes only (CSS): on phone/tablet the header's members
	// toggle sits under this panel, so the panel needs its own exit.
	const members_close = element("button", "members-close");
	members_close.type = "button";
	members_close.setAttribute("aria-label", "Close members");
	void applyIcon(members_close, "x");
	members_close.addEventListener("click", () => closeAllDrawers(members.closest(".room-container") ?? members));
	members_head.append(members_close);
	members.append(members_head);
	members.append(createMembersResizer(members));

	for (const member of views) {
		const invited = member.membership === "invite";
		const row = element("button", `member${member.presence === "offline" || invited ? " offline" : ""}`);
		row.type = "button";
		row.setAttribute("tooltip", `${member.id}${invited ? " (invited)" : ""}`);

		const name_element = element("span", "name", member.name);
		name_element.dataset.userId = member.id;
		row.append(userAvatar(member), name_element);
		if (member.ghost) {
			const discord_ghost = element("span", "discord-ghost");
			discord_ghost.setAttribute("role", "img");
			discord_ghost.setAttribute("aria-label", "Discord ghost");
			void applyIcon(discord_ghost, "discord");
			row.append(discord_ghost);
		}
		row.addEventListener("click", () => { void openProfilePopover({ anchor: row, userId: member.id, roomId: room_id }); });

		// Power levels replace Discord roles; only admins get a mark.
		if (member.powerLevel >= 100) {
			const power_level = element("span", "power-level");
			power_level.setAttribute("tooltip", "Room admin");
			void applyIcon(power_level, "shield");
			row.append(power_level);
		}

		members.append(row);
	}

	// FLow name colours when the member has a profile colour (lazy
	// batch fetch, cached; absent until the profile endpoint exists).
	void getFlowProfiles(store.client, views.map((member) => member.id)).then((profiles) => {
		if (!members.isConnected) return;
		members.querySelectorAll(".member .name").forEach((name_element) => {
			const record = profiles.get(name_element.dataset.userId);
			if (record?.nameColour) name_element.style.color = record.nameColour;
		});
	}).catch(() => {});
};

export class MembersPanel {
	signature = "";

	constructor(root, room_id) {
		this.root = root;
		this.room_id = room_id;
		const width = local_storage.getItem(STORAGE_KEYS.members_width);
		if (width && /^\d+px$/.test(width)) {
			document.querySelector(".flow-app")?.style.setProperty("--members-width", `${clampWidth(Number.parseInt(width, 10))}px`);
		}
		root.parentElement.classList.toggle("members-collapsed", local_storage.getItem(STORAGE_KEYS.members_visible) === "false");
	}

	refresh() {
		const { root: members, room_id: room_id } = this;
		const views = store.getMembers(room_id);
		const signature = JSON.stringify({
			count: store.getRoomView(room_id)?.membersCount ?? views.length,
			members: views.map((member) => [member.id, member.name, member.presence, member.powerLevel, member.avatarUrl ?? "", member.membership ?? "", member.ghost ? 1 : 0]),
		});
		if (signature === this.signature) return;
		this.signature = signature;
		renderMembers(members, room_id, views);
	}
}
