import { createHash, randomBytes } from "node:crypto";

import { configuration } from "../config.ts";
import { database } from "../lib/database.ts";

export interface AccessTokenRow {
	token_hash: string;
	user_identifier: string;
	device_identifier: string;
	created_at: number;
	expires_at: number | null;
	last_used_at: number;
};

export class AccessToken {
	static generate(): string {
		return `${configuration.authentication.tokenPrefix}${randomBytes(configuration.authentication.tokenBytes).toString("base64url")}`;
	};

	static hash(accessToken: string): string {
		return createHash("sha256").update(accessToken, "utf8").digest("hex");
	};

	static find(accessToken: string): AccessTokenRow | undefined {
		const tokenHash = AccessToken.hash(accessToken);

		const row = database.connection.prepare(`
			SELECT token_hash, user_identifier, device_identifier, created_at, expires_at, last_used_at
			FROM access_tokens
			WHERE token_hash = ?
		`).get(tokenHash) as unknown as AccessTokenRow | undefined;

		return row;
	};

	static insert(tokenHash: string, userIdentifier: string, deviceIdentifier: string, now: number): void {
		database.connection.prepare(`
			INSERT INTO access_tokens (token_hash, user_identifier, device_identifier, created_at, expires_at, last_used_at)
			VALUES (?, ?, ?, ?, ?, ?)
		`).run(tokenHash, userIdentifier, deviceIdentifier, now, null, now);
	};

	static touch(tokenHash: string, now: number): void {
		database.connection.prepare("UPDATE access_tokens SET last_used_at = ? WHERE token_hash = ?").run(now, tokenHash);
	};

	static delete(tokenHash: string): boolean {
		const result = database.connection.prepare("DELETE FROM access_tokens WHERE token_hash = ?").run(tokenHash);

		return Number(result.changes) > 0;
	};

	static deleteForDevice(userIdentifier: string, deviceIdentifier: string): number {
		const result = database.connection.prepare(`
			DELETE FROM access_tokens
			WHERE user_identifier = ? AND device_identifier = ?
		`).run(userIdentifier, deviceIdentifier);

		return Number(result.changes);
	};

	static deleteForUser(userIdentifier: string): number {
		const result = database.connection.prepare("DELETE FROM access_tokens WHERE user_identifier = ?").run(userIdentifier);

		return Number(result.changes);
	};

	static deleteForUserExceptDevice(userIdentifier: string, deviceIdentifier: string): number {
		const result = database.connection.prepare(`
			DELETE FROM access_tokens
			WHERE user_identifier = ? AND device_identifier != ?
		`).run(userIdentifier, deviceIdentifier);

		return Number(result.changes);
	};
};