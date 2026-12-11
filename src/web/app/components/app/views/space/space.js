import { rooms, state } from "../../../../scripts/data.js";

import { bindRoomList, cleanupRoomList, renderRoomList, selectRoom } from "../shared/room-list.js";

export const renderSpace = async (container, space) => {
	state.view = "space";
	state.spaceId = space.id;

	bindRoomList(container);
	renderRoomList(container);

	const firstSection = space.sections.find((section) => section.rooms.length > 0);
	if (firstSection) selectRoom(container, rooms[firstSection.rooms[0]]);

	return {
		cleanup: cleanupRoomList,
		title: space.name
	};
};