import { ErrorCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";
import { BaseComponent } from "../lib/base.ts";
import { changeNotifier } from "../lib/change-notifier.ts";
import { database } from "../lib/database.ts";
import { Federation } from "../lib/federation.ts";
import { Identifiers } from "../lib/identifiers.ts";
import { ErrorResponse } from "../lib/route.ts";
import { stream } from "../lib/stream.ts";

import { User } from "./user.ts";

export type PresenceState = "online" | "offline" | "unavailable";
export type FlowPresenceStatus = "online" | "idle" | "dnd";

export interface PresenceRow {
	user_identifier: string;
	presence: PresenceState;
	status_msg: string | null;
	last_active_ts: number;
	currently_active: number;
	flow_status: FlowPresenceStatus | null;
	flow_afk: number;
	stream_ordering: number;
	updated_at: number;
};

interface PresencePush {
	user_id?: unknown;
	presence?: unknown;
	status_msg?: unknown;
	currently_active?: unknown;
	"fr.wixonic.flow.status"?: unknown;
	"fr.wixonic.flow.afk"?: unknown;
};

interface PresenceEduContent {
	pushes?: unknown;
};

const maximumPresenceEvents = 100;

export class Presence extends BaseComponent {
	static set(
		userIdentifier: string,
		presence: PresenceState,
		statusMessage: string | null = null,
		currentlyActive: boolean = presence === "online",
		federate: boolean = true,
		flowStatus: FlowPresenceStatus | null = null,
		flowAfk: boolean = false
	): PresenceRow {
		if (!configuration.presence.enabled) return Presence.defaultRow(userIdentifier);

		const user = User.ensure(userIdentifier);
		const previous = Presence.get(user.userIdentifier);
		const now = Date.now();
		const unchanged = previous !== undefined
			&& previous.presence === presence
			&& previous.status_msg === statusMessage
			&& (previous.currently_active === 1) === currentlyActive
			&& previous.flow_status === flowStatus
			&& (previous.flow_afk === 1) === flowAfk;

		if (unchanged && now - Number(previous.updated_at) < 30_000) return previous;

		const streamOrdering = stream.next();

		database.connection.prepare(`
			INSERT INTO presence (user_identifier, presence, status_msg, last_active_ts, currently_active, flow_status, flow_afk, stream_ordering, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (user_identifier) DO UPDATE SET
				presence = excluded.presence,
				status_msg = excluded.status_msg,
				last_active_ts = excluded.last_active_ts,
				currently_active = excluded.currently_active,
				flow_status = excluded.flow_status,
				flow_afk = excluded.flow_afk,
				stream_ordering = excluded.stream_ordering,
				updated_at = excluded.updated_at
		`).run(user.userIdentifier, presence, statusMessage, now, currentlyActive ? 1 : 0, flowStatus, flowAfk ? 1 : 0, streamOrdering, now);

		changeNotifier.notify();

		if (federate && configuration.presence.federate && user.isLocal) void Presence.federate(user.userIdentifier, presence, statusMessage, currentlyActive, flowStatus, flowAfk);

		return Presence.require(user.userIdentifier);
	};

	static setFromSync(userIdentifier: string, value: string | null): void {
		if (!configuration.presence.enabled || value === null || value === "") return;

		const presence = Presence.validateState(value);
		const current = Presence.get(userIdentifier);

		Presence.set(
			userIdentifier,
			presence,
			current?.status_msg ?? null,
			presence === "online",
			true,
			current?.flow_status ?? null,
			false
		);
	};

	static markActive(userIdentifier: string): void {
		if (!configuration.presence.enabled) return;

		const current = Presence.get(userIdentifier);

		// Manually chosen Idle stays unavailable on activity; only the
		// automatic AFK marker is cleared.
		if (current?.flow_status === "idle") {
			if (Number(current.flow_afk) === 0) return;

			Presence.set(userIdentifier, "unavailable", current.status_msg ?? null, false, true, current.flow_status, false);
			return;
		}

		// Offline is respected (no server-side "online" flip): FLow's
		// client-side Invisible relies on it, and explicit offline wins.
		if (current?.presence === "offline") return;

		if (current?.presence === "online" && Number(current.flow_afk) === 0) return;

		Presence.set(
			userIdentifier,
			"online",
			current?.status_msg ?? null,
			true,
			true,
			current?.flow_status ?? null,
			false
		);
	};

	static get(userIdentifier: string): PresenceRow | undefined {
		const row = database.connection.prepare(`
			SELECT user_identifier, presence, status_msg, last_active_ts, currently_active, flow_status, flow_afk, stream_ordering, updated_at
			FROM presence
			WHERE user_identifier = ?
		`).get(userIdentifier) as unknown as PresenceRow | undefined;

		return row;
	};

	static require(userIdentifier: string): PresenceRow {
		const row = Presence.get(userIdentifier);

		if (!row) return Presence.defaultRow(userIdentifier);

		return row;
	};

	static status(userIdentifier: string): Record<string, unknown> {
		const row = Presence.require(userIdentifier);

		return Presence.toContent(row);
	};

	static eventsFor(userIdentifier: string, since?: number): Array<Record<string, unknown>> {
		if (!configuration.presence.enabled) return [];

		const rows = database.connection.prepare(`
			SELECT p.user_identifier, p.presence, p.status_msg, p.last_active_ts, p.currently_active, p.flow_status, p.flow_afk, p.stream_ordering, p.updated_at
			FROM presence p
			WHERE p.user_identifier IN (
				SELECT other.user_identifier
				FROM room_members mine
				JOIN room_members other ON other.room_identifier = mine.room_identifier
				WHERE mine.user_identifier = ? AND mine.membership IN ('join', 'invite') AND other.membership IN ('join', 'invite')
				UNION
				SELECT ?
			)
			AND (? IS NULL OR p.stream_ordering > ?)
			ORDER BY p.stream_ordering
			LIMIT ?
		`).all(userIdentifier, userIdentifier, since ?? null, since ?? 0, maximumPresenceEvents) as unknown as PresenceRow[];

		return rows.map((row) => ({
			type: "m.presence",
			sender: row.user_identifier,
			content: Presence.toContent(row)
		}));
	};

	static handleEdu(origin: string, content: Record<string, unknown>): void {
		if (!configuration.presence.enabled) return;

		const pushes = (content as PresenceEduContent).pushes;

		if (!Array.isArray(pushes)) return;

		for (const rawPush of pushes) {
			if (typeof rawPush !== "object" || rawPush === null || Array.isArray(rawPush)) continue;

			const push = rawPush as PresencePush;

			if (typeof push.user_id !== "string") continue;

			const parsed = Identifiers.parseUserIdentifier(push.user_id);

			if (!parsed || parsed.serverName !== origin) continue;

			try {
				const presence = Presence.validateState(push.presence);
				const statusMessage = typeof push.status_msg === "string" ? push.status_msg.slice(0, 255) : null;
				const currentlyActive = push.currently_active === true;
				const flowStatus = Presence.validateFlowStatus(push["fr.wixonic.flow.status"]);
				const flowAfk = push["fr.wixonic.flow.afk"] === true;

				Presence.set(push.user_id, presence, statusMessage, currentlyActive, false, flowStatus, flowAfk);
			} catch {
				// Ignore malformed presence pushes.
			}
		}
	};

	static validateState(value: unknown): PresenceState {
		if (value === "online" || value === "offline" || value === "unavailable") return value;

		throw new ErrorResponse("Invalid presence state.", {
			errcode: ErrorCode.InvalidParameter
		});
	};

	static validateFlowStatus(value: unknown): FlowPresenceStatus | null {
		if (value === undefined || value === null) return null;
		if (value === "online" || value === "idle" || value === "dnd") return value;

		throw new ErrorResponse("Invalid FLow presence status.", {
			errcode: ErrorCode.InvalidParameter
		});
	};

	private static federate(
		userIdentifier: string,
		presence: PresenceState,
		statusMessage: string | null,
		currentlyActive: boolean,
		flowStatus: FlowPresenceStatus | null,
		flowAfk: boolean
	): Promise<void> {
		const push: Record<string, unknown> = {
			user_id: userIdentifier,
			presence,
			status_msg: statusMessage,
			currently_active: currentlyActive,
			last_active_ago: 0
		};

		if (flowStatus !== null) push["fr.wixonic.flow.status"] = flowStatus;
		if (flowAfk) push["fr.wixonic.flow.afk"] = true;

		const content = {
			pushes: [push]
		};

		return Federation.sendPresence(userIdentifier, content);
	};

	private static defaultRow(userIdentifier: string): PresenceRow {
		return {
			user_identifier: userIdentifier,
			presence: "offline",
			status_msg: null,
			last_active_ts: 0,
			currently_active: 0,
			flow_status: null,
			flow_afk: 0,
			stream_ordering: 0,
			updated_at: 0
		};
	};

	private static toContent(row: PresenceRow): Record<string, unknown> {
		const content: Record<string, unknown> = {
			presence: row.presence,
			last_active_ago: Math.max(0, Date.now() - Number(row.last_active_ts)),
			currently_active: Number(row.currently_active) === 1
		};

		if (row.status_msg !== null) content.status_msg = row.status_msg;
		if (row.flow_status !== null) content["fr.wixonic.flow.status"] = row.flow_status;
		if (Number(row.flow_afk) === 1) content["fr.wixonic.flow.afk"] = true;

		return content;
	};
};

export const presence = Presence;
