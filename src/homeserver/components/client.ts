import { createHash, randomBytes } from "node:crypto";

import { ErrorCode, HTTPCode } from "../../shared/error.ts";
import type { Logger } from "../../shared/logger.ts";

import { configuration } from "../config.ts";
import { BaseComponent } from "../lib/base.ts";
import type { HomeserverRequest } from "../lib/request.ts";
import { ErrorResponse } from "../lib/route.ts";

export interface ClientOptions {
	userIdentifier: string;
	deviceIdentifier?: string;
	displayName?: string;
};

export interface ClientCredentials {
	client: Client;
	accessToken: string;
};

export class Client extends BaseComponent {
	// TODO(0.2): replace with the SQLite `access_tokens` table.
	private static readonly sessions = new Map<string, Client>();

	readonly userIdentifier: string;
	readonly deviceIdentifier: string;
	readonly displayName: string | undefined;
	readonly createdAt: number;

	private constructor(options: ClientOptions, inheritedLogger?: Logger) {
		super(inheritedLogger);

		this.userIdentifier = options.userIdentifier;
		this.deviceIdentifier = options.deviceIdentifier ?? randomBytes(configuration.authentication.deviceIdentifierBytes).toString("hex").toUpperCase();
		this.displayName = options.displayName;
		this.createdAt = Date.now();
	};

	static async authenticate(request: HomeserverRequest): Promise<Client | undefined> {
		const client = await Client.fromRequest(request);

		request.client = client;

		return client;
	};

	static async fromRequest(request: HomeserverRequest): Promise<Client | undefined> {
		const accessToken = Client.readAccessToken(request);
		if (!accessToken) return undefined;

		const client = Client.sessions.get(Client.hashAccessToken(accessToken));

		if (!client) throw new ErrorResponse("Unknown access token.", {
			errcode: ErrorCode.UnknownToken,
			status: HTTPCode.Unauthorized.Status,
			statusText: HTTPCode.Unauthorized.StatusText
		});

		return client;
	};

	static create(options: ClientOptions, inheritedLogger?: Logger): ClientCredentials {
		const client = new Client(options, inheritedLogger);

		// At most one active access token per device.
		for (const [hash, existing] of Client.sessions) {
			if (existing.userIdentifier === client.userIdentifier && existing.deviceIdentifier === client.deviceIdentifier) Client.sessions.delete(hash);
		}

		const accessToken = `${configuration.authentication.tokenPrefix}${randomBytes(configuration.authentication.tokenBytes).toString("base64url")}`;

		Client.sessions.set(Client.hashAccessToken(accessToken), client);
		client.logger.debug(`Session created for "${client.userIdentifier}" on device "${client.deviceIdentifier}".`);

		return { client, accessToken };
	};

	static revoke(accessToken: string): boolean {
		return Client.sessions.delete(Client.hashAccessToken(accessToken));
	};

	static revokeAll(userIdentifier: string): number {
		let revoked = 0;

		for (const [hash, client] of Client.sessions) {
			if (client.userIdentifier !== userIdentifier) continue;

			Client.sessions.delete(hash);
			revoked++;
		}

		return revoked;
	};

	static find(userIdentifier: string): Client[] {
		return [...Client.sessions.values()].filter((client) => client.userIdentifier === userIdentifier);
	};

	static require(request: HomeserverRequest): Client {
		if (!request.client) throw new ErrorResponse("Missing access token.", {
			errcode: ErrorCode.MissingToken,
			status: HTTPCode.Unauthorized.Status,
			statusText: HTTPCode.Unauthorized.StatusText
		});

		return request.client;
	};

	private static hashAccessToken(accessToken: string): string {
		return createHash("sha256").update(accessToken, "utf8").digest("hex");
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