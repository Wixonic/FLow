import { EVENT_TYPE, HOME_SPACE_ID, HOME_SPACE_NAME, SPACE_SECTION_FIELD, compareStrings, directMessageRooms, initialsOf, isSpace, joinedRooms, localpartOf, roomView, stateEvent } from "./room-mapping.js";

// MSC1772 ordering, simplified subset: children with a valid `order`
// (1-50 chars of [0-9A-Za-z_-]) sort lexicographically by it first, then
// the remaining children, both groups tie-broken by room id. The
// `suggested` flag does not affect joined-room ordering here.
const ORDER_PATTERN = /^[0-9A-Za-z_-]+$/;
export const isValidSpaceOrder = (order) => typeof order === "string" && order.length >= 1 && order.length <= 50 && ORDER_PATTERN.test(order);

export const sortSpaceChildren = (children) => [...children].sort((a, b) => {
	const a_valid = isValidSpaceOrder(a.order);
	const b_valid = isValidSpaceOrder(b.order);
	if (a_valid && b_valid) return compareStrings(a.order, b.order) || compareStrings(a.roomId, b.roomId);
	if (a_valid) return -1;
	if (b_valid) return 1;
	return compareStrings(a.roomId, b.roomId);
}).map((child) => child.roomId);

const compareByOrderThen = (tie_break) => (a, b) => {
	const a_valid = isValidSpaceOrder(a.order);
	const b_valid = isValidSpaceOrder(b.order);
	if (a_valid && b_valid) return compareStrings(a.order, b.order) || tie_break(a, b);
	if (a_valid) return -1;
	if (b_valid) return 1;
	return tie_break(a, b);
};

// Section orders are written by the section dialog as zero-padded
// indices so lexicographic order matches display order (MSC1772
// space orders share the same alphabet/length constraints).
export const spaceOrderForIndex = (index) => String(Math.max(0, Math.floor(index))).padStart(4, "0");

const spaceChildren = (room) => {
	const events = stateEvent(room, EVENT_TYPE.spaceChild) ?? [];
	const children = [];
	for (const event of events) {
		const room_id = event.getStateKey?.();
		const content = event.getContent?.() ?? {};
		// An empty content means the child was removed from the space.
		if (!room_id || !content || Object.keys(content).length === 0) continue;
		children.push({
			roomId: room_id,
			order: content.order,
			suggested: content.suggested === true,
			via: Array.isArray(content.via) ? content.via.filter((entry) => typeof entry === "string" && entry) : [],
			sectionId: typeof content[SPACE_SECTION_FIELD] === "string" && content[SPACE_SECTION_FIELD] ? content[SPACE_SECTION_FIELD] : null
		});
	}
	return children;
};

// One named section of a space: state_key is the stable section id,
// content is { name, order }. Empty content (deleted section) and
// nameless events are ignored; rooms pointing at a deleted section
// fall back to the unsectioned group in computeSpaces.
const spaceSections = (room) => {
	const events = stateEvent(room, EVENT_TYPE.spaceSection) ?? [];
	const sections = [];
	for (const event of events) {
		const id = event.getStateKey?.();
		const content = event.getContent?.() ?? {};
		const name = typeof content.name === "string" ? content.name.trim() : "";
		if (!id || !name) continue;
		sections.push({ id, name, order: content.order });
	}
	return sections.sort(compareByOrderThen((a, b) => a.name.localeCompare(b.name) || compareStrings(a.id, b.id)));
};

export const spaceChildEntry = (room, room_id) =>
	spaceChildren(room).find((child) => child.roomId === room_id) ?? null;

// Section management is shared space state: it needs permission to
// send both the section definitions and the child assignments.
export const canManageSpaceSections = (client, space_id) => {
	const room = client?.getRoom?.(space_id) ?? null;
	const self_id = client?.getUserId?.() ?? null;
	if (!room || !self_id) return false;
	const maySend = (type) => {
		try {
			return room.currentState?.maySendStateEvent?.(type, self_id) === true;
		} catch {
			return false;
		}
	};
	return maySend(EVENT_TYPE.spaceSection) && maySend(EVENT_TYPE.spaceChild);
};

// Joined spaces in rail order (alphabetical — Matrix defines no global
// space order), each with its joined, non-space, non-DM child rooms in
// m.space.child order, grouped into the space's named sections
// (shared fr.wixonic.flow.space_section state) followed by one
// trailing unsectioned group. Joined rooms that belong to no space
// and are not DMs surface in a virtual "Home" space so a fresh
// account (or a matrix.org login without spaces) is not faced with
// an empty app; the virtual entry disappears as soon as every room
// is covered by a real space or a DM.
export const computeSpaces = (client) => {
	const rooms = joinedRooms(client);
	const dm_ids = new Set(
		directMessageRooms(client).map(({ roomId: room_id }) => room_id)
	);
	const by_id = new Map(rooms.map((room) => [room.roomId, room]));

	const covered_ids = new Set();
	const spaces = [];
	for (const room of rooms.filter(isSpace)) {
		const children = spaceChildren(room);
		for (const child of children) covered_ids.add(child.roomId);
		const visible = children
			.filter((child) => {
				const target = by_id.get(child.roomId);
				return target && !isSpace(target) && !dm_ids.has(child.roomId);
			})
			.sort(compareByOrderThen((a, b) => compareStrings(a.roomId, b.roomId)));
		const section_defs = spaceSections(room);
		const rooms_by_section = new Map(section_defs.map((section) => [section.id, []]));
		const unsectioned = [];
		for (const child of visible) {
			if (child.sectionId && rooms_by_section.has(child.sectionId)) rooms_by_section.get(child.sectionId).push(child.roomId);
			else unsectioned.push(child.roomId);
		}
		const sections = section_defs.map((section) => ({
			id: section.id,
			name: section.name,
			order: section.order ?? null,
			rooms: rooms_by_section.get(section.id) ?? []
		}));
		if (sections.length === 0 || unsectioned.length > 0) {
			sections.push({ id: null, name: null, order: null, rooms: unsectioned });
		}
		const view = roomView(client, room);
		spaces.push({
			id: room.roomId,
			name: view?.name ?? localpartOf(room.roomId),
			initials: initialsOf(view?.name, room.roomId),
			avatarUrl: view?.avatarUrl ?? null,
			virtual: false,
			sections
		});
	}
	spaces.sort((a, b) => a.name.localeCompare(b.name) || compareStrings(a.id, b.id));

	const orphans = rooms
		.filter((room) => !isSpace(room) && !dm_ids.has(room.roomId) && !covered_ids.has(room.roomId))
		.map((room) => room.roomId)
		.sort((a, b) => compareStrings(roomView(client, by_id.get(a))?.name ?? a, roomView(client, by_id.get(b))?.name ?? b) || compareStrings(a, b));
	if (orphans.length > 0) {
		spaces.unshift({
			id: HOME_SPACE_ID,
			name: HOME_SPACE_NAME,
			initials: initialsOf(HOME_SPACE_NAME),
			avatarUrl: null,
			virtual: true,
			sections: [{ id: null, name: null, order: null, rooms: orphans }]
		});
	}
	return spaces;
};
