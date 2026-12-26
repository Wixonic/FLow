import {
	deduceClientDisplayName,
	fetchRegisteredClientName,
	fetchSessionUserIdentifier,
	loadStoredSession,
	loginWithPassword,
	normalizeUserIdentifier,
	renderScopeDescriptions,
	requestJson,
	resolveBaseUrl
} from "../session.js";

const params = new URLSearchParams(location.search);
const clientId = params.get("client_id") || "";
const redirectUri = params.get("redirect_uri") || "";
const codeChallenge = params.get("code_challenge") || "";
const scope = params.get("scope") || "";

const panels = [...document.querySelectorAll("[data-panel]")];
const loginForm = document.getElementById("login-form");
const signinSubmit = document.getElementById("signin-submit");
const authorizeButton = document.getElementById("authorize");
const continueLink = document.getElementById("continue-link");

const baseUrl = resolveBaseUrl();

let accessToken = loadStoredSession()?.accessToken || null;
let clientDisplayName = "this application";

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

const updateClientDisplayName = () => {
	for (const element of document.querySelectorAll("[data-client-name]")) element.textContent = clientDisplayName;
};

const updateAccount = (userIdentifier) => {
	for (const element of document.querySelectorAll("[data-account-id]")) element.textContent = userIdentifier;
	for (const element of document.querySelectorAll("[data-account-initial]")) element.textContent = (userIdentifier.replace(/^@/, "").split(":")[0]?.[0] || "?").toUpperCase();
};

const expireSession = (message) => {
	accessToken = null;
	showPanel("signin");
	showError(message);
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
		showPanel("consent");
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

document.getElementById("cancel-authorize").addEventListener("click", () => {
	showError("");
	showPanel("cancelled");
});

document.querySelector("[data-back-to-consent]")?.addEventListener("click", () => showPanel(accessToken ? "consent" : "signin"));

authorizeButton.addEventListener("click", async () => {
	showError("");
	authorizeButton.disabled = true;
	authorizeButton.textContent = "Authorizing…";

	try {
		const data = await requestJson(baseUrl, "/_matrix/client/v1/oauth2/authorize", {
			method: "POST",
			token: accessToken,
			body: {
				client_id: clientId,
				redirect_uri: redirectUri,
				scope,
				state: params.get("state") || undefined,
				response_mode: params.get("response_mode") || undefined,
				code_challenge: codeChallenge,
				code_challenge_method: params.get("code_challenge_method") || "S256"
			}
		});

		if (typeof data.redirect_uri !== "string" || data.redirect_uri === "") throw new Error("Authorization failed.");

		continueLink.href = data.redirect_uri;
		showPanel("redirect");
		location.href = data.redirect_uri;
	} catch (caught) {
		authorizeButton.disabled = false;
		authorizeButton.textContent = "Authorize";

		if (caught?.status === 401) expireSession("Your session has expired. Sign in to continue.");
		else showError(caught?.message || "Authorization failed.");
	}
});

const initialize = async () => {
	const missingParameters = [
		...(!clientId ? ["client_id"] : []),
		...(!redirectUri ? ["redirect_uri"] : []),
		...(!codeChallenge ? ["code_challenge"] : [])
	];

	if (missingParameters.length > 0) {
		document.querySelector("[data-invalid-message]").textContent = `Missing ${missingParameters.join(", ")}. Start sign-in again from the app.`;
		showPanel("invalid");
		return;
	}

	renderScopeDescriptions(document.querySelector("[data-scopes]"), scope);

	let sessionUserIdentifier = null;
	let sessionError = null;

	const sessionPromise = accessToken ? fetchSessionUserIdentifier(baseUrl, accessToken)
		.then((userIdentifier) => { sessionUserIdentifier = userIdentifier; })
		.catch((caught) => { sessionError = caught; }) : Promise.resolve();
	const [registeredClientName] = await Promise.all([fetchRegisteredClientName(baseUrl, clientId), sessionPromise]);

	clientDisplayName = deduceClientDisplayName(redirectUri, registeredClientName);
	updateClientDisplayName();

	if (!accessToken) {
		showPanel("signin");
		return;
	}

	if (sessionUserIdentifier) {
		updateAccount(sessionUserIdentifier);
		showPanel("consent");
	} else if (sessionError?.status === 401) {
		expireSession("Your session has expired. Sign in to continue.");
	} else {
		showPanel("signin");
		showError(sessionError?.message || "Could not reach FLow. Sign in to continue.");
	}
};

void initialize();
