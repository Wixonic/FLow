export const parseMxcUrl = (mxc_url) => {
	if (typeof mxc_url !== "string") return null;
	const match = /^mxc:\/\/([^/]+)\/(.+)$/.exec(mxc_url.trim());
	if (!match) return null;
	return { server: match[1].toLowerCase(), mediaId: match[2] };
};

const variantOf = ({ kind, width, height, method } = {}) => {
	if (kind === "avatar") return `thumb:${width ?? 64}x${height ?? 64}:${method ?? "crop"}`;
	if (kind === "thumbnail" || width || height) return `thumb:${width ?? 96}x${height ?? 96}:${method ?? "scale"}`;
	return "original";
};

// Accepts { mxcUrl } / { server, mediaId } / { url } plus variant fields
// (kind/width/height/method). Generic http(s) media URLs (e.g. the
// thumbnail URLs produced by mapping.js avatarUrl) key on the full URL.
export const mediaCacheKey = (descriptor = {}) => {
	const parsed = descriptor.mxcUrl ? parseMxcUrl(descriptor.mxcUrl) : null;
	const server = (descriptor.server ?? parsed?.server ?? "").toLowerCase();
	const media_id = descriptor.mediaId ?? parsed?.mediaId ?? "";
	if (server && media_id) return `mxc:${server}/${encodeURIComponent(media_id)}:${variantOf(descriptor)}`;
	if (descriptor.url) return `url:${descriptor.url}:${variantOf(descriptor)}`;
	if (descriptor.key) return descriptor.key;
	throw new Error("mediaCacheKey: descriptor needs mxcUrl, server+mediaId, or url");
};

const COMPRESSIBLE_PREFIXES = ["text/", "application/json", "application/xml", "application/javascript"];
const COMPRESSIBLE_EXACT = new Set(["application/pdf", "image/bmp", "image/x-icon", "image/vnd.microsoft.icon"]);

export const isCompressibleMime = (mimetype) => {
	if (!mimetype) return false;
	const mime = String(mimetype).split(";")[0].trim().toLowerCase();
	return COMPRESSIBLE_PREFIXES.some((prefix) => mime.startsWith(prefix)) || COMPRESSIBLE_EXACT.has(mime);
};

// ---- Hybrid fetch policy ---------------------------------------------

// context: where the media is needed. "archive" = fetch and persist now;
// "lazy" = fetch for display (the fetched bytes are still cached, but
// nothing is fetched proactively); "skip" = do not fetch for this
// context (background archival of a non-pinned history original).
export const classifyMediaFetch = (context, { autoArchive: auto_archive = true, pinned = false } = {}) => {
	switch (context) {
		case "avatar":
		case "thumbnail-render":
			return { action: "archive", variant: "thumbnail", priority: "high" };
		case "history-thumbnail":
			return { action: "archive", variant: "thumbnail", priority: "low" };
		case "original-open":
		case "original-play":
			return { action: "archive", variant: "original", priority: "high" };
		case "timeline-archive":
			return auto_archive
				? { action: "archive", variant: "original", priority: "low" }
				: { action: "skip", variant: "original", priority: "low" };
		case "history-original":
			return pinned
				? { action: "archive", variant: "original", priority: "low" }
				: { action: "skip", variant: "original", priority: "low" };
		default:
			return { action: "lazy", variant: "original", priority: "normal" };
	}
};
