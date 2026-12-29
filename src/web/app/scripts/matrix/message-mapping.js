import { BACKWARD, EVENT_TYPE, isGhost, localpartOf } from "./room-mapping.js";

// A public room (join_rule "public", directory listing or not) never
// shows system lines or removed messages in its timeline.
export const messageVisibleInRoom = (view, room) => {
	if (!view) return false;
	if (room?.public === true && (view.system || view.redacted)) return false;
	return true;
};

// ---- Messages -------------------------------------------------------
// Returns null for events that are not part of the main room timeline
// (state events, thread replies, ...). Decrypted content comes from
// getContent(), which already yields the replacing (edited) content.

// A reply's plain `body` starts with the Matrix fallback for clients
// that ignore m.in_reply_to / <mx-reply>: the quoted message, each line
// prefixed with "> ", then a blank line, then the actual reply text
// (some clients prefix the quoted sender: "> <@alice:…> …"). We render
// the quote from the replied-to event itself, so the fallback has to
// go or it shows twice — once as the reply preview, once
// verbatim in the body. Only the leading quoted block is dropped, and
// only by messageView for actual replies: a ">" quote further down a
// reply, or anywhere in a non-reply message, is user content. Bodies
// without the fallback (attachment replies, the Discord bridge) pass
// through untouched.
// Discord bridges append the embed's own text after the author's message:
// URL, title, description, author, then the URL again. When the author's
// content is the bare URL alone, that suffix is pure duplication (FLow
// renders its own embed card), so drop it. Conservative on purpose: only
// the first-line-is-the-URL shape is stripped, anything else keeps its text.
const embedUrlLine = (line) => {
	const candidate = String(line ?? "").trim().replace(/^\*\s?/, "").replace(/[.,;:!?]+$/, "");
	return /^(?:https?:\/\/|www\.)[^\s<>()]+$/.test(candidate) ? candidate : null;
};

export const stripDiscordEmbedTranscription = (body, formatted_body) => {
	const unchanged = { body, formattedBody: formatted_body };
	if (typeof body !== "string") return unchanged;
	const lines = body.split("\n");
	const url = embedUrlLine(lines[0]);
	if (!url) return unchanged;
	let last_index = lines.length - 1;
	while (last_index > 0 && lines[last_index].trim() === "") last_index -= 1;
	if (last_index < 2 || embedUrlLine(lines[last_index]) !== url) return unchanged;
	let stripped_formatted_body = formatted_body;
	if (typeof formatted_body === "string") {
		const segments = formatted_body.split(/<br\s*\/?>/i);
		const segment_text = (html) => html.replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").trim();
		if (segments.length > 2 && segment_text(segments[0]) === url && segment_text(segments[segments.length - 1]) === url) {
			stripped_formatted_body = segments[0];
		}
	}
	return { body: url, formattedBody: stripped_formatted_body };
};

export const stripReplyFallback = (body) => {
	if (typeof body !== "string") return "";
	const lines = body.split("\n");
	let index = 0;
	while (index < lines.length && (lines[index] === ">" || lines[index].startsWith("> "))) index += 1;
	if (index === 0) return body;
	// One blank line separates the fallback from the reply itself.
	if (lines[index] === "") index += 1;
	const text = lines.slice(index).join("\n");
	// A body that is only the fallback (empty reply text) stays as-is
	// rather than rendering an empty message.
	return text.trim() ? text : body;
};

// Room/member state changes rendered as discreet system lines. Returns
// null for events that are not (meaningfully) a change.
const systemViewFor = (event) => {
	if (event.isRedacted?.() === true) return null;
	const type = event.getType();
	const content = event.getContent?.() ?? {};
	const prev = event.getPrevContent?.() ?? {};
	const sender_id = event.getSender?.() ?? null;
	const make = (system) => ({ ...baseMessage(event), system });
	const reason = (value) => typeof value === "string" && value ? value : null;

	if (type === EVENT_TYPE.roomMember) {
		const target_id = event.getStateKey?.() ?? sender_id;
		const membership = content.membership ?? null;
		const prev_membership = prev.membership ?? null;
		const actor_target = { actorId: sender_id, targetId: target_id };
		if (membership === "join" && prev_membership !== "join") return make({ ...actor_target, kind: "member-join" });
		if (membership === "join" && prev_membership === "join") {
			if ((prev.displayname ?? "") !== (content.displayname ?? "")) {
				return make({ ...actor_target, kind: "member-name", fromText: prev.displayname ?? "", toText: content.displayname ?? "" });
			}
			if ((prev.avatar_url ?? null) !== (content.avatar_url ?? null)) return make({ ...actor_target, kind: "member-avatar" });
			return null;
		}
		if (membership === "leave") return make({ ...actor_target, kind: sender_id === target_id ? "member-leave" : "member-kick", reason: reason(content.reason) });
		if (membership === "ban") return make({ ...actor_target, kind: "member-ban", reason: reason(content.reason) });
		if (membership === "invite") return make({ ...actor_target, kind: "member-invite" });
		if (membership === "knock") return make({ ...actor_target, kind: "member-knock" });
		return null;
	}
	if (type === EVENT_TYPE.roomName) {
		const to_text = typeof content.name === "string" ? content.name : "";
		if (to_text === (prev.name ?? "")) return null;
		return make({ actorId: sender_id, targetId: null, kind: "room-name", fromText: prev.name ?? "", toText: to_text });
	}
	if (type === EVENT_TYPE.roomAvatar) {
		const from_text = typeof prev.url === "string" ? prev.url : null;
		const to_text = typeof content.url === "string" ? content.url : null;
		if (from_text === to_text) return null;
		return make({ actorId: sender_id, targetId: null, kind: "room-avatar", fromText: from_text, toText: to_text });
	}
	if (type === EVENT_TYPE.roomTopic) {
		const to_text = typeof content.topic === "string" ? content.topic : "";
		if (to_text === (prev.topic ?? "")) return null;
		return make({ actorId: sender_id, targetId: null, kind: "room-topic", fromText: prev.topic ?? "", toText: to_text });
	}
	return null;
};

export const messageView = (event) => {
	if (!event?.getId?.() || !event?.getType?.()) return null;

	const is_encrypted_message = event.getWireType?.() === EVENT_TYPE.roomEncrypted || event.getType() === EVENT_TYPE.roomMessage;
	if (is_encrypted_message && event.isBeingDecrypted?.()) {
		return baseMessage(event, { pending: true });
	}
	if (is_encrypted_message && event.isDecryptionFailure?.()) {
		return baseMessage(event, { decryptionFailure: true });
	}
	const system_view = systemViewFor(event);
	if (system_view) return system_view;
	if (event.getType() !== EVENT_TYPE.roomMessage) return null;

	const content = event.getContent?.() ?? {};
	const relates_to = content["m.relates_to"] ?? {};
	// Thread replies live in their own timeline, never the main one. Edit
	// relays are already applied to their original event by getContent();
	// rendering them standalone would duplicate every edit.
	// (Wire key is `rel_type`; `relType` accepted defensively.)
	const rel_type = relates_to.rel_type ?? relates_to.relType;
	if (rel_type === "m.thread" || rel_type === "m.replace") return null;

	const msgtype = typeof content.msgtype === "string" ? content.msgtype : "m.text";
	let file = null;
	// Encrypted attachments carry content.file {url,key,iv,hashes}
	// instead of a plain content.url (Element E2EE images/files).
	// Without this they rendered as bare filename text.
	const encrypted_file = content.file && typeof content.file === "object" && typeof content.file.url === "string"
		? content.file
		: null;
	const mxc_url = (typeof content.url === "string" && content.url) || encrypted_file?.url || null;
	if (mxc_url) {
		const info = content.info && typeof content.info === "object" ? content.info : {};
		const thumbnail_file = info.thumbnail_file && typeof info.thumbnail_file === "object" && typeof info.thumbnail_file.url === "string"
			? info.thumbnail_file
			: null;
		const audio_ext = content["org.matrix.msc1767.audio"] ?? content["m.audio"] ?? null;
		const waveform = Array.isArray(audio_ext?.waveform)
			? audio_ext.waveform.filter((value) => Number.isFinite(value))
			: null;
		const duration_ms = Number.isFinite(info.duration)
			? info.duration
			: (Number.isFinite(audio_ext?.duration) ? audio_ext.duration : null);
		file = {
			name: typeof content.body === "string" && content.body ? content.body : "File",
			sizeBytes: Number.isFinite(info.size) ? info.size : null,
			mimetype: typeof info.mimetype === "string" ? info.mimetype : null,
			width: Number.isFinite(info.w) ? info.w : null,
			height: Number.isFinite(info.h) ? info.h : null,
			durationMs: duration_ms,
			waveform,
			// Discord gifv embeds relayed as video by the bridge.
			gifv: content["fr.wixonic.flow.gifv"] === true || info.gifv === true,
			thumbnailUrl: (typeof info.thumbnail_url === "string" && info.thumbnail_url) || thumbnail_file?.url || null,
			thumbnailEncryptedFile: thumbnail_file,
			thumbnailMimetype: typeof info.thumbnail_info?.mimetype === "string" ? info.thumbnail_info.mimetype : null,
			mxcUrl: mxc_url,
			encryptedFile: encrypted_file && encrypted_file.url === mxc_url ? encrypted_file : null
		};
	}
	// getContent() already yields the replacing (edited) content; the
	// original body tells us whether an edit ever happened.
	const original = event.getOriginalContent?.() ?? content;
	const reply_to_id = relates_to["m.in_reply_to"]?.event_id ?? null;
	const format = typeof content.format === "string" ? content.format : null;
	let formatted_body = typeof content.formatted_body === "string" ? content.formatted_body : null;
	let text = typeof content.body === "string" ? content.body : "";
	// Attachments keep their body as filename; only plain ghost texts carry
	// the bridge's embed transcription.
	if (!file && isGhost(event.getSender?.() ?? "")) {
		({ body: text, formattedBody: formatted_body } = stripDiscordEmbedTranscription(text, formatted_body));
	}
	if (reply_to_id) text = stripReplyFallback(text);
	return {
		...baseMessage(event),
		msgtype,
		text,
		format,
		formattedBody: formatted_body,
		replyToId: reply_to_id,
		// FLow ephemeral marker (board C5): only the namespaced flag
		// counts, no producer exists yet.
		ephemeral: content["fr.wixonic.flow.ephemeral"] === true,
		redacted: event.isRedacted?.() === true,
		edited: !event.isRedacted?.() && original?.body !== content.body,
		file
	};
};

const baseMessage = (event, extra = {}) => ({
	id: event.getId(),
	authorId: event.getSender() ?? null,
	timestamp: event.getTs?.() ?? 0,
	msgtype: null,
	text: "",
	system: null,
	format: null,
	formattedBody: null,
	replyToId: null,
	redacted: false,
	edited: false,
	pending: false,
	decryptionFailure: false,
	// Local-echo sending state ("sending" | "sent" | "not_sent" | null).
	sendStatus: event.status ?? null,
	sendFailed: event.status === "not_sent",
	file: null,
	...extra
});

// Aggregated m.reaction annotations for one event, most reacted first:
// [{ key, displayKey, fallback, flowEmoji, count, mine, mineEventId }].
// `key` is the standard emoji (or flow:<id> for FLow custom emojis, which are
// grouped on their own pill; `fallback`/`displayKey` carry the standard
// Unicode key for Matrix/Discord-compatible toggling).
export const reactionsFor = (room, event_id, self_id) => {
	if (!room || !event_id) return [];
	try {
		const relations = room.relations?.getChildEventsForEvent?.(event_id, "m.annotation", "m.reaction");
		if (!relations) return [];
		const by_key = new Map();
		const add = (event) => {
			const content = event.getContent?.() ?? {};
			const rel = content["m.relates_to"] ?? {};
			const key = rel.key;
			if (typeof key !== "string" || !key) return;
			// FLow custom emojis are grouped separately from their standard
			// fallback so FLow shows two distinct pills.
			const flow_emoji = content["fr.wixonic.flow.emoji"] && typeof content["fr.wixonic.flow.emoji"] === "object"
				? content["fr.wixonic.flow.emoji"]
				: null;
			const effective_key = flow_emoji?.id ? `flow:${flow_emoji.id}` : key;
			const display_key = flow_emoji?.mxcUrl ?? key;
			const entry = by_key.get(effective_key) ?? {
				key: effective_key,
				displayKey: display_key,
				fallback: key,
				flowEmoji: flow_emoji,
				count: 0,
				mine: false,
				mineEventId: null
			};
			entry.count += 1;
			if (self_id && event.getSender?.() === self_id) {
				entry.mine = true;
				entry.mineEventId = event.getId?.() ?? entry.mineEventId;
			}
			by_key.set(effective_key, entry);
		};
		const sorted = relations.getSortedAnnotationsByKey?.();
		if (sorted) {
			for (const [, events] of sorted) {
				// The SDK never prunes a key from sortedAnnotationsByKey
				// when its last reaction is removed/redacted: the set is
				// left empty, and must not render as a pill with count 0.
				if (!events?.size) continue;
				for (const event of events) add(event);
			}
		} else {
			for (const event of relations.getRelations?.() ?? []) add(event);
		}
		return [...by_key.values()]
			.filter((entry) => entry.count > 0)
			.sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	} catch {
		return [];
	}
};

export const timelineMessageViews = (events) => (events ?? []).map((event) => messageView(event)).filter(Boolean);

// Events of the unfiltered timeline set, oldest first, following the
// backwards neighbour chain from the live timeline (joined timelines
// only, which is how the SDK itself stitches paginated chunks).
export const timelineChainEvents = (room) => {
	const timeline_set = room?.getUnfilteredTimelineSet?.();
	if (!timeline_set?.getLiveTimeline) return room?.getLiveTimeline?.().getEvents?.() ?? [];
	const chain = [];
	let cursor = timeline_set.getLiveTimeline();
	const seen = new Set();
	while (cursor && !seen.has(cursor)) {
		seen.add(cursor);
		chain.push(cursor);
		cursor = cursor.getNeighbouringTimeline?.(BACKWARD) ?? null;
	}
	return chain.reverse().flatMap((timeline) => timeline.getEvents?.() ?? []);
};

export const oldestTimeline = (room) => {
	const timeline_set = room?.getUnfilteredTimelineSet?.();
	if (!timeline_set?.getLiveTimeline) return room?.getLiveTimeline?.() ?? null;
	let cursor = timeline_set.getLiveTimeline();
	const seen = new Set();
	while (!seen.has(cursor)) {
		seen.add(cursor);
		const previous = cursor.getNeighbouringTimeline?.(BACKWARD) ?? null;
		if (!previous) break;
		cursor = previous;
	}
	return cursor;
};

export const hasEarlierHistory = (room) => {
	const token = oldestTimeline(room)?.getPaginationToken?.(BACKWARD);
	return typeof token === "string" && token.length > 0;
};

export const hasRoomCreateEvent = (room) =>
	timelineChainEvents(room).some((event) => event?.getType?.() === EVENT_TYPE.roomCreate);
