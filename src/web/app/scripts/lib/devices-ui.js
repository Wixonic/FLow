// Settings → Appareils: list/revoke sessions, verify this device,
// link a new device (MSC4108 QR + OAuth2 device authorization, or a
// bare user code), and unlock secret storage with the recovery key.

import { CryptoEvent } from "matrix-js-sdk/lib/crypto-api/CryptoEvent.js";
import { renderSVG } from "uqr";

import {
	decideDeviceAuthorization,
	deleteDevice,
	deleteMultipleDevices,
	isQrLinkingAvailable,
	listDevicesWithStatus,
	parseUserCode,
	renameDevice,
	startQrLinking
} from "../matrix/devices.js";
import { errorMessage, unlockSecretStorage } from "../matrix/client.js";

import { requestDeviceVerificationFlow } from "./verification-ui.js";
import { element } from "./element.js";

// Like showDialog but keeps the settings dialog (and any other dialog)
// alive underneath: used for QR/password sub-dialogs opened from here.
const showSubDialog = (dialog) => {
	(document.querySelector(".flow-app") ?? document.body).append(dialog);
	dialog.addEventListener("click", (event) => {
		if (event.target === dialog) dialog.close();
	});
	if (typeof dialog.showModal === "function") dialog.showModal();
	else dialog.setAttribute("open", "");
	return dialog;
};

const textField = (labelText, input) => {
	const field = element("div", "s-field");
	const label = element("label", null, labelText);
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
	let renderQueued = false;

	const render = async () => {
		if (rendering) {
			renderQueued = true;
			return;
		}
		rendering = true;
		try {
			do {
				renderQueued = false;
				await renderOnce();
			} while (renderQueued && section.isConnected);
		} finally {
			rendering = false;
		}
	};

	const renderOnce = async () => {
		section.replaceChildren();
		status.textContent = "Loading devices…";

		let devices;
		let currentDeviceId;
		try {
			({ devices, currentDeviceId } = await listDevicesWithStatus(client));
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
		const bannerText = element("div", "s-dev-banner-text");
		bannerText.append(
			element("strong", null, unverified.length
				? `Unverified devices (${unverified.length})`
				: "All devices are verified"),
			element("span", null, unverified.length
				? "Verify your devices to better protect your messages, or remove the ones you no longer recognise."
				: "Your account has the highest level of security.")
		);
		banner.append(element("span", "s-dev-banner-icon", unverified.length ? "!" : "✓"), bannerText);
		section.append(banner);

		// -- Link a new device (MSC4108 + OAuth2) ------------------------
		section.append(buildLinkCard());

		// -- Recovery-key unlock -----------------------------------------
		section.append(buildRecoveryCard());

		// -- Bulk actions --------------------------------------------------
		const bulkBar = element("div", "s-row s-dev-bulk-bar");
		const bulkBtn = element("button", "button s-btn danger sm", "Remove selected (0)");
		bulkBtn.type = "button";
		bulkBtn.disabled = true;
		const syncBulk = () => {
			bulkBtn.textContent = `Remove selected (${selected.size})`;
			bulkBtn.disabled = selected.size === 0;
		};
		bulkBtn.addEventListener("click", () => confirmBulkDelete([...selected]));
		bulkBar.append(bulkBtn);
		section.append(bulkBar);

		// -- Device list ---------------------------------------------------
		const listHeader = element("div", "s-dev-list-header");
		const selectAll = element("input", "s-dev-select");
		selectAll.type = "checkbox";
		selectAll.setAttribute("aria-label", "Select all");
		const checkboxes = [];
		selectAll.addEventListener("change", () => {
			for (const box of checkboxes) {
				box.checked = selectAll.checked;
				if (selectAll.checked) selected.add(box.dataset.id);
				else selected.delete(box.dataset.id);
			}
			syncBulk();
		});
		listHeader.append(selectAll, element("span", null, `Devices (${devices.length})`));
		section.append(listHeader);

		if (devices.length === 0) {
			section.append(element("p", "media-cache-note", "No devices found."));
		}

		for (const device of devices) {
			section.append(buildDeviceItem(device, { currentDeviceId, selected, checkboxes, syncBulk }));
		}

		status.textContent = "Ready";
	};

	const buildDeviceItem = (device, { selected, checkboxes, syncBulk }) => {
		const item = element("div", `s-dev-item${device.verified ? " verified" : ""}${device.blocked ? " blocked" : ""}`);

		const statusLabel = device.blocked
			? "Blocked"
			: device.verified
				? "Verified"
				: device.statusKnown
					? "Unverified"
					: "No published keys";
		const lastSeen = device.last_seen_ts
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
			syncBulk();
		});

		const info = element("div", "s-dev-info");
		const nameRow = element("div", "s-dev-name-row");
		nameRow.append(element("strong", null, device.display_name || device.device_id));
		if (device.isCurrent) nameRow.append(element("span", "s-dev-badge current", "Current"));
		if (device.signedByOwner) nameRow.append(element("span", "s-dev-badge", "Signed by owner"));
		info.append(
			nameRow,
			element("span", "s-dev-sub", `${statusLabel} · Last seen: ${lastSeen}`)
		);
		left.append(select, element("span", "s-dev-icon", device.isCurrent ? "💻" : "📱"), info);

		const expandBtn = element("button", "hicon-btn", "▼");
		expandBtn.type = "button";
		expandBtn.setAttribute("aria-label", "Device details");
		top.append(left, expandBtn);

		// Expandable drawer: id, rename, verify, delete.
		const drawer = element("div", "s-dev-drawer");
		drawer.hidden = true;
		expandBtn.addEventListener("click", () => {
			drawer.hidden = !drawer.hidden;
			expandBtn.textContent = drawer.hidden ? "▼" : "▲";
		});

		const idField = element("div", "s-field");
		idField.append(
			element("label", null, "Device ID"),
			element("span", "mono", device.device_id)
		);

		const renameInput = element("input", "s-inp");
		renameInput.type = "text";
		renameInput.value = device.display_name ?? "";
		renameInput.placeholder = "Device name";
		renameInput.maxLength = 256;
		const renameBtn = element("button", "button s-btn sm", "Rename");
		renameBtn.type = "button";
		renameBtn.addEventListener("click", async () => {
			renameBtn.disabled = true;
			try {
				await renameDevice(client, device.device_id, renameInput.value.trim());
				status.textContent = "Device renamed.";
				await render();
			} catch (error) {
				status.textContent = `Could not rename: ${errorMessage(error)}`;
			} finally {
				renameBtn.disabled = false;
			}
		});
		const renameRow = element("div", "s-row");
		renameRow.append(renameInput, renameBtn);
		const renameField = textField("Device name", renameRow);

		const actions = element("div", "s-row s-dev-actions");
		if (!device.verified) {
			const verifyBtn = element("button", "button s-btn prim sm",
				device.isCurrent ? "Verify this device" : "Verify device");
			verifyBtn.type = "button";
			verifyBtn.addEventListener("click", async () => {
				try {
					await requestDeviceVerificationFlow(client, {
						deviceId: device.isCurrent ? undefined : device.device_id,
						onDone: () => void render()
					});
				} catch (error) {
					status.textContent = `Could not verify: ${errorMessage(error)}`;
				}
			});
			actions.append(verifyBtn);
		}
		if (!device.isCurrent) {
			const deleteBtn = element("button", "button s-btn danger sm", "Remove this session");
			deleteBtn.type = "button";
			deleteBtn.addEventListener("click", () => confirmSingleDelete(device));
			actions.append(deleteBtn);
		}

		drawer.append(idField, renameField, actions);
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
		const errorEl = element("p", "media-cache-error");
		errorEl.hidden = true;
		const row = element("div", "media-cache-actions");
		const cancel = element("button", "button", "Cancel");
		cancel.type = "button";
		cancel.addEventListener("click", () => dialog.close());
		const confirmBtn = element("button", "button media-cache-danger", "Remove");
		confirmBtn.type = "button";
		confirmBtn.addEventListener("click", async () => {
			confirmBtn.disabled = true;
			cancel.disabled = true;
			try {
				await deleteDevice(client, device.device_id);
				dialog.close();
				status.textContent = "Session removed.";
				await render();
			} catch (error) {
				errorEl.textContent = errorMessage(error);
				errorEl.hidden = false;
				confirmBtn.disabled = false;
				cancel.disabled = false;
			}
		});
		row.append(confirmBtn, cancel);
		dialog.append(errorEl, row);
		showSubDialog(dialog);
	};

	const confirmBulkDelete = (deviceIds) => {
		if (deviceIds.length === 0) return;
		const dialog = element("dialog", "media-cache-dialog verification-dialog");
		dialog.append(
			element("h2", null, `Remove ${deviceIds.length} session(s)?`),
			element("p", "media-cache-note",
				"These devices will be signed out immediately. Confirm with your account password.")
		);

		const form = element("form", "media-cache-controls");
		const passwordInput = element("input");
		passwordInput.type = "password";
		passwordInput.autocomplete = "current-password";
		passwordInput.required = true;
		form.append(textField("Account password", passwordInput));

		const errorEl = element("p", "media-cache-error");
		errorEl.setAttribute("role", "alert");
		errorEl.hidden = true;
		const row = element("div", "media-cache-actions");
		const cancel = element("button", "button", "Cancel");
		cancel.type = "button";
		cancel.addEventListener("click", () => dialog.close());
		const confirmBtn = element("button", "button media-cache-danger", "Remove sessions");
		confirmBtn.type = "submit";
		row.append(confirmBtn, cancel);
		form.append(errorEl, row);
		dialog.append(form);

		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			confirmBtn.disabled = true;
			cancel.disabled = true;
			errorEl.hidden = true;
			try {
				await deleteMultipleDevices(client, deviceIds, passwordInput.value);
				dialog.close();
				status.textContent = "Sessions removed.";
				await render();
			} catch (error) {
				errorEl.textContent = errorMessage(error);
				errorEl.hidden = false;
				confirmBtn.disabled = false;
				cancel.disabled = false;
				passwordInput.select();
			}
		});

		showSubDialog(dialog);
		passwordInput.focus();
	};

	const buildRecoveryCard = () => {
		const card = element("div", "s-dev-link-card");
		card.append(
			element("h4", null, "Recovery key"),
			element("p", "media-cache-note",
				"Unlock secret storage (message key backup) with your recovery passphrase or key.")
		);
		const row = element("div", "media-cache-actions");
		const unlockBtn = element("button", "button s-btn sm", "Unlock with recovery key");
		unlockBtn.type = "button";
		unlockBtn.addEventListener("click", () => {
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
			const errorEl = element("p", "media-cache-error");
			errorEl.hidden = true;
			const progress = element("p", "media-cache-note");
			progress.hidden = true;
			const actions = element("div", "media-cache-actions");
			const submit = element("button", "button media-cache-primary", "Unlock");
			submit.type = "submit";
			const later = element("button", "button", "Cancel");
			later.type = "button";
			later.addEventListener("click", () => dialog.close());
			actions.append(submit, later);
			form.append(errorEl, progress, actions);
			form.addEventListener("submit", async (event) => {
				event.preventDefault();
				submit.disabled = true;
				later.disabled = true;
				errorEl.hidden = true;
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
					errorEl.textContent = errorMessage(error);
					errorEl.hidden = false;
					progress.hidden = true;
					submit.disabled = false;
					later.disabled = false;
				}
			});
			dialog.append(form);
			showSubDialog(dialog);
			input.focus();
		});
		row.append(unlockBtn);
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

		const qrAvailable = qrLinkingAvailable;
		const qrBtn = element("button", "button s-btn prim", "Show QR code");
		qrBtn.type = "button";
		qrBtn.disabled = !qrAvailable;
		qrBtn.addEventListener("click", () => void openQrLinkingDialog());
		const qrActions = element("div", "media-cache-actions");
		qrActions.append(qrBtn);
		card.append(qrActions);
		if (!qrAvailable) {
			card.append(element("p", "media-cache-note",
				"Your account provider does not support this: use the user code below."));
		}

		// Manual user-code approval (OAuth2 device authorization).
		const codeForm = element("form", "media-cache-controls");
		const codeInput = element("input", "s-inp");
		codeInput.type = "text";
		codeInput.placeholder = "User code (e.g. ABCD-EFGH) or full link";
		codeInput.autocomplete = "off";
		const codeError = element("p", "media-cache-error");
		codeError.hidden = true;
		const codeRow = element("div", "s-row");
		const approveBtn = element("button", "button s-btn sm prim", "Allow");
		approveBtn.type = "submit";
		const denyBtn = element("button", "button s-btn sm danger", "Deny");
		denyBtn.type = "button";
		const decide = async (decision) => {
			const userCode = parseUserCode(codeInput.value);
			codeError.hidden = true;
			if (!userCode) {
				codeError.textContent = "Enter the user code first.";
				codeError.hidden = false;
				return;
			}
			approveBtn.disabled = true;
			denyBtn.disabled = true;
			try {
				await decideDeviceAuthorization(client, userCode, decision);
				status.textContent = decision === "approve" ? "Device allowed." : "Device denied.";
				codeInput.value = "";
				await render();
			} catch (error) {
				codeError.textContent = errorMessage(error);
				codeError.hidden = false;
			} finally {
				approveBtn.disabled = false;
				denyBtn.disabled = false;
			}
		};
		approveBtn.addEventListener("click", (event) => {
			event.preventDefault();
			void decide("approve");
		});
		denyBtn.addEventListener("click", () => void decide("deny"));
		codeRow.append(codeInput, approveBtn, denyBtn);
		codeForm.append(textField("User code", codeRow), codeError);
		codeForm.addEventListener("submit", (event) => event.preventDefault());
		card.append(codeForm);
		return card;
	};

	const openQrLinkingDialog = async () => {
		const dialog = element("dialog", "media-cache-dialog verification-dialog");
		dialog.append(
			element("h2", null, "Link a new device"),
			element("p", "media-cache-note", "Scan this QR code from your new device (FLow or Element).")
		);
		const qrBox = element("div", "qr-code");
		const checkCodeEl = element("p", "media-cache-note mono", "");
		const userCodeEl = element("p", "media-cache-note", "");
		userCodeEl.hidden = true;
		const stepEl = element("p", "media-cache-note", "Generating the QR code…");
		const errorEl = element("p", "media-cache-error");
		errorEl.setAttribute("role", "alert");
		errorEl.hidden = true;

		const actions = element("div", "media-cache-actions");
		const approveBtn = element("button", "button media-cache-primary", "Allow this device");
		approveBtn.type = "button";
		approveBtn.hidden = true;
		const declineBtn = element("button", "button media-cache-danger", "Deny");
		declineBtn.type = "button";
		declineBtn.hidden = true;
		const cancelBtn = element("button", "button", "Cancel");
		cancelBtn.type = "button";
		actions.append(approveBtn, declineBtn, cancelBtn);
		dialog.append(qrBox, checkCodeEl, userCodeEl, stepEl, errorEl, actions);
		showSubDialog(dialog);

		let flow = null;
		let controller = null;
		let settled = false;

		const fail = (error) => {
			if (!dialog.open) return;
			errorEl.textContent = errorMessage(error);
			errorEl.hidden = false;
			stepEl.textContent = "Linking failed.";
			approveBtn.hidden = true;
			declineBtn.hidden = true;
		};

		cancelBtn.addEventListener("click", () => {
			settled = true;
			controller?.abort();
			flow?.cancel("user_cancelled").catch(() => {});
			dialog.close();
		});
		dialog.addEventListener("close", () => {
			if (!settled) {
				controller?.abort();
				flow?.cancel("user_cancelled").catch(() => {});
			}
		});

		try {
			({ flow, controller } = await startQrLinking(client, {
				onFailure: (reason) => {
					if (!settled) fail(new Error(`Rendezvous ended: ${reason}`));
				}
			}));
			if (!flow.code?.length) throw new Error("QR code unavailable.");

			// Real, scannable QR code carrying the raw MSC4108 bytes
			// (`flow.code` is a Uint8Array of binary QrCodeData).
			qrBox.innerHTML = renderSVG(Array.from(flow.code), { ecc: "M", border: 2 });
			stepEl.textContent = "Waiting for the other device…";

			await flow.negotiateProtocols();
			if (!dialog.open) return;
			if (flow.checkCode) {
				checkCodeEl.textContent = `Check code to compare with the new device: ${flow.checkCode}`;
			}
			stepEl.textContent = "Device connected to the secure channel. Compare the check code on both devices.";

			const { verificationUri } = await flow.deviceAuthorizationGrant();
			if (!dialog.open) return;
			const userCode = parseUserCode(verificationUri);
			if (!userCode) throw new Error("The other device did not send a user code.");
			userCodeEl.hidden = false;
			userCodeEl.textContent = `The other device is asking to access your account (code ${userCode}). Allow it only if you recognise the request.`;
			stepEl.textContent = "Waiting for your confirmation…";
			approveBtn.hidden = false;
			declineBtn.hidden = false;

			const decision = await new Promise((resolve) => {
				approveBtn.addEventListener("click", () => resolve("approve"), { once: true });
				declineBtn.addEventListener("click", () => resolve("deny"), { once: true });
				dialog.addEventListener("close", () => resolve("cancel"), { once: true });
			});
			if (decision === "cancel" || !dialog.open) return;

			approveBtn.hidden = true;
			declineBtn.hidden = true;
			if (decision === "deny") {
				await decideDeviceAuthorization(client, userCode, "deny").catch(() => {});
				await flow.declineLoginOnExistingDevice().catch(() => {});
				settled = true;
				dialog.close();
				status.textContent = "Device denied.";
				return;
			}

			stepEl.textContent = "OAuth2 authorization…";
			await decideDeviceAuthorization(client, userCode, "approve");
			stepEl.textContent = "Sharing encryption keys with the new device…";
			await flow.shareSecrets();
			settled = true;
			stepEl.textContent = "New device linked.";
			status.textContent = "New device linked.";
			await render();
			setTimeout(() => dialog.close(), 1500);
		} catch (error) {
			if (!settled) fail(error);
		}
	};

	// QR availability is checked once; the card above closes over it.
	let qrLinkingAvailable = false;
	try {
		qrLinkingAvailable = await isQrLinkingAvailable(client);
	} catch {
		qrLinkingAvailable = false;
	}

	// Live refresh when devices / trust change. The section lives inside
	// the settings dialog; listeners are removed once it disconnects.
	let refreshTimer = null;
	const onCryptoChange = () => {
		if (!section.isConnected) {
			client.off?.(CryptoEvent.DevicesUpdated, onCryptoChange);
			client.off?.(CryptoEvent.KeysChanged, onCryptoChange);
			client.off?.(CryptoEvent.UserTrustStatusChanged, onCryptoChange);
			return;
		}
		clearTimeout(refreshTimer);
		refreshTimer = setTimeout(() => void render(), 300);
	};
	client.on(CryptoEvent.DevicesUpdated, onCryptoChange);
	client.on(CryptoEvent.KeysChanged, onCryptoChange);
	client.on(CryptoEvent.UserTrustStatusChanged, onCryptoChange);

	await render();
	return section;
};
