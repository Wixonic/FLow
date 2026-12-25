import { ErrorCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";
import { BaseComponent } from "../lib/base.ts";
import { changeNotifier } from "../lib/change-notifier.ts";
import { database } from "../lib/database.ts";
import { FederationOutbox } from "../lib/federation-outbox.ts";
import { parseStoredJsonObject } from "../lib/json.ts";
import { ErrorResponse } from "../lib/route.ts";
import { stream } from "../lib/stream.ts";

import { AccountData } from "./account-data.ts";
import { Encryption } from "./encryption.ts";
import { Event, type EventRow } from "./event.ts";
import { Presence } from "./presence.ts";
import { Receipt } from "./receipt.ts";
import { RoomAccountData } from "./room-account-data.ts";
import { Tag } from "./tag.ts";
import { typing } from "./typing.ts";

// Simplified Sliding Sync (MSC4186) is served in both its shapes, sharing
// one engine: the stable endpoint POST /_matrix/client/v4/sync and the
// historical native endpoint
// POST /_matrix/client/unstable/org.matrix.simplified_msc3575/sync used by
// currently published Element X / matrix-rust-sdk builds. The unstable shape
// is translated to/from the stable one at the edge (see
// synchronizeUnstable); the two shapes are not wire-compatible. Extensions:
// to-device (MSC4538/MSC3885), E2EE (MSC4543/MSC3884), account data
// (MSC4548), receipts (MSC4551/MSC3960), typing (MSC4508).
//
// A connection is a row keyed by (user, device, conn_id). The `pos` token is
// `v1_<generation>_<stream>`. Two tokens are valid at any time: the last
// issued `current_pos` (sending it acknowledges the previous response) and
// `previous_pos`, the token the client sent to obtain the current response
// (sending it again is a retry of a possibly lost response, so the response
// is regenerated from the acknowledged baseline). Per-room state sent to the
// client is kept in `pending_*` columns until acknowledged, then copied to
// `acked_*`.

const inviteStateTypes = new Set([
	"m.room.create",
	"m.room.name",
	"m.room.topic",
	"m.room.avatar",
	"m.room.canonical_alias",
	"m.room.join_rules",
	"m.room.encryption"
]);

const properActivityTypes = [
	"m.room.create",
	"m.room.message",
	"m.room.encrypted",
	"m.sticker",
	"m.call.invite",
	"m.poll.start",
	"m.beacon_info"
];

const stateSeparator = "\u0000";

interface RequiredStateElement {
	type?: string;
	stateKey?: string;
};

interface RequiredStateRequest {
	include: RequiredStateElement[];
	exclude: RequiredStateElement[];
	lazyMembers: boolean;
};

interface RoomConfig {
	timelineLimit: number;
	requiredState: RequiredStateRequest;
};

interface ListFilters {
	isDm?: boolean;
	isEncrypted?: boolean;
	isInvited?: boolean;
	spaces: string[];
	roomTypes?: Array<string | null>;
	notRoomTypes?: Array<string | null>;
	tags: string[];
	notTags: string[];
};

interface ParsedList extends RoomConfig {
	range?: [number, number];
	ranges?: Array<[number, number]>;
	filters: ListFilters;
};

type ExtensionName = "to_device" | "e2ee" | "account_data" | "receipts" | "typing";

interface ExtensionConfig {
	name: ExtensionName;
	requestKey: string;
	enabled: boolean;
	lists?: string[];
	rooms?: string[];
	limit?: number;
	sinceStream?: number;
};

interface ParsedRequest {
	connId: string;
	pos?: string;
	timeoutMilliseconds: number;
	setPresence?: string;
	lists: Map<string, ParsedList>;
	subscriptions: Map<string, RoomConfig>;
	extensions: Map<ExtensionName, ExtensionConfig>;
};

interface ConnectionRow {
	user_identifier: string;
	device_identifier: string;
	conn_id: string;
	generation: number;
	current_pos: string | null;
	current_stream: number;
	previous_pos: string | null;
	acked_pos: string | null;
	acked_stream: number;
	acked_extensions: string;
	pending_extensions: string;
	last_seen_at: number;
};

interface RoomStateRow {
	room_identifier: string;
	acked_sent: number;
	acked_stream: number;
	acked_timeline_limit: number;
	acked_required_state: string;
	acked_state: string;
	acked_fingerprint: string;
	pending_sent: number;
	pending_stream: number;
	pending_timeline_limit: number;
	pending_required_state: string | null;
	pending_state: string | null;
	pending_fingerprint: string | null;
};

interface CandidateRoom {
	roomIdentifier: string;
	membership: string;
	membershipEventIdentifier: string;
	membershipSender: string | null;
	membershipStream: number;
	activity: number;
	changeStream: number;
	isDm: boolean;
	isEncrypted: boolean;
	roomType: string | null;
	tags: string[];
};

interface Fingerprint {
	membership: string;
	isDm: boolean;
	tags: string[];
};

interface AckedRoom {
	sent: boolean;
	stream: number;
	timelineLimit: number;
	requiredState: RoomConfig[] | null;
	state: Map<string, string>;
	fingerprint: Fingerprint | null;
	fingerprintRaw: string;
};

interface BuildContext {
	userIdentifier: string;
	deviceIdentifier: string;
	connId: string;
	generation: number;
	baselineStream: number | undefined;
	isInitial: boolean;
	requestPos: string | null;
	acknowledgedExtensions: Set<ExtensionName>;
};

interface SentRoomInfo {
	initial: boolean;
	expandedTimeline: boolean;
	timelineEvents: Event[];
};

interface StoredRequiredStateConfig {
	timeline_limit: number;
	required_state: {
		include: Array<{ type?: string; state_key?: string }>;
		exclude: Array<{ type?: string; state_key?: string }>;
		lazy_members: boolean;
	};
};

const extensionAliases = new Map<string, ExtensionName>([
	["to_device", "to_device"],
	["org.matrix.msc4538.to_device", "to_device"],
	["e2ee", "e2ee"],
	["org.matrix.msc4543.e2ee", "e2ee"],
	["account_data", "account_data"],
	["org.matrix.msc4548.account_data", "account_data"],
	["receipts", "receipts"],
	["org.matrix.msc4551.receipts", "receipts"],
	["typing", "typing"],
	["org.matrix.msc4508.typing", "typing"]
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
};

function badJson(message: string): ErrorResponse {
	return new ErrorResponse(message, {
		errcode: ErrorCode.BadJson
	});
};

function invalidParameter(message: string): ErrorResponse {
	return new ErrorResponse(message, {
		errcode: ErrorCode.InvalidParameter
	});
};

function unknownPosition(message: string = "Unknown sliding sync position."): ErrorResponse {
	return new ErrorResponse(message, {
		errcode: ErrorCode.UnknownPosition
	});
};

function stateKeyOf(key: string): { type: string; stateKey: string } {
	const separator = key.indexOf(stateSeparator);

	if (separator === -1) return {
		type: key,
		stateKey: ""
	};

	return {
		type: key.slice(0, separator),
		stateKey: key.slice(separator + 1)
	};
};

export class SlidingSync extends BaseComponent {
	async synchronize(userIdentifier: string, deviceIdentifier: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
		const parsed = SlidingSync.parseRequest(body);

		// Only an explicit set_presence overrides presence. Defaulting an
		// omitted field to "online" would wipe a chosen FLow status (DND,
		// Idle, AFK or client-side Invisible) on every sliding sync poll.
		if (parsed.setPresence !== undefined) Presence.setFromSync(userIdentifier, parsed.setPresence);

		this.pruneConnections(userIdentifier, deviceIdentifier);

		const context = this.resolveContext(userIdentifier, deviceIdentifier, parsed);

		if (parsed.pos === undefined || parsed.timeoutMilliseconds <= 0) return this.buildResponse(context, parsed).body;

		const deadline = Date.now() + parsed.timeoutMilliseconds;
		let revision = changeNotifier.currentRevision;
		let result = this.buildResponse(context, parsed);

		while (!result.hasChanges && Date.now() < deadline) {
			const remainingMilliseconds = deadline - Date.now();

			if (remainingMilliseconds <= 0) break;

			await changeNotifier.waitForChange(revision, remainingMilliseconds);

			revision = changeNotifier.currentRevision;
			result = this.buildResponse(context, parsed);
		}

		return result.body;
	};

	// Historical native endpoint used by currently published Element X:
	// POST /_matrix/client/unstable/org.matrix.simplified_msc3575/sync with
	// `pos`/`timeout`/`set_presence` as query parameters, `ranges` instead of
	// `range`, required_state as [type, state_key] pairs ("*" wildcards,
	// "$LAZY" for lazy members), `is_invite` instead of `is_invited`, and
	// Synapse-shaped extensions. It is translated to the stable shape, run
	// through the same engine under a namespaced conn_id, and translated back.
	async synchronizeUnstable(userIdentifier: string, deviceIdentifier: string, body: Record<string, unknown>, query: URLSearchParams): Promise<Record<string, unknown>> {
		const translated = SlidingSync.translateUnstableRequest(body, query);
		const stableResponse = await this.synchronize(userIdentifier, deviceIdentifier, translated.stableBody);

		return this.translateUnstableResponse(userIdentifier, stableResponse, translated.transactionIdentifier);
	};

	private static translateUnstableRequest(body: Record<string, unknown>, query: URLSearchParams): { stableBody: Record<string, unknown>; transactionIdentifier?: string } {
		const readObject = (value: unknown, name: string): Record<string, unknown> => {
			if (!isRecord(value)) throw badJson(`The ${name} field must be an object.`);

			return value;
		};

		const requiredStateFromPairs = (value: unknown, name: string): Record<string, unknown> => {
			if (value === undefined) return {
				include: []
			};

			if (!Array.isArray(value)) throw badJson(`The ${name} field must be an array of [type, state_key] pairs.`);

			const include: Array<Record<string, string>> = [];
			let lazyMembers = false;

			for (const [index, entry] of value.entries()) {
				if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string") throw badJson(`The ${name}[${index}] field must be a [type, state_key] pair of strings.`);

				const type = entry[0] as string;
				const stateKey = entry[1] as string;

				if (type === "m.room.member" && stateKey === "$LAZY") {
					lazyMembers = true;
					continue;
				}

				const element: Record<string, string> = {};

				if (type !== "*") element.type = type;
				if (stateKey !== "*") element.state_key = stateKey;

				include.push(element);
			}

			return {
				include,
				...(lazyMembers ? { lazy_members: true } : {})
			};
		};

		const stableBody: Record<string, unknown> = {};

		if (body.conn_id !== undefined && typeof body.conn_id !== "string") throw badJson("The conn_id field must be a string.");

		stableBody.conn_id = `unstable:${typeof body.conn_id === "string" ? body.conn_id : ""}`;

		const pos = query.get("pos") ?? (typeof body.pos === "string" ? body.pos : undefined);

		if (pos !== undefined) stableBody.pos = pos;

		const timeoutQuery = query.get("timeout");

		if (timeoutQuery !== null) {
			const timeout = Number(timeoutQuery);

			if (!Number.isFinite(timeout) || timeout < 0) throw invalidParameter("Invalid timeout parameter.");

			stableBody.timeout = timeout;
		} else if (body.timeout !== undefined) stableBody.timeout = body.timeout;

		const setPresence = query.get("set_presence") ?? (typeof body.set_presence === "string" ? body.set_presence : undefined);

		if (setPresence !== undefined) stableBody.set_presence = setPresence;

		if (body.lists !== undefined) {
			const lists = readObject(body.lists, "lists");
			const translatedLists: Record<string, unknown> = {};

			for (const [name, value] of Object.entries(lists)) {
				const list = readObject(value, `lists.${name}`);
				const translatedList: Record<string, unknown> = {};

				if (list.ranges !== undefined) translatedList.ranges = list.ranges;
				if (list.range !== undefined) translatedList.range = list.range;

				translatedList.timeline_limit = list.timeline_limit;
				translatedList.required_state = requiredStateFromPairs(list.required_state, `lists.${name}.required_state`);

				if (list.filters !== undefined) {
					const filters = readObject(list.filters, `lists.${name}.filters`);
					const translatedFilters: Record<string, unknown> = {};

					if (filters.is_dm !== undefined) translatedFilters.is_dm = filters.is_dm;
					if (filters.is_encrypted !== undefined) translatedFilters.is_encrypted = filters.is_encrypted;
					if (filters.is_invite !== undefined) translatedFilters.is_invited = filters.is_invite;
					if (filters.is_invited !== undefined) translatedFilters.is_invited = filters.is_invited;
					if (filters.room_types !== undefined) translatedFilters.room_types = filters.room_types;
					if (filters.not_room_types !== undefined) translatedFilters.not_room_types = filters.not_room_types;

					translatedList.filters = translatedFilters;
				}

				translatedLists[name] = translatedList;
			}

			stableBody.lists = translatedLists;
		}

		if (body.room_subscriptions !== undefined) {
			const subscriptions = readObject(body.room_subscriptions, "room_subscriptions");
			const translatedSubscriptions: Record<string, unknown> = {};

			for (const [roomIdentifier, value] of Object.entries(subscriptions)) {
				const subscription = readObject(value, `room_subscriptions.${roomIdentifier}`);
				const translatedSubscription: Record<string, unknown> = {};

				if (subscription.timeline_limit !== undefined) translatedSubscription.timeline_limit = subscription.timeline_limit;
				translatedSubscription.required_state = requiredStateFromPairs(subscription.required_state, `room_subscriptions.${roomIdentifier}.required_state`);
				translatedSubscriptions[roomIdentifier] = translatedSubscription;
			}

			stableBody.room_subscriptions = translatedSubscriptions;
		}

		if (body.extensions !== undefined) {
			const extensions = readObject(body.extensions, "extensions");
			const translatedExtensions: Record<string, unknown> = {};

			for (const [key, value] of Object.entries(extensions)) {
				const name = extensionAliases.get(key);

				if (name === undefined || translatedExtensions[name] !== undefined) continue;

				const extension = readObject(value, `extensions.${key}`);
				const translatedExtension: Record<string, unknown> = {};

				if (extension.enabled !== undefined) translatedExtension.enabled = extension.enabled;
				if (extension.lists !== undefined) translatedExtension.lists = extension.lists;

				// In the unstable shape "*" in rooms means every room
				// subscription, which is also the stable default when the
				// field is omitted.
				if (Array.isArray(extension.rooms) && !extension.rooms.includes("*")) translatedExtension.rooms = extension.rooms;
				else if (extension.rooms !== undefined && !Array.isArray(extension.rooms)) translatedExtension.rooms = extension.rooms;

				if (extension.limit !== undefined) translatedExtension.limit = extension.limit;
				if (extension.since !== undefined) translatedExtension.since = extension.since;

				translatedExtensions[name] = translatedExtension;
			}

			stableBody.extensions = translatedExtensions;
		}

		return {
			stableBody,
			transactionIdentifier: typeof body.txn_id === "string" ? body.txn_id : undefined
		};
	};

	private translateUnstableResponse(userIdentifier: string, stableResponse: Record<string, unknown>, transactionIdentifier?: string): Record<string, unknown> {
		const response: Record<string, unknown> = {};

		if (transactionIdentifier !== undefined) response.txn_id = transactionIdentifier;

		response.pos = stableResponse.pos;
		response.lists = stableResponse.lists ?? {};

		const stableRooms = isRecord(stableResponse.rooms) ? stableResponse.rooms : {};
		const rooms: Record<string, unknown> = {};

		for (const [roomIdentifier, value] of Object.entries(stableRooms)) {
			if (!isRecord(value)) continue;

			if (Array.isArray(value.stripped_state)) {
				const stripped: Record<string, unknown> = {
					invite_state: value.stripped_state
				};

				if (typeof value.bump_stamp === "number") stripped.bump_stamp = value.bump_stamp;

				rooms[roomIdentifier] = stripped;
				continue;
			}

			const room: Record<string, unknown> = {};

			if (typeof value.name === "string") room.name = value.name;
			if (typeof value.avatar === "string") room.avatar = value.avatar;
			if (value.initial === true) room.initial = true;
			if (typeof value.is_dm === "boolean") room.is_dm = value.is_dm;

			room.notification_count = this.unreadNotificationCount(roomIdentifier, userIdentifier);
			room.highlight_count = 0;

			if (Array.isArray(value.timeline)) room.timeline = value.timeline;
			if (Array.isArray(value.required_state)) room.required_state = value.required_state.filter((entry) => isRecord(entry) && entry.content !== undefined);
			if (typeof value.prev_batch === "string") room.prev_batch = value.prev_batch;
			if (value.limited === true) room.limited = true;
			if (typeof value.joined_count === "number") room.joined_count = value.joined_count;
			if (typeof value.invited_count === "number") room.invited_count = value.invited_count;
			if (typeof value.num_live === "number") room.num_live = value.num_live;
			if (typeof value.bump_stamp === "number") room.bump_stamp = value.bump_stamp;
			if (Array.isArray(value.heroes)) room.heroes = value.heroes;

			rooms[roomIdentifier] = room;
		}

		response.rooms = rooms;

		if (isRecord(stableResponse.extensions)) {
			const stableExtensions = stableResponse.extensions;
			const extensions: Record<string, unknown> = {};

			if (isRecord(stableExtensions.to_device)) {
				extensions.to_device = {
					next_batch: stableExtensions.to_device.next_batch,
					events: stableExtensions.to_device.messages ?? []
				};
			}

			if (stableExtensions.e2ee !== undefined) extensions.e2ee = stableExtensions.e2ee;
			if (stableExtensions.account_data !== undefined) extensions.account_data = stableExtensions.account_data;

			if (isRecord(stableExtensions.receipts) && isRecord(stableExtensions.receipts.rooms)) {
				const receiptRooms: Record<string, unknown> = {};

				for (const [roomIdentifier, content] of Object.entries(stableExtensions.receipts.rooms)) {
					receiptRooms[roomIdentifier] = {
						type: "m.receipt",
						content
					};
				}

				extensions.receipts = {
					rooms: receiptRooms
				};
			}

			if (isRecord(stableExtensions.typing) && isRecord(stableExtensions.typing.rooms)) {
				const typingRooms: Record<string, unknown> = {};

				for (const [roomIdentifier, content] of Object.entries(stableExtensions.typing.rooms)) {
					typingRooms[roomIdentifier] = {
						type: "m.typing",
						content
					};
				}

				extensions.typing = {
					rooms: typingRooms
				};
			}

			if (Object.keys(extensions).length > 0) response.extensions = extensions;
		}

		return response;
	};

	private unreadNotificationCount(roomIdentifier: string, userIdentifier: string): number {
		const lastRead = Receipt.lastRead(roomIdentifier, userIdentifier);
		const row = database.connection.prepare(`
			SELECT COUNT(*) AS count
			FROM events e
			WHERE e.room_identifier = ? AND e.type IN ('m.room.message', 'm.room.encrypted') AND e.sender != ? AND e.stream_ordering > ?
				AND NOT EXISTS (
					SELECT 1
					FROM events r
					WHERE r.room_identifier = e.room_identifier AND r.redacts = e.event_identifier
				)
		`).get(roomIdentifier, userIdentifier, lastRead) as unknown as { count: number } | undefined;

		return Number(row?.count ?? 0);
	};

	// A sliding-sync `pos` (and the numeric `prev_batch` tokens this server
	// issues) may be used as `from`/`to` in /messages and /relations.
	streamOrderingFromPos(userIdentifier: string, deviceIdentifier: string, token: string): number | undefined {
		const match = /^v1_(\d+)_(\d+)$/.exec(token);

		if (!match) return undefined;

		const row = database.connection.prepare(`
			SELECT 1 AS found
			FROM sliding_sync_connections
			WHERE user_identifier = ? AND device_identifier = ?
				AND (current_pos = ? OR previous_pos = ? OR acked_pos = ?)
			LIMIT 1
		`).get(userIdentifier, deviceIdentifier, token, token, token) as unknown as { found: number } | undefined;

		if (!row) return undefined;

		return Number(match[2]);
	};

	private static parseRequest(body: Record<string, unknown>): ParsedRequest {
		const readObject = (value: unknown, name: string): Record<string, unknown> => {
			if (!isRecord(value)) throw badJson(`The ${name} field must be an object.`);

			return value;
		};

		const readOptionalStringArray = (value: unknown, name: string): string[] | undefined => {
			if (value === undefined) return undefined;

			if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw badJson(`The ${name} field must be an array of strings.`);

			return [...value] as string[];
		};

		const readStringArray = (value: unknown, name: string): string[] => readOptionalStringArray(value, name) ?? [];

		const readRequiredStateElement = (value: unknown, name: string): RequiredStateElement => {
			const element = readObject(value, name);
			const result: RequiredStateElement = {};

			if (element.type !== undefined) {
				if (typeof element.type !== "string") throw badJson(`The ${name}.type field must be a string.`);

				result.type = element.type;
			}

			if (element.state_key !== undefined) {
				if (typeof element.state_key !== "string") throw badJson(`The ${name}.state_key field must be a string.`);

				result.stateKey = element.state_key;
			}

			return result;
		};

		const readRequiredState = (value: unknown): RequiredStateRequest => {
			if (value === undefined) return {
				include: [],
				exclude: [],
				lazyMembers: false
			};

			const requiredState = readObject(value, "required_state");
			const readElements = (field: unknown, name: string): RequiredStateElement[] => {
				if (field === undefined) return [];

				if (!Array.isArray(field)) throw badJson(`The required_state.${name} field must be an array.`);

				return field.map((item, index) => readRequiredStateElement(item, `required_state.${name}[${index}]`));
			};

			if (requiredState.lazy_members !== undefined && typeof requiredState.lazy_members !== "boolean") throw badJson("The required_state.lazy_members field must be a boolean.");

			return {
				include: readElements(requiredState.include, "include"),
				exclude: readElements(requiredState.exclude, "exclude"),
				lazyMembers: requiredState.lazy_members === true
			};
		};

		const readTimelineLimit = (value: unknown, name: string): number => {
			if (value === undefined) throw badJson(`The ${name} field is required.`);
			if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw badJson(`The ${name} field must be a non-negative integer.`);

			return Math.min(value, configuration.sync.slidingSync.maximumTimelineLimit);
		};

		const readRoomConfig = (value: unknown, name: string): RoomConfig => {
			const config = readObject(value, name);

			return {
				timelineLimit: readTimelineLimit(config.timeline_limit, `${name}.timeline_limit`),
				requiredState: readRequiredState(config.required_state)
			};
		};

		let connId = "";

		if (body.conn_id !== undefined) {
			if (typeof body.conn_id !== "string" || body.conn_id.length > 255) throw badJson("The conn_id field must be a string.");

			connId = body.conn_id;
		}

		let pos: string | undefined;

		if (body.pos !== undefined) {
			if (typeof body.pos !== "string") throw badJson("The pos field must be a string.");
			if (body.pos === "") throw unknownPosition();

			pos = body.pos;
		}

		let timeoutMilliseconds = 0;

		if (body.timeout !== undefined) {
			if (typeof body.timeout !== "number" || !Number.isFinite(body.timeout) || body.timeout < 0) throw badJson("The timeout field must be a non-negative number.");

			timeoutMilliseconds = Math.min(Math.floor(body.timeout), configuration.sync.maximumTimeoutMilliseconds);
		}

		let setPresence: string | undefined;

		if (body.set_presence !== undefined) {
			if (body.set_presence !== "online" && body.set_presence !== "offline" && body.set_presence !== "unavailable") throw invalidParameter("Invalid set_presence value.");

			setPresence = body.set_presence;
		}

		const lists = new Map<string, ParsedList>();

		if (body.lists !== undefined) {
			const listsValue = readObject(body.lists, "lists");

			if (Object.keys(listsValue).length > configuration.sync.slidingSync.maximumLists) throw invalidParameter("Too many lists in the sliding sync request.");

			for (const [name, value] of Object.entries(listsValue)) {
				if (!/^[A-Za-z0-9._-]{1,128}$/.test(name)) throw invalidParameter(`Invalid list name "${name}".`);

				const list = readObject(value, `lists.${name}`);
				const config = readRoomConfig(list, `lists.${name}`);

				let range: [number, number] | undefined;

				if (list.range !== undefined) {
					if (!Array.isArray(list.range) || list.range.length !== 2 || list.range.some((item) => typeof item !== "number" || !Number.isSafeInteger(item) || (item as number) < 0)) throw badJson(`The lists.${name}.range field must be a [start, end] pair of non-negative integers.`);

					const start = list.range[0] as number;
					const end = list.range[1] as number;

					if (start > end) throw badJson(`The lists.${name}.range field is inverted.`);

					range = [start, end];
				}

				let ranges: Array<[number, number]> | undefined;

				if (list.ranges !== undefined) {
					if (!Array.isArray(list.ranges)) throw badJson(`The lists.${name}.ranges field must be an array of [start, end] pairs.`);

					ranges = list.ranges.map((item, index) => {
						if (!Array.isArray(item) || item.length !== 2 || item.some((part) => typeof part !== "number" || !Number.isSafeInteger(part) || (part as number) < 0)) throw badJson(`The lists.${name}.ranges[${index}] field must be a [start, end] pair of non-negative integers.`);

						const start = item[0] as number;
						const end = item[1] as number;

						if (start > end) throw badJson(`The lists.${name}.ranges[${index}] field is inverted.`);

						return [start, end] as [number, number];
					});
				}

				let filters: ListFilters = {
					spaces: [],
					tags: [],
					notTags: []
				};

				if (list.filters !== undefined) {
					const filtersValue = readObject(list.filters, `lists.${name}.filters`);
					const readFilterMode = (field: unknown, fieldName: string): boolean | undefined => {
						if (field === undefined) return undefined;
						if (typeof field !== "boolean") throw badJson(`The ${fieldName} filter must be a boolean.`);

						return field;
					};
					const readRoomTypes = (field: unknown, fieldName: string): Array<string | null> | undefined => {
						if (field === undefined) return undefined;
						if (!Array.isArray(field) || field.some((item) => item !== null && typeof item !== "string")) throw badJson(`The ${fieldName} filter must be an array of room types or null.`);

						return [...field] as Array<string | null>;
					};

					filters = {
						isDm: readFilterMode(filtersValue.is_dm, "is_dm"),
						isEncrypted: readFilterMode(filtersValue.is_encrypted, "is_encrypted"),
						isInvited: readFilterMode(filtersValue.is_invited, "is_invited"),
						spaces: readStringArray(filtersValue.spaces, "spaces"),
						roomTypes: readRoomTypes(filtersValue.room_types, "room_types"),
						notRoomTypes: readRoomTypes(filtersValue.not_room_types, "not_room_types"),
						tags: readStringArray(filtersValue.tags, "tags"),
						notTags: readStringArray(filtersValue.not_tags, "not_tags")
					};
				}

				lists.set(name, {
					...config,
					range,
					ranges,
					filters
				});
			}
		}

		const subscriptions = new Map<string, RoomConfig>();

		if (body.room_subscriptions !== undefined) {
			const subscriptionsValue = readObject(body.room_subscriptions, "room_subscriptions");

			if (Object.keys(subscriptionsValue).length > configuration.sync.slidingSync.maximumSubscriptions) throw invalidParameter("Too many room subscriptions in the sliding sync request.");

			for (const [roomIdentifier, value] of Object.entries(subscriptionsValue)) {
				if (!roomIdentifier.startsWith("!")) throw invalidParameter(`Invalid room subscription "${roomIdentifier}".`);

				const subscription = readObject(value, `room_subscriptions.${roomIdentifier}`);

				subscriptions.set(roomIdentifier, {
					timelineLimit: subscription.timeline_limit === undefined ? 0 : readTimelineLimit(subscription.timeline_limit, "timeline_limit"),
					requiredState: readRequiredState(subscription.required_state)
				});
			}
		}

		const extensions = new Map<ExtensionName, ExtensionConfig>();

		if (body.extensions !== undefined) {
			const extensionsValue = readObject(body.extensions, "extensions");

			for (const [key, value] of Object.entries(extensionsValue)) {
				const name = extensionAliases.get(key);

				if (name === undefined || extensions.has(name)) continue;

				const extension = readObject(value, `extensions.${key}`);

				if (extension.enabled !== undefined && typeof extension.enabled !== "boolean") throw badJson(`The extensions.${key}.enabled field must be a boolean.`);

				const parsedExtension: ExtensionConfig = {
					name,
					requestKey: key,
					enabled: extension.enabled === true,
					lists: readOptionalStringArray(extension.lists, `extensions.${key}.lists`),
					rooms: readOptionalStringArray(extension.rooms, `extensions.${key}.rooms`)
				};

				if (name === "to_device") {
					if (extension.limit !== undefined) {
						if (typeof extension.limit !== "number" || !Number.isSafeInteger(extension.limit) || extension.limit < 1) throw badJson("The to_device extension limit must be a positive integer.");

						parsedExtension.limit = Math.min(extension.limit, configuration.sync.slidingSync.maximumToDeviceLimit);
					}

					if (extension.since !== undefined) {
						if (typeof extension.since !== "string" || !/^\d+$/.test(extension.since)) throw invalidParameter("Invalid to_device extension since token.");

						const since = Number(extension.since);

						if (!Number.isSafeInteger(since)) throw invalidParameter("Invalid to_device extension since token.");

						parsedExtension.sinceStream = since;
					}
				}

				extensions.set(name, parsedExtension);
			}
		}

		return {
			connId,
			pos,
			timeoutMilliseconds,
			setPresence,
			lists,
			subscriptions,
			extensions
		};
	};

	private pruneConnections(userIdentifier: string, deviceIdentifier: string): void {
		const cutoff = Date.now() - configuration.sync.slidingSync.connectionTtlMilliseconds;
		const rows = database.connection.prepare(`
			SELECT conn_id, last_seen_at
			FROM sliding_sync_connections
			WHERE user_identifier = ? AND device_identifier = ?
		`).all(userIdentifier, deviceIdentifier) as unknown as Array<{ conn_id: string; last_seen_at: number }>;

		for (const row of rows) {
			if (Number(row.last_seen_at) >= cutoff) continue;

			database.connection.prepare(`
				DELETE FROM sliding_sync_connections
				WHERE user_identifier = ? AND device_identifier = ? AND conn_id = ?
			`).run(userIdentifier, deviceIdentifier, row.conn_id);
		}
	};

	private loadConnection(userIdentifier: string, deviceIdentifier: string, connId: string): ConnectionRow | undefined {
		const row = database.connection.prepare(`
			SELECT user_identifier, device_identifier, conn_id, generation, current_pos, current_stream,
				previous_pos, acked_pos, acked_stream, acked_extensions, pending_extensions, last_seen_at
			FROM sliding_sync_connections
			WHERE user_identifier = ? AND device_identifier = ? AND conn_id = ?
		`).get(userIdentifier, deviceIdentifier, connId) as unknown as ConnectionRow | undefined;

		return row;
	};

	private resolveContext(userIdentifier: string, deviceIdentifier: string, parsed: ParsedRequest): BuildContext {
		if (parsed.pos === undefined) {
			database.transaction(() => {
				database.connection.prepare(`
					DELETE FROM sliding_sync_connections
					WHERE user_identifier = ? AND device_identifier = ? AND conn_id = ?
				`).run(userIdentifier, deviceIdentifier, parsed.connId);

				database.connection.prepare(`
					INSERT INTO sliding_sync_connections (user_identifier, device_identifier, conn_id, generation, current_pos, current_stream, previous_pos, acked_pos, acked_stream, acked_extensions, pending_extensions, last_seen_at)
					VALUES (?, ?, ?, 0, NULL, 0, NULL, NULL, 0, '[]', '[]', ?)
				`).run(userIdentifier, deviceIdentifier, parsed.connId, Date.now());
			});

			return {
				userIdentifier,
				deviceIdentifier,
				connId: parsed.connId,
				generation: 1,
				baselineStream: undefined,
				isInitial: true,
				requestPos: null,
				acknowledgedExtensions: new Set()
			};
		}

		const row = this.loadConnection(userIdentifier, deviceIdentifier, parsed.connId);

		if (!row) throw unknownPosition();

		if (row.current_pos !== null && parsed.pos === row.current_pos) {
			database.transaction(() => {
				database.connection.prepare(`
					UPDATE sliding_sync_rooms
					SET acked_sent = pending_sent,
						acked_stream = pending_stream,
						acked_timeline_limit = pending_timeline_limit,
						acked_required_state = COALESCE(pending_required_state, acked_required_state),
						acked_state = COALESCE(pending_state, acked_state),
						acked_fingerprint = COALESCE(pending_fingerprint, acked_fingerprint)
					WHERE user_identifier = ? AND device_identifier = ? AND conn_id = ? AND pending_sent = 1
				`).run(userIdentifier, deviceIdentifier, parsed.connId);

				database.connection.prepare(`
					UPDATE sliding_sync_connections
					SET acked_pos = current_pos, acked_stream = current_stream, acked_extensions = pending_extensions
					WHERE user_identifier = ? AND device_identifier = ? AND conn_id = ?
				`).run(userIdentifier, deviceIdentifier, parsed.connId);
			});

			return {
				userIdentifier,
				deviceIdentifier,
				connId: parsed.connId,
				generation: Number(row.generation) + 1,
				baselineStream: Number(row.current_stream),
				isInitial: false,
				requestPos: parsed.pos,
				acknowledgedExtensions: new Set(SlidingSync.readExtensionNames(row.pending_extensions))
			};
		}

		if (row.previous_pos !== null && parsed.pos === row.previous_pos) {
			return {
				userIdentifier,
				deviceIdentifier,
				connId: parsed.connId,
				generation: Number(row.generation),
				baselineStream: Number(row.acked_stream),
				isInitial: false,
				requestPos: parsed.pos,
				acknowledgedExtensions: new Set(SlidingSync.readExtensionNames(row.acked_extensions))
			};
		}

		throw unknownPosition();
	};

	private static readExtensionNames(value: string): ExtensionName[] {
		try {
			const parsed: unknown = JSON.parse(value);

			if (!Array.isArray(parsed)) return [];

			return parsed.filter((item): item is ExtensionName => typeof item === "string" && extensionAliases.has(item) && !item.startsWith("org.matrix"));
		} catch {
			return [];
		}
	};

	private loadAckedRooms(context: BuildContext): Map<string, AckedRoom> {
		const rows = database.connection.prepare(`
			SELECT room_identifier, acked_sent, acked_stream, acked_timeline_limit, acked_required_state, acked_state, acked_fingerprint,
				pending_sent, pending_stream, pending_timeline_limit, pending_required_state, pending_state, pending_fingerprint
			FROM sliding_sync_rooms
			WHERE user_identifier = ? AND device_identifier = ? AND conn_id = ?
		`).all(context.userIdentifier, context.deviceIdentifier, context.connId) as unknown as RoomStateRow[];

		const rooms = new Map<string, AckedRoom>();

		for (const row of rows) {
			let state = new Map<string, string>();

			try {
				const parsedState: unknown = JSON.parse(row.acked_state);

				if (isRecord(parsedState)) state = new Map(Object.entries(parsedState).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
			} catch {
				state = new Map();
			}

			let fingerprint: Fingerprint | null = null;

			if (row.acked_fingerprint !== "") {
				try {
					const parsedFingerprint: unknown = JSON.parse(row.acked_fingerprint);

					if (isRecord(parsedFingerprint)) fingerprint = {
						membership: typeof parsedFingerprint.membership === "string" ? parsedFingerprint.membership : "",
						isDm: parsedFingerprint.isDm === true,
						tags: Array.isArray(parsedFingerprint.tags) ? parsedFingerprint.tags.filter((tag): tag is string => typeof tag === "string") : []
					};
				} catch {
					fingerprint = null;
				}
			}

			rooms.set(row.room_identifier, {
				sent: Number(row.acked_sent) === 1,
				stream: Number(row.acked_stream),
				timelineLimit: Number(row.acked_timeline_limit),
				requiredState: SlidingSync.readStoredConfigs(row.acked_required_state),
				state,
				fingerprint,
				fingerprintRaw: row.acked_fingerprint
			});
		}

		return rooms;
	};

	private static readStoredConfigs(value: string): RoomConfig[] | null {
		if (value === "null") return null;

		try {
			const parsed: unknown = JSON.parse(value);

			if (!Array.isArray(parsed)) return null;

			const configs: RoomConfig[] = [];

			for (const item of parsed) {
				if (!isRecord(item) || !isRecord(item.required_state)) continue;

				const requiredState = item.required_state;
				const readElements = (field: unknown): RequiredStateElement[] => {
					if (!Array.isArray(field)) return [];

					const elements: RequiredStateElement[] = [];

					for (const raw of field) {
						if (!isRecord(raw)) continue;

						const element: RequiredStateElement = {};

						if (typeof raw.type === "string") element.type = raw.type;
						if (typeof raw.state_key === "string") element.stateKey = raw.state_key;

						elements.push(element);
					}

					return elements;
				};

				configs.push({
					timelineLimit: typeof item.timeline_limit === "number" ? item.timeline_limit : 0,
					requiredState: {
						include: readElements(requiredState.include),
						exclude: readElements(requiredState.exclude),
						lazyMembers: requiredState.lazy_members === true
					}
				});
			}

			return configs;
		} catch {
			return null;
		}
	};

	private static storageConfigs(configs: readonly RoomConfig[]): string {
		const stored: StoredRequiredStateConfig[] = configs.map((config) => ({
			timeline_limit: config.timelineLimit,
			required_state: {
				include: config.requiredState.include.map((element) => ({
					...(element.type !== undefined ? { type: element.type } : {}),
					...(element.stateKey !== undefined ? { state_key: element.stateKey } : {})
				})),
				exclude: config.requiredState.exclude.map((element) => ({
					...(element.type !== undefined ? { type: element.type } : {}),
					...(element.stateKey !== undefined ? { state_key: element.stateKey } : {})
				})),
				lazy_members: config.requiredState.lazyMembers
			}
		}));

		return JSON.stringify(stored);
	};

	private loadCandidates(userIdentifier: string): CandidateRoom[] {
		const rows = database.connection.prepare(`
			SELECT m.room_identifier AS room_identifier, m.membership AS membership, m.event_identifier AS event_identifier,
				COALESCE(me.stream_ordering, 0) AS membership_stream, me.sender AS membership_sender,
				COALESCE(MAX(e.stream_ordering), 0) AS activity
			FROM room_members m
			LEFT JOIN events me ON me.event_identifier = m.event_identifier
			LEFT JOIN events e ON e.room_identifier = m.room_identifier
			WHERE m.user_identifier = ?
				AND NOT EXISTS (
					SELECT 1 FROM forgotten_rooms f
					WHERE f.user_identifier = m.user_identifier AND f.room_identifier = m.room_identifier
				)
			GROUP BY m.room_identifier
			ORDER BY activity DESC, m.room_identifier ASC
		`).all(userIdentifier) as unknown as Array<{
			room_identifier: string;
			membership: string;
			event_identifier: string;
			membership_stream: number;
			membership_sender: string | null;
			activity: number;
		}>;

		if (rows.length === 0) return [];

		const accountDataMax = new Map<string, number>();

		for (const row of database.connection.prepare(`
			SELECT room_identifier, MAX(stream_ordering) AS value
			FROM room_account_data
			WHERE user_identifier = ?
			GROUP BY room_identifier
		`).all(userIdentifier) as unknown as Array<{ room_identifier: string; value: number }>) accountDataMax.set(row.room_identifier, Number(row.value));

		const encrypted = new Set<string>();

		for (const row of database.connection.prepare(`
			SELECT DISTINCT room_identifier FROM room_state WHERE type = 'm.room.encryption'
		`).all() as unknown as Array<{ room_identifier: string }>) encrypted.add(row.room_identifier);

		const roomTypes = new Map<string, string | null>();

		for (const row of database.connection.prepare(`
			SELECT s.room_identifier AS room_identifier, e.content AS content
			FROM room_state s
			JOIN events e ON e.event_identifier = s.event_identifier
			WHERE s.type = 'm.room.create' AND s.state_key = ''
		`).all() as unknown as Array<{ room_identifier: string; content: string }>) {
			try {
				const content = parseStoredJsonObject(row.content);
				const type = content.type;

				roomTypes.set(row.room_identifier, typeof type === "string" ? type : null);
			} catch {
				roomTypes.set(row.room_identifier, null);
			}
		}

		const tagsByRoom = new Map<string, string[]>();

		for (const row of database.connection.prepare(`
			SELECT room_identifier, tag FROM room_tags WHERE user_identifier = ? ORDER BY room_identifier, tag
		`).all(userIdentifier) as unknown as Array<{ room_identifier: string; tag: string }>) {
			const tags = tagsByRoom.get(row.room_identifier) ?? [];

			tags.push(row.tag);
			tagsByRoom.set(row.room_identifier, tags);
		}

		const direct = AccountData.get(userIdentifier, "m.direct");
		const directRooms = new Set<string>();

		// m.direct maps the *other* user's ID to their DM room IDs.
		if (direct) for (const rooms of Object.values(direct)) {
			if (!Array.isArray(rooms)) continue;

			for (const roomIdentifier of rooms) if (typeof roomIdentifier === "string") directRooms.add(roomIdentifier);
		}

		return rows.map((row) => {
			const activity = Number(row.activity);

			return {
				roomIdentifier: row.room_identifier,
				membership: row.membership,
				membershipEventIdentifier: row.event_identifier,
				membershipSender: row.membership_sender,
				membershipStream: Number(row.membership_stream),
				activity,
				changeStream: Math.max(activity, accountDataMax.get(row.room_identifier) ?? 0, typing.getStreamOrdering(row.room_identifier)),
				isDm: directRooms.has(row.room_identifier),
				isEncrypted: encrypted.has(row.room_identifier),
				roomType: roomTypes.get(row.room_identifier) ?? null,
				tags: tagsByRoom.get(row.room_identifier) ?? []
			};
		});
	};

	private buildResponse(context: BuildContext, parsed: ParsedRequest): { body: Record<string, unknown>; hasChanges: boolean } {
		const until = stream.current();
		const userIdentifier = context.userIdentifier;

		database.connection.prepare(`
			UPDATE sliding_sync_rooms
			SET pending_sent = 0, pending_stream = 0, pending_timeline_limit = 0,
				pending_required_state = NULL, pending_state = NULL, pending_fingerprint = NULL
			WHERE user_identifier = ? AND device_identifier = ? AND conn_id = ?
		`).run(userIdentifier, context.deviceIdentifier, context.connId);

		const candidates = this.loadCandidates(userIdentifier);
		const candidateByRoom = new Map(candidates.map((room) => [room.roomIdentifier, room]));
		const ackedRooms = this.loadAckedRooms(context);

		const spaceChildrenCache = new Map<string, Set<string>>();
		const spaceChildren = (spaceIdentifier: string): Set<string> => {
			const cached = spaceChildrenCache.get(spaceIdentifier);

			if (cached) return cached;

			const children = new Set<string>();
			const space = candidateByRoom.get(spaceIdentifier);

			if (space?.membership === "join") {
				for (const row of database.connection.prepare(`
					SELECT state_key FROM room_state
					WHERE room_identifier = ? AND type = 'm.space.child'
				`).all(spaceIdentifier) as unknown as Array<{ state_key: string }>) children.add(row.state_key);
			}

			spaceChildrenCache.set(spaceIdentifier, children);

			return children;
		};

		const inListUniverse = (candidate: CandidateRoom): boolean => {
			if (candidate.membership !== "leave") return true;
			if (candidate.membershipSender !== userIdentifier) return true;

			const acked = ackedRooms.get(candidate.roomIdentifier);

			if (!acked?.sent) return false;

			return acked.fingerprint?.membership !== "leave";
		};

		const matchesFilters = (candidate: CandidateRoom, filters: ListFilters): boolean => {
			if (filters.isDm !== undefined && candidate.isDm !== filters.isDm) return false;
			if (filters.isEncrypted !== undefined && candidate.isEncrypted !== filters.isEncrypted) return false;
			if (filters.isInvited !== undefined && (candidate.membership === "invite") !== filters.isInvited) return false;
			if (filters.roomTypes !== undefined && !filters.roomTypes.includes(candidate.roomType)) return false;
			if (filters.notRoomTypes !== undefined && filters.notRoomTypes.includes(candidate.roomType)) return false;
			if (filters.tags.length > 0 && !filters.tags.some((tag) => candidate.tags.includes(tag))) return false;
			if (filters.notTags.length > 0 && filters.notTags.some((tag) => candidate.tags.includes(tag))) return false;

			if (filters.spaces.length > 0) {
				const allowed = new Set<string>();

				for (const space of filters.spaces) for (const child of spaceChildren(space)) allowed.add(child);

				if (!allowed.has(candidate.roomIdentifier)) return false;
			}

			return true;
		};

		const listResults: Record<string, { count: number }> = {};
		const roomLists = new Map<string, string[]>();
		const roomConfigs = new Map<string, RoomConfig[]>();

		for (const [name, list] of parsed.lists) {
			const filtered = candidates.filter((candidate) => inListUniverse(candidate) && matchesFilters(candidate, list.filters));

			listResults[name] = {
				count: filtered.length
			};

			const inRange = list.ranges !== undefined
				? filtered.filter((unused, index) => list.ranges?.some(([start, end]) => index >= start && index <= end))
				: list.range === undefined ? filtered : filtered.slice(list.range[0], list.range[1] + 1);

			for (const candidate of inRange) {
				const names = roomLists.get(candidate.roomIdentifier) ?? [];

				names.push(name);
				roomLists.set(candidate.roomIdentifier, names);

				const configs = roomConfigs.get(candidate.roomIdentifier) ?? [];

				configs.push({
					timelineLimit: list.timelineLimit,
					requiredState: list.requiredState
				});
				roomConfigs.set(candidate.roomIdentifier, configs);
			}
		}

		const subscribedRooms = new Set<string>();

		for (const [roomIdentifier, subscription] of parsed.subscriptions) {
			if (!candidateByRoom.has(roomIdentifier)) continue;

			subscribedRooms.add(roomIdentifier);

			const configs = roomConfigs.get(roomIdentifier) ?? [];

			configs.push(subscription);
			roomConfigs.set(roomIdentifier, configs);
		}

		const roomsOut: Record<string, Record<string, unknown>> = {};
		const sentInfo = new Map<string, SentRoomInfo>();
		let hasChanges = false;

		for (const [roomIdentifier, configs] of roomConfigs) {
			const candidate = candidateByRoom.get(roomIdentifier);

			if (!candidate) continue;

			const acked = ackedRooms.get(roomIdentifier);
			const isFirstSend = context.isInitial || acked?.sent !== true;
			const timelineLimit = Math.max(0, ...configs.map((config) => config.timelineLimit));
			const fingerprintObject: Fingerprint = {
				membership: candidate.membership,
				isDm: candidate.isDm,
				tags: [...candidate.tags].sort()
			};
			const fingerprintRaw = JSON.stringify(fingerprintObject);
			const stripped = candidate.membership === "invite" || candidate.membership === "knock";

			let send = isFirstSend;
			let currentState: Event[] | undefined;

			if (!send && acked) {
				if (candidate.changeStream > acked.stream) send = true;
				else if (fingerprintRaw !== acked.fingerprintRaw) send = true;
				else if (!stripped && timelineLimit > acked.timelineLimit) send = true;
				else if (!stripped) {
					currentState = Event.currentState(roomIdentifier);

					if (SlidingSync.requiredStateExpanded(currentState, configs, acked)) send = true;
				}
			}

			if (!send) continue;

			const lists = roomLists.get(roomIdentifier) ?? [];
			let result: Record<string, unknown>;
			let info: SentRoomInfo;
			let pendingState = new Map<string, string>();

			if (stripped) {
				result = this.buildStrippedRoom(candidate, userIdentifier, lists);
				info = {
					initial: isFirstSend,
					expandedTimeline: false,
					timelineEvents: []
				};
			} else {
				const built = this.buildFullRoom({
					userIdentifier,
					candidate,
					acked,
					isFirstSend,
					configs,
					timelineLimit,
					until,
					baselineStream: context.baselineStream,
					lists,
					currentState
				});

				result = built.result;
				info = built.info;
				pendingState = built.pendingState;
			}

			roomsOut[roomIdentifier] = result;
			sentInfo.set(roomIdentifier, info);

			database.connection.prepare(`
				INSERT INTO sliding_sync_rooms (
					user_identifier, device_identifier, conn_id, room_identifier,
					acked_sent, acked_stream, acked_timeline_limit, acked_required_state, acked_state, acked_fingerprint,
					pending_sent, pending_stream, pending_timeline_limit, pending_required_state, pending_state, pending_fingerprint
				) VALUES (?, ?, ?, ?, 0, 0, 0, 'null', '{}', '', 1, ?, ?, ?, ?, ?)
				ON CONFLICT (user_identifier, device_identifier, conn_id, room_identifier) DO UPDATE SET
					pending_sent = 1,
					pending_stream = excluded.pending_stream,
					pending_timeline_limit = excluded.pending_timeline_limit,
					pending_required_state = excluded.pending_required_state,
					pending_state = excluded.pending_state,
					pending_fingerprint = excluded.pending_fingerprint
			`).run(
				userIdentifier,
				context.deviceIdentifier,
				context.connId,
				roomIdentifier,
				until,
				stripped ? 0 : timelineLimit,
				stripped ? "null" : SlidingSync.storageConfigs(configs),
				JSON.stringify(Object.fromEntries(pendingState)),
				fingerprintRaw
			);

			if (!context.isInitial) hasChanges = true;
		}

		const extensionResult = this.buildExtensions({
			context,
			parsed,
			until,
			candidateByRoom,
			roomLists,
			subscribedRooms,
			sentInfo,
			ackedRooms
		});

		if (extensionResult.hasChanges) hasChanges = true;

		// The token encodes until + 1 (the next unconsumed stream position) so
		// it can be used directly as a /messages `from` token; the stored
		// current_stream stays at `until` for delta computations.
		const token = `v1_${context.generation}_${until + 1}`;
		const enabledExtensions = [...parsed.extensions.values()].filter((extension) => extension.enabled).map((extension) => extension.name);

		this.updateConnection(context, token, until, parsed.pos ?? null, enabledExtensions);

		const body: Record<string, unknown> = {
			pos: token,
			lists: listResults,
			rooms: roomsOut
		};

		if (Object.keys(extensionResult.out).length > 0) body.extensions = extensionResult.out;

		return {
			body,
			hasChanges
		};
	};

	private updateConnection(context: BuildContext, token: string, until: number, previousPos: string | null, enabledExtensions: readonly string[]): void {
		database.connection.prepare(`
			INSERT INTO sliding_sync_connections (user_identifier, device_identifier, conn_id, generation, current_pos, current_stream, previous_pos, acked_pos, acked_stream, acked_extensions, pending_extensions, last_seen_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, '[]', ?, ?)
			ON CONFLICT (user_identifier, device_identifier, conn_id) DO UPDATE SET
				generation = excluded.generation,
				current_pos = excluded.current_pos,
				current_stream = excluded.current_stream,
				previous_pos = excluded.previous_pos,
				pending_extensions = excluded.pending_extensions,
				last_seen_at = excluded.last_seen_at
		`).run(
			context.userIdentifier,
			context.deviceIdentifier,
			context.connId,
			context.generation,
			token,
			until,
			previousPos,
			JSON.stringify(enabledExtensions),
			Date.now()
		);

		const rows = database.connection.prepare(`
			SELECT conn_id FROM sliding_sync_connections
			WHERE user_identifier = ? AND device_identifier = ?
			ORDER BY last_seen_at DESC, conn_id ASC
		`).all(context.userIdentifier, context.deviceIdentifier) as unknown as Array<{ conn_id: string }>;
		const maximum = configuration.sync.slidingSync.maximumConnectionsPerDevice;

		if (rows.length <= maximum) return;

		for (const row of rows.slice(maximum)) {
			if (row.conn_id === context.connId) continue;

			database.connection.prepare(`
				DELETE FROM sliding_sync_connections
				WHERE user_identifier = ? AND device_identifier = ? AND conn_id = ?
			`).run(context.userIdentifier, context.deviceIdentifier, row.conn_id);
		}
	};

	private static matchesElement(element: RequiredStateElement, type: string, stateKey: string): boolean {
		return (element.type === undefined || element.type === type) && (element.stateKey === undefined || element.stateKey === stateKey);
	};

	private static matchesRequiredState(requiredState: RequiredStateRequest, type: string, stateKey: string): boolean {
		if (requiredState.include.length === 0) return false;
		if (!requiredState.include.some((element) => SlidingSync.matchesElement(element, type, stateKey))) return false;

		return !requiredState.exclude.some((element) => SlidingSync.matchesElement(element, type, stateKey));
	};

	private static requiredStateExpanded(currentState: readonly Event[], configs: readonly RoomConfig[], acked: AckedRoom): boolean {
		if (acked.requiredState === null) return false;

		for (const event of currentState) {
			const type = event.type;
			const stateKey = event.stateKey ?? "";
			const now = configs.some((config) => SlidingSync.matchesRequiredState(config.requiredState, type, stateKey));
			const before = acked.requiredState.some((config) => SlidingSync.matchesRequiredState(config.requiredState, type, stateKey));

			if (now && !before && acked.state.get(`${type}${stateSeparator}${stateKey}`) !== event.eventIdentifier) return true;
		}

		return false;
	};

	private buildFullRoom(options: {
		userIdentifier: string;
		candidate: CandidateRoom;
		acked: AckedRoom | undefined;
		isFirstSend: boolean;
		configs: readonly RoomConfig[];
		timelineLimit: number;
		until: number;
		baselineStream: number | undefined;
		lists: readonly string[];
		currentState?: Event[];
	}): { result: Record<string, unknown>; info: SentRoomInfo; pendingState: Map<string, string> } {
		const {
			candidate,
			acked,
			isFirstSend,
			configs,
			timelineLimit,
			until,
			baselineStream,
			lists
		} = options;
		const roomIdentifier = candidate.roomIdentifier;
		const currentState = options.currentState ?? Event.currentState(roomIdentifier);
		const redactedEventIdentifiers = Event.listRedactedEventIdentifiers(roomIdentifier);

		const expandedCandidate = !isFirstSend && acked !== undefined && timelineLimit > acked.timelineLimit;
		const lowerBound = expandedCandidate || isFirstSend ? undefined : acked?.stream;
		const timelineEvents = this.fetchTimeline(roomIdentifier, lowerBound, until, timelineLimit);
		const limited = this.timelineLimited(roomIdentifier, lowerBound, until, timelineLimit, timelineEvents);
		const expandedTimeline = expandedCandidate && acked !== undefined && timelineEvents.some((event) => event.streamOrdering <= acked.stream);
		const numLiveEvents = baselineStream === undefined ? 0 : timelineEvents.filter((event) => event.streamOrdering > baselineStream).length;

		const senders = new Set(timelineEvents.map((event) => event.sender));
		const memberTargets = new Set<string>();

		for (const event of timelineEvents) if (event.type === "m.room.member" && event.stateKey !== null) memberTargets.add(event.stateKey);

		const lazyAny = configs.some((config) => config.requiredState.lazyMembers);
		const selectedEvents: Event[] = [];
		const pendingState = new Map<string, string>(acked?.sent ? acked.state : []);

		for (const event of currentState) {
			const type = event.type;
			const stateKey = event.stateKey ?? "";
			const key = `${type}${stateSeparator}${stateKey}`;
			const matches = configs.some((config) => SlidingSync.matchesRequiredState(config.requiredState, type, stateKey));
			const lazyMember = lazyAny && type === "m.room.member" && (senders.has(stateKey) || memberTargets.has(stateKey));
			const previouslySent = acked?.sent === true && acked.state.get(key) === event.eventIdentifier;
			const isNew = acked?.sent !== true || event.streamOrdering > acked.stream;

			if ((matches || lazyMember) && (isFirstSend || isNew || !previouslySent)) {
				selectedEvents.push(event);
				pendingState.set(key, event.eventIdentifier);
			}
		}

		const stubs: Array<{ type: string; state_key: string }> = [];

		if (acked?.sent && acked.requiredState !== null) {
			const currentKeys = new Set(currentState.map((event) => `${event.type}${stateSeparator}${event.stateKey ?? ""}`));

			for (const key of acked.state.keys()) {
				if (currentKeys.has(key)) continue;

				const parsed = stateKeyOf(key);
				const wasMatched = acked.requiredState.some((config) => SlidingSync.matchesRequiredState(config.requiredState, parsed.type, parsed.stateKey));

				if (!wasMatched) continue;

				stubs.push({
					type: parsed.type,
					state_key: parsed.stateKey
				});
				pendingState.delete(key);
			}
		}

		const stateByKey = new Map(currentState.map((event) => [`${event.type}${stateSeparator}${event.stateKey ?? ""}`, event]));
		const nameEvent = stateByKey.get(`m.room.name${stateSeparator}`);
		const avatarEvent = stateByKey.get(`m.room.avatar${stateSeparator}`);
		const nameValue = nameEvent === undefined ? undefined : typeof nameEvent.content.name === "string" ? nameEvent.content.name : null;
		const avatarValue = avatarEvent === undefined ? undefined : typeof avatarEvent.content.url === "string" ? avatarEvent.content.url : null;

		const result: Record<string, unknown> = {
			bump_stamp: this.bumpStamp(roomIdentifier, candidate),
			membership: candidate.membership
		};

		if (lists.length > 0) result.lists = [...lists];
		if (isFirstSend) result.initial = true;
		if (expandedTimeline) result.expanded_timeline = true;

		if (nameEvent !== undefined && (isFirstSend || acked?.state.get(`m.room.name${stateSeparator}`) !== nameEvent.eventIdentifier)) result.name = nameValue;
		if (avatarEvent !== undefined && (isFirstSend || acked?.state.get(`m.room.avatar${stateSeparator}`) !== avatarEvent.eventIdentifier)) result.avatar = avatarValue;

		if (typeof nameValue !== "string") {
			const heroes = this.heroes(roomIdentifier, options.userIdentifier);

			if (heroes.length > 0) result.heroes = heroes;
		}

		if (isFirstSend || acked?.fingerprint === null || acked?.fingerprint === undefined || acked.fingerprint.isDm !== candidate.isDm) result.is_dm = candidate.isDm;

		if (selectedEvents.length > 0 || stubs.length > 0) {
			result.required_state = [
				...selectedEvents.map((event) => event.toClientEvent({
					redactedEventIdentifiers
				})),
				...stubs
			];
		}

		if (timelineEvents.length > 0) {
			result.timeline = timelineEvents.map((event) => event.toClientEvent({
				redactedEventIdentifiers
			}));
			result.prev_batch = String(timelineEvents[0]?.streamOrdering);
		}

		if (limited) result.limited = true;
		if (numLiveEvents > 0) result.num_live = numLiveEvents;

		const counts = database.connection.prepare(`
			SELECT membership, COUNT(*) AS count
			FROM room_members
			WHERE room_identifier = ?
			GROUP BY membership
		`).all(roomIdentifier) as unknown as Array<{ membership: string; count: number }>;

		result.joined_count = Number(counts.find((row) => row.membership === "join")?.count ?? 0);
		result.invited_count = Number(counts.find((row) => row.membership === "invite")?.count ?? 0);

		return {
			result,
			info: {
				initial: isFirstSend,
				expandedTimeline,
				timelineEvents
			},
			pendingState
		};
	};

	private heroes(roomIdentifier: string, userIdentifier: string): Array<Record<string, unknown>> {
		const rows = database.connection.prepare(`
			SELECT user_identifier, display_name, avatar_url
			FROM room_members
			WHERE room_identifier = ? AND user_identifier != ?
			ORDER BY CASE membership WHEN 'join' THEN 0 WHEN 'invite' THEN 1 WHEN 'leave' THEN 2 ELSE 3 END, user_identifier
			LIMIT 5
		`).all(roomIdentifier, userIdentifier) as unknown as Array<{
			user_identifier: string;
			display_name: string | null;
			avatar_url: string | null;
		}>;

		return rows.map((row) => ({
			user_id: row.user_identifier,
			...(row.display_name !== null ? { displayname: row.display_name } : {}),
			...(row.avatar_url !== null ? { avatar_url: row.avatar_url } : {})
		}));
	};

	private buildStrippedRoom(candidate: CandidateRoom, userIdentifier: string, lists: readonly string[]): Record<string, unknown> {
		const roomIdentifier = candidate.roomIdentifier;
		const inviteEvent = Event.find(roomIdentifier, candidate.membershipEventIdentifier);
		const stateEvents: Array<Record<string, unknown>> = [];
		const seenState = new Set<string>();

		for (const event of Event.currentState(roomIdentifier)) {
			const isMemberForInvite = event.type === "m.room.member" && (event.stateKey === userIdentifier || event.stateKey === inviteEvent?.sender);

			if (!isMemberForInvite && !inviteStateTypes.has(event.type)) continue;

			stateEvents.push(event.toStrippedState());
			seenState.add(`${event.type}${stateSeparator}${event.stateKey ?? ""}`);
		}

		for (const event of FederationOutbox.readInviteState(roomIdentifier, userIdentifier)) {
			const type = event.type;
			const stateKey = typeof event.state_key === "string" ? event.state_key : "";

			if (typeof type !== "string" || seenState.has(`${type}${stateSeparator}${stateKey}`)) continue;

			stateEvents.push(event);
		}

		const result: Record<string, unknown> = {
			bump_stamp: candidate.membershipStream > 0 ? candidate.membershipStream : candidate.activity,
			membership: candidate.membership,
			stripped_state: stateEvents
		};

		if (lists.length > 0) result.lists = [...lists];

		return result;
	};

	private bumpStamp(roomIdentifier: string, candidate: CandidateRoom): number {
		const placeholders = properActivityTypes.map(() => "?").join(", ");
		const row = database.connection.prepare(`
			SELECT MAX(stream_ordering) AS value
			FROM events
			WHERE room_identifier = ? AND type IN (${placeholders})
		`).get(roomIdentifier, ...properActivityTypes) as unknown as { value: number | null } | undefined;
		const value = row?.value === null || row?.value === undefined ? null : Number(row.value);

		if (value !== null) return value;

		return candidate.membership !== "join" && candidate.membershipStream > 0 ? candidate.membershipStream : candidate.activity;
	};

	private fetchTimeline(roomIdentifier: string, lowerBoundExclusive: number | undefined, until: number, limit: number): Event[] {
		if (limit <= 0) return [];

		const conditions = ["room_identifier = ?", "stream_ordering <= ?"];
		const parameters: Array<string | number> = [roomIdentifier, until];

		if (lowerBoundExclusive !== undefined) {
			conditions.push("stream_ordering > ?");
			parameters.push(lowerBoundExclusive);
		}

		const rows = database.connection.prepare(`
			SELECT event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
				prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
			FROM events
			WHERE ${conditions.join(" AND ")}
			ORDER BY stream_ordering DESC
			LIMIT ?
		`).all(...parameters, limit) as unknown as EventRow[];

		return rows.map((row) => Event.fromRow(row)).reverse();
	};

	private timelineLimited(roomIdentifier: string, lowerBoundExclusive: number | undefined, until: number, limit: number, timelineEvents: readonly Event[]): boolean {
		const conditions = ["room_identifier = ?", "stream_ordering <= ?"];
		const parameters: Array<string | number> = [roomIdentifier, until];

		if (lowerBoundExclusive !== undefined) {
			conditions.push("stream_ordering > ?");
			parameters.push(lowerBoundExclusive);
		}

		if (limit <= 0) {
			return database.connection.prepare(`
				SELECT 1 AS found FROM events WHERE ${conditions.join(" AND ")} LIMIT 1
			`).get(...parameters) !== undefined;
		}

		if (timelineEvents.length < limit) return false;

		const oldest = timelineEvents[0];

		if (!oldest) return false;

		conditions.push("stream_ordering < ?");
		parameters.push(oldest.streamOrdering);

		return database.connection.prepare(`
			SELECT 1 AS found FROM events WHERE ${conditions.join(" AND ")} LIMIT 1
		`).get(...parameters) !== undefined;
	};

	private buildExtensions(options: {
		context: BuildContext;
		parsed: ParsedRequest;
		until: number;
		candidateByRoom: Map<string, CandidateRoom>;
		roomLists: Map<string, string[]>;
		subscribedRooms: Set<string>;
		sentInfo: Map<string, SentRoomInfo>;
		ackedRooms: Map<string, AckedRoom>;
	}): { out: Record<string, unknown>; hasChanges: boolean } {
		const {
			context,
			parsed,
			until,
			candidateByRoom,
			roomLists,
			subscribedRooms,
			sentInfo,
			ackedRooms
		} = options;
		const userIdentifier = context.userIdentifier;
		const baseline = context.baselineStream;
		const out: Record<string, unknown> = {};
		let hasChanges = false;

		const firstEnabled = (name: ExtensionName): boolean => {
			const extension = parsed.extensions.get(name);

			return extension?.enabled === true && !context.acknowledgedExtensions.has(name);
		};

		const inScope = (extension: ExtensionConfig, roomIdentifier: string): boolean => {
			const listsForRoom = roomLists.get(roomIdentifier) ?? [];
			const viaList = extension.lists === undefined ? listsForRoom.length > 0 : listsForRoom.some((name) => extension.lists?.includes(name));
			const viaSubscription = subscribedRooms.has(roomIdentifier) && (extension.rooms === undefined || extension.rooms.includes(roomIdentifier));

			return viaList || viaSubscription;
		};

		const accountDataExtension = parsed.extensions.get("account_data");

		if (accountDataExtension?.enabled) {
			const sendAllGlobal = context.isInitial || firstEnabled("account_data");
			const globalEvents = AccountData.list(userIdentifier, sendAllGlobal ? undefined : baseline, until);
			const rooms: Record<string, unknown> = {};

			if (!sendAllGlobal && globalEvents.length > 0) hasChanges = true;

			for (const candidate of candidateByRoom.values()) {
				if (!inScope(accountDataExtension, candidate.roomIdentifier)) continue;

				const acked = ackedRooms.get(candidate.roomIdentifier);
				const sent = sentInfo.get(candidate.roomIdentifier);
				const sendAll = sendAllGlobal || acked?.sent !== true || sent?.initial === true;
				const events = RoomAccountData.list(userIdentifier, candidate.roomIdentifier, sendAll ? undefined : baseline, until).filter((event) => event.type !== "m.tag");
				const tagsChanged = JSON.stringify([...candidate.tags].sort()) !== JSON.stringify(acked?.fingerprint?.tags ?? []);
				const tags = Tag.list(userIdentifier, candidate.roomIdentifier);

				if (Object.keys(tags).length > 0 && (sendAll || tagsChanged)) events.push({
					type: "m.tag",
					content: {
						tags
					}
				});
				else if (Object.keys(tags).length === 0 && !sendAll && tagsChanged && acked?.sent) events.push({
					type: "m.tag",
					content: {
						tags: {}
					}
				});

				if (events.length === 0) continue;

				rooms[candidate.roomIdentifier] = events;

				if (!sendAll) hasChanges = true;
			}

			if (globalEvents.length > 0 || Object.keys(rooms).length > 0) out[accountDataExtension.requestKey] = {
				...(globalEvents.length > 0 ? { global: globalEvents } : {}),
				...(Object.keys(rooms).length > 0 ? { rooms } : {})
			};
		}

		const e2eeExtension = parsed.extensions.get("e2ee");

		if (e2eeExtension?.enabled) {
			const deviceLists = context.isInitial ? {
				changed: [] as string[],
				left: [] as string[]
			} : Encryption.listDeviceListChanges(userIdentifier, baseline);

			if (deviceLists.changed.length > 0 || deviceLists.left.length > 0) hasChanges = true;

			out[e2eeExtension.requestKey] = {
				device_lists: deviceLists,
				device_one_time_keys_count: Encryption.countOneTimeKeys(userIdentifier, context.deviceIdentifier),
				device_unused_fallback_key_types: Encryption.unusedFallbackKeyTypes(userIdentifier, context.deviceIdentifier)
			};
		}

		const toDeviceExtension = parsed.extensions.get("to_device");

		if (toDeviceExtension?.enabled) {
			const since = toDeviceExtension.sinceStream;
			const limit = toDeviceExtension.limit ?? configuration.sync.slidingSync.defaultToDeviceLimit;

			if (since !== undefined) {
				database.connection.prepare(`
					DELETE FROM to_device
					WHERE user_identifier = ? AND device_identifier = ? AND stream_ordering <= ?
				`).run(userIdentifier, context.deviceIdentifier, since);
			}

			const rows = database.connection.prepare(`
				SELECT stream_ordering, type, sender, content
				FROM to_device
				WHERE user_identifier = ? AND device_identifier = ? AND stream_ordering > ?
				ORDER BY stream_ordering
				LIMIT ?
			`).all(userIdentifier, context.deviceIdentifier, since ?? -1, limit) as unknown as Array<{
				stream_ordering: number;
				type: string;
				sender: string;
				content: string;
			}>;

			if (rows.length > 0) hasChanges = true;

			out[toDeviceExtension.requestKey] = {
				next_batch: String(rows[rows.length - 1]?.stream_ordering ?? since ?? 0),
				messages: rows.map((row) => ({
					type: row.type,
					sender: row.sender,
					content: parseStoredJsonObject(row.content)
				}))
			};
		}

		const receiptsExtension = parsed.extensions.get("receipts");

		if (receiptsExtension?.enabled) {
			const rooms: Record<string, unknown> = {};
			const receiptsFirst = firstEnabled("receipts");

			for (const candidate of candidateByRoom.values()) {
				if (candidate.membership !== "join") continue;
				if (!inScope(receiptsExtension, candidate.roomIdentifier)) continue;

				const sent = sentInfo.get(candidate.roomIdentifier);
				const acked = ackedRooms.get(candidate.roomIdentifier);
				const initialReceipts = context.isInitial || receiptsFirst || acked?.sent !== true || sent?.initial === true || sent?.expandedTimeline === true;
				const content: Record<string, Record<string, Record<string, { ts: number }>>> = {};
				const addReceipt = (eventIdentifier: string, receiptType: string, receiptUser: string, ts: number): void => {
					const eventContent = content[eventIdentifier] ?? {};
					const typeContent = eventContent[receiptType] ?? {};

					typeContent[receiptUser] = {
						ts
					};
					eventContent[receiptType] = typeContent;
					content[eventIdentifier] = eventContent;
				};

				if (initialReceipts) {
					for (const row of database.connection.prepare(`
						SELECT r.event_identifier AS event_identifier, r.receipt_type AS receipt_type, r.user_identifier AS user_identifier, e.origin_server_ts AS origin_server_ts
						FROM receipts r
						JOIN events e ON e.event_identifier = r.event_identifier
						WHERE r.room_identifier = ? AND r.user_identifier = ?
					`).all(candidate.roomIdentifier, userIdentifier) as unknown as Array<{ event_identifier: string; receipt_type: string; user_identifier: string; origin_server_ts: number }>) {
						addReceipt(row.event_identifier, row.receipt_type, row.user_identifier, Number(row.origin_server_ts));
					}

					const timelineIds = sent?.timelineEvents.map((event) => event.eventIdentifier) ?? [];

					if (timelineIds.length > 0) {
						const placeholders = timelineIds.map(() => "?").join(", ");

						for (const row of database.connection.prepare(`
							SELECT r.event_identifier AS event_identifier, r.receipt_type AS receipt_type, r.user_identifier AS user_identifier, e.origin_server_ts AS origin_server_ts
							FROM receipts r
							JOIN events e ON e.event_identifier = r.event_identifier
							WHERE r.room_identifier = ? AND r.event_identifier IN (${placeholders})
								AND (r.receipt_type = 'm.read' OR r.user_identifier = ?)
						`).all(candidate.roomIdentifier, ...timelineIds, userIdentifier) as unknown as Array<{ event_identifier: string; receipt_type: string; user_identifier: string; origin_server_ts: number }>) {
							addReceipt(row.event_identifier, row.receipt_type, row.user_identifier, Number(row.origin_server_ts));
						}
					}
				}

				let deltaCount = 0;

				if (baseline !== undefined) {
					const delta = Receipt.list(candidate.roomIdentifier, baseline, until, userIdentifier);

					deltaCount = delta.length;

					for (const receipt of delta) addReceipt(receipt.event_identifier, receipt.receipt_type, receipt.user_identifier, receipt.origin_server_ts);
				}

				if (deltaCount > 0) hasChanges = true;
				if (Object.keys(content).length > 0) rooms[candidate.roomIdentifier] = content;
			}

			if (Object.keys(rooms).length > 0) out[receiptsExtension.requestKey] = {
				rooms
			};
		}

		const typingExtension = parsed.extensions.get("typing");

		if (typingExtension?.enabled) {
			const rooms: Record<string, unknown> = {};
			const typingFirst = firstEnabled("typing");

			for (const candidate of candidateByRoom.values()) {
				if (candidate.membership !== "join") continue;
				if (!inScope(typingExtension, candidate.roomIdentifier)) continue;

				const users = typing.getUsers(candidate.roomIdentifier);
				const typingStream = typing.getStreamOrdering(candidate.roomIdentifier);
				const changed = baseline !== undefined && typingStream > baseline;
				const sent = sentInfo.get(candidate.roomIdentifier);
				const sendInitial = context.isInitial || typingFirst || sent?.initial === true;

				if (!changed && !(sendInitial && users.length > 0)) continue;

				rooms[candidate.roomIdentifier] = {
					user_ids: users
				};

				if (changed || typingFirst) hasChanges = true;
			}

			if (Object.keys(rooms).length > 0) out[typingExtension.requestKey] = {
				rooms
			};
		}

		return {
			out,
			hasChanges
		};
	};
};
