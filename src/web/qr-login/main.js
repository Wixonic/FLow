import {
	fetchSessionUserIdentifier,
	loadStoredSession,
	loginWithPassword,
	normalizeUserIdentifier,
	renderScopeDescriptions,
	requestJson,
	resolveBaseUrl
} from "../oauth/session.js";

const userCode = new URLSearchParams(location.search).get("user_code") || "";

const panels = [...document.querySelectorAll("[data-panel]")];
const loginForm = document.getElementById("login-form");
const signinSubmit = document.getElementById("signin-submit");
const approveButton = document.getElementById("approve");
const denyButton = document.getElementById("deny");

const baseUrl = resolveBaseUrl();

let accessToken = loadStoredSession()?.accessToken || null;

const activePanel = () => panels.find((panel) => panel.classList.contains("is-active"));

const showPanel = (name) => {
	for (const panel of panels) panel.classList.toggle("is-active", panel.dataset.panel === name);

	if (name === "signin" && window.matchMedia?.("(pointer: fine)")?.matches) setTimeout(() => document.getElementById("user-id")?.focus(), 20);
};

const showError = (message) => {
	const errorElement = activePanel()?.querySelector("[data-error]");

	if (!errorElement) return;

	errorElement.textContent = message;
	errorElement.hidden = message === "";
};

const showInvalid = (message) => {
	document.querySelector("[data-invalid-message]").textContent = message;
	showPanel("invalid");
};

const updateAccount = (userIdentifier) => {
	for (const element of document.querySelectorAll("[data-account-id]")) element.textContent = userIdentifier;
	for (const element of document.querySelectorAll("[data-account-initial]")) element.textContent = (userIdentifier.replace(/^@/, "").split(":")[0]?.[0] || "?").toUpperCase();
};

const setDecisionButtonsEnabled = (enabled) => {
	approveButton.disabled = !enabled;
	denyButton.disabled = !enabled;
};

const loadDeviceAuthorization = async () => {
	try {
		const info = await requestJson(baseUrl, `/_matrix/client/v1/oauth2/device_authorization/info?user_code=${encodeURIComponent(userCode)}`, { token: accessToken });
		const clientName = typeof info.client_name === "string" && info.client_name !== "" ? info.client_name : null;

		for (const element of document.querySelectorAll("[data-client-name]")) element.textContent = clientName || "A device";

		renderScopeDescriptions(document.querySelector("[data-scopes]"), typeof info.scope === "string" ? info.scope : "", typeof info.device_identifier === "string" ? info.device_identifier : null);
		showPanel("approve");
	} catch (caught) {
		if (caught?.status === 401) {
			accessToken = null;
			showPanel("signin");
			showError("Your session has expired. Sign in to continue.");
		} else if (caught?.status === 404) {
			showInvalid("Unknown or expired pairing code. Start QR login again from the device.");
		} else {
			showPanel("approve");
			showError(caught?.message || "Could not load this sign-in request.");
		}
	}
};

loginForm.addEventListener("submit", async (event) => {
	event.preventDefault();
	showError("");
	signinSubmit.disabled = true;
	signinSubmit.textContent = "Signing in…";

	try {
		const data = await loginWithPassword(baseUrl, normalizeUserIdentifier(document.getElementById("user-id").value), document.getElementById("password").value);

		accessToken = data.access_token;
		updateAccount(typeof data.user_id === "string" ? data.user_id : normalizeUserIdentifier(document.getElementById("user-id").value));
		await loadDeviceAuthorization();
	} catch (caught) {
		showError(caught?.status === 401 ? "Incorrect user ID or password." : caught?.message || "Sign in failed.");
	} finally {
		signinSubmit.disabled = false;
		signinSubmit.textContent = "Sign in";
	}
});

document.querySelectorAll("[data-switch-account]").forEach((button) => button.addEventListener("click", () => {
	accessToken = null;
	document.getElementById("password").value = "";
	showPanel("signin");
	showError("");
}));

const decide = async (decision, button) => {
	showError("");
	setDecisionButtonsEnabled(false);
	button.textContent = decision === "approved" ? "Approving…" : "Denying…";

	try {
		await requestJson(baseUrl, `/_matrix/client/v1/oauth2/device_authorization/${decision}`, {
			method: "POST",
			token: accessToken,
			body: { user_code: userCode }
		});

		document.querySelector("[data-done-title]").textContent = decision === "approved" ? "Done" : "Denied";
		document.querySelector("[data-done-text]").textContent = decision === "approved" ? "The device is signed in. You can close this page." : "The device was not signed in. You can close this page.";
		showPanel("done");
	} catch (caught) {
		setDecisionButtonsEnabled(true);
		button.textContent = decision === "approved" ? "Approve" : "Deny";

		if (caught?.status === 401) {
			accessToken = null;
			showPanel("signin");
			showError("Your session has expired. Sign in to continue.");
		} else if (caught?.status === 404) {
			showInvalid("Unknown or expired pairing code. Start QR login again from the device.");
		} else {
			showError(caught?.message || "Request failed.");
		}
	}
};

approveButton.addEventListener("click", () => decide("approve", approveButton));
denyButton.addEventListener("click", () => decide("deny", denyButton));

const initialize = async () => {
	if (!userCode) {
		showInvalid("This page needs a pairing code. Start QR login again from the device.");
		return;
	}

	document.querySelector("[data-user-code]").textContent = userCode;

	if (!accessToken) {
		showPanel("signin");
		return;
	}

	try {
		const userIdentifier = await fetchSessionUserIdentifier(baseUrl, accessToken);

		if (!userIdentifier) throw Object.assign(new Error("Unknown session."), { status: 401 });

		updateAccount(userIdentifier);
		await loadDeviceAuthorization();
	} catch (caught) {
		if (caught?.status === 401) {
			accessToken = null;
			showPanel("signin");
			showError("Your session has expired. Sign in to continue.");
		} else {
			showPanel("signin");
			showError(caught?.message || "Could not reach FLow. Sign in to continue.");
		}
	}
};

void initialize();
