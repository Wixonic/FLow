import { bridgeConfiguration } from "../config.ts";
import { matrixEditToDiscord, matrixMessageToDiscord, matrixPinsToDiscord, syncMatrixMetadataToDiscord } from "./bridge.ts";
import type { BridgeContext } from "./context.ts";
import type { MatrixSync } from "./matrix.ts";
import { handleMatrixLink, matrixLinkStatus, sendRoomMessage, unlinkByMatrix } from "./pairing.ts";

interface MatrixTimelineEvent {
	event_id: string;
	type: string;
	sender: string;
	content: Record<string, unknown>;
}

const objectValue = (value: unknown): Record<string, unknown> | undefined => {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
};

const timelineEvent = (value: unknown): MatrixTimelineEvent | undefined => {
	const event = objectValue(value);
	if (!event || typeof event.event_id !== "string" || typeof event.type !== "string" || typeof event.sender !== "string") return undefined;
	return { event_id: event.event_id, type: event.type, sender: event.sender, content: objectValue(event.content) ?? {} };
};

export class BridgeSynchronizer {
	private readonly context: BridgeContext;
	private processing: Promise<void> | undefined;
	private stopping = false;

	constructor(context: BridgeContext) {
		this.context = context;
	}

	async process(sync: MatrixSync): Promise<void> {
		const context = this.context;
		const rooms = sync.rooms ?? {};

		const failedInvites: string[] = [];
		for (const roomId of Object.keys(rooms.invite ?? {})) {
			try {
				await context.matrix.joinRoom(roomId);
				context.logger.info(`@system joined room ${roomId} on invite.`);
			} catch (error) {
				failedInvites.push(roomId);
				context.logger.warn(`Could not join invited room ${roomId}:`, error);
			}
		}
		if (failedInvites.length > 0) {
			throw new Error(`Could not join invited rooms: ${failedInvites.join(", ")}`);
		}

		const directRooms = this.readDirectRooms(sync.account_data?.events ?? []);
		context.db.transaction(() => {
			if (directRooms !== undefined) context.db.replaceDirectRooms(directRooms);

			for (const [roomId, room] of Object.entries(rooms.join ?? {})) {
				if (context.db.hasDirectRoom(roomId)) continue;
				for (const value of room.timeline?.events ?? []) {
					const event = timelineEvent(value);
					if (!event || (event.type !== "m.room.message" && event.type !== "m.room.pinned_events")) continue;
					context.db.queueMatrixEvent(roomId, event.event_id, event);
				}
			}

			if (typeof sync.next_batch === "string") context.db.setState("sync_since", sync.next_batch);
		});

		for (const [roomId, room] of Object.entries(rooms.join ?? {})) {
			if (context.db.hasDirectRoom(roomId)) continue;
			for (const value of room.state?.events ?? []) {
				const event = objectValue(value);
				const content = objectValue(event?.content) ?? {};
				if (event?.type === "m.room.pinned_events" && Array.isArray(content.pinned)) {
					await matrixPinsToDiscord(context, roomId, content.pinned.filter((identifier): identifier is string => typeof identifier === "string")).catch((error) => context.logger.warn("Matrix pin sync failed:", error));
				}
				if ((event?.type === "m.room.name" || event?.type === "m.room.topic") && event.sender !== context.config.systemUserId) {
					await syncMatrixMetadataToDiscord(context, roomId, event.type, content).catch((error) => context.logger.warn("Matrix metadata sync failed:", error));
				}
			}
		}

		await this.processPending();
	}

	processPending(): Promise<void> {
		if (this.stopping) return Promise.resolve();
		if (this.processing) return this.processing;

		const processing = this.drainPending();
		this.processing = processing;
		void processing.finally(() => {
			if (this.processing === processing) this.processing = undefined;
		}).catch(() => undefined);
		return processing;
	}

	async stop(): Promise<void> {
		this.stopping = true;
		await this.processing;
	}

	updateDirectRooms(content: Record<string, unknown>): void {
		const rooms = this.readDirectRooms([{ type: "m.direct", content }]);
		if (rooms) this.context.db.transaction(() => this.context.db.replaceDirectRooms(rooms));
	}

	private readDirectRooms(events: unknown[]): Array<{ userId: string; roomId: string }> | undefined {
		let directRooms: Array<{ userId: string; roomId: string }> | undefined;

		for (const value of events) {
			const event = objectValue(value);
			const content = objectValue(event?.content);
			if (event?.type !== "m.direct" || !content) continue;

			directRooms = [];
			for (const [userId, rooms] of Object.entries(content)) {
				if (!Array.isArray(rooms)) continue;
				for (const roomId of rooms) if (typeof roomId === "string") directRooms.push({ userId, roomId });
			}
		}

		return directRooms;
	}

	private async drainPending(): Promise<void> {
		const context = this.context;

		while (!this.stopping) {
			const pending = context.db.pendingMatrixEvents();
			if (pending.length === 0) return;

			for (const item of pending) {
				if (this.stopping) return;

				if (!context.db.authenticatePendingMatrixEvent(item)) {
					context.db.completeMatrixEvent(item.event_id);
					context.logger.error(`Matrix event ${item.event_id} in ${item.room_id} failed its integrity check and was dropped without relay.`);
					continue;
				}

				try {
					const event = timelineEvent(JSON.parse(item.event_json));
					if (!event) throw new Error("Stored Matrix event is invalid.");
					await this.processEvent(item.room_id, event);
					context.db.completeMatrixEvent(item.event_id);
				} catch (error) {
					const discordCode = (error as { code?: unknown } | null)?.code;
					const attempts = item.attempts + 1;
					if (attempts >= 20 || discordCode === 10003 || discordCode === 10008) {
						context.db.completeMatrixEvent(item.event_id);
						context.logger.error(`Matrix event ${item.event_id} in ${item.room_id} gave up after ${attempts} attempt(s) and was dropped:`, error);
						continue;
					}
					const delay = Math.min(bridgeConfiguration.sync.maximumRetryMilliseconds, bridgeConfiguration.sync.retryIntervalMilliseconds * 2 ** Math.min(item.attempts, 20));
					const message = error instanceof Error ? error.message : String(error);
					context.db.deferMatrixEvent(item.event_id, Date.now() + delay, message.slice(0, 500));
					context.logger.warn(`Matrix event ${item.event_id} in ${item.room_id} will be retried:`, error);
				}
			}
		}
	}

	private async processEvent(roomId: string, event: MatrixTimelineEvent): Promise<void> {
		const context = this.context;
		if (context.db.hasDirectRoom(roomId)) return;
		if (event.type === "m.room.pinned_events" && Array.isArray(event.content.pinned)) {
			await matrixPinsToDiscord(context, roomId, event.content.pinned.filter((identifier): identifier is string => typeof identifier === "string"));
			return;
		}
		if (event.type !== "m.room.message" || event.sender === context.config.systemUserId) return;

		const content = event.content;
		const body = typeof content.body === "string" ? content.body : "";
		const relation = objectValue(content["m.relates_to"]);

		if (body.startsWith("!bridge") && relation?.rel_type !== "m.replace") {
			await this.handleCommand(roomId, event.sender, body);
			return;
		}
		if (content["fr.wixonic.bridge.origin"] !== undefined || event.sender.startsWith("@_discord_")) return;

		if (relation?.rel_type === "m.replace" || content["m.new_content"] !== undefined) await matrixEditToDiscord(context, roomId, event);
		else await matrixMessageToDiscord(context, roomId, event);
	}

	private async handleCommand(roomId: string, senderId: string, body: string): Promise<void> {
		const context = this.context;
		const [, command, argument] = body.trim().split(/\s+/);
		context.logger.info(`Bridge command received from ${senderId} in ${roomId}.`);

		let reply: string | undefined;
		if (command === "link") {
			reply = !argument ? "Usage: !bridge link <Discord code> (code obtained with /bridge link on Discord)." : await handleMatrixLink(context, roomId, senderId, argument).catch((error) => {
				context.logger.warn("Bridge link failed:", error);
				return "Internal error while linking. Please try again in a moment.";
			});
		} else if (command === "unlink") {
			reply = await unlinkByMatrix(context, roomId, senderId).catch((error) => {
				context.logger.warn("Bridge unlink failed:", error);
				return "Internal error while removing the link.";
			});
		} else if (command === "status") {
			reply = await matrixLinkStatus(context, roomId, senderId).catch(() => "Status unavailable right now.");
		}

		if (reply) await sendRoomMessage(context, roomId, reply).catch((error) => context.logger.warn("Matrix room reply failed:", error));
	}
}
