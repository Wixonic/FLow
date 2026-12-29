// Storage settings dialog + one-shot popups for the media cache.
//
// Popups (roadmap M10):
//  - Quota: shown when the cache reaches the quota (default 10 GiB),
//    proposing to raise it, purge old unpinned entries, or open these
//    settings. Snoozed 7 days on dismissal, at most once per session.
//  - Encryption opt-in: shown once, when a decrypted E2EE plaintext
//    blob is about to be archived while encryption is off. Snoozed
//    30 days on "not now", permanently dismissed on "never".

import {
	DEFAULT_QUOTA_BYTES,
	ENCRYPTION_PROMPT_SNOOZE_MS,
	QUOTA_POPUP_SNOOZE_MS,
	createLocalKeyProvider,
	shouldShowEncryptionPopup,
	shouldShowQuotaPopup
} from "./media-cache.js";
import { showDialog } from "./dialogs.js";
import { element } from "./element.js";

export { showDialog };

export const formatCacheBytes = (bytes) => {
	if (!Number.isFinite(bytes) || bytes === null) return "—";
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KiB", "MiB", "GiB", "TiB"];
	let value = bytes;
	let unit = "B";
	for (const next of units) {
		value /= 1024;
		unit = next;
		if (value < 1024) break;
	}
	return `${value.toFixed(1)} ${unit}`;
};

const GIB = 1024 ** 3;
const QUOTA_OPTIONS = [
	{ label: "1 GiB", value: 1 * GIB },
	{ label: "2 GiB", value: 2 * GIB },
	{ label: "5 GiB", value: 5 * GIB },
	{ label: "10 GiB (default)", value: DEFAULT_QUOTA_BYTES },
	{ label: "20 GiB", value: 20 * GIB },
	{ label: "50 GiB", value: 50 * GIB },
	{ label: "Unlimited", value: null }
];

let quota_popup_shown_this_session = false;

export const enableMediaCacheEncryption = async (cache) => {
	cache.setEncryptionKeyProvider(createLocalKeyProvider(cache.storage));
	cache.updateSettings({ encryptionEnabled: true, encryptionPromptDismissed: false, encryptionPromptSnoozeUntil: 0 });
	return cache.migrateEncryption();
};

export const maybeShowQuotaPopup = async (cache) => {
	if (typeof document === "undefined") return false;
	await cache.init();
	const stats = cache.stats();
	if (!shouldShowQuotaPopup(cache.settings, cache.now()) || quota_popup_shown_this_session) return false;
	if (stats.quotaBytes === null || stats.storedBytes < stats.quotaBytes) return false;
	quota_popup_shown_this_session = true;

	const dialog = element("dialog", "media-cache-dialog quota-popup");
	const title = element("h2", null, "Media cache is full");
	const body = element("p", "media-cache-note",
		`The cache reached its ${formatCacheBytes(stats.quotaBytes)} limit `
		+ `(${formatCacheBytes(stats.pinnedBytes)} pinned, ${formatCacheBytes(stats.evictableBytes)} evictable, `
		+ `${stats.serverMissingCount} item(s) only exist locally now). Raise the limit to keep archiving, `
		+ `purge old unpinned items, or adjust this later in Settings → Storage.`);
	const actions = element("div", "media-cache-actions");

	const snooze = () => cache.updateSettings({
		quotaPopupSnoozeUntil: cache.now() + QUOTA_POPUP_SNOOZE_MS,
		lastQuotaPopupAt: cache.now()
	});

	const raise = element("button", "button media-cache-primary", "Raise to 20 GiB");
	raise.addEventListener("click", () => {
		cache.updateSettings({ quotaBytes: 20 * GIB, quotaPopupSnoozeUntil: 0 });
		dialog.close();
	});

	const purge = element("button", "button", "Purge old unpinned items");
	purge.addEventListener("click", async () => {
		await cache.purge({ mode: "unpinned" });
		snooze();
		dialog.close();
	});

	const open_settings = element("button", "button", "Open storage settings");
	open_settings.addEventListener("click", () => {
		snooze();
		dialog.close();
		openStorageSettings(cache);
	});

	const later = element("button", "button", "Later");
	later.addEventListener("click", () => {
		snooze();
		dialog.close();
	});

	actions.append(raise, purge, open_settings, later);
	dialog.append(title, body, actions);
	showDialog(dialog);
	return true;
};

export const maybeShowEncryptionPopup = async (cache) => {
	if (typeof document === "undefined") return false;
	await cache.init();
	if (!shouldShowEncryptionPopup(cache.settings, cache.now())) return false;

	const dialog = element("dialog", "media-cache-dialog encryption-popup");
	const title = element("h2", null, "Encrypt the media cache?");
	const body = element("p", "media-cache-note",
		"A decrypted (E2EE) media item is about to be archived on this device. "
		+ "Encryption at rest keeps it private if the device or its backups are compromised. "
		+ "It is off by default and can be changed any time in Settings → Storage.");
	const actions = element("div", "media-cache-actions");

	const snooze = () => cache.updateSettings({ encryptionPromptSnoozeUntil: cache.now() + ENCRYPTION_PROMPT_SNOOZE_MS });

	const enable = element("button", "button media-cache-primary", "Enable encryption");
	enable.addEventListener("click", async () => {
		dialog.close();
		await enableMediaCacheEncryption(cache);
	});

	const later = element("button", "button", "Not now");
	later.addEventListener("click", () => {
		snooze();
		dialog.close();
	});

	const never = element("button", "button", "Never ask again");
	never.addEventListener("click", () => {
		cache.updateSettings({ encryptionPromptDismissed: true });
		dialog.close();
	});

	actions.append(enable, later, never);
	dialog.append(title, body, actions);
	showDialog(dialog);
	return true;
};

export const storageSettingsSection = async (cache, { onLogout: on_logout } = {}) => {
	if (typeof document === "undefined") return null;
	await cache.init();

	const section = element("div", "storage-settings");

	// Quota summary: used / limit + segmented bar (pinned white, cached dim).
	const stats_block = element("div", "s-storage-stats");
	const quota_head = element("div", "s-quota-head");
	const used_label = element("b", null, "");
	const limit_label = element("span", "mono s-quota-limit", "");
	quota_head.append(used_label, limit_label);
	const quota_bar = element("div", "quota-bar");
	const pinned_bar = element("span", "pinned");
	const cached_bar = element("span", "cached");
	quota_bar.append(pinned_bar, cached_bar);
	const stats_line = element("p", "media-cache-stats mono");
	stats_block.append(quota_head, quota_bar, stats_line);

	const note = element("p", "media-cache-note",
		"Cached media also archives items the server may delete by retention. "
		+ "Pinned items are exempt from the quota and purges.");

	const controls = element("div", "media-cache-controls");

	// Cache limit select.
	const quota_field = element("div", "s-field");
	const quota_label = element("label", null, "Cache limit");
	const quota_select = element("select", "s-inp");
	for (const option of QUOTA_OPTIONS) {
		const node = element("option", null, option.label);
		node.value = option.value === null ? "unlimited" : String(option.value);
		quota_select.append(node);
	}
	quota_select.value = cache.settings.quotaBytes === null ? "unlimited" : String(cache.settings.quotaBytes);
	quota_label.htmlFor = "settings-quota-select";
	quota_select.id = "settings-quota-select";
	quota_field.append(quota_label, quota_select);
	quota_select.addEventListener("change", () => {
		cache.updateSettings({
			quotaBytes: quota_select.value === "unlimited" ? null : Number(quota_select.value),
			quotaPopupSnoozeUntil: 0
		});
		quota_popup_shown_this_session = false;
		renderStats();
	});

	// Auto-archive toggle.
	const archive_row = element("div", "s-row s-toggle-row");
	const archive_toggle = element("input", "toggle-sw");
	archive_toggle.type = "checkbox";
	archive_toggle.checked = cache.settings.autoArchive;
	archive_row.append(element("span", null, "Archive media automatically"), archive_toggle);
	archive_toggle.addEventListener("change", () => cache.updateSettings({ autoArchive: archive_toggle.checked }));

	// Encryption toggle.
	const encryption_row = element("div", "s-row s-toggle-row");
	const encryption_toggle = element("input", "toggle-sw");
	encryption_toggle.type = "checkbox";
	encryption_toggle.checked = cache.settings.encryptionEnabled;
	encryption_row.append(element("span", null, "Encrypt cache at rest (opt-in)"), encryption_toggle);
	encryption_toggle.addEventListener("change", async () => {
		encryption_toggle.disabled = true;
		try {
			if (encryption_toggle.checked) {
				await enableMediaCacheEncryption(cache);
			} else {
				cache.updateSettings({ encryptionEnabled: false });
				await cache.migrateEncryption();
			}
		} finally {
			encryption_toggle.disabled = false;
			encryption_toggle.checked = cache.settings.encryptionEnabled;
		}
	});

	controls.append(quota_field, archive_row, encryption_row);

	const purge_actions = element("div", "media-cache-actions s-purge-actions");
	const renderStats = () => {
		const stats = cache.stats();
		const stored = Math.max(0, stats.storedBytes ?? 0);
		const pinned = Math.max(0, stats.pinnedBytes ?? 0);
		const cached = Math.max(0, stored - pinned);
		const quota = stats.quotaBytes;
		used_label.textContent = `${formatCacheBytes(stored)} used`;
		limit_label.textContent = quota === null ? "Unlimited" : `${formatCacheBytes(quota)} limit`;
		const scale = quota && quota > 0 ? Math.min(1, stored / quota) : 1;
		const total = stored > 0 ? 100 : 0;
		const pinned_pct = stored > 0 ? (pinned / stored) * total * scale : 0;
		const cached_pct = stored > 0 ? (cached / stored) * total * scale : 0;
		pinned_bar.style.width = `${pinned_pct}%`;
		cached_bar.style.width = `${cached_pct}%`;
		stats_line.textContent = `${formatCacheBytes(pinned)} pinned - ${formatCacheBytes(cached)} cached `
			+ `- ${stats.serverMissingCount} only on this device`;
	};
	const purgeButton = (label, options, extra_class = "") => {
		const button = element("button", `button s-btn sm${extra_class ? ` ${extra_class}` : ""}`, label);
		button.addEventListener("click", async () => {
			const { removed } = await cache.purge(options);
			stats_line.textContent = `Removed ${removed} item(s).`;
			renderStats();
		});
		return button;
	};
	purge_actions.append(
		purgeButton("Purge thumbnails", { mode: "thumbnails" }),
		purgeButton("Purge unpinned", { mode: "unpinned" }),
		purgeButton("Purge > 90 days", { mode: "olderThan", olderThan: 90 * 24 * 60 * 60 * 1000 }),
		purgeButton("Purge everything", { mode: "all" })
	);

	const sections = [stats_block, note, controls, purge_actions];

	if (on_logout) {
		const logout = element("button", "button s-btn sm danger", "Log out");
		logout.addEventListener("click", () => {
			// No `dialog` variable exists in this scope (the section is
			// embedded in different dialogs): close the host dialog if
			// any, then actually log out.
			logout.closest("dialog")?.close();
			on_logout();
		});
		purge_actions.append(logout);
	}

	section.append(...sections);
	renderStats();
	return section;
};

export const openStorageSettings = async (cache, { onLogout: on_logout } = {}) => {
	if (typeof document === "undefined") return null;

	const dialog = element("dialog", "media-cache-dialog storage-dialog");
	dialog.append(element("h2", null, "Storage"));
	dialog.append(await storageSettingsSection(cache, { onLogout: on_logout }));

	const close = element("button", "button media-cache-primary", "Close");
	close.addEventListener("click", () => dialog.close());
	dialog.append(close);

	showDialog(dialog);
	return dialog;
};
