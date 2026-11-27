import { randomBytes } from "node:crypto";

import { ErrorCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";
import { BaseComponent } from "../lib/base.ts";
import { database } from "../lib/database.ts";
import { ErrorResponse } from "../lib/route.ts";

export interface DeviceRow {
	user_identifier: string;
	device_identifier: string;
	display_name: string | null;
	created_at: number;
	last_seen_at: number;
};

export interface DeviceInformation {
	device_id: string;
	display_name?: string;
	last_seen_ts?: number;
};

export class Device extends BaseComponent {
	readonly userIdentifier: string;
	readonly deviceIdentifier: string;
	readonly displayName: string | null;
	readonly createdAt: number;
	readonly lastSeenAt: number;

	private constructor(row: DeviceRow) {
		super();

		this.userIdentifier = row.user_identifier;
		this.deviceIdentifier = row.device_identifier;
		this.displayName = row.display_name;
		this.createdAt = row.created_at;
		this.lastSeenAt = row.last_seen_at;
	};

	static fromRow(row: DeviceRow): Device {
		return new Device(row);
	};

	static generateIdentifier(): string {
		return randomBytes(configuration.authentication.deviceIdentifierBytes).toString("hex").toUpperCase();
	};

	static validateIdentifier(value: unknown): string {
		if (typeof value !== "string" || !configuration.authentication.deviceIdentifierPattern.test(value)) throw new ErrorResponse("Invalid device identifier.", {
			errcode: ErrorCode.InvalidParameter
		});

		return value;
	};

	static find(userIdentifier: string, deviceIdentifier: string): Device | undefined {
		const row = database.connection.prepare(`
			SELECT user_identifier, device_identifier, display_name, created_at, last_seen_at
			FROM devices
			WHERE user_identifier = ? AND device_identifier = ?
		`).get(userIdentifier, deviceIdentifier) as unknown as DeviceRow | undefined;

		return row ? Device.fromRow(row) : undefined;
	};

	static require(userIdentifier: string, deviceIdentifier: string): Device {
		const device = Device.find(userIdentifier, deviceIdentifier);

		if (!device) throw new ErrorResponse("Device not found.", {
			errcode: ErrorCode.NotFound
		});

		return device;
	};

	static list(userIdentifier: string): Device[] {
		const rows = database.connection.prepare(`
			SELECT user_identifier, device_identifier, display_name, created_at, last_seen_at
			FROM devices
			WHERE user_identifier = ?
			ORDER BY created_at, device_identifier
		`).all(userIdentifier) as unknown as DeviceRow[];

		return rows.map((row) => Device.fromRow(row));
	};

	static upsert(userIdentifier: string, deviceIdentifier: string, displayName: string | null | undefined, now: number): void {
		database.connection.prepare(`
			INSERT INTO devices (user_identifier, device_identifier, display_name, created_at, last_seen_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (user_identifier, device_identifier) DO UPDATE SET
				display_name = COALESCE(excluded.display_name, devices.display_name),
				last_seen_at = excluded.last_seen_at
		`).run(userIdentifier, deviceIdentifier, displayName ?? null, now, now);
	};

	static updateDisplayName(userIdentifier: string, deviceIdentifier: string, displayName: string | null): void {
		const result = database.connection.prepare(`
			UPDATE devices
			SET display_name = ?
			WHERE user_identifier = ? AND device_identifier = ?
		`).run(displayName, userIdentifier, deviceIdentifier);

		if (Number(result.changes) === 0) throw new ErrorResponse("Device not found.", {
			errcode: ErrorCode.NotFound
		});
	};

	static delete(userIdentifier: string, deviceIdentifier: string): void {
		const result = database.connection.prepare(`
			DELETE FROM devices
			WHERE user_identifier = ? AND device_identifier = ?
		`).run(userIdentifier, deviceIdentifier);

		if (Number(result.changes) === 0) throw new ErrorResponse("Device not found.", {
			errcode: ErrorCode.NotFound
		});
	};

	toInformation(): DeviceInformation {
		const information: DeviceInformation = {
			device_id: this.deviceIdentifier,
			last_seen_ts: this.lastSeenAt
		};

		if (this.displayName !== null) information.display_name = this.displayName;

		return information;
	};
};