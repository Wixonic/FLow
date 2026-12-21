// Device management + MSC4108 QR linking, on top of the Matrix client.
//
// Verification status comes from rust-crypto's device trust store
// (`getDeviceVerificationStatus`): a device is only reported verified
// when rust-crypto actually considers it verified (cross-signed by a
// trusted owner key, or marked locally verified). There is deliberately
// no "current device is always verified" shortcut: a brand-new FLow Web
// session must show up as unverified until another session cross-signs
// it, which is exactly the state Element warns about.

import { isSignInWithQRAvailable, linkNewDeviceByGeneratingQR } from "matrix-js-sdk/lib/rendezvous/index.js";

// List the account's devices (server-side registry) enriched with the
// cross-signing verification status known locally by rust-crypto.
// `status` is null when the device has not published encryption keys we
// know about (unknown to the local crypto store).
export const listDevicesWithStatus = async (client) => {
	const { devices } = await client.getDevices();
	const userId = client.getUserId();
	const currentDeviceId = client.getDeviceId();
	const crypto = client.getCrypto?.();

	const enhanced = await Promise.all((devices ?? []).map(async (device) => {
		let status = null;
		if (crypto) {
			try {
				status = await crypto.getDeviceVerificationStatus(userId, device.device_id);
			} catch {
				status = null;
			}
		}
		return {
			...device,
			isCurrent: device.device_id === currentDeviceId,
			// null when rust-crypto does not know this device; otherwise
			// the SDK's own verdict (local verification or cross-signing
			// through a trusted owner key).
			verified: status ? status.isVerified() : false,
			statusKnown: status !== null,
			signedByOwner: status?.signedByOwner ?? false,
			blocked: status?.blocked ?? false
		};
	}));

	// Current session first, then most recently seen.
	enhanced.sort((a, b) => {
		if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
		return (b.last_seen_ts ?? 0) - (a.last_seen_ts ?? 0);
	});

	return { devices: enhanced, currentDeviceId };
};

export const renameDevice = (client, deviceId, displayName) =>
	client.setDeviceDetails(deviceId, { display_name: displayName });

// Single-device removal: `DELETE /devices/:id`. Note the FLow homeserver
// does not require UIA here, but other homeservers may answer 401 with a
// UIA challenge; the bulk path below always goes through the password.
export const deleteDevice = (client, deviceId) => client.deleteDevice(deviceId);

// Bulk removal: `POST /delete_devices` requires user-interactive auth
// (`m.login.password`) on spec-compliant servers (and on FLow).
export const deleteMultipleDevices = (client, deviceIds, password) =>
	client.deleteMultipleDevices(deviceIds, {
		type: "m.login.password",
		identifier: { type: "m.id.user", user: client.getUserId() },
		password
	});

// Accept/deny an OAuth2 device-authorization grant by user code. Used
// both by the MSC4108 flow (the code arrives over the rendezvous secure
// channel) and by the manual user-code form (e.g. a client that only
// shows a code, like /qr-login/). The SDK's authedRequest resolves paths
// under /_matrix/client/v3/, while the OAuth endpoints live under v1,
// so this goes through a direct fetch with the session access token.
export const decideDeviceAuthorization = async (client, userCode, decision) => {
	const accessToken = client.getAccessToken?.();
	if (!accessToken) throw new Error("Not signed in.");
	const baseUrl = client.getHomeserverUrl().replace(/\/+$/, "");
	const response = await fetch(`${baseUrl}/_matrix/client/v1/oauth2/device_authorization/${decision}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${accessToken}`
		},
		body: JSON.stringify({ user_code: userCode })
	});
	const data = await response.json().catch(() => ({}));
	if (!response.ok) throw new Error(data.error || data.errorDescription || `Request failed (${response.status}).`);
	return data;
};

// Extract a user code from free-form input: a bare code ("ABCD-EFGH"), a
// verification_uri_complete URL, or a whole qr-login link.
export const parseUserCode = (input) => {
	const raw = String(input ?? "").trim();
	if (!raw) return "";
	try {
		const fromUrl = new URL(raw).searchParams.get("user_code");
		if (fromUrl) return fromUrl.trim();
	} catch {
		// Not a URL: fall through to the bare-code cleanup.
	}
	return raw;
};

// -- MSC4108 sign-in-with-QR (existing device side) ----------------------
//
// `linkNewDeviceByGeneratingQR` drives the secure rendezvous channel.
// The caller then walks the flow explicitly:
//   1. `flow.code` (bytes) -> render as a QR code for the new device.
//   2. `await flow.negotiateProtocols()` — connects the channel; after
//      this `flow.checkCode` is available to compare with the new device.
//   3. `await flow.deviceAuthorizationGrant()` — waits for the new
//      device to start its OAuth2 device-authorization grant and returns
//      `{ verificationUri }` whose `user_code` must be approved.
//   4. `decideDeviceAuthorization(client, userCode, "approve")`.
//   5. `await flow.shareSecrets()` — sends protocol-accepted + the
//      secrets bundle (cross-signing keys, backup key) to the new device.
// Declining/cancelling: `flow.declineLoginOnExistingDevice()`, or abort
// the AbortController handed in here (which cancels the channel).
export const isQrLinkingAvailable = (client) => isSignInWithQRAvailable(client);

export const startQrLinking = async (client, { onFailure } = {}) => {
	if (!(await isSignInWithQRAvailable(client))) {
		throw new Error("This homeserver does not support signing in with a QR code (MSC4108 / OAuth2 device authorization). Use the user-code form below instead.");
	}
	const controller = new AbortController();
	const flow = await linkNewDeviceByGeneratingQR(
		client,
		(reason) => onFailure?.(String(reason)),
		controller.signal
	);
	await flow.generateCode().catch(() => {});
	return { flow, controller };
};
