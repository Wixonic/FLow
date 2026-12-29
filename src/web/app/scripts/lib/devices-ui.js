// Settings → Appareils: list/revoke sessions, verify this device,
// link a new device (MSC4108 QR + OAuth2 device authorization, or a
// bare user code), and unlock secret storage with the recovery key.

import { CryptoEvent } from "matrix-js-sdk/lib/crypto-api/CryptoEvent.js";

import {
	decideDeviceAuthorization,
	deleteDevice,
	deleteMultipleDevices,
	isQrLinkingAvailable,
	listDevicesWithStatus,
	parseUserCode,
	renameDevice
} from "../matrix/devices.js";
import { errorMessage, unlockSecretStorage } from "../matrix/client.js";

import { openDeviceLinkDialog } from "./device-link-dialog.js";
import { requestDeviceVerificationFlow } from "./verification-ui.js";
import { showDialog } from "./dialogs.js";
import { element } from "./element.js";

const showSubDialog = (dialog) => showDialog(dialog, { replace: false });

const textField = (label_text, input) => {
	const field = element("div", "s-field");
	const label = element("label", null, label_text);
	field.append(label, input);
	return field;
};

export const devicesSettingsSection = async (client, status) => {
	const section = element("div", "settings-devices");

	if (!client) {
		section.append(element("p", "media-cache-note", "Not connected."));
		return section;
	}

	let rendering = false;
	let render_queued = false;

	const render = async () => {
		if (rendering) {
			render_queued = true;
			return;
		}
		rendering = true;
		try {
			do {
				render_queued = false;
				await renderOnce();
			} while (render_queued && section.isConnected);
		} finally {
			rendering = false;
		}
	};

	const renderOnce = async () => {
		section.replaceChildren();
		status.textContent = "Loading devices…";

		let devices;
		let current_device_id;
		try {
			({ devices, currentDeviceId: current_device_id } = await listDevicesWithStatus(client));
		} catch (error) {
			status.textContent = `Could not load devices: ${errorMessage(error)}`;
			section.append(element("p", "media-cache-error", errorMessage(error)));
			return;
		}
		if (!section.isConnected && section.childNodes.length === 0) {
			// Section was detached before we rendered (settings closed
			// while loading): still populate it, callers may re-attach.
		}

		const unverified = devices.filter((d) => !d.verified);
		const selected = new Set();

		// -- Security banner --------------------------------------------
		const banner = element("div", unverified.length ? "s-dev-banner warning" : "s-dev-banner success");
		const banner_text = element("div", "s-dev-banner-text");
		banner_text.append(
			element("strong", null, unverified.length
				? `Unverified devices (${unverified.length})`
				: "All devices are verified"),
			element("span", null, unverified.length
				? "Verify your devices to better protect your messages, or remove the ones you no longer recognise."
				: "Your account has the highest level of security.")
		);
		banner.append(element("span", "s-dev-banner-icon", unverified.length ? "!" : "✓"), banner_text);
		section.append(banner);

		// -- Link a new device (MSC4108 + OAuth2) ------------------------
		section.append(buildLinkCard());

		// -- Recovery-key unlock -----------------------------------------
		section.append(buildRecoveryCard());

		// -- Bulk actions --------------------------------------------------
		const bulk_bar = element("div", "s-row s-dev-bulk-bar");
		const bulk_btn = element("button", "button s-btn danger sm", "Remove selected (0)");
		bulk_btn.type = "button";
		bulk_btn.disabled = true;
		const syncBulk = () => {
			bulk_btn.textContent = `Remove selected (${selected.size})`;
			bulk_btn.disabled = selected.size === 0;
		};
		bulk_btn.addEventListener("click", () => confirmBulkDelete([...selected]));
		bulk_bar.append(bulk_btn);
		section.append(bulk_bar);

		// -- Device list ---------------------------------------------------
		const list_header = element("div", "s-dev-list-header");
		const select_all = element("input", "s-dev-select");
		select_all.type = "checkbox";
		select_all.setAttribute("aria-label", "Select all");
		const checkboxes = [];
		select_all.addEventListener("change", () => {
			for (const box of checkboxes) {
				box.checked = select_all.checked;
				if (select_all.checked) selected.add(box.dataset.id);
				else selected.delete(box.dataset.id);
			}
			syncBulk();
		});
		list_header.append(select_all, element("span", null, `Devices (${devices.length})`));
		section.append(list_header);

		if (devices.length === 0) {
			section.append(element("p", "media-cache-note", "No devices found."));
		}

		for (const device of devices) {
			section.append(buildDeviceItem(device, { currentDeviceId: current_device_id, selected, checkboxes, syncBulk }));
		}

		status.textContent = "Ready";
	};

	const buildDeviceItem = (device, { selected, checkboxes, syncBulk: sync_bulk }) => {
		const item = element("div", `s-dev-item${device.verified ? " verified" : ""}${device.blocked ? " blocked" : ""}`);

		const status_label = device.blocked
			? "Blocked"
			: device.verified
				? "Verified"
				: device.statusKnown
					? "Unverified"
					: "No published keys";
		const last_seen = device.last_seen_ts
			? new Date(device.last_seen_ts).toLocaleString()
			: "—";

		const top = element("div", "s-dev-top");
		const left = element("div", "s-dev-meta-group");

		const select = element("input", "s-dev-select");
		select.type = "checkbox";
		select.dataset.id = device.device_id;
		// The current session cannot be bulk-deleted from here.
		select.disabled = device.isCurrent;
		select.setAttribute("aria-label", `Select ${device.display_name || device.device_id}`);
		checkboxes.push(select);
		select.addEventListener("change", () => {
			if (select.checked) selected.add(device.device_id);
			else selected.delete(device.device_id);
			sync_bulk();
		});

		const info = element("div", "s-dev-info");
		const name_row = element("div", "s-dev-name-row");
		name_row.append(element("strong", null, device.display_name || device.device_id));
		if (device.isCurrent) name_row.append(element("span", "s-dev-badge current", "Current"));
		if (device.signedByOwner) name_row.append(element("span", "s-dev-badge", "Signed by owner"));
		info.append(
			name_row,
			element("span", "s-dev-sub", `${status_label} · Last seen: ${last_seen}`)
		);
		left.append(select, element("span", "s-dev-icon", device.isCurrent ? "💻" : "📱"), info);

		const expand_btn = element("button", "hicon-btn", "▼");
		expand_btn.type = "button";
		expand_btn.setAttribute("aria-label", "Device details");
		top.append(left, expand_btn);

		// Expandable drawer: id, rename, verify, delete.
		const drawer = element("div", "s-dev-drawer");
		drawer.hidden = true;
		expand_btn.addEventListener("click", () => {
			drawer.hidden = !drawer.hidden;
			expand_btn.textContent = drawer.hidden ? "▼" : "▲";
		});

		const id_field = element("div", "s-field");
		id_field.append(
			element("label", null, "Device ID"),
			element("span", "mono", device.device_id)
		);

		const rename_input = element("input", "s-inp");
		rename_input.type = "text";
		rename_input.value = device.display_name ?? "";
		rename_input.placeholder = "Device name";
		rename_input.maxLength = 256;
		const rename_btn = element("button", "button s-btn sm", "Rename");
		rename_btn.type = "button";
		rename_btn.addEventListener("click", async () => {
			rename_btn.disabled = true;
			try {
				await renameDevice(client, device.device_id, rename_input.value.trim());
				status.textContent = "Device renamed.";
				await render();
			} catch (error) {
				status.textContent = `Could not rename: ${errorMessage(error)}`;
			} finally {
				rename_btn.disabled = false;
			}
		});
		const rename_row = element("div", "s-row");
		rename_row.append(rename_input, rename_btn);
		const rename_field = textField("Device name", rename_row);

		const actions = element("div", "s-row s-dev-actions");
		if (!device.verified) {
			const verify_btn = element("button", "button s-btn prim sm",
				device.isCurrent ? "Verify this device" : "Verify device");
			verify_btn.type = "button";
			verify_btn.addEventListener("click", async () => {
				try {
					await requestDeviceVerificationFlow(client, {
						deviceId: device.isCurrent ? undefined : device.device_id,
						onDone: () => void render()
					});
				} catch (error) {
					status.textContent = `Could not verify: ${errorMessage(error)}`;
				}
			});
			actions.append(verify_btn);
		}
		if (!device.isCurrent) {
			const delete_btn = element("button", "button s-btn danger sm", "Remove this session");
			delete_btn.type = "button";
			delete_btn.addEventListener("click", () => confirmSingleDelete(device));
			actions.append(delete_btn);
		}

		drawer.append(id_field, rename_field, actions);
		item.append(top, drawer);
		return item;
	};

	// -- Sub-dialogs -----------------------------------------------------

	const confirmSingleDelete = (device) => {
		const dialog = element("dialog", "media-cache-dialog verification-dialog");
		dialog.append(
			element("h2", null, "Remove this session?"),
			element("p", "media-cache-note",
				`“${device.display_name || device.device_id}” will be signed out immediately. This cannot be undone.`)
		);
		const error_el = element("p", "media-cache-error");
		error_el.hidden = true;
		const row = element("div", "media-cache-actions");
		const cancel = element("button", "button", "Cancel");
		cancel.type = "button";
		cancel.addEventListener("click", () => dialog.close());
		const confirm_btn = element("button", "button media-cache-danger", "Remove");
		confirm_btn.type = "button";
		confirm_btn.addEventListener("click", async () => {
			confirm_btn.disabled = true;
			cancel.disabled = true;
			try {
				await deleteDevice(client, device.device_id);
				dialog.close();
				status.textContent = "Session removed.";
				await render();
			} catch (error) {
				error_el.textContent = errorMessage(error);
				error_el.hidden = false;
				confirm_btn.disabled = false;
				cancel.disabled = false;
			}
		});
		row.append(confirm_btn, cancel);
		dialog.append(error_el, row);
		showSubDialog(dialog);
	};

	const confirmBulkDelete = (device_ids) => {
		if (device_ids.length === 0) return;
		const dialog = element("dialog", "media-cache-dialog verification-dialog");
		dialog.append(
			element("h2", null, `Remove ${device_ids.length} session(s)?`),
			element("p", "media-cache-note",
				"These devices will be signed out immediately. Confirm with your account password.")
		);

		const form = element("form", "media-cache-controls");
		const password_input = element("input");
		password_input.type = "password";
		password_input.autocomplete = "current-password";
		password_input.required = true;
		form.append(textField("Account password", password_input));

		const error_el = element("p", "media-cache-error");
		error_el.setAttribute("role", "alert");
		error_el.hidden = true;
		const row = element("div", "media-cache-actions");
		const cancel = element("button", "button", "Cancel");
		cancel.type = "button";
		cancel.addEventListener("click", () => dialog.close());
		const confirm_btn = element("button", "button media-cache-danger", "Remove sessions");
		confirm_btn.type = "submit";
		row.append(confirm_btn, cancel);
		form.append(error_el, row);
		dialog.append(form);

		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			confirm_btn.disabled = true;
			cancel.disabled = true;
			error_el.hidden = true;
			try {
				await deleteMultipleDevices(client, device_ids, password_input.value);
				dialog.close();
				status.textContent = "Sessions removed.";
				await render();
			} catch (error) {
				error_el.textContent = errorMessage(error);
				error_el.hidden = false;
				confirm_btn.disabled = false;
				cancel.disabled = false;
				password_input.select();
			}
		});

		showSubDialog(dialog);
		password_input.focus();
	};

	const buildRecoveryCard = () => {
		const card = element("div", "s-dev-link-card");
		card.append(
			element("h4", null, "Recovery key"),
			element("p", "media-cache-note",
				"Unlock secret storage (message key backup) with your recovery passphrase or key.")
		);
		const row = element("div", "media-cache-actions");
		const unlock_btn = element("button", "button s-btn sm", "Unlock with recovery key");
		unlock_btn.type = "button";
		unlock_btn.addEventListener("click", () => {
			const dialog = element("dialog", "media-cache-dialog verification-dialog");
			dialog.append(
				element("h2", null, "Unlock secret storage"),
				element("p", "media-cache-note", "Recovery passphrase or recovery key (shown when security was set up).")
			);
			const form = element("form", "media-cache-controls");
			const input = element("input");
			input.type = "password";
			input.autocomplete = "current-password";
			input.required = true;
			form.append(textField("Recovery passphrase or key", input));
			const error_el = element("p", "media-cache-error");
			error_el.hidden = true;
			const progress = element("p", "media-cache-note");
			progress.hidden = true;
			const actions = element("div", "media-cache-actions");
			const submit = element("button", "button media-cache-primary", "Unlock");
			submit.type = "submit";
			const later = element("button", "button", "Cancel");
			later.type = "button";
			later.addEventListener("click", () => dialog.close());
			actions.append(submit, later);
			form.append(error_el, progress, actions);
			form.addEventListener("submit", async (event) => {
				event.preventDefault();
				submit.disabled = true;
				later.disabled = true;
				error_el.hidden = true;
				progress.hidden = false;
				progress.textContent = "Unlocking…";
				try {
					await unlockSecretStorage(client, input.value, {
						onProgress: (total) => {
							progress.textContent = total ? `Downloading backed-up keys… (${total})` : "Downloading backed-up keys…";
						}
					});
					dialog.close();
					status.textContent = "Secret storage unlocked.";
					await render();
				} catch (error) {
					error_el.textContent = errorMessage(error);
					error_el.hidden = false;
					progress.hidden = true;
					submit.disabled = false;
					later.disabled = false;
				}
			});
			dialog.append(form);
			showSubDialog(dialog);
			input.focus();
		});
		row.append(unlock_btn);
		card.append(row);
		return card;
	};

	const buildLinkCard = () => {
		const card = element("div", "s-dev-link-card");
		card.append(
			element("h4", null, "Link a new device"),
			element("p", "media-cache-note",
				"Scan a QR code from the new device to sign it in and share your encryption keys (MSC4108), or enter the user code it shows.")
		);

		const qr_available = qr_linking_available;
		const qr_btn = element("button", "button s-btn prim", "Show QR code");
		qr_btn.type = "button";
		qr_btn.disabled = !qr_available;
		qr_btn.addEventListener("click", () => void openDeviceLinkDialog({ client, status, refresh: render }));
		const qr_actions = element("div", "media-cache-actions");
		qr_actions.append(qr_btn);
		card.append(qr_actions);
		if (!qr_available) {
			card.append(element("p", "media-cache-note",
				"Your account provider does not support this: use the user code below."));
		}

		// Manual user-code approval (OAuth2 device authorization).
		const code_form = element("form", "media-cache-controls");
		const code_input = element("input", "s-inp");
		code_input.type = "text";
		code_input.placeholder = "User code (e.g. ABCD-EFGH) or full link";
		code_input.autocomplete = "off";
		const code_error = element("p", "media-cache-error");
		code_error.hidden = true;
		const code_row = element("div", "s-row");
		const approve_btn = element("button", "button s-btn sm prim", "Allow");
		approve_btn.type = "submit";
		const deny_btn = element("button", "button s-btn sm danger", "Deny");
		deny_btn.type = "button";
		const decide = async (decision) => {
			const user_code = parseUserCode(code_input.value);
			code_error.hidden = true;
			if (!user_code) {
				code_error.textContent = "Enter the user code first.";
				code_error.hidden = false;
				return;
			}
			approve_btn.disabled = true;
			deny_btn.disabled = true;
			try {
				await decideDeviceAuthorization(client, user_code, decision);
				status.textContent = decision === "approve" ? "Device allowed." : "Device denied.";
				code_input.value = "";
				await render();
			} catch (error) {
				code_error.textContent = errorMessage(error);
				code_error.hidden = false;
			} finally {
				approve_btn.disabled = false;
				deny_btn.disabled = false;
			}
		};
		approve_btn.addEventListener("click", (event) => {
			event.preventDefault();
			void decide("approve");
		});
		deny_btn.addEventListener("click", () => void decide("deny"));
		code_row.append(code_input, approve_btn, deny_btn);
		code_form.append(textField("User code", code_row), code_error);
		code_form.addEventListener("submit", (event) => event.preventDefault());
		card.append(code_form);
		return card;
	};

	// QR availability is checked once; the card above closes over it.
	let qr_linking_available = false;
	try {
		qr_linking_available = await isQrLinkingAvailable(client);
	} catch {
		qr_linking_available = false;
	}

	// Live refresh when devices / trust change. The section lives inside
	// the settings dialog; listeners are removed once it disconnects.
	let refresh_timer = null;
	const onCryptoChange = () => {
		if (!section.isConnected) {
			client.off?.(CryptoEvent.DevicesUpdated, onCryptoChange);
			client.off?.(CryptoEvent.KeysChanged, onCryptoChange);
			client.off?.(CryptoEvent.UserTrustStatusChanged, onCryptoChange);
			return;
		}
		clearTimeout(refresh_timer);
		refresh_timer = setTimeout(() => void render(), 300);
	};
	client.on(CryptoEvent.DevicesUpdated, onCryptoChange);
	client.on(CryptoEvent.KeysChanged, onCryptoChange);
	client.on(CryptoEvent.UserTrustStatusChanged, onCryptoChange);

	await render();
	return section;
};
