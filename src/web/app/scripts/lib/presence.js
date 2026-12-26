// FLow presence state: chosen status (Online/Idle/DND/Invisible), DND
// duration, automatic AFK after 20 minutes without activity, and the
// Matrix/FLow homeserver declaration derived from it.
//
// Rules:
// - Invisible is client-side only: others see Offline, only this
//   client renders the grey ring on its own you-bar.
// - AFK only changes the dot to Idle (Matrix `unavailable`) and adds
//   `fr.wixonic.flow.afk: true`; the chosen status stays unchanged.
// - DND durations: timed ones expire automatically, End of session
//   lives in sessionStorage (cleared when the app/browser closes), and
//   Until changed persists in localStorage.
// - Non-FLow homeservers (Synapse, ...) only receive the minimal Matrix
//   `{ presence }` body; FLow fields are sent after the /_flow probe.

import { store } from "../matrix/store.js";

export const AFK_TIMEOUT_MS = 20 * 60 * 1000;

export const PRESENCE_STATUSES = [
	{ id: "online", label: "Online", dot: "online", icon: "circle" },
	{ id: "idle", label: "Idle", dot: "unavailable", icon: "moon" },
	{ id: "dnd", label: "Do Not Disturb", dot: "dnd", icon: "minus-circle" },
	{ id: "invisible", label: "Invisible", dot: "invisible", icon: "circle-dashed" },
	{ id: "live", label: "Live", dot: "live", disabled: true }
];

export const PRESENCE_STATUS_BY_ID = Object.fromEntries(PRESENCE_STATUSES.map((status) => [status.id, status]));

export const DND_DURATIONS = [
	{ id: "1h", label: "1 hour", sub: "Expires after 1 hour", ms: 60 * 60 * 1000 },
	{ id: "2h", label: "2 hours", sub: "Expires after 2 hours", ms: 2 * 60 * 60 * 1000 },
	{ id: "4h", label: "4 hours", sub: "Expires after 4 hours", ms: 4 * 60 * 60 * 1000 },
	{ id: "24h", label: "24 hours", sub: "Expires after 24 hours", ms: 24 * 60 * 60 * 1000 },
	{ id: "session", label: "End of session", sub: "Until the app or browser closes", ms: null },
	{ id: "until-changed", label: "Until changed", sub: "Stays until you change it", ms: null }
];

export const DND_DURATION_BY_ID = Object.fromEntries(DND_DURATIONS.map((duration) => [duration.id, duration]));
export const DEFAULT_DND_DURATION = "until-changed";

const SELECTABLE_STATUSES = new Set(["online", "idle", "dnd", "invisible"]);
const STORAGE_PREFIX = "flow.presence.v1";
const SESSION_STORAGE_PREFIX = "flow.presence.session.v1";

const defaultState = () => ({
	status: "online",
	duration: DEFAULT_DND_DURATION,
	dndUntil: null,
	afk: false
});

let state = defaultState();
let currentUserId = null;
let flowServerSupported = false;
let lastActivityAt = Date.now();
let dndTimer = null;
let afkTimer = null;
let unsubscribeStore = null;
let activityCleanups = [];
let pendingPresenceBody = null;
let syncingPresence = false;
const listeners = new Set();

const localKey = () => `${STORAGE_PREFIX}:${currentUserId || store.selfId || "anonymous"}`;
const sessionKey = () => `${SESSION_STORAGE_PREFIX}:${currentUserId || store.selfId || "anonymous"}`;

const storageOf = (name) => {
	try {
		return globalThis[name] ?? null;
	} catch {
		// Accessing storage can itself throw in sandboxed/private contexts.
		return null;
	}
};

const readStorage = (storage, key) => {
	try {
		const raw = storage?.getItem(key);
		if (!raw) return null;
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
};

const writeStorage = (storage, key, value) => {
	try {
		storage?.setItem(key, JSON.stringify(value));
	} catch {
		// Storage can be unavailable (private mode, quota); state stays in memory.
	}
};

const removeStorage = (storage, key) => {
	try {
		storage?.removeItem(key);
	} catch {
		// Best effort.
	}
};

const durationForRecord = (record) => {
	if (typeof record?.duration !== "string") return DEFAULT_DND_DURATION;
	if (!DND_DURATION_BY_ID[record.duration]) return DEFAULT_DND_DURATION;
	return record.duration;
};

const loadState = () => {
	const now = Date.now();

	const sessionRecord = readStorage(storageOf("sessionStorage"), sessionKey());
	if (sessionRecord?.status === "dnd" && sessionRecord.duration === "session") {
		return { status: "dnd", duration: "session", dndUntil: null, afk: false };
	}

	const record = readStorage(storageOf("localStorage"), localKey());
	if (!record || !SELECTABLE_STATUSES.has(record.status)) return defaultState();

	if (record.status !== "dnd") {
		return { status: record.status, duration: DEFAULT_DND_DURATION, dndUntil: null, afk: false };
	}

	const duration = durationForRecord(record);
	if (duration === "session") return defaultState();

	const durationMeta = DND_DURATION_BY_ID[duration];
	if (durationMeta?.ms) {
		const dndUntil = Number(record.dndUntil);
		if (!Number.isFinite(dndUntil) || dndUntil <= now) return defaultState();
		return { status: "dnd", duration, dndUntil, afk: false };
	}

	return { status: "dnd", duration, dndUntil: null, afk: false };
};

const saveState = () => {
	const storage = storageOf("localStorage");
	const sessionStorage = storageOf("sessionStorage");
	const key = localKey();
	const sessionStorageKey = sessionKey();

	if (state.status === "dnd" && state.duration === "session") {
		removeStorage(storage, key);
		writeStorage(sessionStorage, sessionStorageKey, { status: "dnd", duration: "session" });
		return;
	}

	removeStorage(sessionStorage, sessionStorageKey);
	if (state.status === "dnd") {
		writeStorage(storage, key, {
			status: "dnd",
			duration: state.duration,
			dndUntil: state.dndUntil
		});
	} else {
		writeStorage(storage, key, { status: state.status });
	}
};

export const getPresenceState = () => {
	const meta = PRESENCE_STATUS_BY_ID[state.status] ?? PRESENCE_STATUS_BY_ID.online;
	const duration = DND_DURATION_BY_ID[state.duration] ?? DND_DURATION_BY_ID[DEFAULT_DND_DURATION];
	return {
		status: state.status,
		label: meta.label,
		// Invisible keeps its dashed circle on our own you-bar regardless of AFK.
		dot: state.status === "invisible" ? meta.dot : state.afk ? "unavailable" : meta.dot,
		icon: state.afk && state.status !== "invisible" ? PRESENCE_STATUS_BY_ID.idle.icon : meta.icon,
		afk: state.afk,
		duration: state.duration,
		durationLabel: duration.label,
		dndUntil: state.dndUntil,
		notificationsSuppressed: state.status === "dnd"
	};
};

export const subscribePresence = (listener) => {
	listeners.add(listener);
	return () => listeners.delete(listener);
};

const notifyPresence = () => {
	const snapshot = getPresenceState();
	for (const listener of [...listeners]) listener(snapshot);
};

const matrixPresenceForState = () => {
	if (state.status === "invisible" || state.status === "offline") return "offline";
	if (state.afk) return "unavailable";
	if (state.status === "idle") return "unavailable";
	return "online";
};

const buildPresenceBody = () => {
	const presence = matrixPresenceForState();
	if (!flowServerSupported) return { presence };
	// Invisible stays client-side: clear FLow fields so other clients
	// cannot tell the account is merely invisible instead of offline.
	if (state.status === "invisible") {
		return {
			presence: "offline",
			"fr.wixonic.flow.status": null,
			"fr.wixonic.flow.afk": false
		};
	}
	if (state.status === "offline") {
		return {
			presence: "offline",
			"fr.wixonic.flow.status": null,
			"fr.wixonic.flow.afk": false
		};
	}
	return {
		presence,
		"fr.wixonic.flow.status": state.status,
		"fr.wixonic.flow.afk": state.afk
	};
};

const queuePresenceUpdate = (body) => {
	pendingPresenceBody = body;
	if (syncingPresence) return;
	syncingPresence = true;
	void (async () => {
		while (pendingPresenceBody) {
			const next = pendingPresenceBody;
			pendingPresenceBody = null;
			try {
				await store.client?.setPresence?.(next);
			} catch {
				// Non-FLow servers may reject extra fields; presence stays local.
			}
		}
		syncingPresence = false;
	})();
};

const applyPresence = () => {
	const snapshot = getPresenceState();
	store.setSelfPresence(snapshot.dot);
	notifyPresence();
	if (!store.ready || !store.client?.setPresence) return;
	queuePresenceUpdate(buildPresenceBody());
};

export const setFlowServerSupported = (supported) => {
	const next = Boolean(supported);
	if (flowServerSupported === next) return;
	flowServerSupported = next;
	if (next) applyPresence();
};

export const setPresenceStatus = (status) => {
	if (!SELECTABLE_STATUSES.has(status) || status === state.status) return;

	state = {
		...state,
		status,
		duration: DEFAULT_DND_DURATION,
		dndUntil: null
	};
	saveState();
	scheduleDndExpiry();
	applyPresence();
};

export const setDndDuration = (durationId) => {
	const duration = DND_DURATION_BY_ID[durationId];
	if (!duration) return;

	state = {
		...state,
		status: "dnd",
		duration: duration.id,
		dndUntil: duration.ms ? Date.now() + duration.ms : null
	};
	saveState();
	scheduleDndExpiry();
	applyPresence();
};

const expireDnd = () => {
	if (state.status !== "dnd") return;
	state = { ...state, status: "online", duration: DEFAULT_DND_DURATION, dndUntil: null };
	saveState();
	scheduleDndExpiry();
	applyPresence();
};

const scheduleDndExpiry = () => {
	if (dndTimer) clearTimeout(dndTimer);
	dndTimer = null;
	if (state.status !== "dnd" || !state.dndUntil) return;

	const remaining = state.dndUntil - Date.now();
	if (remaining <= 0) {
		expireDnd();
		return;
	}
	dndTimer = setTimeout(() => {
		dndTimer = null;
		if (state.status === "dnd" && state.dndUntil && Date.now() >= state.dndUntil) expireDnd();
		else scheduleDndExpiry();
	}, Math.min(remaining, 2_147_483_647));
};

const checkDndExpiry = () => {
	if (state.status === "dnd" && state.dndUntil && Date.now() >= state.dndUntil) expireDnd();
};

const markAfk = () => {
	if (state.afk) return;
	state = { ...state, afk: true };
	scheduleAfkCheck();
	applyPresence();
};

const scheduleAfkCheck = () => {
	if (afkTimer) clearTimeout(afkTimer);
	afkTimer = null;
	if (state.afk) return;

	const remaining = lastActivityAt + AFK_TIMEOUT_MS - Date.now();
	if (remaining <= 0) {
		markAfk();
		return;
	}
	afkTimer = setTimeout(() => {
		afkTimer = null;
		if (!state.afk && Date.now() - lastActivityAt >= AFK_TIMEOUT_MS) markAfk();
		else scheduleAfkCheck();
	}, Math.min(remaining, 2_147_483_647));
};

const checkAfkExpiry = () => {
	if (!state.afk && Date.now() - lastActivityAt >= AFK_TIMEOUT_MS) markAfk();
};

const onActivity = () => {
	const now = Date.now();
	if (now - lastActivityAt < 1000) return;
	lastActivityAt = now;
	if (state.afk) {
		state = { ...state, afk: false };
		applyPresence();
	}
	scheduleAfkCheck();
};

const onVisibilityChange = () => {
	if (globalThis.document?.visibilityState !== "visible") return;
	checkDndExpiry();
	checkAfkExpiry();
};

export const startPresence = ({ userId } = {}) => {
	stopPresence();

	currentUserId = userId || store.selfId || null;
	state = loadState();
	saveState();
	lastActivityAt = Date.now();

	const activityEvents = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"];
	for (const eventName of activityEvents) {
		globalThis.window?.addEventListener?.(eventName, onActivity, { passive: true });
		activityCleanups.push(() => globalThis.window?.removeEventListener?.(eventName, onActivity, { passive: true }));
	}
	globalThis.document?.addEventListener?.("visibilitychange", onVisibilityChange);
	activityCleanups.push(() => globalThis.document?.removeEventListener?.("visibilitychange", onVisibilityChange));

	unsubscribeStore = store.subscribe((descriptor) => {
		if (descriptor.type === "sync" && descriptor.state === "PREPARED") applyPresence();
	});

	scheduleDndExpiry();
	scheduleAfkCheck();
	applyPresence();
};

export const stopPresence = () => {
	for (const cleanup of activityCleanups) cleanup();
	activityCleanups = [];
	unsubscribeStore?.();
	unsubscribeStore = null;
	if (dndTimer) clearTimeout(dndTimer);
	if (afkTimer) clearTimeout(afkTimer);
	dndTimer = null;
	afkTimer = null;
	pendingPresenceBody = null;
	flowServerSupported = false;
};
