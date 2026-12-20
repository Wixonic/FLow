import { canonicalJson } from "../../shared/canonical-json.ts";
import { ErrorCode } from "../../shared/error.ts";
import { logger } from "../../shared/logger.ts";

import { BaseComponent } from "../lib/base.ts";
import { changeNotifier } from "../lib/change-notifier.ts";
import { database } from "../lib/database.ts";
import { Federation } from "../lib/federation.ts";
import { Identifiers } from "../lib/identifiers.ts";
import { parseStoredJsonObject } from "../lib/json.ts";
import { ErrorResponse } from "../lib/route.ts";
import { stream } from "../lib/stream.ts";

export interface ToDeviceEvent {
	type: string;
	sender: string;
	content: Record<string, unknown>;
};

interface DeviceKeyRow {
	device_identifier: string;
	content: string;
	display_name: string | null;
};

interface RoomKeyVersionRow {
	version: string;
	algorithm: string;
	auth_data: string;
	etag: number;
};

interface RoomKeyRow {
	room_identifier: string;
	session_identifier: string;
	content: string;
};

interface RoomKeyScope {
	version?: string;
	roomIdentifier?: string;
	sessionIdentifier?: string;
};

interface OneTimeKeyRow {
	algorithm: string;
	key_identifier: string;
	key_content: string;
};

interface OneTimeKeyCountRow {
	algorithm: string;
	count: number;
};

interface CrossSigningRow {
	key_type: string;
	content: string;
};

interface ToDeviceRow {
	stream_ordering: number;
	type: string;
	sender: string;
	content: string;
};

const maximumOneTimeKeysPerUpload = 1000;

export class Encryption extends BaseComponent {
	static requireObject(value: unknown, description: string): Record<string, unknown> {
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ErrorResponse(`${description} must be a JSON object.`, {
			errcode: ErrorCode.BadJson
		});

		return value as Record<string, unknown>;
	};

	static uploadDeviceKeys(userIdentifier: string, deviceIdentifier: string, deviceKeys: Record<string, unknown>): void {
		if (deviceKeys.user_id !== userIdentifier) throw new ErrorResponse("The device keys belong to another user.", {
			errcode: ErrorCode.Forbidden
		});

		if (deviceKeys.device_id !== deviceIdentifier) throw new ErrorResponse("The device keys belong to another device.", {
			errcode: ErrorCode.Forbidden
		});

		if (!Array.isArray(deviceKeys.algorithms)) throw new ErrorResponse("The algorithms field must be an array.", {
			errcode: ErrorCode.BadJson
		});

		Encryption.requireObject(deviceKeys.keys, "The keys field");

		if (deviceKeys.signatures !== undefined) Encryption.requireObject(deviceKeys.signatures, "The signatures field");

		const existing = database.connection.prepare(`
			SELECT content
			FROM e2ee_device_keys
			WHERE user_identifier = ? AND device_identifier = ?
		`).get(userIdentifier, deviceIdentifier) as unknown as { content: string } | undefined;

		// Clients periodically re-upload their identity keys, usually without the cross-signing signatures that were merged in via /keys/signatures/upload when the device was verified.
		// Replacing the stored object wholesale would silently drop that verification, so preserve previously uploaded signatures while the underlying keys are unchanged.
		// A signature is only valid or the exact key material it was computed over, so signatures are not carried over to different keys.
		const mergedKeys = existing === undefined
			? deviceKeys
			: Encryption.mergeKeySignatures(parseStoredJsonObject(existing.content), deviceKeys);
		const serialized = JSON.stringify(mergedKeys);

		if (existing !== undefined && canonicalJson(parseStoredJsonObject(existing.content)) === canonicalJson(mergedKeys)) return;

		let streamOrdering = 0;

		database.transaction(() => {
			streamOrdering = stream.next();

			database.connection.prepare(`
				INSERT INTO e2ee_device_keys (user_identifier, device_identifier, content, stream_ordering)
				VALUES (?, ?, ?, ?)
				ON CONFLICT (user_identifier, device_identifier) DO UPDATE SET
					content = excluded.content,
					stream_ordering = excluded.stream_ordering
			`).run(userIdentifier, deviceIdentifier, serialized, streamOrdering);

			database.connection.prepare("INSERT INTO device_list_changes (user_identifier, stream_ordering) VALUES (?, ?)").run(userIdentifier, streamOrdering);
		});

		void Federation.broadcastDeviceListUpdate(userIdentifier, deviceIdentifier, streamOrdering, mergedKeys).catch((error) => logger.clone("[Federation]").debug(`Could not broadcast device keys for "${userIdentifier}":`, error));

		changeNotifier.notify();
	};

	static uploadOneTimeKeys(userIdentifier: string, deviceIdentifier: string, oneTimeKeys: Record<string, unknown>): void {
		const entries = Object.entries(oneTimeKeys);

		if (entries.length > maximumOneTimeKeysPerUpload) throw new ErrorResponse("Too many one-time keys in a single upload.", {
			errcode: ErrorCode.TooLarge
		});

		database.transaction(() => {
			const statement = database.connection.prepare(`
				INSERT INTO e2ee_one_time_keys (user_identifier, device_identifier, algorithm, key_identifier, key_content, claimed_at)
				VALUES (?, ?, ?, ?, ?, NULL)
				ON CONFLICT (user_identifier, device_identifier, algorithm, key_identifier) DO NOTHING
			`);

			for (const [keyIdentifier, keyContent] of entries) {
				const separator = keyIdentifier.indexOf(":");

				if (separator <= 0 || separator === keyIdentifier.length - 1) throw new ErrorResponse("Invalid one-time key identifier.", {
					errcode: ErrorCode.InvalidParameter
				});

				const algorithm = keyIdentifier.slice(0, separator);
				const identifier = keyIdentifier.slice(separator + 1);

				if (typeof keyContent !== "object" || keyContent === null) throw new ErrorResponse("Invalid one-time key content.", {
					errcode: ErrorCode.BadJson
				});

				statement.run(userIdentifier, deviceIdentifier, algorithm, identifier, JSON.stringify(keyContent));
			}
		});
	};

	static uploadFallbackKeys(userIdentifier: string, deviceIdentifier: string, fallbackKeys: Record<string, unknown>): void {
		database.transaction(() => {
			const statement = database.connection.prepare(`
				INSERT INTO e2ee_fallback_keys (user_identifier, device_identifier, algorithm, key_identifier, key_content, used)
				VALUES (?, ?, ?, ?, ?, 0)
				ON CONFLICT (user_identifier, device_identifier, algorithm) DO UPDATE SET
					key_identifier = excluded.key_identifier,
					key_content = excluded.key_content,
					used = CASE WHEN e2ee_fallback_keys.key_content = excluded.key_content THEN e2ee_fallback_keys.used ELSE 0 END
			`);

			for (const [keyIdentifier, keyContent] of Object.entries(fallbackKeys)) {
				const separator = keyIdentifier.indexOf(":");

				if (separator <= 0 || separator === keyIdentifier.length - 1) throw new ErrorResponse("Invalid fallback key identifier.", {
					errcode: ErrorCode.InvalidParameter
				});

				const content = Encryption.requireObject(keyContent, "The fallback key content");

				if (typeof content.key !== "string") throw new ErrorResponse("Invalid fallback key content.", {
					errcode: ErrorCode.BadJson
				});

				statement.run(userIdentifier, deviceIdentifier, keyIdentifier.slice(0, separator), keyIdentifier.slice(separator + 1), JSON.stringify(content));
			}
		});
	};

	static unusedFallbackKeyTypes(userIdentifier: string, deviceIdentifier: string): string[] {
		const rows = database.connection.prepare(`
			SELECT algorithm
			FROM e2ee_fallback_keys
			WHERE user_identifier = ? AND device_identifier = ? AND used = 0
			ORDER BY algorithm
		`).all(userIdentifier, deviceIdentifier) as unknown as Array<{ algorithm: string }>;

		return rows.map((row) => row.algorithm);
	};

	static countOneTimeKeys(userIdentifier: string, deviceIdentifier: string): Record<string, number> {
		const rows = database.connection.prepare(`
			SELECT algorithm, COUNT(*) AS count
			FROM e2ee_one_time_keys
			WHERE user_identifier = ? AND device_identifier = ? AND claimed_at IS NULL
			GROUP BY algorithm
		`).all(userIdentifier, deviceIdentifier) as unknown as OneTimeKeyCountRow[];

		const counts: Record<string, number> = {};

		for (const row of rows) counts[row.algorithm] = Number(row.count);

		return counts;
	};

	static queryDeviceKeys(requestedUsers: Record<string, unknown>, requesterUserIdentifier?: string): Record<string, unknown> {
		const deviceKeys: Record<string, Record<string, unknown>> = {};
		const masterKeys: Record<string, unknown> = {};
		const selfSigningKeys: Record<string, unknown> = {};
		const userSigningKeys: Record<string, unknown> = {};

		for (const [userIdentifier, requestedDevices] of Object.entries(requestedUsers)) {
			if (!Array.isArray(requestedDevices)) throw new ErrorResponse("The requested device list must be an array.", {
				errcode: ErrorCode.BadJson
			});

			const deviceIdentifiers = requestedDevices.filter((deviceIdentifier): deviceIdentifier is string => typeof deviceIdentifier === "string");

			const rows = deviceIdentifiers.length === 0
				? database.connection.prepare(`
					SELECT k.device_identifier, k.content, d.display_name
					FROM e2ee_device_keys k
					LEFT JOIN devices d ON d.user_identifier = k.user_identifier AND d.device_identifier = k.device_identifier
					WHERE k.user_identifier = ?
					ORDER BY k.device_identifier
				`).all(userIdentifier) as unknown as DeviceKeyRow[]
				: database.connection.prepare(`
					SELECT k.device_identifier, k.content, d.display_name
					FROM e2ee_device_keys k
					LEFT JOIN devices d ON d.user_identifier = k.user_identifier AND d.device_identifier = k.device_identifier
					WHERE k.user_identifier = ? AND k.device_identifier IN (${deviceIdentifiers.map(() => "?").join(", ")})
					ORDER BY k.device_identifier
				`).all(userIdentifier, ...deviceIdentifiers) as unknown as DeviceKeyRow[];

			if (rows.length > 0) {
				const devices: Record<string, unknown> = {};

				for (const row of rows) {
					const device = parseStoredJsonObject(row.content);

					if (row.display_name !== null) device.unsigned = {
						...Encryption.optionalObject(device.unsigned),
						device_display_name: row.display_name
					};

					devices[row.device_identifier] = device;
				}

				deviceKeys[userIdentifier] = devices;
			}

			const crossSigningRows = database.connection.prepare(`
				SELECT key_type, content
				FROM e2ee_cross_signing
				WHERE user_identifier = ?
			`).all(userIdentifier) as unknown as CrossSigningRow[];

			for (const row of crossSigningRows) {
				const content = parseStoredJsonObject(row.content);

				if (row.key_type === "master") masterKeys[userIdentifier] = content;
				else if (row.key_type === "self_signing") selfSigningKeys[userIdentifier] = content;
				else if (row.key_type === "user_signing" && requesterUserIdentifier === userIdentifier) userSigningKeys[userIdentifier] = content;
			}
		}

		return {
			device_keys: deviceKeys,
			master_keys: masterKeys,
			self_signing_keys: selfSigningKeys,
			user_signing_keys: userSigningKeys,
			failures: {}
		};
	};

	static queryUserDevices(userIdentifier: string): Record<string, unknown> {
		const rows = database.connection.prepare(`
			SELECT k.device_identifier, k.content, d.display_name
			FROM e2ee_device_keys k
			LEFT JOIN devices d ON d.user_identifier = k.user_identifier AND d.device_identifier = k.device_identifier
			WHERE k.user_identifier = ?
			ORDER BY k.device_identifier
		`).all(userIdentifier) as unknown as DeviceKeyRow[];

		const devices = rows.map((row) => {
			const device: Record<string, unknown> = {
				device_id: row.device_identifier,
				keys: parseStoredJsonObject(row.content)
			};

			if (row.display_name !== null) device.device_display_name = row.display_name;

			return device;
		});

		const crossSigningRows = database.connection.prepare(`
			SELECT key_type, content
			FROM e2ee_cross_signing
			WHERE user_identifier = ?
		`).all(userIdentifier) as unknown as CrossSigningRow[];
		let masterKey: Record<string, unknown> | null = null;
		let selfSigningKey: Record<string, unknown> | null = null;

		for (const row of crossSigningRows) {
			if (row.key_type === "master") masterKey = parseStoredJsonObject(row.content);
			else if (row.key_type === "self_signing") selfSigningKey = parseStoredJsonObject(row.content);
		}

		return {
			user_id: userIdentifier,
			devices,
			master_key: masterKey,
			self_signing_key: selfSigningKey
		};
	};

	static claimOneTimeKeys(requestedKeys: Record<string, unknown>): Record<string, unknown> {
		const claimedKeys: Record<string, Record<string, unknown>> = {};

		database.transaction(() => {
			for (const [userIdentifier, requestedDevices] of Object.entries(requestedKeys)) {
				const devices = Encryption.requireObject(requestedDevices, "The requested device map");

				for (const [deviceIdentifier, requestedAlgorithm] of Object.entries(devices)) {
					if (typeof requestedAlgorithm !== "string") throw new ErrorResponse("The requested algorithm must be a string.", {
						errcode: ErrorCode.BadJson
					});

					// One-time keys are claimed in upload order, per spec.
					const row = database.connection.prepare(`
						SELECT algorithm, key_identifier, key_content
						FROM e2ee_one_time_keys
						WHERE user_identifier = ? AND device_identifier = ? AND algorithm = ? AND claimed_at IS NULL
						ORDER BY rowid
						LIMIT 1
					`).get(userIdentifier, deviceIdentifier, requestedAlgorithm) as unknown as OneTimeKeyRow | undefined;

					if (row) {
						database.connection.prepare(`
							DELETE FROM e2ee_one_time_keys
							WHERE user_identifier = ? AND device_identifier = ? AND algorithm = ? AND key_identifier = ?
						`).run(userIdentifier, deviceIdentifier, row.algorithm, row.key_identifier);

						const deviceKeys = claimedKeys[userIdentifier] ?? {};
						deviceKeys[deviceIdentifier] = {
							[`${row.algorithm}:${row.key_identifier}`]: parseStoredJsonObject(row.key_content)
						};

						claimedKeys[userIdentifier] = deviceKeys;

						continue;
					}

					// No one-time key left: serve the fallback key instead.
					// It is not deleted, but marked used so /sync stops reporting its algorithm as an unused fallback type.
					const fallback = database.connection.prepare(`
						SELECT algorithm, key_identifier, key_content
						FROM e2ee_fallback_keys
						WHERE user_identifier = ? AND device_identifier = ? AND algorithm = ?
					`).get(userIdentifier, deviceIdentifier, requestedAlgorithm) as unknown as OneTimeKeyRow | undefined;

					if (!fallback) continue;

					database.connection.prepare(`
						UPDATE e2ee_fallback_keys SET used = 1
						WHERE user_identifier = ? AND device_identifier = ? AND algorithm = ?
					`).run(userIdentifier, deviceIdentifier, fallback.algorithm);

					const fallbackDeviceKeys = claimedKeys[userIdentifier] ?? {};
					fallbackDeviceKeys[deviceIdentifier] = {
						[`${fallback.algorithm}:${fallback.key_identifier}`]: parseStoredJsonObject(fallback.key_content)
					};

					claimedKeys[userIdentifier] = fallbackDeviceKeys;
				}
			}
		});

		return {
			one_time_keys: claimedKeys,
			failures: {}
		};
	};

	static crossSigningUploadRequiresUia(userIdentifier: string, body: Record<string, unknown>): boolean {
		const fields: Array<[string, string]> = [
			["master", "master_key"],
			["self_signing", "self_signing_key"],
			["user_signing", "user_signing_key"]
		];
		const rows = database.connection.prepare(`
			SELECT key_type, content
			FROM e2ee_cross_signing
			WHERE user_identifier = ?
		`).all(userIdentifier) as unknown as CrossSigningRow[];
		const stored = new Map(rows.map((row) => [row.key_type, parseStoredJsonObject(row.content)]));

		for (const [keyType, fieldName] of fields) {
			const value = body[fieldName];

			if (value === undefined) continue;

			const key = Encryption.requireObject(value, `The ${fieldName} field`);
			const existing = stored.get(keyType);

			if (!existing) return true;

			if (canonicalJson({ ...existing, user_id: userIdentifier }) !== canonicalJson({ ...key, user_id: userIdentifier })) return true;
		}

		return false;
	};

	static storeCrossSigning(userIdentifier: string, body: Record<string, unknown>): void {
		const keyTypes: Array<[string, string]> = [
			["master", "master_key"],
			["self_signing", "self_signing_key"],
			["user_signing", "user_signing_key"]
		];

		database.transaction(() => {
			let changed = false;

			for (const [keyType, fieldName] of keyTypes) {
				const value = body[fieldName];

				if (value === undefined) continue;

				const key = Encryption.requireObject(value, `The ${fieldName} field`);

				if (key.user_id !== undefined && key.user_id !== userIdentifier) throw new ErrorResponse("The cross-signing keys belong to another user.", {
					errcode: ErrorCode.Forbidden
				});

				Encryption.requireObject(key.keys, "The keys field");
				const keyIdentifier = Encryption.readCrossSigningIdentifier(key);
				const streamOrdering = stream.next();

				const existing = database.connection.prepare(`
					SELECT content
					FROM e2ee_cross_signing
					WHERE user_identifier = ? AND key_type = ?
				`).get(userIdentifier, keyType) as unknown as { content: string } | undefined;

				// Same rationale as device keys: a re-upload that omits signatures added via /keys/signatures/upload must not silently unverifying the cross-signing key.
				const merged = existing === undefined
					? { ...key, user_id: userIdentifier }
					: Encryption.mergeKeySignatures(parseStoredJsonObject(existing.content), { ...key, user_id: userIdentifier });

				database.connection.prepare("DELETE FROM e2ee_cross_signing WHERE user_identifier = ? AND key_type = ?").run(userIdentifier, keyType);

				database.connection.prepare(`
					INSERT INTO e2ee_cross_signing (user_identifier, key_type, key_identifier, content, stream_ordering)
					VALUES (?, ?, ?, ?, ?)
				`).run(userIdentifier, keyType, keyIdentifier, JSON.stringify(merged), streamOrdering);

				changed = true;
			}

			if (changed) database.connection.prepare("INSERT INTO device_list_changes (user_identifier, stream_ordering) VALUES (?, ?)").run(userIdentifier, stream.next());
		});

		changeNotifier.notify();
	};

	static storeSignatures(userIdentifier: string, body: Record<string, unknown>): Record<string, unknown> {
		const changedUsers = new Set<string>();
		const updatedDevices: Array<{ userIdentifier: string; deviceIdentifier: string; streamOrdering: number; keys: Record<string, unknown> }> = [];
		const failures: Record<string, Record<string, { errcode: string; error: string }>> = {};
		const recordFailure = (targetUserIdentifier: string, targetKeyIdentifier: string, errcode: string, error: string): void => {
			const userFailures = failures[targetUserIdentifier] ??= {};
			userFailures[targetKeyIdentifier] = {
				errcode,
				error
			};
		};

		database.transaction(() => {
			for (const [targetUserIdentifier, targetKeys] of Object.entries(body)) {
				const keys = Encryption.requireObject(targetKeys, "The signed key map");

				for (const [targetKeyIdentifier, signedContent] of Object.entries(keys)) {
					const signedKeys = Encryption.requireObject(signedContent, "The signed key content");
					const signatures = Encryption.optionalObject(signedKeys.signatures);

					const ownSignatures = Encryption.optionalObject(signatures[userIdentifier]);

					if (Object.keys(ownSignatures).length === 0) {
						recordFailure(targetUserIdentifier, targetKeyIdentifier, ErrorCode.InvalidSignature, "No signature from the uploading user.");

						continue;
					}

					const deviceRow = database.connection.prepare(`
						SELECT content
						FROM e2ee_device_keys
						WHERE user_identifier = ? AND device_identifier = ?
					`).get(targetUserIdentifier, targetKeyIdentifier) as unknown as { content: string } | undefined;

					if (deviceRow) {
						const merged = Encryption.mergeSignatures(deviceRow.content, userIdentifier, ownSignatures);
						const streamOrdering = stream.next();

						database.connection.prepare(`
							UPDATE e2ee_device_keys
							SET content = ?, stream_ordering = ?
							WHERE user_identifier = ? AND device_identifier = ?
						`).run(merged, streamOrdering, targetUserIdentifier, targetKeyIdentifier);

						changedUsers.add(targetUserIdentifier);
						updatedDevices.push({
							userIdentifier: targetUserIdentifier,
							deviceIdentifier: targetKeyIdentifier,
							streamOrdering,
							keys: parseStoredJsonObject(merged)
						});
						continue;
					}

					const remoteDeviceRow = database.connection.prepare(`
						SELECT content
						FROM e2ee_remote_device_keys
						WHERE user_identifier = ? AND device_identifier = ?
					`).get(targetUserIdentifier, targetKeyIdentifier) as unknown as { content: string } | undefined;

					if (remoteDeviceRow) {
						const merged = Encryption.mergeSignatures(remoteDeviceRow.content, userIdentifier, ownSignatures);
						const streamOrdering = stream.next();

						database.connection.prepare(`
							UPDATE e2ee_remote_device_keys
							SET content = ?, stream_ordering = ?, updated_at = ?
							WHERE user_identifier = ? AND device_identifier = ?
						`).run(merged, streamOrdering, Date.now(), targetUserIdentifier, targetKeyIdentifier);

						changedUsers.add(targetUserIdentifier);
						continue;
					}

					const signedKeyIdentifiers = Encryption.readSignedKeyIdentifiers(signedKeys, targetKeyIdentifier);
					const crossSigningRow = database.connection.prepare(`
						SELECT key_type, content
						FROM e2ee_cross_signing
						WHERE user_identifier = ? AND key_identifier IN (${signedKeyIdentifiers.map(() => "?").join(", ")})
					`).get(targetUserIdentifier, ...signedKeyIdentifiers) as unknown as { key_type: string; content: string } | undefined;

					if (!crossSigningRow) {
						recordFailure(targetUserIdentifier, targetKeyIdentifier, ErrorCode.NotFound, "Key not found.");

						continue;
					}

					database.connection.prepare(`
						UPDATE e2ee_cross_signing
						SET content = ?, stream_ordering = ?
						WHERE user_identifier = ? AND key_type = ?
					`).run(Encryption.mergeSignatures(crossSigningRow.content, userIdentifier, ownSignatures), stream.next(), targetUserIdentifier, crossSigningRow.key_type);

					changedUsers.add(targetUserIdentifier);
				}
			}

			const insertChange = database.connection.prepare("INSERT INTO device_list_changes (user_identifier, stream_ordering) VALUES (?, ?)");

			for (const changedUser of changedUsers) insertChange.run(changedUser, stream.next());
		});

		for (const device of updatedDevices) void Federation.broadcastDeviceListUpdate(device.userIdentifier, device.deviceIdentifier, device.streamOrdering, device.keys).catch((error) => logger.clone("[Federation]").debug(`Could not broadcast device signature update for "${device.userIdentifier}":`, error));

		if (changedUsers.size > 0) changeNotifier.notify();

		return {
			failures
		};
	};

	static queueToDevice(sender: string, eventType: string, messages: Record<string, unknown>): void {
		const remoteMessages = new Map<string, Record<string, unknown>>();

		database.transaction(() => {
			const insert = database.connection.prepare(`
				INSERT INTO to_device (stream_ordering, user_identifier, device_identifier, type, sender, content)
				VALUES (?, ?, ?, ?, ?, ?)
			`);

			const devices = database.connection.prepare("SELECT device_identifier FROM devices WHERE user_identifier = ?");

			for (const [userIdentifier, targetDevices] of Object.entries(messages)) {
				const deviceMap = Encryption.requireObject(targetDevices, "The target device map");
				const parsed = Identifiers.parseUserIdentifier(userIdentifier);

				if (!parsed) throw new ErrorResponse("Invalid target user identifier.", {
					errcode: ErrorCode.InvalidParameter
				});

				if (!Identifiers.isLocalServer(parsed.serverName)) {
					const serverMessages = remoteMessages.get(parsed.serverName) ?? {};

					serverMessages[userIdentifier] = deviceMap;
					remoteMessages.set(parsed.serverName, serverMessages);

					continue;
				}

				const rows = devices.all(userIdentifier) as unknown as Array<{ device_identifier: string }>;
				const knownDevices = new Set(rows.map((row) => row.device_identifier));

				for (const [deviceIdentifier, content] of Object.entries(deviceMap)) {
					const payload = Encryption.requireObject(content, "The to-device content");

					if (deviceIdentifier === "*") {
						for (const row of rows) insert.run(stream.next(), userIdentifier, row.device_identifier, eventType, sender, JSON.stringify(payload));

						continue;
					}

					if (!knownDevices.has(deviceIdentifier)) continue;

					insert.run(stream.next(), userIdentifier, deviceIdentifier, eventType, sender, JSON.stringify(payload));
				}
			}
		});

		for (const [destination, serverMessages] of remoteMessages) void Federation.sendToDevice(destination, sender, eventType, serverMessages).catch((error) => {
			logger.clone("[Federation]").debug(`Could not deliver to-device messages to "${destination}":`, error);
		});

		changeNotifier.notify();
	};

	static queueToDeviceFromRemote(sender: string, eventType: string, messages: Record<string, unknown>): void {
		database.transaction(() => {
			const insert = database.connection.prepare(`
				INSERT INTO to_device (stream_ordering, user_identifier, device_identifier, type, sender, content)
				VALUES (?, ?, ?, ?, ?, ?)
			`);

			const devices = database.connection.prepare("SELECT device_identifier FROM devices WHERE user_identifier = ?");

			for (const [userIdentifier, targetDevices] of Object.entries(messages)) {
				if (typeof targetDevices !== "object" || targetDevices === null || Array.isArray(targetDevices)) continue;

				const deviceMap = targetDevices as Record<string, unknown>;
				const parsed = Identifiers.parseUserIdentifier(userIdentifier);

				if (!parsed || !Identifiers.isLocalServer(parsed.serverName)) continue;

				const rows = devices.all(userIdentifier) as unknown as Array<{ device_identifier: string }>;
				const knownDevices = new Set(rows.map((row) => row.device_identifier));

				for (const [deviceIdentifier, content] of Object.entries(deviceMap)) {
					if (typeof content !== "object" || content === null || Array.isArray(content)) continue;

					const payload = content as Record<string, unknown>;

					if (deviceIdentifier === "*") {
						for (const row of rows) insert.run(stream.next(), userIdentifier, row.device_identifier, eventType, sender, JSON.stringify(payload));

						continue;
					}

					if (!knownDevices.has(deviceIdentifier)) continue;

					insert.run(stream.next(), userIdentifier, deviceIdentifier, eventType, sender, JSON.stringify(payload));
				}
			}
		});

		changeNotifier.notify();
	};

	static takeToDevice(userIdentifier: string, deviceIdentifier: string, sinceExclusive: number | undefined): ToDeviceEvent[] {
		return database.transaction(() => {
			// The client's `since` token acknowledges everything up to that point.
			// Messages beyond it are returned without being deleted, so a cancelled
			// long-poll or a lost response cannot drop E2EE key material.
			if (sinceExclusive !== undefined) database.connection.prepare(`
				DELETE FROM to_device
				WHERE user_identifier = ? AND device_identifier = ? AND stream_ordering <= ?
			`).run(userIdentifier, deviceIdentifier, sinceExclusive);

			const rows = sinceExclusive === undefined
				? database.connection.prepare(`
					SELECT stream_ordering, type, sender, content
					FROM to_device
					WHERE user_identifier = ? AND device_identifier = ?
					ORDER BY stream_ordering
				`).all(userIdentifier, deviceIdentifier) as unknown as ToDeviceRow[]
				: database.connection.prepare(`
					SELECT stream_ordering, type, sender, content
					FROM to_device
					WHERE user_identifier = ? AND device_identifier = ? AND stream_ordering > ?
					ORDER BY stream_ordering
				`).all(userIdentifier, deviceIdentifier, sinceExclusive) as unknown as ToDeviceRow[];

			return rows.map((row) => ({
				type: row.type,
				sender: row.sender,
				content: parseStoredJsonObject(row.content)
			}));
		});
	};

	static readRoomKeyVersion(userIdentifier: string, version?: string): Record<string, unknown> {
		const row = Encryption.findRoomKeyVersion(userIdentifier, version);

		return {
			version: row.version,
			algorithm: row.algorithm,
			auth_data: parseStoredJsonObject(row.auth_data),
			etag: String(row.etag),
			count: Encryption.countRoomKeys(userIdentifier, row.version)
		};
	};

	static createRoomKeyVersion(userIdentifier: string, body: Record<string, unknown>): Record<string, unknown> {
		const algorithm = body.algorithm;

		if (typeof algorithm !== "string" || algorithm === "") throw new ErrorResponse("The algorithm field must be a non-empty string.", {
			errcode: ErrorCode.BadJson
		});

		const authData = Encryption.requireObject(body.auth_data, "The auth_data field");

		const version = database.transaction(() => {
			const row = database.connection.prepare(`
				SELECT MAX(CAST(version AS INTEGER)) AS maximum
				FROM e2ee_room_key_versions
				WHERE user_identifier = ?
			`).get(userIdentifier) as unknown as { maximum: number | null } | undefined;

			const nextVersion = String(Number(row?.maximum ?? 0) + 1);

			database.connection.prepare(`
				INSERT INTO e2ee_room_key_versions (user_identifier, version, algorithm, auth_data, etag, created_at)
				VALUES (?, ?, ?, ?, 1, ?)
			`).run(userIdentifier, nextVersion, algorithm, JSON.stringify(authData), Date.now());

			return nextVersion;
		});

		return {
			version
		};
	};

	static updateRoomKeyVersion(userIdentifier: string, version: string, body: Record<string, unknown>): Record<string, unknown> {
		const current = Encryption.findRoomKeyVersion(userIdentifier, version);

		if (body.algorithm !== undefined && (typeof body.algorithm !== "string" || body.algorithm !== current.algorithm)) throw new ErrorResponse("The algorithm does not match the key backup version.", {
			errcode: ErrorCode.InvalidParameter
		});

		if (body.version !== undefined && body.version !== version) throw new ErrorResponse("The version does not match the key backup version.", {
			errcode: ErrorCode.InvalidParameter
		});

		const authData = Encryption.requireObject(body.auth_data, "The auth_data field");

		database.connection.prepare(`
			UPDATE e2ee_room_key_versions
			SET auth_data = ?, etag = etag + 1
			WHERE user_identifier = ? AND version = ?
		`).run(JSON.stringify(authData), userIdentifier, version);

		return {};
	};

	static deleteRoomKeyVersion(userIdentifier: string, version: string): Record<string, unknown> {
		database.transaction(() => {
			Encryption.findRoomKeyVersion(userIdentifier, version);

			const current = Encryption.findRoomKeyVersion(userIdentifier);

			if (current.version !== version) throw new ErrorResponse("Only the current key backup version can be deleted.", {
				errcode: ErrorCode.InvalidParameter
			});

			database.connection.prepare("DELETE FROM e2ee_room_keys WHERE user_identifier = ? AND version = ?").run(userIdentifier, version);

			database.connection.prepare("DELETE FROM e2ee_room_key_versions WHERE user_identifier = ? AND version = ?").run(userIdentifier, version);
		});

		return {};
	};

	static readRoomKeys(userIdentifier: string, scope: RoomKeyScope): Record<string, unknown> {
		const version = Encryption.findRoomKeyVersion(userIdentifier, scope.version).version;

		if (scope.sessionIdentifier !== undefined) {
			const roomIdentifier = Encryption.requireRoomIdentifier(scope);
			const row = database.connection.prepare(`
				SELECT room_identifier, session_identifier, content
				FROM e2ee_room_keys
				WHERE user_identifier = ? AND version = ? AND room_identifier = ? AND session_identifier = ?
			`).get(userIdentifier, version, roomIdentifier, scope.sessionIdentifier) as unknown as RoomKeyRow | undefined;

			if (!row) throw new ErrorResponse("Room key not found.", {
				errcode: ErrorCode.NotFound
			});

			return parseStoredJsonObject(row.content);
		}

		if (scope.roomIdentifier !== undefined) {
			const rows = database.connection.prepare(`
				SELECT room_identifier, session_identifier, content
				FROM e2ee_room_keys
				WHERE user_identifier = ? AND version = ? AND room_identifier = ?
				ORDER BY session_identifier
			`).all(userIdentifier, version, scope.roomIdentifier) as unknown as RoomKeyRow[];

			const sessions: Record<string, unknown> = {};

			for (const row of rows) sessions[row.session_identifier] = parseStoredJsonObject(row.content);

			return {
				sessions
			};
		}

		const rows = database.connection.prepare(`
			SELECT room_identifier, session_identifier, content
			FROM e2ee_room_keys
			WHERE user_identifier = ? AND version = ?
			ORDER BY room_identifier, session_identifier
		`).all(userIdentifier, version) as unknown as RoomKeyRow[];

		const rooms: Record<string, { sessions: Record<string, unknown> }> = {};

		for (const row of rows) {
			const room = rooms[row.room_identifier] ??= { sessions: {} };

			room.sessions[row.session_identifier] = parseStoredJsonObject(row.content);
		}

		return {
			rooms
		};
	};

	static writeRoomKeys(userIdentifier: string, scope: RoomKeyScope, body: Record<string, unknown>): Record<string, unknown> {
		const version = Encryption.requireCurrentRoomKeyVersion(userIdentifier, scope.version).version;
		const entries = Encryption.readRoomKeyEntries(scope, body);

		const result = database.transaction(() => {
			const statement = database.connection.prepare(`
				INSERT INTO e2ee_room_keys (user_identifier, version, room_identifier, session_identifier, content)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT (user_identifier, version, room_identifier, session_identifier) DO UPDATE SET
					content = excluded.content
			`);

			for (const entry of entries) statement.run(userIdentifier, version, entry.roomIdentifier, entry.sessionIdentifier, JSON.stringify(entry.content));

			return {
				count: Encryption.countRoomKeys(userIdentifier, version),
				etag: Encryption.incrementRoomKeyVersionEtag(userIdentifier, version)
			};
		});

		return result;
	};

	static deleteRoomKeys(userIdentifier: string, scope: RoomKeyScope): Record<string, unknown> {
		const version = Encryption.requireCurrentRoomKeyVersion(userIdentifier, scope.version).version;

		const result = database.transaction(() => {
			if (scope.sessionIdentifier !== undefined) {
				database.connection.prepare(`
					DELETE FROM e2ee_room_keys
					WHERE user_identifier = ? AND version = ? AND room_identifier = ? AND session_identifier = ?
				`).run(userIdentifier, version, Encryption.requireRoomIdentifier(scope), scope.sessionIdentifier);
			} else if (scope.roomIdentifier !== undefined) {
				database.connection.prepare(`
					DELETE FROM e2ee_room_keys
					WHERE user_identifier = ? AND version = ? AND room_identifier = ?
				`).run(userIdentifier, version, scope.roomIdentifier);
			} else {
				database.connection.prepare(`
					DELETE FROM e2ee_room_keys
					WHERE user_identifier = ? AND version = ?
				`).run(userIdentifier, version);
			}

			return {
				count: Encryption.countRoomKeys(userIdentifier, version),
				etag: Encryption.incrementRoomKeyVersionEtag(userIdentifier, version)
			};
		});

		return result;
	};

	static listDeviceListChanges(userIdentifier: string, sinceExclusive?: number): { changed: string[]; left: string[] } {
		const changed = sinceExclusive === undefined
			? database.connection.prepare(`
				SELECT DISTINCT shared.user_identifier AS user_identifier
				FROM (
					SELECT other.user_identifier
					FROM room_members mine
					JOIN room_members other ON other.room_identifier = mine.room_identifier
					WHERE mine.user_identifier = ? AND mine.membership IN ('join', 'invite') AND other.membership IN ('join', 'invite')
					UNION
					SELECT ? AS user_identifier
				) AS shared
				ORDER BY shared.user_identifier
			`).all(userIdentifier, userIdentifier) as unknown as Array<{ user_identifier: string }>
			: database.connection.prepare(`
				SELECT DISTINCT changes.user_identifier AS user_identifier
				FROM device_list_changes changes
				WHERE changes.stream_ordering > ? AND changes.user_identifier IN (
					SELECT other.user_identifier
					FROM room_members mine
					JOIN room_members other ON other.room_identifier = mine.room_identifier
					WHERE mine.user_identifier = ? AND mine.membership IN ('join', 'invite') AND other.membership IN ('join', 'invite')
					UNION
					SELECT ? AS user_identifier
				)
				ORDER BY changes.user_identifier
			`).all(sinceExclusive, userIdentifier, userIdentifier) as unknown as Array<{ user_identifier: string }>;

		return {
			changed: changed.map((row) => row.user_identifier),
			left: []
		};
	};

	static storeRemoteDeviceKeys(userIdentifier: string, deviceIdentifier: string, content: Record<string, unknown>): void {
		database.transaction(() => {
			const streamOrdering = stream.next();

			database.connection.prepare(`
				INSERT INTO e2ee_remote_device_keys (user_identifier, device_identifier, content, stream_ordering, updated_at)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT (user_identifier, device_identifier) DO UPDATE SET
					content = excluded.content,
					stream_ordering = excluded.stream_ordering,
					updated_at = excluded.updated_at
			`).run(userIdentifier, deviceIdentifier, JSON.stringify(content), streamOrdering, Date.now());

			database.connection.prepare("INSERT INTO device_list_changes (user_identifier, stream_ordering) VALUES (?, ?)").run(userIdentifier, streamOrdering);
		});

		changeNotifier.notify();
	};

	static deleteRemoteDeviceKeys(userIdentifier: string, deviceIdentifier: string): void {
		database.transaction(() => {
			database.connection.prepare("DELETE FROM e2ee_remote_device_keys WHERE user_identifier = ? AND device_identifier = ?").run(userIdentifier, deviceIdentifier);
			database.connection.prepare("INSERT INTO device_list_changes (user_identifier, stream_ordering) VALUES (?, ?)").run(userIdentifier, stream.next());
		});

		changeNotifier.notify();
	};

	static notifyDeviceListChange(userIdentifier: string, deviceIdentifier?: string, deleted: boolean = false): void {
		let streamOrdering = 0;

		database.transaction(() => {
			streamOrdering = stream.next();

			database.connection.prepare("INSERT INTO device_list_changes (user_identifier, stream_ordering) VALUES (?, ?)").run(userIdentifier, streamOrdering);
		});

		if (deviceIdentifier !== undefined) void Federation.broadcastDeviceListUpdate(userIdentifier, deviceIdentifier, streamOrdering, undefined, deleted).catch((error) => logger.clone("[Federation]").debug(`Could not broadcast a device list update for "${userIdentifier}":`, error));

		changeNotifier.notify();
	};

	private static requireCurrentRoomKeyVersion(userIdentifier: string, version?: string): RoomKeyVersionRow {
		if (version === undefined) throw new ErrorResponse("Missing key backup version.", {
			errcode: ErrorCode.InvalidParameter
		});

		const current = Encryption.findRoomKeyVersion(userIdentifier);

		if (version !== current.version) throw new ErrorResponse("The key backup version is not the current version.", {
			errcode: ErrorCode.WrongRoomKeysVersion,
			extra: {
				current_version: current.version
			}
		});

		return current;
	};

	private static findRoomKeyVersion(userIdentifier: string, version?: string): RoomKeyVersionRow {
		const row = version === undefined
			? database.connection.prepare(`
				SELECT version, algorithm, auth_data, etag
				FROM e2ee_room_key_versions
				WHERE user_identifier = ?
				ORDER BY CAST(version AS INTEGER) DESC
				LIMIT 1
			`).get(userIdentifier) as unknown as RoomKeyVersionRow | undefined
			: database.connection.prepare(`
				SELECT version, algorithm, auth_data, etag
				FROM e2ee_room_key_versions
				WHERE user_identifier = ? AND version = ?
			`).get(userIdentifier, version) as unknown as RoomKeyVersionRow | undefined;

		if (!row) throw new ErrorResponse("Key backup version not found.", {
			errcode: ErrorCode.NotFound
		});

		return row;
	};

	private static countRoomKeys(userIdentifier: string, version: string): number {
		const row = database.connection.prepare(`
			SELECT COUNT(*) AS count
			FROM e2ee_room_keys
			WHERE user_identifier = ? AND version = ?
		`).get(userIdentifier, version) as unknown as { count: number } | undefined;

		return Number(row?.count ?? 0);
	};

	private static incrementRoomKeyVersionEtag(userIdentifier: string, version: string): string {
		database.connection.prepare(`
			UPDATE e2ee_room_key_versions
			SET etag = etag + 1
			WHERE user_identifier = ? AND version = ?
		`).run(userIdentifier, version);

		const row = database.connection.prepare(`
			SELECT etag
			FROM e2ee_room_key_versions
			WHERE user_identifier = ? AND version = ?
		`).get(userIdentifier, version) as unknown as { etag: number } | undefined;

		return String(row?.etag ?? 0);
	};

	private static readRoomKeyEntries(scope: RoomKeyScope, body: Record<string, unknown>): Array<{
		roomIdentifier: string;
		sessionIdentifier: string;
		content: Record<string, unknown>;
	}> {
		if (scope.sessionIdentifier !== undefined) return [{
			roomIdentifier: Encryption.requireRoomIdentifier(scope),
			sessionIdentifier: scope.sessionIdentifier,
			content: Encryption.validateRoomKey(body)
		}];

		if (scope.roomIdentifier !== undefined) {
			const sessions = Encryption.requireObject(body.sessions, "The sessions field");

			return Object.entries(sessions).map(([sessionIdentifier, content]) => ({
				roomIdentifier: scope.roomIdentifier as string,
				sessionIdentifier,
				content: Encryption.validateRoomKey(content)
			}));
		}

		const rooms = Encryption.requireObject(body.rooms, "The rooms field");
		const entries: Array<{
			roomIdentifier: string;
			sessionIdentifier: string;
			content: Record<string, unknown>;
		}> = [];

		for (const [roomIdentifier, roomContent] of Object.entries(rooms)) {
			const room = Encryption.requireObject(roomContent, "The room backup");
			const sessions = Encryption.requireObject(room.sessions, "The sessions field");

			for (const [sessionIdentifier, content] of Object.entries(sessions)) entries.push({
				roomIdentifier,
				sessionIdentifier,
				content: Encryption.validateRoomKey(content)
			});
		}

		return entries;
	};

	private static validateRoomKey(value: unknown): Record<string, unknown> {
		const content = Encryption.requireObject(value, "The room key");

		Encryption.requireObject(content.session_data, "The session_data field");

		if (typeof content.first_message_index !== "number" || !Number.isSafeInteger(content.first_message_index) || content.first_message_index < 0) throw new ErrorResponse("The first_message_index field must be a non-negative integer.", {
			errcode: ErrorCode.BadJson
		});

		if (typeof content.forwarded_count !== "number" || !Number.isSafeInteger(content.forwarded_count) || content.forwarded_count < 0) throw new ErrorResponse("The forwarded_count field must be a non-negative integer.", {
			errcode: ErrorCode.BadJson
		});

		if (typeof content.is_verified !== "boolean") throw new ErrorResponse("The is_verified field must be a boolean.", {
			errcode: ErrorCode.BadJson
		});

		return content;
	};

	private static requireRoomIdentifier(scope: RoomKeyScope): string {
		if (scope.roomIdentifier === undefined) throw new ErrorResponse("Missing room identifier.", {
			errcode: ErrorCode.InvalidParameter
		});

		return scope.roomIdentifier;
	};

	private static optionalObject(value: unknown): Record<string, unknown> {
		return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
	};

	private static mergeKeySignatures(stored: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
		if (canonicalJson(stored.keys) !== canonicalJson(incoming.keys)) return incoming;

		const mergedSignatures: Record<string, unknown> = {};

		for (const [signer, signatures] of Object.entries(Encryption.optionalObject(stored.signatures))) {
			mergedSignatures[signer] = { ...Encryption.optionalObject(signatures) };
		}

		for (const [signer, signatures] of Object.entries(Encryption.optionalObject(incoming.signatures))) {
			mergedSignatures[signer] = {
				...Encryption.optionalObject(mergedSignatures[signer]),
				...Encryption.optionalObject(signatures)
			};
		}

		if (Object.keys(mergedSignatures).length === 0) return incoming;

		return {
			...incoming,
			signatures: mergedSignatures
		};
	};

	private static mergeSignatures(storedContent: string, signer: string, ownSignatures: Record<string, unknown>): string {
		const content = parseStoredJsonObject(storedContent);
		const signatures = Encryption.optionalObject(content.signatures);

		signatures[signer] = {
			...Encryption.optionalObject(signatures[signer]),
			...ownSignatures
		};

		content.signatures = signatures;

		return JSON.stringify(content);
	};

	private static readSignedKeyIdentifiers(signedKeys: Record<string, unknown>, targetKeyIdentifier: string): string[] {
		const identifiers = new Set<string>([targetKeyIdentifier]);
		const keys = signedKeys.keys;

		if (typeof keys === "object" && keys !== null && !Array.isArray(keys)) {
			for (const keyIdentifier of Object.keys(keys)) identifiers.add(keyIdentifier);
		}

		return [...identifiers];
	};

	private static readCrossSigningIdentifier(key: Record<string, unknown>): string {
		const keys = key.keys;

		if (typeof keys === "object" && keys !== null && !Array.isArray(keys)) {
			const identifiers = Object.keys(keys);

			if (identifiers.length > 0 && identifiers[0] !== undefined) return identifiers[0];
		}

		return "default";
	};
};