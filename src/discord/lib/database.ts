import { createHmac, timingSafeEqual } from "node:crypto";
import path from "node:path";

import { SqliteDatabase } from "../../shared/database.ts";
import { bridgeConfiguration } from "../config.ts";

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

export interface PendingMatrixEvent {
	sequence: number;
	event_id: string;
	room_id: string;
	event_json: string;
	signature: string | null;
	attempts: number;
	next_attempt_at: number;
}

export interface MatrixMessagePart {
	discord_message_id: string;
	discord_channel_id: string;
	delivery_kind: "webhook" | "bot";
}

export interface MatrixMessageDelivery {
	discordChannelId: string;
	deliveryKind: "webhook" | "bot";
	username: string;
	botPrefix: string;
	bodies: string[];
	replyQuote: string;
	replyMessageId: string | undefined;
	containsRoomPing: boolean;
}

export class BridgeDatabase extends SqliteDatabase {
	private readonly integritySecret: string;

	constructor(storageDirectory: string, integritySecret = "") {
		super(storageDirectory === ":memory:" ? storageDirectory : path.join(storageDirectory, "bridge.sqlite"));
		this.integritySecret = integritySecret;
		try {
			this.initialize();
		} catch (error) {
			this.close();
			throw error;
		}
	}

	private initialize(): void {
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
		this.migrate();
	}

	private migrate(): void {
		this.connection.exec("CREATE TABLE IF NOT EXISTS bridge_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);");
		const applied = this.connection.prepare("SELECT 1 FROM bridge_migrations WHERE version = 1").get();

		if (!applied) this.transaction(() => {
			this.connection.exec(`
				CREATE TABLE bridge_direct_rooms (
					matrix_user_id TEXT NOT NULL,
					room_id TEXT NOT NULL,
					PRIMARY KEY (matrix_user_id, room_id)
				);
				CREATE INDEX bridge_direct_rooms_room ON bridge_direct_rooms (room_id);
				INSERT INTO bridge_direct_rooms (matrix_user_id, room_id) SELECT matrix_user_id, room_id FROM direct_rooms;

				CREATE TABLE pending_matrix_events (
					sequence INTEGER PRIMARY KEY AUTOINCREMENT,
					event_id TEXT NOT NULL UNIQUE,
					room_id TEXT NOT NULL,
					event_json TEXT NOT NULL,
					attempts INTEGER NOT NULL DEFAULT 0,
					next_attempt_at INTEGER NOT NULL DEFAULT 0,
					last_error TEXT,
					created_at INTEGER NOT NULL
				);
				CREATE INDEX pending_matrix_events_room ON pending_matrix_events (room_id, sequence);
			`);
			this.connection.prepare("INSERT INTO bridge_migrations (version, applied_at) VALUES (1, ?)").run(Date.now());
		});

		const partsMigration = this.connection.prepare("SELECT 1 FROM bridge_migrations WHERE version = 2").get();
		if (!partsMigration) this.transaction(() => {
			this.connection.exec(`
				CREATE TABLE matrix_message_parts (
					event_id TEXT NOT NULL,
					part_index INTEGER NOT NULL,
					discord_message_id TEXT NOT NULL,
					discord_channel_id TEXT NOT NULL,
					delivery_kind TEXT NOT NULL CHECK (delivery_kind IN ('webhook', 'bot')),
					PRIMARY KEY (event_id, part_index)
				);
			`);
			this.connection.prepare("INSERT INTO bridge_migrations (version, applied_at) VALUES (2, ?)").run(Date.now());
		});

		const deliveryMigration = this.connection.prepare("SELECT 1 FROM bridge_migrations WHERE version = 3").get();
		if (!deliveryMigration) this.transaction(() => {
			this.connection.exec("ALTER TABLE pending_matrix_events ADD COLUMN delivery_json TEXT;");
			this.connection.prepare("INSERT INTO bridge_migrations (version, applied_at) VALUES (3, ?)").run(Date.now());
		});

		const signatureMigration = this.connection.prepare("SELECT 1 FROM bridge_migrations WHERE version = 4").get();
		if (!signatureMigration) this.transaction(() => {
			this.connection.exec("ALTER TABLE pending_matrix_events ADD COLUMN signature TEXT;");
			this.connection.prepare("INSERT INTO bridge_migrations (version, applied_at) VALUES (4, ?)").run(Date.now());
		});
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

	getMatrixMessagePart(eventId: string, partIndex: number): MatrixMessagePart | undefined {
		return this.connection.prepare("SELECT discord_message_id, discord_channel_id, delivery_kind FROM matrix_message_parts WHERE event_id = ? AND part_index = ?").get(eventId, partIndex) as unknown as MatrixMessagePart | undefined;
	}

	getMatrixMessageDelivery(eventId: string): MatrixMessageDelivery | undefined {
		const row = this.connection.prepare("SELECT delivery_json FROM pending_matrix_events WHERE event_id = ?").get(eventId) as { delivery_json: string | null } | undefined;
		return row?.delivery_json ? JSON.parse(row.delivery_json) as MatrixMessageDelivery : undefined;
	}

	saveMatrixMessageDelivery(eventId: string, delivery: MatrixMessageDelivery): void {
		const result = this.connection.prepare("UPDATE pending_matrix_events SET delivery_json = ? WHERE event_id = ?").run(JSON.stringify(delivery), eventId);
		if (result.changes !== 1) throw new Error("Cannot save a delivery plan without a pending Matrix event.");
	}

	rememberMatrixMessagePart(eventId: string, partIndex: number, messageId: string, channelId: string, deliveryKind: "webhook" | "bot"): void {
		this.connection.prepare("INSERT INTO matrix_message_parts (event_id, part_index, discord_message_id, discord_channel_id, delivery_kind) VALUES (?, ?, ?, ?, ?)").run(eventId, partIndex, messageId, channelId, deliveryKind);
	}

	completeMatrixMessage(row: Omit<MessageLink, "created_at">): void {
		this.transaction(() => {
			this.rememberMessage(row);
			this.connection.prepare("DELETE FROM matrix_message_parts WHERE event_id = ?").run(row.matrix_event_id);
		});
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

	replaceDirectRooms(rooms: Array<{ userId: string; roomId: string }>): void {
		this.connection.exec("DELETE FROM bridge_direct_rooms");
		const insert = this.connection.prepare("INSERT OR IGNORE INTO bridge_direct_rooms (matrix_user_id, room_id) VALUES (?, ?)");
		for (const room of rooms) insert.run(room.userId, room.roomId);
	}

	hasDirectRoom(roomId: string): boolean {
		const row = this.connection.prepare("SELECT 1 AS found FROM bridge_direct_rooms WHERE room_id = ? LIMIT 1").get(roomId) as unknown as { found: number } | undefined;
		return row !== undefined;
	}

	private pendingSignature(eventId: string, roomId: string, eventJson: string): string | null {
		if (this.integritySecret === "") return null;
		return createHmac("sha256", this.integritySecret).update(`v1\n${eventId}\n${roomId}\n${eventJson}`).digest("hex");
	}

	// Verifies a queued row before relay: signed rows must match their HMAC, legacy unsigned
	// rows are signed on first read (upgrade path), and no-secret deployments skip the check.
	authenticatePendingMatrixEvent(item: PendingMatrixEvent): boolean {
		if (this.integritySecret === "") return true;
		const expected = this.pendingSignature(item.event_id, item.room_id, item.event_json);
		if (expected === null) return true;
		if (item.signature === null) {
			this.connection.prepare("UPDATE pending_matrix_events SET signature = ? WHERE event_id = ?").run(expected, item.event_id);
			return true;
		}
		const expectedBuffer = Buffer.from(expected, "utf8");
		const signatureBuffer = Buffer.from(item.signature, "utf8");
		return expectedBuffer.length === signatureBuffer.length && timingSafeEqual(expectedBuffer, signatureBuffer);
	}

	queueMatrixEvent(roomId: string, eventId: string, event: unknown): void {
		const eventJson = JSON.stringify(event);
		this.connection.prepare(`
			INSERT INTO pending_matrix_events (event_id, room_id, event_json, signature, created_at)
			SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM processed_events WHERE event_id = ?)
			ON CONFLICT (event_id) DO NOTHING
		`).run(eventId, roomId, eventJson, this.pendingSignature(eventId, roomId, eventJson), Date.now(), eventId);
	}

	pendingMatrixEvents(now: number = Date.now()): PendingMatrixEvent[] {
		return this.connection.prepare(`
			SELECT pending.sequence, pending.event_id, pending.room_id, pending.event_json, pending.signature, pending.attempts, pending.next_attempt_at
			FROM pending_matrix_events AS pending
			WHERE pending.next_attempt_at <= ? AND NOT EXISTS (
				SELECT 1 FROM pending_matrix_events AS previous WHERE previous.room_id = pending.room_id AND previous.sequence < pending.sequence
			)
			ORDER BY pending.sequence ASC LIMIT ?
		`).all(now, bridgeConfiguration.sync.maximumPendingEventsPerBatch) as unknown as PendingMatrixEvent[];
	}

	completeMatrixEvent(eventId: string): void {
		this.transaction(() => {
			this.markProcessedEvent(eventId);
			this.connection.prepare("DELETE FROM matrix_message_parts WHERE event_id = ?").run(eventId);
			this.connection.prepare("DELETE FROM pending_matrix_events WHERE event_id = ?").run(eventId);
		});
	}

	deferMatrixEvent(eventId: string, nextAttemptAt: number, error: string): void {
		this.connection.prepare("UPDATE pending_matrix_events SET attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE event_id = ?").run(nextAttemptAt, error, eventId);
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

	pruneProcessedEvents(maximumAgeMilliseconds = bridgeConfiguration.sync.processedEventRetentionMilliseconds): void {
		this.connection.prepare("DELETE FROM processed_events WHERE created_at <= ?").run(Date.now() - maximumAgeMilliseconds);
	}
};
