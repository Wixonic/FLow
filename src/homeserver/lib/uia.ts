import { randomBytes } from "node:crypto";

import { ErrorCode, HTTPCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";

import { ErrorResponse } from "./route.ts";

/**
 * Placeholder for no-op authentication during User-Interactive Authentication.
 * The stage has no parameters and always succeeds once the session is known.
 */
export type UiaStage = "m.login.dummy" | "m.login.password";

interface UiaSession {
	readonly stages: readonly UiaStage[];
	readonly createdAt: number;
};

/**
 * Minimal server-side User-Interactive Authentication (UIA) helper.
 *
 * Sessions only track which flow the client started. Credentials are always re-verified on each request, so a forgotten session cannot be replayed.
 */
export class Uia {
	private static readonly sessions = new Map<string, UiaSession>();

	static challenge(stages: readonly UiaStage[], accepted: readonly UiaStage[] = stages): ErrorResponse {
		const session = Uia.createSession(accepted);

		return new ErrorResponse("Additional authentication is required.", {
			errcode: ErrorCode.Forbidden,
			status: HTTPCode.Unauthorized.Status,
			statusText: HTTPCode.Unauthorized.StatusText,
			extra: {
				flows: [
					{
						stages: [...stages]
					}
				],
				params: {},
				session,
				completed: []
			}
		});
	}

	static authenticate(body: Record<string, unknown>, stages: readonly UiaStage[]): Record<string, unknown> {
		const auth = body.auth;

		if (auth === undefined || auth === null) throw Uia.challenge(stages);

		if (typeof auth !== "object" || Array.isArray(auth)) throw new ErrorResponse("Invalid authentication data.", {
			errcode: ErrorCode.BadJson
		});

		const record = auth as Record<string, unknown>;
		const type = record.type;

		if (typeof type !== "string" || !(stages as readonly string[]).includes(type)) throw Uia.challenge(stages);

		// Dummy authentication carries no secret, so a missing or expired session can be tolerated: some clients complete it in a single request.
		if (type === "m.login.dummy") return record;

		const session = record.session;

		if (typeof session !== "string") throw Uia.challenge(stages);

		const stored = Uia.sessions.get(session);

		if (!stored || !stored.stages.includes(type as UiaStage)) throw Uia.challenge(stages);

		Uia.sessions.delete(session);

		return record;
	}

	private static createSession(stages: readonly UiaStage[]): string {
		Uia.prune();

		const identifier = randomBytes(24).toString("base64url");

		Uia.sessions.set(identifier, {
			stages,
			createdAt: Date.now()
		});

		return identifier;
	}

	private static prune(): void {
		const now = Date.now();

		for (const [identifier, session] of Uia.sessions) {
			if (now - session.createdAt > configuration.registration.sessionLifetimeMilliseconds) Uia.sessions.delete(identifier);
		}
	}
};