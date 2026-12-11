import { directMessages, rooms, state } from "../../../../scripts/data.js";

import { bindRoomList, cleanupRoomList, renderRoomList, selectRoom } from "../shared/room-list.js";

export const renderDirectMessages = async (container) => {
	state.view = "dm";

	bindRoomList(container);
	renderRoomList(container);

	if (directMessages.length > 0) selectRoom(container, rooms[directMessages[0]]);

	return {
		cleanup: cleanupRoomList,
		title: "Direct Messages"
	};
};