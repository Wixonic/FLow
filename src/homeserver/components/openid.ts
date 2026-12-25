import { createHash, randomBytes } from "node:crypto";

import { database } from "../lib/database.ts";

export const OPENID_TOKEN_TTL_MILLISECONDS = 60 * 60_000;

export class OpenIdToken {
	private static hash(token: string): string {
		return createHash("sha256").update(token, "utf8").digest("hex");
	}

	static issue(userIdentifier: string, now: number = Date.now()): string {
		const token = randomBytes(32).toString("base64url");
		database.connection.prepare("DELETE FROM openid_tokens WHERE expires_at <= ?").run(now);
		database.connection.prepare(
			"INSERT INTO openid_tokens (token_hash, user_identifier, created_at, expires_at) VALUES (?, ?, ?, ?)"
		).run(OpenIdToken.hash(token), userIdentifier, now, now + OPENID_TOKEN_TTL_MILLISECONDS);
		return token;
	}

	static resolve(token: string, now: number = Date.now()): string | null {
		const row = database.connection.prepare(
			"SELECT user_identifier FROM openid_tokens WHERE token_hash = ? AND expires_at > ?"
		).get(OpenIdToken.hash(token), now) as { user_identifier: string } | undefined;
		return row?.user_identifier ?? null;
	}
}
