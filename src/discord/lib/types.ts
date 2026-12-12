// Minimal Discord API shapes (gateway + REST), only the fields the bridge
// reads. Everything else is ignored, so unknown/extra fields are welcome.

export interface DiscordUser {
	id: string;
	username: string;
	global_name?: string | null;
	discriminator?: string;
	avatar?: string | null;
	bot?: boolean;
};

export interface DiscordRole {
	id: string;
	name: string;
	permissions?: string;
};

export interface DiscordGuild {
	id: string;
	name: string;
	icon?: string | null;
	owner_id?: string;
	channels?: DiscordChannel[];
	roles?: DiscordRole[];
};

export interface DiscordChannel {
	id: string;
	guild_id?: string;
	name: string;
	topic?: string | null;
	type: number;
	position?: number;
};

export interface DiscordEmbed {
	title?: string;
	description?: string;
	url?: string;
};

export interface DiscordAttachment {
	id: string;
	filename: string;
	url: string;
	content_type?: string;
	size?: number;
	width?: number;
	height?: number;
};

export interface DiscordMessageReference {
	message_id?: string;
	channel_id?: string;
};

export interface DiscordMessage {
	id: string;
	channel_id: string;
	guild_id?: string;
	author: DiscordUser;
	content: string;
	type: number;
	embeds?: DiscordEmbed[];
	attachments?: DiscordAttachment[];
	mentions?: DiscordUser[];
	mention_roles?: string[];
	referenced_message?: DiscordMessage | null;
	message_reference?: DiscordMessageReference | null;
	webhook_id?: string;
	edited_timestamp?: string | null;
	timestamp?: string;
};

export interface DiscordPartialMessage {
	id: string;
	channel_id: string;
	guild_id?: string;
	content?: string;
	embeds?: DiscordEmbed[];
	attachments?: DiscordAttachment[];
	author?: DiscordUser;
	edited_timestamp?: string | null;
	type?: number;
};

export interface DiscordInteractionOption {
	name: string;
	type?: number;
	value?: unknown;
	options?: DiscordInteractionOption[];
};

export interface DiscordInteraction {
	id: string;
	token: string;
	type: number;
	guild_id?: string;
	channel_id?: string;
	member?: { user?: { id: string }; roles?: string[] };
	user?: { id: string };
	data?: {
		name?: string;
		options?: DiscordInteractionOption[];
	};
};

export type OutboxKind =
	| "ensure_guild"
	| "ensure_channel"
	| "message_create"
	| "message_update"
	| "message_delete"
	| "reaction_add"
	| "reaction_remove";

export interface OutboxRow {
	id: number;
	kind: OutboxKind;
	guildId: string | null;
	channelId: string | null;
	discordMessageId: string | null;
	dedupeKey: string;
	payload: unknown;
	attempts: number;
	nextAttemptAt: number;
	dead: boolean;
	lastError: string | null;
	createdAt: number;
};
