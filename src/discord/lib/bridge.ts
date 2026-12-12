import { createHash, randomBytes } from "node:crypto";

import type { Logger } from "../../shared/logger.ts";

import type { BridgeConfig } from "../config.ts";

import {
	attachmentKind,
	convertDiscordText,
	embedsToText,
	reactionEmojiKey,
	snowflakeIsAfter,
	type MentionResolvers
} from "./convert.ts";
import { BridgeDatabase, hashKey, type BridgeChannelRow } from "./database.ts";
import { InternalApiError, type InternalClient, type InternalCreateRoomInput } from "./internal-client.ts";
import type { MatrixBotClient } from "./matrix-client.ts";
import type { DiscordRest } from "./discord-rest.ts";
import type {
	DiscordAttachment,
	DiscordChannel,
	DiscordGuild,
	DiscordInteraction,
	DiscordMessage,
	DiscordPartialMessage,
	DiscordUser,
	OutboxRow
} from "./types.ts";

export interface InternalLike {
	health(): Promise<{ enabled: boolean; kill_switch: boolean }>;
	createUser(input: Parameters<InternalClient["createUser"]>[0]): Promise<{ user_id: string; created: boolean }>;
	createRoom(input: Parameters<InternalClient["createRoom"]>[0]): Promise<{ room_id: string; created: boolean }>;
	joinRoom(roomId: string, userId: string): Promise<unknown>;
	sendEvent(
		roomId: string,
		sender: string,
		eventType: string,
		transactionId: string,
		content: Record<string, unknown>,
		options?: { stateKey?: string; redacts?: string }
	): Promise<{ event_id: string }>;
};

export interface MatrixBotLike {
	login(userId: string, password: string): Promise<{ accessToken: string; deviceId: string }>;
	whoami(accessToken: string): Promise<boolean>;
	upload(accessToken: string, bytes: Uint8Array, filename: string, contentType: string): Promise<string>;
	getJoinedMemberIds(accessToken: string, roomId: string): Promise<string[] | null>;
	getRoomStateEvent(accessToken: string, roomId: string, type: string, stateKey: string): Promise<Record<string, unknown> | null>;
	getRoomIdByAlias(accessToken: string, alias: string): Promise<string | null>;
};

export interface DiscordRestLike {
	getUser(userId: string): Promise<DiscordUser>;
	getCurrentUser(): Promise<DiscordUser>;
	getCurrentUserGuilds(): Promise<Array<{ id: string; name: string; owner?: boolean }>>;
	getGuildMember(guildId: string, userId: string): Promise<{ roles?: string[] }>;
	getGuildChannels(guildId: string): Promise<DiscordChannel[]>;
	registerGuildCommands(applicationId: string, guildId: string, commands: unknown[]): Promise<void>;
	deferInteraction(interactionId: string, token: string): Promise<void>;
	editInteractionResponse(applicationId: string, token: string, content: string): Promise<void>;
	getChannel(channelId: string): Promise<DiscordChannel>;
	getGuild(guildId: string): Promise<DiscordGuild>;
	getMessage(channelId: string, messageId: string): Promise<DiscordMessage>;
	fetchMessages(channelId: string, options?: { before?: string; limit?: number }): Promise<DiscordMessage[]>;
	download(url: string): Promise<{ bytes: Uint8Array; contentType: string }>;
};

export interface BridgeDeps {
	config: BridgeConfig;
	database: BridgeDatabase;
	internal: InternalLike;
	matrix: MatrixBotLike;
	rest: DiscordRestLike;
	logger: Logger;
};

interface ReactionPayload {
	message_id: string;
	channel_id: string;
	user_id: string;
	guild_id?: string;
	emoji: { id?: string | null; name?: string | null };
	member?: { user?: DiscordUser; nick?: string | null };
};

const originMarker = (guildId: string, channelId: string, messageId: string): Record<string, unknown> => ({
	"fr.wixonic.bridge.origin": {
		discord_guild_id: guildId,
		discord_channel_id: channelId,
		discord_message_id: messageId
	}
});

const isTextChannelType = (type: number): boolean => type === 0 || type === 5;

// Discord permission bit for Administrator (1 << 3). Admins bypass every
// channel permission overwrite, which is exactly why the bridge requires
// it in every guild it mirrors.
const discordAdministratorBit = 8n;

// Guild self-service commands are Discord application (slash) commands:
// `/flow-bridge link #my-space:flow.wixonic.fr`. Registered per guild at
// startup/GUILD_CREATE (guild commands propagate instantly).
const slashCommandDefinitions = [
	{
		name: "flow-bridge",
		description: "Manage the FLow Matrix bridge for this server",
		options: [
			{ name: "status", description: "Show mirroring status and any conflicts", type: 1 },
			{ name: "enable", description: "Enable mirroring for this whole server", type: 1 },
			{ name: "disable", description: "Disable mirroring for this whole server", type: 1 },
			{ name: "pause", description: "Pause mirroring in this channel", type: 1 },
			{ name: "resume", description: "Resume mirroring in this channel", type: 1 },
			{
				name: "backfill",
				description: "Mirror recent history of this channel",
				type: 1,
				options: [{ name: "limit", description: "Max messages (default / capped by server config)", type: 4, required: false }]
			},
			{
				name: "link",
				description: "Link this server to an existing Matrix space",
				type: 1,
				options: [{ name: "space", description: "Matrix space alias (#alias:server) or room ID (!id:server)", type: 3, required: true }]
			},
			{ name: "unlink", description: "Detach from the current Matrix space", type: 1 },
			{ name: "repair", description: "Clear dead operations and re-provision missing/conflicting rooms", type: 1 },
			{
				name: "owner",
				description: "Grant a Matrix user (e.g. yours) administrator power in this guild's space and rooms",
				type: 1,
				options: [{ name: "mxid", description: "Matrix user ID, e.g. @you:flow.wixonic.fr", type: 3, required: true }]
			}
		]
	}
];

const commandUsage = "Usage: /flow-bridge status | enable | disable | pause | resume | backfill [limit] | link <#space-or-!roomId> | unlink | repair | owner <@mxid>";

// Admin verdicts are cached for five minutes per guild/room: cheap enough
// to re-check occasionally (admin can be revoked at any time), rare
// enough not to hit the API on every op.
const adminCacheTtlMilliseconds = 5 * 60_000;

interface AdminVerdict {
	admin: boolean;
	checkedAt: number;
};

// Discord-side access verdict: the bot does NOT need Administrator to
// mirror (read-only). It needs View Channel + Read Message History at
// guild level (66560); the Administrator bit also satisfies this, as
// does guild ownership. Per-channel overwrites still apply on top —
// channels the bot cannot view simply never reach it.
interface DiscordAccessVerdict {
	allowed: boolean;
	missing: string[];
	// Permissions the next tranche (Matrix → Discord) will need. Missing
	// ones are reported as a warning by `check`, never as a failure:
	// mirroring works without them today.
	recommendedMissing: string[];
	checkedAt: number;
};

const discordViewChannelBit = 1024n;
const discordReadHistoryBit = 65_536n;

const discordRecommendedPermissions: Array<{ name: string; bit: bigint }> = [
	{ name: "Ajouter des réactions", bit: 64n },
	{ name: "Envoyer des messages", bit: 2048n },
	{ name: "Intégrer des liens", bit: 16384n },
	{ name: "Joindre des fichiers", bit: 32768n },
	{ name: "Gérer les webhooks", bit: 536_870_912n },
	{ name: "Envoyer des messages dans les fils", bit: 274_877_906_944n }
];

export class BridgeService {
	private readonly config: BridgeConfig;
	private readonly db: BridgeDatabase;
	private readonly internal: InternalLike;
	private readonly matrix: MatrixBotLike;
	private readonly rest: DiscordRestLike;
	private readonly logger: Logger;

	private botUserId: string | undefined;
	private botAccessToken: string | undefined;
	private botDiscordId: string | null = null;
	private serverName = "flow.wixonic.fr";
	private readonly joinedCache = new Set<string>();
	private readonly discordAccessCache = new Map<string, DiscordAccessVerdict>();
	private readonly matrixAdminCache = new Map<string, AdminVerdict>();
	private readonly interactionTasks = new Set<Promise<void>>();
	private readonly roleNames = new Map<string, string>();
	private readonly emptyContentWarned = new Set<string>();

	private workerTimer: ReturnType<typeof setInterval> | undefined;
	private ticking = false;
	private killSwitchWarned = false;

	constructor(deps: BridgeDeps) {
		this.config = deps.config;
		this.db = deps.database;
		this.internal = deps.internal;
		this.matrix = deps.matrix;
		this.rest = deps.rest;
		this.logger = deps.logger;
	};

	setBotDiscordId(userId: string): void {
		this.botDiscordId = userId;
	};

	private get resolvers(): MentionResolvers {
		return {
			userMention: (discordUserId) => {
				const row = this.db.getUser(discordUserId);
				const userId = row?.userId ?? `@_discord_${discordUserId}:${this.serverName}`;

				return {
					userId,
					label: row?.displayName ?? `@_discord_${discordUserId}`
				};
			},
			channelMention: (discordChannelId) => {
				const row = this.db.getChannel(discordChannelId);
				return `#${row?.name ?? discordChannelId}`;
			},
			roleMention: (discordRoleId) => `@${this.roleNames.get(discordRoleId) ?? `role-${discordRoleId}`}`
		};
	};

	private guildAllowed(guildId: string): boolean {
		return this.config.guildAllowlist === null || this.config.guildAllowlist.has(guildId);
	};

	// -- provisioning -----------------------------------------------------

	async ensureBot(): Promise<string> {
		if (this.botUserId !== undefined && this.botAccessToken !== undefined) return this.botUserId;

		let password: string = this.config.botPassword ?? this.db.getMeta("bot_password") ?? "";

		if (password === "") {
			password = randomBytes(24).toString("hex");
			this.db.setMeta("bot_password", password);
			this.logger.info("Generated a bridge bot password and stored it in the bridge database.");
		}

		const created = await this.internal.createUser({
			localpart: this.config.botLocalpart,
			kind: "bot",
			displayname: this.config.botDisplayName,
			password
		});

		this.botUserId = created.user_id;
		this.serverName = created.user_id.split(":").slice(1).join(":") || this.serverName;

		let token: string = this.db.getMeta("bot_access_token") ?? "";

		if (token === "" || !(await this.matrix.whoami(token))) {
			const session = await this.matrix.login(this.botUserId, password);
			token = session.accessToken;
			this.db.setMeta("bot_access_token", token);
			this.logger.info(`Bridge bot logged in as ${this.botUserId}.`);
		}

		this.botAccessToken = token;

		return this.botUserId;
	};

	// -- permission verification (both sides) -------------------------------
	//
	// The bot operates on several Discord servers (guilds) and mirrors
	// into Matrix rooms on this homeserver:
	// - Discord: NO Administrator permission required. Owner, the
	//   Administrator bit, or guild-level View Channel + Read Message
	//   History (66560) all allow mirroring. Channel overwrites still
	//   apply: a channel the bot cannot view never reaches it.
	// - Matrix: the bridge bot (`@flow_bridge`, PL 100 as creator) joined
	//   to every space/room it shapes. Verified per room because a room
	//   may pre-exist (alias squatted) or the bot may have been removed.
	// Verdicts cache for five minutes; transient API errors throw so the
	// outbox retries instead of caching a wrong answer.

	private async ensureDiscordBotId(): Promise<string> {
		if (this.botDiscordId === null) {
			const current = await this.rest.getCurrentUser();
			this.botDiscordId = current.id;
		}

		return this.botDiscordId;
	};

	private freshVerdict<T extends { checkedAt: number }>(cache: Map<string, T>, key: string): T | undefined {
		const verdict = cache.get(key);

		if (verdict === undefined) return undefined;

		return Date.now() - verdict.checkedAt < adminCacheTtlMilliseconds ? verdict : undefined;
	};

	private async computeDiscordGuildAccess(guildId: string): Promise<DiscordAccessVerdict> {
		const cached = this.freshVerdict(this.discordAccessCache, guildId);

		if (cached !== undefined) return cached;

		const botDiscordId = await this.ensureDiscordBotId();
		const guild = await this.rest.getGuild(guildId);

		let verdict: DiscordAccessVerdict;

		if (guild.owner_id !== undefined && guild.owner_id === botDiscordId) {
			verdict = { allowed: true, missing: [], recommendedMissing: [], checkedAt: Date.now() };
		} else {
			// NOTE: /guilds/{id}/members/@me is NOT a valid shortcut —
			// Discord answers 400 (50035 Invalid Form Body) because "@me"
			// is not a snowflake there. Always pass the real user ID.
			const member = await this.rest.getGuildMember(guildId, botDiscordId);
			// @everyone (id == guild id) applies implicitly and is not
			// listed in member.roles, so add it explicitly.
			const roleIds = new Set([...(member.roles ?? []), guildId]);
			let permissions = 0n;

			for (const role of guild.roles ?? []) {
				if (!roleIds.has(role.id)) continue;

				try {
					permissions |= BigInt(role.permissions ?? "0");
				} catch {
					// Malformed permission string counts as no permissions.
				}
			}

			const missing: string[] = [];
			const administrator = (permissions & discordAdministratorBit) === discordAdministratorBit;

			if (!administrator) {
				if ((permissions & discordViewChannelBit) !== discordViewChannelBit) missing.push("View Channel");
				if ((permissions & discordReadHistoryBit) !== discordReadHistoryBit) missing.push("Read Message History");
			}

			const recommendedMissing = administrator
				? []
				: discordRecommendedPermissions.filter((permission) => (permissions & permission.bit) !== permission.bit).map((permission) => permission.name);

			verdict = { allowed: missing.length === 0, missing, recommendedMissing, checkedAt: Date.now() };
		}

		this.discordAccessCache.set(guildId, verdict);

		return verdict;
	};

	async verifyDiscordGuildAccess(guildId: string): Promise<boolean> {
		return (await this.computeDiscordGuildAccess(guildId)).allowed;
	};

	async verifyMatrixRoomAdmin(roomId: string, options: { forceRefresh?: boolean } = {}): Promise<boolean> {
		if (options.forceRefresh === true) this.matrixAdminCache.delete(roomId);

		const cached = this.freshVerdict(this.matrixAdminCache, roomId);

		if (cached !== undefined) return cached.admin;

		await this.ensureBot();

		const joined = await this.matrix.getJoinedMemberIds(this.botAccessToken ?? "", roomId);

		if (joined === null || !joined.includes(this.botUserId ?? "")) {
			this.matrixAdminCache.set(roomId, { admin: false, checkedAt: Date.now() });
			return false;
		}

		const content = await this.matrix.getRoomStateEvent(this.botAccessToken ?? "", roomId, "m.room.power_levels", "");
		const users = (content?.users ?? {}) as Record<string, unknown>;
		const own = users[this.botUserId ?? ""];
		const powerLevel = typeof own === "number" ? own : typeof content?.users_default === "number" ? content.users_default : 0;
		const admin = powerLevel >= 100;

		this.matrixAdminCache.set(roomId, { admin, checkedAt: Date.now() });

		return admin;
	};

	private async assertMatrixRoomAdmin(roomId: string, label: string): Promise<void> {
		if (!(await this.verifyMatrixRoomAdmin(roomId))) {
			throw new Error(
				`Bridge bot ${this.botUserId ?? "?"} is not an administrator (power level 100) in Matrix ${label} ${roomId}. ` +
				"Re-invite the bot and restore its power level, or delete the pre-existing room so the bridge can recreate it."
			);
		}
	};

	async checkDiscordAccess(): Promise<Array<{ guildId: string; name: string; access: boolean; missing: string[]; recommendedMissing: string[] }>> {
		const guilds = await this.rest.getCurrentUserGuilds();
		const results: Array<{ guildId: string; name: string; access: boolean; missing: string[]; recommendedMissing: string[] }> = [];

		for (const guild of guilds) {
			if (!this.guildAllowed(guild.id)) continue;

			const verdict = await this.computeDiscordGuildAccess(guild.id);

			results.push({
				guildId: guild.id,
				name: guild.name,
				access: verdict.allowed,
				missing: verdict.missing,
				recommendedMissing: verdict.recommendedMissing
			});
		}

		return results;
	};

	async checkMatrixAdmins(): Promise<Array<{ roomId: string; label: string; admin: boolean }>> {
		const rooms = new Map<string, string>();

		for (const guild of this.db.listGuilds()) {
			if (guild.roomId !== null) rooms.set(guild.roomId, `space ${guild.discordId}`);
		}

		for (const channel of this.db.listChannels()) {
			if (channel.roomId !== null) rooms.set(channel.roomId, `room ${channel.discordId}`);
		}

		const results: Array<{ roomId: string; label: string; admin: boolean }> = [];

		for (const [roomId, label] of rooms) {
			results.push({ roomId, label, admin: await this.verifyMatrixRoomAdmin(roomId) });
		}

		return results;
	};

	private async ensureGhost(user: DiscordUser): Promise<string> {
		const displayName = user.global_name ?? user.username;
		const avatarCdnUrl = user.avatar
			? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${user.avatar.startsWith("a_") ? "gif" : "png"}?size=128`
			: null;
		const existing = this.db.getUser(user.id);

		if (existing && existing.displayName === displayName && existing.avatarUrl === avatarCdnUrl) {
			return existing.userId;
		}

		let avatarMxc: string | null | undefined;

		if (avatarCdnUrl === null) {
			avatarMxc = existing?.avatarUrl ? null : undefined;
		} else if (existing?.avatarUrl === avatarCdnUrl) {
			avatarMxc = this.db.getMedia(createHash("sha256").update(avatarCdnUrl, "utf8").digest("hex"));
		} else {
			try {
				const uploaded = await this.uploadBytesFromUrl(avatarCdnUrl, "avatar.png");
				avatarMxc = uploaded.uri;
			} catch (error) {
				this.logger.warn(`Could not upload avatar for Discord user ${user.id}:`, error instanceof Error ? error.message : error);
				avatarMxc = undefined;
			}
		}

		const result = await this.internal.createUser({
			localpart: `_discord_${user.id}`,
			kind: "ghost",
			displayname: displayName,
			...(avatarMxc !== undefined ? { avatar_url: avatarMxc } : {})
		});

		this.db.upsertUser({
			discordId: user.id,
			userId: result.user_id,
			displayName,
			avatarUrl: avatarCdnUrl
		});

		return result.user_id;
	};

	private async uploadBytesFromUrl(url: string, filename: string): Promise<{ uri: string; contentType: string; size: number }> {
		const sourceHash = createHash("sha256").update(url, "utf8").digest("hex");
		const cached = this.db.getMedia(sourceHash);

		if (cached !== undefined) return { uri: cached, contentType: "application/octet-stream", size: 0 };

		const downloaded = await this.rest.download(url);

		if (downloaded.bytes.length > this.config.maximumAttachmentBytes) {
			throw new Error(`Downloaded media exceeds the bridge size limit (${downloaded.bytes.length} bytes).`);
		}

		await this.ensureBot();
		const uri = await this.matrix.upload(this.botAccessToken ?? "", downloaded.bytes, filename, downloaded.contentType);
		this.db.recordMedia(sourceHash, uri, downloaded.contentType, downloaded.bytes.length);

		return { uri, contentType: downloaded.contentType, size: downloaded.bytes.length };
	};

	// Conflict resolution for room creation: the deterministic alias may
	// already belong to a room the bot does not administer (squatted, or
	// created by hand before the bridge existed). Adopting it silently
	// would fail obscurely at the first state event, so when the
	// existing room is not ours to administer we fall back to a fresh
	// room without the alias and say so loudly. Granting the bot PL 100
	// on the squatted room + `/flow-bridge repair` re-adopts it later.
	private async createRoomWithFallback(input: InternalCreateRoomInput, label: string): Promise<{ room_id: string; created: boolean }> {
		const first = await this.internal.createRoom(input);

		if (first.created) return first;

		if (await this.verifyMatrixRoomAdmin(first.room_id, { forceRefresh: true })) return first;

		this.logger.warn(
			`Alias conflict for ${label}: #${input.alias_localpart ?? "?"} points at ${first.room_id}, which the bridge bot does not administer. ` +
			"Creating a fresh room without the alias instead. Grant the bot power level 100 on the existing room and run `/flow-bridge repair` to re-adopt it."
		);

		return this.internal.createRoom({ ...input, alias_localpart: undefined });
	};

	private async ensureGuild(guild: { id: string; name?: string }): Promise<string | null> {
		await this.ensureBot();

		const existing = this.db.getGuild(guild.id);

		// A guild admin disabled bridging for this guild
		// (`/flow-bridge disable`): stay out, whatever Discord does.
		if (existing?.enabled === false) {
			this.logger.info(`Guild ${guild.id} is disabled by its admins; skipping.`);
			return null;
		}

		// Discord side: mirroring is read-only, so no Administrator
		// permission is required — only View Channel + Read Message
		// History at guild level. Without them the bot goes deaf on
		// channels, so refuse loudly instead of silently degrading.
		const access = await this.computeDiscordGuildAccess(guild.id);

		if (!access.allowed) {
			this.logger.error(
				`Discord bot lacks ${access.missing.join(" + ")} in guild ${guild.id} (${guild.name ?? existing?.name ?? "unknown"}); ` +
				"skipping this guild until View Channel + Read Message History (66560) — or Administrator — is granted to its role."
			);
			this.db.upsertGuild({ discordId: guild.id, roomId: existing?.roomId ?? null, name: guild.name ?? existing?.name ?? null, enabled: existing?.enabled ?? true, matrixOwnerId: existing?.matrixOwnerId ?? null });
			return null;
		}

		let roomId = existing?.roomId ?? null;
		const name = guild.name ?? existing?.name ?? (await this.rest.getGuild(guild.id)).name;

		if (roomId === null) {
			const created = await this.createRoomWithFallback({
				creator_identifier: this.botUserId ?? "",
				alias_localpart: `discord-guild-${guild.id}`,
				name,
				type: "m.space",
				visibility: "public"
			}, `space for guild ${guild.id}`);
			roomId = created.room_id;
			this.db.upsertGuild({ discordId: guild.id, roomId, name, enabled: existing?.enabled ?? true, matrixOwnerId: existing?.matrixOwnerId ?? null });
		} else if (existing?.name !== name) {
			await this.internal.sendEvent(roomId, this.botUserId ?? "", "m.room.name", `guild-name-${guild.id}-${hashKey(name)}`, { name }, { stateKey: "" });
			this.db.upsertGuild({ discordId: guild.id, roomId, name, enabled: existing?.enabled ?? true, matrixOwnerId: existing?.matrixOwnerId ?? null });
		}

		// Matrix side: the bot must administer the space it shapes.
		await this.assertMatrixRoomAdmin(roomId, "space");

		return roomId;
	};

	private async ensureChannel(
		guildId: string,
		channel: { id: string; name: string; topic?: string | null; position?: number }
	): Promise<string | null> {
		await this.ensureBot();

		// Same Discord-side gate as ensureGuild (cached verdict, cheap).
		const access = await this.computeDiscordGuildAccess(guildId);

		if (!access.allowed) {
			this.logger.error(`Skipping channel ${channel.id}: Discord bot lacks ${access.missing.join(" + ")} in guild ${guildId}.`);
			return null;
		}

		const existing = this.db.getChannel(channel.id);

		// A Discord channel belongs to exactly one guild, forever. If the
		// stored mapping disagrees with the guild we were asked to ensure
		// it under, something is deeply wrong (bug or corrupted state):
		// refuse to re-map it instead of silently moving the room to
		// another server's space.
		if (existing !== undefined && existing.guildId !== guildId) {
			throw new Error(
				`Channel ${channel.id} is mapped to guild ${existing.guildId} in the bridge database ` +
				`but was ensured under guild ${guildId}; refusing to re-map it across servers.`
			);
		}

		// Paused by a guild admin (`/flow-bridge pause` in this channel).
		if (existing?.enabled === false) {
			this.logger.info(`Channel ${channel.id} is paused by its guild admins; skipping.`);
			return null;
		}

		const topic = channel.topic ?? null;
		let roomId = existing?.roomId ?? null;

		if (roomId === null) {
			const created = await this.createRoomWithFallback({
				creator_identifier: this.botUserId ?? "",
				alias_localpart: `discord-${channel.id}`,
				name: channel.name,
				topic: topic ?? undefined,
				visibility: "public"
			}, `room for channel ${channel.id}`);
			roomId = created.room_id;

			// Matrix side: a pre-existing room under our alias that the
			// bot does not administer must not be adopted silently.
			await this.assertMatrixRoomAdmin(roomId, "room");

			this.db.upsertChannel({
				discordId: channel.id,
				guildId,
				roomId,
				name: channel.name,
				topic,
				backfillCursor: existing?.backfillCursor ?? null,
				enabled: existing?.enabled ?? true
			});

			const spaceId = await this.ensureGuild({ id: guildId });

			if (spaceId === null) return null;

			const order = String(channel.position ?? 0).padStart(5, "0");
			await this.internal.sendEvent(spaceId, this.botUserId ?? "", "m.space.child", `link-${guildId}-${channel.id}`, { via: [this.serverName], order }, { stateKey: roomId });
			await this.internal.sendEvent(roomId, this.botUserId ?? "", "m.space.parent", `linkp-${guildId}-${channel.id}`, { via: [this.serverName], canonical: true }, { stateKey: spaceId });

			return roomId;
		}

		await this.assertMatrixRoomAdmin(roomId, "room");

		if (existing?.name !== channel.name) {
			await this.internal.sendEvent(roomId, this.botUserId ?? "", "m.room.name", `chan-name-${channel.id}-${hashKey(channel.name)}`, { name: channel.name }, { stateKey: "" });
		}

		if ((existing?.topic ?? null) !== topic) {
			await this.internal.sendEvent(roomId, this.botUserId ?? "", "m.room.topic", `chan-topic-${channel.id}-${hashKey(topic ?? "")}`, { topic: topic ?? "" }, { stateKey: "" });
		}

		this.db.upsertChannel({
			discordId: channel.id,
			guildId,
			roomId,
			name: channel.name,
			topic,
			backfillCursor: existing?.backfillCursor ?? null,
			enabled: existing?.enabled ?? true
		});

		return roomId;
	};

	private async ensureJoined(roomId: string, userId: string): Promise<void> {
		const key = `${roomId}\u0000${userId}`;

		if (this.joinedCache.has(key)) return;

		await this.internal.joinRoom(roomId, userId);
		this.joinedCache.add(key);
	};

	private async sendAsGhost(
		roomId: string,
		ghostUserId: string,
		eventType: string,
		transactionId: string,
		content: Record<string, unknown>,
		options: { stateKey?: string; redacts?: string } = {}
	): Promise<{ event_id: string }> {
		try {
			return await this.internal.sendEvent(roomId, ghostUserId, eventType, transactionId, content, options);
		} catch (error) {
			if (error instanceof InternalApiError && /not joined/i.test(error.message)) {
				this.joinedCache.delete(`${roomId}\u0000${ghostUserId}`);
				this.matrixAdminCache.delete(roomId);
			}

			throw error;
		}
	};

	private ghostIdFor(discordUserId: string): string | undefined {
		return this.db.getUser(discordUserId)?.userId;
	};

	// -- gateway event intake (enqueue only) -------------------------------

	onGuildCreate(guild: DiscordGuild): void {
		if (!this.guildAllowed(guild.id)) return;

		for (const role of guild.roles ?? []) this.roleNames.set(role.id, role.name);

		this.trackInteractionTask(this.registerCommandsForGuild(guild.id));
		this.db.enqueue("ensure_guild", `guild:${guild.id}`, { guildId: guild.id }, guild);
	};

	onChannelUpsert(guildId: string | undefined, channel: DiscordChannel): void {
		if (channel.guild_id === undefined && guildId === undefined) return;
		if (!isTextChannelType(channel.type)) return;

		const resolvedGuildId = guildId ?? channel.guild_id ?? "";
		if (!this.guildAllowed(resolvedGuildId)) return;

		this.db.enqueue("ensure_channel", `channel:${channel.id}:${channel.name}:${channel.topic ?? ""}`, {
			guildId: resolvedGuildId,
			channelId: channel.id
		}, { guild_id: resolvedGuildId, channel });
	};

	onMessageCreate(message: DiscordMessage): boolean {
		return this.enqueueMessageCreate(message);
	};

	// -- slash command interactions -------------------------------------------

	private trackInteractionTask(task: Promise<void>): void {
		const tracked = task
			.catch((error) => {
				this.logger.warn(`Slash command handling failed: ${error instanceof Error ? error.message : error}`);
			})
			.finally(() => {
				this.interactionTasks.delete(tracked);
			});
		this.interactionTasks.add(tracked);
	};

	// Awaited by tests (and harmless in production) so interaction side
	// effects and guild command registrations are deterministic.
	async flushInteractions(): Promise<void> {
		while (this.interactionTasks.size > 0) {
			await Promise.all([...this.interactionTasks]);
		}
	};

	private async registerCommandsForGuild(guildId: string): Promise<void> {
		try {
			const applicationId = await this.ensureDiscordBotId();
			await this.rest.registerGuildCommands(applicationId, guildId, slashCommandDefinitions);
			this.logger.debug(`Registered /flow-bridge commands in guild ${guildId}.`);
		} catch (error) {
			this.logger.warn(`Could not register slash commands in guild ${guildId}: ${error instanceof Error ? error.message : error}`);
		}
	};

	onInteractionCreate(data: DiscordInteraction): void {
		if (data.type !== 1 || data.data?.name !== "flow-bridge") return;

		this.trackInteractionTask(this.handleInteraction(data));
	};

	private async handleInteraction(data: DiscordInteraction): Promise<void> {
		const guildId = data.guild_id;
		const channelId = data.channel_id;
		const authorId = data.member?.user?.id ?? data.user?.id;

		if (guildId === undefined || channelId === undefined || authorId === undefined) return;

		// Interactions must be acknowledged within ~3s; defer first,
		// then edit the deferred response with the actual answer.
		try {
			await this.rest.deferInteraction(data.id, data.token);
		} catch (error) {
			this.logger.warn(`Could not defer interaction ${data.id}: ${error instanceof Error ? error.message : error}`);
			return;
		}

		const subcommand = data.data?.options?.[0];
		const options = new Map<string, unknown>();

		for (const option of subcommand?.options ?? []) options.set(option.name, option.value);

		let reply: string;

		try {
			reply = await this.runBridgeCommand({
				guildId,
				channelId,
				authorId,
				subcommand: subcommand?.name ?? "",
				options
			});
		} catch (error) {
			reply = `Something went wrong: ${error instanceof Error ? error.message : String(error)}`;
		}

		try {
			const applicationId = await this.ensureDiscordBotId();
			await this.rest.editInteractionResponse(applicationId, data.token, reply);
		} catch (error) {
			this.logger.warn(`Could not answer interaction ${data.id}: ${error instanceof Error ? error.message : error}`);
		}
	};

	private enqueueMessageCreate(message: DiscordMessage): boolean {
		if (message.guild_id === undefined) return false;
		if (!this.guildAllowed(message.guild_id)) return false;
		if (this.freshVerdict(this.discordAccessCache, message.guild_id)?.allowed === false) return false;
		if (message.type !== 0 && message.type !== 19) return false;
		if (this.botDiscordId !== null && message.author.id === this.botDiscordId) return false;

		// Guild/channel paused by a guild admin via `/flow-bridge`.
		if (this.db.getGuild(message.guild_id)?.enabled === false) return false;
		if (this.db.getChannel(message.channel_id)?.enabled === false) return false;

		const hasBody = (message.content ?? "").trim() !== ""
			|| (message.attachments?.length ?? 0) > 0
			|| (message.embeds?.length ?? 0) > 0;

		if (!hasBody && !this.emptyContentWarned.has(message.channel_id)) {
			this.emptyContentWarned.add(message.channel_id);
			this.logger.warn(
				`Message ${message.id} in channel ${message.channel_id} arrived with no content, attachments or embeds. ` +
				"If this repeats for other people's messages, enable the Message Content Intent in the Discord developer portal."
			);
		}

		return this.db.enqueue("message_create", `create:${message.id}`, {
			guildId: message.guild_id,
			channelId: message.channel_id,
			discordMessageId: message.id
		}, message);
	};

	onMessageUpdate(partial: DiscordPartialMessage): void {
		if (partial.guild_id === undefined) return;
		if (!this.guildAllowed(partial.guild_id)) return;

		const dedupePart = partial.edited_timestamp ?? hashKey(JSON.stringify(partial));

		this.db.enqueue("message_update", `update:${partial.id}:${dedupePart}`, {
			guildId: partial.guild_id,
			channelId: partial.channel_id,
			discordMessageId: partial.id
		}, partial);
	};

	onMessageDelete(payload: { id: string; channel_id: string; guild_id?: string }): void {
		if (payload.guild_id !== undefined && !this.guildAllowed(payload.guild_id)) return;

		this.db.enqueue("message_delete", `delete:${payload.id}`, {
			guildId: payload.guild_id,
			channelId: payload.channel_id,
			discordMessageId: payload.id
		}, payload);
	};

	onReactionAdd(payload: ReactionPayload): void {
		if (payload.guild_id !== undefined && !this.guildAllowed(payload.guild_id)) return;

		this.db.enqueue("reaction_add", `radd:${payload.message_id}:${payload.user_id}:${reactionEmojiKey(payload.emoji)}`, {
			guildId: payload.guild_id,
			channelId: payload.channel_id,
			discordMessageId: payload.message_id
		}, payload);
	};

	onReactionRemove(payload: ReactionPayload): void {
		if (payload.guild_id !== undefined && !this.guildAllowed(payload.guild_id)) return;

		this.db.enqueue("reaction_remove", `rrem:${payload.message_id}:${payload.user_id}:${reactionEmojiKey(payload.emoji)}`, {
			guildId: payload.guild_id,
			channelId: payload.channel_id,
			discordMessageId: payload.message_id
		}, payload);
	};

	// -- guild self-service commands -----------------------------------------
	//
	// Guild admins use the `/flow-bridge` slash command in any mirrored
	// channel. Only guild owners / holders of the Administrator
	// permission may run them; anyone else gets a polite refusal in the
	// interaction response. Command logic returns the reply text;
	// handleInteraction defers then edits it into the interaction
	// response.

	private async isGuildAdminUser(guildId: string, userId: string): Promise<boolean> {
		const guild = await this.rest.getGuild(guildId);

		if (guild.owner_id !== undefined && guild.owner_id === userId) return true;

		let member: { roles?: string[] };

		try {
			member = await this.rest.getGuildMember(guildId, userId);
		} catch {
			return false;
		}

		const roleIds = new Set(member.roles ?? []);

		return (guild.roles ?? []).some((role) => {
			if (!roleIds.has(role.id)) return false;

			try {
				return (BigInt(role.permissions ?? "0") & discordAdministratorBit) === discordAdministratorBit;
			} catch {
				return false;
			}
		});
	};

	private async runBridgeCommand(context: {
		guildId: string;
		channelId: string;
		authorId: string;
		subcommand: string;
		options: Map<string, unknown>;
	}): Promise<string> {
		const { guildId, channelId, authorId, subcommand, options } = context;

		await this.ensureBot();

		if (authorId === (await this.ensureDiscordBotId())) {
			return "The bridge bot cannot run its own commands.";
		}

		if (!(await this.isGuildAdminUser(guildId, authorId))) {
			this.logger.debug(`Refusing /flow-bridge command from non-admin user ${authorId} in guild ${guildId}.`);
			return "Only guild administrators can use `/flow-bridge`.";
		}

		switch (subcommand) {
			case "status": {
				const guildRow = this.db.getGuild(guildId);
				const channelRow = this.db.getChannel(channelId);
				const channels = this.db.listChannels().filter((channel) => channel.guildId === guildId);
				const mapped = channels.filter((channel) => channel.roomId !== null).length;
				const conflicts = await this.detectConflicts(guildId, guildRow?.roomId ?? null, channels);

				return [
					`FLow bridge for guild ${guildRow?.name ?? guildId} (${guildId})`,
					`Mirroring: ${guildRow?.enabled === false ? "disabled by a guild admin" : "enabled"}`,
					`Matrix space: ${guildRow?.roomId ?? "(not created yet)"} (default alias #discord-guild-${guildId}:${this.serverName})${guildRow?.matrixOwnerId ? ` — Matrix owner granted: ${guildRow.matrixOwnerId}` : ""}`,
					`Channels mapped: ${mapped}/${channels.length}${channelRow ? ` — this channel is ${channelRow.enabled ? "mirrored" : "paused"}` : ""}`,
					`Bridge bot on Matrix: ${this.botUserId ?? "?"}`,
					conflicts.length === 0
						? "Conflicts: none."
						: `Conflicts (${conflicts.length}):\n${conflicts.map((conflict) => `- ${conflict}`).join("\n")}\nRun \`/flow-bridge repair\` to resolve.`
				].join("\n");
			}

			case "disable": {
				this.db.setGuildEnabled(guildId, false);
				return "FLow bridge disabled for this guild. Existing Matrix rooms/history stay; nothing new will be mirrored. Run `/flow-bridge enable` to resume.";
			}

			case "enable": {
				this.db.setGuildEnabled(guildId, true);
				const [guild, channels] = await Promise.all([
					this.rest.getGuild(guildId),
					this.rest.getGuildChannels(guildId).catch(() => [] as DiscordChannel[])
				]);
				this.db.enqueue("ensure_guild", `guild:${guildId}`, { guildId }, { ...guild, channels });
				return "FLow bridge enabled for this guild; provisioning channels now.";
			}

			case "pause": {
				this.db.setChannelEnabled(channelId, guildId, false);
				return "This channel is paused: new messages here will not be mirrored. Run `/flow-bridge resume` to restart.";
			}

			case "resume": {
				this.db.setChannelEnabled(channelId, guildId, true);
				const channel = await this.rest.getChannel(channelId).catch(() => undefined);
				if (channel !== undefined) this.onChannelUpsert(guildId, channel);
				return "This channel is mirrored again.";
			}

			case "backfill": {
				const requested = Number(options.get("limit") ?? "");
				const maximum = Number.isSafeInteger(requested) && requested > 0
					? Math.min(requested, this.config.backfillMaxMessages)
					: this.config.backfillMaxMessages;
				const result = await this.backfill(channelId, { maximumMessages: maximum, drain: false });
				return `Backfill queued: ${result.enqueued} message(s) from this channel will be mirrored oldest-first.`;
			}

			case "link": {
				const target = options.get("space");
				return this.linkGuildSpace(channelId, guildId, typeof target === "string" ? target : undefined);
			}

			case "unlink": {
				const guildRow = this.db.getGuild(guildId);
				this.db.setGuildRoomId(guildId, null);
				this.db.enqueue("ensure_guild", `guild:${guildId}`, { guildId }, {
					id: guildId,
					name: guildRow?.name ?? undefined,
					channels: await this.rest.getGuildChannels(guildId).catch(() => [] as DiscordChannel[])
				});
				return `Unlinked: a fresh default Matrix space (#discord-guild-${guildId}) will be created for this guild. Existing channel rooms and history stay in the previously linked space; new channels will go to the default space.`;
			}

			case "repair": {
				return this.repairGuild(guildId);
			}

			case "owner": {
				const mxid = options.get("mxid");

				if (typeof mxid !== "string" || !/^@[^:\s]+:[^\s]+$/.test(mxid)) {
					return "That does not look like a Matrix user ID (@user:server).";
				}

				const guildRow = this.db.getGuild(guildId);

				if (guildRow?.roomId == null) {
					return "No Matrix space exists for this guild yet — post a message first (or run `/flow-bridge repair`), then retry.";
				}

				const rooms = [
					guildRow.roomId,
					...this.db.listChannels().filter((channel) => channel.guildId === guildId && channel.roomId !== null).map((channel) => channel.roomId as string)
				];
				let granted = 0;
				let failed = 0;

				for (const roomId of rooms) {
					try {
						const current = await this.matrix.getRoomStateEvent(this.botAccessToken ?? "", roomId, "m.room.power_levels", "") ?? {};
						const users = { ...(current.users as Record<string, unknown> | undefined ?? {}), [mxid]: 100 };

						await this.internal.sendEvent(
							roomId,
							this.botUserId ?? "",
							"m.room.power_levels",
							`owner-${hashKey(`${roomId}:${mxid}`)}`,
							{ ...current, users },
							{ stateKey: "" }
						);
						granted++;
					} catch (error) {
						failed++;
						this.logger.warn(`Granting PL100 to ${mxid} in ${roomId} failed: ${error instanceof Error ? error.message : error}`);
					}
				}

				if (granted > 0) this.db.setGuildOwnerId(guildId, mxid);

				return `Granted power level 100 to ${mxid} in this guild's Matrix space and ${granted} room(s)${failed > 0 ? ` (${failed} failed — see bridge logs)` : ""}. They can now co-administer this mirror from Matrix; the bridge bot keeps its own PL 100 so it can keep linking channels.`;
			}

			default:
				return commandUsage;
		}
	};

	// Conflict detection shared by `status` (report) and `repair` (fix):
	// dead-lettered outbox ops, and mapped Matrix rooms the bridge bot no
	// longer administers (deleted, bot removed, power revoked, or an
	// adopted room nobody granted it PL 100 in).
	private async detectConflicts(
		guildId: string,
		spaceRoomId: string | null,
		channels: BridgeChannelRow[]
	): Promise<string[]> {
		const conflicts: string[] = [];
		const deadCount = this.db.countDeadOutbox(guildId);

		if (deadCount > 0) {
			conflicts.push(`${deadCount} dead-lettered operation(s) waiting — repair clears and retries them.`);
		}

		if (spaceRoomId !== null && !(await this.verifyMatrixRoomAdmin(spaceRoomId))) {
			conflicts.push(`bridge bot does not administer the Matrix space ${spaceRoomId} (or it no longer exists).`);
		}

		for (const channel of channels) {
			if (channel.roomId === null) {
				conflicts.push(`channel ${channel.discordId} (${channel.name ?? "?"}) has no Matrix room yet.`);
			} else if (!(await this.verifyMatrixRoomAdmin(channel.roomId))) {
				conflicts.push(`bridge bot does not administer the Matrix room ${channel.roomId} for channel ${channel.discordId} (or it no longer exists).`);
			}
		}

		return conflicts;
	};

	private async repairGuild(guildId: string): Promise<string> {
		const guildRow = this.db.getGuild(guildId);
		const channels = this.db.listChannels().filter((channel) => channel.guildId === guildId);
		const clearedDead = this.db.clearDeadOutbox(guildId);
		const detached: string[] = [];

		// Detach mappings pointing at rooms the bot cannot administer:
		// re-provisioning below recreates them (an alias still squatted
		// by an unadministered room falls back to a fresh room without
		// the alias — see createRoomWithFallback).
		if (guildRow?.roomId != null && !(await this.verifyMatrixRoomAdmin(guildRow.roomId, { forceRefresh: true }))) {
			this.db.setGuildRoomId(guildId, null);
			detached.push(guildRow.roomId);
		}

		for (const channel of channels) {
			if (channel.roomId !== null && !(await this.verifyMatrixRoomAdmin(channel.roomId, { forceRefresh: true }))) {
				this.db.setChannelRoomId(channel.discordId, null);
				detached.push(channel.roomId);
			}
		}

		const [guild, discordChannels] = await Promise.all([
			this.rest.getGuild(guildId),
			this.rest.getGuildChannels(guildId).catch(() => [] as DiscordChannel[])
		]);
		this.db.enqueue("ensure_guild", `guild:${guildId}`, { guildId }, { ...guild, channels: discordChannels });

		const lines = [
			"Repair queued for this guild:",
			`- cleared ${clearedDead} dead-lettered operation(s) for retry`,
			detached.length > 0
				? `- detached ${detached.length} room(s) the bot does not administer (${detached.join(", ")}); they will be recreated and re-linked`
				: "- no broken room mappings found",
			"- re-queued provisioning of the space and its channels"
		];

		return lines.join("\n");
	};

	private async linkGuildSpace(_channelId: string, guildId: string, target: string | undefined): Promise<string> {
		if (target === undefined || target === "") {
			return `Usage: /flow-bridge link <#spaceAlias:${this.serverName}|!roomId>`;
		}

		await this.ensureBot();

		let roomId: string | null;

		if (target.startsWith("!")) {
			roomId = target;
		} else if (target.startsWith("#")) {
			roomId = await this.matrix.getRoomIdByAlias(this.botAccessToken ?? "", target);
		} else {
			return "That does not look like a Matrix space alias (#alias:server) or room ID (!id:server).";
		}

		if (roomId === null) {
			return `Matrix space ${target} was not found. Create it first (e.g. in Element), then retry.`;
		}

		// The bridge shapes the space (child links are state events), so
		// it must administer the target — force a fresh verdict because
		// an operator may have just granted power levels.
		if (!(await this.verifyMatrixRoomAdmin(roomId, { forceRefresh: true }))) {
			return `I can't use ${target}: the bridge bot (${this.botUserId ?? "?"}) is not an administrator there. ` +
				`Invite it into that space and grant it power level 100, then run \`/flow-bridge link ${target}\` again.`;
		}

		const previousRoomId = this.db.getGuild(guildId)?.roomId ?? null;

		if (previousRoomId === roomId) {
			return `This guild is already linked to ${roomId}.`;
		}

		// Adopt the space under its current name so name-sync does not
		// fight the operator's chosen name until the Discord guild is
		// actually renamed.
		const nameState = await this.matrix.getRoomStateEvent(this.botAccessToken ?? "", roomId, "m.room.name", "");
		const spaceName = typeof nameState?.name === "string" ? nameState.name : undefined;

		this.db.upsertGuild({
			discordId: guildId,
			roomId,
			name: spaceName ?? this.db.getGuild(guildId)?.name ?? null,
			enabled: this.db.getGuild(guildId)?.enabled ?? true,
			matrixOwnerId: this.db.getGuild(guildId)?.matrixOwnerId ?? null
		});

		// Re-link every mapped channel room into the adopted space (and
		// detach it from the previous default space) so the Matrix tree
		// matches the new pairing, not just our database.
		let relinkFailures = 0;

		for (const channel of this.db.listChannels().filter((entry) => entry.guildId === guildId && entry.roomId !== null)) {
			const channelRoomId = channel.roomId;

			if (channelRoomId === null) continue;

			try {
				await this.internal.sendEvent(roomId, this.botUserId ?? "", "m.space.child", `link-${guildId}-${channel.discordId}`, { via: [this.serverName] }, { stateKey: channelRoomId });
				await this.internal.sendEvent(channelRoomId, this.botUserId ?? "", "m.space.parent", `linkp-${guildId}-${channel.discordId}`, { via: [this.serverName], canonical: true }, { stateKey: roomId });

				if (previousRoomId !== null) {
					await this.internal.sendEvent(previousRoomId, this.botUserId ?? "", "m.space.child", `unlink-${guildId}-${channel.discordId}`, {}, { stateKey: channelRoomId });
				}
			} catch (error) {
				relinkFailures++;
				this.logger.warn(`Relinking channel ${channel.discordId} into ${roomId} failed: ${error instanceof Error ? error.message : error}`);
			}
		}

		return `Linked this guild to Matrix space ${roomId}.${relinkFailures > 0 ? ` (${relinkFailures} channel(s) could not be re-linked; check the bridge logs.)` : ""} New channels will be created inside it.`;
	};

	// -- outbox processing ----------------------------------------------------

	startWorker(): void {
		if (this.workerTimer !== undefined) return;

		this.workerTimer = setInterval(() => {
			void this.tick();
		}, 250);
		this.workerTimer.unref?.();
	};

	stopWorker(): void {
		if (this.workerTimer !== undefined) clearInterval(this.workerTimer);
		this.workerTimer = undefined;
	};

	async tick(): Promise<void> {
		if (this.ticking) return;
		this.ticking = true;

		try {
			if (this.config.isKillSwitchOn()) {
				if (!this.killSwitchWarned) {
					this.killSwitchWarned = true;
					this.logger.warn("Bridge kill switch is on (FLOW_BRIDGE_KILL_SWITCH=1); outbox processing is paused.");
				}
				return;
			}
			this.killSwitchWarned = false;

			const op = this.db.nextOutbox();

			if (op === undefined) return;

			try {
				await this.processOp(op);
				this.db.completeOutbox(op.id);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const attempts = op.attempts + 1;
				const dead = attempts >= 12;
				const backoff = Math.min(30_000 * 2 ** op.attempts, 300_000);

				this.db.failOutbox(op.id, message, Date.now() + backoff, dead);
				this.logger.warn(`Outbox op ${op.kind} (${op.dedupeKey}) attempt ${attempts} failed${dead ? " and dead-lettered" : ""}: ${message}`);
			}
		} finally {
			this.ticking = false;
		}
	};

	async processOp(op: OutboxRow): Promise<void> {
		switch (op.kind) {
			case "ensure_guild": {
				const guild = op.payload as DiscordGuild;
				const roomId = await this.ensureGuild(guild);

				if (roomId === null) return;

				for (const channel of guild.channels ?? []) {
					if (!isTextChannelType(channel.type)) continue;
					await this.ensureChannel(guild.id, channel);
				}

				this.logger.info(`Ensured guild ${guild.id} as space ${roomId}.`);
				return;
			}

			case "ensure_channel": {
				const payload = op.payload as { guild_id: string; channel: DiscordChannel };
				await this.ensureChannel(payload.guild_id, payload.channel);
				return;
			}

			case "message_create":
				await this.processMessageCreate(op.payload as DiscordMessage);
				return;

			case "message_update":
				await this.processMessageUpdate(op.payload as DiscordPartialMessage);
				return;

			case "message_delete":
				await this.processMessageDelete(op.payload as { id: string; channel_id: string });
				return;

			case "reaction_add":
				await this.processReactionAdd(op.payload as ReactionPayload);
				return;

			case "reaction_remove":
				await this.processReactionRemove(op.payload as ReactionPayload);
				return;
		}
	};

	// Null means "skip this message permanently" (non-text channel, or a
	// guild where the Discord bot is not an administrator) — the caller
	// completes the op instead of retrying it.
	private async resolveRoomForMessage(message: DiscordMessage): Promise<{ roomId: string; ghostUserId: string } | null> {
		const guildId = message.guild_id ?? "";

		const access = await this.computeDiscordGuildAccess(guildId);

		if (!access.allowed) {
			this.logger.error(`Skipping message ${message.id}: Discord bot lacks ${access.missing.join(" + ")} in guild ${guildId}.`);
			return null;
		}

		let channelRow = this.db.getChannel(message.channel_id);

		// The message claims one guild; the channel mapping says another.
		// Never mirror across servers: skip loudly.
		if (channelRow !== undefined && channelRow.guildId !== guildId) {
			this.logger.error(
				`Skipping message ${message.id}: channel ${message.channel_id} is mapped to guild ${channelRow.guildId} ` +
				`but the message arrived with guild_id ${guildId}.`
			);
			return null;
		}

		if (channelRow?.enabled === false) {
			this.logger.debug(`Skipping message ${message.id}: channel ${message.channel_id} is paused by its guild admins.`);
			return null;
		}

		if (channelRow?.roomId === undefined || channelRow.roomId === null) {
			const channel = await this.rest.getChannel(message.channel_id);

			if (channel.guild_id !== undefined && guildId !== "" && channel.guild_id !== guildId) {
				this.logger.error(
					`Skipping message ${message.id}: channel ${channel.id} belongs to guild ${channel.guild_id} ` +
					`but the message arrived with guild_id ${guildId}.`
				);
				return null;
			}

			if (!isTextChannelType(channel.type)) {
				this.logger.debug(`Skipping message ${message.id}: channel ${channel.id} is not a text channel (type ${channel.type}).`);
				return null;
			}

			const roomId = await this.ensureChannel(guildId || channel.guild_id || "", channel);

			if (roomId === null) return null;

			channelRow = this.db.getChannel(message.channel_id);

			if (channelRow?.roomId !== roomId) throw new Error(`Channel ${channel.id} could not be mapped to a room.`);
		}

		const ghostUserId = await this.ensureGhost(message.author);
		await this.ensureJoined(channelRow.roomId, ghostUserId);

		return { roomId: channelRow.roomId, ghostUserId };
	};

	private convertedBody(content: string, embeds: DiscordMessage["embeds"]): { body: string; formattedBody: string } {
		const converted = convertDiscordText(content, this.resolvers);
		const embedText = embedsToText(embeds);
		const body = [converted.body, embedText].filter((part) => part.trim() !== "").join("\n\n");
		const embedHtml = embedText.split("\n").map((line) => convertDiscordText(line, this.resolvers).formattedBody).join("<br>");
		const formattedBody = [converted.formattedBody, embedHtml].filter((part) => part.trim() !== "").join("<br><br>");

		return { body, formattedBody };
	};

	private async processMessageCreate(message: DiscordMessage): Promise<void> {
		if (this.db.getMessage(message.id) !== undefined) return;
		if (message.guild_id === undefined) return;

		const resolved = await this.resolveRoomForMessage(message);

		if (resolved === null) return;

		const { roomId, ghostUserId } = resolved;
		const { body, formattedBody } = this.convertedBody(message.content ?? "", message.embeds);
		const origin = originMarker(message.guild_id, message.channel_id, message.id);

		let mainEventId: string | undefined;

		if (body.trim() !== "") {
			const content: Record<string, unknown> = {
				msgtype: "m.text",
				body,
				...origin
			};

			if (formattedBody !== "") {
				content.format = "org.matrix.custom.html";
				content.formatted_body = formattedBody;
			}

			const referencedId = message.message_reference?.message_id ?? message.referenced_message?.id;

			if (referencedId !== undefined) {
				const referenced = this.db.getMessage(referencedId);

				if (referenced !== undefined) {
					content["m.relates_to"] = { "m.in_reply_to": { event_id: referenced.matrixEventId } };
				}
			}

			const sent = await this.sendAsGhost(roomId, ghostUserId, "m.room.message", `d-${message.id}`, content);
			mainEventId = sent.event_id;
		}

		const attachmentEventIds: string[] = [];

		for (const [index, attachment] of (message.attachments ?? []).entries()) {
			const uploaded = await this.uploadAttachment(attachment);

			if (uploaded === null) continue;

			const kind = attachmentKind(attachment);
			const msgtype = kind === "image" ? "m.image" : kind === "video" ? "m.video" : kind === "audio" ? "m.audio" : "m.file";
			const info: Record<string, unknown> = {
				mimetype: uploaded.contentType,
				size: uploaded.size
			};

			if (attachment.width !== undefined) info.w = attachment.width;
			if (attachment.height !== undefined) info.h = attachment.height;

			const sent = await this.sendAsGhost(roomId, ghostUserId, "m.room.message", `d-${message.id}-a${index}`, {
				msgtype,
				body: attachment.filename,
				url: uploaded.uri,
				info,
				...origin
			});

			attachmentEventIds.push(sent.event_id);
		}

		const primaryEventId = mainEventId ?? attachmentEventIds[0];

		if (primaryEventId !== undefined) {
			this.db.recordMessage({
				discordMessageId: message.id,
				channelId: message.channel_id,
				guildId: message.guild_id,
				roomId,
				authorDiscordId: message.author.id,
				matrixEventId: primaryEventId
			}, attachmentEventIds.filter((eventId) => eventId !== primaryEventId));
		}

		const channelRow = this.db.getChannel(message.channel_id);

		if (channelRow && (channelRow.backfillCursor === null || snowflakeIsAfter(message.id, channelRow.backfillCursor))) {
			this.db.upsertChannel({ ...channelRow, backfillCursor: message.id });
		}
	};

	private async uploadAttachment(attachment: DiscordAttachment): Promise<{ uri: string; contentType: string; size: number } | null> {
		if (attachment.size !== undefined && attachment.size > this.config.maximumAttachmentBytes) {
			this.logger.warn(`Skipping oversized attachment ${attachment.filename} (${attachment.size} bytes).`);
			return null;
		}

		try {
			const uploaded = await this.uploadBytesFromUrl(attachment.url, attachment.filename);

			return {
				uri: uploaded.uri,
				contentType: attachment.content_type ?? uploaded.contentType,
				size: attachment.size ?? uploaded.size
			};
		} catch (error) {
			this.logger.warn(`Could not mirror attachment ${attachment.filename}:`, error instanceof Error ? error.message : error);
			return null;
		}
	};

	private async processMessageUpdate(partial: DiscordPartialMessage): Promise<void> {
		const existing = this.db.getMessage(partial.id);

		if (existing === undefined) {
			try {
				const full = await this.rest.getMessage(partial.channel_id, partial.id);
				await this.processMessageCreate(full);
			} catch {
				// Message is gone (or never mirrored); an update for it is a no-op.
			}
			return;
		}

		let source: DiscordMessage | DiscordPartialMessage = partial;

		if (partial.content === undefined || partial.embeds === undefined) {
			try {
				source = await this.rest.getMessage(partial.channel_id, partial.id);
			} catch {
				// Fall back to whatever the partial payload carried.
			}
		}

		const { body, formattedBody } = this.convertedBody(source.content ?? "", source.embeds);

		if (body.trim() === "") return;

		const ghostUserId = this.ghostIdFor(existing.authorDiscordId)
			?? await this.ensureGhost({ id: existing.authorDiscordId, username: existing.authorDiscordId });

		await this.ensureJoined(existing.roomId, ghostUserId);

		const newContent: Record<string, unknown> = { msgtype: "m.text", body };

		if (formattedBody !== "") {
			newContent.format = "org.matrix.custom.html";
			newContent.formatted_body = formattedBody;
		}

		const content: Record<string, unknown> = {
			msgtype: "m.text",
			body: `* ${body}`,
			...originMarker(existing.guildId ?? "", existing.channelId, existing.discordMessageId),
			"m.new_content": newContent,
			"m.relates_to": {
				rel_type: "m.replace",
				event_id: existing.matrixEventId
			}
		};

		if (formattedBody !== "") {
			content.format = "org.matrix.custom.html";
			content.formatted_body = `* ${formattedBody}`;
		}

		const editedPart = partial.edited_timestamp ?? hashKey(body);
		await this.sendAsGhost(existing.roomId, ghostUserId, "m.room.message", `d-${existing.discordMessageId}-u${editedPart}`, content);
	};

	private async processMessageDelete(payload: { id: string; channel_id: string }): Promise<void> {
		const existing = this.db.getMessage(payload.id);

		if (existing === undefined) return;

		const ghostUserId = this.ghostIdFor(existing.authorDiscordId)
			?? await this.ensureGhost({ id: existing.authorDiscordId, username: existing.authorDiscordId });

		const eventIds = this.db.listMessageEventIds(payload.id);

		for (const [index, eventId] of eventIds.entries()) {
			await this.internal.sendEvent(
				existing.roomId,
				ghostUserId,
				"m.room.redaction",
				`d-${payload.id}-del-${index}`,
				{ reason: "Deleted on Discord" },
				{ redacts: eventId }
			);
		}

		this.db.deleteMessage(payload.id);
	};

	private async discordUserForReaction(payload: ReactionPayload): Promise<DiscordUser> {
		if (payload.member?.user !== undefined) return payload.member.user;

		const known = this.db.getUser(payload.user_id);

		if (known !== undefined) return { id: payload.user_id, username: known.displayName ?? payload.user_id };

		try {
			return await this.rest.getUser(payload.user_id);
		} catch {
			return { id: payload.user_id, username: payload.user_id };
		}
	};

	private async processReactionAdd(payload: ReactionPayload): Promise<void> {
		const existing = this.db.getMessage(payload.message_id);

		if (existing === undefined) return;

		const emojiKey = reactionEmojiKey(payload.emoji);

		if (emojiKey === "" || this.db.getReaction(payload.message_id, payload.user_id, emojiKey) !== undefined) return;

		const ghostUserId = await this.ensureGhost(await this.discordUserForReaction(payload));
		await this.ensureJoined(existing.roomId, ghostUserId);

		const sent = await this.sendAsGhost(
			existing.roomId,
			ghostUserId,
			"m.reaction",
			`d-${payload.message_id}-r-${payload.user_id}-${hashKey(emojiKey)}`,
			{
				"m.relates_to": {
					rel_type: "m.annotation",
					event_id: existing.matrixEventId,
					key: emojiKey
				}
			}
		);

		this.db.recordReaction(payload.message_id, payload.user_id, emojiKey, payload.channel_id, sent.event_id);
	};

	private async processReactionRemove(payload: ReactionPayload): Promise<void> {
		const existing = this.db.getMessage(payload.message_id);

		if (existing === undefined) return;

		const emojiKey = reactionEmojiKey(payload.emoji);
		const reactionEventId = this.db.getReaction(payload.message_id, payload.user_id, emojiKey);

		if (reactionEventId === undefined) return;

		const ghostUserId = this.ghostIdFor(payload.user_id)
			?? await this.ensureGhost(await this.discordUserForReaction(payload));

		await this.internal.sendEvent(
			existing.roomId,
			ghostUserId,
			"m.room.redaction",
			`d-${payload.message_id}-rx-${payload.user_id}-${hashKey(emojiKey)}`,
			{ reason: "Reaction removed on Discord" },
			{ redacts: reactionEventId }
		);

		this.db.deleteReaction(payload.message_id, payload.user_id, emojiKey);
	};

	// -- backfill & status ----------------------------------------------------

	// `drain: false` (guild `backfill` command) only enqueues: the worker
	// loop then processes the ops in order, so no concurrent drainer can
	// double-process an op. History is enqueued through
	// enqueueMessageCreate directly so replayed `/flow-bridge` commands
	// from old channel history are mirrored as text, never re-executed.
	async backfill(
		channelDiscordId?: string,
		options: { maximumMessages?: number; drain?: boolean } = {}
	): Promise<{ enqueued: number; channels: number }> {
		const maximumMessages = options.maximumMessages ?? this.config.backfillMaxMessages;
		const targets = channelDiscordId !== undefined
			? [this.db.getChannel(channelDiscordId)].filter((row) => row !== undefined)
			: this.db.listChannels().filter((row) => row.roomId !== null);

		let enqueued = 0;

		for (const target of targets) {
			const collected: DiscordMessage[] = [];
			let before: string | undefined = target.backfillCursor ?? undefined;

			while (collected.length < maximumMessages) {
				const page = await this.rest.fetchMessages(target.discordId, { before, limit: 100 });

				if (page.length === 0) break;

				collected.push(...page);
				before = page[page.length - 1]?.id;

				if (page.length < 100 || before === undefined) break;
			}

			const ascending = [...collected].sort((a, b) => {
				try {
					return BigInt(a.id) < BigInt(b.id) ? -1 : 1;
				} catch {
					return a.id < b.id ? -1 : 1;
				}
			});

			for (const message of ascending) {
				if (message.type !== 0 && message.type !== 19) continue;
				if (this.enqueueMessageCreate(message)) enqueued++;
			}

			const newest = ascending[ascending.length - 1];

			if (newest !== undefined && (target.backfillCursor === null || snowflakeIsAfter(newest.id, target.backfillCursor))) {
				this.db.upsertChannel({ ...target, backfillCursor: newest.id });
			}
		}

		if (enqueued > 0) {
			this.logger.info(`Backfill enqueued ${enqueued} message(s) across ${targets.length} channel(s).`);

			if (options.drain !== false) {
				await this.drainOutbox();
			}
		}

		return { enqueued, channels: targets.length };
	};

	private async drainOutbox(): Promise<void> {
		for (;;) {
			const op = this.db.nextOutbox();

			if (op === undefined) return;

			try {
				await this.processOp(op);
				this.db.completeOutbox(op.id);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const attempts = op.attempts + 1;
				this.db.failOutbox(op.id, message, Date.now(), attempts >= 12);
				this.logger.warn(`Backfill op ${op.kind} (${op.dedupeKey}) failed: ${message}`);

				if (attempts >= 3) return;
			}
		}
	};

	status() {
		const channels = this.db.listChannels();

		return {
			botUserId: this.botUserId ?? null,
			counts: this.db.counts(),
			outbox: this.db.outboxStats(),
			// The full Discord → Matrix routing table, so an operator can
			// eyeball that each guild mirrors into its own space/rooms.
			mappings: this.db.listGuilds().map((guild) => ({
				guildId: guild.discordId,
				name: guild.name,
				spaceRoomId: guild.roomId,
				matrixOwnerId: guild.matrixOwnerId,
				enabled: guild.enabled,
				channels: channels
					.filter((channel) => channel.guildId === guild.discordId)
					.map((channel) => ({
						channelId: channel.discordId,
						name: channel.name,
						roomId: channel.roomId,
						enabled: channel.enabled
					}))
			}))
		};
	};
}
