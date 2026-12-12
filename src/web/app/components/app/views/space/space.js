import { store, uiState } from "../../../../scripts/matrix/store.js";

import { bindRoomList, cleanupRoomList, currentRoomIds, renderRoomList, selectRoom, clearSelectedRoom } from "../shared/room-list.js";

export const renderSpace = async (container, spaceId) => {
	uiState.view = "space";
	uiState.spaceId = spaceId ?? store.getSpaces()[0]?.id ?? null;

	bindRoomList(container);
	renderRoomList(container);

	const firstRoomId = currentRoomIds()[0];
	if (firstRoomId) selectRoom(container, firstRoomId);
	else clearSelectedRoom(container);

	return {
		cleanup: cleanupRoomList,
		title: store.getSpace(uiState.spaceId)?.name ?? "FLow"
	};
};
