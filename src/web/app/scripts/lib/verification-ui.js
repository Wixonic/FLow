// Cross-signing verification dialog (SAS emojis / decimals).
//
// Built on the real matrix-js-sdk API (lib/crypto-api/verification):
//   - `VerificationRequest.phase` is the numeric `VerificationPhase`
//     enum (Unsent=1, Requested=2, Ready=3, Started=4, Cancelled=5,
//     Done=6), not a string.
//   - A request emits `VerificationRequestEvent.Change` ("change").
//   - `request.startVerification("m.sas.v1")` returns a `Verifier`.
//   - The verifier emits `VerifierEvent.ShowSas` ("show_sas") with
//     `ShowSasCallbacks` ({ sas: GeneratedSas, confirm(), mismatch(),
//     cancel() }), and `VerifierEvent.Cancel` ("cancel").
//   - `verifier.verify()` resolves when the flow completes; incoming
//     requests must have been `accept()`ed first (phase Requested ->
//     Ready). `canAcceptVerificationRequest` tells whether that is
//     currently possible.
//   - `GeneratedSas.emoji` is `[glyph, name][]`; `GeneratedSas.decimal`
//     is `[n, n, n]` when decimals were negotiated instead.

import { CryptoEvent } from "matrix-js-sdk/lib/crypto-api/CryptoEvent.js";
import {
	VerificationPhase,
	VerifierEvent,
	canAcceptVerificationRequest
} from "matrix-js-sdk/lib/crypto-api/verification.js";

import { errorMessage } from "../matrix/client.js";

const element = (tag, className, text) => {
	const node = document.createElement(tag);
	if (className) node.classList.add(...className.split(" "));
	if (text !== undefined) node.textContent = text;
	return node;
};

// Show without removing other dialogs (media-cache-ui's showDialog
// removes any open one): verification is often started from the
// settings dialog, which must stay alive underneath.
const showDialog = (dialog) => {
	(document.querySelector(".flow-app") ?? document.body).append(dialog);
	dialog.addEventListener("click", (event) => {
		if (event.target === dialog) dialog.close();
	});
	if (typeof dialog.showModal === "function") dialog.showModal();
	else dialog.setAttribute("open", "");
	return dialog;
};

// Requests already presented in a dialog, to avoid stacking duplicates
// when both the live event and the in-progress scan surface the same one.
const shownRequests = new WeakSet();

export const showVerificationDialog = (request, { onDone } = {}) => {
	if (typeof document === "undefined" || !request || shownRequests.has(request)) return;
	shownRequests.add(request);

	const dialog = element("dialog", "media-cache-dialog verification-dialog");
	dialog.append(
		element("h2", null, "Vérification de l'appareil"),
		element("p", "media-cache-note",
			"Comparez les symboles affichés ici avec ceux de votre autre session "
			+ "(Element, mobile…) puis confirmez uniquement s'ils sont identiques.")
	);

	const content = element("div", "media-cache-controls");
	const statusText = element("p", "media-cache-note", "En attente de l'autre appareil…");
	const sasBox = element("div", "sas-wrap");
	const errorEl = element("p", "media-cache-error");
	errorEl.setAttribute("role", "alert");
	errorEl.hidden = true;

	const actions = element("div", "media-cache-actions");
	const acceptBtn = element("button", "button media-cache-primary", "Accepter la vérification");
	acceptBtn.type = "button";
	acceptBtn.hidden = true;
	const sasBtn = element("button", "button media-cache-primary", "Vérifier par emoji (SAS)");
	sasBtn.type = "button";
	sasBtn.hidden = true;
	const cancelBtn = element("button", "button", "Annuler");
	cancelBtn.type = "button";
	actions.append(acceptBtn, sasBtn, cancelBtn);
	content.append(statusText, sasBox, errorEl, actions);
	dialog.append(content);

	let verifier = null;
	let startingSas = false;
	let finished = false;

	const fail = (error) => {
		errorEl.textContent = errorMessage(error);
		errorEl.hidden = false;
	};

	const finish = (ok) => {
		if (finished) return;
		finished = true;
		statusText.textContent = ok
			? "Appareil vérifié avec succès !"
			: "Vérification annulée.";
		sasBox.replaceChildren();
		acceptBtn.hidden = true;
		sasBtn.hidden = true;
		cancelBtn.disabled = true;
		if (ok) onDone?.();
		setTimeout(() => dialog.close(), ok ? 1500 : 2000);
	};

	const renderSas = (callbacks) => {
		sasBox.replaceChildren();
		const { sas } = callbacks;
		if (sas?.emoji?.length) {
			statusText.textContent = "Ces symboles doivent être identiques sur les deux appareils :";
			const emojis = element("div", "sas-emojis");
			for (const [glyph, name] of sas.emoji) {
				const col = element("div", "sas-emoji-item");
				col.append(
					element("span", "sas-emoji-glyph", glyph),
					element("span", "sas-emoji-name", name)
				);
				emojis.append(col);
			}
			sasBox.append(emojis);
		} else if (sas?.decimal?.length) {
			statusText.textContent = "Ces nombres doivent être identiques sur les deux appareils :";
			sasBox.append(element("p", "sas-decimal mono", sas.decimal.join(" - ")));
		} else {
			statusText.textContent = "En attente des symboles de vérification…";
		}

		const row = element("div", "media-cache-actions");
		const matchBtn = element("button", "button media-cache-primary", "Ils correspondent");
		matchBtn.type = "button";
		matchBtn.addEventListener("click", async () => {
			matchBtn.disabled = true;
			try {
				await callbacks.confirm();
			} catch (sasError) {
				fail(sasError);
				matchBtn.disabled = false;
			}
		});
		const mismatchBtn = element("button", "button media-cache-danger", "Ne correspondent pas");
		mismatchBtn.type = "button";
		mismatchBtn.addEventListener("click", () => {
			try {
				callbacks.mismatch();
			} catch {
				// Mismatch is fire-and-forget on the SDK side.
			}
			request.cancel().catch(() => {});
			dialog.close();
		});
		row.append(matchBtn, mismatchBtn);
		sasBox.append(row);

		acceptBtn.hidden = true;
		sasBtn.hidden = true;
	};

	const attachVerifier = (candidate) => {
		if (!candidate || candidate === verifier) return;
		verifier = candidate;

		verifier.on(VerifierEvent.ShowSas, renderSas);
		verifier.on(VerifierEvent.ShowReciprocateQr, (qr) => {
			// The other device scanned our QR code: confirm to complete.
			statusText.textContent = "L'autre appareil a scanné votre code QR.";
			sasBox.replaceChildren();
			const row = element("div", "media-cache-actions");
			const confirmBtn = element("button", "button media-cache-primary", "Confirmer");
			confirmBtn.type = "button";
			confirmBtn.addEventListener("click", () => qr.confirm());
			row.append(confirmBtn);
			sasBox.append(row);
		});
		verifier.on(VerifierEvent.Cancel, () => {
			if (request.phase !== VerificationPhase.Done) finish(false);
		});

		const pendingSas = verifier.getShowSasCallbacks?.();
		if (pendingSas) renderSas(pendingSas);

		// verify() drives the protocol to completion (done/cancel).
		verifier.verify().then(
			() => finish(true),
			() => {
				if (request.phase === VerificationPhase.Done) finish(true);
				else if (!finished) finish(false);
			}
		);
	};

	const startSas = async () => {
		if (startingSas || verifier) return;
		startingSas = true;
		sasBtn.disabled = true;
		statusText.textContent = "Démarrage de la vérification par emoji (SAS)…";
		try {
			attachVerifier(await request.startVerification("m.sas.v1"));
		} catch (startError) {
			fail(startError);
			startingSas = false;
			sasBtn.disabled = false;
		}
	};

	const render = () => {
		acceptBtn.hidden = true;
		sasBtn.hidden = !finished && request.phase === VerificationPhase.Ready && !verifier;

		switch (request.phase) {
			case VerificationPhase.Unsent:
			case VerificationPhase.Requested:
				statusText.textContent = request.initiatedByMe
					? "Vérification envoyée à vos autres appareils. Ouvrez FLow / Element sur l'autre appareil pour accepter."
					: "Une vérification a été demandée depuis un autre appareil.";
				acceptBtn.hidden = request.initiatedByMe || !canAcceptVerificationRequest(request);
				break;
			case VerificationPhase.Ready:
				if (!verifier) {
					statusText.textContent = "Appareil prêt. Choisissez la vérification par emoji (SAS) :";
				}
				break;
			case VerificationPhase.Started:
				if (request.verifier) attachVerifier(request.verifier);
				else statusText.textContent = "Vérification en cours…";
				break;
			case VerificationPhase.Cancelled:
				finish(false);
				break;
			case VerificationPhase.Done:
				finish(true);
				break;
			default:
				break;
		}
	};

	acceptBtn.addEventListener("click", async () => {
		acceptBtn.disabled = true;
		try {
			await request.accept();
			render();
		} catch (acceptError) {
			fail(acceptError);
			acceptBtn.disabled = false;
		}
	});
	sasBtn.addEventListener("click", () => void startSas());
	cancelBtn.addEventListener("click", async () => {
		finished = true;
		try {
			await request.cancel();
		} catch {
			// Already cancelled/completed on the other side.
		}
		dialog.close();
	});

	request.on("change", render);
	dialog.addEventListener("close", () => {
		request.off?.("change", render);
	});

	// A verifier may already exist (the other side started SAS).
	if (request.verifier) attachVerifier(request.verifier);
	render();
	showDialog(dialog);
};

// Listen for incoming verification requests on this client. Idempotent
// per client, and surfaces any request already in flight (e.g. one that
// arrived before the app finished restoring its session).
export const attachVerificationListeners = (client) => {
	if (!client || client.__flowVerificationAttached) return;
	client.__flowVerificationAttached = true;

	client.on(CryptoEvent.VerificationRequestReceived, (request) => {
		showVerificationDialog(request);
	});

	try {
		const userId = client.getUserId?.();
		const crypto = client.getCrypto?.();
		for (const request of crypto?.getVerificationRequestsToDeviceInProgress(userId) ?? []) {
			showVerificationDialog(request);
		}
	} catch {
		// No in-progress requests (or crypto not ready yet): the live
		// event listener above covers requests arriving from now on.
	}
};

// Start a verification from the devices UI:
//   - no deviceId (or this device): ask another session to verify us
//     (`requestOwnUserVerification`);
//   - explicit other device: verify that device from here
//     (`requestDeviceVerification`).
export const requestDeviceVerificationFlow = async (client, { deviceId, onDone } = {}) => {
	const crypto = client?.getCrypto?.();
	if (!crypto) throw new Error("Chiffrement non disponible.");
	const userId = client.getUserId();
	const request = deviceId && deviceId !== client.getDeviceId()
		? await crypto.requestDeviceVerification(userId, deviceId)
		: await crypto.requestOwnUserVerification();
	showVerificationDialog(request, { onDone });
};
