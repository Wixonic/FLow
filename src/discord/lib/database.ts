import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface PairingCodeRow {
	code_hash: string;
	side: "discord" | "matrix";
	guild_id: string | null;
	discord_channel_id: string | null;
	discord_user_id: string | null;
	matrix_room_id: string | null;
	matrix_user_id: string | null;
	attempts: number;
	expires_at: number;
	created_at: number;
}

export interface ChannelLink {
	discord_channel_id: string;
	guild_id: string;
	matrix_room_id: string;
	webhook_id: string | null;
	webhook_token: string | null;
	linked_by_discord: string | null;
	linked_by_matrix: string | null;
	sync_metadata: number;
	backfill_cursor: string | null;
	created_at: number;
}

export interface MessageLink {
	discord_message_id: string;
	matrix_event_id: string;
	discord_channel_id: string;
	matrix_room_id: string;
	origin: "discord" | "matrix";
	created_at: number;
}

export interface GhostRow {
	discord_user_id: string;
	matrix_user_id: string;
	display_name: string | null;
	avatar_hash: string | null;
	avatar_url: string | null;
}

export class BridgeDatabase {
	readonly connection: DatabaseSync;

	constructor(storageDirectory: string) {
		mkdirSync(storageDirectory, { recursive: true });
		this.connection = new DatabaseSync(path.join(storageDirectory, "bridge.sqlite"));
		this.connection.exec("PRAGMA journal_mode = WAL;");
		this.connection.exec("PRAGMA foreign_keys = ON;");
		this.connection.exec("PRAGMA busy_timeout = 5000;");
		this.connection.exec(`
			CREATE TABLE IF NOT EXISTS pairing_codes (
				code_hash TEXT PRIMARY KEY,
				side TEXT NOT NULL CHECK (side IN ('discord', 'matrix')),
				guild_id TEXT,
				discord_channel_id TEXT,
				discord_user_id TEXT,
				matrix_room_id TEXT,
				matrix_user_id TEXT,
				attempts INTEGER NOT NULL DEFAULT 0,
				expires_at INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS channels (
				discord_channel_id TEXT PRIMARY KEY,
				guild_id TEXT NOT NULL,
				matrix_room_id TEXT NOT NULL UNIQUE,
				webhook_id TEXT,
				webhook_token TEXT,
				linked_by_discord TEXT,
				linked_by_matrix TEXT,
				sync_metadata INTEGER NOT NULL DEFAULT 0,
				backfill_cursor TEXT,
				created_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS messages (
				discord_message_id TEXT PRIMARY KEY,
				matrix_event_id TEXT NOT NULL UNIQUE,
				discord_channel_id TEXT NOT NULL,
				matrix_room_id TEXT NOT NULL,
				origin TEXT NOT NULL CHECK (origin IN ('discord', 'matrix')),
				created_at INTEGER NOT NULL
			);

			CREATE TABLE IF NOT EXISTS ghosts (
				discord_user_id TEXT PRIMARY KEY,
				matrix_user_id TEXT NOT NULL,
				display_name TEXT,
				avatar_hash TEXT,
				avatar_url TEXT
			);

			CREATE TABLE IF NOT EXISTS direct_rooms (
				matrix_user_id TEXT PRIMARY KEY,
				room_id TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS bridge_state (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);

			CREATE TABLE IF NOT EXISTS processed_events (
				event_id TEXT PRIMARY KEY,
				created_at INTEGER NOT NULL
			);

			CREATE INDEX IF NOT EXISTS messages_matrix_event ON messages (matrix_event_id);
			CREATE INDEX IF NOT EXISTS pairing_codes_expires ON pairing_codes (expires_at);
		`);
	}

	close(): void {
		this.connection.close();
	}

	// Pairing codes

	createCode(row: Omit<PairingCodeRow, "attempts" | "created_at">): void {
		this.connection.prepare(`
			INSERT INTO pairing_codes (code_hash, side, guild_id, discord_channel_id, discord_user_id, matrix_room_id, matrix_user_id, attempts, expires_at, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
		`).run(row.code_hash, row.side, row.guild_id, row.discord_channel_id, row.discord_user_id, row.matrix_room_id, row.matrix_user_id, row.expires_at, Date.now());
	}

	findCode(codeHash: string, side: "discord" | "matrix"): PairingCodeRow | undefined {
		return this.connection.prepare("SELECT * FROM pairing_codes WHERE code_hash = ? AND side = ?").get(codeHash, side) as unknown as PairingCodeRow | undefined;
	}

	deleteCode(codeHash: string): void {
		this.connection.prepare("DELETE FROM pairing_codes WHERE code_hash = ?").run(codeHash);
	}

	incrementAttempts(codeHash: string): void {
		this.connection.prepare("UPDATE pairing_codes SET attempts = attempts + 1 WHERE code_hash = ?").run(codeHash);
	}

	clearPendingDiscordCodes(discordChannelId: string, discordUserId: string): void {
		this.connection.prepare("DELETE FROM pairing_codes WHERE side = 'discord' AND discord_channel_id = ? AND discord_user_id = ?").run(discordChannelId, discordUserId);
	}

	pruneExpiredCodes(): void {
		this.connection.prepare("DELETE FROM pairing_codes WHERE expires_at <= ?").run(Date.now());
	}

	// Channels

	linkChannel(link: Omit<ChannelLink, "sync_metadata" | "backfill_cursor" | "created_at">): void {
		this.connection.prepare(`
			INSERT INTO channels (discord_channel_id, guild_id, matrix_room_id, webhook_id, webhook_token, linked_by_discord, linked_by_matrix, sync_metadata, backfill_cursor, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
		`).run(link.discord_channel_id, link.guild_id, link.matrix_room_id, link.webhook_id, link.webhook_token, link.linked_by_discord, link.linked_by_matrix, Date.now());
	}

	getByDiscordChannel(discordChannelId: string): ChannelLink | undefined {
		return this.connection.prepare("SELECT * FROM channels WHERE discord_channel_id = ?").get(discordChannelId) as unknown as ChannelLink | undefined;
	}

	getByMatrixRoom(matrixRoomId: string): ChannelLink | undefined {
		return this.connection.prepare("SELECT * FROM channels WHERE matrix_room_id = ?").get(matrixRoomId) as unknown as ChannelLink | undefined;
	}

	deleteChannel(discordChannelId: string): void {
		this.connection.prepare("DELETE FROM channels WHERE discord_channel_id = ?").run(discordChannelId);
	}

	setSyncMetadata(discordChannelId: string, enabled: boolean): void {
		this.connection.prepare("UPDATE channels SET sync_metadata = ? WHERE discord_channel_id = ?").run(enabled ? 1 : 0, discordChannelId);
	}

	setBackfillCursor(discordChannelId: string, cursor: string | null): void {
		this.connection.prepare("UPDATE channels SET backfill_cursor = ? WHERE discord_channel_id = ?").run(cursor, discordChannelId);
	}

	// Messages

	rememberMessage(row: Omit<MessageLink, "created_at">): void {
		this.connection.prepare(`
			INSERT INTO messages (discord_message_id, matrix_event_id, discord_channel_id, matrix_room_id, origin, created_at)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (discord_message_id) DO NOTHING
		`).run(row.discord_message_id, row.matrix_event_id, row.discord_channel_id, row.matrix_room_id, row.origin, Date.now());
	}

	getByDiscordMessage(discordMessageId: string): MessageLink | undefined {
		return this.connection.prepare("SELECT * FROM messages WHERE discord_message_id = ?").get(discordMessageId) as unknown as MessageLink | undefined;
	}

	getByMatrixEvent(matrixEventId: string): MessageLink | undefined {
		return this.connection.prepare("SELECT * FROM messages WHERE matrix_event_id = ?").get(matrixEventId) as unknown as MessageLink | undefined;
	}

	deleteMessage(discordMessageId: string): void {
		this.connection.prepare("DELETE FROM messages WHERE discord_message_id = ?").run(discordMessageId);
	}

	// Ghosts

	getGhost(discordUserId: string): GhostRow | undefined {
		return this.connection.prepare("SELECT * FROM ghosts WHERE discord_user_id = ?").get(discordUserId) as unknown as GhostRow | undefined;
	}

	listGhosts(): GhostRow[] {
		return this.connection.prepare("SELECT * FROM ghosts").all() as unknown as GhostRow[];
	}

	upsertGhost(row: GhostRow): void {
		this.connection.prepare(`
			INSERT INTO ghosts (discord_user_id, matrix_user_id, display_name, avatar_hash, avatar_url)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (discord_user_id) DO UPDATE SET
				matrix_user_id = excluded.matrix_user_id,
				display_name = COALESCE(excluded.display_name, ghosts.display_name),
				avatar_hash = COALESCE(excluded.avatar_hash, ghosts.avatar_hash),
				avatar_url = COALESCE(excluded.avatar_url, ghosts.avatar_url)
		`).run(row.discord_user_id, row.matrix_user_id, row.display_name, row.avatar_hash, row.avatar_url);
	}

	// Direct rooms with @system

	getDirectRoom(matrixUserId: string): string | undefined {
		const row = this.connection.prepare("SELECT room_id FROM direct_rooms WHERE matrix_user_id = ?").get(matrixUserId) as unknown as { room_id: string } | undefined;
		return row?.room_id;
	}

	setDirectRoom(matrixUserId: string, roomId: string): void {
		this.connection.prepare(`
			INSERT INTO direct_rooms (matrix_user_id, room_id) VALUES (?, ?)
			ON CONFLICT (matrix_user_id) DO UPDATE SET room_id = excluded.room_id
		`).run(matrixUserId, roomId);
	}

	hasDirectRoom(roomId: string): boolean {
		const row = this.connection.prepare("SELECT 1 AS found FROM direct_rooms WHERE room_id = ? LIMIT 1").get(roomId) as unknown as { found: number } | undefined;
		return row !== undefined;
	}

	// Persisted bridge state (currently the @system /sync token)

	getState(key: string): string | undefined {
		const row = this.connection.prepare("SELECT value FROM bridge_state WHERE key = ?").get(key) as unknown as { value: string } | undefined;
		return row?.value;
	}

	setState(key: string, value: string): void {
		this.connection.prepare(`
			INSERT INTO bridge_state (key, value) VALUES (?, ?)
			ON CONFLICT (key) DO UPDATE SET value = excluded.value
		`).run(key, value);
	}

	clearState(key: string): void {
		this.connection.prepare("DELETE FROM bridge_state WHERE key = ?").run(key);
	}

	// Timeline events already handled by /sync processing. This makes
	// restarts and /sync replays idempotent even if the token is lost.

	hasProcessedEvent(eventId: string): boolean {
		const row = this.connection.prepare("SELECT 1 AS found FROM processed_events WHERE event_id = ? LIMIT 1").get(eventId) as unknown as { found: number } | undefined;
		return row !== undefined;
	}

	markProcessedEvent(eventId: string): void {
		this.connection.prepare(`
			INSERT INTO processed_events (event_id, created_at) VALUES (?, ?)
			ON CONFLICT (event_id) DO NOTHING
		`).run(eventId, Date.now());
	}

	pruneProcessedEvents(maximumAgeMilliseconds = 30 * 24 * 60 * 60_000): void {
		this.connection.prepare("DELETE FROM processed_events WHERE created_at <= ?").run(Date.now() - maximumAgeMilliseconds);
	}
};