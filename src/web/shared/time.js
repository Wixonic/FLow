const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MONTH_DAYS = 30;

export const formatRelativeTime = (timestamp, { style = "compact", now = Date.now() } = {}) => {
	const date = new Date(Number(timestamp));
	if (!Number.isFinite(date.getTime())) return "";
	const elapsed_ms = Math.max(0, now - date.getTime());
	const minutes = Math.floor(elapsed_ms / MINUTE_MS);
	if (minutes < 1) return style === "compact" ? "just now" : "now";
	if (minutes < 60) return style === "compact" ? `${minutes}m ago` : `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
	const hours = Math.floor(elapsed_ms / HOUR_MS);
	if (hours < 24) return style === "compact" ? `${hours}h ago` : `${hours} hour${hours === 1 ? "" : "s"} ago`;
	const days = Math.floor(elapsed_ms / DAY_MS);
	if (style === "long" && days >= MONTH_DAYS) return date.toISOString().slice(0, 10);
	return style === "compact" ? `${days}d ago` : `${days} day${days === 1 ? "" : "s"} ago`;
};
