import { store } from "../../../../scripts/matrix/store.js";
import { ConfirmDialog } from "../../../../scripts/lib/dialogs.js";
import { openEmojiPicker } from "../../../../scripts/lib/emoji-picker.js";
import { openReportDialog } from "../../../../scripts/lib/moderation.js";
import { openProfilePopover } from "../../../../scripts/lib/profile-popover.js";

export const bindRoomMessageEvents = (messages, room_id, sdk_room, timeline, composer) => {
	let disposed = false;

	const sendReaction = async (event_id, emoji_data) => {
		try {
			const content = {
				"m.relates_to": {
					rel_type: "m.annotation",
					event_id: event_id,
					key: emoji_data.type === "custom" ? emoji_data.fallback : emoji_data.emoji
				}
			};
			if (emoji_data.type === "custom") {
				content["fr.wixonic.flow.emoji"] = {
					id: emoji_data.id,
					shortcode: emoji_data.shortcode,
					mxcUrl: emoji_data.mxcUrl
				};
			}
			await store.client.sendEvent(room_id, "m.reaction", content);
		} catch (error) {
			console.error("flow: reaction failed", error);
		}
	};

	const onMessagesClick = async (event) => {
		if (!store.client || disposed) return;
		const pill = event.target.closest(".reaction");
		if (pill) {
			const eventId = pill.dataset.messageId;
			const reaction = store.getReactions(room_id, eventId).find((candidate) => candidate.key === pill.dataset.key);
			if (reaction?.mine && reaction.mineEventId) {
				store.client.redactEvent(room_id, reaction.mineEventId).catch((error) => console.error("flow: unreact failed", error));
			} else if (reaction?.flowEmoji?.id) {
				void sendReaction(eventId, {
					type: "custom",
					id: reaction.flowEmoji.id,
					shortcode: reaction.flowEmoji.shortcode,
					mxcUrl: reaction.flowEmoji.mxcUrl,
					fallback: reaction.fallback ?? pill.dataset.fallback
				});
			} else {
				void sendReaction(eventId, { type: "unicode", emoji: reaction?.fallback ?? pill.dataset.fallback ?? pill.dataset.key });
			}
			return;
		}
		// Replied-to author/avatar inside a reply preview opens THAT
		// user's profile (not the replying sender's). Must run before
		// the generic .avatar handling below.
		const reply_trigger = event.target.closest(".reply [data-user-id]");
		if (reply_trigger?.dataset.userId) {
			void openProfilePopover({ anchor: reply_trigger, userId: reply_trigger.dataset.userId, roomId: room_id });
			return;
		}

		// Rest of the reply preview: jump to the target message.
		const reply_preview = event.target.closest(".reply");
		if (reply_preview?.dataset.replyTo) {
			void timeline.jumpToMessage(reply_preview.dataset.replyTo);
			return;
		}

		// matrix.to user permalinks that survived as plain anchors
		// (e.g. markdown links): profile popover, not a new tab.
		const content_link = event.target.closest(".message .content a");
		let link_href = content_link?.href ?? "";
		try { link_href = decodeURIComponent(link_href); } catch { /* keep raw href */ }
		const permalink_user = link_href.match(/^https:\/\/matrix\.to\/#\/(@[\w.-]+:[\w.-]+)\/?$/);
		if (permalink_user) {
			event.preventDefault();
			void openProfilePopover({ anchor: content_link, userId: permalink_user[1], roomId: room_id });
			return;
		}

		const popover_trigger = event.target.closest(".author, .avatar, .mention");
		if (popover_trigger) {
			const article = event.target.closest(".message");
			const trigger_view = timeline.findMessage(article?.dataset.messageId);
			let user_id = trigger_view?.authorId;
			if (popover_trigger.classList.contains("mention")) {
				// Exact mxid first, then the room member with that
				// localpart. Never fall back to the message author:
				// that opened the wrong profile for unknown mentions.
				const localpart = popover_trigger.dataset.localpart;
				user_id = popover_trigger.dataset.userId
					?? store.getMembers(room_id).find((member) => member.id.replace(/^@/, "").split(":")[0].toLowerCase() === localpart?.toLowerCase())?.id
					?? (localpart ? `@${localpart}` : user_id);
			}
			if (user_id) {
				void openProfilePopover({ anchor: popover_trigger, userId: user_id, roomId: room_id });
				return;
			}
		}
		const button = event.target.closest("[data-action]");
		if (!button) return;
		const event_id = button.closest(".message")?.dataset.messageId;
		const view = timeline.findMessage(event_id);
		if (!event_id || !view) return;
		switch (button.dataset.action) {
			case "reply":
				composer.replyTo(view);
				break;
			case "react-picker":
				openEmojiPicker({
					anchor: button,
					onSelect: (emoji_data) => {
						void sendReaction(event_id, emoji_data);
					}
				});
				break;
			case "edit":
				composer.edit(view);
				break;
			case "redact":
				if (await ConfirmDialog.open({ message: "Delete this message? This cannot be undone.", confirm_label: "Delete", danger: true }) && !disposed) {
					await store.client?.redactEvent(room_id, event_id).catch((error) => console.error("flow: redact failed", error));
				}
				break;
			case "report":
				openReportDialog({ roomId: room_id, eventId: event_id });
				break;
			case "resend": {
				const local_event = sdk_room.findEventById?.(event_id);
				const resend = local_event && store.client.resendEvent
					? store.client.resendEvent(local_event, sdk_room)
					: (view.text ? store.client.sendMessage(room_id, { msgtype: "m.text", body: view.text }) : Promise.reject(new Error("nothing to resend")));
				resend.catch((error) => {
					console.error("flow: resend failed", error);
					composer.flashNote("Resend failed: check your connection");
				});
				break;
			}
			case "failed-details": {
				const detail = button.closest(".message")?.querySelector(".send-failed-detail");
				if (detail) detail.hidden = !detail.hidden;
				break;
			}
		}
	};

	const onMessagesKeydown = (event) => {
		if (event.key !== "Enter" && event.key !== " ") return;
		const reply_preview = event.target.closest?.(".reply");
		if (!reply_preview?.dataset.replyTo) return;
		event.preventDefault();
		void timeline.jumpToMessage(reply_preview.dataset.replyTo);
	};

	messages.addEventListener("click", onMessagesClick);
	messages.addEventListener("keydown", onMessagesKeydown);
	return () => {
		disposed = true;
		messages.removeEventListener("click", onMessagesClick);
		messages.removeEventListener("keydown", onMessagesKeydown);
	};
};
