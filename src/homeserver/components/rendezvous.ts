import { randomBytes } from "node:crypto";

import { ErrorCode, HTTPCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";
import { BaseComponent } from "../lib/base.ts";
import { database } from "../lib/database.ts";
import { ErrorResponse } from "../lib/route.ts";

interface RendezvousChannelRow {
	channel_identifier: string;
	data: string;
	etag: string;
	version: number;
	expires_at: number;
	updated_at: number;
};

export interface RendezvousChannel {
	channelIdentifier: string;
	data: string;
	etag: string;
	expiresAt: number;
	updatedAt: number;
};

// MSC4108 rendezvous channel: an unauthenticated, short-lived mailbox keyed
// by an unguessable URL. The creating device POSTs its first (encrypted)
// payload and receives the channel URL to embed in the QR code; the other
// device PUTs/GETs successive payloads, using ETags for optimistic
// concurrency and change detection (as matrix-js-sdk's
// MSC4108RendezvousSession does). Payloads are opaque to the server.
export class Rendezvous extends BaseComponent {
	static create(data: string): RendezvousChannel {
		Rendezvous.validatePayload(data);

		const channelIdentifier = randomBytes(24).toString("base64url");
		const etag = Rendezvous.makeEtag(1);
		const now = Date.now();
		const expiresAt = now + configuration.oauth.rendezvousTtlMilliseconds;

		database.connection.prepare(`
			INSERT INTO rendezvous_channels (channel_identifier, data, etag, version, created_at, updated_at, expires_at)
			VALUES (?, ?, ?, 1, ?, ?, ?)
		`).run(channelIdentifier, data, etag, now, now, expiresAt);

		return {
			channelIdentifier,
			data,
			etag,
			expiresAt,
			updatedAt: now
		};
	};

	static read(channelIdentifier: string): RendezvousChannel | undefined {
		const row = Rendezvous.findLive(channelIdentifier);

		if (!row) return undefined;

		return {
			channelIdentifier: row.channel_identifier,
			data: row.data,
			etag: row.etag,
			expiresAt: Number(row.expires_at),
			updatedAt: Number(row.updated_at)
		};
	};

	static write(channelIdentifier: string, data: string, ifMatch: string | undefined): RendezvousChannel {
		Rendezvous.validatePayload(data);

		return database.transaction(() => {
			const row = Rendezvous.findLive(channelIdentifier);

			if (!row) throw Rendezvous.notFound();

			if (ifMatch !== undefined && ifMatch !== row.etag) throw new ErrorResponse("Rendezvous channel was modified concurrently.", {
				errcode: ErrorCode.InvalidParameter,
				status: HTTPCode.PreconditionFailed.Status
			});

			const version = Number(row.version) + 1;
			const etag = Rendezvous.makeEtag(version);
			const updatedAt = Date.now();

			database.connection.prepare(`
				UPDATE rendezvous_channels SET data = ?, etag = ?, version = ?, updated_at = ? WHERE channel_identifier = ?
			`).run(data, etag, version, updatedAt, channelIdentifier);

			return {
				channelIdentifier,
				data,
				etag,
				expiresAt: Number(row.expires_at),
				updatedAt
			};
		});
	};

	static delete(channelIdentifier: string): void {
		database.connection.prepare("DELETE FROM rendezvous_channels WHERE channel_identifier = ?").run(channelIdentifier);
	};

	static cleanupExpired(): void {
		database.connection.prepare("DELETE FROM rendezvous_channels WHERE expires_at <= ?").run(Date.now());
	};

	private static findLive(channelIdentifier: string): RendezvousChannelRow | undefined {
		const row = database.connection.prepare(`
			SELECT channel_identifier, data, etag, version, expires_at, updated_at
			FROM rendezvous_channels
			WHERE channel_identifier = ?
		`).get(channelIdentifier) as unknown as RendezvousChannelRow | undefined;

		if (!row) return undefined;

		if (Number(row.expires_at) <= Date.now()) {
			Rendezvous.delete(channelIdentifier);

			return undefined;
		}

		return row;
	};

	private static validatePayload(data: string): void {
		if (Buffer.byteLength(data, "utf8") > configuration.oauth.rendezvousMaximumPayloadBytes) throw new ErrorResponse("Rendezvous payload is too large.", {
			errcode: ErrorCode.TooLarge
		});
	};

	private static makeEtag(version: number): string {
		return `"${version}-${randomBytes(9).toString("base64url")}"`;
	};

	private static notFound(): ErrorResponse {
		return new ErrorResponse("Rendezvous channel not found.", {
			errcode: ErrorCode.NotFound
		});
	};
};
