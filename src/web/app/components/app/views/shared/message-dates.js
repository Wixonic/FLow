export const formatTimestamp = (timestamp) => new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export const formatDate = (timestamp) => {
	const date = new Date(timestamp);
	return `${String(date.getDate()).padStart(2, "0")}/${String(date.getMonth() + 1).padStart(2, "0")}/${date.getFullYear()}`;
};
export const formatDateTime = (timestamp) => `${formatDate(timestamp)} ${formatTimestamp(timestamp)}`;
export const dayLabel = (timestamp) => {
	const date = new Date(timestamp);
	const today = new Date();
	const yesterday = new Date(today);
	yesterday.setDate(today.getDate() - 1);
	const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
	if (sameDay(date, today)) return "Today";
	if (sameDay(date, yesterday)) return "Yesterday";
	return formatDate(timestamp);
};

// Hover dateline in a message header: today shows the time alone,
// other days keep "Yesterday - 18:12" / "26/12/2026 - 18:12".
export const hoverDatelineLabel = (timestamp, now = new Date()) => {
	const date = new Date(timestamp);
	if (date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) return null;
	return dayLabel(timestamp);
};
