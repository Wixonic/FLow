import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign as cryptoSign, verify as cryptoVerify, type KeyObject } from "node:crypto";

import { canonicalJson } from "../../shared/canonical-json.ts";
import { logger } from "../../shared/logger.ts";

import { configuration } from "../config.ts";
import { database } from "./database.ts";

export interface ServerKeyRow {
	key_identifier: string;
	private_key: string;
	public_key: string;
	created_at: number;
	valid_until_ts: number;
	retired_at: number | null;
};

interface Signatures {
	[serverName: string]: Record<string, string>;
};

const ed25519SpkiPrefix = Buffer.from("302a300506032b6570032100", "hex");

export class Signing {
	private static readonly logger = logger.clone("[Federation] [Signing]");

	private static cachedKey: ServerKeyRow | undefined;

	private static cachedPrivateKey: KeyObject | undefined;

	static currentKey(): ServerKeyRow {
		if (Signing.cachedKey) return Signing.cachedKey;

		let row = database.connection.prepare(`
			SELECT key_identifier, private_key, public_key, created_at, valid_until_ts, retired_at
			FROM server_keys
			WHERE retired_at IS NULL
			ORDER BY created_at DESC
			LIMIT 1
		`).get() as unknown as ServerKeyRow | undefined;

		if (!row) {
			const { privateKey, publicKey } = generateKeyPairSync("ed25519");
			const publicDer = publicKey.export({
				type: "spki",
				format: "der"
			});
			const privateDer = privateKey.export({
				type: "pkcs8",
				format: "der"
			});
			const now = Date.now();
			const keyIdentifier = `ed25519:${randomBytes(6).toString("base64url")}`;

			database.connection.prepare(`
				INSERT INTO server_keys (key_identifier, private_key, public_key, created_at, valid_until_ts, retired_at)
				VALUES (?, ?, ?, ?, ?, NULL)
			`).run(
				keyIdentifier,
				privateDer.toString("base64"),
				publicDer.subarray(publicDer.length - 32).toString("base64").replace(/=+$/, ""),
				now,
				now + configuration.federation.keyValidityMilliseconds
			);

			row = database.connection.prepare(`
				SELECT key_identifier, private_key, public_key, created_at, valid_until_ts, retired_at
				FROM server_keys
				WHERE key_identifier = ?
			`).get(keyIdentifier) as unknown as ServerKeyRow;

			Signing.logger.info(`Generated server signing key "${keyIdentifier}".`);
		}

		Signing.cachedKey = row;
		Signing.cachedPrivateKey = createPrivateKey({
			key: Buffer.from(row.private_key, "base64"),
			format: "der",
			type: "pkcs8"
		});

		return row;
	};

	static serverKeysResponse(): Record<string, unknown> {
		const key = Signing.currentKey();
		const now = Date.now();
		let validUntil = Number(key.valid_until_ts);

		if (validUntil < now + configuration.federation.keyValidityMilliseconds / 2) {
			validUntil = now + configuration.federation.keyValidityMilliseconds;

			database.connection.prepare("UPDATE server_keys SET valid_until_ts = ? WHERE key_identifier = ?").run(validUntil, key.key_identifier);

			key.valid_until_ts = validUntil;
		}

		const response: Record<string, unknown> = {
			server_name: configuration.server.name,
			verify_keys: {
				[key.key_identifier]: {
					key: key.public_key.replace(/=+$/, "")
				}
			},
			old_verify_keys: {},
			valid_until_ts: validUntil,
			signatures: {}
		};

		response.signatures = Signing.sign(response, configuration.server.name);

		return response;
	};

	static sign(object: Record<string, unknown>, serverName: string): Signatures {
		return Signing.signPrecomputed(Signing.signableObject(object), object, serverName);
	};

	static signPrecomputed(signable: Record<string, unknown>, existingSource: Record<string, unknown>, serverName: string): Signatures {
		const key = Signing.currentKey();
		const signature = cryptoSign(null, Buffer.from(canonicalJson(signable), "utf8"), Signing.privateKey()).toString("base64").replace(/=+$/, "");
		const existing = Signing.readSignatures(existingSource);
		const serverSignatures = existing[serverName] ?? {};

		return {
			...existing,
			[serverName]: {
				...serverSignatures,
				[key.key_identifier]: signature
			}
		};
	};

	static verify(serverName: string, keyIdentifier: string, publicKey: string, object: Record<string, unknown>): boolean {
		return Signing.verifyPrecomputed(serverName, keyIdentifier, publicKey, Signing.signableObject(object), object);
	};

	static verifyPrecomputed(serverName: string, keyIdentifier: string, publicKey: string, signable: Record<string, unknown>, signatureSource: Record<string, unknown>): boolean {
		const signatures = Signing.readSignatures(signatureSource);
		const signature = signatures[serverName]?.[keyIdentifier];

		if (!signature) return false;

		try {
			const key = Signing.publicKey(publicKey);

			return cryptoVerify(null, Buffer.from(canonicalJson(signable), "utf8"), key, Buffer.from(signature, "base64"));
		} catch {
			return false;
		}
	};

	static readSignatures(object: Record<string, unknown>): Signatures {
		const value = object.signatures;

		if (typeof value !== "object" || value === null || Array.isArray(value)) return {};

		const signatures: Signatures = {};

		for (const [serverName, serverSignatures] of Object.entries(value as Record<string, unknown>)) {
			if (typeof serverSignatures !== "object" || serverSignatures === null || Array.isArray(serverSignatures)) continue;

			const entries: Record<string, string> = {};

			for (const [keyIdentifier, signature] of Object.entries(serverSignatures as Record<string, unknown>)) {
				if (typeof signature === "string") entries[keyIdentifier] = signature;
			}

			signatures[serverName] = entries;
		}

		return signatures;
	};

	static signableObject(object: Record<string, unknown>): Record<string, unknown> {
		const signable: Record<string, unknown> = {
			...object
		};

		delete signable.signatures;
		delete signable.unsigned;
		// Room version 3+ events have no embedded event identifier, and some
		// implementations still include it in HTTP responses. It must not change
		// the signed bytes.
		delete signable.event_id;

		return signable;
	};

	private static privateKey(): KeyObject {
		Signing.currentKey();

		if (!Signing.cachedPrivateKey) throw new Error("The server signing key is not available.");

		return Signing.cachedPrivateKey;
	};

	private static publicKey(publicKey: string): KeyObject {
		const raw = Buffer.from(publicKey, "base64");

		if (raw.length !== 32) throw new Error("Invalid Ed25519 public key.");

		return createPublicKey({
			key: Buffer.concat([ed25519SpkiPrefix, raw]),
			format: "der",
			type: "spki"
		});
	};
};