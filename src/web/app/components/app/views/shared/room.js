import { store, uiState } from "../../../../scripts/matrix/store.js";
import { ComposerController } from "./composer-controller.js";
import { MembersPanel } from "./members-panel.js";
import { RoomHeader } from "./room-header.js";
import { bindRoomMessageEvents } from "./room-message-events.js";
import { TimelineController } from "./timeline-controller.js";
import { TypingIndicator } from "./typing-indicator.js";

export const displayRoom = (container, room_id) => {
	const sdk_room = store.getRoom(room_id);
	const room = store.getRoomView(room_id);
	if (!sdk_room || !room) return () => {};

	const header = container.querySelector(".header");
	const messages = container.querySelector(".messages");
	const members = container.querySelector(".members");
	uiState.roomId = room_id;

	const room_header = new RoomHeader(header, room_id);
	const members_panel = new MembersPanel(members, room_id);
	const typing = new TypingIndicator(container.querySelector(".typing-bar"), room_id);
	room_header.refresh();
	const timeline = new TimelineController(container, room_id, sdk_room, room);
	const composer = new ComposerController(container, room_id, room, timeline, typing);
	const unbind_messages = bindRoomMessageEvents(messages, room_id, sdk_room, timeline, composer);
	members_panel.refresh();
	typing.render();

	const unsubscribe = store.subscribe((descriptor) => {
		if (descriptor.type === "user" && sdk_room.getMember?.(descriptor.userId)) {
			room_header.refresh();
			members_panel.refresh();
		}
		if (descriptor.roomId !== room_id) return;
		switch (descriptor.type) {
			case "typing":
				typing.render();
				break;
			case "members":
				members_panel.refresh();
				typing.render();
				break;
			case "structure":
				room_header.refresh();
				members_panel.refresh();
				break;
			default:
				timeline.update(descriptor);
		}
	});

	return () => {
		unsubscribe();
		unbind_messages();
		typing.dispose();
		composer.dispose();
		timeline.dispose();
		header.replaceChildren();
		members.replaceChildren();
		if (uiState.roomId === room_id) uiState.roomId = null;
	};
};
