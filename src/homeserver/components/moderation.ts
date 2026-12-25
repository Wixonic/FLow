import { randomBytes } from "node:crypto";

import { ErrorCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";
import { database } from "../lib/database.ts";
import { parseStoredJsonObject } from "../lib/json.ts";
import { ErrorResponse } from "../lib/route.ts";

import { Event, type PowerLevels } from "./event.ts";
import { Room } from "./room.ts";
import { User } from "./user.ts";

export type ModerationStatus = "open" | "resolved" | "dismissed";
export type ModerationAction = "redact" | "kick" | "ban";

export interface ModerationPermissions {
	can_redact: boolean;
	can_kick: boolean;
	can_ban: boolean;
}

export interface ModerationCounts {
	open: number;
	resolved: number;
	dismissed: number;
}

interface ModerationUser {
	user_id: string;
	display_name: string | null;
	avatar_url: string | null;
}

interface ModerationDossierRow {
	dossier_identifier: string;
	room_identifier: string;
	target_user_identifier: string;
	status: ModerationStatus;
	reopened: number;
	created_at: number;
	updated_at: number;
	resolved_by: string | null;
	resolved_action: ModerationAction | null;
	resolved_at: number | null;
	resolution_event_identifiers: string | null;
	dismissed_by: string | null;
	dismissed_at: number | null;
}

interface ModerationDossierSummaryRow extends ModerationDossierRow {
	report_count: number;
	event_count: number;
	latest_reason: string | null;
	latest_report_at: number | null;
}

interface ModerationReportRow {
	report_identifier: string;
	event_identifier: string;
	reporter_user_identifier: string;
	reason: string;
	note: string | null;
	created_at: number;
}

interface ModerationNoteRow {
	note_identifier: string;
	author_user_identifier: string;
	content: string;
	created_at: number;
}

interface ModerationActivityRow {
	activity_identifier: number;
	actor_user_identifier: string | null;
	type: string;
	detail: string;
	created_at: number;
}

interface ModerationCountRow {
	status: ModerationStatus;
	count: number;
}

interface ModerationEventIdentifierRow {
	event_identifier: string;
}

interface ModerationPowerContext {
	state: Map<string, Event>;
	create: Event | undefined;
	levels: PowerLevels;
}

const createIdentifier = (prefix: string): string => `${prefix}_${randomBytes(12).toString("base64url")}`;
const nowMs = (): number => Date.now();

const parseEventIdentifiers = (value: string | null): string[] => {
	if (!value) return [];

	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
	} catch {
		return [];
	}
};

const parseActivityDetail = (value: string): Record<string, unknown> => {
	try {
		return parseStoredJsonObject(value);
	} catch {
		return {};
	}
};

const emptyCounts = (): ModerationCounts => ({
	open: 0,
	resolved: 0,
	dismissed: 0
});

export class Moderation {
	private static readonly statuses: readonly ModerationStatus[] = ["open", "resolved", "dismissed"];
	private static readonly actions: readonly ModerationAction[] = ["redact", "kick", "ban"];

	private static powerContext(room: Room): ModerationPowerContext {
		const state = Event.state(room.roomIdentifier);

		return {
			state,
			create: state.get(Event.stateIdentifier("m.room.create", "")),
			levels: Event.getPowerLevels(state, room.creator)
		};
	}

	private static powerOf(context: ModerationPowerContext, room: Room, userIdentifier: string): number {
		if (context.create) return Event.effectivePowerLevel(context.levels, context.create, userIdentifier, room.roomVersion);
		return Event.powerLevelOf(context.levels, userIdentifier);
	}

	private static permissionsFor(room: Room, userIdentifier: string): ModerationPermissions {
		const context = Moderation.powerContext(room);
		const power = Moderation.powerOf(context, room, userIdentifier);
		const redactLevel = context.levels.events["m.room.redaction"] ?? context.levels.redact;

		return {
			can_redact: power >= redactLevel,
			can_kick: power >= context.levels.kick,
			can_ban: power >= context.levels.ban
		};
	}

	private static targetPermissions(room: Room, userIdentifier: string, targetUserIdentifier: string): ModerationPermissions {
		const context = Moderation.powerContext(room);
		const power = Moderation.powerOf(context, room, userIdentifier);
		const targetPower = Moderation.powerOf(context, room, targetUserIdentifier);
		const redactLevel = context.levels.events["m.room.redaction"] ?? context.levels.redact;

		return {
			can_redact: power >= redactLevel,
			can_kick: power >= context.levels.kick && power > targetPower,
			can_ban: power >= context.levels.ban && power > targetPower
		};
	}

	private static hasAnyPermission(permissions: ModerationPermissions): boolean {
		return permissions.can_redact || permissions.can_kick || permissions.can_ban;
	}

	private static requireJoined(room: Room, userIdentifier: string): void {
		const membership = Room.membership(room.roomIdentifier, userIdentifier);

		if (!membership || membership.membership !== "join") throw new ErrorResponse("You are not allowed to access this room.", {
			errcode: ErrorCode.Forbidden
		});
	}

	private static requireAccess(room: Room, userIdentifier: string): ModerationPermissions {
		Moderation.requireJoined(room, userIdentifier);
		const permissions = Moderation.permissionsFor(room, userIdentifier);

		if (!Moderation.hasAnyPermission(permissions)) throw new ErrorResponse("You do not have permission to moderate this room.", {
			errcode: ErrorCode.Forbidden
		});

		return permissions;
	}

	private static profileOf(userIdentifier: string, roomIdentifier: string | null = null): ModerationUser {
		const user = User.find(userIdentifier);
		const member = roomIdentifier ? Room.membership(roomIdentifier, userIdentifier) : undefined;
		const fallbackName = userIdentifier.startsWith("@") ? userIdentifier.slice(1).split(":")[0] || userIdentifier : userIdentifier;

		return {
			user_id: userIdentifier,
			display_name: member?.display_name ?? user?.displayName ?? fallbackName,
			avatar_url: member?.avatar_url ?? user?.avatarUrl ?? null
		};
	}

	private static roomNameOf(roomIdentifier: string): string {
		const event = Event.state(roomIdentifier).get(Event.stateIdentifier("m.room.name", ""));
		const name = event?.content.name;
		if (typeof name === "string" && name.trim() !== "") return name;

		return roomIdentifier;
	}

	private static validateNote(value: unknown, required: false): string | undefined;
	private static validateNote(value: unknown, required: true): string;
	private static validateNote(value: unknown, required: boolean): string | undefined {
		if (value === undefined || value === null) {
			if (required) throw new ErrorResponse("The note field is required.", {
				errcode: ErrorCode.BadJson
			});

			return undefined;
		}

		if (typeof value !== "string") throw new ErrorResponse("The note field must be a string.", {
			errcode: ErrorCode.BadJson
		});

		const note = value.trim();

		if (note === "") {
			if (required) throw new ErrorResponse("The note field cannot be empty.", {
				errcode: ErrorCode.InvalidParameter
			});

			return undefined;
		}

		if (note.length > configuration.moderation.maximumNoteLength) throw new ErrorResponse("The note is too long.", {
			errcode: ErrorCode.InvalidParameter
		});

		return note;
	}

	private static validateReportReason(value: unknown): string {
		if (value === undefined || value === null) return "Other";

		if (typeof value !== "string") throw new ErrorResponse("The reason field must be a string.", {
			errcode: ErrorCode.BadJson
		});

		const reason = value.trim();
		if (reason === "") return "Other";

		if (reason.length > configuration.moderation.maximumReasonLength) throw new ErrorResponse("The reason is too long.", {
			errcode: ErrorCode.InvalidParameter
		});

		return reason;
	}

	private static validateStatus(value: string | null | undefined): ModerationStatus {
		const status = value ?? "open";
		if (!Moderation.statuses.includes(status as ModerationStatus)) throw new ErrorResponse("Invalid moderation status.", {
			errcode: ErrorCode.InvalidParameter
		});

		return status as ModerationStatus;
	}

	private static validateAction(value: unknown): ModerationAction {
		if (typeof value !== "string" || !Moderation.actions.includes(value as ModerationAction)) throw new ErrorResponse("Invalid moderation action.", {
			errcode: ErrorCode.InvalidParameter
		});

		return value as ModerationAction;
	}

	private static countsForRoom(roomIdentifier: string): ModerationCounts {
		const rows = database.connection.prepare(`
			SELECT status, COUNT(*) AS count
			FROM moderation_dossiers
			WHERE room_identifier = ?
			GROUP BY status
		`).all(roomIdentifier) as unknown as ModerationCountRow[];

		const counts = emptyCounts();

		for (const row of rows) counts[row.status] = Number(row.count);

		return counts;
	}

	private static findDossier(roomIdentifier: string, dossierIdentifier: string): ModerationDossierRow {
		const row = database.connection.prepare(`
			SELECT dossier_identifier, room_identifier, target_user_identifier, status, reopened, created_at, updated_at,
				resolved_by, resolved_action, resolved_at, resolution_event_identifiers, dismissed_by, dismissed_at
			FROM moderation_dossiers
			WHERE room_identifier = ? AND dossier_identifier = ?
		`).get(roomIdentifier, dossierIdentifier) as unknown as ModerationDossierRow | undefined;

		if (!row) throw new ErrorResponse("Moderation dossier not found.", {
			errcode: ErrorCode.NotFound
		});

		return row;
	}

	private static summaryForRow(row: ModerationDossierSummaryRow, roomIdentifier: string): Record<string, unknown> {
		return {
			dossier_id: row.dossier_identifier,
			room_id: row.room_identifier,
			status: row.status,
			reopened: Boolean(row.reopened),
			target: Moderation.profileOf(row.target_user_identifier, roomIdentifier),
			reason: row.latest_reason,
			report_count: Number(row.report_count),
			event_count: Number(row.event_count),
			latest_report_at: row.latest_report_at === null ? null : Number(row.latest_report_at),
			created_at: Number(row.created_at),
			updated_at: Number(row.updated_at),
			resolved: row.resolved_action
				? {
					action: row.resolved_action,
					by: Moderation.profileOf(row.resolved_by ?? "", roomIdentifier),
					at: Number(row.resolved_at),
					event_ids: parseEventIdentifiers(row.resolution_event_identifiers)
				}
				: null,
			dismissed: row.dismissed_by
				? {
					by: Moderation.profileOf(row.dismissed_by, roomIdentifier),
					at: Number(row.dismissed_at)
				}
				: null
		};
	}

	private static listDossierSummaries(roomIdentifier: string, status: ModerationStatus): Array<Record<string, unknown>> {
		const rows = database.connection.prepare(`
			SELECT d.dossier_identifier, d.room_identifier, d.target_user_identifier, d.status, d.reopened,
				d.created_at, d.updated_at, d.resolved_by, d.resolved_action, d.resolved_at,
				d.resolution_event_identifiers, d.dismissed_by, d.dismissed_at,
				(SELECT COUNT(*) FROM moderation_reports r WHERE r.dossier_identifier = d.dossier_identifier) AS report_count,
				(SELECT COUNT(DISTINCT r.event_identifier) FROM moderation_reports r WHERE r.dossier_identifier = d.dossier_identifier) AS event_count,
				(SELECT r.reason FROM moderation_reports r WHERE r.dossier_identifier = d.dossier_identifier ORDER BY r.created_at DESC, r.report_identifier DESC LIMIT 1) AS latest_reason,
				(SELECT MAX(r.created_at) FROM moderation_reports r WHERE r.dossier_identifier = d.dossier_identifier) AS latest_report_at
			FROM moderation_dossiers d
			WHERE d.room_identifier = ? AND d.status = ?
			ORDER BY d.updated_at DESC, d.dossier_identifier ASC
		`).all(roomIdentifier, status) as unknown as ModerationDossierSummaryRow[];

		return rows.map((row) => Moderation.summaryForRow(row, roomIdentifier));
	}

	private static addActivity(dossierIdentifier: string, roomIdentifier: string, actor: string | null, type: string, detail: Record<string, unknown>, createdAt: number): void {
		database.connection.prepare(`
			INSERT INTO moderation_activity (dossier_identifier, room_identifier, actor_user_identifier, type, detail, created_at)
			VALUES (?, ?, ?, ?, ?, ?)
		`).run(dossierIdentifier, roomIdentifier, actor, type, JSON.stringify(detail), createdAt);
	}

	private static resolutionEventIdentifier(room: Room, targetIdentifier: string): string | undefined {
		return Event.state(room.roomIdentifier).get(Event.stateIdentifier("m.room.member", targetIdentifier))?.eventIdentifier;
	}

	static overview(room: Room, userIdentifier: string): Record<string, unknown> {
		const permissions = Moderation.requireAccess(room, userIdentifier);

		return {
			room_id: room.roomIdentifier,
			permissions,
			counts: Moderation.countsForRoom(room.roomIdentifier)
		};
	}

	static listDossiers(room: Room, userIdentifier: string, statusValue: string | null | undefined): Record<string, unknown> {
		const permissions = Moderation.requireAccess(room, userIdentifier);
		const status = Moderation.validateStatus(statusValue);

		return {
			room_id: room.roomIdentifier,
			permissions,
			counts: Moderation.countsForRoom(room.roomIdentifier),
			dossiers: Moderation.listDossierSummaries(room.roomIdentifier, status)
		};
	}

	static dossier(room: Room, userIdentifier: string, dossierIdentifier: string): Record<string, unknown> {
		Moderation.requireAccess(room, userIdentifier);
		const row = Moderation.findDossier(room.roomIdentifier, dossierIdentifier);
		const permissions = Moderation.targetPermissions(room, userIdentifier, row.target_user_identifier);
		const reports = database.connection.prepare(`
			SELECT report_identifier, event_identifier, reporter_user_identifier, reason, note, created_at
			FROM moderation_reports
			WHERE dossier_identifier = ?
			ORDER BY created_at DESC, report_identifier DESC
		`).all(dossierIdentifier) as unknown as ModerationReportRow[];
		const notes = database.connection.prepare(`
			SELECT note_identifier, author_user_identifier, content, created_at
			FROM moderation_notes
			WHERE dossier_identifier = ?
			ORDER BY created_at DESC, note_identifier DESC
		`).all(dossierIdentifier) as unknown as ModerationNoteRow[];
		const activity = database.connection.prepare(`
			SELECT activity_identifier, actor_user_identifier, type, detail, created_at
			FROM moderation_activity
			WHERE dossier_identifier = ?
			ORDER BY activity_identifier DESC
		`).all(dossierIdentifier) as unknown as ModerationActivityRow[];

		const eventMap = new Map<string, {
			event_id: string;
			report_count: number;
			reasons: string[];
			reporters: ModerationUser[];
			latest_report_at: number;
			type: string | null;
			encrypted: boolean;
			sender: ModerationUser | null;
			origin_server_ts: number | null;
		}>();

		for (const report of reports) {
			let entry = eventMap.get(report.event_identifier);
			if (!entry) {
				const event = Event.find(room.roomIdentifier, report.event_identifier);
				entry = {
					event_id: report.event_identifier,
					report_count: 0,
					reasons: [],
					reporters: [],
					latest_report_at: Number(report.created_at),
					type: event?.type ?? null,
					encrypted: event?.type === "m.room.encrypted",
					sender: event ? Moderation.profileOf(event.sender, room.roomIdentifier) : null,
					origin_server_ts: event ? Number(event.originServerTs) : null
				};
				eventMap.set(report.event_identifier, entry);
			}

			entry.report_count += 1;
			if (!entry.reasons.includes(report.reason)) entry.reasons.push(report.reason);
			const reporter = Moderation.profileOf(report.reporter_user_identifier, room.roomIdentifier);
			if (!entry.reporters.some((candidate) => candidate.user_id === reporter.user_id)) entry.reporters.push(reporter);
		}

		const summaryRow: ModerationDossierSummaryRow = {
			...row,
			report_count: reports.length,
			event_count: eventMap.size,
			latest_reason: reports[0]?.reason ?? null,
			latest_report_at: reports[0] ? Number(reports[0].created_at) : null
		};

		return {
			...Moderation.summaryForRow(summaryRow, room.roomIdentifier),
			permissions,
			reports: reports.map((report) => ({
				report_id: report.report_identifier,
				event_id: report.event_identifier,
				reporter: Moderation.profileOf(report.reporter_user_identifier, room.roomIdentifier),
				reason: report.reason,
				note: report.note,
				created_at: Number(report.created_at)
			})),
			events: [...eventMap.values()].map((entry) => ({
				event_id: entry.event_id,
				report_count: entry.report_count,
				reasons: entry.reasons,
				reporters: entry.reporters,
				latest_report_at: entry.latest_report_at,
				type: entry.type,
				encrypted: entry.encrypted,
				sender: entry.sender,
				origin_server_ts: entry.origin_server_ts
			})),
			notes: notes.map((note) => ({
				note_id: note.note_identifier,
				author: Moderation.profileOf(note.author_user_identifier, room.roomIdentifier),
				content: note.content,
				created_at: Number(note.created_at)
			})),
			activity: activity.map((entry) => ({
				activity_id: Number(entry.activity_identifier),
				type: entry.type,
				actor: entry.actor_user_identifier ? Moderation.profileOf(entry.actor_user_identifier, room.roomIdentifier) : null,
				detail: parseActivityDetail(entry.detail),
				created_at: Number(entry.created_at)
			}))
		};
	}

	static report(room: Room, reporterIdentifier: string, eventIdentifier: string, body: Record<string, unknown>): { reportIdentifier: string; dossierIdentifier: string } {
		Moderation.requireJoined(room, reporterIdentifier);

		const event = Event.find(room.roomIdentifier, eventIdentifier);
		if (!event) throw new ErrorResponse("Event not found.", {
			errcode: ErrorCode.NotFound
		});

		const reason = Moderation.validateReportReason(body.reason);
		const note = Moderation.validateNote(body.note, false);
		const now = nowMs();

		return database.transaction(() => {
			const existing = database.connection.prepare(`
				SELECT dossier_identifier, status
				FROM moderation_dossiers
				WHERE room_identifier = ? AND target_user_identifier = ?
			`).get(room.roomIdentifier, event.sender) as unknown as { dossier_identifier: string; status: ModerationStatus } | undefined;
			const reportIdentifier = createIdentifier("r");
			let dossierIdentifier: string;
			let reopened = false;

			if (!existing) {
				dossierIdentifier = createIdentifier("d");
				database.connection.prepare(`
					INSERT INTO moderation_dossiers (
						dossier_identifier, room_identifier, target_user_identifier, status, reopened, created_at, updated_at
					) VALUES (?, ?, ?, 'open', 0, ?, ?)
				`).run(dossierIdentifier, room.roomIdentifier, event.sender, now, now);
			} else {
				dossierIdentifier = existing.dossier_identifier;
				reopened = existing.status !== "open";

				if (reopened) {
					database.connection.prepare(`
						UPDATE moderation_dossiers
						SET status = 'open', reopened = 1, updated_at = ?,
							resolved_by = NULL, resolved_action = NULL, resolved_at = NULL,
							resolution_event_identifiers = NULL, dismissed_by = NULL, dismissed_at = NULL
						WHERE dossier_identifier = ?
					`).run(now, dossierIdentifier);
				} else {
					database.connection.prepare("UPDATE moderation_dossiers SET updated_at = ? WHERE dossier_identifier = ?").run(now, dossierIdentifier);
				}
			}

			database.connection.prepare(`
				INSERT INTO moderation_reports (
					report_identifier, dossier_identifier, room_identifier, event_identifier,
					reporter_user_identifier, reason, note, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			`).run(reportIdentifier, dossierIdentifier, room.roomIdentifier, eventIdentifier, reporterIdentifier, reason, note ?? null, now);

			if (reopened) Moderation.addActivity(dossierIdentifier, room.roomIdentifier, reporterIdentifier, "reopened", {
				report_id: reportIdentifier
			}, now);

			Moderation.addActivity(dossierIdentifier, room.roomIdentifier, reporterIdentifier, "report", {
				report_id: reportIdentifier,
				reason
			}, now);

			return { reportIdentifier, dossierIdentifier };
		});
	}

	static resolve(room: Room, userIdentifier: string, dossierIdentifier: string, body: Record<string, unknown>): Record<string, unknown> {
		const basePermissions = Moderation.requireAccess(room, userIdentifier);
		const action = Moderation.validateAction(body.action);
		const row = Moderation.findDossier(room.roomIdentifier, dossierIdentifier);

		if (row.status !== "open") throw new ErrorResponse("This moderation dossier is not open.", {
			errcode: ErrorCode.Forbidden
		});

		const permissions = Moderation.targetPermissions(room, userIdentifier, row.target_user_identifier);
		const allowed = action === "redact" ? permissions.can_redact : action === "kick" ? permissions.can_kick : permissions.can_ban;
		if (!allowed) throw new ErrorResponse(`You do not have permission to ${action === "redact" ? "remove these messages" : action === "kick" ? "kick this member" : "ban this member"} in this room.`, {
			errcode: ErrorCode.Forbidden
		});

		const reason = Event.validateReason(body.reason);
		const now = nowMs();

		return database.transaction(() => {
			const eventIdentifiers: string[] = [];

			if (action === "redact") {
				const targets = database.connection.prepare(`
					SELECT DISTINCT event_identifier
					FROM moderation_reports
					WHERE dossier_identifier = ?
					ORDER BY created_at ASC, report_identifier ASC
				`).all(dossierIdentifier) as unknown as ModerationEventIdentifierRow[];

				for (const target of targets) {
					if (!Event.find(room.roomIdentifier, target.event_identifier)) continue;

					const content: Record<string, unknown> = {};
					if (reason !== undefined) content.reason = reason;
					if (room.roomVersion === "11" || room.roomVersion === "12") content.redacts = target.event_identifier;

					const event = Event.create({
						roomIdentifier: room.roomIdentifier,
						sender: userIdentifier,
						type: "m.room.redaction",
						stateKey: null,
						content,
						redacts: target.event_identifier
					});

					eventIdentifiers.push(event.eventIdentifier);
				}

				if (eventIdentifiers.length === 0) throw new ErrorResponse("There are no reported messages left to remove.", {
					errcode: ErrorCode.NotFound
				});
			} else {
				if (action === "kick") Room.kick(room, userIdentifier, row.target_user_identifier, reason);
				else Room.ban(room, userIdentifier, row.target_user_identifier, reason);

				const event = Moderation.resolutionEventIdentifier(room, row.target_user_identifier);
				if (event) eventIdentifiers.push(event);
			}

			database.connection.prepare(`
				UPDATE moderation_dossiers
				SET status = 'resolved', reopened = 0, updated_at = ?,
					resolved_by = ?, resolved_action = ?, resolved_at = ?, resolution_event_identifiers = ?,
					dismissed_by = NULL, dismissed_at = NULL
				WHERE dossier_identifier = ?
			`).run(now, userIdentifier, action, now, JSON.stringify(eventIdentifiers), dossierIdentifier);

			Moderation.addActivity(dossierIdentifier, room.roomIdentifier, userIdentifier, "resolved", {
				action,
				event_ids: eventIdentifiers,
				...(reason !== undefined && reason.trim() !== "" ? { reason } : {})
			}, now);

			return {
				dossier_id: dossierIdentifier,
				status: "resolved",
				action,
				event_ids: eventIdentifiers,
				permissions: basePermissions
			};
		});
	}

	static dismiss(room: Room, userIdentifier: string, dossierIdentifier: string): Record<string, unknown> {
		Moderation.requireAccess(room, userIdentifier);
		const row = Moderation.findDossier(room.roomIdentifier, dossierIdentifier);

		if (row.status !== "open") throw new ErrorResponse("This moderation dossier is not open.", {
			errcode: ErrorCode.Forbidden
		});

		const now = nowMs();

		database.transaction(() => {
			database.connection.prepare(`
				UPDATE moderation_dossiers
				SET status = 'dismissed', reopened = 0, updated_at = ?,
					resolved_by = NULL, resolved_action = NULL, resolved_at = NULL, resolution_event_identifiers = NULL,
					dismissed_by = ?, dismissed_at = ?
				WHERE dossier_identifier = ?
			`).run(now, userIdentifier, now, dossierIdentifier);
			Moderation.addActivity(dossierIdentifier, room.roomIdentifier, userIdentifier, "dismissed", {}, now);
		});

		return {
			dossier_id: dossierIdentifier,
			status: "dismissed"
		};
	}

	static reopen(room: Room, userIdentifier: string, dossierIdentifier: string): Record<string, unknown> {
		Moderation.requireAccess(room, userIdentifier);
		const row = Moderation.findDossier(room.roomIdentifier, dossierIdentifier);

		if (row.status === "open") throw new ErrorResponse("This moderation dossier is already open.", {
			errcode: ErrorCode.Forbidden
		});

		const now = nowMs();

		database.transaction(() => {
			database.connection.prepare(`
				UPDATE moderation_dossiers
				SET status = 'open', reopened = 1, updated_at = ?,
					resolved_by = NULL, resolved_action = NULL, resolved_at = NULL, resolution_event_identifiers = NULL,
					dismissed_by = NULL, dismissed_at = NULL
				WHERE dossier_identifier = ?
			`).run(now, dossierIdentifier);
			Moderation.addActivity(dossierIdentifier, room.roomIdentifier, userIdentifier, "reopened", {}, now);
		});

		return {
			dossier_id: dossierIdentifier,
			status: "open"
		};
	}

	static addNote(room: Room, userIdentifier: string, dossierIdentifier: string, body: Record<string, unknown>): Record<string, unknown> {
		Moderation.requireAccess(room, userIdentifier);
		Moderation.findDossier(room.roomIdentifier, dossierIdentifier);
		const content = Moderation.validateNote(body.text, true);
		const noteIdentifier = createIdentifier("n");
		const now = nowMs();

		database.transaction(() => {
			database.connection.prepare(`
				INSERT INTO moderation_notes (note_identifier, dossier_identifier, author_user_identifier, content, created_at)
				VALUES (?, ?, ?, ?, ?)
			`).run(noteIdentifier, dossierIdentifier, userIdentifier, content, now);
			Moderation.addActivity(dossierIdentifier, room.roomIdentifier, userIdentifier, "note", {
				note_id: noteIdentifier
			}, now);
		});

		return {
			note_id: noteIdentifier,
			author: Moderation.profileOf(userIdentifier, room.roomIdentifier),
			content,
			created_at: now
		};
	}

	private static accessibleSpaceChildren(space: Room, userIdentifier: string): Room[] {
		Moderation.requireJoined(space, userIdentifier);
		const state = Event.state(space.roomIdentifier);
		const children = new Map<string, Room>();

		for (const event of state.values()) {
			if (event.type !== "m.space.child" || !event.stateKey) continue;
			const child = Room.find(event.stateKey);
			if (!child) continue;

			const childCreate = Event.state(child.roomIdentifier).get(Event.stateIdentifier("m.room.create", ""));
			if (childCreate?.content.type === "m.space") continue;

			const membership = Room.membership(child.roomIdentifier, userIdentifier);
			if (!membership || membership.membership !== "join") continue;

			const permissions = Moderation.permissionsFor(child, userIdentifier);
			if (!Moderation.hasAnyPermission(permissions)) continue;

			children.set(child.roomIdentifier, child);
		}

		return [...children.values()].sort((left, right) =>
			Moderation.roomNameOf(left.roomIdentifier).localeCompare(Moderation.roomNameOf(right.roomIdentifier))
			|| left.roomIdentifier.localeCompare(right.roomIdentifier)
		);
	}

	private static spaceCounts(children: readonly Room[]): ModerationCounts {
		const counts = emptyCounts();
		for (const child of children) {
			const childCounts = Moderation.countsForRoom(child.roomIdentifier);
			counts.open += childCounts.open;
			counts.resolved += childCounts.resolved;
			counts.dismissed += childCounts.dismissed;
		}
		return counts;
	}

	private static spaceRooms(children: readonly Room[]): Array<Record<string, unknown>> {
		return children.map((child) => ({
			room_id: child.roomIdentifier,
			room_name: Moderation.roomNameOf(child.roomIdentifier),
			counts: Moderation.countsForRoom(child.roomIdentifier)
		}));
	}

	static spaceOverview(space: Room, userIdentifier: string): Record<string, unknown> {
		const children = Moderation.accessibleSpaceChildren(space, userIdentifier);

		return {
			space_id: space.roomIdentifier,
			counts: Moderation.spaceCounts(children),
			rooms: Moderation.spaceRooms(children)
		};
	}

	static spaceDossiers(space: Room, userIdentifier: string, statusValue: string | null | undefined): Record<string, unknown> {
		const status = Moderation.validateStatus(statusValue);
		const children = Moderation.accessibleSpaceChildren(space, userIdentifier);
		const dossiers: Array<Record<string, unknown>> = [];

		for (const child of children) {
			dossiers.push(...Moderation.listDossierSummaries(child.roomIdentifier, status));
		}

		dossiers.sort((left, right) =>
			Number(right.updated_at) - Number(left.updated_at)
			|| String(left.dossier_id).localeCompare(String(right.dossier_id))
		);

		return {
			space_id: space.roomIdentifier,
			counts: Moderation.spaceCounts(children),
			rooms: Moderation.spaceRooms(children),
			dossiers
		};
	}
}
