// Tabbed Settings dialog: Profile (FLow profile record), Devices
// (Matrix sessions, see devices-ui.js) and Storage (media cache, see
// media-cache-ui.js).

import { showDialog, storageSettingsSection } from "./media-cache-ui.js";
import { devicesSettingsSection } from "./devices-ui.js";
import { emptyFlowProfile, fetchOwnFlowProfile, saveFlowProfile } from "./flow-profile.js";
import { store } from "../matrix/store.js";
import { element } from "./element.js";
import { applyIcon } from "./icon.js";
import { mediaCache } from "./media-cache.js";
import { mxcToHttp } from "../matrix/mapping.js";

// Media is authenticated: it goes through the media cache, which sends the token.
const loadMediaUrl = async (client, mxc, width, height) => {
	const url = mxcToHttp(client, mxc, width, height);
	if (!url) return null;
	try {
		return await mediaCache.getObjectUrl({ url, fetchUrl: url, kind: "thumbnail", context: "thumbnail-render" });
	} catch {
		return null;
	}
};

const buildProfileSection = async (client, status, save) => {
	const section = element("div", "settings-profile");
	const user_id = client?.getUserId?.() ?? store.selfId ?? "";
	const self = store.getUserView(null, user_id);
	const flow_record = await fetchOwnFlowProfile(client);
	const record = flow_record ?? emptyFlowProfile();
	const localpart = user_id.replace(/^@/, "").split(":")[0];
	const initial = (self?.name ?? localpart ?? "?").trim()[0]?.toUpperCase() ?? "?";

	let current_avatar_mxc = self?.avatarUrl ?? null;
	let current_banner_mxc = record.bannerMxc;

	let field_counter = 0;
	const sfield = (label_text, control) => {
		const wrapper = element("div", "s-field");
		const label = element("label", null, label_text);
		// Associate label and control so clicking the label focuses
		// (or opens) the field.
		if (control.id === undefined || control.id === "") control.id = `settings-field-${++field_counter}`;
		label.htmlFor = control.id;
		wrapper.append(label, control);
		return wrapper;
	};

	// Live preview mini card (banner/gradient + avatar + name/bio).
	const preview = element("div", "s-preview-mini");
	const preview_banner = element("div", "s-preview-ban");
	const preview_in = element("div", "s-preview-in");
	const avatar_preview = element("div", "s-preview-av", initial);
	const preview_meta = element("div", "s-preview-meta");
	const colour_preview = element("div", "s-preview-name", self?.name ?? "Your name");
	const bio_preview = element("div", "s-preview-bio");
	preview_meta.append(colour_preview, bio_preview);
	preview_in.append(avatar_preview, preview_meta);
	preview.append(preview_banner, preview_in);

	// Display name.
	const name_input = element("input", "s-inp");
	name_input.type = "text";
	name_input.value = self?.name ?? "";
	name_input.maxLength = 256;

	// Avatar.
	const avatar_input = element("input");
	avatar_input.type = "file";
	avatar_input.accept = "image/*";
	let avatar_file = null;
	let avatar_preview_url = null;

	// Banner.
	const banner_input = element("input");
	banner_input.type = "file";
	banner_input.accept = "image/*";
	let banner_file = null;
	let banner_preview_url = null;
	let banner_removed = false;
	let banner_url = null;
	let avatar_url = null;

	const renderAvatar = () => {
		const url = avatar_preview_url ?? avatar_url;
		if (url) {
			avatar_preview.style.backgroundImage = `url("${url}")`;
			avatar_preview.textContent = "";
		} else {
			avatar_preview.style.backgroundImage = "";
			avatar_preview.textContent = (name_input.value.trim() || self?.name || localpart || "?").trim()[0]?.toUpperCase() ?? "?";
		}
	};

	const renderBanner = () => {
		const url = banner_preview_url ?? (banner_removed ? null : banner_url);
		if (url) {
			preview_banner.style.background = "#000";
			preview_banner.style.backgroundImage = `url("${url}")`;
			preview_banner.style.backgroundSize = "cover";
			preview_banner.style.backgroundPosition = "center";
		} else {
			preview_banner.style.backgroundImage = `linear-gradient(100deg, ${gradient_from.value}, ${gradient_to.value})`;
			preview_banner.style.backgroundSize = "";
			preview_banner.style.backgroundPosition = "";
		}
	};

	avatar_input.addEventListener("change", () => {
		if (avatar_preview_url) URL.revokeObjectURL(avatar_preview_url);
		avatar_preview_url = null;
		avatar_file = avatar_input.files?.[0] ?? null;
		if (avatar_file) {
			avatar_preview_url = URL.createObjectURL(avatar_file);
		}
		renderAvatar();
	});

	banner_input.addEventListener("change", () => {
		if (banner_preview_url) URL.revokeObjectURL(banner_preview_url);
		banner_preview_url = null;
		banner_file = banner_input.files?.[0] ?? null;
		banner_removed = false;
		if (banner_file) {
			banner_preview_url = URL.createObjectURL(banner_file);
		}
		renderBanner();
	});

	const remove_banner = element("button", "button s-remove-banner", "Remove banner");
	remove_banner.type = "button";
	remove_banner.addEventListener("click", () => {
		if (banner_preview_url) URL.revokeObjectURL(banner_preview_url);
		banner_preview_url = null;
		banner_file = null;
		banner_url = null;
		banner_input.value = "";
		banner_removed = true;
		renderBanner();
	});

	// Name colour.
	const use_colour = element("input", "toggle-sw");
	use_colour.type = "checkbox";
	use_colour.checked = record.nameColour !== null;
	use_colour.setAttribute("aria-label", "Use a custom name colour");
	const colour_input = element("input", "swatch settings-colour-input");
	colour_input.type = "color";
	colour_input.value = record.nameColour ?? "#7dd3fc";
	const colour_hex = element("span", "mono s-hex", colour_input.value);

	// Gradient (two profile colours).
	const use_gradient = element("input", "toggle-sw");
	use_gradient.type = "checkbox";
	use_gradient.checked = record.gradient !== null;
	use_gradient.setAttribute("aria-label", "Use a profile gradient");
	const gradient_from = element("input", "swatch settings-colour-input");
	gradient_from.type = "color";
	gradient_from.value = record.gradient?.[0] ?? "#1e3a5f";
	const gradient_to = element("input", "swatch settings-colour-input");
	gradient_to.type = "color";
	gradient_to.value = record.gradient?.[1] ?? "#115e59";

	const syncName = () => {
		const name = name_input.value.trim() || self?.name || "Your name";
		colour_preview.textContent = name;
		colour_preview.style.color = use_colour.checked ? colour_input.value : "";
		colour_hex.textContent = colour_input.value;
		renderAvatar();
	};
	const syncBio = () => {
		const bio = bio_input.value.trim();
		bio_preview.textContent = bio || (localpart ? `@${localpart}` : "FLow user");
	};
	name_input.addEventListener("input", syncName);
	colour_input.addEventListener("input", syncName);
	use_colour.addEventListener("change", syncName);
	gradient_from.addEventListener("input", renderBanner);
	gradient_to.addEventListener("input", renderBanner);
	use_gradient.addEventListener("change", renderBanner);

	const colour_row = element("div", "s-row");
	colour_row.append(colour_input, colour_hex, use_colour);

	const gradient_row = element("div", "s-row");
	gradient_row.append(gradient_from, gradient_to, use_gradient);

	// Bio.
	const bio_input = element("textarea", "s-inp");
	bio_input.rows = 2;
	bio_input.maxLength = 160;
	bio_input.value = record.bio;
	bio_input.placeholder = "Short bio shown on your profile";
	const bio_count = element("span", "s-count mono", `${bio_input.value.length}/160`);
	bio_input.addEventListener("input", () => { bio_count.textContent = `${bio_input.value.length}/160`; syncBio(); });
	const bio_field = sfield("Short bio", bio_input);
	bio_field.append(bio_count);

	// Website.
	const website_input = element("input", "s-inp");
	website_input.type = "url";
	website_input.placeholder = "https://your-website.example";
	website_input.value = record.website ?? "";

	// About.
	const about_input = element("textarea", "s-inp");
	about_input.rows = 4;
	about_input.maxLength = 2000;
	about_input.value = record.about;
	about_input.placeholder = "Markdown subset: paragraphs, lists, **bold**, *italic*, `code`, links";

	// Public page.
	const public_toggle = element("input", "toggle-sw");
	public_toggle.type = "checkbox";
	public_toggle.checked = record.publicPage;
	const public_row = element("div", "s-row s-toggle-row");
	public_row.append(element("span", null, "Public page (anyone with the link can view it)"), public_toggle);

	save.addEventListener("click", async () => {
		status.textContent = "Saving…";
		save.disabled = true;
		const done = [];
		const failed = [];
		try {
			if (!client) throw new Error("Not connected");

			const website = website_input.value.trim();
			if (website !== "" && !/^https?:\/\//i.test(website)) throw new Error("Website must start with http:// or https://");

			// Standard Matrix profile first, on its own: it must not
			// fail just because the FLow profile endpoint is absent.
			try {
				let avatar_mxc = current_avatar_mxc;
				if (avatar_file) {
					({ content_uri: avatar_mxc } = await client.uploadContent(avatar_file));
					avatar_file = null;
					avatar_input.value = "";
				}

				const display_name = name_input.value.trim();
				if (display_name && display_name !== self?.name) {
					await client.setDisplayName?.(display_name);
					done.push("display name");
				}
				if (avatar_mxc !== current_avatar_mxc && avatar_mxc) {
					await client.setAvatarUrl?.(avatar_mxc);
					done.push("avatar");
				}
				current_avatar_mxc = avatar_mxc;
			} catch (error) {
				failed.push(`Matrix profile: ${error?.message ?? error}`);
			}

			if (flow_record) try {
				let banner_mxc = banner_removed ? null : current_banner_mxc;
				if (banner_file) {
					({ content_uri: banner_mxc } = await client.uploadContent(banner_file));
					banner_file = null;
					banner_input.value = "";
				}

				await saveFlowProfile(client, {
					nameColour: use_colour.checked ? colour_input.value : null,
					gradient: use_gradient.checked ? [gradient_from.value, gradient_to.value] : null,
					bannerMxc: banner_mxc,
					bio: bio_input.value,
					website: website || null,
					about: about_input.value,
					publicPage: public_toggle.checked
				});
				current_banner_mxc = banner_mxc;
				banner_removed = false;
				done.push("FLow profile");
			} catch (error) {
				failed.push(`FLow profile: ${error?.message ?? error}`);
			}

			status.textContent = failed.length === 0
				? "Saved."
				: `${done.length > 0 ? `Saved (${done.join(", ")}). ` : ""}Not saved: ${failed.join(" - ")}`;
		} catch (error) {
			status.textContent = `Could not save: ${error?.message ?? error}`;
		} finally {
			save.disabled = false;
		}
	});

	const colour_field = element("div", "s-field");
	colour_field.append(element("label", null, "Name colour"), colour_row);
	const gradient_field = element("div", "s-field");
	gradient_field.append(element("label", null, "Profile gradient"), gradient_row);

	const banner_row = element("div", "s-row s-file-row");
	banner_row.append(banner_input, remove_banner);

	const avatar_field = sfield("Avatar", avatar_input);
	const banner_field = sfield("Banner", banner_row);

	const flow_fields = [colour_field, gradient_field, banner_field, bio_field, sfield("Website (quick link)", website_input), sfield("About me", about_input), public_row];
	section.append(preview, sfield("Display name", name_input), avatar_field);
	if (flow_record) {
		section.append(...flow_fields, element("p", "media-cache-note", "Your public page shows your banner, avatar, name colour, bio and About, with your status icon. Detailed presence is not shown."));
	} else {
		preview_banner.hidden = true;
		section.append(element("p", "media-cache-note", "The extended FLow profile (banner, colours, bio, public page) is not available on this server yet."));
	}

	renderBanner();
	syncBio();
	syncName();
	save.disabled = !client;

	void Promise.all([
		loadMediaUrl(client, current_avatar_mxc, 96, 96),
		loadMediaUrl(client, current_banner_mxc, 640, 170)
	]).then(([avatar, banner]) => {
		avatar_url = avatar;
		banner_url = banner;
		renderBanner();
		renderAvatar();
	});

	return section;
};

export const openSettings = (cache, { client, onLogout: on_logout, initialTab: initial_tab = "profile" } = {}) => {
	if (typeof document === "undefined") return null;

	const dialog = element("dialog", "media-cache-dialog settings-dialog");

	const top = element("div", "settings-top");
	top.append(element("h4", null, "Settings"));
	const close_icon = element("button", "hicon-btn");
	close_icon.type = "button";
	close_icon.setAttribute("aria-label", "Close");
	close_icon.addEventListener("click", () => dialog.close());
	top.append(close_icon);
	dialog.append(top);
	void applyIcon(close_icon, "x");

	const tabs = element("div", "settings-tabs");
	tabs.setAttribute("role", "tablist");
	const tab_buttons = new Map();
	const panels = new Map();
	for (const [id, label] of [["profile", "Profile"], ["devices", "Devices"], ["storage", "Storage"]]) {
		const button = element("button", "stab settings-tab", label);
		button.type = "button";
		button.id = `settings-tab-${id}`;
		button.dataset.tab = id;
		button.setAttribute("role", "tab");
		button.setAttribute("aria-controls", `settings-panel-${id}`);
		button.addEventListener("click", () => selectTab(id));
		tab_buttons.set(id, button);
		tabs.append(button);
		const panel = element("div", "settings-body settings-tab-panel");
		panel.id = `settings-panel-${id}`;
		panel.setAttribute("role", "tabpanel");
		panel.setAttribute("aria-labelledby", button.id);
		panels.set(id, panel);
	}
	dialog.append(tabs, ...panels.values());

	const status = element("span", "settings-foot-status mono", "Ready");
	const save = element("button", "button s-btn prim", "Save profile");
	save.type = "button";
	save.disabled = true;

	const foot = element("div", "settings-foot");
	const foot_actions = element("div", "s-row s-foot-actions");
	const cancel = element("button", "button s-btn", "Cancel");
	cancel.type = "button";
	cancel.addEventListener("click", () => dialog.close());
	foot_actions.append(cancel, save);
	foot.append(status, foot_actions);
	dialog.append(foot);

	const selectTab = (id) => {
		for (const [tab_id, button] of tab_buttons) {
			button.classList.toggle("active", tab_id === id);
			button.classList.toggle("selected", tab_id === id);
			button.setAttribute("aria-selected", String(tab_id === id));
		}
		for (const [tab_id, panel] of panels) panel.hidden = tab_id !== id;
		save.hidden = id !== "profile";
	};
	selectTab(panels.has(initial_tab) ? initial_tab : "profile");
	showDialog(dialog);

	// The dialog opens at once; each section fills in when its data arrives.
	const load = async (id, build) => {
		const panel = panels.get(id);
		panel.replaceChildren(element("p", "media-cache-note", "Loading…"));
		try {
			panel.replaceChildren(await build());
		} catch (error) {
			panel.replaceChildren(element("p", "media-cache-error", `Could not load this section: ${error?.message ?? error}`));
		}
	};
	void load("profile", () => buildProfileSection(client, status, save));
	void load("devices", () => devicesSettingsSection(client, status));
	void load("storage", () => storageSettingsSection(cache, { onLogout: on_logout }));

	return dialog;
};
