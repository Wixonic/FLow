import { uiState } from "../../../../scripts/matrix/store.js";

import { bindRoomList, cleanupRoomList, currentRoomIds, renderRoomList, selectRoom, clearSelectedRoom } from "../shared/room-list.js";

export const renderDirectMessages = async (container) => {
	uiState.view = "dm";

	bindRoomList(container);
	renderRoomList(container);

	const firstRoomId = currentRoomIds()[0];
	if (firstRoomId) selectRoom(container, firstRoomId);
	else clearSelectedRoom(container);

	return {
		cleanup: cleanupRoomList,
		title: "Direct Messages"
	};
};
