import { configuration } from "../../web/shared/configuration.js";

export { escapeHtml } from "../../web/shared/markup.js";

export const API_BASE = configuration.identityApiUrl;

export const apiUrl = (path) => `${API_BASE}${path}`;

export class ApiError extends Error {
	constructor(code, message, status) {
		super(message || code || "Request failed.");
		this.name = "ApiError";
		this.code = code || "REQUEST_FAILED";
		this.status = status;
	}
}

export const apiFetch = async (path, options = {}) => {
	const headers = new Headers(options.headers || {});
	headers.set("accept", "application/json");
	if (options.body !== undefined && !(options.body instanceof URLSearchParams) && !headers.has("content-type")) {
		headers.set("content-type", "application/json");
	}
	let response;
	try {
		response = await fetch(apiUrl(path), {
			credentials: "include",
			...options,
			headers,
			...(options.body !== undefined && typeof options.body !== "string" && !(options.body instanceof URLSearchParams)
				? { body: JSON.stringify(options.body) }
				: {})
		});
	} catch {
		throw new ApiError("NETWORK_ERROR", "Could not reach FLow ID. Try again.", 0);
	}
	const text = await response.text();
	let body = null;
	if (text.trim() !== "") {
		try {
			body = JSON.parse(text);
		} catch {
			body = null;
		}
	}
	if (!response.ok) {
		throw new ApiError(body?.error, body?.message || body?.error_description || `Request failed (${response.status}).`, response.status);
	}
	return body;
};

export const safeReturnTo = (raw) => {
	if (!raw) return null;
	try {
		const url = new URL(raw, location.origin);
		// The API origin is shared with the homeserver: only its OAuth pages are valid destinations.
		const isAuthorization = url.origin === new URL(API_BASE).origin && url.pathname.startsWith("/oauth2/");
		if (url.origin !== location.origin && !isAuthorization) return null;
		return url.toString();
	} catch {
		return null;
	}
};
