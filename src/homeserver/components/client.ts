import { ErrorCode, HTTPCode } from "../../shared/error.ts";
import type { Logger } from "../../shared/logger.ts";

import { changeNotifier } from "../lib/change-notifier.ts";
import { database } from "../lib/database.ts";
import { BaseComponent } from "../lib/base.ts";
import type { HomeserverRequest } from "../lib/request.ts";
import { ErrorResponse } from "../lib/route.ts";

import { AccessToken } from "./access-token.ts";
import { Device } from "./device.ts";
import { User } from "./user.ts";

export interface ClientOptions {
	userIdentifier: string;
	deviceIdentifier: string;
};

export interface ClientCreateOptions {
	userIdentifier: string;
	deviceIdentifier?: string;
	deviceDisplayName?: string | null;
};

export interface ClientCredentials {
	client: Client;
	accessToken: string;
};

const accessTokenTouchIntervalMilliseconds = 60_000;

export class Client extends BaseComponent {
	readonly userIdentifier: string;
	readonly deviceIdentifier: string;

	private constructor(options: ClientOptions, inheritedLogger?: Logger) {
		super(inheritedLogger);

		this.userIdentifier = options.userIdentifier;
		this.deviceIdentifier = options.deviceIdentifier;
	};

	static async authenticate(request: HomeserverRequest): Promise<Client | undefined> {
		const accessToken = Client.readAccessToken(request);

		if (!accessToken) {
			request.client = undefined;

			return undefined;
		}

		const tokenRow = AccessToken.find(accessToken);

		if (!tokenRow) throw new ErrorResponse("Unknown access token.", {
			errcode: ErrorCode.UnknownToken,
			status: HTTPCode.Unauthorized.Status,
			statusText: HTTPCode.Unauthorized.StatusText
		});

		const now = Date.now();

		if (tokenRow.expires_at !== null && tokenRow.expires_at <= now) {
			AccessToken.delete(tokenRow.token_hash);

			throw new ErrorResponse("This access token has expired.", {
				errcode: ErrorCode.UnknownToken,
				status: HTTPCode.Unauthorized.Status,
				statusText: HTTPCode.Unauthorized.StatusText
			});
		}

		const user = User.find(tokenRow.user_identifier);

		if (!user || user.isGhost || user.isDeactivated) throw new ErrorResponse("Unknown access token.", {
			errcode: ErrorCode.UnknownToken,
			status: HTTPCode.Unauthorized.Status,
			statusText: HTTPCode.Unauthorized.StatusText
		});

		if (now - tokenRow.last_used_at >= accessTokenTouchIntervalMilliseconds) AccessToken.touch(tokenRow.token_hash, now);

		const client = new Client({
			userIdentifier: tokenRow.user_identifier,
			deviceIdentifier: tokenRow.device_identifier
		});

		request.client = client;

		return client;
	};

	static require(request: HomeserverRequest): Client {
		if (!request.client) throw new ErrorResponse("Missing access token.", {
			errcode: ErrorCode.MissingToken,
			status: HTTPCode.Unauthorized.Status,
			statusText: HTTPCode.Unauthorized.StatusText
		});

		return request.client;
	};

	static create(options: ClientCreateOptions, inheritedLogger?: Logger): ClientCredentials {
		const deviceIdentifier = options.deviceIdentifier ?? Device.generateIdentifier();

		Device.validateIdentifier(deviceIdentifier);

		const accessToken = AccessToken.generate();
		const tokenHash = AccessToken.hash(accessToken);
		const now = Date.now();

		database.transaction(() => {
			Device.upsert(options.userIdentifier, deviceIdentifier, options.deviceDisplayName, now);
			AccessToken.deleteForDevice(options.userIdentifier, deviceIdentifier);
			AccessToken.insert(tokenHash, options.userIdentifier, deviceIdentifier, now);
		});

		changeNotifier.notify();

		const client = new Client({
			userIdentifier: options.userIdentifier,
			deviceIdentifier
		}, inheritedLogger);

		client.logger.debug(`Session created for "${client.userIdentifier}" on device "${client.deviceIdentifier}".`);

		return {
			client,
			accessToken
		};
	};

	static revoke(accessToken: string): boolean {
		return AccessToken.delete(AccessToken.hash(accessToken));
	};

	static revokeFromRequest(request: HomeserverRequest): boolean {
		const accessToken = Client.readAccessToken(request);

		if (!accessToken) return false;

		return Client.revoke(accessToken);
	};

	static revokeAll(userIdentifier: string): number {
		return AccessToken.deleteForUser(userIdentifier);
	};

	static revokeAllExceptDevice(userIdentifier: string, deviceIdentifier: string): number {
		return AccessToken.deleteForUserExceptDevice(userIdentifier, deviceIdentifier);
	};

	static revokeDevice(userIdentifier: string, deviceIdentifier: string): number {
		return AccessToken.deleteForDevice(userIdentifier, deviceIdentifier);
	};

	private static readAccessToken(request: HomeserverRequest): string | undefined {
		const header = request.headers.get("authorization");

		if (header !== null) {
			const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
			const accessToken = match?.[1];

			if (!accessToken) throw new ErrorResponse("Invalid Authorization header.", {
				errcode: ErrorCode.UnknownToken,
				status: HTTPCode.Unauthorized.Status,
				statusText: HTTPCode.Unauthorized.StatusText
			});

			return accessToken;
		}

		return new URL(request.url).searchParams.get("access_token") || undefined;
	};
};