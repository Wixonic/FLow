import { ErrorCode } from "../../shared/error.ts";
import { logger, type Logger } from "../../shared/logger.ts";

import { configuration } from "../config.ts";
import { database } from "../lib/database.ts";
import { Federation } from "../lib/federation.ts";
import { FederationOutbox, type FederationOutboxRow } from "../lib/federation-outbox.ts";
import { Identifiers } from "../lib/identifiers.ts";
import { readLimitedText } from "../lib/json.ts";
import { ErrorResponse, type RouteParameters } from "../lib/route.ts";
import { Signing } from "../lib/signing.ts";
import { stream } from "../lib/stream.ts";

import { Encryption } from "./encryption.ts";
import { Event } from "./event.ts";
import { Media } from "./media.ts";
import { Presence } from "./presence.ts";
import { Receipt } from "./receipt.ts";
import { Room } from "./room.ts";
import { typing } from "./typing.ts";
import { User } from "./user.ts";

import type { HomeserverRequest } from "../lib/request.ts";

interface AuthenticatedRequest {
	origin: string;
	body: Record<string, unknown>;
};

interface FederationTransactionBody {
	origin?: unknown;
	origin_server_ts?: unknown;
	pdus?: unknown;
	edus?: unknown;
};

interface FederationEdu {
	edu_type?: unknown;
	content?: unknown;
};

const federationLogger = logger.clone("[Federation]");

export class FederationHandlers {
	private static readonly recentToDeviceMessages = new Map<string, number>();

	static handleVersion(): Response {
		return Response.json({
			server: {
				name: configuration.server.name,
				version: "FLow"
			}
		});
	};

	static handleServerKeys(): Response {
		return Response.json(Signing.serverKeysResponse());
	};

	static async handleKeyQuery(logger: Logger, server: unknown, request: HomeserverRequest): Promise<Response> {
		const text = await readLimitedText(request, configuration.request.maximumBodyBytes);
		let body: Record<string, unknown> = {};

		if (text.trim() !== "") {
			try {
				const parsed: unknown = JSON.parse(text);

				if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
			} catch (error) {
				throw new ErrorResponse("The request body is not valid JSON.", {
					errcode: ErrorCode.NotJson,
					cause: error
				});
			}
		}

		const requested = body.server_keys;

		if (typeof requested !== "object" || requested === null || Array.isArray(requested)) throw new ErrorResponse("The server_keys field must be a JSON object.", {
			errcode: ErrorCode.BadJson
		});

		const requestedKeys = (requested as Record<string, unknown>)[configuration.server.name];

		if (typeof requestedKeys !== "object" || requestedKeys === null || Array.isArray(requestedKeys)) return Response.json({
			server_keys: []
		});

		const key = Signing.currentKey();
		const keyIdentifiers = Object.keys(requestedKeys as Record<string, unknown>);

		if (keyIdentifiers.length > 0 && !keyIdentifiers.includes(key.key_identifier)) return Response.json({
			server_keys: []
		});

		return Response.json({
			server_keys: [Signing.serverKeysResponse()]
		});
	};

	static async handleDirectoryQuery(logger: Logger, server: unknown, request: HomeserverRequest): Promise<Response> {
		await FederationHandlers.authenticate(request);

		const roomAlias = new URL(request.url).searchParams.get("room_alias");

		if (roomAlias === null) throw new ErrorResponse("Missing room_alias.", {
			errcode: ErrorCode.InvalidParameter
		});

		const parsed = Identifiers.parseAlias(roomAlias);

		if (!parsed || !Identifiers.isLocalServer(parsed.serverName)) throw new ErrorResponse("Room alias not found.", {
			errcode: ErrorCode.NotFound
		});

		const room = Room.findByAlias(Identifiers.buildAlias(parsed.localpart, configuration.server.name));

		if (!room) throw new ErrorResponse("Room alias not found.", {
			errcode: ErrorCode.NotFound
		});

		return Response.json({
			room_id: room.roomIdentifier,
			servers: [configuration.server.name]
		});
	};

	static async handleProfileQuery(logger: Logger, server: unknown, request: HomeserverRequest): Promise<Response> {
		await FederationHandlers.authenticate(request);

		const userIdentifier = new URL(request.url).searchParams.get("user_id");

		if (userIdentifier === null) throw new ErrorResponse("Missing user_id.", {
			errcode: ErrorCode.InvalidParameter
		});

		const parsed = Identifiers.parseUserIdentifier(userIdentifier);

		if (!parsed || !Identifiers.isLocalServer(parsed.serverName)) throw new ErrorResponse("User not found.", {
			errcode: ErrorCode.NotFound
		});

		const user = User.resolve(userIdentifier);

		if (!user || user.isDeactivated) throw new ErrorResponse("User not found.", {
			errcode: ErrorCode.NotFound
		});

		return Response.json(user.toProfile());
	};

	static async handlePublicRooms(logger: Logger, server: unknown, request: HomeserverRequest): Promise<Response> {
		const { body } = await FederationHandlers.authenticate(request);
		const url = new URL(request.url);

		if (request.method === "GET") {
			const limit = FederationHandlers.readInteger(url.searchParams.get("limit"), configuration.directory.defaultLimit, 1, configuration.directory.maximumLimit);
			const since = url.searchParams.get("since") ?? undefined;

			return Response.json(Room.listPublic({
				limit,
				since
			}));
		}

		let limit: number = configuration.directory.defaultLimit;

		if (body.limit !== undefined) {
			if (typeof body.limit !== "number" || !Number.isSafeInteger(body.limit)) throw new ErrorResponse("The limit field must be an integer.", {
				errcode: ErrorCode.InvalidParameter
			});

			limit = Math.min(Math.max(body.limit, 1), configuration.directory.maximumLimit);
		}

		const since = typeof body.since === "string" ? body.since : undefined;
		let searchTerm: string | undefined;

		if (body.filter !== undefined && body.filter !== null) {
			const filter = FederationHandlers.requireObject(body.filter, "filter");

			if (typeof filter.generic_search_term === "string") searchTerm = filter.generic_search_term;
		}

		return Response.json(Room.listPublic({
			limit,
			since,
			searchTerm
		}));
	};

	static async handleTransaction(logger: Logger, server: unknown, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const { origin, body } = await FederationHandlers.authenticate(request);
		const transactionIdentifier = parameters.transactionIdentifier ?? "";

		if (transactionIdentifier === "" || transactionIdentifier.length > configuration.event.maximumTransactionIdentifierLength) throw new ErrorResponse("Invalid transaction identifier.", {
			errcode: ErrorCode.InvalidParameter
		});

		const transaction = body as FederationTransactionBody;

		if (typeof transaction.origin === "string" && Identifiers.normalizeServerName(transaction.origin) !== origin) throw new ErrorResponse("The transaction origin does not match the authenticated server.", {
			errcode: ErrorCode.Forbidden
		});

		// Reserve the transaction atomically before processing so concurrent
		// retries cannot apply the same PDUs/EDUs twice.
		const inserted = database.connection.prepare(`
			INSERT INTO federation_transactions (origin, transaction_identifier, received_at, response)
			VALUES (?, ?, ?, NULL)
			ON CONFLICT (origin, transaction_identifier) DO NOTHING
		`).run(origin, transactionIdentifier, Date.now());

		if (Number(inserted.changes) === 0) {
			const existing = database.connection.prepare(`
				SELECT response
				FROM federation_transactions
				WHERE origin = ? AND transaction_identifier = ?
			`).get(origin, transactionIdentifier) as unknown as { response: string | null } | undefined;

			if (existing && existing.response !== null) try {
				return Response.json(JSON.parse(existing.response));
			} catch {
				// Fall through to the empty response below.
			}

			return Response.json({
				pdus: {}
			});
		}

		const pdus = Federation.readPduArray(transaction.pdus);
		const edus = Array.isArray(transaction.edus) ? transaction.edus : [];
		const results: Record<string, Record<string, unknown>> = {};

		for (const pdu of pdus) {
			const eventIdentifier = typeof pdu.event_id === "string" ? pdu.event_id : undefined;

			try {
				const event = await Federation.ingestPdu(origin, pdu, eventIdentifier);

				results[event.eventIdentifier] = {};
			} catch (error) {
				const identifier = eventIdentifier ?? "unknown";

				results[identifier] = {
					errcode: error instanceof ErrorResponse ? error.errcode : ErrorCode.Unknown,
					error: error instanceof Error ? error.message : String(error)
				};

				federationLogger.debug(`Rejected PDU from "${origin}":`, error);
			}
		}

		for (const edu of edus) FederationHandlers.handleEdu(origin, edu);

		const response = {
			pdus: results
		};

		database.connection.prepare(`
			UPDATE federation_transactions
			SET response = ?
			WHERE origin = ? AND transaction_identifier = ?
		`).run(JSON.stringify(response), origin, transactionIdentifier);

		return Response.json(response);
	};

	static async handleState(logger: Logger, server: unknown, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const { origin } = await FederationHandlers.authenticate(request);
		const room = Room.require(parameters.roomIdentifier ?? "");

		FederationHandlers.requireServerInRoom(room, origin);

		const eventIdentifier = new URL(request.url).searchParams.get("event_id");

		if (eventIdentifier !== null) Event.require(room.roomIdentifier, eventIdentifier);

		return Response.json({
			auth_chain: FederationHandlers.authChain(room.roomIdentifier),
			pdus: Event.currentState(room.roomIdentifier).map((event) => event.toFederationEvent())
		});
	};

	static async handleStateIds(logger: Logger, server: unknown, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const { origin } = await FederationHandlers.authenticate(request);
		const room = Room.require(parameters.roomIdentifier ?? "");

		FederationHandlers.requireServerInRoom(room, origin);

		const eventIdentifier = new URL(request.url).searchParams.get("event_id");

		if (eventIdentifier !== null) Event.require(room.roomIdentifier, eventIdentifier);

		const authChain = FederationHandlers.authChain(room.roomIdentifier);

		return Response.json({
			auth_chain_ids: authChain.map((event) => event.event_id),
			pdu_ids: Event.currentState(room.roomIdentifier).map((event) => event.eventIdentifier)
		});
	};

	static async handleEvent(logger: Logger, server: unknown, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const { origin } = await FederationHandlers.authenticate(request);
		const event = Event.findAny(parameters.eventIdentifier ?? "");

		if (!event) throw new ErrorResponse("Event not found.", {
			errcode: ErrorCode.NotFound
		});

		const room = Room.require(event.roomIdentifier);

		FederationHandlers.requireServerInRoom(room, origin);

		return Response.json({
			origin: configuration.server.name,
			origin_server_ts: Date.now(),
			pdus: [event.toFederationEvent({
				includeEventIdentifier: true
			})]
		});
	};

	static async handleBackfill(logger: Logger, server: unknown, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const { origin } = await FederationHandlers.authenticate(request);
		const room = Room.require(parameters.roomIdentifier ?? "");

		FederationHandlers.requireServerInRoom(room, origin);

		const url = new URL(request.url);
		const from = url.searchParams.get("v");
		const limitText = url.searchParams.get("limit");
		const limit = limitText === null ? configuration.federation.maximumBackfillEvents : Math.max(1, Math.min(Number(limitText) || configuration.federation.maximumBackfillEvents, configuration.federation.maximumBackfillEvents));

		if (from === null) throw new ErrorResponse("Missing v parameter.", {
			errcode: ErrorCode.InvalidParameter
		});

		const event = Event.require(room.roomIdentifier, from);
		const visited = new Set<string>([event.eventIdentifier]);
		const queue = [...event.prevEvents];
		const collected: Event[] = [];

		// Walk the event DAG backwards from v over prev_events; stream ordering is
		// not guaranteed to follow the room's causal graph.
		while (queue.length > 0 && collected.length < limit) {
			const identifier = queue.shift();

			if (identifier === undefined || visited.has(identifier)) continue;

			visited.add(identifier);

			const ancestor = Event.find(room.roomIdentifier, identifier);

			if (!ancestor) continue;

			collected.push(ancestor);

			for (const parentIdentifier of ancestor.prevEvents) {
				if (!visited.has(parentIdentifier)) queue.push(parentIdentifier);
			}
		}

		const pdus = collected.map((item) => item.toFederationEvent({
			includeEventIdentifier: true
		}));

		return Response.json({
			origin: configuration.server.name,
			origin_server_ts: Date.now(),
			pdus
		});
	};

	static async handleGetMissingEvents(logger: Logger, server: unknown, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const { origin, body } = await FederationHandlers.authenticate(request);
		const room = Room.require(parameters.roomIdentifier ?? "");

		FederationHandlers.requireServerInRoom(room, origin);

		const earliestEvents = new Set(Federation.readStringArray(body.earliest_events));
		const latestEvents = Federation.readStringArray(body.latest_events);
		const limit = typeof body.limit === "number" && Number.isSafeInteger(body.limit) ? Math.max(1, Math.min(body.limit, configuration.federation.maximumMissingEvents)) : configuration.federation.maximumMissingEvents;
		const visited = new Set<string>(earliestEvents);
		const queue = [...latestEvents];
		const collected: Event[] = [];

		while (queue.length > 0 && collected.length < limit) {
			const identifier = queue.shift();

			if (identifier === undefined || visited.has(identifier)) continue;

			visited.add(identifier);

			const event = Event.find(room.roomIdentifier, identifier);

			if (!event) continue;

			if (!latestEvents.includes(identifier)) collected.push(event);

			for (const parentIdentifier of event.prevEvents) {
				if (!visited.has(parentIdentifier)) queue.push(parentIdentifier);
			}
		}

		collected.sort((left, right) => {
			if (left.depth !== right.depth) return left.depth - right.depth;

			return left.streamOrdering - right.streamOrdering;
		});

		return Response.json({
			events: collected.map((event) => event.toFederationEvent({
				includeEventIdentifier: true
			}))
		});
	};

	static async handleMakeJoin(logger: Logger, server: unknown, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const { origin } = await FederationHandlers.authenticate(request);
		const room = Room.require(parameters.roomIdentifier ?? "");
		const userIdentifier = parameters.userIdentifier ?? "";
		const parsedUser = Identifiers.parseUserIdentifier(userIdentifier);

		if (!parsedUser || parsedUser.serverName !== origin) throw new ErrorResponse("The user does not belong to the requesting server.", {
			errcode: ErrorCode.Forbidden
		});

		if (room.isRemote) throw new ErrorResponse("This room is not hosted here.", {
			errcode: ErrorCode.NotFound
		});

		if (!FederationOutbox.isDestinationAllowed(room.roomIdentifier, origin)) throw new ErrorResponse("The requesting server is not allowed by the room ACL.", {
			errcode: ErrorCode.Forbidden
		});

		const membership = Room.membership(room.roomIdentifier, userIdentifier);
		let joinAuthorisedVia: string | undefined;

		if (membership?.membership === "ban") throw new ErrorResponse("You are banned from this room.", {
			errcode: ErrorCode.Forbidden
		});

		if (membership?.membership !== "invite" && membership?.membership !== "join") {
			const state = Event.state(room.roomIdentifier);
			const joinRules = state.get(Event.stateIdentifier("m.room.join_rules", ""));
			const joinRule = joinRules?.content.join_rule;

			if (joinRule === "restricted") {
				joinAuthorisedVia = FederationHandlers.findAuthorisingUser(room);

				if (joinAuthorisedVia === undefined) throw new ErrorResponse("No local user can authorise this restricted join.", {
					errcode: ErrorCode.Forbidden
				});
			} else if (joinRule !== "public") throw new ErrorResponse("The room requires an invite.", {
				errcode: ErrorCode.Forbidden
			});
		}

		const latest = Event.getLatest(room.roomIdentifier);
		const state = Event.state(room.roomIdentifier);
		const authEvents = new Set<string>();
		const authTypes: Array<readonly [string, string]> = [
			["m.room.power_levels", ""],
			["m.room.join_rules", ""],
			["m.room.member", userIdentifier]
		];

		if (room.roomVersion !== "12") authTypes.unshift(["m.room.create", ""]);

		for (const [type, stateKey] of authTypes) {
			const event = state.get(Event.stateIdentifier(type, stateKey));

			if (event) authEvents.add(event.eventIdentifier);
		}

		if (joinAuthorisedVia !== undefined) {
			const authorisingMembership = state.get(Event.stateIdentifier("m.room.member", joinAuthorisedVia));

			if (authorisingMembership) authEvents.add(authorisingMembership.eventIdentifier);
		}

		const content: Record<string, unknown> = {
			membership: "join"
		};

		if (joinAuthorisedVia !== undefined) content.join_authorised_via_users_server = joinAuthorisedVia;

		const template: Record<string, unknown> = {
			room_id: room.roomIdentifier,
			type: "m.room.member",
			sender: userIdentifier,
			state_key: userIdentifier,
			content,
			origin_server_ts: Date.now(),
			depth: (latest?.depth ?? 0) + 1,
			prev_events: latest === undefined ? [] : [latest.eventIdentifier],
			auth_events: [...authEvents],
			unsigned: {},
			signatures: {}
		};

		return Response.json({
			room_version: room.roomVersion,
			event: template
		});
	};

	static async handleSendJoin(logger: Logger, server: unknown, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const { origin, body } = await FederationHandlers.authenticate(request);
		const room = Room.require(parameters.roomIdentifier ?? "");

		if (room.isRemote) throw new ErrorResponse("This room is not hosted here.", {
			errcode: ErrorCode.NotFound
		});

		if (!FederationOutbox.isDestinationAllowed(room.roomIdentifier, origin)) throw new ErrorResponse("The requesting server is not allowed by the room ACL.", {
			errcode: ErrorCode.Forbidden
		});

		if (body.room_id !== room.roomIdentifier) throw new ErrorResponse("The join event belongs to another room.", {
			errcode: ErrorCode.BadJson
		});

		const sender = typeof body.sender === "string" ? Identifiers.parseUserIdentifier(body.sender) : undefined;

		if (!sender || sender.serverName !== origin) throw new ErrorResponse("The join event belongs to another server.", {
			errcode: ErrorCode.Forbidden
		});

		if (body.type !== "m.room.member" || body.state_key !== body.sender) throw new ErrorResponse("The join event is invalid.", {
			errcode: ErrorCode.Forbidden
		});

		const content = body.content;

		if (typeof content !== "object" || content === null || Array.isArray(content) || (content as Record<string, unknown>).membership !== "join") throw new ErrorResponse("The join event is invalid.", {
			errcode: ErrorCode.Forbidden
		});

		const authorisingUser = (content as Record<string, unknown>).join_authorised_via_users_server;

		if (typeof authorisingUser === "string") {
			const parsedAuthorisingUser = Identifiers.parseUserIdentifier(authorisingUser);

			if (!parsedAuthorisingUser || !Identifiers.isLocalServer(parsedAuthorisingUser.serverName)) throw new ErrorResponse("The restricted join was not authorised by a local user.", {
				errcode: ErrorCode.Forbidden
			});

			if (!FederationHandlers.canAuthoriseRestrictedJoin(room, authorisingUser)) throw new ErrorResponse("The local user cannot authorise this restricted join.", {
				errcode: ErrorCode.Forbidden
			});

			// Restricted joins must carry the resident (authorising) server's signature.
			body.signatures = Event.sign(body, configuration.server.name, room.roomVersion);
		}

		await Federation.verifyEvent(body, parameters.eventIdentifier ?? undefined, room.roomVersion, room.roomIdentifier);

		// Per spec, the resident server counter-signs the accepted join event.
		if (typeof authorisingUser !== "string") body.signatures = Event.sign(body, configuration.server.name, room.roomVersion);

		// Matrix requires send_join's `state` to be the room state before the
		// join event itself, and `auth_chain` to cover both that state and the
		// join event's own auth_events.
		const stateBefore = Event.currentState(room.roomIdentifier);
		const authChain = FederationHandlers.authChain(
			room.roomIdentifier,
			[...stateBefore.flatMap((stateEvent) => stateEvent.authEvents), ...Federation.readStringArray(body.auth_events)]
		);

		const event = Event.ingest(body, {
			eventIdentifier: parameters.eventIdentifier,
			roomIdentifier: room.roomIdentifier,
			roomVersion: room.roomVersion,
			useAuthEvents: true,
			origin,
			relay: true
		});

		return Response.json({
			state: stateBefore.map((stateEvent) => stateEvent.toFederationEvent()),
			auth_chain: authChain,
			event: event.toFederationEvent({
				includeEventIdentifier: true
			})
		});
	};

	static async handleInvite(logger: Logger, server: unknown, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const { origin, body } = await FederationHandlers.authenticate(request);
		const event = body.event;

		if (typeof event !== "object" || event === null || Array.isArray(event)) throw new ErrorResponse("Missing invite event.", {
			errcode: ErrorCode.BadJson
		});

		const invite = event as Record<string, unknown>;
		const roomIdentifier = parameters.roomIdentifier ?? "";
		const eventIdentifier = parameters.eventIdentifier ?? undefined;
		const existingRoom = Room.find(roomIdentifier);
		const roomVersion = typeof body.room_version === "string" ? body.room_version : (existingRoom?.roomVersion ?? configuration.room.defaultVersion);

		if (!Event.isSupportedRoomVersion(roomVersion)) throw new ErrorResponse("Unsupported room version.", {
			errcode: ErrorCode.Forbidden
		});

		if (invite.room_id !== roomIdentifier) throw new ErrorResponse("The invite event belongs to another room.", {
			errcode: ErrorCode.BadJson
		});

		await Federation.verifyEvent(invite, eventIdentifier, roomVersion, roomIdentifier);

		const sender = typeof invite.sender === "string" ? Identifiers.parseUserIdentifier(invite.sender) : undefined;
		const target = typeof invite.state_key === "string" ? Identifiers.parseUserIdentifier(invite.state_key) : undefined;

		if (!sender || sender.serverName !== origin) throw new ErrorResponse("The invite event belongs to another server.", {
			errcode: ErrorCode.Forbidden
		});

		if (!target || !Identifiers.isLocalServer(target.serverName)) throw new ErrorResponse("The invite event targets another server.", {
			errcode: ErrorCode.Forbidden
		});

		if (invite.type !== "m.room.member") throw new ErrorResponse("The invite event is invalid.", {
			errcode: ErrorCode.Forbidden
		});

		const content = invite.content;

		if (typeof content !== "object" || content === null || Array.isArray(content) || (content as Record<string, unknown>).membership !== "invite") throw new ErrorResponse("The invite event is invalid.", {
			errcode: ErrorCode.Forbidden
		});

		if (existingRoom && !existingRoom.isRemote) throw new ErrorResponse("This room is hosted here and cannot be invited over federation.", {
			errcode: ErrorCode.Forbidden
		});

		const targetUser = User.resolve(invite.state_key as string);

		if (!targetUser || targetUser.isDeactivated) throw new ErrorResponse("User not found.", {
			errcode: ErrorCode.NotFound
		});

		if (!existingRoom) Room.createRemote(roomIdentifier, invite.sender as string, roomVersion, Date.now(), origin);

		const signedInvite: Record<string, unknown> = {
			...invite,
			signatures: Event.sign(invite, configuration.server.name, roomVersion)
		};

		const hasRoomCreate = Event.state(roomIdentifier).has(Event.stateIdentifier("m.room.create", ""));
		const hasMissingAuthEvents = () => Federation.readStringArray(signedInvite.auth_events).some((identifier) => !Event.find(roomIdentifier, identifier));

		if (hasRoomCreate && hasMissingAuthEvents()) {
			await Federation.repairMissingEvents(origin, roomIdentifier, signedInvite, roomVersion);
		}

		// Out-of-band invites lack the full DAG and peers may refuse to serve
		// missing auth_events once we have no joined member (e.g. a re-invite
		// after leaving), so defer auth checks in that case.
		const skipAuth = !hasRoomCreate || hasMissingAuthEvents();

		Event.ingest(signedInvite, {
			eventIdentifier,
			roomIdentifier,
			roomVersion,
			skipAuth,
			useAuthEvents: !skipAuth,
			relay: false,
			origin
		});

		const inviteRoomState = Federation.readPduArray(body.invite_room_state);

		if (inviteRoomState.length > 0) FederationOutbox.storeInviteState(roomIdentifier, invite.state_key as string, inviteRoomState);

		return Response.json({
			event: signedInvite
		});
	};

	static async handleKeysQuery(logger: Logger, server: unknown, request: HomeserverRequest): Promise<Response> {
		const { body } = await FederationHandlers.authenticate(request);
		const requested = FederationHandlers.requireObject(body.device_keys, "device_keys");

		return Response.json(Encryption.queryDeviceKeys(FederationHandlers.filterLocalUsers(requested)));
	};

	static async handleKeysClaim(logger: Logger, server: unknown, request: HomeserverRequest): Promise<Response> {
		const { body } = await FederationHandlers.authenticate(request);
		const requested = FederationHandlers.requireObject(body.one_time_keys, "one_time_keys");

		return Response.json(Encryption.claimOneTimeKeys(FederationHandlers.filterLocalUsers(requested)));
	};

	static async handleUserDevices(logger: Logger, server: unknown, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		await FederationHandlers.authenticate(request);

		const userIdentifier = parameters.userIdentifier ?? "";
		const parsed = Identifiers.parseUserIdentifier(userIdentifier);

		if (!parsed || !Identifiers.isLocalServer(parsed.serverName)) throw new ErrorResponse("User is not hosted on this homeserver.", {
			errcode: ErrorCode.BadJson
		});

		return Response.json(Encryption.queryUserDevices(userIdentifier));
	};

	static async handleHierarchy(logger: Logger, server: unknown, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const { origin } = await FederationHandlers.authenticate(request);

		const roomIdentifier = parameters.roomIdentifier ?? "";
		const suggestedOnly = new URL(request.url).searchParams.get("suggested_only") === "true";
		const hierarchy = Room.federationHierarchy(roomIdentifier, origin, suggestedOnly);

		if (!hierarchy) throw new ErrorResponse("Unknown room.", {
			errcode: ErrorCode.NotFound
		});

		return Response.json(hierarchy);
	};

	static async handleMediaDownload(logger: Logger, server: unknown, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		await FederationHandlers.authenticate(request);

		const media = Media.require(configuration.server.name, parameters.mediaIdentifier ?? "");

		return Media.response(media, request.headers.get("range"), parameters.fileName);
	};

	static async handleMediaThumbnail(logger: Logger, server: unknown, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		await FederationHandlers.authenticate(request);

		const media = Media.require(configuration.server.name, parameters.mediaIdentifier ?? "");
		const { width, height, method } = Media.parseThumbnailQuery(new URL(request.url));
		const thumbnail = await Media.thumbnail(media, width, height, method);

		if (!thumbnail) {
			if (Media.isImage(media) && !Media.isEncrypted(media)) return Media.response(media);

			throw new ErrorResponse("Thumbnail not found.", {
				errcode: ErrorCode.NotFound
			});
		}

		return Media.thumbnailResponse(thumbnail);
	};

	private static async authenticate(request: HomeserverRequest): Promise<AuthenticatedRequest> {
		const text = request.method === "GET" || request.method === "HEAD" ? undefined : await readLimitedText(request, configuration.request.maximumBodyBytes * 4, "Federation request body is too large.");

		const origin = await Federation.verifyRequest(request, text);

		let body: Record<string, unknown> = {};

		if (text !== undefined && text.trim() !== "") {
			const parsed: unknown = JSON.parse(text);

			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ErrorResponse("The request body must be a JSON object.", {
				errcode: ErrorCode.BadJson
			});

			body = parsed as Record<string, unknown>;
		}

		return {
			origin,
			body
		};
	};

	private static handleEdu(origin: string, rawEdu: unknown): void {
		if (typeof rawEdu !== "object" || rawEdu === null || Array.isArray(rawEdu)) return;

		const edu = rawEdu as FederationEdu;
		const content = edu.content;

		if (typeof edu.edu_type !== "string" || typeof content !== "object" || content === null || Array.isArray(content)) return;

		const record = content as Record<string, unknown>;

		try {
			switch (edu.edu_type) {
				case "m.typing": {
					const roomIdentifier = record.room_id;
					const userIdentifier = record.user_id;
					const isTyping = record.typing;

					if (typeof roomIdentifier !== "string" || typeof userIdentifier !== "string" || typeof isTyping !== "boolean") return;

					const parsed = Identifiers.parseUserIdentifier(userIdentifier);

					if (!parsed || parsed.serverName !== origin) return;

					const room = Room.find(roomIdentifier);

					if (!room || !FederationOutbox.isDestinationAllowed(roomIdentifier, origin)) return;
					if (Room.membership(roomIdentifier, userIdentifier)?.membership !== "join") return;

					typing.set(roomIdentifier, userIdentifier, isTyping);

					return;
				}

				case "m.receipt": {
					const applyReceipt = (roomIdentifier: string, userIdentifier: string, eventIdentifier: string, threadIdentifier: unknown): void => {
						const parsed = Identifiers.parseUserIdentifier(userIdentifier);

						if (!parsed || parsed.serverName !== origin) return;
						if (typeof threadIdentifier === "string" && threadIdentifier !== "main_room") return;
						if (!Event.find(roomIdentifier, eventIdentifier)) return;
						if (Room.membership(roomIdentifier, userIdentifier)?.membership !== "join") return;

						User.ensureRemote(userIdentifier);

						try {
							Receipt.set(roomIdentifier, userIdentifier, "m.read", eventIdentifier);
						} catch {
							// The event may have been redacted or removed since the receipt was sent.
						}
					};

					for (const [roomIdentifier, roomReceipts] of Object.entries(record)) {
						if (typeof roomReceipts !== "object" || roomReceipts === null || Array.isArray(roomReceipts)) continue;

						for (const [key, value] of Object.entries(roomReceipts as Record<string, unknown>)) {
							if (typeof value !== "object" || value === null || Array.isArray(value)) continue;

							// Current format: room -> receipt type -> user -> {event_ids, data}.
							// Only public read receipts travel over federation; private
							// receipts (and any unknown types) are dropped.
							if (key === "m.read" || key === "m.read.private") {
								if (key !== "m.read") continue;

								for (const [userIdentifier, receipt] of Object.entries(value as Record<string, unknown>)) {
									if (typeof receipt !== "object" || receipt === null || Array.isArray(receipt)) continue;

									const receiptRecord = receipt as Record<string, unknown>;
									const eventIdentifiers = receiptRecord.event_ids;
									const data = typeof receiptRecord.data === "object" && receiptRecord.data !== null && !Array.isArray(receiptRecord.data)
										? receiptRecord.data as Record<string, unknown>
										: {};

									if (!Array.isArray(eventIdentifiers)) continue;

									for (const eventIdentifier of eventIdentifiers) {
										if (typeof eventIdentifier === "string") applyReceipt(roomIdentifier, userIdentifier, eventIdentifier, data.thread_id);
									}
								}

								continue;
							}

							// Legacy format: room -> event -> receipt type -> user -> {ts}.
							for (const [receiptType, users] of Object.entries(value as Record<string, unknown>)) {
								if (receiptType !== "m.read") continue;
								if (typeof users !== "object" || users === null || Array.isArray(users)) continue;

								for (const [userIdentifier, receiptContent] of Object.entries(users as Record<string, unknown>)) {
									const threadIdentifier = typeof receiptContent === "object" && receiptContent !== null && !Array.isArray(receiptContent)
										? (receiptContent as Record<string, unknown>).thread_id
										: undefined;

									applyReceipt(roomIdentifier, userIdentifier, key, threadIdentifier);
								}
							}
						}
					}

					return;
				}

				case "m.direct_to_device": {
					const sender = record.sender;
					const eventType = record.type;
					const messages = record.messages;

					if (typeof sender !== "string" || typeof eventType !== "string" || eventType === "") return;
					if (typeof messages !== "object" || messages === null || Array.isArray(messages)) return;

					const parsed = Identifiers.parseUserIdentifier(sender);

					if (!parsed || parsed.serverName !== origin) return;

					const messageIdentifier = record.message_id;

					if (messageIdentifier !== undefined && typeof messageIdentifier !== "string") return;

					if (messageIdentifier !== undefined) {
						const dedupeKey = `${origin}:${messageIdentifier}`;
						const now = Date.now();

						if (FederationHandlers.recentToDeviceMessages.has(dedupeKey)) return;

						FederationHandlers.recentToDeviceMessages.set(dedupeKey, now);

						if (FederationHandlers.recentToDeviceMessages.size > 4096) for (const [key, timestamp] of FederationHandlers.recentToDeviceMessages) {
							if (now - timestamp > 24 * 60 * 60_000 || FederationHandlers.recentToDeviceMessages.size > 4096) FederationHandlers.recentToDeviceMessages.delete(key);
							else break;
						}
					}

					Encryption.queueToDeviceFromRemote(sender, eventType, FederationHandlers.filterLocalUsers(messages as Record<string, unknown>));

					return;
				}

				case "m.presence": {
					Presence.handleEdu(origin, record);

					return;
				}

				case "m.device_list_update": {
					const userIdentifier = record.user_id;

					if (typeof userIdentifier !== "string") return;

					const parsed = Identifiers.parseUserIdentifier(userIdentifier);

					if (!parsed || parsed.serverName !== origin) return;

					User.ensureRemote(userIdentifier);

					const deviceIdentifier = typeof record.device_id === "string" ? record.device_id : undefined;
					const deleted = record.deleted === true;
					const keys = record.keys;

					if (deviceIdentifier !== undefined && deleted) {
						Encryption.deleteRemoteDeviceKeys(userIdentifier, deviceIdentifier);

						return;
					}

					if (deviceIdentifier !== undefined && typeof keys === "object" && keys !== null && !Array.isArray(keys)) {
						Encryption.storeRemoteDeviceKeys(userIdentifier, deviceIdentifier, keys as Record<string, unknown>);

						return;
					}

					database.connection.prepare("INSERT INTO device_list_changes (user_identifier, stream_ordering) VALUES (?, ?)").run(userIdentifier, stream.next());

					return;
				}

				default:
					return;
			}
		} catch (error) {
			federationLogger.debug(`Could not apply "${edu.edu_type}" EDU from "${origin}":`, error);
		}
	};

	private static restrictedAllowedRoomIdentifiers(room: Room): string[] {
		const state = Event.state(room.roomIdentifier);
		const joinRules = state.get(Event.stateIdentifier("m.room.join_rules", ""));
		const allow = joinRules?.content.allow;

		if (!Array.isArray(allow)) return [];

		const identifiers: string[] = [];

		for (const entry of allow) {
			if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;

			const record = entry as Record<string, unknown>;

			if (record.type === "m.room_membership" && typeof record.room_id === "string") identifiers.push(record.room_id);
		}

		return identifiers;
	};

	private static findAuthorisingUser(room: Room): string | undefined {
		const state = Event.state(room.roomIdentifier);
		const powerLevels = Event.getPowerLevels(state, room.creator);
		const allowedRooms = FederationHandlers.restrictedAllowedRoomIdentifiers(room);

		for (const memberEvent of Room.members(room.roomIdentifier, "join")) {
			const candidate = memberEvent.stateKey;

			if (candidate === null) continue;

			const parsed = Identifiers.parseUserIdentifier(candidate);

			if (!parsed || !Identifiers.isLocalServer(parsed.serverName)) continue;
			if (Event.powerLevelOf(powerLevels, candidate) < powerLevels.invite) continue;
			if (!allowedRooms.some((allowedRoomIdentifier) => {
				const membership = Room.membership(allowedRoomIdentifier, candidate)?.membership;

				return membership === "join" || membership === "invite";
			})) continue;

			return candidate;
		}

		return undefined;
	};

	private static canAuthoriseRestrictedJoin(room: Room, authorisingUser: string): boolean {
		const parsed = Identifiers.parseUserIdentifier(authorisingUser);

		if (!parsed || !Identifiers.isLocalServer(parsed.serverName)) return false;
		if (Room.membership(room.roomIdentifier, authorisingUser)?.membership !== "join") return false;

		const state = Event.state(room.roomIdentifier);
		const powerLevels = Event.getPowerLevels(state, room.creator);

		if (Event.powerLevelOf(powerLevels, authorisingUser) < powerLevels.invite) return false;

		return FederationHandlers.restrictedAllowedRoomIdentifiers(room).some((allowedRoomIdentifier) => {
			const membership = Room.membership(allowedRoomIdentifier, authorisingUser)?.membership;

			return membership === "join" || membership === "invite";
		});
	};

	private static requireServerInRoom(room: Room, serverName: string): void {
		if (!FederationOutbox.isDestinationAllowed(room.roomIdentifier, serverName)) throw new ErrorResponse("The requesting server is not allowed by the room ACL.", {
			errcode: ErrorCode.Forbidden
		});

		const row = database.connection.prepare(`
			SELECT 1 AS found
			FROM room_members m
			JOIN users u ON u.user_identifier = m.user_identifier
			WHERE m.room_identifier = ? AND m.membership = 'join' AND u.server_name = ?
			LIMIT 1
		`).get(room.roomIdentifier, Identifiers.normalizeServerName(serverName)) as unknown as { found: number } | undefined;

		if (!row) throw new ErrorResponse("The requesting server is not in this room.", {
			errcode: ErrorCode.Forbidden
		});
	};

	private static authChain(roomIdentifier: string, initialEventIdentifiers?: readonly string[]): Array<Record<string, unknown>> {
		const seen = new Set<string>();
		const events: Array<Record<string, unknown>> = [];
		const queue = initialEventIdentifiers === undefined
			? Event.currentState(roomIdentifier).flatMap((event) => event.authEvents)
			: [...initialEventIdentifiers];

		while (queue.length > 0) {
			const identifier = queue.shift();

			if (identifier === undefined || seen.has(identifier)) continue;

			seen.add(identifier);

			const event = Event.find(roomIdentifier, identifier);

			if (!event) continue;

			events.push(event.toFederationEvent({
				includeEventIdentifier: true
			}));

			queue.push(...event.authEvents);
		}

		return events;
	};

	private static filterLocalUsers(requested: Record<string, unknown>): Record<string, unknown> {
		const filtered: Record<string, unknown> = {};

		for (const [userIdentifier, value] of Object.entries(requested)) {
			const parsed = Identifiers.parseUserIdentifier(userIdentifier);

			if (!parsed || !Identifiers.isLocalServer(parsed.serverName)) continue;

			filtered[userIdentifier] = value;
		}

		return filtered;
	};

	private static requireObject(value: unknown, name: string): Record<string, unknown> {
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ErrorResponse(`The ${name} field must be a JSON object.`, {
			errcode: ErrorCode.BadJson
		});

		return value as Record<string, unknown>;
	};

	private static readInteger(value: string | null, fallback: number, minimum: number, maximum: number): number {
		if (value === null) return fallback;

		const parsed = Number(value);

		if (!Number.isSafeInteger(parsed)) return fallback;

		return Math.min(Math.max(parsed, minimum), maximum);
	};
};

export class FederationOutboxWorker {
	private static running = false;
	private static timer: NodeJS.Timeout | undefined;
	private static task: Promise<void> | undefined;
	private static pendingTask: Promise<void> | undefined;

	static start(): void {
		if (FederationOutboxWorker.timer) return;

		const run = (): void => {
			if (FederationOutboxWorker.task) return;
			const task = FederationOutboxWorker.run();
			FederationOutboxWorker.task = task;
			void task.finally(() => {
				if (FederationOutboxWorker.task === task) FederationOutboxWorker.task = undefined;
			}).catch((error) => federationLogger.error("Federation outbox failed:", error));
		};

		FederationOutboxWorker.timer = setInterval(run, configuration.federation.outboxIntervalMilliseconds);
		FederationOutboxWorker.timer.unref();
		run();
	};

	static async stop(): Promise<void> {
		if (FederationOutboxWorker.timer) clearInterval(FederationOutboxWorker.timer);
		FederationOutboxWorker.timer = undefined;
		await FederationOutboxWorker.task;
		await FederationOutboxWorker.pendingTask;
	};

	static async run(): Promise<void> {
		if (!configuration.federation.enabled || FederationOutboxWorker.running) return;

		FederationOutboxWorker.running = true;

		try {
			const rows = FederationOutbox.pending(Date.now(), 200);
			const byDestination = new Map<string, FederationOutboxRow[]>();

			for (const row of rows) {
				const group = byDestination.get(row.destination) ?? [];

				group.push(row);
				byDestination.set(row.destination, group);
			}

			const deliveries = Array.from(byDestination.entries());
			const concurrency = 10;

			for (let index = 0; index < deliveries.length; index += concurrency) {
				await Promise.allSettled(
					deliveries.slice(index, index + concurrency).map(([destination, group]) => FederationOutboxWorker.deliver(destination, group))
				);
			}

		} catch (error) {
			federationLogger.error("Federation outbox failed:", error);
		} finally {
			FederationOutboxWorker.running = false;
		}

		// Pending inbound events are processed outside this lock (guarded by
		// Federation.pendingProcessing): a room stuck on missing ancestors
		// must not freeze outbound delivery for every other destination.
		if (!FederationOutboxWorker.pendingTask) {
			const task = Federation.processPendingEvents().then(() => undefined).catch((error: unknown) => federationLogger.error("Processing pending federation events failed:", error));
			FederationOutboxWorker.pendingTask = task;
			void task.finally(() => {
				if (FederationOutboxWorker.pendingTask === task) FederationOutboxWorker.pendingTask = undefined;
			});
		}
	};

	private static async deliver(destination: string, group: readonly FederationOutboxRow[]): Promise<void> {
		const pdus: Record<string, unknown>[] = [];
		const pduRows: FederationOutboxRow[] = [];
		const invites: Array<{ row: FederationOutboxRow; event: Event; roomVersion: string }> = [];

		for (const row of group) {
			if (!FederationOutbox.isDestinationAllowed(row.room_identifier, row.destination)) {
				FederationOutbox.markSent([row.outbox_identifier]);

				continue;
			}

			const event = Event.findAny(row.event_identifier);

			if (!event) {
				FederationOutbox.markSent([row.outbox_identifier]);

				continue;
			}

			if (row.kind === "invite") {
				const room = Room.find(row.room_identifier);

				if (!room) {
					FederationOutbox.markSent([row.outbox_identifier]);

					continue;
				}

				invites.push({
					row,
					event,
					roomVersion: room.roomVersion
				});

				continue;
			}

			pdus.push(event.toFederationEvent());
			pduRows.push(row);
		}

		if (pdus.length > 0) {
			const batch = pdus.slice(0, configuration.federation.maximumTransactionEvents);
			const batchRows = pduRows.slice(0, configuration.federation.maximumTransactionEvents);

			try {
				await Federation.sendTransaction(destination, batch, []);
				FederationOutbox.markSent(batchRows.map((row) => row.outbox_identifier));
			} catch (error) {
				const now = Date.now();

				for (const row of batchRows) FederationOutbox.markFailed(row, error, now);

				federationLogger.debug(`Could not deliver ${batchRows.length} PDU(s) to "${destination}":`, error);
			}
		}

		await Promise.allSettled(invites.map(async (invite) => {
			try {
				const normalizedDestination = Identifiers.normalizeServerName(destination);
				const signedInvite = await Federation.sendInvite(normalizedDestination, invite.roomVersion, invite.event.toFederationEvent(), Federation.inviteRoomState(invite.event.roomIdentifier), invite.event.roomIdentifier);

				if (signedInvite !== undefined) {
					const remoteSignatures = Signing.readSignatures(signedInvite)[normalizedDestination];

					if (remoteSignatures !== undefined) {
						const mergedSignatures = {
							...Signing.readSignatures(invite.event.toFederationEvent()),
							[normalizedDestination]: remoteSignatures
						};

						database.connection.prepare("UPDATE events SET signatures = ? WHERE event_identifier = ?")
							.run(JSON.stringify(mergedSignatures), invite.event.eventIdentifier);
					}

					FederationOutbox.enqueueRelay({
						roomIdentifier: invite.event.roomIdentifier,
						eventIdentifier: invite.event.eventIdentifier
					}, [configuration.server.name, normalizedDestination]);
				}

				FederationOutbox.markSent([invite.row.outbox_identifier]);
			} catch (error) {
				FederationOutbox.markFailed(invite.row, error, Date.now());

				federationLogger.debug(`Could not deliver an invite to "${destination}":`, error);
			}
		}));
	};
};
