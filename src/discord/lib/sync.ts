import type { BridgeContext } from "./context.ts";
import {
	matrixEditToDiscord,
	matrixMessageToDiscord,
	matrixPinsToDiscord,
	syncMatrixMetadataToDiscord
} from "./bridge.ts";
import { handleMatrixLink, matrixLinkStatus, sendRoomMessage, unlinkByMatrix } from "./pairing.ts";

const isBridgeCommand = (body: string): boolean => body.startsWith("!bridge");

const handleBridgeCommand = async (ctx: BridgeContext, roomId: string, senderId: string, body: string): Promise<void> => {
	ctx.logger.info(`!bridge command received from ${senderId} in ${roomId}: ${body}`);

	const [command, ...args] = body.trim().split(/\s+/);
	void command;

	if (body.startsWith("!bridge link")) {
		const code = args[1] ?? "";
		const reply = code === ""
			? "Usage: !bridge link <Discord code> (code obtained with /bridge link on Discord)."
			: await handleMatrixLink(ctx, roomId, senderId, code).catch((error) => {
				ctx.logger.warn("!bridge link failed:", error);
				return "Internal error while linking. Please try again in a moment.";
			});
		await sendRoomMessage(ctx, roomId, reply).catch((error) => ctx.logger.warn("Matrix room reply failed:", error));
		return;
	}

	if (body.startsWith("!bridge unlink")) {
		const reply = await unlinkByMatrix(ctx, roomId, senderId).catch((error) => {
			ctx.logger.warn("!bridge unlink failed:", error);
			return "Internal error while removing the link.";
		});
		await sendRoomMessage(ctx, roomId, reply).catch(() => undefined);
		return;
	}

	if (body.startsWith("!bridge status")) {
		const reply = await matrixLinkStatus(ctx, roomId, senderId).catch(() => "Status unavailable right now.");
		await sendRoomMessage(ctx, roomId, reply).catch(() => undefined);
	}
};

// Process one @system /sync payload: auto-join invites, learn direct rooms,
// handle !bridge commands (replies are posted in the room chat) and
// relay regular Matrix messages towards Discord.
const processTimelineEvent = async (ctx: BridgeContext, roomId: string, isDirectRoom: boolean, event: any): Promise<void> => {
	if (event.type === "m.room.pinned_events" && Array.isArray(event.content?.pinned)) {
		await matrixPinsToDiscord(ctx, roomId, event.content.pinned.filter((id: unknown) => typeof id === "string")).catch(() => undefined);
		return;
	}
	if (event.type !== "m.room.message") return;

	ctx.logger.debug(`Timeline message from ${event.sender} in ${roomId}: ${typeof event.content?.body === "string" ? event.content.body.slice(0, 80) : "(no body)"}`);

	if (typeof event.event_id === "string" && ctx.db.hasProcessedEvent(event.event_id)) return;

	if (event.sender === ctx.config.systemUserId) return;
	if (isDirectRoom) return;

	const content = event.content ?? {};
	const body = typeof content.body === "string" ? content.body : "";

	if (isBridgeCommand(body) && content["m.relates_to"]?.rel_type !== "m.replace") {
		await handleBridgeCommand(ctx, roomId, event.sender, body);
		if (typeof event.event_id === "string") ctx.db.markProcessedEvent(event.event_id);
		return;
	}

	if (content["fr.wixonic.bridge.origin"] !== undefined) return;
	if (typeof event.sender === "string" && event.sender.startsWith("@_discord_")) return;

	if (content["m.equal"]?.["m.relates_to"]?.rel_type === "m.replace" || content["m.new_content"] !== undefined) {
		await matrixEditToDiscord(ctx, roomId, event);
	} else {
		await matrixMessageToDiscord(ctx, roomId, event);
	}
	if (typeof event.event_id === "string") ctx.db.markProcessedEvent(event.event_id);
};

export const processSync = async (ctx: BridgeContext, sync: any): Promise<void> => {
	const rooms = sync.rooms ?? {};

	for (const roomId of Object.keys(rooms.invite ?? {})) {
		try {
			await ctx.matrix.joinRoom(roomId);
			ctx.logger.info(`@system joined room ${roomId} on invite.`);
		} catch (error) {
			ctx.logger.warn(`Could not join invited room ${roomId}:`, error);
		}
	}

	for (const [roomId, joined] of Object.entries<any>(rooms.join ?? {})) {
		for (const event of joined.account_data?.events ?? []) {
			if (event.type !== "m.direct" || typeof event.content !== "object" || event.content === null) continue;
			for (const [userId, directRoomId] of Object.entries<string>(event.content)) {
				if (typeof directRoomId === "string") ctx.db.setDirectRoom(userId, directRoomId);
			}
		}

		const isDirectRoom = ctx.db.hasDirectRoom(roomId);

		for (const event of joined.state?.events ?? []) {
			if (event.type === "m.room.pinned_events" && Array.isArray(event.content?.pinned)) {
				await matrixPinsToDiscord(ctx, roomId, event.content.pinned.filter((id: unknown) => typeof id === "string")).catch((error) => {
					ctx.logger.warn("Matrix -> Discord pin sync failed:", error);
				});
			}
			if ((event.type === "m.room.name" || event.type === "m.room.topic") && event.sender !== ctx.config.systemUserId) {
				await syncMatrixMetadataToDiscord(ctx, roomId, event.type, event.content ?? {}).catch(() => undefined);
			}
		}

		for (const event of joined.timeline?.events ?? []) {
			// One bad event must never stall the whole batch (and with it
			// the persisted /sync token): isolate each event, log it, and
			// mark it processed so it is not retried forever.
			try {
				await processTimelineEvent(ctx, roomId, isDirectRoom, event);
			} catch (error) {
				ctx.logger.error(`Failed to process timeline event ${event.event_id ?? "?"} in ${roomId}:`, error);
				if (typeof event.event_id === "string") ctx.db.markProcessedEvent(event.event_id);
			}
		}
	}
};