import { ErrorCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";
import { BaseComponent } from "../lib/base.ts";
import { database } from "../lib/database.ts";
import { Identifiers } from "../lib/identifiers.ts";
import { ErrorResponse } from "../lib/route.ts";

export type UserKind = "human" | "ghost" | "bot" | "remote";

export interface UserRow {
	user_identifier: string;
	server_name: string;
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

const userIdentifierPattern = /^@[^:\s]{1,255}:[^\s]{1,255}$/;

export class User extends BaseComponent {
	readonly userIdentifier: string;
	readonly serverName: string;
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
		this.serverName = row.server_name;
		this.localpart = row.localpart;
		this.kind = row.kind;
		this.passwordHash = row.password_hash;
		this.displayName = row.display_name;
		this.avatarUrl = row.avatar_url;
		this.createdAt = Number(row.created_at);
		this.deactivatedAt = row.deactivated_at;
	};

	static fromRow(row: UserRow): User {
		return new User(row);
	};

	static find(userIdentifier: string): User | undefined {
		const row = database.connection.prepare(`
			SELECT user_identifier, server_name, localpart, kind, password_hash, display_name, avatar_url, created_at, deactivated_at
			FROM users
			WHERE user_identifier = ?
		`).get(userIdentifier) as unknown as UserRow | undefined;

		return row ? User.fromRow(row) : undefined;
	};

	static findByLocalpart(localpart: string): User | undefined {
		const row = database.connection.prepare(`
			SELECT user_identifier, server_name, localpart, kind, password_hash, display_name, avatar_url, created_at, deactivated_at
			FROM users
			WHERE server_name = ? AND localpart = ?
		`).get(configuration.server.name, localpart.toLowerCase()) as unknown as UserRow | undefined;

		return row ? User.fromRow(row) : undefined;
	};

	static resolve(identifier: string): User | undefined {
		const trimmed = identifier.trim();

		if (trimmed.startsWith("@")) {
			const parsed = Identifiers.parseUserIdentifier(trimmed);

			if (!parsed) return undefined;

			if (Identifiers.isLocalServer(parsed.serverName)) return User.findByLocalpart(parsed.localpart);

			return User.find(Identifiers.buildUserIdentifier(parsed.localpart, parsed.serverName));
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

	static ensure(userIdentifier: string): User {
		const user = User.resolve(userIdentifier);

		if (user) return user;

		return User.ensureRemote(userIdentifier);
	};

	static ensureRemote(userIdentifier: string): User {
		const existing = User.find(userIdentifier);

		if (existing) return existing;

		const trimmed = userIdentifier.trim();

		if (!userIdentifierPattern.test(trimmed)) throw new ErrorResponse("Invalid user identifier.", {
			errcode: ErrorCode.InvalidParameter
		});

		const parsed = Identifiers.parseUserIdentifier(trimmed);

		if (!parsed) throw new ErrorResponse("Invalid user identifier.", {
			errcode: ErrorCode.InvalidParameter
		});

		try {
			Identifiers.validateServerName(parsed.serverName);
		} catch (error) {
			throw new ErrorResponse("Invalid user identifier.", {
				errcode: ErrorCode.InvalidParameter,
				cause: error
			});
		}

		if (Identifiers.isLocalServer(parsed.serverName)) throw new ErrorResponse("Local users must be created explicitly.", {
			errcode: ErrorCode.NotFound
		});

		const normalizedIdentifier = Identifiers.buildUserIdentifier(parsed.localpart, parsed.serverName);

		database.connection.prepare(`
			INSERT INTO users (user_identifier, server_name, localpart, kind, password_hash, display_name, avatar_url, created_at, deactivated_at)
			VALUES (?, ?, ?, 'remote', NULL, NULL, NULL, ?, NULL)
			ON CONFLICT (user_identifier) DO NOTHING
		`).run(normalizedIdentifier, parsed.serverName, parsed.localpart, Date.now());

		const user = User.find(normalizedIdentifier);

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
				INSERT INTO users (user_identifier, server_name, localpart, kind, password_hash, display_name, avatar_url, created_at, deactivated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				userIdentifier,
				configuration.server.name,
				localpart,
				kind,
				options.passwordHash ?? null,
				options.displayName ?? null,
				null,
				createdAt,
				null
			);
		} catch (error) {
			if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) throw new ErrorResponse("This username is already in use.", {
				errcode: ErrorCode.UserInUse,
				cause: error
			});

			throw error;
		}

		return User.require(userIdentifier);
	};

	static buildIdentifier(localpart: string): string {
		return Identifiers.buildUserIdentifier(localpart, configuration.server.name);
	};

	// Internal provisioning for the Discord bridge. These bypass the reserved localpart checks on purpose: they are only reachable from the loopback HMAC internal API, never from public registration.
	static ensureSystem(displayName: string | null = "FLow Bridge", avatarUrl: string | null = null): User {
		const existing = User.findByLocalpart("system");

		if (existing) {
			if (existing.kind !== "bot") throw new Error("The system user already exists with a different kind.");
			if (displayName !== null && existing.displayName !== displayName) User.updateDisplayName(existing.userIdentifier, displayName);
			if (avatarUrl !== null && existing.avatarUrl !== avatarUrl) User.updateAvatarUrl(existing.userIdentifier, avatarUrl);
			return User.require(existing.userIdentifier);
		}

		database.connection.prepare(`
			INSERT INTO users (user_identifier, server_name, localpart, kind, password_hash, display_name, avatar_url, created_at, deactivated_at)
			VALUES (?, ?, ?, 'bot', NULL, ?, ?, ?, NULL)
		`).run(User.buildIdentifier("system"), configuration.server.name, "system", displayName, avatarUrl, Date.now());

		return User.require(User.buildIdentifier("system"));
	};

	static ensureGhost(localpart: string, displayName: string | null = null, avatarUrl: string | null = null): User {
		if (!/^_discord_\d{1,32}$/.test(localpart)) throw new ErrorResponse("Invalid ghost localpart.", {
			errcode: ErrorCode.InvalidUsername
		});

		if (avatarUrl !== null) User.validateAvatarUrl(avatarUrl);
		if (displayName !== null) User.validateDisplayName(displayName);

		const existing = User.findByLocalpart(localpart);

		if (existing) {
			if (existing.kind !== "ghost") throw new Error("This localpart already exists with a different kind.");
			if (displayName !== null && existing.displayName !== displayName) User.updateDisplayName(existing.userIdentifier, displayName);
			if (avatarUrl !== null && existing.avatarUrl !== avatarUrl) User.updateAvatarUrl(existing.userIdentifier, avatarUrl);
			return User.require(existing.userIdentifier);
		}

		database.connection.prepare(`
			INSERT INTO users (user_identifier, server_name, localpart, kind, password_hash, display_name, avatar_url, created_at, deactivated_at)
			VALUES (?, ?, ?, 'ghost', NULL, ?, ?, ?, NULL)
		`).run(User.buildIdentifier(localpart), configuration.server.name, localpart, displayName, avatarUrl, Date.now());

		return User.require(User.buildIdentifier(localpart));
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
			WHERE server_name = ? AND kind != 'ghost' AND deactivated_at IS NULL
				AND (localpart LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\')
			ORDER BY localpart
			LIMIT ?
		`).all(configuration.server.name, pattern, pattern, limit) as unknown as Array<{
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

	static updateProfile(userIdentifier: string, displayName: string | null, avatarUrl: string | null): void {
		const result = database.connection.prepare(`
			UPDATE users
			SET display_name = ?, avatar_url = ?
			WHERE user_identifier = ?
		`).run(displayName, avatarUrl, userIdentifier);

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

	get isBot(): boolean {
		return this.kind === "bot";
	};

	get isRemote(): boolean {
		return this.kind === "remote";
	};

	get isLocal(): boolean {
		return this.serverName === configuration.server.name;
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