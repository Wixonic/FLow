export const DEFAULT_QUOTA_BYTES = 10 * 1024 ** 3; // 10 GiB
export const QUOTA_POPUP_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;
export const ENCRYPTION_PROMPT_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;

const SETTINGS_KEY = "flow.mediaCache.settings.v1";

const defaultSettings = () => ({
	quotaBytes: DEFAULT_QUOTA_BYTES, // null = unlimited
	autoArchive: true,
	encryptionEnabled: false,
	quotaPopupSnoozeUntil: 0,
	lastQuotaPopupAt: 0,
	encryptionPromptSnoozeUntil: 0,
	encryptionPromptDismissed: false
});

export const createMemoryStorage = () => {
	const map = new Map();
	return {
		getItem: (key) => map.get(key) ?? null,
		setItem: (key, value) => void map.set(key, String(value)),
		removeItem: (key) => void map.delete(key)
	};
};

export const resolveStorage = (storage) => {
	if (storage) return storage;
	try {
		if (globalThis.localStorage) return globalThis.localStorage;
	} catch {
		// Access can throw in hardened contexts; fall through to memory.
	}
	return createMemoryStorage();
};

export const loadSettings = (storage) => {
	try {
		const raw = resolveStorage(storage).getItem(SETTINGS_KEY);
		return { ...defaultSettings(), ...(raw ? JSON.parse(raw) : {}) };
	} catch {
		return defaultSettings();
	}
};

export const saveSettings = (storage, settings) => {
	try {
		resolveStorage(storage).setItem(SETTINGS_KEY, JSON.stringify(settings));
	} catch {
		// Persistence is best-effort; in-memory settings still apply.
	}
};

export const shouldShowQuotaPopup = (settings, now = Date.now()) =>
	settings.quotaBytes !== null && now >= (settings.quotaPopupSnoozeUntil ?? 0);

export const shouldShowEncryptionPopup = (settings, now = Date.now()) =>
	!settings.encryptionEnabled
	&& !settings.encryptionPromptDismissed
	&& now >= (settings.encryptionPromptSnoozeUntil ?? 0);
