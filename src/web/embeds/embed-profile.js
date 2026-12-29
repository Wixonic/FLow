import { escapeHtml as esc, formatInline, icon, mediaUrl } from "./embed-markup.js";

const bannerHtml = (profile_data) => {
	const banner = mediaUrl(profile_data.banner);
	if (!banner && !profile_data.bannerArt) return "";
	return `<div class="ebanner">${banner
		? `<img class="art" src="${esc(banner)}" alt="" />`
		: `<div class="art ${esc(profile_data.bannerArt)}"></div>`}</div>`;
};

const statusTitle = (status) => ({
	online: "Online",
	idle: "Idle",
	dnd: "Do not disturb",
	invisible: "Invisible",
	offline: "Offline"
})[status] || "Online";

export const avatarHtml = (profile_data, small = false) => {
	const initial = profile_data.initial || String(profile_data.displayName || "?").charAt(0).toUpperCase();
	const avatar = mediaUrl(profile_data.avatar);
	const content = avatar
		? `<img src="${esc(avatar)}" alt="" />`
		: esc(initial);
	const status_icon_by_status_name = { online: "circle", idle: "moon", dnd: "minus-circle", invisible: "circle-dashed" };
	const status_icon_name = status_icon_by_status_name[profile_data.status] || "circle";
	const status = profile_data.status && profile_data.status !== "offline"
		? `<span class="estatus${profile_data.status !== "online" ? ` ${esc(profile_data.status)}` : ""}" title="${esc(statusTitle(profile_data.status))}">${icon(status_icon_name)}</span>`
		: "";
	return `<span class="eavwrap${small ? " sm" : ""}"><span class="eav">${content}</span>${status}</span>`;
};

export const flowChip = (profile_data) => {
	const href = `${location.origin}/user/${encodeURIComponent(profile_data.id)}`;
	return `<a class="eflowchip" href="${esc(href)}" target="_blank" rel="noopener noreferrer"><b>FLow</b>${icon("arrow")}</a>`;
};

export const profileBlock = (profile_data, { card = false } = {}) => {
	const tag = card ? "article" : "div";
	const banner = bannerHtml(profile_data);
	const classes = `${card ? "ecard " : ""}eprof-full${banner ? "" : " nobanner"}`;
	const bio = profile_data.bio ? `<p class="ebio">${formatInline(profile_data.bio, "b")}</p>` : "";
	return `<${tag} class="${classes}">
		${banner}
		<div class="eprof-body">
			<div class="eprof-top">
				${avatarHtml(profile_data)}
				${flowChip(profile_data)}
			</div>
			<div class="eprof-id">
				<div class="nm">${esc(profile_data.displayName)}</div>
				<div class="hd">${esc(profile_data.handle)}</div>
			</div>
			${bio}
		</div>
	</${tag}>`;
};
