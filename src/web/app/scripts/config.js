export const MEDIA_QUERIES = Object.freeze({
	phone: "(max-width: 38rem)",
	tablet_or_smaller: "(max-width: 50rem)",
	desktop_members: "(min-width: 50.01rem)",
	desktop_rooms: "(min-width: 38.01rem)"
});

export const STORAGE_KEYS = Object.freeze({
	add_account: "flow.addAccount.v1",
	room_list_width: "flow:room-list-width",
	members_width: "flow:members-width",
	members_visible: "flow:members-visible",
	emoji_recents: "flow.emoji.recents.v1"
});

export const PANEL_BOUNDS = Object.freeze({
	room_list_min_width_px: 192,
	room_list_max_width_px: 448,
	members_min_width_px: 192,
	members_max_width_px: 320, // --members-max-width in app/main.css
	members_min_channel_width_px: 320 // --members-min-channel-width in app/main.css
});

export const TIMELINE_CONFIG = Object.freeze({
	initial_window: 100,
	page_size: 50,
	group_window_ms: 5 * 60_000,
	time_divider_gap_ms: 3_600_000,
	pagination_threshold_px: 160,
	pin_bottom_release_px: 36,
	pin_bottom_snap_px: 8,
	short_room_max_pages: 6,
	jump_max_pages: 40,
	composer_max_height_px: 200
});

export const TYPING_CONFIG = Object.freeze({ refresh_ms: 2500, timeout_ms: 4000 });

export const PRESENCE_ONLINE_STATES = Object.freeze(["online", "dnd", "live"]);
