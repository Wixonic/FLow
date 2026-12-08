import { ErrorCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";
import { BaseComponent } from "../lib/base.ts";
import { database } from "../lib/database.ts";
import { ErrorResponse } from "../lib/route.ts";

export type UserKind = "human" | "ghost" | "bot";

export interface UserRow {
	user_identifier: string;
	localpart: string;
	kind: UserKind;
	password_hash: string | null;
	display_name: string | null;
	avatar_url: string | null;
	created_at: number;
	deactivated_at: number | null;
};

export interface UserCreateOptions {
	localpart: string;
	kind?: UserKind;
	passwordHash?: string | null;
	displayName?: string | null;
};

export class User extends BaseComponent {
	readonly userIdentifier: string;
	readonly localpart: string;
	readonly kind: UserKind;
	readonly passwordHash: string | null;
	readonly displayName: string | null;
	readonly avatarUrl: string | null;
	readonly createdAt: number;
	readonly deactivatedAt: number | null;

	private constructor(row: UserRow) {
		super();

		this.userIdentifier = row.user_identifier;
		this.localpart = row.localpart;
		this.kind = row.kind;
		this.passwordHash = row.password_hash;
		this.displayName = row.display_name;
		this.avatarUrl = row.avatar_url;
		this.createdAt = row.created_at;
		this.deactivatedAt = row.deactivated_at;
	};

	static fromRow(row: UserRow): User {
		return new User(row);
	};

	static find(userIdentifier: string): User | undefined {
		const row = database.connection.prepare(`
			SELECT user_identifier, localpart, kind, password_hash, display_name, avatar_url, created_at, deactivated_at
			FROM users
			WHERE user_identifier = ?
		`).get(userIdentifier) as unknown as UserRow | undefined;

		return row ? User.fromRow(row) : undefined;
	};

	static findByLocalpart(localpart: string): User | undefined {
		const row = database.connection.prepare(`
			SELECT user_identifier, localpart, kind, password_hash, display_name, avatar_url, created_at, deactivated_at
			FROM users
			WHERE localpart = ?
		`).get(localpart.toLowerCase()) as unknown as UserRow | undefined;

		return row ? User.fromRow(row) : undefined;
	};

	static resolve(identifier: string): User | undefined {
		const trimmed = identifier.trim();

		if (trimmed.startsWith("@")) {
			const separator = trimmed.indexOf(":");
			if (separator === -1) return undefined;

			const localpart = trimmed.slice(1, separator);
			const serverName = trimmed.slice(separator + 1);

			if (serverName.toLowerCase() !== configuration.server.name) return undefined;

			return User.findByLocalpart(localpart);
		}

		return User.findByLocalpart(trimmed);
	};

	static require(userIdentifier: string): User {
		const user = User.find(userIdentifier);

		if (!user) throw new ErrorResponse("User not found.", {
			errcode: ErrorCode.NotFound
		});

		return user;
	};

	static create(options: UserCreateOptions): User {
		const localpart = User.validateLocalpart(options.localpart);
		const kind = options.kind ?? "human";

		if (kind !== "human" && kind !== "ghost" && kind !== "bot") throw new Error("Invalid user kind.");

		const userIdentifier = User.buildIdentifier(localpart);
		const createdAt = Date.now();

		try {
			database.connection.prepare(`
				INSERT INTO users (user_identifier, localpart, kind, password_hash, display_name, avatar_url, created_at, deactivated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				userIdentifier,
				localpart,
				kind,
				options.passwordHash ?? null,
				options.displayName ?? null,
				null,
				createdAt,
				null
			);
		} catch (error) {
			if (error instanceof Error && error.message.includes("UNIQUE constraint failed: users.localpart")) throw new ErrorResponse("This username is already in use.", {
				errcode: ErrorCode.UserInUse,
				cause: error
			});

			throw error;
		}

		return User.require(userIdentifier);
	};

	static buildIdentifier(localpart: string): string {
		return `@${localpart}:${configuration.server.name}`;
	};

	static normalizeLocalpart(value: string): string {
		return value.trim().toLowerCase();
	};

	static validateLocalpart(value: unknown): string {
		if (typeof value !== "string") throw new ErrorResponse("The username must be a string.", {
			errcode: ErrorCode.InvalidUsername
		});

		const localpart = User.normalizeLocalpart(value);

		if (!configuration.user.localpartPattern.test(localpart)) throw new ErrorResponse("The username contains invalid characters or has an invalid length.", {
			errcode: ErrorCode.InvalidUsername
		});

		if (configuration.user.reservedLocalparts.some((reserved) => reserved === localpart)) throw new ErrorResponse("This username is reserved.", {
			errcode: ErrorCode.InvalidUsername
		});

		for (const prefix of configuration.user.reservedLocalpartPrefixes) {
			if (localpart.startsWith(prefix)) throw new ErrorResponse("This username is reserved.", {
				errcode: ErrorCode.InvalidUsername
			});
		}

		return localpart;
	};

	static validatePassword(value: unknown): string {
		if (typeof value !== "string") throw new ErrorResponse("The password must be a string.", {
			errcode: ErrorCode.WeakPassword
		});

		if (value.length < configuration.authentication.password.minimumLength) throw new ErrorResponse(`The password must contain at least ${configuration.authentication.password.minimumLength} characters.`, {
			errcode: ErrorCode.WeakPassword
		});

		if (Buffer.byteLength(value, "utf8") > configuration.authentication.password.maximumLength) throw new ErrorResponse(`The password must not exceed ${configuration.authentication.password.maximumLength} bytes.`, {
			errcode: ErrorCode.WeakPassword
		});

		return value;
	};

	static validateDisplayName(value: unknown): string | null {
		if (value === null) return null;

		if (typeof value !== "string") throw new ErrorResponse("The display name must be a string or null.", {
			errcode: ErrorCode.InvalidParameter
		});

		if (value.length > configuration.profile.maximumDisplayNameLength) throw new ErrorResponse("The display name is too long.", {
			errcode: ErrorCode.InvalidParameter
		});

		return value;
	};

	static validateAvatarUrl(value: unknown): string | null {
		if (value === null) return null;

		if (typeof value !== "string" || !/^mxc:\/\/[^/\s]+\/[^\s]+$/.test(value)) throw new ErrorResponse("The avatar URL must be a valid mxc:// URL or null.", {
			errcode: ErrorCode.InvalidParameter
		});

		return value;
	};

	static search(searchTerm: string, limit: number): Array<Record<string, unknown>> {
		const trimmed = searchTerm.trim();

		if (trimmed === "") return [];

		const pattern = `%${trimmed.replace(/[\\%_]/g, "\\$&")}%`;

		const rows = database.connection.prepare(`
			SELECT user_identifier, display_name, avatar_url
			FROM users
			WHERE kind != 'ghost' AND deactivated_at IS NULL
				AND (localpart LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\')
			ORDER BY localpart
			LIMIT ?
		`).all(pattern, pattern, limit) as unknown as Array<{
			user_identifier: string;
			display_name: string | null;
			avatar_url: string | null;
		}>;

		return rows.map((row) => {
			const result: Record<string, unknown> = {
				user_id: row.user_identifier
			};

			if (row.display_name !== null) result.display_name = row.display_name;
			if (row.avatar_url !== null) result.avatar_url = row.avatar_url;

			return result;
		});
	};

	static updatePassword(userIdentifier: string, passwordHash: string): void {
		const result = database.connection.prepare("UPDATE users SET password_hash = ? WHERE user_identifier = ?").run(passwordHash, userIdentifier);

		if (Number(result.changes) === 0) throw new ErrorResponse("User not found.", {
			errcode: ErrorCode.NotFound
		});
	};

	static deactivate(userIdentifier: string, deactivatedAt: number = Date.now()): void {
		database.transaction(() => {
			const result = database.connection.prepare(`
				UPDATE users
				SET deactivated_at = ?, password_hash = NULL, display_name = NULL, avatar_url = NULL
				WHERE user_identifier = ?
			`).run(deactivatedAt, userIdentifier);

			if (Number(result.changes) === 0) throw new ErrorResponse("User not found.", {
				errcode: ErrorCode.NotFound
			});

			// Devices are removed with their access tokens, E2EE credentials and pending to-device messages so a deactivated account cannot come back.
			database.connection.prepare("DELETE FROM devices WHERE user_identifier = ?").run(userIdentifier);
		});
	};

	static updateDisplayName(userIdentifier: string, displayName: string | null): void {
		const result = database.connection.prepare("UPDATE users SET display_name = ? WHERE user_identifier = ?").run(displayName, userIdentifier);

		if (Number(result.changes) === 0) throw new ErrorResponse("User not found.", {
			errcode: ErrorCode.NotFound
		});
	};

	static updateAvatarUrl(userIdentifier: string, avatarUrl: string | null): void {
		const result = database.connection.prepare("UPDATE users SET avatar_url = ? WHERE user_identifier = ?").run(avatarUrl, userIdentifier);

		if (Number(result.changes) === 0) throw new ErrorResponse("User not found.", {
			errcode: ErrorCode.NotFound
		});
	};

	get isGhost(): boolean {
		return this.kind === "ghost";
	};

	get isDeactivated(): boolean {
		return this.deactivatedAt !== null;
	};

	toProfile(): Record<string, unknown> {
		const profile: Record<string, unknown> = {};

		if (this.displayName !== null) profile.displayname = this.displayName;
		if (this.avatarUrl !== null) profile.avatar_url = this.avatarUrl;

		return profile;
	};
};