// Recovery unlock dialog: when the account has a megolm key backup
// but this device cannot yet use secret storage, ask for the recovery
// passphrase or recovery key (as shown by Element/other clients during
// security setup), then download and import the backed-up room keys
// so encrypted history becomes readable. Dismissing is fine: a cached
// key (sessionStorage, see client.js) or already-restored keys in the
// local crypto store keep working without prompting again.

import { errorMessage, getSecretStorageState, tryUnlockSecretStorageFromCache, unlockSecretStorage } from "../matrix/client.js";

import { showDialog } from "./media-cache-ui.js";

const element = (tag, className, text) => {
	const node = document.createElement(tag);
	if (className) node.classList.add(...className.split(" "));
	if (text !== undefined) node.textContent = text;
	return node;
};

export const maybeShowRecoveryUnlock = async (client) => {
	if (typeof document === "undefined") return false;

	let state;
	try {
		state = await getSecretStorageState(client);
	} catch (error) {
		console.warn("flow: secret storage check failed", error);
		return false;
	}
	if (!state?.backupVersion || state.hasBackupKey) return false;

	// A key cached earlier in this tab session unlocks silently.
	if (await tryUnlockSecretStorageFromCache(client)) return false;

	const dialog = element("dialog", "media-cache-dialog recovery-dialog");
	dialog.append(
		element("h2", null, "Unlock encrypted messages"),
		element("p", "media-cache-note",
			"This account has an encrypted key backup, but this device cannot read it yet. "
			+ "Enter your recovery passphrase or recovery key (from security setup in Element or another client) "
			+ "to download the backed-up message keys. They are stored only on this device.")
	);

	const form = element("form", "media-cache-controls");
	const label = element("label", null, "Recovery passphrase or key");
	const input = element("input");
	input.type = "password";
	input.name = "recovery";
	input.autocomplete = "current-password";
	input.required = true;
	label.append(input);
	form.append(label);

	const error = element("p", "media-cache-error");
	error.setAttribute("role", "alert");
	error.hidden = true;

	const progress = element("p", "media-cache-note");
	progress.hidden = true;

	const actions = element("div", "media-cache-actions");
	const unlock = element("button", "button media-cache-primary", "Unlock");
	unlock.type = "submit";
	const later = element("button", "button", "Not now");
	later.type = "button";
	later.addEventListener("click", () => dialog.close());
	actions.append(unlock, later);

	// The submit button must live inside the form for submit to fire.
	form.append(error, progress, actions);

	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		error.hidden = true;
		progress.hidden = false;
		progress.textContent = "Unlocking…";
		unlock.disabled = true;
		later.disabled = true;
		try {
			await unlockSecretStorage(client, input.value, {
				onProgress: (total) => {
					progress.textContent = total ? `Downloading backed-up keys… (${total})` : "Downloading backed-up keys…";
				}
			});
			dialog.close();
			// Keys are in the local crypto store now; reload so the
			// timeline re-decrypts even if no Decrypted events fire.
			location.reload();
		} catch (unlockError) {
			error.textContent = errorMessage(unlockError);
			error.hidden = false;
			progress.hidden = true;
			input.select();
		} finally {
			unlock.disabled = false;
			later.disabled = false;
		}
	});

	dialog.append(form);
	showDialog(dialog);
	input.focus();
	return true;
};
