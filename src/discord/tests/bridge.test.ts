import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { Logger } from "../../shared/logger.ts";

import type { BridgeConfig } from "../config.ts";
import { BridgeDatabase } from "../lib/database.ts";
import { BridgeService, type DiscordRestLike, type InternalLike, type MatrixBotLike } from "../lib/bridge.ts";
import type { DiscordChannel, DiscordGuild, DiscordMessage, DiscordUser } from "../lib/types.ts";

const silentLogger = {
	debug: () => undefined,
	info: () => undefined,
	warn: () => undefined,
	error: () => undefined,
	clone: () => silentLogger as unknown as Logger,
	jump: () => undefined
} as unknown as Logger;

interface SentEvent {
	roomId: string;
	sender: string;
	type: string;
	transactionId: string;
	content: Record<string, unknown>;
	options: { stateKey?: string; redacts?: string };
	eventId: string;
};

class FakeInternal implements InternalLike {
	users = new Map<string, { kind: string }>();
	roomsByAlias = new Map<string, string>();
	joins: Array<{ roomId: string; userId: string }> = [];
	sends: SentEvent[] = [];
	private roomCounter = 0;
	private eventCounter = 0;

	async health(): Promise<{ enabled: boolean; kill_switch: boolean }> {
		return { enabled: true, kill_switch: false };
	}

	async createUser(input: { localpart: string; kind: "ghost" | "bot" }): Promise<{ user_id: string; created: boolean }> {
		const userId = `@${input.localpart}:flow.wixonic.fr`;
		const created = !this.users.has(input.localpart);
		this.users.set(input.localpart, { kind: input.kind });
		return { user_id: userId, created };
	}

	async createRoom(input: { alias_localpart?: string }): Promise<{ room_id: string; created: boolean }> {
		if (input.alias_localpart !== undefined) {
			const existing = this.roomsByAlias.get(input.alias_localpart);
			if (existing !== undefined) return { room_id: existing, created: false };
		}

		const roomId = `!room${++this.roomCounter}:flow.wixonic.fr`;
		if (input.alias_localpart !== undefined) this.roomsByAlias.set(input.alias_localpart, roomId);
		return { room_id: roomId, created: true };
	}

	async joinRoom(roomId: string, userId: string): Promise<unknown> {
		this.joins.push({ roomId, userId });
		return { room_id: roomId, user_id: userId, joined: true };
	}

	async sendEvent(
		roomId: string,
		sender: string,
		type: string,
		transactionId: string,
		content: Record<string, unknown>,
		options: { stateKey?: string; redacts?: string } = {}
	): Promise<{ event_id: string }> {
		const eventId = `$fake${++this.eventCounter}`;
		this.sends.push({ roomId, sender, type, transactionId, content, options, eventId });
		return { event_id: eventId };
	}
}

class FakeMatrix implements MatrixBotLike {
	uploads: Array<{ filename: string; size: number }> = [];
	deniedRooms = new Set<string>();
	notJoinedRooms = new Set<string>();
	aliasRooms = new Map<string, string>();

	async login(): Promise<{ accessToken: string; deviceId: string }> {
		return { accessToken: "bot-token", deviceId: "FLOWBRIDGE" };
	}

	async whoami(): Promise<boolean> {
		return true;
	}

	async upload(_token: string, bytes: Uint8Array, filename: string): Promise<string> {
		this.uploads.push({ filename, size: bytes.length });
		return `mxc://flow.wixonic.fr/upload${this.uploads.length}`;
	}

	async getJoinedMemberIds(_token: string, roomId: string): Promise<string[] | null> {
		if (this.notJoinedRooms.has(roomId)) return null;
		return ["@flow_bridge:flow.wixonic.fr"];
	}

	async getRoomStateEvent(_token: string, roomId: string, type: string): Promise<Record<string, unknown> | null> {
		if (type !== "m.room.power_levels") return null;
		return { users: { "@flow_bridge:flow.wixonic.fr": this.deniedRooms.has(roomId) ? 50 : 100 } };
	}

	async getRoomIdByAlias(_token: string, alias: string): Promise<string | null> {
		return this.aliasRooms.get(alias) ?? null;
	}
}

class FakeRest implements DiscordRestLike {
	users = new Map<string, DiscordUser>();
	channels = new Map<string, DiscordChannel>();
	guilds = new Map<string, DiscordGuild>();
	memberRoles = new Map<string, string[]>();
	messagesByChannel = new Map<string, DiscordMessage[]>();
	fullMessages = new Map<string, DiscordMessage>();

	async getUser(userId: string): Promise<DiscordUser> {
		const user = this.users.get(userId);
		if (user === undefined) throw new Error("Unknown User");
		return user;
	}

	async getCurrentUser(): Promise<DiscordUser> {
		return { id: "999", username: "flow-bridge-bot" };
	}

	async getCurrentUserGuilds(): Promise<Array<{ id: string; name: string; owner?: boolean }>> {
		return [...this.guilds.values()].map((guild) => ({ id: guild.id, name: guild.name }));
	}

	memberByUser = new Map<string, string[]>();
	registeredGuildCommands: Array<{ applicationId: string; guildId: string; commands: unknown[] }> = [];
	deferredInteractions: string[] = [];
	interactionReplies: string[] = [];

	async getGuildMember(guildId: string, userId: string): Promise<{ roles?: string[] }> {
		// The bot itself (999) resolves through memberRoles, like the
		// real GET /guilds/{id}/members/{botId} call the bridge now makes.
		if (userId === "999") return { roles: this.memberRoles.get(guildId) ?? ["role-admin"] };

		return { roles: this.memberByUser.get(`${guildId}:${userId}`) ?? [] };
	}

	async getGuildChannels(guildId: string): Promise<DiscordChannel[]> {
		return [...this.channels.values()].filter((channel) => channel.guild_id === guildId);
	}

	async registerGuildCommands(applicationId: string, guildId: string, commands: unknown[]): Promise<void> {
		this.registeredGuildCommands.push({ applicationId, guildId, commands });
	}

	async deferInteraction(interactionId: string): Promise<void> {
		this.deferredInteractions.push(interactionId);
	}

	async editInteractionResponse(_applicationId: string, _token: string, content: string): Promise<void> {
		this.interactionReplies.push(content);
	}

	async getChannel(channelId: string): Promise<DiscordChannel> {
		const channel = this.channels.get(channelId);
		if (channel === undefined) throw new Error("Unknown Channel");
		return channel;
	}

	async getGuild(guildId: string): Promise<DiscordGuild> {
		const guild = this.guilds.get(guildId);
		if (guild === undefined) throw new Error("Unknown Guild");
		return guild;
	}

	async getMessage(_channelId: string, messageId: string): Promise<DiscordMessage> {
		const message = this.fullMessages.get(messageId);
		if (message === undefined) throw new Error("Unknown Message");
		return message;
	}

	async fetchMessages(channelId: string, options: { before?: string; limit?: number } = {}): Promise<DiscordMessage[]> {
		const all = [...(this.messagesByChannel.get(channelId) ?? [])]
			.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1));

		const filtered = options.before === undefined
			? all
			: all.filter((message) => BigInt(message.id) < BigInt(options.before ?? "0"));

		return filtered.slice(0, options.limit ?? 100);
	}

	async download(): Promise<{ bytes: Uint8Array; contentType: string }> {
		return { bytes: new Uint8Array([137, 80, 78, 71]), contentType: "image/png" };
	}
}

const GUILD_ID = "111111111111111111";
const CHANNEL_ID = "222222222222222222";

const makeService = () => {
	const database = new BridgeDatabase(":memory:");
	const internal = new FakeInternal();
	const matrix = new FakeMatrix();
	const rest = new FakeRest();

	rest.users.set("123", { id: "123", username: "mara", global_name: "Mara" });
	rest.users.set("456", { id: "456", username: "otto" });
	rest.channels.set(CHANNEL_ID, { id: CHANNEL_ID, guild_id: GUILD_ID, name: "general", topic: "chat", type: 0, position: 1 });
	rest.guilds.set(GUILD_ID, {
		id: GUILD_ID,
		name: "Test Guild",
		owner_id: "someone-else",
		roles: [
			{ id: "role-admin", name: "admins", permissions: "8" },
			{ id: "role-plain", name: "members", permissions: "66560" },
			{ id: "role-viewonly", name: "viewers", permissions: "1024" }
		]
	});
	rest.memberRoles.set(GUILD_ID, ["role-admin", "role-plain"]);

	let killSwitch = false;

	const config: BridgeConfig = {
		discordToken: "token",
		internalUrl: "http://127.0.0.1:3073",
		internalSecret: "s".repeat(32),
		matrixUrl: "http://127.0.0.1:3073",
		botLocalpart: "flow_bridge",
		botPassword: "bridge-password-123",
		botDisplayName: "FLow Bridge",
		storageDirectory: ":memory:",
		guildAllowlist: null,
		backfillMaxMessages: 500,
		maximumAttachmentBytes: 100 * 1024 * 1024,
		isKillSwitchOn: () => killSwitch
	};

	const service = new BridgeService({ config, database, internal, matrix, rest, logger: silentLogger });

	const drain = async (): Promise<void> => {
		for (let guard = 0; guard < 200; guard++) {
			if (database.nextOutbox() === undefined) return;
			await service.tick();
		}
		throw new Error("Outbox did not drain");
	};

	return {
		service,
		database,
		internal,
		matrix,
		rest,
		drain,
		setKillSwitch: (value: boolean) => {
			killSwitch = value;
		}
	};
};

const guildPayload = (): DiscordGuild => ({
	id: GUILD_ID,
	name: "Test Guild",
	channels: [
		{ id: CHANNEL_ID, guild_id: GUILD_ID, name: "general", topic: "chat", type: 0, position: 1 },
		{ id: "333", guild_id: GUILD_ID, name: "voice", type: 2 }
	]
});

const textMessage = (overrides: Partial<DiscordMessage> = {}): DiscordMessage => ({
	id: "100000000000000001",
	channel_id: CHANNEL_ID,
	guild_id: GUILD_ID,
	author: { id: "123", username: "mara", global_name: "Mara" },
	content: "hello <@456> **world**",
	type: 0,
	...overrides
});

describe("BridgeService guild/channel provisioning", () => {
	test("GUILD_CREATE creates a space and text rooms, links children, skips voice", async () => {
		const { service, internal, database, drain } = makeService();
		await service.ensureBot();

		service.onGuildCreate(guildPayload());
		await drain();

		assert.equal(database.getGuild(GUILD_ID)?.roomId, "!room1:flow.wixonic.fr");
		assert.equal(database.getChannel(CHANNEL_ID)?.roomId, "!room2:flow.wixonic.fr");
		assert.equal(database.getChannel("333"), undefined);

		const childLink = internal.sends.find((send) => send.type === "m.space.child");
		assert.equal(childLink?.roomId, "!room1:flow.wixonic.fr");
		assert.equal(childLink?.options.stateKey, "!room2:flow.wixonic.fr");
		assert.equal(childLink?.sender, "@flow_bridge:flow.wixonic.fr");
	});
});

describe("BridgeService admin requirements", () => {
	test("a guild where the bot lacks Read Message History is skipped entirely (no admin needed, history is)", async () => {
		const { service, internal, database, rest, drain } = makeService();
		await service.ensureBot();

		// Bot only has a view-only role: 1024 (View Channel), no 65536.
		rest.memberRoles.set(GUILD_ID, ["role-viewonly"]);

		assert.equal(await service.verifyDiscordGuildAccess(GUILD_ID), false);
		assert.deepEqual(await service.checkDiscordAccess(), [{
			guildId: GUILD_ID,
			name: "Test Guild",
			access: false,
			missing: ["Read Message History"],
			recommendedMissing: ["Ajouter des réactions", "Envoyer des messages", "Intégrer des liens", "Joindre des fichiers", "Gérer les webhooks", "Envoyer des messages dans les fils"]
		}]);

		service.onGuildCreate(guildPayload());
		await drain();

		assert.equal(internal.roomsByAlias.size, 0);
		assert.equal(database.getGuild(GUILD_ID)?.roomId, null);
		assert.equal(database.getChannel(CHANNEL_ID), undefined);

		// Messages for the guild are refused at intake and at processing.
		assert.equal(service.onMessageCreate(textMessage()), false);
	});

	test("View Channel + Read Message History without Administrator is enough", async () => {
		const { service, rest } = makeService();
		await service.ensureBot();

		// Plain member role carries exactly 66560 and no Admin bit.
		rest.memberRoles.set(GUILD_ID, ["role-plain"]);

		assert.equal(await service.verifyDiscordGuildAccess(GUILD_ID), true);
	});

	test("@everyone alone can be enough (implicit role id == guild id)", async () => {
		const { service, rest } = makeService();
		await service.ensureBot();

		rest.guilds.set(GUILD_ID, {
			id: GUILD_ID,
			name: "Everyone Guild",
			owner_id: "someone-else",
			roles: [{ id: GUILD_ID, name: "@everyone", permissions: "66560" }]
		});
		rest.memberRoles.set(GUILD_ID, []);

		assert.equal(await service.verifyDiscordGuildAccess(GUILD_ID), true);
	});

	test("guild ownership counts even without any role permissions", async () => {
		const { service, rest } = makeService();
		await service.ensureBot();

		rest.guilds.set(GUILD_ID, { id: GUILD_ID, name: "Mine", owner_id: "999", roles: [] });
		rest.memberRoles.set(GUILD_ID, []);

		assert.equal(await service.verifyDiscordGuildAccess(GUILD_ID), true);
	});

	test("a Matrix room the bot does not administer (PL < 100) is not adopted", async () => {
		const { service, internal, database, matrix, drain } = makeService();
		await service.ensureBot();

		// The space will be !room1 (bot-admin), the channel room !room2
		// (pre-existing, bot only PL 50 there).
		matrix.deniedRooms.add("!room2:flow.wixonic.fr");

		service.onGuildCreate(guildPayload());
		await drain();

		assert.equal(database.getGuild(GUILD_ID)?.roomId, "!room1:flow.wixonic.fr");
		assert.equal(database.getChannel(CHANNEL_ID), undefined);
		assert.ok(!internal.sends.some((send) => send.options.stateKey === "!room2:flow.wixonic.fr"));

		// The refused room itself fails verification; every mapped room
		// (just the space here) still passes.
		assert.equal(await service.verifyMatrixRoomAdmin("!room2:flow.wixonic.fr"), false);

		const matrixChecks = await service.checkMatrixAdmins();
		assert.deepEqual(
			matrixChecks.filter((entry) => !entry.admin).map((entry) => entry.roomId),
			[]
		);
	});
});

describe("BridgeService multi-server separation", () => {
	test("each guild mirrors into its own space/rooms, never across", async () => {
		const { service, internal, database, rest, drain } = makeService();
		await service.ensureBot();

		const guild2Id = "444444444444444444";
		const channel2Id = "555555555555555555";

		// Second guild: the bot owns it (admin via ownership), its only
		// text channel is also called "general" — names collide, IDs don't.
		rest.guilds.set(guild2Id, { id: guild2Id, name: "Second Guild", owner_id: "999", roles: [] });
		rest.memberRoles.set(guild2Id, []);
		rest.channels.set(channel2Id, { id: channel2Id, guild_id: guild2Id, name: "general", topic: null, type: 0, position: 0 });

		service.onGuildCreate(guildPayload());
		service.onGuildCreate({
			id: guild2Id,
			name: "Second Guild",
			channels: [{ id: channel2Id, guild_id: guild2Id, name: "general", topic: null, type: 0, position: 0 }]
		});
		await drain();

		const spaceA = database.getGuild(GUILD_ID)?.roomId;
		const channelA = database.getChannel(CHANNEL_ID)?.roomId;
		const spaceB = database.getGuild(guild2Id)?.roomId;
		const channelB = database.getChannel(channel2Id)?.roomId;

		assert.ok(spaceA && channelA && spaceB && channelB);
		assert.notEqual(spaceA, spaceB);
		assert.notEqual(channelA, channelB);
		assert.equal(database.getChannel(channel2Id)?.guildId, guild2Id);
		assert.equal(database.getChannel(CHANNEL_ID)?.guildId, GUILD_ID);

		// Space child links pair each room with its own guild's space only.
		const childLinks = internal.sends
			.filter((send) => send.type === "m.space.child")
			.map((send) => `${send.roomId}->${send.options.stateKey}`);
		assert.deepEqual(childLinks.sort(), [`${spaceA}->${channelA}`, `${spaceB}->${channelB}`].sort());

		// A message from guild B lands in guild B's room, nowhere else.
		internal.sends.length = 0;
		service.onMessageCreate(textMessage({ id: "100000000000000060", channel_id: channel2Id, guild_id: guild2Id, content: "from B" }));
		await drain();

		const fromB = internal.sends.filter((send) => send.transactionId === "d-100000000000000060");
		assert.equal(fromB.length, 1);
		assert.equal(fromB[0]?.roomId, channelB);

		// A forged cross-server message (guild A's id, guild B's channel)
		// is refused, not mirrored into either room.
		service.onMessageCreate(textMessage({ id: "100000000000000061", channel_id: channel2Id, guild_id: GUILD_ID, content: "cross-server leak" }));
		await drain();
		assert.ok(!internal.sends.some((send) => send.transactionId === "d-100000000000000061"));

		// status() exposes the routing table for eyeballing.
		const mappings = service.status().mappings;
		const guildBMapping = mappings.find((mapping) => mapping.guildId === guild2Id);
		assert.equal(guildBMapping?.spaceRoomId, spaceB);
		assert.deepEqual(guildBMapping?.channels, [{ channelId: channel2Id, name: "general", roomId: channelB, enabled: true }]);
	});
});

describe("BridgeService guild self-service slash commands", () => {
	const setup = async () => {
		const harness = makeService();
		await harness.service.ensureBot();
		harness.service.onGuildCreate(guildPayload());
		await harness.drain();
		await harness.service.flushInteractions();
		harness.internal.sends.length = 0;

		// User 777 owns the guild; user 888 only holds the admin role.
		const guild = harness.rest.guilds.get(GUILD_ID);
		if (guild === undefined) throw new Error("fixture guild missing");
		guild.owner_id = "777";
		harness.rest.memberByUser.set(`${GUILD_ID}:888`, ["role-admin"]);

		let counter = 0;
		const interact = async (subcommand: string, authorId: string = "777", options: Array<{ name: string; value: unknown }> = []) => {
			const id = `interaction-${++counter}`;

			harness.service.onInteractionCreate({
				id,
				token: `token-${id}`,
				type: 1,
				guild_id: GUILD_ID,
				channel_id: CHANNEL_ID,
				member: { user: { id: authorId }, roles: [] },
				data: {
					name: "flow-bridge",
					options: [{ name: subcommand, type: 1, options: options.map((option) => ({ type: 3, ...option })) }]
				}
			});
			await harness.service.flushInteractions();
		};

		return { ...harness, interact };
	};

	test("slash commands are registered for the guild on GUILD_CREATE", async () => {
		const { rest, service } = await setup();

		assert.deepEqual(rest.deferredInteractions, []);
		assert.ok(rest.registeredGuildCommands.some((registration) => registration.guildId === GUILD_ID && registration.applicationId === "999"));

		const commands = rest.registeredGuildCommands[0]?.commands as Array<{ name: string; options?: Array<{ name: string }> }> | undefined;
		const subcommands = (commands?.[0]?.options ?? []).map((option) => option.name);
		assert.ok(subcommands.includes("status"));
		assert.ok(subcommands.includes("link"));
		assert.ok(subcommands.includes("repair"));
		assert.ok(subcommands.includes("owner"));

		await service.flushInteractions();
	});

	test("status answers admins only; non-admins get a refusal, nothing changes", async () => {
		const { service, internal, database, rest, interact } = await setup();

		await interact("status");
		assert.equal(rest.deferredInteractions.length, 1);
		assert.ok((rest.interactionReplies[0] ?? "").includes("Test Guild"));
		assert.ok((rest.interactionReplies[0] ?? "").includes(`#discord-guild-${GUILD_ID}:flow.wixonic.fr`));
		assert.ok((rest.interactionReplies[0] ?? "").includes("@flow_bridge:flow.wixonic.fr"));
		assert.ok((rest.interactionReplies[0] ?? "").includes("Conflicts: none."));

		await interact("disable", "666");
		assert.ok((rest.interactionReplies.at(-1) ?? "").includes("Only guild administrators"));
		assert.equal(database.getGuild(GUILD_ID)?.enabled, true);
		assert.ok(!internal.sends.some((send) => String(send.content.body ?? "").includes("flow-bridge")));
	});

	test("disable/enable and pause/resume gate mirroring", async () => {
		const { service, internal, database, drain, interact } = await setup();

		await interact("disable");
		assert.equal(database.getGuild(GUILD_ID)?.enabled, false);
		assert.equal(service.onMessageCreate(textMessage({ id: "100000000000000111", content: "while disabled" })), false);

		await interact("enable");
		await drain();

		assert.equal(service.onMessageCreate(textMessage({ id: "100000000000000113", content: "back again" })), true);
		await drain();
		assert.ok(internal.sends.some((send) => send.transactionId === "d-100000000000000113"));

		await interact("pause");
		assert.equal(database.getChannel(CHANNEL_ID)?.enabled, false);
		assert.equal(service.onMessageCreate(textMessage({ id: "100000000000000115", content: "paused" })), false);

		// A role-based admin (not the owner) can resume the channel.
		await interact("resume", "888");
		await drain();
		assert.equal(database.getChannel(CHANNEL_ID)?.enabled, true);

		assert.equal(service.onMessageCreate(textMessage({ id: "100000000000000117", content: "resumed" })), true);
		await drain();
		assert.ok(internal.sends.some((send) => send.transactionId === "d-100000000000000117"));
	});

	test("link adopts an existing Matrix space and re-links its channels", async () => {
		const { service, internal, database, matrix, rest, interact } = await setup();

		const spaceA = database.getGuild(GUILD_ID)?.roomId;
		const channelRoom = database.getChannel(CHANNEL_ID)?.roomId;
		assert.ok(spaceA && channelRoom);

		const adopted = await internal.createRoom({ alias_localpart: "custom" });
		matrix.aliasRooms.set("#custom:flow.wixonic.fr", adopted.room_id);

		await interact("link", "777", [{ name: "space", value: "#custom:flow.wixonic.fr" }]);

		assert.equal(database.getGuild(GUILD_ID)?.roomId, adopted.room_id);
		assert.ok((rest.interactionReplies.at(-1) ?? "").includes(adopted.room_id));

		// Channel re-linked into the adopted space and detached from the old one.
		assert.ok(internal.sends.some((send) => send.type === "m.space.child" && send.roomId === adopted.room_id && send.options.stateKey === channelRoom));
		assert.ok(internal.sends.some((send) => send.type === "m.space.parent" && send.roomId === channelRoom && send.options.stateKey === adopted.room_id));
		assert.ok(internal.sends.some((send) => send.type === "m.space.child" && send.roomId === spaceA && send.options.stateKey === channelRoom && Object.keys(send.content).length === 0));

		// Unknown alias: refused, mapping untouched.
		await interact("link", "777", [{ name: "space", value: "#missing:flow.wixonic.fr" }]);
		assert.ok((rest.interactionReplies.at(-1) ?? "").includes("was not found"));
		assert.equal(database.getGuild(GUILD_ID)?.roomId, adopted.room_id);

		// A space the bot does not administer: refused with instructions.
		const other = await internal.createRoom({ alias_localpart: "other" });
		matrix.aliasRooms.set("#other:flow.wixonic.fr", other.room_id);
		matrix.deniedRooms.add(other.room_id);

		await interact("link", "777", [{ name: "space", value: "#other:flow.wixonic.fr" }]);
		assert.ok((rest.interactionReplies.at(-1) ?? "").includes("power level 100"));
		assert.equal(database.getGuild(GUILD_ID)?.roomId, adopted.room_id);
	});

	test("owner grants PL100 to a Matrix user in the space and every room", async () => {
		const { service, internal, database, interact } = await setup();

		const spaceRoom = database.getGuild(GUILD_ID)?.roomId;
		const channelRoom = database.getChannel(CHANNEL_ID)?.roomId;
		assert.ok(spaceRoom && channelRoom);

		await interact("owner", "777", [{ name: "mxid", value: "@boss:flow.wixonic.fr" }]);

		const grants = internal.sends.filter((send) => send.type === "m.room.power_levels");
		assert.deepEqual(grants.map((send) => send.roomId).sort(), [spaceRoom, channelRoom].sort());

		for (const grant of grants) {
			const users = (grant.content.users ?? {}) as Record<string, unknown>;
			assert.equal(users["@boss:flow.wixonic.fr"], 100);
			assert.equal(users["@flow_bridge:flow.wixonic.fr"], 100);
		}

		assert.equal(database.getGuild(GUILD_ID)?.matrixOwnerId, "@boss:flow.wixonic.fr");
		assert.equal(service.status().mappings[0]?.matrixOwnerId, "@boss:flow.wixonic.fr");

		// Malformed MXID: refused without any state event.
		const grantCount = internal.sends.filter((send) => send.type === "m.room.power_levels").length;
		await interact("owner", "777", [{ name: "mxid", value: "not-an-mxid" }]);
		assert.equal(internal.sends.filter((send) => send.type === "m.room.power_levels").length, grantCount);
	});

	test("backfill command queues history for this channel", async () => {
		const { service, internal, rest, drain, interact } = await setup();

		rest.messagesByChannel.set(CHANNEL_ID, [
			textMessage({ id: "100000000000000130", content: "old one" }),
			textMessage({ id: "100000000000000131", content: "old two" })
		]);

		await interact("backfill");
		assert.ok((rest.interactionReplies.at(-1) ?? "").includes("2 message(s)"));

		await drain();
		assert.ok(internal.sends.some((send) => send.transactionId === "d-100000000000000130"));
		assert.ok(internal.sends.some((send) => send.transactionId === "d-100000000000000131"));
	});

	test("repair detaches unadministered rooms, clears dead ops, re-provisions", async () => {
		const { service, internal, database, matrix, rest, drain, interact } = await setup();

		const brokenRoom = database.getChannel(CHANNEL_ID)?.roomId;
		assert.ok(brokenRoom);

		matrix.deniedRooms.add(brokenRoom);

		// Seed one dead-lettered op for this guild.
		service.onMessageCreate(textMessage({ id: "100000000000000141", content: "stuck" }));
		const pending = database.nextOutbox();
		assert.ok(pending !== undefined);
		database.failOutbox(pending.id, "forced failure", Date.now(), true);
		assert.equal(database.outboxStats().dead, 1);

		await interact("status");
		assert.ok((rest.interactionReplies.at(-1) ?? "").includes("Conflicts ("));
		assert.ok((rest.interactionReplies.at(-1) ?? "").includes("dead-lettered"));

		await interact("repair");
		const reply = rest.interactionReplies.at(-1) ?? "";
		assert.ok(reply.includes("cleared 1 dead-lettered"));
		assert.ok(reply.includes(brokenRoom));
		assert.equal(database.outboxStats().dead, 0);

		// The channel was re-provisioned: alias still points at the broken
		// room, so the fallback created a fresh administered room.
		await drain();
		const repairedRoom = database.getChannel(CHANNEL_ID)?.roomId;
		assert.ok(repairedRoom !== null && repairedRoom !== brokenRoom);
		assert.ok(internal.sends.some((send) => send.type === "m.space.child" && send.options.stateKey === repairedRoom));

		await interact("status");
		assert.ok((rest.interactionReplies.at(-1) ?? "").includes("Conflicts: none."));
	});

	test("a squatted channel alias falls back to a fresh administered room", async () => {
		const harness = makeService();
		await harness.service.ensureBot();

		const squattedRoom = "!squatted:flow.wixonic.fr";
		harness.internal.roomsByAlias.set(`discord-${CHANNEL_ID}`, squattedRoom);
		harness.matrix.deniedRooms.add(squattedRoom);

		harness.service.onGuildCreate(guildPayload());
		await harness.drain();
		await harness.service.flushInteractions();

		const mapped = harness.database.getChannel(CHANNEL_ID)?.roomId;
		assert.ok(mapped !== null && mapped !== undefined && mapped !== squattedRoom);
		assert.equal(harness.database.getGuild(GUILD_ID)?.roomId, "!room1:flow.wixonic.fr");
	});
});

describe("BridgeService Discord → Matrix mirroring", () => {
	test("mirrors a message as the ghost author with origin marker, idempotently", async () => {
		const { service, internal, database, drain } = makeService();
		await service.ensureBot();
		service.onGuildCreate(guildPayload());
		await drain();
		internal.sends.length = 0;

		const message = textMessage();
		assert.equal(service.onMessageCreate(message), true);
		await drain();

		const sends = internal.sends.filter((send) => send.type === "m.room.message");
		assert.equal(sends.length, 1);
		assert.equal(sends[0]?.sender, "@_discord_123:flow.wixonic.fr");
		assert.equal(sends[0]?.transactionId, "d-100000000000000001");
		assert.equal((sends[0]?.content as { body: string }).body, "hello @_discord_456:flow.wixonic.fr **world**");

		const formatted = (sends[0]?.content as { formatted_body: string }).formatted_body;
		assert.ok(formatted.includes("<strong>world</strong>"));
		assert.ok(formatted.includes("https://matrix.to/#/@_discord_456:flow.wixonic.fr"));

		const origin = (sends[0]?.content as Record<string, unknown>)["fr.wixonic.bridge.origin"] as Record<string, string>;
		assert.equal(origin.discord_message_id, "100000000000000001");
		assert.equal(origin.discord_channel_id, CHANNEL_ID);

		assert.ok(internal.joins.some((join) => join.userId === "@_discord_123:flow.wixonic.fr"));
		assert.equal(database.getMessage(message.id)?.matrixEventId, sends[0]?.eventId);

		// Duplicate delivery: no second send.
		const sendCount = internal.sends.length;
		service.onMessageCreate(message);
		await drain();
		assert.equal(internal.sends.length, sendCount);
	});

	test("replies reference the mirrored parent event", async () => {
		const { service, internal, drain } = makeService();
		await service.ensureBot();
		service.onGuildCreate(guildPayload());
		await drain();

		const parent = textMessage({ id: "100000000000000001", content: "parent" });
		const reply = textMessage({
			id: "100000000000000002",
			content: "replying",
			type: 19,
			message_reference: { message_id: parent.id, channel_id: CHANNEL_ID }
		});

		service.onMessageCreate(parent);
		service.onMessageCreate(reply);
		await drain();

		const replySend = internal.sends.find((send) => send.transactionId === "d-100000000000000002");
		const relates = (replySend?.content as Record<string, unknown>)["m.relates_to"] as { "m.in_reply_to": { event_id: string } };
		assert.ok(relates["m.in_reply_to"].event_id.startsWith("$fake"));
	});

	test("edits become m.replace, deletions redact, reactions round-trip", async () => {
		const { service, internal, database, drain } = makeService();
		await service.ensureBot();
		service.onGuildCreate(guildPayload());
		await drain();

		const message = textMessage({ content: "original" });
		service.onMessageCreate(message);
		await drain();
		internal.sends.length = 0;

		service.onMessageUpdate({
			id: message.id,
			channel_id: CHANNEL_ID,
			guild_id: GUILD_ID,
			content: "edited text",
			embeds: [],
			edited_timestamp: "2026-12-12T00:00:00.000Z"
		});
		await drain();

		const edit = internal.sends.find((send) => send.transactionId.startsWith("d-100000000000000001-u"));
		assert.ok(edit !== undefined);
		const replacement = (edit.content as Record<string, unknown>)["m.relates_to"] as { rel_type: string; event_id: string };
		assert.equal(replacement.rel_type, "m.replace");
		assert.equal(((edit.content as Record<string, unknown>)["m.new_content"] as { body: string }).body, "edited text");

		service.onReactionAdd({ message_id: message.id, channel_id: CHANNEL_ID, user_id: "456", guild_id: GUILD_ID, emoji: { name: "🔥" } });
		await drain();

		const reaction = internal.sends.find((send) => send.type === "m.reaction");
		assert.equal(reaction?.sender, "@_discord_456:flow.wixonic.fr");
		const key = ((reaction?.content as Record<string, unknown>)["m.relates_to"] as { key: string }).key;
		assert.equal(key, "🔥");

		service.onReactionRemove({ message_id: message.id, channel_id: CHANNEL_ID, user_id: "456", guild_id: GUILD_ID, emoji: { name: "🔥" } });
		await drain();

		const unreaction = internal.sends.find((send) => send.type === "m.room.redaction");
		assert.equal(unreaction?.options.redacts, reaction?.eventId);

		service.onMessageDelete({ id: message.id, channel_id: CHANNEL_ID, guild_id: GUILD_ID });
		await drain();

		assert.equal(database.getMessage(message.id), undefined);
		assert.ok(internal.sends.some((send) => send.type === "m.room.redaction" && send.transactionId === "d-100000000000000001-del-0"));
	});

	test("attachments upload through the bot and mirror as media events", async () => {
		const { service, internal, matrix, drain } = makeService();
		await service.ensureBot();
		service.onGuildCreate(guildPayload());
		await drain();
		internal.sends.length = 0;

		service.onMessageCreate(textMessage({
			id: "100000000000000010",
			content: "",
			attachments: [{ id: "1", filename: "pic.png", url: "https://cdn.example/pic.png", content_type: "image/png", size: 4, width: 5, height: 6 }]
		}));
		await drain();

		assert.equal(matrix.uploads.length, 1);
		const imageSend = internal.sends.find((send) => send.transactionId === "d-100000000000000010-a0");
		assert.equal((imageSend?.content as { msgtype: string }).msgtype, "m.image");
		assert.equal((imageSend?.content as { url: string }).url, "mxc://flow.wixonic.fr/upload1");
		assert.deepEqual((imageSend?.content as { info: Record<string, unknown> }).info, { mimetype: "image/png", size: 4, w: 5, h: 6 });
	});

	test("kill switch pauses the worker until released", async () => {
		const { service, internal, drain, setKillSwitch } = makeService();
		await service.ensureBot();
		service.onGuildCreate(guildPayload());
		await drain();

		setKillSwitch(true);
		service.onMessageCreate(textMessage({ id: "100000000000000020", content: "held" }));
		await service.tick();
		assert.ok(!internal.sends.some((send) => send.transactionId === "d-100000000000000020"));

		setKillSwitch(false);
		await drain();
		assert.ok(internal.sends.some((send) => send.transactionId === "d-100000000000000020"));
	});

	test("backfill enqueues history oldest-first and advances the cursor", async () => {
		const { service, internal, database, rest, drain } = makeService();
		await service.ensureBot();
		service.onGuildCreate(guildPayload());
		await drain();

		rest.messagesByChannel.set(CHANNEL_ID, [
			textMessage({ id: "100000000000000050", content: "newer" }),
			textMessage({ id: "100000000000000049", content: "older" })
		]);

		const result = await service.backfill(CHANNEL_ID);
		assert.equal(result.enqueued, 2);

		const order = internal.sends
			.filter((send) => send.type === "m.room.message")
			.map((send) => send.transactionId);
		assert.deepEqual(order, ["d-100000000000000049", "d-100000000000000050"]);
		assert.equal(database.getChannel(CHANNEL_ID)?.backfillCursor, "100000000000000050");
	});
});
