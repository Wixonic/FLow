import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import type { Message, TextChannel } from "discord.js";

import { HttpBody } from "../../shared/http-body.ts";
import type { Logger } from "../../shared/logger.ts";
import type { BridgeContext } from "../lib/context.ts";
import { bridgeConfiguration } from "../config.ts";
import { backfillChannel, discordMessageToMatrix } from "../lib/bridge.ts";
import { BridgeDatabase } from "../lib/database.ts";
import { RemoteMedia } from "../lib/remote-media.ts";
import { BridgeSynchronizer } from "../lib/sync.ts";

interface Delivery {
	channel: string;
	content: string;
}

const createContext = (database: BridgeDatabase, unavailable: Set<string>, deliveries: Delivery[], logs: string[] = []): BridgeContext => {
	const logger: Logger = {
		displayDate: false,
		displayLevel: false,
		debug: (...values) => logs.push(values.map(String).join(" ")),
		error: (...values) => logs.push(values.map(String).join(" ")),
		info: (...values) => logs.push(values.map(String).join(" ")),
		warn: (...values) => logs.push(values.map(String).join(" ")),
		clone: () => logger,
		jump: () => undefined
	};

	return {
		config: { systemUserId: "@system:test" },
		db: database,
		internal: {
			roomInfo: async () => { throw new Error("Unavailable"); },
			sendMessage: async () => "$reply"
		},
		matrix: { fetchProfile: async () => ({ displayname: "Alice" }) },
		discord: {
			client: {
				channels: {
					fetch: async (channel: string) => {
						if (unavailable.has(channel)) throw new Error("Discord unavailable");
						return {
							isTextBased: () => true,
							send: async (message: { content?: string }) => {
								deliveries.push({ channel, content: message.content ?? "" });
								return { id: `discord-${deliveries.length}` };
							}
						};
					}
				}
			}
		},
		logger
	} as unknown as BridgeContext;
};

const linkRoom = (database: BridgeDatabase, roomId: string, channelId: string): void => {
	database.linkChannel({ discord_channel_id: channelId, guild_id: "guild", matrix_room_id: roomId, webhook_id: null, webhook_token: null, linked_by_discord: null, linked_by_matrix: null });
};

const message = (eventId: string, body: string) => ({ event_id: eventId, type: "m.room.message", sender: "@alice:test", content: { msgtype: "m.text", body } });

test("global m.direct data handles multiple rooms and prevents direct messages from being relayed", async () => {
	const database = new BridgeDatabase(":memory:");
	const deliveries: Delivery[] = [];
	const context = createContext(database, new Set(), deliveries);
	const channels = context.discord.client!.channels as unknown as { fetch: (channel: string) => Promise<unknown> };
	const originalFetch = channels.fetch;
	const fetchedChannels: string[] = [];
	channels.fetch = async (channel) => {
		fetchedChannels.push(channel);
		return originalFetch(channel);
	};
	const synchronizer = new BridgeSynchronizer(context);

	try {
		linkRoom(database, "!direct-one:test", "direct-one");
		linkRoom(database, "!direct-two:test", "direct-two");
		linkRoom(database, "!room:test", "channel");
		database.connection.exec("CREATE TRIGGER reject_direct BEFORE INSERT ON pending_matrix_events WHEN NEW.room_id LIKE '!direct-%' BEGIN SELECT RAISE(ABORT, 'direct room queued'); END");
		await synchronizer.process({
			next_batch: "one",
			account_data: { events: [{ type: "m.direct", content: { "@bob:test": ["!direct-one:test", "!direct-two:test"] } }] },
			rooms: { join: {
				"!direct-one:test": { state: { events: [{ type: "m.room.pinned_events", content: { pinned: [] } }] }, timeline: { events: [message("$direct-one", "private one")] } },
				"!direct-two:test": { timeline: { events: [message("$direct-two", "private two"), { event_id: "$direct-pin", type: "m.room.pinned_events", sender: "@alice:test", content: { pinned: [] } }] } },
				"!room:test": { timeline: { events: [message("$public", "hello")] } }
			} }
		});

		assert.equal(database.hasDirectRoom("!direct-one:test"), true);
		assert.equal(database.hasDirectRoom("!direct-two:test"), true);
		assert.deepEqual(deliveries, [{ channel: "channel", content: "**Alice** : hello" }]);
		assert.deepEqual(fetchedChannels, ["channel"]);
		assert.equal(database.getState("sync_since"), "one");
	} finally {
		await synchronizer.stop();
		database.close();
	}
});

test("tampered pending outbox events are dropped, legacy unsigned events are signed and delivered", async () => {
	const database = new BridgeDatabase(":memory:", "test-integrity-secret");
	const deliveries: Delivery[] = [];
	const context = createContext(database, new Set(), deliveries);
	const synchronizer = new BridgeSynchronizer(context);

	try {
		linkRoom(database, "!tampered:test", "tampered-channel");
		linkRoom(database, "!legacy:test", "legacy-channel");
		database.queueMatrixEvent("!tampered:test", "$tampered", message("$tampered", "genuine body"));
		database.queueMatrixEvent("!legacy:test", "$legacy", message("$legacy", "legacy body"));
		database.connection.prepare("UPDATE pending_matrix_events SET event_json = ? WHERE event_id = ?")
			.run(JSON.stringify(message("$tampered", "forged body")), "$tampered");
		database.connection.prepare("UPDATE pending_matrix_events SET signature = NULL WHERE event_id = ?").run("$legacy");

		await synchronizer.processPending();

		assert.deepEqual(deliveries, [{ channel: "legacy-channel", content: "**Alice** : legacy body" }]);
		assert.equal(database.pendingMatrixEvents().length, 0);
		assert.equal(database.hasProcessedEvent("$tampered"), true);
	} finally {
		await synchronizer.stop();
		database.close();
	}
});

test("successfully sent parts keep their original boundaries after restart and profile or room changes", async (testContext) => {
	const directory = mkdtempSync(path.join(os.tmpdir(), "flow-bridge-parts-test-"));
	const delivered: string[] = [];
	let attempts = 0;
	let now = Date.now();
	let displayName = "Alice";
	let profiles = 0;
	testContext.mock.method(Date, "now", () => now);
	let database = new BridgeDatabase(directory);
	const createPartContext = () => {
		const context = createContext(database, new Set(), []);
		context.matrix.fetchProfile = async () => { profiles++; return { displayname: displayName }; };
		const channels = context.discord.client!.channels as unknown as { fetch: (channel: string) => Promise<unknown> };
		channels.fetch = async () => ({
			isTextBased: () => true,
			send: async (message: { content: string }) => {
				attempts++;
				if (attempts === 2) throw new Error("Temporary Discord failure");
				assert.ok(message.content.length <= 2_000);
				assert.equal(message.content.isWellFormed(), true);
				delivered.push(message.content);
				return { id: `part-${delivered.length}` };
			}
		});
		return context;
	};
	let synchronizer = new BridgeSynchronizer(createPartContext());

	try {
		linkRoom(database, "!room:test", "channel");
		const body = `${"x".repeat(1_987)}😃 !other:test ${"y".repeat(220)}`;
		await synchronizer.process({ next_batch: "long", rooms: { join: { "!room:test": { timeline: { events: [{ ...message("$long", body), sender: "@parts:test" }] } } } } });
		assert.equal(delivered.length, 1);
		assert.equal(database.getMatrixMessagePart("$long", 0)?.discord_message_id, "part-1");
		assert.equal(database.hasProcessedEvent("$long"), false);

		await synchronizer.stop();
		database.close();
		database = new BridgeDatabase(directory);
		linkRoom(database, "!other:test", "other-channel");
		displayName = "A".repeat(80);
		now += bridgeConfiguration.profileCacheMilliseconds + 1;
		database.connection.exec("UPDATE pending_matrix_events SET next_attempt_at = 0");
		synchronizer = new BridgeSynchronizer(createPartContext());
		await synchronizer.processPending();

		assert.equal(delivered.length, 2);
		assert.equal(profiles, 2);
		assert.equal(delivered.map((part) => part.replace(/^\*\*Alice\*\* : /, "")).join(""), body);
		assert.equal(database.getByMatrixEvent("$long")?.discord_message_id, "part-1");
		assert.equal(database.getMatrixMessagePart("$long", 0), undefined);
		assert.equal(database.hasProcessedEvent("$long"), true);
	} finally {
		await synchronizer.stop();
		database.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("legacy bridge state and direct rooms migrate without overwriting later updates", () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), "flow-bridge-migration-test-"));
	const legacy = new DatabaseSync(path.join(directory, "bridge.sqlite"));
	legacy.exec(`
		CREATE TABLE direct_rooms (matrix_user_id TEXT PRIMARY KEY, room_id TEXT NOT NULL);
		INSERT INTO direct_rooms VALUES ('@alice:test', '!old:test');
		CREATE TABLE bridge_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		INSERT INTO bridge_state VALUES ('sync_since', 'legacy-cursor');
	`);
	legacy.close();
	let database = new BridgeDatabase(directory);

	try {
		assert.equal(database.hasDirectRoom("!old:test"), true);
		assert.equal(database.getState("sync_since"), "legacy-cursor");
		database.transaction(() => database.replaceDirectRooms([{ userId: "@alice:test", roomId: "!new:test" }, { userId: "@alice:test", roomId: "!another:test" }]));
		database.close();
		database = new BridgeDatabase(directory);
		assert.equal(database.hasDirectRoom("!old:test"), false);
		assert.equal(database.hasDirectRoom("!new:test"), true);
		assert.equal(database.hasDirectRoom("!another:test"), true);
		assert.deepEqual(database.connection.prepare("SELECT version FROM bridge_migrations ORDER BY version").all().map((row) => row.version), [1, 2, 3, 4]);
	} finally {
		database.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("delivery-plan migration preserves pending events and already sent parts", () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), "flow-bridge-v2-test-"));
	let database = new BridgeDatabase(directory);

	try {
		database.queueMatrixEvent("!room:test", "$legacy", message("$legacy", "pending"));
		database.rememberMatrixMessagePart("$legacy", 0, "discord-1", "channel", "bot");
		database.connection.exec("ALTER TABLE pending_matrix_events DROP COLUMN delivery_json; DELETE FROM bridge_migrations WHERE version = 3;");
		database.close();
		database = new BridgeDatabase(directory);
		assert.equal(database.pendingMatrixEvents()[0]?.event_id, "$legacy");
		assert.equal(database.getMatrixMessagePart("$legacy", 0)?.discord_message_id, "discord-1");
		assert.equal(database.getMatrixMessageDelivery("$legacy"), undefined);
		assert.equal(database.connection.prepare("SELECT 1 FROM bridge_migrations WHERE version = 3").get() !== undefined, true);
	} finally {
		database.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("pin synchronization is retried when Discord is unavailable", async () => {
	const database = new BridgeDatabase(":memory:");
	const context = createContext(database, new Set(), []);
	const channels = context.discord.client!.channels as unknown as { fetch: (channel: string) => Promise<unknown> };
	let unavailable = true;
	let pinAttempts = 0;
	channels.fetch = async () => ({
		isTextBased: () => true,
		messages: { fetch: async () => ({ pin: async () => {
			pinAttempts++;
			if (unavailable) throw new Error("Discord pin failed");
		} }) }
	});
	const synchronizer = new BridgeSynchronizer(context);

	try {
		linkRoom(database, "!room:test", "channel");
		database.rememberMessage({ discord_message_id: "discord-1", matrix_event_id: "$pinned", discord_channel_id: "channel", matrix_room_id: "!room:test", origin: "matrix" });
		const pin = { event_id: "$pin", type: "m.room.pinned_events", sender: "@alice:test", content: { pinned: ["$pinned"] } };
		await synchronizer.process({ next_batch: "pin", rooms: { join: { "!room:test": { timeline: { events: [pin] } } } } });
		assert.equal(database.hasProcessedEvent("$pin"), false);
		assert.equal(pinAttempts, 1);
		unavailable = false;
		database.connection.exec("UPDATE pending_matrix_events SET next_attempt_at = 0");
		await synchronizer.processPending();
		assert.equal(pinAttempts, 2);
		assert.equal(database.hasProcessedEvent("$pin"), true);
	} finally {
		await synchronizer.stop();
		database.close();
	}
});

test("backfill does not advance its cursor after a failed relay", async () => {
	const database = new BridgeDatabase(":memory:");
	const context = createContext(database, new Set(), []);
	context.config.serverName = "test";
	context.internal.ensureGhost = async () => "@_discord_123:test";
	let unavailable = true;
	context.internal.sendMessage = async () => {
		if (unavailable) throw new Error("Matrix unavailable");
		return "$relayed";
	};
	const channel = { id: "channel", isTextBased: () => true, messages: { fetch: async () => batch } };
	const message = {
		id: "100", guildId: "guild", channelId: "channel", channel,
		author: { id: "123", username: "Alice", avatar: null, displayAvatarURL: () => "" },
		member: null, webhookId: null, content: "hello", mentions: { users: new Map(), everyone: false },
		attachments: new Map(), embeds: [], reference: null
	};
	const batch = Object.assign(new Map([[message.id, message]]), { last: () => message });

	try {
		linkRoom(database, "!room:test", "channel");
		assert.equal(await backfillChannel(context, channel as unknown as TextChannel, 10), 0);
		assert.equal(database.getByDiscordChannel("channel")?.backfill_cursor, null);
		assert.equal(database.getByDiscordMessage("100"), undefined);
		unavailable = false;
		assert.equal(await backfillChannel(context, channel as unknown as TextChannel, 10), 1);
		assert.equal(database.getByDiscordChannel("channel")?.backfill_cursor, "100");
		assert.equal(database.getByDiscordMessage("100")?.matrix_event_id, "$relayed");
	} finally {
		database.close();
	}
});

test("failed messages survive a restart, preserve room order and do not block other rooms", async () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), "flow-bridge-test-"));
	const unavailable = new Set(["offline-channel"]);
	const deliveries: Delivery[] = [];
	let database = new BridgeDatabase(directory);
	let synchronizer = new BridgeSynchronizer(createContext(database, unavailable, deliveries));

	try {
		linkRoom(database, "!offline:test", "offline-channel");
		linkRoom(database, "!online:test", "online-channel");
		await synchronizer.process({ next_batch: "persisted", rooms: { join: {
			"!offline:test": { timeline: { events: [message("$first", "first"), message("$second", "second")] } },
			"!online:test": { timeline: { events: [message("$other", "other")] } }
		} } });

		assert.equal(database.getState("sync_since"), "persisted");
		assert.equal(database.hasProcessedEvent("$first"), false);
		assert.equal(database.hasProcessedEvent("$other"), true);
		assert.deepEqual(deliveries.map((delivery) => delivery.channel), ["online-channel"]);

		await synchronizer.stop();
		database.close();
		database = new BridgeDatabase(directory);
		database.connection.exec("UPDATE pending_matrix_events SET next_attempt_at = 0");
		unavailable.clear();
		synchronizer = new BridgeSynchronizer(createContext(database, unavailable, deliveries));
		await synchronizer.processPending();

		assert.deepEqual(deliveries.map((delivery) => delivery.content), ["**Alice** : other", "**Alice** : first", "**Alice** : second"]);
		assert.equal(database.hasProcessedEvent("$first"), true);
		assert.equal(database.hasProcessedEvent("$second"), true);
		assert.equal(database.pendingMatrixEvents().length, 0);
	} finally {
		await synchronizer.stop();
		database.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

test("sync cursor and queued events are committed together", async () => {
	const database = new BridgeDatabase(":memory:");
	const synchronizer = new BridgeSynchronizer(createContext(database, new Set(), []));

	try {
		database.setState("sync_since", "previous");
		database.connection.exec("CREATE TRIGGER reject_pending BEFORE INSERT ON pending_matrix_events BEGIN SELECT RAISE(ABORT, 'test failure'); END");
		await assert.rejects(synchronizer.process({ next_batch: "next", rooms: { join: { "!room:test": { timeline: { events: [message("$event", "hello")] } } } } }));
		assert.equal(database.getState("sync_since"), "previous");
		assert.equal(database.pendingMatrixEvents().length, 0);
	} finally {
		await synchronizer.stop();
		database.close();
	}
});

test("bridge logs omit message bodies and pairing codes", async () => {
	const database = new BridgeDatabase(":memory:");
	const logs: string[] = [];
	const synchronizer = new BridgeSynchronizer(createContext(database, new Set(), [], logs));

	try {
		await synchronizer.process({ next_batch: "one", rooms: { join: { "!room:test": { timeline: { events: [message("$command", "!bridge link D-SECRET")] } } } } });
		assert.equal(database.hasProcessedEvent("$command"), true);
		assert.equal(logs.join("\n").includes("D-SECRET"), false);
	} finally {
		await synchronizer.stop();
		database.close();
	}
});

test("media reads are bounded and remote downloads reject local or non-HTTPS URLs", async () => {
	assert.deepEqual(await HttpBody.read(new Response(new Uint8Array([1, 2, 3])), 3), Buffer.from([1, 2, 3]));
	await assert.rejects(HttpBody.read(new Response(new Uint8Array([1, 2, 3, 4])), 3), /limit/);
	await assert.rejects(HttpBody.read(new Response(null, { headers: { "content-length": "100" } }), 3), /limit/);
	await assert.rejects(RemoteMedia.download("https://127.0.0.1/image.png", 100), /Private/);
	await assert.rejects(RemoteMedia.download("http://example.com/image.png", 100), /HTTPS/);
});

test("remote media validates each redirect before issuing the next request", async () => {
	const media = RemoteMedia as unknown as { request: (...argumentsList: unknown[]) => Promise<{ redirect: string }> };
	const originalRequest = media.request;
	let requests = 0;

	try {
		media.request = async () => { requests++; return { redirect: "https://127.0.0.1/private" }; };
		await assert.rejects(RemoteMedia.download("https://1.1.1.1/image", 100), /Private/);
		assert.equal(requests, 1);

		requests = 0;
		media.request = async () => { requests++; return { redirect: "/again" }; };
		await assert.rejects(RemoteMedia.download("https://1.1.1.1/image", 100), /redirect limit/);
		assert.equal(requests, 4);
	} finally {
		media.request = originalRequest;
	}
});

test("Discord gif-provider embeds relay their video source as a gifv video", async () => {
	const database = new BridgeDatabase(":memory:");
	const context = createContext(database, new Set(), []);
	const sent: Record<string, unknown>[] = [];
	context.config.serverName = "test";
	(context.discord as unknown as { user: { id: string } }).user = { id: "999" };
	context.internal.ensureGhost = async () => "@_discord_123:test";
	context.internal.uploadMedia = async () => ({ contentUri: "mxc://test/gifv", contentType: "video/mp4" });
	context.internal.sendMessage = async (_roomId, _userId, content) => {
		sent.push(content);
		return "$gifv";
	};
	const remoteMedia = RemoteMedia as unknown as { download: typeof RemoteMedia.download };
	const originalDownload = RemoteMedia.download;
	remoteMedia.download = async () => Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]);

	try {
		linkRoom(database, "!room:test", "channel");
		const message = {
			id: "200", guildId: "guild", channelId: "channel", channel: { isTextBased: () => true },
			author: { id: "123", username: "Alice", globalName: undefined, avatar: null, displayAvatarURL: () => "" },
			member: null, webhookId: null, content: "https://tenor.com/view/cat-123", mentions: { users: new Map(), everyone: false },
			attachments: new Map(), reference: null,
			embeds: [{
				provider: { name: "Tenor" },
				data: { type: "rich" },
				url: "https://tenor.com/view/cat-123",
				title: "funny cat",
				description: null,
				fields: [],
				video: { url: "https://media1.tenor.com/m/abcXYZ", width: 498, height: 280 },
				image: { url: "https://media1.tenor.com/m/abc.gif", width: 498, height: 280 },
				thumbnail: { url: "https://media1.tenor.com/m/abc.gif", width: 498, height: 280 }
			}]
		} as unknown as Message;
		await discordMessageToMatrix(context, message, { syncReadState: false });
	} finally {
		remoteMedia.download = originalDownload;
		database.close();
	}

	assert.equal(sent.length, 1);
	assert.equal(sent[0]?.msgtype, "m.video");
	assert.equal(sent[0]?.["fr.wixonic.flow.gifv"], true);
	assert.equal((sent[0]?.info as { mimetype: string }).mimetype, "video/mp4");
	assert.match(String(sent[0]?.body), /\.mp4$/);
});

test("Discord []() links, including <url> destinations, relay as Matrix anchors", async () => {
	const database = new BridgeDatabase(":memory:");
	const context = createContext(database, new Set(), []);
	const sent: Record<string, unknown>[] = [];
	context.config.serverName = "test";
	(context.discord as unknown as { user: { id: string } }).user = { id: "999" };
	context.internal.ensureGhost = async () => "@_discord_123:test";
	context.internal.sendMessage = async (_roomId, _userId, content) => {
		sent.push(content);
		return "$links";
	};

	try {
		linkRoom(database, "!room:test", "channel");
		const message = {
			id: "201", guildId: "guild", channelId: "channel", channel: { isTextBased: () => true },
			author: { id: "123", username: "Alice", globalName: undefined, avatar: null, displayAvatarURL: () => "" },
			member: null, webhookId: null,
			content: "les [releases](<https://github.com/highlightjs/highlight.js/releases/tag/12.0.0-beta.1>) et [site](https://example.org/?a=1&b=2)",
			mentions: { users: new Map(), everyone: false },
			attachments: new Map(), reference: null, embeds: []
		} as unknown as Message;
		await discordMessageToMatrix(context, message, { syncReadState: false });
	} finally {
		database.close();
	}

	assert.equal(sent.length, 1);
	assert.equal(sent[0]?.formatted_body, 'les <a data-angle-destination="1" href="https://github.com/highlightjs/highlight.js/releases/tag/12.0.0-beta.1">releases</a> et <a href="https://example.org/?a=1&amp;b=2">site</a>');
});

test("Matrix reply fallbacks are not relayed on top of the Discord reply", async () => {
	const database = new BridgeDatabase(":memory:");
	const deliveries: Delivery[] = [];
	const context = createContext(database, new Set(), deliveries);
	const synchronizer = new BridgeSynchronizer(context);

	try {
		linkRoom(database, "!plain:test", "plain-channel");
		linkRoom(database, "!formatted:test", "formatted-channel");
		database.rememberMessage({ discord_message_id: "discord-orig", matrix_event_id: "$orig", discord_channel_id: "plain-channel", matrix_room_id: "!plain:test", origin: "matrix" });
		database.rememberMessage({ discord_message_id: "discord-orig-fmt", matrix_event_id: "$orig-fmt", discord_channel_id: "formatted-channel", matrix_room_id: "!formatted:test", origin: "matrix" });
		const replyEvent = (eventId: string, repliedId: string, content: Record<string, unknown>) => ({
			event_id: eventId, type: "m.room.message", sender: "@alice:test",
			content: { msgtype: "m.text", "m.relates_to": { "m.in_reply_to": { event_id: repliedId } }, ...content }
		});
		await synchronizer.process({
			next_batch: "reply-fallbacks",
			rooms: { join: {
				"!plain:test": { timeline: { events: [replyEvent("$reply-plain", "$orig", { body: "> Quoted text\n\nReal reply" })] } },
				"!formatted:test": { timeline: { events: [replyEvent("$reply-fmt", "$orig-fmt", {
					body: "> Quoted text\n\nReal reply",
					format: "org.matrix.custom.html",
					formatted_body: "<mx-reply><blockquote>Quoted text</blockquote></mx-reply>Real reply"
				})] } }
			} }
		});

		assert.deepEqual(deliveries.map((delivery) => delivery.content).sort(), ["**Alice** : Real reply", "**Alice** : Real reply"]);
	} finally {
		await synchronizer.stop();
		database.close();
	}
});

test("FLow mention spans in formatted bodies relay as Discord mentions", async () => {
	const database = new BridgeDatabase(":memory:");
	const deliveries: Delivery[] = [];
	const context = createContext(database, new Set(), deliveries);
	const synchronizer = new BridgeSynchronizer(context);

	try {
		linkRoom(database, "!room:test", "channel");
		await synchronizer.process({
			next_batch: "mention-span",
			rooms: { join: { "!room:test": { timeline: { events: [{
				event_id: "$mention", type: "m.room.message", sender: "@alice:test",
				content: {
					msgtype: "m.text",
					body: "@_discord_555:test hello https://flow.example.fr",
					format: "org.matrix.custom.html",
					formatted_body: '<span class="mention" data-user-id="@_discord_555:test" data-localpart="_discord_555">@Alice</span> hello <a href="https://flow.example.fr">https://flow.example.fr</a>'
				}
			}] } } } }
		});

		assert.deepEqual(deliveries.map((delivery) => delivery.content), ["**Alice** : <@555> hello https://flow.example.fr"]);
	} finally {
		await synchronizer.stop();
		database.close();
	}
});
