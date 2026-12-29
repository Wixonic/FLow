import { localpartOf } from "../../../shared/identifiers.js";

export const profileName = (profile, fallback_user_id = "") => {
	if (profile?.display_name && String(profile.display_name).trim() !== "") return String(profile.display_name);
	return localpartOf(profile?.user_id ?? fallback_user_id) || "Unknown";
};

export const joinWords = (items) => {
	if (items.length < 2) return items.join("");
	if (items.length === 2) return `${items[0]} and ${items[1]}`;
	return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
};

export const actionLabel = (action, event_count = 1) => {
	if (action === "redact") return `Remove message${event_count > 1 ? "s" : ""}`;
	if (action === "kick") return "Kick member";
	return "Ban member";
};

export const resolvedPhrase = (action, actor_name) => {
	if (action === "redact") return `Messages removed by ${actor_name}`;
	if (action === "kick") return `Kicked by ${actor_name}`;
	return `Banned by ${actor_name}`;
};

export const resolveToast = (action, target_name, room_name) => {
	if (action === "redact") return `Reported messages removed in ${room_name}.`;
	if (action === "kick") return `${target_name} was kicked from ${room_name}.`;
	return `${target_name} was banned from ${room_name}.`;
};

export const activityText = (entry) => {
	const actor_name = entry.actor ? profileName(entry.actor) : "A moderator";
	if (entry.type === "report") return `${actor_name} reported this for ${String(entry.detail?.reason ?? "a rule").toLowerCase()}`;
	if (entry.type === "reopened") return entry.detail?.report_id ? `Reopened by a new report from ${actor_name}` : `Reopened by ${actor_name}`;
	if (entry.type === "resolved") return resolvedPhrase(entry.detail?.action, actor_name);
	if (entry.type === "dismissed") return `Dismissed by ${actor_name}`;
	if (entry.type === "note") return `Note added by ${actor_name}`;
	return `${actor_name} updated this report`;
};

export const powerSummaryText = (permissions, room_name) => {
	const can_do = { redact: "remove messages", kick: "kick members", ban: "ban members" };
	const doing = { redact: "removing messages", kick: "kicking members", ban: "banning members" };
	const allowed = [];
	const denied = [];
	if (permissions?.can_redact) allowed.push("redact"); else denied.push("redact");
	if (permissions?.can_kick) allowed.push("kick"); else denied.push("kick");
	if (permissions?.can_ban) allowed.push("ban"); else denied.push("ban");

	if (allowed.length === 0) return `You don't have permission to act in ${room_name}.`;
	if (denied.length === 0) return `In ${room_name} you can remove messages, kick and ban members.`;
	return `In ${room_name} you can ${joinWords(allowed.map((key) => can_do[key]))}. ${joinWords(denied.map((key) => doing[key])).replace(/^./, (c) => c.toUpperCase())} ${denied.length === 1 ? "requires" : "require"} higher permissions in this room.`;
};
