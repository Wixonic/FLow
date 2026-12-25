// Client for the canonical FLow profile record (custom /_flow API).
// The record is mirrored server-side to the fr.wixonic.flow.profile
// account data type, but reads/writes here always go through the
// custom API. Batch reads are cached per user id and refreshed
// lazily on the next fetch after invalidation (no realtime push).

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

const authedFetch = async (client, path, options = {}) => {
	const token = client?.getAccessToken?.();
	const response = await fetch(new URL(path, client.baseUrl), {
		...options,
		headers: {
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...(options.body ? { "content-type": "application/json" } : {}),
			...options.headers
		}
	});

	if (!response.ok) throw new Error(`Flow profile request failed: ${response.status}`);

	return response.json();
};

// Resolves to null when the server does not offer the FLow profile record.
export const fetchOwnFlowProfile = async (client) => {
	if (!client) return null;

	try {
		return { ...emptyFlowProfile(), ...await authedFetch(client, "/_flow/v1/me/profile") };
	} catch {
		return null;
	}
};

export const saveFlowProfile = async (client, record) => {
	const saved = await authedFetch(client, "/_flow/v1/me/profile", {
		method: "PUT",
		body: JSON.stringify(record)
	});

	invalidateFlowProfile(client.getUserId?.());
	return saved?.profile ?? record;
};

const profileCache = new Map();

export const invalidateFlowProfile = (userId) => {
	if (userId) profileCache.delete(userId);
	else profileCache.clear();
};

export const getFlowProfiles = async (client, userIds) => {
	const result = new Map();
	const missing = [];

	for (const userId of [...new Set(userIds.filter(Boolean))]) {
		if (profileCache.has(userId)) result.set(userId, profileCache.get(userId));
		else missing.push(userId);
	}

	if (missing.length > 0 && client) {
		try {
			const data = await authedFetch(client, "/_flow/v1/profiles/batch", {
				method: "POST",
				body: JSON.stringify({ user_ids: missing })
			});

			for (const userId of missing) {
				const record = data?.profiles?.[userId] ?? null;
				profileCache.set(userId, record);
				result.set(userId, record);
			}
		} catch {
			for (const userId of missing) result.set(userId, null);
		}
	}

	return result;
};

const escapeHtml = (text) => text
	.replaceAll("&", "&amp;")
	.replaceAll("<", "&lt;")
	.replaceAll(">", "&gt;")
	.replaceAll('"', "&quot;")
	.replaceAll("'", "&#39;");

// Sanitized Markdown subset for About: paragraphs, "- " lists, and
// inline links (http/https only), bold, italic and code. Everything
// is escaped first; no raw HTML or external images ever pass through.
const renderInline = (escaped) => escaped
	.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" rel="noopener noreferrer">$1</a>')
	.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
	.replace(/\*([^*]+)\*/g, "<i>$1</i>")
	.replace(/`([^`]+)`/g, "<code>$1</code>");

export const renderFlowAbout = (text) => {
	if (!text) return "";

	return text.split(/\n\n+/).map((paragraph) => {
		const lines = paragraph.split("\n").filter((line) => line.trim() !== "");

		if (lines.length > 0 && lines.every((line) => line.trim().startsWith("- "))) {
			return `<ul>${lines.map((line) => `<li>${renderInline(escapeHtml(line.trim().slice(2)))}</li>`).join("")}</ul>`;
		}

		return `<p>${lines.map((line) => renderInline(escapeHtml(line))).join("<br>")}</p>`;
	}).join("");
};
