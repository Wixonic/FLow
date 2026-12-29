// Client for the canonical FLow profile record (custom /_flow API).
// The record is mirrored server-side to the fr.wixonic.flow.profile
// account data type, but reads/writes here always go through the
// custom API. Batch reads are cached per user id and refreshed
// lazily on the next fetch after invalidation (no realtime push).

import { HttpClient } from "../../../shared/http-client.js";
import { formatInline } from "../../../shared/markup.js";

export const FLOW_PROFILE_TYPE = "fr.wixonic.flow.profile";

export const emptyFlowProfile = () => ({
	nameColour: null,
	gradient: null,
	bannerMxc: null,
	bio: "",
	website: null,
	about: "",
	publicPage: false
});

const requestProfile = async (client, method, path, body) => {
	const http_client = new HttpClient(client);
	try {
		return await http_client.request(method, path, { body, require_auth: false });
	} catch (error) {
		throw new Error(error.status ? `Flow profile request failed: ${error.status}` : error.message, { cause: error });
	}
};

// Resolves to null when the server does not offer the FLow profile record.
export const fetchOwnFlowProfile = async (client) => {
	if (!client) return null;

	try {
		return { ...emptyFlowProfile(), ...await requestProfile(client, "GET", "/_flow/v1/me/profile") };
	} catch {
		return null;
	}
};

export const saveFlowProfile = async (client, record) => {
	const saved = await requestProfile(client, "PUT", "/_flow/v1/me/profile", record);

	invalidateFlowProfile(client.getUserId?.());
	return saved?.profile ?? record;
};

const profile_cache = new Map();

export const invalidateFlowProfile = (user_id) => {
	if (user_id) profile_cache.delete(user_id);
	else profile_cache.clear();
};

export const getFlowProfiles = async (client, user_ids) => {
	const result = new Map();
	const missing = [];

	for (const user_id of [...new Set(user_ids.filter(Boolean))]) {
		if (profile_cache.has(user_id)) result.set(user_id, profile_cache.get(user_id));
		else missing.push(user_id);
	}

	if (missing.length > 0 && client) {
		try {
			const data = await requestProfile(client, "POST", "/_flow/v1/profiles/batch", { user_ids: missing });

			for (const user_id of missing) {
				const record = data?.profiles?.[user_id] ?? null;
				profile_cache.set(user_id, record);
				result.set(user_id, record);
			}
		} catch {
			for (const user_id of missing) result.set(user_id, null);
		}
	}

	return result;
};

// Sanitized Markdown subset for About: paragraphs, "- " lists, and
// inline links (http/https only), bold, italic and code. Everything
// is escaped first; no raw HTML or external images ever pass through.
const renderInline = (text) => formatInline(text, { allow_http: true, rich: true });

export const renderFlowAbout = (text) => {
	if (!text) return "";

	return text.split(/\n\n+/).map((paragraph) => {
		const lines = paragraph.split("\n").filter((line) => line.trim() !== "");

		if (lines.length > 0 && lines.every((line) => line.trim().startsWith("- "))) {
			return `<ul>${lines.map((line) => `<li>${renderInline(line.trim().slice(2))}</li>`).join("")}</ul>`;
		}

		return `<p>${lines.map((line) => renderInline(line)).join("<br>")}</p>`;
	}).join("");
};
