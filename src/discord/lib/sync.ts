import type { BridgeContext } from "./context.ts";
import {
	matrixEditToDiscord,
	matrixMessageToDiscord,
	matrixPinsToDiscord,
	syncMatrixMetadataToDiscord
} from "./mirror.ts";
import { handleMatrixLink, matrixLinkStatus, sendRoomMessage, unlinkByMatrix } from "./pairing.ts";

const isMirrorCommand = (body: string): boolean => body.startsWith("!mirror");

const handleMirrorCommand = async (ctx: BridgeContext, roomId: string, senderId: string, body: string): Promise<void> => {
	ctx.logger.info(`!mirror command received from ${senderId} in ${roomId}: ${body}`);

	const [command, ...args] = body.trim().split(/\s+/);
	void command;

	if (body.startsWith("!mirror link")) {
		const code = args[1] ?? "";
		const reply = code === ""
			? "Usage: !mirror link <Discord code> (code obtained with /mirror link on Discord)."
			: await handleMatrixLink(ctx, roomId, senderId, code).catch((error) => {
				ctx.logger.warn("!mirror link failed:", error);
				return "Internal error while linking. Please try again in a moment.";
			});
		await sendRoomMessage(ctx, roomId, reply).catch((error) => ctx.logger.warn("Matrix room reply failed:", error));
		return;
	}

	if (body.startsWith("!mirror unlink")) {
		const reply = await unlinkByMatrix(ctx, roomId, senderId).catch((error) => {
			ctx.logger.warn("!mirror unlink failed:", error);
			return "Internal error while removing the link.";
		});
		await sendRoomMessage(ctx, roomId, reply).catch(() => undefined);
		return;
	}

	if (body.startsWith("!mirror status")) {
		const reply = await matrixLinkStatus(ctx, roomId, senderId).catch(() => "Status unavailable right now.");
		await sendRoomMessage(ctx, roomId, reply).catch(() => undefined);
	}
};

// Process one @system /sync payload: auto-join invites, learn direct rooms,
// handle !mirror commands (replies are posted in the room chat) and
// relay regular Matrix messages towards Discord.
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
			if (event.type === "m.room.pinned_events" && Array.isArray(event.content?.pinned)) {
				await matrixPinsToDiscord(ctx, roomId, event.content.pinned.filter((id: unknown) => typeof id === "string")).catch(() => undefined);
				continue;
			}
			if (event.type !== "m.room.message") continue;

			ctx.logger.debug(`Timeline message from ${event.sender} in ${roomId}: ${typeof event.content?.body === "string" ? event.content.body.slice(0, 80) : "(no body)"}`);

			if (event.sender === ctx.config.systemUserId) continue;
			if (isDirectRoom) continue;

			const content = event.content ?? {};
			const body = typeof content.body === "string" ? content.body : "";

			if (isMirrorCommand(body) && content["m.relates_to"]?.rel_type !== "m.replace") {
				await handleMirrorCommand(ctx, roomId, event.sender, body);
				continue;
			}

			if (content["fr.wixonic.bridge.origin"] !== undefined) continue;
			if (typeof event.sender === "string" && event.sender.startsWith("@_discord_")) continue;

			try {
				if (content["m.equal"]?.["m.relates_to"]?.rel_type === "m.replace" || content["m.new_content"] !== undefined) {
					await matrixEditToDiscord(ctx, roomId, event);
				} else {
					await matrixMessageToDiscord(ctx, roomId, event);
				}
			} catch (error) {
				ctx.logger.error(`Matrix -> Discord relay failed for ${event.event_id}:`, error);
			}
		}
	}
};