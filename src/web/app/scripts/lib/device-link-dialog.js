import { renderSVG } from "uqr";
import { decideDeviceAuthorization, parseUserCode, startQrLinking } from "../matrix/devices.js";
import { errorMessage } from "../matrix/client.js";
import { showDialog } from "./dialogs.js";
import { element } from "./element.js";

export const openDeviceLinkDialog = async ({ client, status, refresh }) => {
	const dialog = element("dialog", "media-cache-dialog verification-dialog");
	dialog.append(
		element("h2", null, "Link a new device"),
		element("p", "media-cache-note", "Scan this QR code from your new device (FLow or Element).")
	);
	const qr_box = element("div", "qr-code");
	const check_code_el = element("p", "media-cache-note mono", "");
	const user_code_el = element("p", "media-cache-note", "");
	user_code_el.hidden = true;
	const step_el = element("p", "media-cache-note", "Generating the QR code…");
	const error_el = element("p", "media-cache-error");
	error_el.setAttribute("role", "alert");
	error_el.hidden = true;

	const actions = element("div", "media-cache-actions");
	const approve_btn = element("button", "button media-cache-primary", "Allow this device");
	approve_btn.type = "button";
	approve_btn.hidden = true;
	const decline_btn = element("button", "button media-cache-danger", "Deny");
	decline_btn.type = "button";
	decline_btn.hidden = true;
	const cancel_btn = element("button", "button", "Cancel");
	cancel_btn.type = "button";
	actions.append(approve_btn, decline_btn, cancel_btn);
	dialog.append(qr_box, check_code_el, user_code_el, step_el, error_el, actions);
	showDialog(dialog, { replace: false });

	let flow = null;
	let controller = null;
	let settled = false;

	const fail = (error) => {
		if (!dialog.open) return;
		error_el.textContent = errorMessage(error);
		error_el.hidden = false;
		step_el.textContent = "Linking failed.";
		approve_btn.hidden = true;
		decline_btn.hidden = true;
	};

	cancel_btn.addEventListener("click", () => {
		settled = true;
		controller?.abort();
		flow?.cancel("user_cancelled").catch(() => {});
		dialog.close();
	});
	dialog.addEventListener("close", () => {
		dialog.remove();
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
		if (!dialog.open) {
			controller?.abort();
			await flow.cancel("user_cancelled").catch(() => {});
			return;
		}
		if (!flow.code?.length) throw new Error("QR code unavailable.");

		// Real, scannable QR code carrying the raw MSC4108 bytes
		// (`flow.code` is a Uint8Array of binary QrCodeData).
		qr_box.innerHTML = renderSVG(Array.from(flow.code), { ecc: "M", border: 2 });
		step_el.textContent = "Waiting for the other device…";

		await flow.negotiateProtocols();
		if (!dialog.open) return;
		if (flow.checkCode) {
			check_code_el.textContent = `Check code to compare with the new device: ${flow.checkCode}`;
		}
		step_el.textContent = "Device connected to the secure channel. Compare the check code on both devices.";

		const { verificationUri: verification_uri } = await flow.deviceAuthorizationGrant();
		if (!dialog.open) return;
		const user_code = parseUserCode(verification_uri);
		if (!user_code) throw new Error("The other device did not send a user code.");
		user_code_el.hidden = false;
		user_code_el.textContent = `The other device is asking to access your account (code ${user_code}). Allow it only if you recognise the request.`;
		step_el.textContent = "Waiting for your confirmation…";
		approve_btn.hidden = false;
		decline_btn.hidden = false;

		const decision = await new Promise((resolve) => {
			approve_btn.addEventListener("click", () => resolve("approve"), { once: true });
			decline_btn.addEventListener("click", () => resolve("deny"), { once: true });
			dialog.addEventListener("close", () => resolve("cancel"), { once: true });
		});
		if (decision === "cancel" || !dialog.open) return;

		approve_btn.hidden = true;
		decline_btn.hidden = true;
		if (decision === "deny") {
			await decideDeviceAuthorization(client, user_code, "deny").catch(() => {});
			await flow.declineLoginOnExistingDevice().catch(() => {});
			settled = true;
			dialog.close();
			status.textContent = "Device denied.";
			return;
		}

		step_el.textContent = "OAuth2 authorization…";
		await decideDeviceAuthorization(client, user_code, "approve");
		step_el.textContent = "Sharing encryption keys with the new device…";
		await flow.shareSecrets();
		settled = true;
		step_el.textContent = "New device linked.";
		status.textContent = "New device linked.";
		await refresh();
		setTimeout(() => dialog.close(), 1500);
	} catch (error) {
		if (!settled) fail(error);
	}
};
