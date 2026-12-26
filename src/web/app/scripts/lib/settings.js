// Tabbed Settings dialog: Profile (FLow profile record), Devices
// (Matrix sessions, see devices-ui.js) and Storage (media cache, see
// media-cache-ui.js).

import { showDialog, storageSettingsSection } from "./media-cache-ui.js";
import { devicesSettingsSection } from "./devices-ui.js";
import { emptyFlowProfile, fetchOwnFlowProfile, saveFlowProfile } from "./flow-profile.js";
import { store } from "../matrix/store.js";
import { element } from "./element.js";
import { mediaCache } from "./media-cache.js";
import { mxcToHttp } from "../matrix/mapping.js";

const CLOSE_ICON = '<svg width="13" height="13" viewBox="0 0 256 256" aria-hidden="true"><line x1="200" y1="56" x2="56" y2="200" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="24"/><line x1="200" y1="200" x2="56" y2="56" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="24"/></svg>';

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
	const userId = client?.getUserId?.() ?? store.selfId ?? "";
	const self = store.getUserView(null, userId);
	const flowRecord = await fetchOwnFlowProfile(client);
	const record = flowRecord ?? emptyFlowProfile();
	const localpart = userId.replace(/^@/, "").split(":")[0];
	const initial = (self?.name ?? localpart ?? "?").trim()[0]?.toUpperCase() ?? "?";

	let currentAvatarMxc = self?.avatarUrl ?? null;
	let currentBannerMxc = record.bannerMxc;

	let fieldCounter = 0;
	const sfield = (labelText, control) => {
		const wrapper = element("div", "s-field");
		const label = element("label", null, labelText);
		// Associate label and control so clicking the label focuses
		// (or opens) the field.
		if (control.id === undefined || control.id === "") control.id = `settings-field-${++fieldCounter}`;
		label.htmlFor = control.id;
		wrapper.append(label, control);
		return wrapper;
	};

	// Live preview mini card (banner/gradient + avatar + name/bio).
	const preview = element("div", "s-preview-mini");
	const previewBanner = element("div", "s-preview-ban");
	const previewIn = element("div", "s-preview-in");
	const avatarPreview = element("div", "s-preview-av", initial);
	const previewMeta = element("div", "s-preview-meta");
	const colourPreview = element("div", "s-preview-name", self?.name ?? "Your name");
	const bioPreview = element("div", "s-preview-bio");
	previewMeta.append(colourPreview, bioPreview);
	previewIn.append(avatarPreview, previewMeta);
	preview.append(previewBanner, previewIn);

	// Display name.
	const nameInput = element("input", "s-inp");
	nameInput.type = "text";
	nameInput.value = self?.name ?? "";
	nameInput.maxLength = 256;

	// Avatar.
	const avatarInput = element("input");
	avatarInput.type = "file";
	avatarInput.accept = "image/*";
	let avatarFile = null;
	let avatarPreviewUrl = null;

	// Banner.
	const bannerInput = element("input");
	bannerInput.type = "file";
	bannerInput.accept = "image/*";
	let bannerFile = null;
	let bannerPreviewUrl = null;
	let bannerRemoved = false;
	let bannerUrl = null;
	let avatarUrl = null;

	const renderAvatar = () => {
		const url = avatarPreviewUrl ?? avatarUrl;
		if (url) {
			avatarPreview.style.backgroundImage = `url("${url}")`;
			avatarPreview.textContent = "";
		} else {
			avatarPreview.style.backgroundImage = "";
			avatarPreview.textContent = (nameInput.value.trim() || self?.name || localpart || "?").trim()[0]?.toUpperCase() ?? "?";
		}
	};

	const renderBanner = () => {
		const url = bannerPreviewUrl ?? (bannerRemoved ? null : bannerUrl);
		if (url) {
			previewBanner.style.background = "#000";
			previewBanner.style.backgroundImage = `url("${url}")`;
			previewBanner.style.backgroundSize = "cover";
			previewBanner.style.backgroundPosition = "center";
		} else {
			previewBanner.style.backgroundImage = `linear-gradient(100deg, ${gradientFrom.value}, ${gradientTo.value})`;
			previewBanner.style.backgroundSize = "";
			previewBanner.style.backgroundPosition = "";
		}
	};

	avatarInput.addEventListener("change", () => {
		if (avatarPreviewUrl) URL.revokeObjectURL(avatarPreviewUrl);
		avatarPreviewUrl = null;
		avatarFile = avatarInput.files?.[0] ?? null;
		if (avatarFile) {
			avatarPreviewUrl = URL.createObjectURL(avatarFile);
		}
		renderAvatar();
	});

	bannerInput.addEventListener("change", () => {
		if (bannerPreviewUrl) URL.revokeObjectURL(bannerPreviewUrl);
		bannerPreviewUrl = null;
		bannerFile = bannerInput.files?.[0] ?? null;
		bannerRemoved = false;
		if (bannerFile) {
			bannerPreviewUrl = URL.createObjectURL(bannerFile);
		}
		renderBanner();
	});

	const removeBanner = element("button", "button s-remove-banner", "Remove banner");
	removeBanner.type = "button";
	removeBanner.addEventListener("click", () => {
		if (bannerPreviewUrl) URL.revokeObjectURL(bannerPreviewUrl);
		bannerPreviewUrl = null;
		bannerFile = null;
		bannerUrl = null;
		bannerInput.value = "";
		bannerRemoved = true;
		renderBanner();
	});

	// Name colour.
	const useColour = element("input", "toggle-sw");
	useColour.type = "checkbox";
	useColour.checked = record.nameColour !== null;
	useColour.setAttribute("aria-label", "Use a custom name colour");
	const colourInput = element("input", "swatch settings-colour-input");
	colourInput.type = "color";
	colourInput.value = record.nameColour ?? "#7dd3fc";
	const colourHex = element("span", "mono s-hex", colourInput.value);

	// Gradient (two profile colours).
	const useGradient = element("input", "toggle-sw");
	useGradient.type = "checkbox";
	useGradient.checked = record.gradient !== null;
	useGradient.setAttribute("aria-label", "Use a profile gradient");
	const gradientFrom = element("input", "swatch settings-colour-input");
	gradientFrom.type = "color";
	gradientFrom.value = record.gradient?.[0] ?? "#1e3a5f";
	const gradientTo = element("input", "swatch settings-colour-input");
	gradientTo.type = "color";
	gradientTo.value = record.gradient?.[1] ?? "#115e59";

	const syncName = () => {
		const name = nameInput.value.trim() || self?.name || "Your name";
		colourPreview.textContent = name;
		colourPreview.style.color = useColour.checked ? colourInput.value : "";
		colourHex.textContent = colourInput.value;
		renderAvatar();
	};
	const syncBio = () => {
		const bio = bioInput.value.trim();
		bioPreview.textContent = bio || (localpart ? `@${localpart}` : "FLow user");
	};
	nameInput.addEventListener("input", syncName);
	colourInput.addEventListener("input", syncName);
	useColour.addEventListener("change", syncName);
	gradientFrom.addEventListener("input", renderBanner);
	gradientTo.addEventListener("input", renderBanner);
	useGradient.addEventListener("change", renderBanner);

	const colourRow = element("div", "s-row");
	colourRow.append(colourInput, colourHex, useColour);

	const gradientRow = element("div", "s-row");
	gradientRow.append(gradientFrom, gradientTo, useGradient);

	// Bio.
	const bioInput = element("textarea", "s-inp");
	bioInput.rows = 2;
	bioInput.maxLength = 160;
	bioInput.value = record.bio;
	bioInput.placeholder = "Short bio shown on your profile";
	const bioCount = element("span", "s-count mono", `${bioInput.value.length}/160`);
	bioInput.addEventListener("input", () => { bioCount.textContent = `${bioInput.value.length}/160`; syncBio(); });
	const bioField = sfield("Short bio", bioInput);
	bioField.append(bioCount);

	// Website.
	const websiteInput = element("input", "s-inp");
	websiteInput.type = "url";
	websiteInput.placeholder = "https://your-website.example";
	websiteInput.value = record.website ?? "";

	// About.
	const aboutInput = element("textarea", "s-inp");
	aboutInput.rows = 4;
	aboutInput.maxLength = 2000;
	aboutInput.value = record.about;
	aboutInput.placeholder = "Markdown subset: paragraphs, lists, **bold**, *italic*, `code`, links";

	// Public page.
	const publicToggle = element("input", "toggle-sw");
	publicToggle.type = "checkbox";
	publicToggle.checked = record.publicPage;
	const publicRow = element("div", "s-row s-toggle-row");
	publicRow.append(element("span", null, "Public page (anyone with the link can view it)"), publicToggle);

	save.addEventListener("click", async () => {
		status.textContent = "Saving…";
		save.disabled = true;
		const done = [];
		const failed = [];
		try {
			if (!client) throw new Error("Not connected");

			const website = websiteInput.value.trim();
			if (website !== "" && !/^https?:\/\//i.test(website)) throw new Error("Website must start with http:// or https://");

			// Standard Matrix profile first, on its own: it must not
			// fail just because the FLow profile endpoint is absent.
			try {
				let avatarMxc = currentAvatarMxc;
				if (avatarFile) {
					({ content_uri: avatarMxc } = await client.uploadContent(avatarFile));
					avatarFile = null;
					avatarInput.value = "";
				}

				const displayName = nameInput.value.trim();
				if (displayName && displayName !== self?.name) {
					await client.setDisplayName?.(displayName);
					done.push("display name");
				}
				if (avatarMxc !== currentAvatarMxc && avatarMxc) {
					await client.setAvatarUrl?.(avatarMxc);
					done.push("avatar");
				}
				currentAvatarMxc = avatarMxc;
			} catch (error) {
				failed.push(`Matrix profile: ${error?.message ?? error}`);
			}

			if (flowRecord) try {
				let bannerMxc = bannerRemoved ? null : currentBannerMxc;
				if (bannerFile) {
					({ content_uri: bannerMxc } = await client.uploadContent(bannerFile));
					bannerFile = null;
					bannerInput.value = "";
				}

				await saveFlowProfile(client, {
					nameColour: useColour.checked ? colourInput.value : null,
					gradient: useGradient.checked ? [gradientFrom.value, gradientTo.value] : null,
					bannerMxc,
					bio: bioInput.value,
					website: website || null,
					about: aboutInput.value,
					publicPage: publicToggle.checked
				});
				currentBannerMxc = bannerMxc;
				bannerRemoved = false;
				done.push("FLow profile");
			} catch (error) {
				failed.push(`FLow profile: ${error?.message ?? error}`);
			}

			status.textContent = failed.length === 0
				? "Saved."
				: `${done.length > 0 ? `Saved (${done.join(", ")}). ` : ""}Not saved: ${failed.join(" • ")}`;
		} catch (error) {
			status.textContent = `Could not save: ${error?.message ?? error}`;
		} finally {
			save.disabled = false;
		}
	});

	const colourField = element("div", "s-field");
	colourField.append(element("label", null, "Name colour"), colourRow);
	const gradientField = element("div", "s-field");
	gradientField.append(element("label", null, "Profile gradient"), gradientRow);

	const bannerRow = element("div", "s-row s-file-row");
	bannerRow.append(bannerInput, removeBanner);

	const avatarField = sfield("Avatar", avatarInput);
	const bannerField = sfield("Banner", bannerRow);

	const flowFields = [colourField, gradientField, bannerField, bioField, sfield("Website (quick link)", websiteInput), sfield("About me", aboutInput), publicRow];
	section.append(preview, sfield("Display name", nameInput), avatarField);
	if (flowRecord) {
		section.append(...flowFields, element("p", "media-cache-note", "Your public page shows your banner, avatar, name colour, bio and About, with your status icon. Detailed presence is not shown."));
	} else {
		previewBanner.hidden = true;
		section.append(element("p", "media-cache-note", "The extended FLow profile (banner, colours, bio, public page) is not available on this server yet."));
	}

	renderBanner();
	syncBio();
	syncName();
	save.disabled = !client;

	void Promise.all([
		loadMediaUrl(client, currentAvatarMxc, 96, 96),
		loadMediaUrl(client, currentBannerMxc, 640, 170)
	]).then(([avatar, banner]) => {
		avatarUrl = avatar;
		bannerUrl = banner;
		renderBanner();
		renderAvatar();
	});

	return section;
};

export const openSettings = (cache, { client, onLogout, initialTab = "profile" } = {}) => {
	if (typeof document === "undefined") return null;

	const dialog = element("dialog", "media-cache-dialog settings-dialog");

	const top = element("div", "settings-top");
	top.append(element("h4", null, "Settings"));
	const closeIcon = element("button", "hicon-btn");
	closeIcon.type = "button";
	closeIcon.setAttribute("aria-label", "Close");
	closeIcon.innerHTML = CLOSE_ICON;
	closeIcon.addEventListener("click", () => dialog.close());
	top.append(closeIcon);
	dialog.append(top);

	const tabs = element("div", "settings-tabs");
	tabs.setAttribute("role", "tablist");
	const tabButtons = new Map();
	const panels = new Map();
	for (const [id, label] of [["profile", "Profile"], ["devices", "Devices"], ["storage", "Storage"]]) {
		const button = element("button", "stab settings-tab", label);
		button.type = "button";
		button.id = `settings-tab-${id}`;
		button.dataset.tab = id;
		button.setAttribute("role", "tab");
		button.setAttribute("aria-controls", `settings-panel-${id}`);
		button.addEventListener("click", () => selectTab(id));
		tabButtons.set(id, button);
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
	const footActions = element("div", "s-row s-foot-actions");
	const cancel = element("button", "button s-btn", "Cancel");
	cancel.type = "button";
	cancel.addEventListener("click", () => dialog.close());
	footActions.append(cancel, save);
	foot.append(status, footActions);
	dialog.append(foot);

	const selectTab = (id) => {
		for (const [tabId, button] of tabButtons) {
			button.classList.toggle("active", tabId === id);
			button.classList.toggle("selected", tabId === id);
			button.setAttribute("aria-selected", String(tabId === id));
		}
		for (const [tabId, panel] of panels) panel.hidden = tabId !== id;
		save.hidden = id !== "profile";
	};
	selectTab(panels.has(initialTab) ? initialTab : "profile");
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
	void load("storage", () => storageSettingsSection(cache, { onLogout }));

	return dialog;
};
