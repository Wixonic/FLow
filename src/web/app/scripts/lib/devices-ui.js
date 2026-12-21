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

const element = (tag, className, text) => {
	const node = document.createElement(tag);
	if (className) node.classList.add(...className.split(" "));
	if (text !== undefined) node.textContent = text;
	return node;
};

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
		section.append(element("p", "media-cache-note", "Non connecté."));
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
		status.textContent = "Chargement des appareils…";

		let devices;
		let currentDeviceId;
		try {
			({ devices, currentDeviceId } = await listDevicesWithStatus(client));
		} catch (error) {
			status.textContent = `Erreur de chargement des appareils : ${errorMessage(error)}`;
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
				? `Appareils non vérifiés (${unverified.length})`
				: "Tous les appareils sont vérifiés"),
			element("span", null, unverified.length
				? "Vérifiez vos appareils pour améliorer la sécurité de votre messagerie, ou supprimez ceux que vous ne reconnaissez plus."
				: "Votre compte bénéficie d'une sécurité maximale.")
		);
		banner.append(element("span", "s-dev-banner-icon", unverified.length ? "!" : "✓"), bannerText);
		section.append(banner);

		// -- Link a new device (MSC4108 + OAuth2) ------------------------
		section.append(buildLinkCard());

		// -- Recovery-key unlock -----------------------------------------
		section.append(buildRecoveryCard());

		// -- Bulk actions --------------------------------------------------
		const bulkBar = element("div", "s-row s-dev-bulk-bar");
		const bulkBtn = element("button", "button s-btn danger sm", "Supprimer la sélection (0)");
		bulkBtn.type = "button";
		bulkBtn.disabled = true;
		const syncBulk = () => {
			bulkBtn.textContent = `Supprimer la sélection (${selected.size})`;
			bulkBtn.disabled = selected.size === 0;
		};
		bulkBtn.addEventListener("click", () => confirmBulkDelete([...selected]));
		bulkBar.append(bulkBtn);
		section.append(bulkBar);

		// -- Device list ---------------------------------------------------
		const listHeader = element("div", "s-dev-list-header");
		const selectAll = element("input", "s-dev-select");
		selectAll.type = "checkbox";
		selectAll.setAttribute("aria-label", "Tout sélectionner");
		const checkboxes = [];
		selectAll.addEventListener("change", () => {
			for (const box of checkboxes) {
				box.checked = selectAll.checked;
				if (selectAll.checked) selected.add(box.dataset.id);
				else selected.delete(box.dataset.id);
			}
			syncBulk();
		});
		listHeader.append(selectAll, element("span", null, `Appareils (${devices.length})`));
		section.append(listHeader);

		if (devices.length === 0) {
			section.append(element("p", "media-cache-note", "Aucun appareil trouvé."));
		}

		for (const device of devices) {
			section.append(buildDeviceItem(device, { currentDeviceId, selected, checkboxes, syncBulk }));
		}

		status.textContent = "Prêt.";
	};

	const buildDeviceItem = (device, { selected, checkboxes, syncBulk }) => {
		const item = element("div", `s-dev-item${device.verified ? " verified" : ""}${device.blocked ? " blocked" : ""}`);

		const statusLabel = device.blocked
			? "Bloqué"
			: device.verified
				? "Vérifié"
				: device.statusKnown
					? "Non vérifié"
					: "Clés non publiées";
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
		select.setAttribute("aria-label", `Sélectionner ${device.display_name || device.device_id}`);
		checkboxes.push(select);
		select.addEventListener("change", () => {
			if (select.checked) selected.add(device.device_id);
			else selected.delete(device.device_id);
			syncBulk();
		});

		const info = element("div", "s-dev-info");
		const nameRow = element("div", "s-dev-name-row");
		nameRow.append(element("strong", null, device.display_name || device.device_id));
		if (device.isCurrent) nameRow.append(element("span", "s-dev-badge current", "Actuel"));
		if (device.signedByOwner) nameRow.append(element("span", "s-dev-badge", "Signé par le propriétaire"));
		info.append(
			nameRow,
			element("span", "s-dev-sub", `${statusLabel} · Dernière activité : ${lastSeen}`)
		);
		left.append(select, element("span", "s-dev-icon", device.isCurrent ? "💻" : "📱"), info);

		const expandBtn = element("button", "hicon-btn", "▼");
		expandBtn.type = "button";
		expandBtn.setAttribute("aria-label", "Détails de l'appareil");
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
			element("label", null, "Identifiant de l'appareil"),
			element("span", "mono", device.device_id)
		);

		const renameInput = element("input", "s-inp");
		renameInput.type = "text";
		renameInput.value = device.display_name ?? "";
		renameInput.placeholder = "Nom de l'appareil";
		renameInput.maxLength = 256;
		const renameBtn = element("button", "button s-btn sm", "Renommer");
		renameBtn.type = "button";
		renameBtn.addEventListener("click", async () => {
			renameBtn.disabled = true;
			try {
				await renameDevice(client, device.device_id, renameInput.value.trim());
				status.textContent = "Appareil renommé.";
				await render();
			} catch (error) {
				status.textContent = `Renommage impossible : ${errorMessage(error)}`;
			} finally {
				renameBtn.disabled = false;
			}
		});
		const renameRow = element("div", "s-row");
		renameRow.append(renameInput, renameBtn);
		const renameField = textField("Nom de l'appareil", renameRow);

		const actions = element("div", "s-row s-dev-actions");
		if (!device.verified) {
			const verifyBtn = element("button", "button s-btn prim sm",
				device.isCurrent ? "Vérifier cet appareil" : "Vérifier l'appareil");
			verifyBtn.type = "button";
			verifyBtn.addEventListener("click", async () => {
				try {
					await requestDeviceVerificationFlow(client, {
						deviceId: device.isCurrent ? undefined : device.device_id,
						onDone: () => void render()
					});
				} catch (error) {
					status.textContent = `Vérification impossible : ${errorMessage(error)}`;
				}
			});
			actions.append(verifyBtn);
		}
		if (!device.isCurrent) {
			const deleteBtn = element("button", "button s-btn danger sm", "Supprimer cette session");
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
			element("h2", null, "Supprimer cette session ?"),
			element("p", "media-cache-note",
				`« ${device.display_name || device.device_id} » sera déconnecté immédiatement. Cette action est irréversible.`)
		);
		const errorEl = element("p", "media-cache-error");
		errorEl.hidden = true;
		const row = element("div", "media-cache-actions");
		const cancel = element("button", "button", "Annuler");
		cancel.type = "button";
		cancel.addEventListener("click", () => dialog.close());
		const confirmBtn = element("button", "button media-cache-danger", "Supprimer");
		confirmBtn.type = "button";
		confirmBtn.addEventListener("click", async () => {
			confirmBtn.disabled = true;
			cancel.disabled = true;
			try {
				await deleteDevice(client, device.device_id);
				dialog.close();
				status.textContent = "Session supprimée.";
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
			element("h2", null, `Supprimer ${deviceIds.length} session(s) ?`),
			element("p", "media-cache-note",
				"Ces appareils seront déconnectés immédiatement. Confirmez avec le mot de passe du compte.")
		);

		const form = element("form", "media-cache-controls");
		const passwordInput = element("input");
		passwordInput.type = "password";
		passwordInput.autocomplete = "current-password";
		passwordInput.required = true;
		form.append(textField("Mot de passe du compte", passwordInput));

		const errorEl = element("p", "media-cache-error");
		errorEl.setAttribute("role", "alert");
		errorEl.hidden = true;
		const row = element("div", "media-cache-actions");
		const cancel = element("button", "button", "Annuler");
		cancel.type = "button";
		cancel.addEventListener("click", () => dialog.close());
		const confirmBtn = element("button", "button media-cache-danger", "Supprimer les sessions");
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
				status.textContent = "Sessions supprimées.";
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
			element("h4", null, "Clé de récupération"),
			element("p", "media-cache-note",
				"Déverrouillez le stockage secret (sauvegarde des clés de messages) avec votre phrase ou votre clé de récupération.")
		);
		const row = element("div", "media-cache-actions");
		const unlockBtn = element("button", "button s-btn sm", "Déverrouiller avec la clé de récupération");
		unlockBtn.type = "button";
		unlockBtn.addEventListener("click", () => {
			const dialog = element("dialog", "media-cache-dialog verification-dialog");
			dialog.append(
				element("h2", null, "Déverrouiller le stockage secret"),
				element("p", "media-cache-note", "Phrase de récupération ou clé de récupération (affichée lors de la configuration de sécurité).")
			);
			const form = element("form", "media-cache-controls");
			const input = element("input");
			input.type = "password";
			input.autocomplete = "current-password";
			input.required = true;
			form.append(textField("Phrase ou clé de récupération", input));
			const errorEl = element("p", "media-cache-error");
			errorEl.hidden = true;
			const progress = element("p", "media-cache-note");
			progress.hidden = true;
			const actions = element("div", "media-cache-actions");
			const submit = element("button", "button media-cache-primary", "Déverrouiller");
			submit.type = "submit";
			const later = element("button", "button", "Annuler");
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
				progress.textContent = "Déverrouillage…";
				try {
					await unlockSecretStorage(client, input.value, {
						onProgress: (total) => {
							progress.textContent = total ? `Téléchargement des clés sauvegardées… (${total})` : "Téléchargement des clés sauvegardées…";
						}
					});
					dialog.close();
					status.textContent = "Stockage secret déverrouillé.";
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
			element("h4", null, "Associer un nouvel appareil"),
			element("p", "media-cache-note",
				"Scannez un code QR depuis le nouvel appareil pour le connecter et partager vos clés de chiffrement (MSC4108), ou saisissez le code utilisateur affiché par l'autre appareil.")
		);

		const qrAvailable = qrLinkingAvailable;
		const qrBtn = element("button", "button s-btn prim", "Afficher le QR code");
		qrBtn.type = "button";
		qrBtn.disabled = !qrAvailable;
		qrBtn.addEventListener("click", () => void openQrLinkingDialog());
		const qrActions = element("div", "media-cache-actions");
		qrActions.append(qrBtn);
		card.append(qrActions);
		if (!qrAvailable) {
			card.append(element("p", "media-cache-note",
				"Non pris en charge par votre fournisseur de compte : utilisez le code utilisateur ci-dessous."));
		}

		// Manual user-code approval (OAuth2 device authorization).
		const codeForm = element("form", "media-cache-controls");
		const codeInput = element("input", "s-inp");
		codeInput.type = "text";
		codeInput.placeholder = "Code utilisateur (ex. ABCD-EFGH) ou lien complet";
		codeInput.autocomplete = "off";
		const codeError = element("p", "media-cache-error");
		codeError.hidden = true;
		const codeRow = element("div", "s-row");
		const approveBtn = element("button", "button s-btn sm prim", "Autoriser");
		approveBtn.type = "submit";
		const denyBtn = element("button", "button s-btn sm danger", "Refuser");
		denyBtn.type = "button";
		const decide = async (decision) => {
			const userCode = parseUserCode(codeInput.value);
			codeError.hidden = true;
			if (!userCode) {
				codeError.textContent = "Saisissez d'abord le code utilisateur.";
				codeError.hidden = false;
				return;
			}
			approveBtn.disabled = true;
			denyBtn.disabled = true;
			try {
				await decideDeviceAuthorization(client, userCode, decision);
				status.textContent = decision === "approve" ? "Appareil autorisé." : "Appareil refusé.";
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
		codeForm.append(textField("Code utilisateur", codeRow), codeError);
		codeForm.addEventListener("submit", (event) => event.preventDefault());
		card.append(codeForm);
		return card;
	};

	const openQrLinkingDialog = async () => {
		const dialog = element("dialog", "media-cache-dialog verification-dialog");
		dialog.append(
			element("h2", null, "Associer un nouvel appareil"),
			element("p", "media-cache-note", "Scannez ce code QR depuis votre nouvel appareil (FLow ou Element).")
		);
		const qrBox = element("div", "qr-code");
		const checkCodeEl = element("p", "media-cache-note mono", "");
		const userCodeEl = element("p", "media-cache-note", "");
		userCodeEl.hidden = true;
		const stepEl = element("p", "media-cache-note", "Génération du code QR…");
		const errorEl = element("p", "media-cache-error");
		errorEl.setAttribute("role", "alert");
		errorEl.hidden = true;

		const actions = element("div", "media-cache-actions");
		const approveBtn = element("button", "button media-cache-primary", "Autoriser cet appareil");
		approveBtn.type = "button";
		approveBtn.hidden = true;
		const declineBtn = element("button", "button media-cache-danger", "Refuser");
		declineBtn.type = "button";
		declineBtn.hidden = true;
		const cancelBtn = element("button", "button", "Annuler");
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
			stepEl.textContent = "L'association a échoué.";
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
					if (!settled) fail(new Error(`Rendez-vous terminé : ${reason}`));
				}
			}));
			if (!flow.code?.length) throw new Error("Code QR indisponible.");

			// Real, scannable QR code carrying the raw MSC4108 bytes
			// (`flow.code` is a Uint8Array of binary QrCodeData).
			qrBox.innerHTML = renderSVG(Array.from(flow.code), { ecc: "M", border: 2 });
			stepEl.textContent = "En attente de l'autre appareil…";

			await flow.negotiateProtocols();
			if (!dialog.open) return;
			if (flow.checkCode) {
				checkCodeEl.textContent = `Code de vérification à comparer avec le nouvel appareil : ${flow.checkCode}`;
			}
			stepEl.textContent = "Appareil connecté au canal sécurisé. Vérifiez le code de vérification sur les deux appareils.";

			const { verificationUri } = await flow.deviceAuthorizationGrant();
			if (!dialog.open) return;
			const userCode = parseUserCode(verificationUri);
			if (!userCode) throw new Error("Code utilisateur introuvable dans la réponse de l'autre appareil.");
			userCodeEl.hidden = false;
			userCodeEl.textContent = `L'autre appareil demande l'accès au compte (code ${userCode}). Autorisez uniquement si vous reconnaissez la demande.`;
			stepEl.textContent = "En attente de votre confirmation…";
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
				status.textContent = "Appareil refusé.";
				return;
			}

			stepEl.textContent = "Autorisation OAuth2…";
			await decideDeviceAuthorization(client, userCode, "approve");
			stepEl.textContent = "Partage des clés de chiffrement avec le nouvel appareil…";
			await flow.shareSecrets();
			settled = true;
			stepEl.textContent = "Nouvel appareil associé avec succès !";
			status.textContent = "Nouvel appareil associé.";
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
