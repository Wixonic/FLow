import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { OutboxKind, OutboxRow } from "./types.ts";

// The bridge's own SQLite database: identity/room/message mappings, the
// media cache, bot credentials and the durable outbox. It never touches
// the homeserver database; all Matrix writes go through the internal API.

export interface BridgeUserRow {
	discordId: string;
	userId: string;
	displayName: string | null;
	avatarUrl: string | null;
};

export interface BridgeGuildRow {
	discordId: string;
	roomId: string | null;
	name: string | null;
	enabled: boolean;
	matrixOwnerId: string | null;
};

export interface BridgeChannelRow {
	discordId: string;
	guildId: string;
	roomId: string | null;
	name: string | null;
	topic: string | null;
	backfillCursor: string | null;
	enabled: boolean;
};

export interface BridgeMessageRow {
	discordMessageId: string;
	channelId: string;
	guildId: string | null;
	roomId: string;
	authorDiscordId: string;
	matrixEventId: string;
};

interface OutboxDbRow {
	id: number;
	kind: OutboxKind;
	guild_id: string | null;
	channel_id: string | null;
	discord_message_id: string | null;
	dedupe_key: string;
	payload: string;
	attempts: number;
	next_attempt_at: number;
	dead: number;
	last_error: string | null;
	created_at: number;
};

const mapOutboxRow = (row: OutboxDbRow): OutboxRow => ({
	id: Number(row.id),
	kind: row.kind,
	guildId: row.guild_id,
	channelId: row.channel_id,
	discordMessageId: row.discord_message_id,
	dedupeKey: row.dedupe_key,
	payload: JSON.parse(row.payload) as unknown,
	attempts: Number(row.attempts),
	nextAttemptAt: Number(row.next_attempt_at),
	dead: Number(row.dead) !== 0,
	lastError: row.last_error,
	createdAt: Number(row.created_at)
});

export const hashKey = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);

export class BridgeDatabase {
	readonly connection: DatabaseSync;

	private depth = 0;

	constructor(filePath: string) {
		if (filePath !== ":memory:") mkdirSync(path.dirname(filePath), { recursive: true });

		this.connection = new DatabaseSync(filePath);
		this.connection.exec("PRAGMA journal_mode = WAL;");
		this.connection.exec("PRAGMA busy_timeout = 5000;");
		this.connection.exec("PRAGMA synchronous = NORMAL;");

		this.connection.exec(`
			CREATE TABLE IF NOT EXISTS meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS bridge_users (
				discord_id TEXT PRIMARY KEY,
				user_id TEXT NOT NULL,
				display_name TEXT,
				avatar_url TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS bridge_guilds (
				discord_id TEXT PRIMARY KEY,
				room_id TEXT,
				name TEXT,
				updated_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS bridge_channels (
				discord_id TEXT PRIMARY KEY,
				guild_id TEXT NOT NULL,
				room_id TEXT,
				name TEXT,
				topic TEXT,
				backfill_cursor TEXT,
				updated_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS bridge_messages (
				discord_message_id TEXT PRIMARY KEY,
				channel_id TEXT NOT NULL,
				guild_id TEXT,
				room_id TEXT NOT NULL,
				author_discord_id TEXT NOT NULL,
				matrix_event_id TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS bridge_message_events (
				discord_message_id TEXT NOT NULL,
				matrix_event_id TEXT NOT NULL,
				kind TEXT NOT NULL,
				PRIMARY KEY (discord_message_id, matrix_event_id)
			);
			CREATE TABLE IF NOT EXISTS bridge_reactions (
				discord_message_id TEXT NOT NULL,
				user_discord_id TEXT NOT NULL,
				emoji_key TEXT NOT NULL,
				channel_id TEXT NOT NULL,
				matrix_event_id TEXT NOT NULL,
				PRIMARY KEY (discord_message_id, user_discord_id, emoji_key)
			);
			CREATE TABLE IF NOT EXISTS bridge_media (
				source_hash TEXT PRIMARY KEY,
				content_uri TEXT NOT NULL,
				content_type TEXT NOT NULL,
				size INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS bridge_outbox (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				kind TEXT NOT NULL,
				guild_id TEXT,
				channel_id TEXT,
				discord_message_id TEXT,
				dedupe_key TEXT NOT NULL,
				payload TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				next_attempt_at INTEGER NOT NULL DEFAULT 0,
				dead INTEGER NOT NULL DEFAULT 0,
				last_error TEXT,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS bridge_outbox_dedupe ON bridge_outbox (dedupe_key);
			CREATE INDEX IF NOT EXISTS bridge_outbox_pending ON bridge_outbox (dead, next_attempt_at, id);
		`);

		// Guild/channel pause flags (guild self-service commands). Added
		// after table creation so existing databases upgrade in place.
		this.ensureColumn("bridge_guilds", "enabled", "enabled INTEGER NOT NULL DEFAULT 1");
		this.ensureColumn("bridge_guilds", "matrix_owner_id", "matrix_owner_id TEXT");
		this.ensureColumn("bridge_channels", "enabled", "enabled INTEGER NOT NULL DEFAULT 1");
	};

	private ensureColumn(table: string, column: string, definition: string): void {
		const rows = this.connection.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;

		if (!rows.some((row) => row.name === column)) this.connection.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
	};

	transaction<T>(callback: () => T): T {
		const savepoint = `bridge_savepoint_${this.depth}`;

		if (this.depth === 0) this.connection.exec("BEGIN IMMEDIATE");
		else this.connection.exec(`SAVEPOINT ${savepoint}`);

		this.depth++;

		try {
			const result = callback();

			this.depth--;

			if (this.depth === 0) this.connection.exec("COMMIT");
			else this.connection.exec(`RELEASE ${savepoint}`);

			return result;
		} catch (error) {
			this.depth--;

			if (this.depth === 0) this.connection.exec("ROLLBACK");
			else this.connection.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);

			throw error;
		}
	};

	close(): void {
		this.connection.close();
	};

	// -- meta ----------------------------------------------------------

	getMeta(key: string): string | null {
		const row = this.connection.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
		return row?.value ?? null;
	};

	setMeta(key: string, value: string): void {
		this.connection.prepare(`
			INSERT INTO meta (key, value) VALUES (?, ?)
			ON CONFLICT (key) DO UPDATE SET value = excluded.value
		`).run(key, value);
	};

	// -- users / guilds / channels --------------------------------------

	getUser(discordId: string): BridgeUserRow | undefined {
		const row = this.connection.prepare(`
			SELECT discord_id, user_id, display_name, avatar_url
			FROM bridge_users WHERE discord_id = ?
		`).get(discordId) as { discord_id: string; user_id: string; display_name: string | null; avatar_url: string | null } | undefined;

		return row === undefined ? undefined : {
			discordId: row.discord_id,
			userId: row.user_id,
			displayName: row.display_name,
			avatarUrl: row.avatar_url
		};
	};

	upsertUser(row: BridgeUserRow): void {
		const now = Date.now();
		this.connection.prepare(`
			INSERT INTO bridge_users (discord_id, user_id, display_name, avatar_url, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (discord_id) DO UPDATE SET
				user_id = excluded.user_id,
				display_name = excluded.display_name,
				avatar_url = excluded.avatar_url,
				updated_at = excluded.updated_at
		`).run(row.discordId, row.userId, row.displayName, row.avatarUrl, now, now);
	};

	getGuild(discordId: string): BridgeGuildRow | undefined {
		const row = this.connection.prepare(`
			SELECT discord_id, room_id, name, enabled, matrix_owner_id FROM bridge_guilds WHERE discord_id = ?
		`).get(discordId) as { discord_id: string; room_id: string | null; name: string | null; enabled: number; matrix_owner_id: string | null } | undefined;

		return row === undefined ? undefined : {
			discordId: row.discord_id,
			roomId: row.room_id,
			name: row.name,
			enabled: Number(row.enabled) !== 0,
			matrixOwnerId: row.matrix_owner_id
		};
	};

	listGuilds(): BridgeGuildRow[] {
		const rows = this.connection.prepare(`
			SELECT discord_id, room_id, name, enabled, matrix_owner_id FROM bridge_guilds ORDER BY discord_id
		`).all() as Array<{ discord_id: string; room_id: string | null; name: string | null; enabled: number; matrix_owner_id: string | null }>;

		return rows.map((row) => ({
			discordId: row.discord_id,
			roomId: row.room_id,
			name: row.name,
			enabled: Number(row.enabled) !== 0,
			matrixOwnerId: row.matrix_owner_id
		}));
	};

	setGuildOwnerId(discordId: string, matrixOwnerId: string | null): void {
		this.connection.prepare(`
			UPDATE bridge_guilds SET matrix_owner_id = ?, updated_at = ? WHERE discord_id = ?
		`).run(matrixOwnerId, Date.now(), discordId);
	};

	setGuildEnabled(discordId: string, enabled: boolean): void {
		const result = this.connection.prepare(`
			UPDATE bridge_guilds SET enabled = ?, updated_at = ? WHERE discord_id = ?
		`).run(enabled ? 1 : 0, Date.now(), discordId);

		if (Number(result.changes) === 0) {
			this.connection.prepare(`
				INSERT INTO bridge_guilds (discord_id, room_id, name, enabled, updated_at)
				VALUES (?, NULL, NULL, ?, ?)
			`).run(discordId, enabled ? 1 : 0, Date.now());
		}
	};

	setGuildRoomId(discordId: string, roomId: string | null): void {
		this.connection.prepare(`
			UPDATE bridge_guilds SET room_id = ?, updated_at = ? WHERE discord_id = ?
		`).run(roomId, Date.now(), discordId);
	};

	upsertGuild(row: BridgeGuildRow): void {
		this.connection.prepare(`
			INSERT INTO bridge_guilds (discord_id, room_id, name, updated_at)
			VALUES (?, ?, ?, ?)
			ON CONFLICT (discord_id) DO UPDATE SET
				room_id = COALESCE(excluded.room_id, bridge_guilds.room_id),
				name = COALESCE(excluded.name, bridge_guilds.name),
				updated_at = excluded.updated_at
		`).run(row.discordId, row.roomId, row.name, Date.now());
	};

	getChannel(discordId: string): BridgeChannelRow | undefined {
		const row = this.connection.prepare(`
			SELECT discord_id, guild_id, room_id, name, topic, backfill_cursor, enabled
			FROM bridge_channels WHERE discord_id = ?
		`).get(discordId) as {
			discord_id: string; guild_id: string; room_id: string | null;
			name: string | null; topic: string | null; backfill_cursor: string | null; enabled: number;
		} | undefined;

		return row === undefined ? undefined : {
			discordId: row.discord_id,
			guildId: row.guild_id,
			roomId: row.room_id,
			name: row.name,
			topic: row.topic,
			backfillCursor: row.backfill_cursor,
			enabled: Number(row.enabled) !== 0
		};
	};

	setChannelEnabled(discordId: string, guildId: string, enabled: boolean): void {
		const result = this.connection.prepare(`
			UPDATE bridge_channels SET enabled = ?, updated_at = ? WHERE discord_id = ?
		`).run(enabled ? 1 : 0, Date.now(), discordId);

		if (Number(result.changes) === 0) {
			this.connection.prepare(`
				INSERT INTO bridge_channels (discord_id, guild_id, room_id, name, topic, backfill_cursor, enabled, updated_at)
				VALUES (?, ?, NULL, NULL, NULL, NULL, ?, ?)
			`).run(discordId, guildId, enabled ? 1 : 0, Date.now());
		}
	};

	upsertChannel(row: BridgeChannelRow): void {
		this.connection.prepare(`
			INSERT INTO bridge_channels (discord_id, guild_id, room_id, name, topic, backfill_cursor, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (discord_id) DO UPDATE SET
				guild_id = excluded.guild_id,
				room_id = COALESCE(excluded.room_id, bridge_channels.room_id),
				name = COALESCE(excluded.name, bridge_channels.name),
				topic = COALESCE(excluded.topic, bridge_channels.topic),
				backfill_cursor = COALESCE(excluded.backfill_cursor, bridge_channels.backfill_cursor),
				updated_at = excluded.updated_at
		`).run(row.discordId, row.guildId, row.roomId, row.name, row.topic, row.backfillCursor, Date.now());
	};

	listChannels(): BridgeChannelRow[] {
		const rows = this.connection.prepare(`
			SELECT discord_id, guild_id, room_id, name, topic, backfill_cursor, enabled
			FROM bridge_channels ORDER BY guild_id, discord_id
		`).all() as Array<{
			discord_id: string; guild_id: string; room_id: string | null;
			name: string | null; topic: string | null; backfill_cursor: string | null; enabled: number;
		}>;

		return rows.map((row) => ({
			discordId: row.discord_id,
			guildId: row.guild_id,
			roomId: row.room_id,
			name: row.name,
			topic: row.topic,
			backfillCursor: row.backfill_cursor,
			enabled: Number(row.enabled) !== 0
		}));
	};

	// -- messages ---------------------------------------------------------

	getMessage(discordMessageId: string): BridgeMessageRow | undefined {
		const row = this.connection.prepare(`
			SELECT discord_message_id, channel_id, guild_id, room_id, author_discord_id, matrix_event_id
			FROM bridge_messages WHERE discord_message_id = ?
		`).get(discordMessageId) as {
			discord_message_id: string; channel_id: string; guild_id: string | null;
			room_id: string; author_discord_id: string; matrix_event_id: string;
		} | undefined;

		return row === undefined ? undefined : {
			discordMessageId: row.discord_message_id,
			channelId: row.channel_id,
			guildId: row.guild_id,
			roomId: row.room_id,
			authorDiscordId: row.author_discord_id,
			matrixEventId: row.matrix_event_id
		};
	};

	recordMessage(row: BridgeMessageRow, extraEventIds: readonly string[]): void {
		this.transaction(() => {
			this.connection.prepare(`
				INSERT INTO bridge_messages (discord_message_id, channel_id, guild_id, room_id, author_discord_id, matrix_event_id, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (discord_message_id) DO NOTHING
			`).run(row.discordMessageId, row.channelId, row.guildId, row.roomId, row.authorDiscordId, row.matrixEventId, Date.now());

			const insertEvent = this.connection.prepare(`
				INSERT INTO bridge_message_events (discord_message_id, matrix_event_id, kind)
				VALUES (?, ?, ?) ON CONFLICT (discord_message_id, matrix_event_id) DO NOTHING
			`);

			insertEvent.run(row.discordMessageId, row.matrixEventId, "primary");

			for (const eventId of extraEventIds) insertEvent.run(row.discordMessageId, eventId, "attachment");
		});
	};

	listMessageEventIds(discordMessageId: string): string[] {
		const rows = this.connection.prepare(`
			SELECT matrix_event_id FROM bridge_message_events
			WHERE discord_message_id = ? ORDER BY matrix_event_id
		`).all(discordMessageId) as Array<{ matrix_event_id: string }>;

		return rows.map((row) => row.matrix_event_id);
	};

	deleteMessage(discordMessageId: string): void {
		this.transaction(() => {
			this.connection.prepare("DELETE FROM bridge_messages WHERE discord_message_id = ?").run(discordMessageId);
			this.connection.prepare("DELETE FROM bridge_message_events WHERE discord_message_id = ?").run(discordMessageId);
			this.connection.prepare("DELETE FROM bridge_reactions WHERE discord_message_id = ?").run(discordMessageId);
		});
	};

	// -- reactions --------------------------------------------------------

	getReaction(discordMessageId: string, userDiscordId: string, emojiKey: string): string | undefined {
		const row = this.connection.prepare(`
			SELECT matrix_event_id FROM bridge_reactions
			WHERE discord_message_id = ? AND user_discord_id = ? AND emoji_key = ?
		`).get(discordMessageId, userDiscordId, emojiKey) as { matrix_event_id: string } | undefined;

		return row?.matrix_event_id;
	};

	recordReaction(discordMessageId: string, userDiscordId: string, emojiKey: string, channelId: string, matrixEventId: string): void {
		this.connection.prepare(`
			INSERT INTO bridge_reactions (discord_message_id, user_discord_id, emoji_key, channel_id, matrix_event_id)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (discord_message_id, user_discord_id, emoji_key) DO NOTHING
		`).run(discordMessageId, userDiscordId, emojiKey, channelId, matrixEventId);
	};

	deleteReaction(discordMessageId: string, userDiscordId: string, emojiKey: string): void {
		this.connection.prepare(`
			DELETE FROM bridge_reactions
			WHERE discord_message_id = ? AND user_discord_id = ? AND emoji_key = ?
		`).run(discordMessageId, userDiscordId, emojiKey);
	};

	// -- media cache --------------------------------------------------------

	getMedia(sourceHash: string): string | undefined {
		const row = this.connection.prepare(`
			SELECT content_uri FROM bridge_media WHERE source_hash = ?
		`).get(sourceHash) as { content_uri: string } | undefined;

		return row?.content_uri;
	};

	recordMedia(sourceHash: string, contentUri: string, contentType: string, size: number): void {
		this.connection.prepare(`
			INSERT INTO bridge_media (source_hash, content_uri, content_type, size, created_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (source_hash) DO NOTHING
		`).run(sourceHash, contentUri, contentType, size, Date.now());
	};

	// -- outbox -------------------------------------------------------------

	enqueue(kind: OutboxKind, dedupeKey: string, ids: { guildId?: string; channelId?: string; discordMessageId?: string }, payload: unknown): boolean {
		const existing = this.connection.prepare(`
			SELECT id FROM bridge_outbox WHERE dedupe_key = ? AND dead = 0 LIMIT 1
		`).get(dedupeKey);

		if (existing !== undefined) return false;

		this.connection.prepare(`
			INSERT INTO bridge_outbox (kind, guild_id, channel_id, discord_message_id, dedupe_key, payload, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`).run(kind, ids.guildId ?? null, ids.channelId ?? null, ids.discordMessageId ?? null, dedupeKey, JSON.stringify(payload), Date.now());

		return true;
	};

	nextOutbox(now: number = Date.now()): OutboxRow | undefined {
		const row = this.connection.prepare(`
			SELECT id, kind, guild_id, channel_id, discord_message_id, dedupe_key, payload,
				attempts, next_attempt_at, dead, last_error, created_at
			FROM bridge_outbox
			WHERE dead = 0 AND next_attempt_at <= ?
			ORDER BY id ASC LIMIT 1
		`).get(now) as unknown as OutboxDbRow | undefined;

		return row === undefined ? undefined : mapOutboxRow(row);
	};

	completeOutbox(id: number): void {
		this.connection.prepare("DELETE FROM bridge_outbox WHERE id = ?").run(id);
	};

	failOutbox(id: number, error: string, nextAttemptAt: number, dead: boolean): void {
		this.connection.prepare(`
			UPDATE bridge_outbox
			SET attempts = attempts + 1, next_attempt_at = ?, dead = ?, last_error = ?
			WHERE id = ?
		`).run(nextAttemptAt, dead ? 1 : 0, error.slice(0, 500), id);
	};

	countDeadOutbox(guildId: string): number {
		const row = this.connection.prepare(`
			SELECT COUNT(*) AS n FROM bridge_outbox WHERE guild_id = ? AND dead != 0
		`).get(guildId) as { n: number };

		return Number(row.n);
	};

	// Returns how many dead-lettered ops were cleared. Used by the
	// guild `repair` command so a conflict that dead-lettered an op can
	// be retried fresh instead of staying stuck forever.
	clearDeadOutbox(guildId: string): number {
		const result = this.connection.prepare(`
			DELETE FROM bridge_outbox WHERE guild_id = ? AND dead != 0
		`).run(guildId);

		return Number(result.changes);
	};

	setChannelRoomId(discordId: string, roomId: string | null): void {
		this.connection.prepare(`
			UPDATE bridge_channels SET room_id = ?, updated_at = ? WHERE discord_id = ?
		`).run(roomId, Date.now(), discordId);
	};

	outboxStats(): { pending: number; dead: number } {
		const pending = this.connection.prepare("SELECT COUNT(*) AS n FROM bridge_outbox WHERE dead = 0").get() as { n: number };
		const dead = this.connection.prepare("SELECT COUNT(*) AS n FROM bridge_outbox WHERE dead != 0").get() as { n: number };

		return { pending: Number(pending.n), dead: Number(dead.n) };
	};

	counts(): { users: number; guilds: number; channels: number; messages: number } {
		const count = (table: string): number => {
			const row = this.connection.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
			return Number(row.n);
		};

		return {
			users: count("bridge_users"),
			guilds: count("bridge_guilds"),
			channels: count("bridge_channels"),
			messages: count("bridge_messages")
		};
	};
};
