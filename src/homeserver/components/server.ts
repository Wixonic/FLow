import { ErrorCode, HTTPCode } from "../../shared/error.ts";
import { Freezer } from "../../shared/freezer.ts";
import { logger, type Logger } from "../../shared/logger.ts";

import { configuration } from "../config.ts";
import homeserverPackage from "../package.json" with { type: "json" };
import { BaseComponent } from "../lib/base.ts";
import { database } from "../lib/database.ts";
import { Federation } from "../lib/federation.ts";
import { Identifiers } from "../lib/identifiers.ts";
import { parseStoredJsonObject, readJsonObject, readLimitedText } from "../lib/json.ts";
import { getDummyPasswordHash, hashPassword, verifyPassword } from "../lib/password.ts";
import { RateLimiter } from "../lib/rate-limit.ts";
import { HomeserverRequestAugmentation, type HomeserverRequest } from "../lib/request.ts";
import { roomQueue } from "../lib/room-queue.ts";
import { ErrorResponse, Route, RouteStatus, Router, type RouteParameters } from "../lib/route.ts";
import { stream } from "../lib/stream.ts";
import { Uia } from "../lib/uia.ts";

import { AccountData } from "./account-data.ts";
import { Client } from "./client.ts";
import { Device } from "./device.ts";
import { Encryption } from "./encryption.ts";
import { Event } from "./event.ts";
import { FederationHandlers } from "./federation.ts";
import { Filter } from "./filter.ts";
import { Media } from "./media.ts";
import { Moderation } from "./moderation.ts";
import { OAuth, OAuthError } from "./oauth.ts";
import { OPENID_TOKEN_TTL_MILLISECONDS, OpenIdToken } from "./openid.ts";
import { Presence } from "./presence.ts";
import { Receipt } from "./receipt.ts";
import { Room } from "./room.ts";
import { Rendezvous, type RendezvousChannel } from "./rendezvous.ts";
import { RoomAccountData } from "./room-account-data.ts";
import { SlidingSync } from "./sliding-sync.ts";
import { Synchronizer, type SyncFilterOptions } from "./synchronizer.ts";
import { Tag } from "./tag.ts";
import { Transaction } from "./transaction.ts";
import { typing } from "./typing.ts";
import { User } from "./user.ts";

export class Server extends BaseComponent {
	private static readonly routes: readonly Route[] = Freezer.deepFreeze([
		Route.get("/_matrix/client/versions", Server.handleVersions, false, false),
		Route.get("/_flow/v1/info", Server.handleFlowInfo, false, false),
		Route.get("/_matrix/client/v3/login", Server.handleLoginFlows, false, false),
		Route.post("/_matrix/client/v3/login", Server.handleLogin, true, false),
		Route.get("/_matrix/client/v3/register", Server.handleRegistrationFlows, true, false),
		Route.get("/_matrix/client/v3/register/available", Server.handleUsernameAvailability, true, false),
		Route.post("/_matrix/client/v3/register", Server.handleRegister, true, false),
		Route.get("/_matrix/client/v3/account/whoami", Server.handleWhoAmI),
		Route.post("/_matrix/client/v3/user/:userIdentifier/openid/request_token", Server.handleCreateOpenIdToken),
		Route.get("/_matrix/client/v3/presence/:userIdentifier/status", Server.handleGetPresence),
		Route.put("/_matrix/client/v3/presence/:userIdentifier/status", Server.handleSetPresence),
		Route.post("/_matrix/client/v3/account/password", Server.handleChangePassword),
		Route.post("/_matrix/client/v3/account/deactivate", Server.handleAccountDeactivation),
		Route.post("/_matrix/client/v3/logout", Server.handleLogout),
		Route.post("/_matrix/client/v3/logout/all", Server.handleLogoutAll),
		Route.get("/_matrix/client/v3/capabilities", Server.handleCapabilities),
		Route.get("/_matrix/client/v3/pushrules", Server.handlePushRules),
		Route.post("/_matrix/client/v3/user/:userIdentifier/filter", Server.handleCreateFilter),
		Route.get("/_matrix/client/v3/user/:userIdentifier/filter/:filterIdentifier", Server.handleGetFilter),
		Route.get("/_matrix/client/v3/sync", Server.handleSync),
		Route.post("/_matrix/client/v4/sync", Server.handleSlidingSync, false),
		Route.post("/_matrix/client/unstable/org.matrix.simplified_msc3575/sync", Server.handleUnstableSlidingSync, false),
		Route.get("/_matrix/client/v3/joined_rooms", Server.handleJoinedRooms),
		Route.get("/_matrix/client/v3/profile/:userIdentifier", Server.handleGetProfile, true, false),
		Route.get("/_matrix/client/v3/profile/:userIdentifier/displayname", Server.handleGetDisplayName, true, false),
		Route.put("/_matrix/client/v3/profile/:userIdentifier/displayname", Server.handleSetDisplayName),
		Route.get("/_matrix/client/v3/profile/:userIdentifier/avatar_url", Server.handleGetAvatarUrl, true, false),
		Route.put("/_matrix/client/v3/profile/:userIdentifier/avatar_url", Server.handleSetAvatarUrl),
		Route.get("/_matrix/client/v3/user/:userIdentifier/account_data/:type", Server.handleGetAccountData),
		Route.put("/_matrix/client/v3/user/:userIdentifier/account_data/:type", Server.handleSetAccountData),
		Route.get("/_matrix/client/v3/devices", Server.handleGetDevices),
		Route.post("/_matrix/client/v3/delete_devices", Server.handleDeleteDevices),
		Route.get("/_matrix/client/v3/devices/:deviceIdentifier", Server.handleGetDevice),
		Route.put("/_matrix/client/v3/devices/:deviceIdentifier", Server.handleUpdateDevice),
		Route.delete("/_matrix/client/v3/devices/:deviceIdentifier", Server.handleDeleteDevice),
		Route.get("/_matrix/client/v3/account/3pid", Server.handleGetThirdPartyIdentifiers),
		Route.get("/_matrix/client/v3/thirdparty/protocols", Server.handleThirdPartyProtocols),
		Route.get("/_matrix/client/v3/voip/turnServer", Server.handleTurnServer),
		Route.post("/_matrix/client/v3/keys/upload", Server.handleKeysUpload),
		Route.post("/_matrix/client/v3/keys/query", Server.handleKeysQuery),
		Route.post("/_matrix/client/v3/keys/claim", Server.handleKeysClaim),
		Route.put("/_matrix/client/v3/sendToDevice/:eventType/:transactionIdentifier", Server.handleSendToDevice),
		Route.post("/_matrix/client/v3/keys/device_signing/upload", Server.handleDeviceSigningUpload),
		Route.post("/_matrix/client/v3/keys/signatures/upload", Server.handleSignaturesUpload),
		Route.get("/_matrix/client/v3/room_keys/version", Server.handleGetRoomKeysVersion),
		Route.get("/_matrix/client/v3/room_keys/version/:version", Server.handleGetRoomKeysVersion),
		Route.post("/_matrix/client/v3/room_keys/version", Server.handleCreateRoomKeysVersion),
		Route.put("/_matrix/client/v3/room_keys/version/:version", Server.handleUpdateRoomKeysVersion),
		Route.delete("/_matrix/client/v3/room_keys/version/:version", Server.handleDeleteRoomKeysVersion),
		Route.put("/_matrix/client/v3/room_keys/keys", Server.handlePutRoomKeys),
		Route.get("/_matrix/client/v3/room_keys/keys", Server.handleGetRoomKeys),
		Route.delete("/_matrix/client/v3/room_keys/keys", Server.handleDeleteRoomKeys),
		Route.put("/_matrix/client/v3/room_keys/keys/:roomIdentifier", Server.handlePutRoomKeys),
		Route.get("/_matrix/client/v3/room_keys/keys/:roomIdentifier", Server.handleGetRoomKeys),
		Route.delete("/_matrix/client/v3/room_keys/keys/:roomIdentifier", Server.handleDeleteRoomKeys),
		Route.put("/_matrix/client/v3/room_keys/keys/:roomIdentifier/:sessionIdentifier", Server.handlePutRoomKeys),
		Route.get("/_matrix/client/v3/room_keys/keys/:roomIdentifier/:sessionIdentifier", Server.handleGetRoomKeys),
		Route.delete("/_matrix/client/v3/room_keys/keys/:roomIdentifier/:sessionIdentifier", Server.handleDeleteRoomKeys),
		Route.get("/_matrix/client/v1/auth_metadata", Server.handleAuthMetadata, true, false),
		Route.get("/.well-known/oauth-authorization-server", Server.handleAuthMetadata, true, false),
		Route.get("/.well-known/openid-configuration", Server.handleAuthMetadata, true, false),
		Route.post("/_matrix/client/v1/oauth2/register", Server.handleOauthRegister, true, false),
		Route.post("/_matrix/client/v1/oauth2/device_authorization", Server.handleDeviceAuthorization, true, false),
		Route.post("/_matrix/client/v1/oauth2/token", Server.handleOauthToken, true, false),
		Route.post("/_matrix/client/v1/oauth2/revoke", Server.handleOauthRevoke, true, false),
		Route.get("/_matrix/client/v1/oauth2/clients/:clientId", Server.handleOauthClientInformation, true, false),
		Route.get("/_matrix/client/v1/oauth2/device_authorization/info", Server.handleDeviceAuthorizationInformation),
		Route.post("/_matrix/client/v1/oauth2/device_authorization/approve", Server.handleApproveDeviceAuthorization),
		Route.post("/_matrix/client/v1/oauth2/device_authorization/deny", Server.handleDenyDeviceAuthorization),
		Route.post("/_matrix/client/v1/oauth2/authorize", Server.handleIssueAuthorizationCode),
		Route.post("/_matrix/client/unstable/org.matrix.msc4108/rendezvous", Server.handleRendezvousCreate, true, false),
		Route.put("/_matrix/client/unstable/org.matrix.msc4108/rendezvous/:channelIdentifier", Server.handleRendezvousWrite, true, false),
		Route.get("/_matrix/client/unstable/org.matrix.msc4108/rendezvous/:channelIdentifier", Server.handleRendezvousRead, false, false),
		Route.delete("/_matrix/client/unstable/org.matrix.msc4108/rendezvous/:channelIdentifier", Server.handleRendezvousDelete, true, false),

		Route.get("/_matrix/federation/v1/version", FederationHandlers.handleVersion, false, false),
		Route.get("/_matrix/key/v2/server", FederationHandlers.handleServerKeys, false, false),
		Route.get("/_matrix/key/v2/server/:keyIdentifier", FederationHandlers.handleServerKeys, false, false),
		Route.post("/_matrix/key/v2/query", FederationHandlers.handleKeyQuery, false, false),
		Route.get("/_matrix/federation/v1/query/directory", FederationHandlers.handleDirectoryQuery, true, false),
		Route.get("/_matrix/federation/v1/query/profile", FederationHandlers.handleProfileQuery, true, false),
		Route.get("/_matrix/federation/v1/openid/userinfo", Server.handleOpenIdUserInfo, false, false),
		Route.get("/_matrix/federation/v1/publicRooms", FederationHandlers.handlePublicRooms, true, false),
		Route.post("/_matrix/federation/v1/publicRooms", FederationHandlers.handlePublicRooms, true, false),
		Route.put("/_matrix/federation/v1/send/:transactionIdentifier", FederationHandlers.handleTransaction, true, false),
		Route.get("/_matrix/federation/v1/state/:roomIdentifier", FederationHandlers.handleState, true, false),
		Route.get("/_matrix/federation/v1/state_ids/:roomIdentifier", FederationHandlers.handleStateIds, true, false),
		Route.get("/_matrix/federation/v1/event/:eventIdentifier", FederationHandlers.handleEvent, true, false),
		Route.get("/_matrix/federation/v1/backfill/:roomIdentifier", FederationHandlers.handleBackfill, true, false),
		Route.post("/_matrix/federation/v1/get_missing_events/:roomIdentifier", FederationHandlers.handleGetMissingEvents, true, false),
		Route.get("/_matrix/federation/v1/make_join/:roomIdentifier/:userIdentifier", FederationHandlers.handleMakeJoin, true, false),
		Route.put("/_matrix/federation/v2/send_join/:roomIdentifier/:eventIdentifier", FederationHandlers.handleSendJoin, true, false),
		Route.put("/_matrix/federation/v2/invite/:roomIdentifier/:eventIdentifier", FederationHandlers.handleInvite, true, false),
		Route.post("/_matrix/federation/v1/user/keys/query", FederationHandlers.handleKeysQuery, true, false),
		Route.post("/_matrix/federation/v1/user/keys/claim", FederationHandlers.handleKeysClaim, true, false),
		Route.get("/_matrix/federation/v1/user/devices/:userIdentifier", FederationHandlers.handleUserDevices, true, false),
		Route.get("/_matrix/federation/v1/hierarchy/:roomIdentifier", FederationHandlers.handleHierarchy, true, false),
		Route.get("/_matrix/federation/unstable/org.matrix.msc2946/hierarchy/:roomIdentifier", FederationHandlers.handleHierarchy, true, false),
		Route.get("/_matrix/federation/v1/media/download/:mediaIdentifier", FederationHandlers.handleMediaDownload, true, false),
		Route.get("/_matrix/federation/v1/media/download/:mediaIdentifier/:fileName", FederationHandlers.handleMediaDownload, true, false),
		Route.get("/_matrix/federation/v1/media/thumbnail/:mediaIdentifier", FederationHandlers.handleMediaThumbnail, true, false),

		Route.post("/_matrix/media/v3/upload", Server.handleMediaUpload),
		Route.get("/_matrix/media/v3/config", Server.handleMediaConfig),
		Route.get("/_matrix/media/v3/download/:serverName/:mediaIdentifier", Server.handleMediaDownload, true, false),
		Route.get("/_matrix/media/v3/download/:serverName/:mediaIdentifier/:fileName", Server.handleMediaDownload, true, false),
		Route.get("/_matrix/media/v3/thumbnail/:serverName/:mediaIdentifier", Server.handleMediaThumbnail, true, false),
		Route.get("/_matrix/media/v3/preview_url", Server.handleMediaPreviewUrl),
		Route.get("/_matrix/client/v1/media/config", Server.handleMediaConfig),
		Route.get("/_matrix/client/v1/media/download/:serverName/:mediaIdentifier", Server.handleMediaDownload),
		Route.get("/_matrix/client/v1/media/download/:serverName/:mediaIdentifier/:fileName", Server.handleMediaDownload),
		Route.get("/_matrix/client/v1/media/thumbnail/:serverName/:mediaIdentifier", Server.handleMediaThumbnail),
		Route.get("/_matrix/client/v1/media/preview_url", Server.handleMediaPreviewUrl),

		Route.post("/_matrix/client/v3/createRoom", Server.handleCreateRoom),
		Route.get("/_matrix/client/v3/directory/room/:roomAlias", Server.handleGetRoomAlias, true, false),
		Route.put("/_matrix/client/v3/directory/room/:roomAlias", Server.handleSetRoomAlias),
		Route.delete("/_matrix/client/v3/directory/room/:roomAlias", Server.handleDeleteRoomAlias),
		Route.get("/_matrix/client/v3/directory/list/room/:roomIdentifier", Server.handleGetRoomDirectoryVisibility, true, false),
		Route.put("/_matrix/client/v3/directory/list/room/:roomIdentifier", Server.handleSetRoomDirectoryVisibility),
		Route.get("/_matrix/client/v3/publicRooms", Server.handlePublicRooms, true, false),
		Route.post("/_matrix/client/v3/publicRooms", Server.handleSearchPublicRooms),
		Route.get("/_matrix/client/v3/rooms/:roomIdentifier/aliases", Server.handleGetRoomAliases),
		Route.get("/_matrix/client/v1/rooms/:roomIdentifier/hierarchy", Server.handleHierarchy),
		Route.get("/_matrix/client/v3/rooms/:roomIdentifier/state", Server.handleGetRoomState),
		Route.get("/_matrix/client/v3/rooms/:roomIdentifier/state/:eventType", Server.handleGetRoomStateEvent),
		Route.get("/_matrix/client/v3/rooms/:roomIdentifier/state/:eventType/:stateKey", Server.handleGetRoomStateEvent),
		Route.put("/_matrix/client/v3/rooms/:roomIdentifier/state/:eventType", Server.handleSetRoomStateEvent),
		Route.put("/_matrix/client/v3/rooms/:roomIdentifier/state/:eventType/:stateKey", Server.handleSetRoomStateEvent),
		Route.get("/_matrix/client/v3/rooms/:roomIdentifier/members", Server.handleGetRoomMembers),
		Route.get("/_matrix/client/v3/rooms/:roomIdentifier/joined_members", Server.handleGetJoinedMembers),
		Route.post("/_matrix/client/v3/join/:roomIdentifierOrAlias", Server.handleJoinRoomByIdentifier),
		Route.post("/_matrix/client/v3/rooms/:roomIdentifier/join", Server.handleJoinRoom),
		Route.post("/_matrix/client/v3/rooms/:roomIdentifier/leave", Server.handleLeaveRoom),
		Route.post("/_matrix/client/v3/rooms/:roomIdentifier/forget", Server.handleForgetRoom),
		Route.post("/_matrix/client/v3/rooms/:roomIdentifier/invite", Server.handleInviteUser),
		Route.post("/_matrix/client/v3/rooms/:roomIdentifier/kick", Server.handleKickUser),
		Route.post("/_matrix/client/v3/rooms/:roomIdentifier/ban", Server.handleBanUser),
		Route.post("/_matrix/client/v3/rooms/:roomIdentifier/unban", Server.handleUnbanUser),
		Route.put("/_matrix/client/v3/rooms/:roomIdentifier/send/:eventType/:transactionIdentifier", Server.handleSendEvent),
		Route.put("/_matrix/client/v3/rooms/:roomIdentifier/redact/:eventIdentifier/:transactionIdentifier", Server.handleRedactEvent),
		Route.post("/_matrix/client/v3/rooms/:roomIdentifier/report/:eventIdentifier", Server.handleReportEvent),
		Route.get("/_flow/v1/rooms/:roomIdentifier/moderation", Server.handleGetModerationOverview),
		Route.get("/_flow/v1/rooms/:roomIdentifier/moderation/dossiers", Server.handleGetModerationDossiers),
		Route.get("/_flow/v1/rooms/:roomIdentifier/moderation/dossiers/:dossierIdentifier", Server.handleGetModerationDossier),
		Route.post("/_flow/v1/rooms/:roomIdentifier/moderation/dossiers/:dossierIdentifier/resolve", Server.handleResolveModerationDossier),
		Route.post("/_flow/v1/rooms/:roomIdentifier/moderation/dossiers/:dossierIdentifier/dismiss", Server.handleDismissModerationDossier),
		Route.post("/_flow/v1/rooms/:roomIdentifier/moderation/dossiers/:dossierIdentifier/reopen", Server.handleReopenModerationDossier),
		Route.post("/_flow/v1/rooms/:roomIdentifier/moderation/dossiers/:dossierIdentifier/notes", Server.handleAddModerationNote),
		Route.get("/_flow/v1/spaces/:spaceIdentifier/moderation", Server.handleGetSpaceModerationOverview),
		Route.get("/_flow/v1/spaces/:spaceIdentifier/moderation/dossiers", Server.handleGetSpaceModerationDossiers),
		Route.get("/_matrix/client/v3/rooms/:roomIdentifier/messages", Server.handleMessages),
		Route.get("/_matrix/client/v3/rooms/:roomIdentifier/context/:eventIdentifier", Server.handleContext),
		Route.get("/_matrix/client/v3/rooms/:roomIdentifier/event/:eventIdentifier", Server.handleGetEvent),
		Route.get("/_matrix/client/v3/rooms/:roomIdentifier/relations/:eventIdentifier", Server.handleRelations),
		Route.get("/_matrix/client/v3/rooms/:roomIdentifier/relations/:eventIdentifier/:relationType", Server.handleRelations),
		Route.get("/_matrix/client/v3/rooms/:roomIdentifier/relations/:eventIdentifier/:relationType/:eventType", Server.handleRelations),
		Route.put("/_matrix/client/v3/rooms/:roomIdentifier/typing/:userIdentifier", Server.handleTyping),
		Route.post("/_matrix/client/v3/rooms/:roomIdentifier/receipt/:receiptType/:eventIdentifier", Server.handleReceipt),
		Route.post("/_matrix/client/v3/rooms/:roomIdentifier/read_markers", Server.handleReadMarkers),
		Route.get("/_matrix/client/v3/user/:userIdentifier/rooms/:roomIdentifier/tags", Server.handleGetTags),
		Route.put("/_matrix/client/v3/user/:userIdentifier/rooms/:roomIdentifier/tags/:tag", Server.handleSetTag),
		Route.delete("/_matrix/client/v3/user/:userIdentifier/rooms/:roomIdentifier/tags/:tag", Server.handleDeleteTag),
		Route.get("/_matrix/client/v3/user/:userIdentifier/rooms/:roomIdentifier/account_data/:type", Server.handleGetRoomAccountData),
		Route.put("/_matrix/client/v3/user/:userIdentifier/rooms/:roomIdentifier/account_data/:type", Server.handleSetRoomAccountData),
		Route.post("/_matrix/client/v3/user_directory/search", Server.handleUserDirectorySearch)
	]);

	readonly versions = configuration.server.versions;

	readonly unstableFeatures = configuration.server.unstableFeatures;

	readonly roomVersions = configuration.room;

	readonly synchronizer = new Synchronizer();

	readonly slidingSync = new SlidingSync();

	private readonly router = new Router();

	private readonly sourceAddressRateLimiter = new RateLimiter(configuration.rateLimiting.sourceAddress);

	private readonly accountRateLimiter = new RateLimiter(configuration.rateLimiting.account);

	constructor(inheritedLogger?: Logger) {
		super(inheritedLogger ?? logger.clone("[Homeserver]"));

		for (const route of Server.routes) {
			if (this.router.add(route)) this.logger.debug(`Endpoint "${route.method} ${route.path}" added.`);
			else this.logger.warn(`Endpoint "${route.method} ${route.path}" overwritten.`);
		}

		this.logger.info("Ready.");
	};

	async handle(logger: Logger, rawRequest: Request): Promise<Response> {
		const request = HomeserverRequestAugmentation.augment(rawRequest);
		logger = logger.clone(`[Homeserver] [Request ${request.id}]`);

		const match = this.router.match(request.method, request.path);

		switch (match.status) {
			case RouteStatus.NotFound: {
				const message = `No handler found for "${request.method} ${request.path}".`;

				if (request.path.startsWith("/_synapse/")) logger.debug(message);
				else logger.warn(message);

				return new ErrorResponse(message, {
					errcode: ErrorCode.Unrecognized,
					status: HTTPCode.NotFound.Status
				}).toResponse();
			}

			case RouteStatus.MethodNotAllowed:
				logger.warn(`Method "${request.method}" not allowed for "${request.path}".`);
				return new ErrorResponse(`Method "${request.method}" not allowed for "${request.path}".`, {
					errcode: ErrorCode.Unrecognized,
					status: HTTPCode.MethodNotAllowed.Status
				}).toResponse();

			case RouteStatus.Matched:
				return this.handleRoute(logger, match.route, request, match.parameters);
		}
	};

	private static handleVersions(logger: Logger, server: Server): Response {
		return Response.json({
			unstable_features: server.unstableFeatures,
			versions: server.versions
		});
	};

	private static handleFlowInfo(): Response {
		return Response.json({
			flow: true,
			name: "FLow",
			version: homeserverPackage.version,
			api_version: "v1",
			server: configuration.server.name
		});
	};

	private static handleLoginFlows(): Response {
		return Response.json({
			flows: [
				{
					type: "m.login.password"
				}
			]
		});
	};

	private static async handleLogin(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const body = await readJsonObject(request);

		if (body.type !== "m.login.password") throw new ErrorResponse("Unsupported login type.", {
			errcode: ErrorCode.Forbidden
		});

		const userIdentifierValue = Server.readLoginIdentifier(body);
		const user = User.resolve(userIdentifierValue);
		const password = body.password;

		if (typeof password !== "string") throw new ErrorResponse("Missing password.", {
			errcode: ErrorCode.Forbidden
		});

		if (!user || user.isGhost || user.isDeactivated || user.passwordHash === null) {
			await verifyPassword(password, await getDummyPasswordHash());

			throw new ErrorResponse("Invalid username or password.", {
				errcode: ErrorCode.Forbidden
			});
		}

		if (!await verifyPassword(password, user.passwordHash)) throw new ErrorResponse("Invalid username or password.", {
			errcode: ErrorCode.Forbidden
		});

		return Server.createSessionResponse(user, body, logger);
	};

	private static createSessionResponse(user: User, body: Record<string, unknown>, logger: Logger): Response {
		const { deviceIdentifier, deviceDisplayName } = Server.readDeviceOptions(body);

		const credentials = Client.create({
			userIdentifier: user.userIdentifier,
			deviceIdentifier,
			deviceDisplayName
		}, logger);

		const previousPresence = Presence.get(user.userIdentifier);
		Presence.set(
			user.userIdentifier,
			"online",
			previousPresence?.status_msg ?? null,
			true,
			true,
			previousPresence?.flow_status ?? null,
			false
		);

		return Response.json({
			user_id: user.userIdentifier,
			access_token: credentials.accessToken,
			device_id: credentials.client.deviceIdentifier
		});
	};

	private static readDeviceOptions(body: Record<string, unknown>): {
		deviceIdentifier: string | undefined;
		deviceDisplayName: string | null | undefined;
	} {
		let deviceIdentifier: string | undefined;

		if (body.device_id !== undefined && body.device_id !== null) {
			if (typeof body.device_id !== "string") throw new ErrorResponse("Invalid device identifier.", {
				errcode: ErrorCode.InvalidParameter
			});

			deviceIdentifier = Device.validateIdentifier(body.device_id);
		}

		let deviceDisplayName: string | null | undefined;

		if (body.initial_device_display_name !== undefined) {
			if (typeof body.initial_device_display_name !== "string") throw new ErrorResponse("Invalid device display name.", {
				errcode: ErrorCode.InvalidParameter
			});

			if (body.initial_device_display_name.length > configuration.profile.maximumDisplayNameLength) throw new ErrorResponse("The device display name is too long.", {
				errcode: ErrorCode.InvalidParameter
			});

			deviceDisplayName = body.initial_device_display_name;
		}

		return {
			deviceIdentifier,
			deviceDisplayName
		};
	};

	private static readLoginIdentifier(body: Record<string, unknown>): string {
		const identifier = body.identifier;

		if (identifier !== undefined) {
			if (typeof identifier !== "object" || identifier === null || Array.isArray(identifier)) throw new ErrorResponse("Invalid identifier.", {
				errcode: ErrorCode.BadJson
			});

			const identifierRecord = identifier as Record<string, unknown>;

			if (identifierRecord.type !== "m.id.user") throw new ErrorResponse("Unsupported identifier type.", {
				errcode: ErrorCode.Forbidden
			});

			if (typeof identifierRecord.user !== "string") throw new ErrorResponse("Missing user identifier.", {
				errcode: ErrorCode.BadJson
			});

			return identifierRecord.user;
		}

		if (typeof body.user === "string") return body.user;

		throw new ErrorResponse("Missing user identifier.", {
			errcode: ErrorCode.BadJson
		});
	};

	private static handleRegistrationFlows(): Response {
		if (!configuration.registration.enabled) throw new ErrorResponse("Registration is disabled on this homeserver.", {
			errcode: ErrorCode.Forbidden
		});

		return Response.json({
			flows: [
				{
					stages: ["m.login.dummy"]
				}
			]
		});
	};

	private static handleUsernameAvailability(logger: Logger, server: Server, request: HomeserverRequest): Response {
		if (!configuration.registration.enabled) throw new ErrorResponse("Registration is disabled on this homeserver.", {
			errcode: ErrorCode.Forbidden
		});

		const localpart = User.validateLocalpart(new URL(request.url).searchParams.get("username") ?? undefined);

		if (User.findByLocalpart(localpart)) throw new ErrorResponse("This username is already in use.", {
			errcode: ErrorCode.UserInUse
		});

		return Response.json({
			available: true
		});
	};

	private static async handleRegister(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		if (!configuration.registration.enabled) throw new ErrorResponse("Registration is disabled on this homeserver.", {
			errcode: ErrorCode.Forbidden
		});

		// Some clients probe account creation with an empty body to discover the
		// UIA flows, so an empty body must not be treated as a malformed request.
		const body = await readJsonObject(request, true);

		// Used by clients to check whether a username can be registered without
		// actually creating the account.
		if (body.dry_run === true) {
			const localpart = User.validateLocalpart(body.username);

			if (User.findByLocalpart(localpart)) throw new ErrorResponse("This username is already in use.", {
				errcode: ErrorCode.UserInUse
			});

			return Response.json({});
		}

		// Authentication is checked before the registration parameters: clients
		// first need the 401 challenge to know which flow to complete.
		Uia.authenticate(body, ["m.login.dummy"]);

		const username = body.username;

		if (typeof username !== "string") throw new ErrorResponse("Missing username.", {
			errcode: ErrorCode.BadJson
		});

		const localpart = User.validateLocalpart(username);

		if (User.findByLocalpart(localpart)) throw new ErrorResponse("This username is already in use.", {
			errcode: ErrorCode.UserInUse
		});

		const password = body.password;

		if (typeof password !== "string") throw new ErrorResponse("Missing password.", {
			errcode: ErrorCode.BadJson
		});

		User.validatePassword(password);

		const user = User.create({
			localpart,
			passwordHash: await hashPassword(password)
		});

		if (body.inhibit_login === true) return Response.json({
			user_id: user.userIdentifier
		});

		return Server.createSessionResponse(user, body, logger);
	};

	private static async verifyAccountPassword(auth: Record<string, unknown>, client: Client): Promise<void> {
		const stages = ["m.login.password"] as const;
		const password = auth.password;

		if (typeof password !== "string") throw Uia.reject(auth, stages, "Missing password.");

		const userIdentifier = Server.readLoginIdentifier(auth);
		const user = User.resolve(userIdentifier);

		if (!user || user.userIdentifier !== client.userIdentifier || user.isGhost || user.isDeactivated || user.passwordHash === null) {
			await verifyPassword(password, await getDummyPasswordHash());

			throw Uia.reject(auth, stages, "Invalid password.");
		}

		if (!await verifyPassword(password, user.passwordHash)) throw Uia.reject(auth, stages, "Invalid password.");
	};

	private static async handleChangePassword(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);
		const body = await readJsonObject(request);
		const auth = Uia.authenticate(body, ["m.login.password"]);
		const newPassword = User.validatePassword(body.new_password);

		if (body.logout_devices !== undefined && typeof body.logout_devices !== "boolean") throw new ErrorResponse("The logout_devices field must be a boolean.", {
			errcode: ErrorCode.InvalidParameter
		});

		await Server.verifyAccountPassword(auth, client);
		Uia.complete(auth);

		User.updatePassword(client.userIdentifier, await hashPassword(newPassword));

		// Spec: other devices are logged out (tokens revoked and devices deleted) unless the client opts out with logout_devices: false.
		if (body.logout_devices !== false) {
			Server.revokeDevices(
				client.userIdentifier,
				Device.list(client.userIdentifier).map((device) => device.deviceIdentifier).filter((deviceIdentifier) => deviceIdentifier !== client.deviceIdentifier)
			);
		}

		return Response.json({});
	};

	private static async handleAccountDeactivation(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);
		const body = await readJsonObject(request, true);
		const auth = Uia.authenticate(body, ["m.login.password"]);

		await Server.verifyAccountPassword(auth, client);
		Uia.complete(auth);

		Presence.set(client.userIdentifier, "offline", null, false);
		User.deactivate(client.userIdentifier);
		Server.revokeDevices(client.userIdentifier, Device.list(client.userIdentifier).map((device) => device.deviceIdentifier));

		return Response.json({
			id_server_unbind_result: "no-support"
		});
	};

	private static handleWhoAmI(logger: Logger, server: Server, request: HomeserverRequest): Response {
		const client = Client.require(request);

		return Response.json({
			user_id: client.userIdentifier,
			device_id: client.deviceIdentifier,
			is_guest: false
		});
	};

	private static handleGetPresence(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		Client.require(request);

		const user = User.resolve(parameters.userIdentifier ?? "");

		if (!user) throw new ErrorResponse("User not found.", {
			errcode: ErrorCode.NotFound
		});

		return Response.json(Presence.status(user.userIdentifier));
	};

	private static async handleSetPresence(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);

		Server.requireOwnUser(client, parameters.userIdentifier ?? "");

		const body = await readJsonObject(request);
		const presence = Presence.validateState(body.presence);
		const statusMessage = body.status_msg === undefined || body.status_msg === null
			? null
			: typeof body.status_msg === "string"
				? body.status_msg.slice(0, 255)
				: undefined;

		if (statusMessage === undefined) throw new ErrorResponse("The status_msg field must be a string or null.", {
			errcode: ErrorCode.InvalidParameter
		});

		const current = Presence.get(client.userIdentifier);
		const hasFlowStatus = Object.hasOwn(body, "fr.wixonic.flow.status");
		const hasFlowAfk = Object.hasOwn(body, "fr.wixonic.flow.afk");
		const flowStatus = hasFlowStatus
			? Presence.validateFlowStatus(body["fr.wixonic.flow.status"])
			: current?.flow_status ?? null;
		const rawFlowAfk = body["fr.wixonic.flow.afk"];

		if (rawFlowAfk !== undefined && typeof rawFlowAfk !== "boolean") throw new ErrorResponse("The fr.wixonic.flow.afk field must be a boolean.", {
			errcode: ErrorCode.InvalidParameter
		});

		const flowAfk = hasFlowAfk ? rawFlowAfk === true : Number(current?.flow_afk) === 1;

		Presence.set(client.userIdentifier, presence, statusMessage, presence === "online", true, flowStatus, flowAfk);

		return Response.json({});
	};

	// Per spec, logging out deletes the device associated with the token (and its device keys, via cascade) alongside invalidating the token, and other clients must observe the device leaving their device lists. Leaving the device behind would keep an unverifiable session visible to every other client forever.
	private static revokeDevices(userIdentifier: string, deviceIdentifiers: readonly string[]): void {
		const deletedDevices: string[] = [];

		database.transaction(() => {
			for (const deviceIdentifier of deviceIdentifiers) {
				if (!Device.find(userIdentifier, deviceIdentifier)) continue;

				Client.revokeDevice(userIdentifier, deviceIdentifier);
				Device.delete(userIdentifier, deviceIdentifier);
				deletedDevices.push(deviceIdentifier);
			}
		});

		for (const deviceIdentifier of deletedDevices) Encryption.notifyDeviceListChange(userIdentifier, deviceIdentifier, true);
	};

	private static handleLogout(logger: Logger, server: Server, request: HomeserverRequest): Response {
		const client = Client.require(request);

		Server.revokeDevices(client.userIdentifier, [client.deviceIdentifier]);

		if (!Server.hasActiveSessions(client.userIdentifier)) {
			const current = Presence.get(client.userIdentifier);
			Presence.set(client.userIdentifier, "offline", current?.status_msg ?? null, false, true, current?.flow_status ?? null, false);
		}

		return Response.json({});
	};

	private static handleLogoutAll(logger: Logger, server: Server, request: HomeserverRequest): Response {
		const client = Client.require(request);

		const current = Presence.get(client.userIdentifier);
		Presence.set(client.userIdentifier, "offline", current?.status_msg ?? null, false, true, current?.flow_status ?? null, false);
		Server.revokeDevices(client.userIdentifier, Device.list(client.userIdentifier).map((device) => device.deviceIdentifier));

		return Response.json({});
	};

	private static handleCapabilities(logger: Logger, server: Server): Response {
		return Response.json({
			capabilities: {
				"m.room_versions": {
					default: server.roomVersions.defaultVersion,
					available: server.roomVersions.availableVersions
				},
				"m.change_password": {
					enabled: true
				},
				"m.set_displayname": {
					enabled: true
				},
				"m.set_avatar_url": {
					enabled: true
				},
				"m.3pid_changes": {
					enabled: false
				}
			}
		});
	};

	private static handlePushRules(logger: Logger, server: Server): Response {
		return Response.json({
			global: {
				content: [],
				override: [],
				room: [],
				sender: [],
				underride: []
			}
		});
	};

	private static async handleCreateFilter(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);

		Server.requireOwnUser(client, parameters.userIdentifier ?? "");

		const content = await readJsonObject(request);

		return Response.json({
			filter_id: Filter.create(client.userIdentifier, content)
		});
	};

	private static handleGetFilter(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);

		Server.requireOwnUser(client, parameters.userIdentifier ?? "");

		const content = Filter.find(client.userIdentifier, parameters.filterIdentifier ?? "");

		if (!content) throw new ErrorResponse("Filter not found.", {
			errcode: ErrorCode.NotFound
		});

		return Response.json(content);
	};

	private static async handleSync(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);
		const url = new URL(request.url);
		const sinceText = url.searchParams.get("since");

		let since: number | undefined;

		if (sinceText !== null) {
			const parsedSince = Number(sinceText);

			if (!Number.isSafeInteger(parsedSince) || parsedSince < 0) throw new ErrorResponse("Invalid since parameter.", {
				errcode: ErrorCode.UnknownPosition
			});

			if (parsedSince > stream.current()) throw new ErrorResponse("Unknown sync position.", {
				errcode: ErrorCode.UnknownPosition
			});

			since = parsedSince;
		}

		const timeoutText = url.searchParams.get("timeout");

		let timeoutMilliseconds = 0;

		if (timeoutText !== null) {
			const parsedTimeout = Number(timeoutText);

			if (Number.isFinite(parsedTimeout) && parsedTimeout > 0) timeoutMilliseconds = Math.min(Math.floor(parsedTimeout), configuration.sync.maximumTimeoutMilliseconds);
		}

		const fullState = url.searchParams.get("full_state") === "true";
		const filter = Server.readSyncFilter(client, url.searchParams.get("filter"));
		const setPresence = url.searchParams.get("set_presence");

		if (setPresence !== null) Presence.setFromSync(client.userIdentifier, setPresence);

		return Response.json(await server.synchronizer.synchronize({
			userIdentifier: client.userIdentifier,
			deviceIdentifier: client.deviceIdentifier,
			since,
			timeoutMilliseconds,
			fullState,
			filter
		}));
	};

	private static async handleSlidingSync(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);
		const body = await readJsonObject(request);

		return Response.json(await server.slidingSync.synchronize(client.userIdentifier, client.deviceIdentifier, body));
	};

	private static async handleUnstableSlidingSync(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);
		const body = await readJsonObject(request, true);
		const query = new URL(request.url).searchParams;

		return Response.json(await server.slidingSync.synchronizeUnstable(client.userIdentifier, client.deviceIdentifier, body, query));
	};

	private static readSyncFilter(client: Client, filterParameter: string | null): SyncFilterOptions {
		const defaultFilter: SyncFilterOptions = {
			timelineLimit: configuration.sync.defaultTimelineLimit,
			containsUrl: false,
			lazyLoadMembers: false,
			includeLeave: false
		};

		if (filterParameter === null) return defaultFilter;

		let filter: Record<string, unknown>;

		if (filterParameter.startsWith("{")) {
			let parsedFilter: unknown;

			try {
				parsedFilter = JSON.parse(filterParameter);
			} catch (error) {
				throw new ErrorResponse("The filter is not valid JSON.", {
					errcode: ErrorCode.InvalidParameter,
					cause: error
				});
			}

			if (typeof parsedFilter !== "object" || parsedFilter === null || Array.isArray(parsedFilter)) throw new ErrorResponse("The filter must be a JSON object.", {
				errcode: ErrorCode.InvalidParameter
			});

			filter = parsedFilter as Record<string, unknown>;
		} else {
			const storedFilter = Filter.find(client.userIdentifier, filterParameter);

			if (!storedFilter) throw new ErrorResponse("Unknown filter.", {
				errcode: ErrorCode.Unknown,
				status: HTTPCode.BadRequest.Status
			});

			filter = storedFilter;
		}

		const room = Server.readOptionalObject(filter.room);
		const timeline = Server.readOptionalObject(room?.timeline);
		const state = Server.readOptionalObject(room?.state);
		const timelineLimit = timeline?.limit === undefined
			? configuration.sync.defaultTimelineLimit
			: Server.readInteger(timeline.limit, "timeline limit", 1, configuration.sync.maximumTimelineLimit);

		return {
			timelineLimit,
			timelineTypes: Server.readOptionalStringArray(timeline?.types),
			timelineNotTypes: Server.readOptionalStringArray(timeline?.not_types),
			containsUrl: timeline?.contains_url === true,
			lazyLoadMembers: state?.lazy_load_members === true,
			includeLeave: room?.include_leave === true
		};
	};

	private static handleJoinedRooms(logger: Logger, server: Server, request: HomeserverRequest): Response {
		const client = Client.require(request);

		return Response.json({
			joined_rooms: server.synchronizer.getJoinedRoomIdentifiers(client.userIdentifier)
		});
	};

	private static async handleCreateOpenIdToken(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);

		Server.requireOwnUser(client, parameters.userIdentifier ?? "");
		await readJsonObject(request, true);

		return Response.json({
			access_token: OpenIdToken.issue(client.userIdentifier),
			token_type: "Bearer",
			matrix_server_name: configuration.server.name,
			expires_in: Math.floor(OPENID_TOKEN_TTL_MILLISECONDS / 1000)
		});
	};

	private static handleOpenIdUserInfo(logger: Logger, server: Server, request: HomeserverRequest): Response {
		const url = new URL(request.url);
		let accessToken = url.searchParams.get("access_token");
		const authorization = request.headers.get("authorization");

		if (!accessToken && authorization) {
			const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());

			if (match?.[1]) accessToken = match[1];
		}

		if (!accessToken) throw new ErrorResponse("Missing access_token.", {
			errcode: ErrorCode.MissingToken,
			status: HTTPCode.Unauthorized.Status,
			statusText: HTTPCode.Unauthorized.StatusText
		});

		const userIdentifier = OpenIdToken.resolve(accessToken);

		if (!userIdentifier) throw new ErrorResponse("Unknown or expired OpenID token.", {
			errcode: ErrorCode.UnknownToken,
			status: HTTPCode.Unauthorized.Status,
			statusText: HTTPCode.Unauthorized.StatusText
		});

		return Response.json({
			sub: userIdentifier
		});
	};

	private static async handleGetProfile(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const user = await Server.resolveProfileUser(parameters.userIdentifier ?? "");

		return Response.json(user.toProfile());
	};

	private static async handleGetDisplayName(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const user = await Server.resolveProfileUser(parameters.userIdentifier ?? "");

		return Response.json(user.displayName === null ? {} : {
			displayname: user.displayName
		});
	};

	private static async handleSetDisplayName(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);

		Server.requireOwnUser(client, parameters.userIdentifier ?? "");

		const body = await readJsonObject(request);

		if (!("displayname" in body)) throw new ErrorResponse("Missing displayname.", {
			errcode: ErrorCode.BadJson
		});

		database.transaction(() => {
			User.updateDisplayName(client.userIdentifier, User.validateDisplayName(body.displayname));
			Room.updateMemberProfile(User.require(client.userIdentifier));
		});

		return Response.json({});
	};

	private static async handleGetAvatarUrl(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const user = await Server.resolveProfileUser(parameters.userIdentifier ?? "");

		return Response.json(user.avatarUrl === null ? {} : {
			avatar_url: user.avatarUrl
		});
	};

	private static async handleSetAvatarUrl(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);

		Server.requireOwnUser(client, parameters.userIdentifier ?? "");

		const body = await readJsonObject(request);

		if (!("avatar_url" in body)) throw new ErrorResponse("Missing avatar_url.", {
			errcode: ErrorCode.BadJson
		});

		database.transaction(() => {
			User.updateAvatarUrl(client.userIdentifier, User.validateAvatarUrl(body.avatar_url));
			Room.updateMemberProfile(User.require(client.userIdentifier));
		});

		return Response.json({});
	};

	private static handleGetAccountData(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);

		Server.requireOwnUser(client, parameters.userIdentifier ?? "");

		const content = AccountData.get(client.userIdentifier, parameters.type ?? "");

		if (!content) throw new ErrorResponse("Account data not found.", {
			errcode: ErrorCode.NotFound
		});

		return Response.json(content);
	};

	private static async handleSetAccountData(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);

		Server.requireOwnUser(client, parameters.userIdentifier ?? "");

		const type = parameters.type ?? "";

		if (type === "") throw new ErrorResponse("Missing account data type.", {
			errcode: ErrorCode.InvalidParameter
		});


		AccountData.set(client.userIdentifier, type, await readJsonObject(request));

		return Response.json({});
	};

	private static handleGetDevices(logger: Logger, server: Server, request: HomeserverRequest): Response {
		const client = Client.require(request);

		return Response.json({
			devices: Device.list(client.userIdentifier).map((device) => device.toInformation())
		});
	};

	private static handleGetDevice(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const device = Device.find(client.userIdentifier, parameters.deviceIdentifier ?? "");

		if (!device) throw new ErrorResponse("Device not found.", {
			errcode: ErrorCode.NotFound
		});

		return Response.json(device.toInformation());
	};

	private static async handleUpdateDevice(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const deviceIdentifier = parameters.deviceIdentifier ?? "";

		Device.require(client.userIdentifier, deviceIdentifier);

		const body = await readJsonObject(request);

		if (!("display_name" in body)) throw new ErrorResponse("Missing display_name.", {
			errcode: ErrorCode.BadJson
		});

		let displayName: string | null;

		if (body.display_name === null) displayName = null;
		else if (typeof body.display_name === "string") {
			if (body.display_name.length > configuration.profile.maximumDisplayNameLength) throw new ErrorResponse("The display name is too long.", {
				errcode: ErrorCode.InvalidParameter
			});

			displayName = body.display_name;
		} else throw new ErrorResponse("The display name must be a string or null.", {
			errcode: ErrorCode.InvalidParameter
		});

		Device.updateDisplayName(client.userIdentifier, deviceIdentifier, displayName);

		Encryption.notifyDeviceListChange(client.userIdentifier);

		return Response.json({});
	};

	private static async handleDeleteDevices(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);
		const body = await readJsonObject(request);
		const auth = Uia.authenticate(body, ["m.login.password"]);

		if (body.devices === undefined) throw new ErrorResponse("Missing devices.", {
			errcode: ErrorCode.BadJson
		});

		const devices = Server.readStringArray(body.devices, "devices").map((rawDeviceIdentifier) => Device.validateIdentifier(rawDeviceIdentifier));

		await Server.verifyAccountPassword(auth, client);
		Uia.complete(auth);

		Server.revokeDevices(client.userIdentifier, devices);

		return Response.json({});
	};

	private static handleDeleteDevice(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const deviceIdentifier = parameters.deviceIdentifier ?? "";

		Device.require(client.userIdentifier, deviceIdentifier);
		Server.revokeDevices(client.userIdentifier, [deviceIdentifier]);

		return Response.json({});
	};

	private static handleGetThirdPartyIdentifiers(logger: Logger, server: Server, request: HomeserverRequest): Response {
		return Response.json({
			threepids: []
		});
	};

	private static handleThirdPartyProtocols(logger: Logger, server: Server, request: HomeserverRequest): Response {
		return Response.json({});
	};

	private static handleTurnServer(logger: Logger, server: Server, request: HomeserverRequest): Response {
		return Response.json({});
	};

	private static async handleKeysUpload(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);
		const body = await readJsonObject(request);

		if (body.device_keys !== undefined) {
			Encryption.uploadDeviceKeys(client.userIdentifier, client.deviceIdentifier, Encryption.requireObject(body.device_keys, "The device_keys field"));
		}

		if (body.one_time_keys !== undefined) {
			Encryption.uploadOneTimeKeys(client.userIdentifier, client.deviceIdentifier, Encryption.requireObject(body.one_time_keys, "The one_time_keys field"));
		}

		if (body.fallback_keys !== undefined) {
			Encryption.uploadFallbackKeys(client.userIdentifier, client.deviceIdentifier, Encryption.requireObject(body.fallback_keys, "The fallback_keys field"));
		}

		return Response.json({
			one_time_key_counts: Encryption.countOneTimeKeys(client.userIdentifier, client.deviceIdentifier)
		});
	};

	private static async handleKeysQuery(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);

		const body = await readJsonObject(request);
		const requested = Encryption.requireObject(body.device_keys, "The device_keys field");
		const { local, remote } = Server.splitUsersByServer(requested);
		const localResponse = Encryption.queryDeviceKeys(local, client.userIdentifier);
		const remoteResponse = Object.keys(remote).length === 0 ? {} : await Federation.queryKeys(remote);

		return Response.json(Server.mergeKeyResponses(localResponse, remoteResponse, ["device_keys", "master_keys", "self_signing_keys", "user_signing_keys"]));
	};

	private static async handleKeysClaim(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		Client.require(request);

		const body = await readJsonObject(request);
		const requested = Encryption.requireObject(body.one_time_keys, "The one_time_keys field");
		const { local, remote } = Server.splitUsersByServer(requested);
		const localResponse = Encryption.claimOneTimeKeys(local);
		const remoteResponse = Object.keys(remote).length === 0 ? {} : await Federation.claimKeys(remote);

		return Response.json(Server.mergeKeyResponses(localResponse, remoteResponse, ["one_time_keys"]));
	};

	private static async handleSendToDevice(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const eventType = parameters.eventType ?? "";
		const transactionIdentifier = Event.validateTransactionIdentifier(parameters.transactionIdentifier ?? "");

		if (eventType === "") throw new ErrorResponse("Missing event type.", {
			errcode: ErrorCode.InvalidParameter
		});

		const existing = Transaction.find(client.userIdentifier, client.deviceIdentifier, transactionIdentifier);

		if (existing) return Response.json(existing.response === null ? {} : Server.readTransactionResponse(existing.response));

		const body = await readJsonObject(request);

		database.transaction(() => {
			Encryption.queueToDevice(client.userIdentifier, eventType, Encryption.requireObject(body.messages, "The messages field"));
			Transaction.save(client.userIdentifier, client.deviceIdentifier, transactionIdentifier, null, {});
		});

		return Response.json({});
	};

	private static async handleDeviceSigningUpload(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);
		const body = await readJsonObject(request);

		if (Encryption.crossSigningUploadRequiresUia(client.userIdentifier, body)) {
			const auth = Uia.authenticate(body, ["m.login.password"]);

			await Server.verifyAccountPassword(auth, client);
			Uia.complete(auth);
		}

		Encryption.storeCrossSigning(client.userIdentifier, body);

		return Response.json({});
	};

	private static async handleSignaturesUpload(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);

		return Response.json(Encryption.storeSignatures(client.userIdentifier, await readJsonObject(request)));
	};

	private static oauthResponse(callback: () => Record<string, unknown>): Response {
		try {
			return Response.json(callback());
		} catch (error) {
			if (error instanceof OAuthError) return error.toResponse();

			throw error;
		}
	};

	private static async readForm(request: HomeserverRequest): Promise<URLSearchParams> {
		return new URLSearchParams(await readLimitedText(request, configuration.request.maximumBodyBytes));
	};

	private static async readRendezvousPayload(request: HomeserverRequest): Promise<string> {
		return readLimitedText(request, configuration.oauth.rendezvousMaximumPayloadBytes, "Rendezvous payload is too large.");
	};

	private static handleAuthMetadata(): Response {
		return Response.json(OAuth.metadata());
	};

	private static async handleOauthRegister(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const body = await readJsonObject(request, true);

		return Server.oauthResponse(() => OAuth.registerClient(body));
	};

	private static async handleDeviceAuthorization(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const form = await Server.readForm(request);

		return Server.oauthResponse(() => OAuth.startDeviceAuthorization(form));
	};

	private static async handleOauthToken(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const form = await Server.readForm(request);

		return Server.oauthResponse(() => OAuth.token(form));
	};

	private static async handleOauthRevoke(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const form = await Server.readForm(request);

		return Server.oauthResponse(() => {
			OAuth.revoke(form);

			return {};
		});
	};

	private static handleOauthClientInformation(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		return Response.json(OAuth.clientInformation(parameters.clientId ?? ""));
	};

	private static handleDeviceAuthorizationInformation(logger: Logger, server: Server, request: HomeserverRequest): Response {
		Client.require(request);

		return Response.json(OAuth.deviceAuthorizationInformation(new URL(request.url).searchParams.get("user_code") ?? ""));
	};

	private static async handleApproveDeviceAuthorization(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);

		return Response.json(OAuth.decideDeviceAuthorization(client.userIdentifier, await readJsonObject(request), "approved"));
	};

	private static async handleDenyDeviceAuthorization(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);

		return Response.json(OAuth.decideDeviceAuthorization(client.userIdentifier, await readJsonObject(request), "denied"));
	};

	private static async handleIssueAuthorizationCode(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);

		return Response.json(OAuth.issueAuthorizationCode(client.userIdentifier, await readJsonObject(request)));
	};

	// Every rendezvous response carries ETag, Expires and Last-Modified:
	// matrix-js-sdk needs ETag visible cross-origin (hence the explicit
	// CORS expose list), and matrix-rust-sdk (Element X) fails the whole
	// receive step when any of the three headers is missing, including on
	// 304 responses.
	private static rendezvousHeaders(channel: RendezvousChannel): Record<string, string> {
		return {
			etag: channel.etag,
			expires: new Date(channel.expiresAt).toUTCString(),
			"last-modified": new Date(channel.updatedAt).toUTCString(),
			"access-control-expose-headers": "etag, expires, last-modified"
		};
	};

	private static async handleRendezvousCreate(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const channel = Rendezvous.create(await Server.readRendezvousPayload(request));
		const url = new URL(request.url);

		return Response.json({
			url: `${url.origin}/_matrix/client/unstable/org.matrix.msc4108/rendezvous/${channel.channelIdentifier}`
		}, {
			headers: Server.rendezvousHeaders(channel)
		});
	};

	private static async handleRendezvousWrite(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const data = await Server.readRendezvousPayload(request);
		const channel = Rendezvous.write(parameters.channelIdentifier ?? "", data, request.headers.get("if-match") ?? undefined);

		return new Response(null, {
			status: HTTPCode.OK.Status,
			headers: Server.rendezvousHeaders(channel)
		});
	};

	private static handleRendezvousRead(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const channel = Rendezvous.read(parameters.channelIdentifier ?? "");

		if (!channel) throw new ErrorResponse("Rendezvous channel not found.", {
			errcode: ErrorCode.NotFound
		});

		if (request.headers.get("if-none-match") === channel.etag) return new Response(null, {
			status: HTTPCode.NotModified.Status,
			headers: Server.rendezvousHeaders(channel)
		});

		return new Response(channel.data, {
			headers: {
				"content-type": "text/plain",
				...Server.rendezvousHeaders(channel)
			}
		});
	};

	private static handleRendezvousDelete(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		Rendezvous.delete(parameters.channelIdentifier ?? "");

		return Response.json({});
	};

	private static handleGetRoomKeysVersion(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const url = new URL(request.url);
		const version = parameters.version || url.searchParams.get("version") || undefined;

		return Response.json(Encryption.readRoomKeyVersion(client.userIdentifier, version));
	};

	private static async handleCreateRoomKeysVersion(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);

		return Response.json(Encryption.createRoomKeyVersion(client.userIdentifier, await readJsonObject(request)));
	};

	private static async handleUpdateRoomKeysVersion(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const version = parameters.version ?? "";

		if (version === "") throw new ErrorResponse("Missing version.", {
			errcode: ErrorCode.InvalidParameter
		});

		return Response.json(Encryption.updateRoomKeyVersion(client.userIdentifier, version, await readJsonObject(request)));
	};

	private static handleDeleteRoomKeysVersion(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const version = parameters.version ?? "";

		if (version === "") throw new ErrorResponse("Missing version.", {
			errcode: ErrorCode.InvalidParameter
		});

		return Response.json(Encryption.deleteRoomKeyVersion(client.userIdentifier, version));
	};

	private static handleGetRoomKeys(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const version = new URL(request.url).searchParams.get("version") || undefined;

		return Response.json(Encryption.readRoomKeys(client.userIdentifier, {
			version,
			roomIdentifier: parameters.roomIdentifier,
			sessionIdentifier: parameters.sessionIdentifier
		}));
	};

	private static async handlePutRoomKeys(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const version = new URL(request.url).searchParams.get("version") || undefined;
		const body = await readJsonObject(request);

		return Response.json(Encryption.writeRoomKeys(client.userIdentifier, {
			version,
			roomIdentifier: parameters.roomIdentifier,
			sessionIdentifier: parameters.sessionIdentifier
		}, body));
	};

	private static handleDeleteRoomKeys(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const version = new URL(request.url).searchParams.get("version") || undefined;

		return Response.json(Encryption.deleteRoomKeys(client.userIdentifier, {
			version,
			roomIdentifier: parameters.roomIdentifier,
			sessionIdentifier: parameters.sessionIdentifier
		}));
	};

	private static async handleMediaUpload(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);

		try {
			const url = new URL(request.url);
			const filename = Media.validateFilename(url.searchParams.get("filename"));
			const declaredContentType = Media.validateDeclaredContentType(request.headers.get("content-type"));
			const contentLength = request.headers.get("content-length");
			const declaredLength = contentLength === null ? undefined : Number(contentLength);

			const result = await Media.upload({
				uploader: client.userIdentifier,
				filename,
				declaredContentType,
				declaredLength: declaredLength !== undefined && Number.isSafeInteger(declaredLength) && declaredLength >= 0 ? declaredLength : undefined,
				body: request.body
			});

			return Response.json({
				content_uri: result.contentUri
			});
		} catch (error) {
			// Drain/cancel an unread body so rejected uploads do not stall the connection.
			await request.body?.cancel().catch(() => undefined);

			throw error;
		}
	};

	private static handleMediaConfig(logger: Logger, server: Server, request: HomeserverRequest): Response {
		return Response.json({
			"m.upload.size": configuration.media.maximumUploadBytes
		});
	};

	private static async handleMediaDownload(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const serverName = parameters.serverName ?? "";
		const mediaIdentifier = parameters.mediaIdentifier ?? "";

		if (!Identifiers.isLocalServer(serverName)) return Federation.fetchMedia(serverName, mediaIdentifier, parameters.fileName, undefined, request.headers.get("range"));

		const media = Media.require(serverName, mediaIdentifier);

		return Media.response(media, request.headers.get("range"), parameters.fileName);
	};

	private static async handleMediaThumbnail(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const serverName = parameters.serverName ?? "";
		const mediaIdentifier = parameters.mediaIdentifier ?? "";
		const { width, height, method } = Media.parseThumbnailQuery(new URL(request.url));

		if (!Identifiers.isLocalServer(serverName)) return Federation.fetchMedia(serverName, mediaIdentifier, undefined, {
			width,
			height,
			method
		});

		const media = Media.require(serverName, mediaIdentifier);
		const thumbnail = await Media.thumbnail(media, width, height, method);

		if (!thumbnail) {
			if (Media.isImage(media) && !Media.isEncrypted(media)) return Media.response(media);

			throw new ErrorResponse("Thumbnail not found.", {
				errcode: ErrorCode.NotFound
			});
		}

		return Media.thumbnailResponse(thumbnail);
	};

	private static async handleMediaPreviewUrl(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const url = new URL(request.url);
		const target = url.searchParams.get("url");

		if (!target) throw new ErrorResponse("Missing preview URL.", {
			errcode: ErrorCode.InvalidParameter
		});

		return Response.json(await Media.previewUrl(target, logger));
	};

	private static async handleCreateRoom(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const client = Client.require(request);
		const body = await readJsonObject(request);

		let roomVersion: string | undefined;

		if (body.room_version !== undefined) {
			if (typeof body.room_version !== "string" || !Event.isSupportedRoomVersion(body.room_version)) throw new ErrorResponse("Unsupported room version.", {
				errcode: ErrorCode.Forbidden
			});

			roomVersion = body.room_version;
		}

		const visibility = body.visibility === undefined
			? "private"
			: Server.readEnum(body.visibility, ["public", "private"], "visibility") as "public" | "private";

		const preset = body.preset === undefined
			? undefined
			: Server.readEnum(body.preset, ["private_chat", "public_chat", "trusted_private_chat"], "preset") as "private_chat" | "public_chat" | "trusted_private_chat";

		const aliasLocalpart = body.room_alias_name === undefined ? undefined : Room.validateAliasLocalpart(body.room_alias_name);
		const name = body.name === undefined ? undefined : Room.validateName(body.name);
		const topic = body.topic === undefined ? undefined : Room.validateTopic(body.topic);
		const invite = Server.readStringArray(body.invite, "invite");

		if (!configuration.federation.enabled) {
			for (const userIdentifier of invite) {
				const parsed = Identifiers.parseUserIdentifier(userIdentifier);

				if (parsed && !Identifiers.isLocalServer(parsed.serverName)) throw new ErrorResponse("Federation is disabled on this homeserver.", {
					errcode: ErrorCode.Forbidden
				});
			}
		}

		const initialState = Server.readInitialState(body.initial_state);
		const creationContent = body.creation_content === undefined ? {} : Server.readObject(body.creation_content, "creation_content");
		// Current spec: the room type (e.g. "m.space") is a top-level createRoom
		// parameter that belongs in the m.room.create content. Older clients
		// send it inside creation_content instead; accept both, top-level wins
		// only when creation_content did not already carry a type.
		if (body.type !== undefined && creationContent.type === undefined) {
			creationContent.type = Server.readString(body.type, "type");
		}
		const powerLevelContentOverride = body.power_level_content_override === undefined ? undefined : Server.readObject(body.power_level_content_override, "power_level_content_override");

		const room = Room.create({
			creatorIdentifier: client.userIdentifier,
			roomVersion,
			visibility,
			preset,
			aliasLocalpart,
			name,
			topic,
			invite,
			initialState,
			creationContent,
			powerLevelContentOverride,
			isDirect: body.is_direct === true
		});

		return Response.json({
			room_id: room.roomIdentifier
		});
	};

	private static async handleGetRoomAlias(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const alias = Room.parseAlias(parameters.roomAlias ?? "");

		if (!Identifiers.isLocalServer(alias.serverName)) {
			const directory = await Federation.queryDirectory(alias.alias);

			return Response.json({
				room_id: directory.roomIdentifier,
				servers: directory.servers
			});
		}

		const room = Room.findByAlias(alias.alias);

		if (!room) throw new ErrorResponse("Room alias not found.", {
			errcode: ErrorCode.NotFound
		});

		return Response.json({
			room_id: room.roomIdentifier,
			servers: [configuration.server.name]
		});
	};

	private static async handleSetRoomAlias(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const alias = Room.validateAlias(parameters.roomAlias ?? "");
		const body = await readJsonObject(request);
		const roomIdentifier = Server.readString(body.room_id, "room_id");
		const room = Room.require(roomIdentifier);

		Room.setAlias(alias, room, client.userIdentifier);

		return Response.json({});
	};

	private static handleDeleteRoomAlias(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const alias = Room.validateAlias(parameters.roomAlias ?? "");
		const room = Room.findByAlias(alias);

		if (!room) throw new ErrorResponse("Room alias not found.", {
			errcode: ErrorCode.NotFound
		});

		Room.deleteAlias(alias, room, client.userIdentifier);

		return Response.json({});
	};

	private static handleGetRoomDirectoryVisibility(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const room = Server.readRoom(parameters);

		return Response.json({
			visibility: room.directoryVisibility
		});
	};

	private static async handleSetRoomDirectoryVisibility(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);
		const body = await readJsonObject(request, true);

		// Spec: visibility defaults to public when omitted.
		const visibility = body.visibility === undefined
			? "public" as const
			: Server.readEnum(body.visibility, ["public", "private"], "visibility") as "public" | "private";

		Room.setDirectoryVisibility(room, client.userIdentifier, visibility);

		return Response.json({});
	};

	private static async handlePublicRooms(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		const url = new URL(request.url);
		const targetServer = url.searchParams.get("server");
		const limit = Server.readIntegerQuery(url, "limit", configuration.directory.defaultLimit, 1, configuration.directory.maximumLimit);
		const since = url.searchParams.get("since") ?? undefined;

		if (targetServer !== null && targetServer.trim() !== "" && !Identifiers.isLocalServer(targetServer)) {
			const query = new URLSearchParams({ limit: String(limit) });

			if (since !== undefined) query.set("since", since);

			return Response.json(await Federation.request(targetServer.trim(), "GET", `/_matrix/federation/v1/publicRooms?${query.toString()}`));
		}

		return Response.json(Room.listPublic({
			limit,
			since
		}));
	};

	private static async handleSearchPublicRooms(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		Client.require(request);

		const url = new URL(request.url);
		const targetServer = url.searchParams.get("server");
		const body = await readJsonObject(request, true);
		const limit = body.limit === undefined
			? configuration.directory.defaultLimit
			: Server.readInteger(body.limit, "limit", 1, configuration.directory.maximumLimit);
		const since = typeof body.since === "string" ? body.since : undefined;

		if (targetServer !== null && targetServer.trim() !== "" && !Identifiers.isLocalServer(targetServer)) {
			return Response.json(await Federation.request(targetServer.trim(), "POST", "/_matrix/federation/v1/publicRooms", {
				limit,
				...(since !== undefined ? { since } : {}),
				...(body.filter !== undefined ? { filter: body.filter } : {}),
				...(body.include_all_networks !== undefined ? { include_all_networks: body.include_all_networks } : {}),
				...(body.third_party_instance_id !== undefined ? { third_party_instance_id: body.third_party_instance_id } : {})
			}));
		}

		const filter = body.filter === undefined || body.filter === null ? undefined : Server.readObject(body.filter, "filter");
		const searchTerm = typeof filter?.generic_search_term === "string" ? filter.generic_search_term : undefined;

		return Response.json(Room.listPublic({
			limit,
			since,
			searchTerm
		}));
	};

	private static handleGetRoomAliases(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		return Response.json({
			aliases: Room.aliases(room.roomIdentifier)
		});
	};

	private static handleHierarchy(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);
		const url = new URL(request.url);
		const limit = Server.readIntegerQuery(url, "limit", configuration.directory.defaultLimit, 1, configuration.directory.maximumLimit);
		const maxDepth = Server.readIntegerQuery(url, "max_depth", 3, 0, 10);
		const suggestedOnly = url.searchParams.get("suggested_only") === "true";
		const from = url.searchParams.get("from");

		let offset = 0;

		if (from !== null) {
			const parsed = Number(from);

			if (!Number.isSafeInteger(parsed) || parsed < 0) throw new ErrorResponse("Invalid pagination token.", {
				errcode: ErrorCode.InvalidParameter
			});

			offset = parsed;
		}

		return Response.json(Room.hierarchy({
			roomIdentifier: room.roomIdentifier,
			userIdentifier: client.userIdentifier,
			limit,
			maxDepth,
			suggestedOnly,
			offset
		}));
	};

	private static handleGetRoomState(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const redactedEventIdentifiers = Event.listRedactedEventIdentifiers(room.roomIdentifier);

		return Response.json(Event.currentState(room.roomIdentifier).map((event) => event.toClientEvent({
			redactedEventIdentifiers
		})));
	};

	private static handleGetRoomStateEvent(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const eventType = Event.validateEventType(parameters.eventType ?? "");
		const stateKey = Event.validateStateKey(parameters.stateKey ?? "");
		const event = Event.state(room.roomIdentifier).get(Event.stateIdentifier(eventType, stateKey));

		if (!event) throw new ErrorResponse("State event not found.", {
			errcode: ErrorCode.NotFound
		});

		const redactedEventIdentifiers = Event.listRedactedEventIdentifiers(room.roomIdentifier);

		return Response.json(event.toClientEvent({
			redactedEventIdentifiers
		}).content);
	};

	private static async handleSetRoomStateEvent(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const eventType = Event.validateEventType(parameters.eventType ?? "");
		const stateKey = Event.validateStateKey(parameters.stateKey ?? "");

		if (eventType === "m.room.create" || eventType === "m.room.member") throw new ErrorResponse("This state event must be sent through a dedicated endpoint.", {
			errcode: ErrorCode.InvalidParameter
		});

		const content = await readJsonObject(request);

		const event = await roomQueue.run(room.roomIdentifier, () => Event.create({
			roomIdentifier: room.roomIdentifier,
			sender: client.userIdentifier,
			type: eventType,
			stateKey,
			content
		}));

		return Response.json({
			event_id: event.eventIdentifier
		});
	};

	private static handleGetRoomMembers(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const url = new URL(request.url);
		const membership = url.searchParams.get("membership") ?? undefined;
		const notMembership = url.searchParams.get("not_membership") ?? undefined;
		const redactedEventIdentifiers = Event.listRedactedEventIdentifiers(room.roomIdentifier);

		return Response.json({
			chunk: Room.members(room.roomIdentifier, membership, notMembership).map((event) => event.toClientEvent({
				redactedEventIdentifiers
			}))
		});
	};

	private static handleGetJoinedMembers(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		return Response.json({
			joined: Room.joinedMembers(room.roomIdentifier)
		});
	};

	private static async handleJoinRoomByIdentifier(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const identifier = parameters.roomIdentifierOrAlias ?? "";
		const url = new URL(request.url);
		const viaServers = url.searchParams.getAll("server_name").map((entry) => entry.trim()).filter((entry) => entry !== "");
		const alias = identifier.startsWith("#") ? Identifiers.parseAlias(identifier) : undefined;
		const roomIdentifier = identifier.startsWith("!") ? Identifiers.parseRoomIdentifier(identifier) : undefined;
		const remoteServer = alias?.serverName ?? roomIdentifier?.serverName;
		const existingRoom = identifier.startsWith("!") ? Room.find(identifier) : undefined;

		if ((remoteServer !== undefined && !Identifiers.isLocalServer(remoteServer)) || existingRoom?.isRemote || (roomIdentifier !== undefined && remoteServer === undefined && !existingRoom && viaServers.some((serverName) => !Identifiers.isLocalServer(serverName)))) {
			const result = await Federation.joinRemoteRoom(identifier, client.userIdentifier, viaServers);

			return Response.json({
				room_id: result.roomIdentifier
			});
		}

		const room = existingRoom ?? Room.resolve(identifier);

		if (!room) throw new ErrorResponse("Room not found.", {
			errcode: ErrorCode.NotFound
		});

		await roomQueue.run(room.roomIdentifier, () => Room.join(room, client.userIdentifier));

		return Response.json({
			room_id: room.roomIdentifier
		});
	};

	private static async handleJoinRoom(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);
		const url = new URL(request.url);
		const viaServers = url.searchParams.getAll("server_name").map((entry) => entry.trim()).filter((entry) => entry !== "");

		if (room.isRemote) {
			const result = await Federation.joinRemoteRoom(room.roomIdentifier, client.userIdentifier, viaServers);

			return Response.json({
				room_id: result.roomIdentifier
			});
		}

		await roomQueue.run(room.roomIdentifier, () => Room.join(room, client.userIdentifier));

		return Response.json({
			room_id: room.roomIdentifier
		});
	};

	private static async handleLeaveRoom(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);
		const body = await readJsonObject(request, true);
		const reason = Event.validateReason(body.reason);

		await roomQueue.run(room.roomIdentifier, () => Room.leave(room, client.userIdentifier, reason));

		return Response.json({});
	};

	private static handleForgetRoom(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Room.forget(room, client.userIdentifier);

		return Response.json({});
	};

	private static async handleInviteUser(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);
		const body = await readJsonObject(request);
		const userIdentifier = Server.readString(body.user_id, "user_id");
		const reason = Event.validateReason(body.reason);
		const parsedTarget = Identifiers.parseUserIdentifier(userIdentifier);

		if (parsedTarget && !Identifiers.isLocalServer(parsedTarget.serverName) && !configuration.federation.enabled) throw new ErrorResponse("Federation is disabled on this homeserver.", {
			errcode: ErrorCode.Forbidden
		});

		await roomQueue.run(room.roomIdentifier, () => Room.invite(room, client.userIdentifier, userIdentifier, reason, body.is_direct === true));

		return Response.json({});
	};

	private static async handleKickUser(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);
		const body = await readJsonObject(request);
		const userIdentifier = Server.readString(body.user_id, "user_id");
		const reason = Event.validateReason(body.reason);

		await roomQueue.run(room.roomIdentifier, () => Room.kick(room, client.userIdentifier, userIdentifier, reason));

		return Response.json({});
	};

	private static async handleBanUser(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);
		const body = await readJsonObject(request);
		const userIdentifier = Server.readString(body.user_id, "user_id");
		const reason = Event.validateReason(body.reason);

		await roomQueue.run(room.roomIdentifier, () => Room.ban(room, client.userIdentifier, userIdentifier, reason));

		return Response.json({});
	};

	private static async handleUnbanUser(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);
		const body = await readJsonObject(request);
		const userIdentifier = Server.readString(body.user_id, "user_id");
		const reason = Event.validateReason(body.reason);

		await roomQueue.run(room.roomIdentifier, () => Room.unban(room, client.userIdentifier, userIdentifier, reason));

		return Response.json({});
	};

	private static async handleSendEvent(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const eventType = Event.validateEventType(parameters.eventType ?? "");

		if (Event.isStateEventType(eventType)) throw new ErrorResponse("State events must be sent through the state endpoint.", {
			errcode: ErrorCode.InvalidParameter
		});

		const transactionIdentifier = Event.validateTransactionIdentifier(parameters.transactionIdentifier ?? "");
		const content = await readJsonObject(request);

		const result = await roomQueue.run(room.roomIdentifier, () => database.transaction(() => {
			const existing = Transaction.find(client.userIdentifier, client.deviceIdentifier, transactionIdentifier);

			if (existing) return {
				response: existing.response,
				eventIdentifier: existing.event_identifier
			};

			const event = Event.create({
				roomIdentifier: room.roomIdentifier,
				sender: client.userIdentifier,
				type: eventType,
				stateKey: null,
				content
			});

			Transaction.save(client.userIdentifier, client.deviceIdentifier, transactionIdentifier, event.eventIdentifier, {
				event_id: event.eventIdentifier
			});

			return {
				response: null,
				eventIdentifier: event.eventIdentifier
			};
		}));

		if (result.response !== null) return Response.json(Server.readTransactionResponse(result.response));

		return Response.json({
			event_id: result.eventIdentifier
		});
	};

	private static async handleRedactEvent(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const targetEventIdentifier = parameters.eventIdentifier ?? "";
		const transactionIdentifier = Event.validateTransactionIdentifier(parameters.transactionIdentifier ?? "");
		const body = await readJsonObject(request, true);
		const reason = Event.validateReason(body.reason);
		const content: Record<string, unknown> = {};

		if (reason !== undefined) content.reason = reason;
		if (room.roomVersion === "11" || room.roomVersion === "12") content.redacts = targetEventIdentifier;

		const result = await roomQueue.run(room.roomIdentifier, () => database.transaction(() => {
			const existing = Transaction.find(client.userIdentifier, client.deviceIdentifier, transactionIdentifier);

			if (existing) return {
				response: existing.response,
				eventIdentifier: existing.event_identifier
			};

			const event = Event.create({
				roomIdentifier: room.roomIdentifier,
				sender: client.userIdentifier,
				type: "m.room.redaction",
				stateKey: null,
				content,
				redacts: targetEventIdentifier
			});

			Transaction.save(client.userIdentifier, client.deviceIdentifier, transactionIdentifier, event.eventIdentifier, {
				event_id: event.eventIdentifier
			});

			return {
				response: null,
				eventIdentifier: event.eventIdentifier
			};
		}));

		if (result.response !== null) return Response.json(Server.readTransactionResponse(result.response));

		return Response.json({
			event_id: result.eventIdentifier
		});
	};

	private static async handleReportEvent(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const body = await readJsonObject(request, true);
		Moderation.report(room, client.userIdentifier, parameters.eventIdentifier ?? "", body);

		return Response.json({});
	};

	private static handleGetModerationOverview(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		return Response.json(Moderation.overview(room, client.userIdentifier));
	};

	private static handleGetModerationDossiers(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);
		const url = new URL(request.url);

		return Response.json(Moderation.listDossiers(room, client.userIdentifier, url.searchParams.get("status")));
	};

	private static handleGetModerationDossier(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		return Response.json(Moderation.dossier(room, client.userIdentifier, parameters.dossierIdentifier ?? ""));
	};

	private static async handleResolveModerationDossier(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);
		const body = await readJsonObject(request);
		const result = await roomQueue.run(room.roomIdentifier, () =>
			Moderation.resolve(room, client.userIdentifier, parameters.dossierIdentifier ?? "", body)
		);

		return Response.json(result);
	};

	private static handleDismissModerationDossier(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		return Response.json(Moderation.dismiss(room, client.userIdentifier, parameters.dossierIdentifier ?? ""));
	};

	private static handleReopenModerationDossier(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		return Response.json(Moderation.reopen(room, client.userIdentifier, parameters.dossierIdentifier ?? ""));
	};

	private static async handleAddModerationNote(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);
		const body = await readJsonObject(request);

		return Response.json(Moderation.addNote(room, client.userIdentifier, parameters.dossierIdentifier ?? "", body));
	};

	private static async handleGetSpaceModerationOverview(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const space = Room.require(parameters.spaceIdentifier ?? "");

		return Response.json(Moderation.spaceOverview(space, client.userIdentifier));
	};

	private static async handleGetSpaceModerationDossiers(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const space = Room.require(parameters.spaceIdentifier ?? "");
		const url = new URL(request.url);

		return Response.json(Moderation.spaceDossiers(space, client.userIdentifier, url.searchParams.get("status")));
	};

	private static async handleMessages(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const url = new URL(request.url);
		const direction = url.searchParams.get("dir") === "f" ? "f" : "b";
		const from = Server.readStreamPosition(server, client, url.searchParams.get("from"), "from");
		const to = Server.readStreamPosition(server, client, url.searchParams.get("to"), "to");
		const limit = Server.readIntegerQuery(url, "limit", configuration.messages.defaultLimit, 1, configuration.messages.maximumLimit);
		const filter = Server.readMessagesFilter(url.searchParams.get("filter"));

		if (room.isRemote && direction === "b" && from !== undefined && !Event.hasEventBefore(room.roomIdentifier, from)) {
			const boundary = Event.findAtOrBeforeStreamOrdering(room.roomIdentifier, from) ?? Event.getOldest(room.roomIdentifier);

			if (boundary !== undefined) try {
				await Federation.backfill(room.roomIdentifier, boundary.eventIdentifier, limit);
			} catch (error) {
				logger.debug(`Could not backfill "${room.roomIdentifier}":`, error);
			}
		}

		return Response.json(Event.messages(room.roomIdentifier, {
			from,
			to,
			direction,
			limit,
			...filter
		}));
	};

	private static handleContext(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const url = new URL(request.url);
		const limit = Server.readIntegerQuery(url, "limit", configuration.messages.defaultLimit, 1, configuration.messages.maximumLimit);

		return Response.json(Event.context(room.roomIdentifier, parameters.eventIdentifier ?? "", {
			limit
		}));
	};

	private static handleGetEvent(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const event = Event.require(room.roomIdentifier, parameters.eventIdentifier ?? "");
		const redactedEventIdentifiers = Event.listRedactedEventIdentifiers(room.roomIdentifier);

		return Response.json(event.toClientEvent({
			includeRoomIdentifier: true,
			redactedEventIdentifiers
		}));
	};

	private static handleRelations(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const url = new URL(request.url);
		const direction = url.searchParams.get("dir") === "f" ? "f" : "b";
		const from = Server.readStreamPosition(server, client, url.searchParams.get("from"), "from");
		const to = Server.readStreamPosition(server, client, url.searchParams.get("to"), "to");
		const limit = Server.readIntegerQuery(url, "limit", configuration.messages.defaultLimit, 1, configuration.messages.maximumLimit);
		const relationType = parameters.relationType ?? url.searchParams.get("rel_type") ?? undefined;
		const eventType = parameters.eventType ?? url.searchParams.get("event_type") ?? undefined;

		return Response.json(Event.relations(room.roomIdentifier, parameters.eventIdentifier ?? "", {
			from,
			to,
			direction,
			limit,
			relationType,
			eventType: eventType === undefined ? undefined : Event.validateEventType(eventType)
		}));
	};

	private static async handleTyping(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);
		const userIdentifier = parameters.userIdentifier ?? "";

		if (userIdentifier !== client.userIdentifier) throw new ErrorResponse("A user can only set their own typing state.", {
			errcode: ErrorCode.Forbidden
		});

		Server.requireJoinedRoom(client, room);

		const body = await readJsonObject(request);

		if (typeof body.typing !== "boolean") throw new ErrorResponse("The typing field must be a boolean.", {
			errcode: ErrorCode.BadJson
		});

		const timeoutMilliseconds = typeof body.timeout === "number" && Number.isFinite(body.timeout) ? Math.floor(body.timeout) : undefined;

		typing.set(room.roomIdentifier, client.userIdentifier, body.typing, timeoutMilliseconds);
		Presence.markActive(client.userIdentifier);

		if (configuration.federation.enabled) void Federation.broadcastEdu(room.roomIdentifier, "m.typing", {
			room_id: room.roomIdentifier,
			user_id: client.userIdentifier,
			typing: body.typing
		}).catch((error) => logger.debug("Could not broadcast typing state:", error));

		return Response.json({});
	};

	private static handleReceipt(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const receiptType = parameters.receiptType ?? "";

		if (receiptType !== "m.read" && receiptType !== "m.read.private") throw new ErrorResponse("Unsupported receipt type.", {
			errcode: ErrorCode.InvalidParameter
		});

		Receipt.set(room.roomIdentifier, client.userIdentifier, receiptType, parameters.eventIdentifier ?? "");
		Presence.markActive(client.userIdentifier);

		if (receiptType === "m.read" && configuration.federation.enabled) Server.broadcastReceipt(logger, room.roomIdentifier, client.userIdentifier, receiptType, parameters.eventIdentifier ?? "");

		return Response.json({});
	};

	private static async handleReadMarkers(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);
		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const body = await readJsonObject(request);
		const fullyRead = body["m.fully_read"];
		const read = body["m.read"];
		const privateRead = body["m.read.private"];

		if (fullyRead !== undefined) {
			const eventIdentifier = Server.readString(fullyRead, "m.fully_read");

			Event.require(room.roomIdentifier, eventIdentifier);
			RoomAccountData.set(client.userIdentifier, room.roomIdentifier, "m.fully_read", {
				event_id: eventIdentifier
			});
		}

		if (read !== undefined) {
			const eventIdentifier = Server.readString(read, "m.read");

			Receipt.set(room.roomIdentifier, client.userIdentifier, "m.read", eventIdentifier);

			if (configuration.federation.enabled) Server.broadcastReceipt(logger, room.roomIdentifier, client.userIdentifier, "m.read", eventIdentifier);
		}

		if (privateRead !== undefined) Receipt.set(room.roomIdentifier, client.userIdentifier, "m.read.private", Server.readString(privateRead, "m.read.private"));

		return Response.json({});
	};

	private static handleGetTags(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);

		Server.requireOwnUser(client, parameters.userIdentifier ?? "");

		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		return Response.json({
			tags: Tag.list(client.userIdentifier, room.roomIdentifier)
		});
	};

	private static async handleSetTag(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);

		Server.requireOwnUser(client, parameters.userIdentifier ?? "");

		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const tag = Tag.validate(parameters.tag ?? "");
		const content = await readJsonObject(request, true);

		Tag.set(client.userIdentifier, room.roomIdentifier, tag, content);

		return Response.json({});
	};

	private static handleDeleteTag(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);

		Server.requireOwnUser(client, parameters.userIdentifier ?? "");

		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		Tag.delete(client.userIdentifier, room.roomIdentifier, Tag.validate(parameters.tag ?? ""));

		return Response.json({});
	};

	private static handleGetRoomAccountData(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Response {
		const client = Client.require(request);

		Server.requireOwnUser(client, parameters.userIdentifier ?? "");

		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const content = RoomAccountData.get(client.userIdentifier, room.roomIdentifier, parameters.type ?? "");

		if (!content) throw new ErrorResponse("Room account data not found.", {
			errcode: ErrorCode.NotFound
		});

		return Response.json(content);
	};

	private static async handleSetRoomAccountData(logger: Logger, server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		const client = Client.require(request);

		Server.requireOwnUser(client, parameters.userIdentifier ?? "");

		const room = Server.readRoom(parameters);

		Server.requireJoinedRoom(client, room);

		const type = parameters.type ?? "";

		if (type === "") throw new ErrorResponse("Missing room account data type.", {
			errcode: ErrorCode.InvalidParameter
		});

		RoomAccountData.set(client.userIdentifier, room.roomIdentifier, type, await readJsonObject(request));

		return Response.json({});
	};

	private static async handleUserDirectorySearch(logger: Logger, server: Server, request: HomeserverRequest): Promise<Response> {
		Client.require(request);

		const body = await readJsonObject(request);
		const searchTerm = Server.readString(body.search_term, "search_term");
		const limit = body.limit === undefined
			? configuration.userDirectory.defaultLimit
			: Server.readInteger(body.limit, "limit", 1, configuration.userDirectory.maximumLimit);

		return Response.json({
			results: User.search(searchTerm, limit),
			limited: false
		});
	};

	private static splitUsersByServer(requested: Record<string, unknown>): { local: Record<string, unknown>; remote: Record<string, unknown> } {
		const local: Record<string, unknown> = {};
		const remote: Record<string, unknown> = {};

		for (const [userIdentifier, value] of Object.entries(requested)) {
			const parsed = Identifiers.parseUserIdentifier(userIdentifier);

			if (parsed && !Identifiers.isLocalServer(parsed.serverName)) remote[userIdentifier] = value;
			else local[userIdentifier] = value;
		}

		return {
			local,
			remote
		};
	};

	private static mergeKeyResponses(local: Record<string, unknown>, remote: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
		const readObjectField = (source: Record<string, unknown>, field: string): Record<string, unknown> => (
			typeof source[field] === "object" && source[field] !== null && !Array.isArray(source[field]) ? source[field] as Record<string, unknown> : {}
		);
		const merged: Record<string, unknown> = {};

		// Only the fields belonging to the operation are returned, so a claim
		// response does not gain empty device-key maps (and vice versa).
		for (const field of fields) {
			merged[field] = {
				...readObjectField(local, field),
				...readObjectField(remote, field)
			};
		}

		if ("one_time_key_counts" in local || "one_time_key_counts" in remote) {
			const counts: Record<string, number> = {};

			for (const source of [local, remote]) {
				for (const [algorithm, count] of Object.entries(readObjectField(source, "one_time_key_counts"))) {
					if (typeof count === "number" && Number.isFinite(count)) counts[algorithm] = (counts[algorithm] ?? 0) + count;
				}
			}

			merged.one_time_key_counts = counts;
		}

		merged.failures = {
			...readObjectField(local, "failures"),
			...readObjectField(remote, "failures")
		};

		return merged;
	};

	private static broadcastReceipt(logger: Logger, roomIdentifier: string, userIdentifier: string, receiptType: string, eventIdentifier: string): void {
		// The federation receipt EDU format is room -> receipt type -> user ->
		// {event_ids, data}; the room -> event -> type -> user shape is only
		// used in client /sync responses and is rejected by peer servers.
		void Federation.broadcastEdu(roomIdentifier, "m.receipt", {
			[roomIdentifier]: {
				[receiptType]: {
					[userIdentifier]: {
						event_ids: [eventIdentifier],
						data: {
							ts: Date.now()
						}
					}
				}
			}
		}).catch((error) => logger.debug("Could not broadcast receipt:", error));
	};

	private static readRoom(parameters: RouteParameters): Room {
		return Room.require(parameters.roomIdentifier ?? "");
	};

	private static requireJoinedRoom(client: Client, room: Room): void {
		Room.requireMembership(room.roomIdentifier, client.userIdentifier, "join");
	};

	private static readString(value: unknown, name: string): string {
		if (typeof value !== "string") throw new ErrorResponse(`The ${name} field must be a string.`, {
			errcode: ErrorCode.BadJson
		});

		return value;
	};

	private static readObject(value: unknown, name: string): Record<string, unknown> {
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ErrorResponse(`The ${name} field must be a JSON object.`, {
			errcode: ErrorCode.BadJson
		});

		return value as Record<string, unknown>;
	};

	private static readOptionalObject(value: unknown): Record<string, unknown> | undefined {
		if (value === undefined) return undefined;

		return Server.readObject(value, "object");
	};

	private static readStringArray(value: unknown, name: string): string[] {
		if (value === undefined) return [];

		if (!Array.isArray(value)) throw new ErrorResponse(`The ${name} field must be an array.`, {
			errcode: ErrorCode.BadJson
		});

		return value.map((item) => {
			if (typeof item !== "string") throw new ErrorResponse(`The ${name} field must only contain strings.`, {
				errcode: ErrorCode.BadJson
			});

			return item;
		});
	};

	private static readOptionalStringArray(value: unknown): string[] | undefined {
		if (value === undefined) return undefined;

		if (!Array.isArray(value)) throw new ErrorResponse("The value must be an array.", {
			errcode: ErrorCode.BadJson
		});

		return value.map((item) => {
			if (typeof item !== "string") throw new ErrorResponse("The value must only contain strings.", {
				errcode: ErrorCode.BadJson
			});

			return item;
		});
	};

	private static readEnum(value: unknown, allowedValues: readonly string[], name: string): string {
		if (typeof value !== "string" || !allowedValues.includes(value)) throw new ErrorResponse(`Invalid ${name}.`, {
			errcode: ErrorCode.InvalidParameter
		});

		return value;
	};

	private static readInteger(value: unknown, name: string, minimum: number, maximum: number): number {
		if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new ErrorResponse(`The ${name} field must be an integer.`, {
			errcode: ErrorCode.InvalidParameter
		});

		return Math.min(Math.max(value, minimum), maximum);
	};

	private static readIntegerQuery(url: URL, name: string, defaultValue: number, minimum: number, maximum: number): number {
		const value = url.searchParams.get(name);

		if (value === null) return defaultValue;

		const parsed = Number(value);

		if (!Number.isSafeInteger(parsed)) throw new ErrorResponse(`The ${name} parameter must be an integer.`, {
			errcode: ErrorCode.InvalidParameter
		});

		return Math.min(Math.max(parsed, minimum), maximum);
	};

	private static readOptionalInteger(value: string | null, name: string): number | undefined {
		if (value === null) return undefined;

		const parsed = Number(value);

		if (!Number.isSafeInteger(parsed)) throw new ErrorResponse(`Invalid ${name} token.`, {
			errcode: ErrorCode.UnknownPosition
		});

		return parsed;
	};

	// `from`/`to` in /messages and /relations accept either a numeric
	// prev_batch token or a sliding-sync `pos` issued to this device.
	private static readStreamPosition(server: Server, client: Client, value: string | null, name: string): number | undefined {
		if (value === null) return undefined;

		const fromPos = server.slidingSync.streamOrderingFromPos(client.userIdentifier, client.deviceIdentifier, value);

		if (fromPos !== undefined) return fromPos;

		return Server.readOptionalInteger(value, name);
	};

	private static readInitialState(value: unknown): Array<{ type: string; stateKey: string; content: Record<string, unknown> }> {
		if (value === undefined) return [];

		if (!Array.isArray(value)) throw new ErrorResponse("The initial_state field must be an array.", {
			errcode: ErrorCode.BadJson
		});

		return value.map((item, index) => {
			const record = Server.readObject(item, `initial_state[${index}]`);

			return {
				type: Event.validateEventType(record.type),
				stateKey: record.state_key === undefined ? "" : Event.validateStateKey(record.state_key),
				content: Server.readObject(record.content, `initial_state[${index}].content`)
			};
		});
	};

	private static readMessagesFilter(value: string | null): { types?: string[]; notTypes?: string[]; containsUrl?: boolean } {
		if (value === null) return {};

		let parsed: unknown;

		try {
			parsed = JSON.parse(value);
		} catch (error) {
			throw new ErrorResponse("The filter is not valid JSON.", {
				errcode: ErrorCode.InvalidParameter,
				cause: error
			});
		}

		const record = Server.readObject(parsed, "filter");

		return {
			types: Server.readOptionalStringArray(record.types),
			notTypes: Server.readOptionalStringArray(record.not_types),
			containsUrl: typeof record.contains_url === "boolean" ? record.contains_url : undefined
		};
	};

	private static readTransactionResponse(response: string): Record<string, unknown> {
		return parseStoredJsonObject(response);
	};

	private static hasActiveSessions(userIdentifier: string): boolean {
		const row = database.connection.prepare(`
			SELECT 1 AS found
			FROM access_tokens
			WHERE user_identifier = ?
			LIMIT 1
		`).get(userIdentifier) as unknown as { found: number } | undefined;

		return row !== undefined;
	};

	private static async resolveProfileUser(userIdentifier: string): Promise<User> {
		const parsed = Identifiers.parseUserIdentifier(userIdentifier);

		if (!parsed) throw new ErrorResponse("User not found.", {
			errcode: ErrorCode.NotFound
		});

		const normalized = Identifiers.buildUserIdentifier(parsed.localpart, parsed.serverName);

		if (Identifiers.isLocalServer(parsed.serverName)) {
			const user = User.resolve(normalized);

			if (!user || user.isDeactivated) throw new ErrorResponse("User not found.", {
				errcode: ErrorCode.NotFound
			});

			return user;
		}

		if (!configuration.federation.enabled) throw new ErrorResponse("User not found.", {
			errcode: ErrorCode.NotFound
		});

		return Federation.fetchProfile(normalized);
	};

	private static requireOwnUser(client: Client, userIdentifier: string): void {
		const user = User.resolve(userIdentifier);

		if (!user || user.userIdentifier !== client.userIdentifier) throw new ErrorResponse("Cannot access another user's data.", {
			errcode: ErrorCode.Forbidden
		});
	};

	private async handleRoute(logger: Logger, route: Route, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		try {
			const rateLimited = route.rateLimited && configuration.rateLimiting.enabled;

			if (rateLimited) this.enforceRateLimit(this.sourceAddressRateLimiter, `sourceAddress:${HomeserverRequestAugmentation.getClientAddress(request)}`);

			const federationRequest = request.path.startsWith("/_matrix/federation/") || request.path.startsWith("/_matrix/key/");

			if (!federationRequest) await Client.authenticate(request);

			if (rateLimited && request.client) this.enforceRateLimit(this.accountRateLimiter, `account:${request.client.userIdentifier}`);

			if (route.requiresAuthentication && !request.client) throw new ErrorResponse("Missing access token.", {
				errcode: ErrorCode.MissingToken,
				status: HTTPCode.Unauthorized.Status,
				statusText: HTTPCode.Unauthorized.StatusText
			});

			logger.debug(`Handling request for "${request.method} ${request.path}".`);

			const response = await route.listener(logger, this, request, parameters);

			return response ?? new ErrorResponse(`No response returned for "${request.method} ${request.path}".`, {
				errcode: ErrorCode.Unknown
			}).toResponse();
		} catch (error) {
			const parsedError: ErrorResponse =
				error instanceof ErrorResponse ? error : new ErrorResponse(
					`An unexpected error occurred: ${error instanceof Error ? `${error.name} - ${error.message}` : String(error)}`, {
					cause: error
				});

			if (parsedError.status >= HTTPCode.InternalServerError.Status) logger.error(`Error while handling request for "${request.method} ${request.path}":`, error);
			else logger.debug(`Request for "${request.method} ${request.path}" rejected with ${parsedError.errcode}.`);

			return parsedError.toResponse();
		}
	};

	private enforceRateLimit(limiter: RateLimiter, key: string): void {
		const result = limiter.consume(key);

		if (result.allowed) return;

		throw new ErrorResponse("Too many requests.", {
			errcode: ErrorCode.LimitExceeded,
			status: HTTPCode.TooManyRequests.Status,
			statusText: HTTPCode.TooManyRequests.StatusText,
			headers: {
				"Retry-After": String(Math.max(1, Math.ceil(result.retryAfterMilliseconds / 1000)))
			},
			extra: {
				retry_after_ms: result.retryAfterMilliseconds
			}
		});
	};
};
