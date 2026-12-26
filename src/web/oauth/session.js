// Shared helpers for the OAuth consent pages (/oauth/authorize/,
// /qr-login/). The pages reuse the FLow web session token stored by the
// app, but never overwrite it: a consent login stays page-local.

export const SESSION_STORAGE_KEY = "flow.session.v1";
export const SERVER_NAME = "flow.wixonic.fr";

const DEFAULT_BASE_URL = `https://api.${SERVER_NAME}`;

export const loadStoredSession = () => {
	try {
		return JSON.parse(localStorage.getItem(SESSION_STORAGE_KEY) || "null");
	} catch {
		return null;
	}
};

export const resolveBaseUrl = () => {
	const storedBaseUrl = loadStoredSession()?.baseUrl;
	const configuredBaseUrl = globalThis.path?.server?.flow;

	return (typeof storedBaseUrl === "string" && storedBaseUrl !== "" ? storedBaseUrl : configuredBaseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
};

export const normalizeUserIdentifier = (value) => {
	const trimmed = value.trim();

	if (trimmed.includes(":")) return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;

	return `@${trimmed.replace(/^@/, "")}:${SERVER_NAME}`;
};

export const requestJson = async (baseUrl, path, { method = "GET", token = null, body = undefined } = {}) => {
	const response = await fetch(`${baseUrl}${path}`, {
		method,
		headers: {
			...(body !== undefined ? { "content-type": "application/json" } : {}),
			...(token ? { authorization: `Bearer ${token}` } : {})
		},
		...(body !== undefined ? { body: JSON.stringify(body) } : {})
	});
	const data = await response.json().catch(() => ({}));

	if (!response.ok) {
		const error = new Error(data.error || `Request failed (${response.status}).`);
		error.status = response.status;
		error.data = data;
		throw error;
	}

	return data;
};

export const fetchSessionUserIdentifier = async (baseUrl, token) => {
	const data = await requestJson(baseUrl, "/_matrix/client/v3/account/whoami", { token });

	return typeof data.user_id === "string" ? data.user_id : null;
};

export const loginWithPassword = async (baseUrl, userIdentifier, password) => requestJson(baseUrl, "/_matrix/client/v3/login", {
	method: "POST",
	body: {
		type: "m.login.password",
		identifier: { type: "m.id.user", user: userIdentifier },
		password
	}
});

// The client_id in the authorization URL is random; the friendly name was
// stored server-side at dynamic registration time.
export const fetchRegisteredClientName = async (baseUrl, clientId) => {
	if (!clientId) return null;

	try {
		const data = await requestJson(baseUrl, `/_matrix/client/v1/oauth2/clients/${encodeURIComponent(clientId)}`);

		return typeof data.client_name === "string" && data.client_name !== "" ? data.client_name : null;
	} catch {
		return null;
	}
};

export const deduceClientDisplayName = (redirectUri, registeredClientName) => {
	let parsedRedirectUri = null;

	try {
		parsedRedirectUri = redirectUri ? new URL(redirectUri) : null;
	} catch {
		parsedRedirectUri = null;
	}

	const protocol = parsedRedirectUri?.protocol?.toLowerCase() ?? "";
	const host = parsedRedirectUri?.hostname?.toLowerCase() ?? "";

	// Element Desktop registers its brand, "Element", as client_name; the
	// native scheme is what distinguishes it from Element Web.
	if (protocol === "io.element.desktop:") return !registeredClientName || registeredClientName.toLowerCase() === "element" ? "Element Desktop" : registeredClientName;
	if (registeredClientName) return registeredClientName;
	if (host === "app.element.io" || host === "element.io") return "Element Web";
	if (host) return host;

	return "this application";
};

const DEVICE_SCOPE_PREFIX = "urn:matrix:client:device:";
const FULL_ACCESS_SCOPE = "urn:matrix:client:api:*";

// Human-readable consent lines for a Matrix OAuth scope string. Unknown
// scopes are shown verbatim so consent stays informed.
export const describeScopes = (scope) => {
	const descriptions = [];
	const tokens = typeof scope === "string" ? scope.split(/\s+/).filter(Boolean) : [];

	for (const token of tokens) {
		if (token === FULL_ACCESS_SCOPE) descriptions.push({ kind: "full-access" });
		else if (token.startsWith(DEVICE_SCOPE_PREFIX)) descriptions.push({ kind: "device", deviceIdentifier: token.slice(DEVICE_SCOPE_PREFIX.length) });
		else descriptions.push({ kind: "raw", scope: token });
	}

	if (descriptions.length === 0) descriptions.push({ kind: "generic" });

	return descriptions;
};

export const renderScopeDescriptions = (container, scope, deviceIdentifier = null) => {
	const descriptions = describeScopes(scope);

	if (deviceIdentifier && !descriptions.some((description) => description.kind === "device")) descriptions.push({ kind: "device", deviceIdentifier });

	container.replaceChildren();

	for (const description of descriptions) {
		const row = document.createElement("span");
		const tick = document.createElement("span");
		const text = document.createElement("span");

		row.className = "flow-oauth-scopes-row";
		tick.className = "flow-oauth-scopes-tick";
		tick.textContent = "✓";
		tick.setAttribute("aria-hidden", "true");

		if (description.kind === "full-access") {
			const label = document.createElement("b");
			label.textContent = "Full access";
			text.append(label, " to your account, as this device");
		} else if (description.kind === "device") {
			text.append("Device ");
			const label = document.createElement("b");
			label.textContent = description.deviceIdentifier;
			text.append(label);
		} else if (description.kind === "raw") {
			text.className = "raw-scope";
			text.textContent = description.scope;
		} else {
			text.append("Sign in to your account");
		}

		row.append(tick, text);
		container.append(row);
	}

	container.hidden = descriptions.length === 0;
};
