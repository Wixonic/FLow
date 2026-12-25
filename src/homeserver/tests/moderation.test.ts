import assert from "node:assert/strict";
import { after, test } from "node:test";

import {
	Event,
	assertError,
	closeHomeserver,
	configuration,
	createRoom,
	database,
	registerUser,
	requestJson,
	sendEvent,
	type TestSession
} from "./helpers.ts";

after(closeHomeserver);

const enc = encodeURIComponent;

async function invite(session: TestSession, roomId: string, userId: string): Promise<void> {
	const result = await requestJson("POST", `/_matrix/client/v3/rooms/${enc(roomId)}/invite`, {
		token: session.accessToken,
		body: { user_id: userId }
	});
	assert.equal(result.status, 200, JSON.stringify(result.body));
}

async function join(session: TestSession, roomId: string): Promise<void> {
	const result = await requestJson("POST", `/_matrix/client/v3/rooms/${enc(roomId)}/join`, {
		token: session.accessToken,
		body: {}
	});
	assert.equal(result.status, 200, JSON.stringify(result.body));
}

async function setState(session: TestSession, roomId: string, type: string, stateKey: string, content: Record<string, unknown>): Promise<string> {
	const result = await requestJson("PUT", `/_matrix/client/v3/rooms/${enc(roomId)}/state/${enc(type)}/${enc(stateKey)}`, {
		token: session.accessToken,
		body: content
	});
	assert.equal(result.status, 200, JSON.stringify(result.body));
	return result.body.event_id as string;
}

async function membership(session: TestSession, roomId: string, userId: string): Promise<string> {
	const result = await requestJson("GET", `/_matrix/client/v3/rooms/${enc(roomId)}/state/m.room.member/${enc(userId)}`, {
		token: session.accessToken
	});
	assert.equal(result.status, 200, JSON.stringify(result.body));
	return result.body.membership as string;
}

async function report(session: TestSession, roomId: string, eventId: string, body: Record<string, unknown> = { reason: "Spam" }) {
	return requestJson("POST", `/_matrix/client/v3/rooms/${enc(roomId)}/report/${enc(eventId)}`, {
		token: session.accessToken,
		body
	});
}

async function listDossiers(session: TestSession, roomId: string, status: string = "open") {
	return requestJson("GET", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers?status=${enc(status)}`, {
		token: session.accessToken
	});
}

async function dossierDetail(session: TestSession, roomId: string, dossierId: string) {
	return requestJson("GET", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(dossierId)}`, {
		token: session.accessToken
	});
}

async function setupRoomWithTarget(prefix: string) {
	const moderator = await registerUser(`${prefix}mod`);
	const reporter = await registerUser(`${prefix}rep`);
	const secondReporter = await registerUser(`${prefix}rep2`);
	const target = await registerUser(`${prefix}target`);
	const roomId = await createRoom(moderator, {
		preset: "public_chat",
		name: `${prefix} room`
	});

	for (const user of [reporter, secondReporter, target]) {
		await join(user, roomId);
	}

	return { moderator, reporter, secondReporter, target, roomId };
}

test("reports stay private, group by target and are visible to room moderators only", async () => {
	const { moderator, reporter, secondReporter, target, roomId } = await setupRoomWithTarget("modreport");
	const targetEvent = await sendEvent(target, roomId, "m.room.message", {
		msgtype: "m.text",
		body: "Buy followers"
	}, "report-event-1");

	const eventsBefore = (database.connection.prepare("SELECT COUNT(*) AS count FROM events WHERE room_identifier = ?").get(roomId) as { count: number }).count;
	const firstReport = await report(reporter, roomId, targetEvent, { reason: "Spam", note: "Looks like a bot" });
	assert.equal(firstReport.status, 200, JSON.stringify(firstReport.body));
	assert.deepEqual(firstReport.body, {});
	const secondReport = await report(secondReporter, roomId, targetEvent, { reason: "Spam" });
	assert.equal(secondReport.status, 200, JSON.stringify(secondReport.body));
	const eventsAfter = (database.connection.prepare("SELECT COUNT(*) AS count FROM events WHERE room_identifier = ?").get(roomId) as { count: number }).count;
	assert.equal(eventsAfter, eventsBefore, "Reports must not add any event to the room timeline.");

	// The reporter and other regular members cannot access the moderation queue.
	const forbiddenOverview = await requestJson("GET", `/_flow/v1/rooms/${enc(roomId)}/moderation`, {
		token: reporter.accessToken
	});
	assertError(forbiddenOverview, 403, "M_FORBIDDEN");
	const forbiddenList = await listDossiers(reporter, roomId);
	assertError(forbiddenList, 403, "M_FORBIDDEN");

	const missingEvent = await report(reporter, roomId, "$does_not_exist", { reason: "Spam" });
	assertError(missingEvent, 404, "M_NOT_FOUND");
	const longReason = await report(reporter, roomId, targetEvent, { reason: "x".repeat(configuration.moderation.maximumReasonLength + 1) });
	assertError(longReason, 400, "M_INVALID_PARAM");
	const longNote = await report(reporter, roomId, targetEvent, { reason: "Spam", note: "x".repeat(configuration.moderation.maximumNoteLength + 1) });
	assertError(longNote, 400, "M_INVALID_PARAM");

	const overview = await requestJson("GET", `/_flow/v1/rooms/${enc(roomId)}/moderation`, {
		token: moderator.accessToken
	});
	assert.equal(overview.status, 200, JSON.stringify(overview.body));
	assert.deepEqual(overview.body.counts, { open: 1, resolved: 0, dismissed: 0 });
	assert.deepEqual(overview.body.permissions, { can_redact: true, can_kick: true, can_ban: true });

	const list = await listDossiers(moderator, roomId);
	assert.equal(list.status, 200, JSON.stringify(list.body));
	assert.equal(list.body.dossiers.length, 1);
	const summary = list.body.dossiers[0];
	assert.equal(summary.target.user_id, target.userId);
	assert.equal(summary.target.display_name, target.localpart);
	assert.equal(summary.reason, "Spam");
	assert.equal(summary.report_count, 2);
	assert.equal(summary.event_count, 1);
	assert.equal(summary.status, "open");

	const detail = await dossierDetail(moderator, roomId, summary.dossier_id);
	assert.equal(detail.status, 200, JSON.stringify(detail.body));
	assert.equal(detail.body.reports.length, 2);
	assert.deepEqual(detail.body.reports.map((entry: any) => entry.reporter.user_id).sort(), [reporter.userId, secondReporter.userId].sort());
	assert.ok(detail.body.reports.some((entry: any) => entry.note === "Looks like a bot"));
	assert.equal(detail.body.events.length, 1);
	assert.equal(detail.body.events[0].event_id, targetEvent);
	assert.equal(detail.body.events[0].report_count, 2);
	assert.equal(detail.body.activity.length, 2);
	assert.equal(detail.body.activity[0].type, "report");
	assert.equal(detail.body.notes.length, 0);

	const outsider = await registerUser("modoutsider");
	const outsiderList = await listDossiers(outsider, roomId);
	assertError(outsiderList, 403, "M_FORBIDDEN");
	const outsiderDetail = await dossierDetail(outsider, roomId, summary.dossier_id);
	assertError(outsiderDetail, 403, "M_FORBIDDEN");
});

test("resolving a dossier emits standard Matrix actions and a new report reopens it", async () => {
	const { moderator, reporter, target, roomId } = await setupRoomWithTarget("modresolve");
	const firstEvent = await sendEvent(target, roomId, "m.room.message", { msgtype: "m.text", body: "First spam" }, "resolve-event-1");
	const secondEvent = await sendEvent(target, roomId, "m.room.message", { msgtype: "m.text", body: "Second spam" }, "resolve-event-2");

	assert.equal((await report(reporter, roomId, firstEvent, { reason: "Spam" })).status, 200);
	assert.equal((await report(reporter, roomId, secondEvent, { reason: "Spam" })).status, 200);
	const list = await listDossiers(moderator, roomId);
	const dossierId = list.body.dossiers[0].dossier_id as string;

	// Redact both reported messages as the moderator.
	const redact = await requestJson("POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(dossierId)}/resolve`, {
		token: moderator.accessToken,
		body: { action: "redact", reason: "Spam wave" }
	});
	assert.equal(redact.status, 200, JSON.stringify(redact.body));
	assert.equal(redact.body.status, "resolved");
	assert.equal(redact.body.event_ids.length, 2);
	for (const eventId of redact.body.event_ids as string[]) {
		const event = Event.require(roomId, eventId);
		assert.equal(event.type, "m.room.redaction");
		assert.equal(event.sender, moderator.userId);
		assert.ok([firstEvent, secondEvent].includes(event.redacts ?? String(event.content.redacts)));
	}

	const resolvedList = await listDossiers(moderator, roomId, "resolved");
	assert.equal(resolvedList.body.dossiers.length, 1);
	assert.equal(resolvedList.body.dossiers[0].status, "resolved");
	assert.equal(resolvedList.body.dossiers[0].resolved.action, "redact");
	assert.equal(resolvedList.body.dossiers[0].resolved.by.user_id, moderator.userId);
	assert.equal(resolvedList.body.dossiers[0].resolved.event_ids.length, 2);

	const resolvedDetail = await dossierDetail(moderator, roomId, dossierId);
	assert.equal(resolvedDetail.body.resolved.action, "redact");
	assert.equal(resolvedDetail.body.activity[0].type, "resolved");

	const secondResolve = await requestJson("POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(dossierId)}/resolve`, {
		token: moderator.accessToken,
		body: { action: "kick" }
	});
	assertError(secondResolve, 403, "M_FORBIDDEN");

	// A fresh report on the target reopens the same dossier.
	const thirdEvent = await sendEvent(target, roomId, "m.room.message", { msgtype: "m.text", body: "Again" }, "resolve-event-3");
	assert.equal((await report(reporter, roomId, thirdEvent, { reason: "Spam" })).status, 200);
	const reopenedDetail = await dossierDetail(moderator, roomId, dossierId);
	assert.equal(reopenedDetail.body.status, "open");
	assert.equal(reopenedDetail.body.reopened, true);
	assert.equal(reopenedDetail.body.resolved, null);
	assert.equal(reopenedDetail.body.activity[0].type, "report");
	assert.ok(reopenedDetail.body.activity.some((entry: any) => entry.type === "reopened"));
	assert.ok(reopenedDetail.body.activity.some((entry: any) => entry.type === "resolved"));

	// Kick action emits m.room.member leave.
	const kick = await requestJson("POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(dossierId)}/resolve`, {
		token: moderator.accessToken,
		body: { action: "kick", reason: "Repeated spam" }
	});
	assert.equal(kick.status, 200, JSON.stringify(kick.body));
	assert.equal(kick.body.action, "kick");
	assert.equal(kick.body.event_ids.length, 1);
	const kickEvent = Event.require(roomId, kick.body.event_ids[0]);
	assert.equal(kickEvent.type, "m.room.member");
	assert.equal(kickEvent.stateKey, target.userId);
	assert.equal(kickEvent.content.membership, "leave");
	assert.equal(kickEvent.content.reason, "Repeated spam");
	assert.equal(kickEvent.sender, moderator.userId);
	assert.equal(await membership(moderator, roomId, target.userId), "leave");

	// A new report reopens; ban action emits m.room.member ban.
	await join(target, roomId);
	const fourthEvent = await sendEvent(target, roomId, "m.room.message", { msgtype: "m.text", body: "Back again" }, "resolve-event-4");
	assert.equal((await report(reporter, roomId, fourthEvent, { reason: "Spam" })).status, 200);
	const ban = await requestJson("POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(dossierId)}/resolve`, {
		token: moderator.accessToken,
		body: { action: "ban" }
	});
	assert.equal(ban.status, 200, JSON.stringify(ban.body));
	const banEvent = Event.require(roomId, ban.body.event_ids[0]);
	assert.equal(banEvent.type, "m.room.member");
	assert.equal(banEvent.content.membership, "ban");
	assert.equal(await membership(moderator, roomId, target.userId), "ban");

	// Dismiss → reopen → note workflow.
	const fifthTarget = await registerUser("moddismissed");
	await join(fifthTarget, roomId);
	const fifthEvent = await sendEvent(fifthTarget, roomId, "m.room.message", { msgtype: "m.text", body: "Mistake" }, "resolve-event-5");
	assert.equal((await report(reporter, roomId, fifthEvent, { reason: "Other" })).status, 200);
	const openList = await listDossiers(moderator, roomId, "open");
	const fifthDossierId = openList.body.dossiers.find((entry: any) => entry.target.user_id === fifthTarget.userId).dossier_id as string;

	const dismiss = await requestJson("POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(fifthDossierId)}/dismiss`, {
		token: moderator.accessToken
	});
	assert.equal(dismiss.status, 200, JSON.stringify(dismiss.body));
	assert.equal(dismiss.body.status, "dismissed");
	const dismissedList = await listDossiers(moderator, roomId, "dismissed");
	assert.equal(dismissedList.body.dossiers.length, 1);

	const reopen = await requestJson("POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(fifthDossierId)}/reopen`, {
		token: moderator.accessToken
	});
	assert.equal(reopen.status, 200, JSON.stringify(reopen.body));
	assert.equal(reopen.body.status, "open");

	const note = await requestJson("POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(fifthDossierId)}/notes`, {
		token: moderator.accessToken,
		body: { text: "Check with the room owner" }
	});
	assert.equal(note.status, 200, JSON.stringify(note.body));
	assert.equal(note.body.content, "Check with the room owner");
	const noteDetail = await dossierDetail(moderator, roomId, fifthDossierId);
	assert.equal(noteDetail.body.notes.length, 1);
	assert.equal(noteDetail.body.notes[0].content, "Check with the room owner");
	assert.equal(noteDetail.body.activity[0].type, "note");
});

test("moderation permissions follow room power levels", async () => {
	const moderator = await registerUser("modperm");
	const limited = await registerUser("modpermlimited");
	const low = await registerUser("modpermlow");
	const target = await registerUser("modpermtarget");
	const roomId = await createRoom(moderator, { preset: "public_chat" });

	for (const user of [limited, low, target]) await join(user, roomId);

	await setState(moderator, roomId, "m.room.power_levels", "", {
		users: {
			[moderator.userId]: 100,
			[limited.userId]: 25
		},
		users_default: 0,
		ban: 50,
		kick: 25,
		redact: 50,
		invite: 0,
		events_default: 0,
		state_default: 50,
		events: {}
	});

	const targetEvent = await sendEvent(target, roomId, "m.room.message", { msgtype: "m.text", body: "Spam" }, "perm-event-1");
	assert.equal((await report(low, roomId, targetEvent, { reason: "Spam" })).status, 200);

	// A member without any moderation power cannot access the queue at all.
	const lowList = await listDossiers(low, roomId);
	assertError(lowList, 403, "M_FORBIDDEN");
	const lowResolve = await requestJson("POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/anything/resolve`, {
		token: low.accessToken,
		body: { action: "kick" }
	});
	assertError(lowResolve, 403, "M_FORBIDDEN");

	// PL 25 allows kick in this room, but not redaction or ban.
	const limitedList = await listDossiers(limited, roomId);
	assert.equal(limitedList.status, 200, JSON.stringify(limitedList.body));
	assert.deepEqual(limitedList.body.permissions, { can_redact: false, can_kick: true, can_ban: false });
	const dossierId = limitedList.body.dossiers[0].dossier_id as string;
	const detail = await dossierDetail(limited, roomId, dossierId);
	assert.deepEqual(detail.body.permissions, { can_redact: false, can_kick: true, can_ban: false });

	const forbiddenRedact = await requestJson("POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(dossierId)}/resolve`, {
		token: limited.accessToken,
		body: { action: "redact" }
	});
	assertError(forbiddenRedact, 403, "M_FORBIDDEN");
	const forbiddenBan = await requestJson("POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(dossierId)}/resolve`, {
		token: limited.accessToken,
		body: { action: "ban" }
	});
	assertError(forbiddenBan, 403, "M_FORBIDDEN");

	const allowedKick = await requestJson("POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(dossierId)}/resolve`, {
		token: limited.accessToken,
		body: { action: "kick" }
	});
	assert.equal(allowedKick.status, 200, JSON.stringify(allowedKick.body));
	assert.equal(await membership(moderator, roomId, target.userId), "leave");

	// A moderator cannot kick or ban someone with an equal or higher power level.
	const highTarget = await registerUser("modpermhigh");
	await join(highTarget, roomId);
	await setState(moderator, roomId, "m.room.power_levels", "", {
		users: {
			[moderator.userId]: 100,
			[limited.userId]: 50,
			[highTarget.userId]: 50
		},
		users_default: 0,
		ban: 50,
		kick: 50,
		redact: 50,
		invite: 0,
		events_default: 0,
		state_default: 50,
		events: {}
	});
	const highEvent = await sendEvent(highTarget, roomId, "m.room.message", { msgtype: "m.text", body: "High power" }, "perm-event-2");
	assert.equal((await report(low, roomId, highEvent, { reason: "Spam" })).status, 200);
	const limitedOpen = await listDossiers(limited, roomId);
	const highDossierId = limitedOpen.body.dossiers.find((entry: any) => entry.target.user_id === highTarget.userId).dossier_id as string;
	const highDetail = await dossierDetail(limited, roomId, highDossierId);
	assert.equal(highDetail.body.permissions.can_kick, false);
	const highKick = await requestJson("POST", `/_flow/v1/rooms/${enc(roomId)}/moderation/dossiers/${enc(highDossierId)}/resolve`, {
		token: limited.accessToken,
		body: { action: "kick" }
	});
	assertError(highKick, 403, "M_FORBIDDEN");
});

test("space moderation aggregates only accessible direct child rooms", async () => {
	const moderator = await registerUser("modspace");
	const outsider = await registerUser("modspaceout");
	const targetA = await registerUser("modspacetargeta");
	const targetB = await registerUser("modspacetargetb");
	const otherOwner = await registerUser("modspaceowner");
	const spaceId = await createRoom(moderator, {
		preset: "private_chat",
		name: "Studio",
		creation_content: { type: "m.space" }
	});
	const roomA = await createRoom(moderator, { preset: "public_chat", name: "Design" });
	const roomB = await createRoom(moderator, { preset: "public_chat", name: "General" });
	const hiddenRoom = await createRoom(otherOwner, { preset: "public_chat", name: "Hidden" });
	const nestedSpace = await createRoom(moderator, {
		preset: "private_chat",
		name: "Nested",
		creation_content: { type: "m.space" }
	});
	const nestedRoom = await createRoom(moderator, { preset: "public_chat", name: "Nested room" });

	for (const [roomId, target] of [[roomA, targetA], [roomB, targetB], [hiddenRoom, targetA]] as const) {
		await join(target, roomId);
		const eventId = await sendEvent(target, roomId, "m.room.message", { msgtype: "m.text", body: "Spam" }, `space-${roomId}`);
		const reportResult = await report(roomId === hiddenRoom ? otherOwner : moderator, roomId, eventId, { reason: "Spam" });
		assert.equal(reportResult.status, 200, JSON.stringify(reportResult.body));
	}
	await join(moderator, nestedSpace);

	// Space links: roomA, roomB, hiddenRoom and a nested space (whose own child must not be reached).
	for (const child of [roomA, roomB, hiddenRoom, nestedSpace]) {
		await setState(moderator, spaceId, "m.space.child", child, { via: [configuration.server.name] });
	}
	await setState(moderator, nestedSpace, "m.space.child", nestedRoom, { via: [configuration.server.name] });
	await join(moderator, roomA);
	await join(moderator, roomB);

	const overview = await requestJson("GET", `/_flow/v1/spaces/${enc(spaceId)}/moderation`, {
		token: moderator.accessToken
	});
	assert.equal(overview.status, 200, JSON.stringify(overview.body));
	assert.deepEqual(overview.body.rooms.map((room: any) => room.room_id).sort(), [roomA, roomB].sort());
	assert.equal(overview.body.counts.open, 2);
	assert.equal(overview.body.rooms.find((room: any) => room.room_id === roomA).room_name, "Design");

	const dossiers = await requestJson("GET", `/_flow/v1/spaces/${enc(spaceId)}/moderation/dossiers?status=open`, {
		token: moderator.accessToken
	});
	assert.equal(dossiers.status, 200, JSON.stringify(dossiers.body));
	assert.equal(dossiers.body.dossiers.length, 2);
	assert.deepEqual(dossiers.body.dossiers.map((entry: any) => entry.room_id).sort(), [roomA, roomB].sort());
	assert.ok(!dossiers.body.dossiers.some((entry: any) => entry.room_id === hiddenRoom));
	assert.ok(!dossiers.body.dossiers.some((entry: any) => entry.room_id === nestedRoom));

	const spaceMember = await registerUser("modspacemember");
	await invite(moderator, spaceId, spaceMember.userId);
	await join(spaceMember, spaceId);
	const emptyOverview = await requestJson("GET", `/_flow/v1/spaces/${enc(spaceId)}/moderation`, {
		token: spaceMember.accessToken
	});
	assert.equal(emptyOverview.status, 200, JSON.stringify(emptyOverview.body));
	assert.deepEqual(emptyOverview.body.rooms, []);
	assert.deepEqual(emptyOverview.body.counts, { open: 0, resolved: 0, dismissed: 0 });

	const outsiderOverview = await requestJson("GET", `/_flow/v1/spaces/${enc(spaceId)}/moderation`, {
		token: outsider.accessToken
	});
	assertError(outsiderOverview, 403, "M_FORBIDDEN");
	const outsiderDossiers = await requestJson("GET", `/_flow/v1/spaces/${enc(spaceId)}/moderation/dossiers`, {
		token: outsider.accessToken
	});
	assertError(outsiderDossiers, 403, "M_FORBIDDEN");

	// Resolving from the aggregated view still uses the room-scoped endpoint and permissions.
	const roomDossier = dossiers.body.dossiers.find((entry: any) => entry.room_id === roomA);
	const resolved = await requestJson("POST", `/_flow/v1/rooms/${enc(roomA)}/moderation/dossiers/${enc(roomDossier.dossier_id)}/resolve`, {
		token: moderator.accessToken,
		body: { action: "ban" }
	});
	assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
	const afterResolve = await requestJson("GET", `/_flow/v1/spaces/${enc(spaceId)}/moderation/dossiers?status=open`, {
		token: moderator.accessToken
	});
	assert.equal(afterResolve.body.dossiers.length, 1);
	assert.equal(afterResolve.body.dossiers[0].room_id, roomB);
});
