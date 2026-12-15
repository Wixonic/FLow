// Tabbed Settings dialog: Profile (FLow profile record) and
// Storage (media cache, see media-cache-ui.js).

import { showDialog, storageSettingsSection } from "./media-cache-ui.js";
import { emptyFlowProfile, fetchOwnFlowProfile, saveFlowProfile } from "./flow-profile.js";
import { store } from "../matrix/store.js";

const element = (tag, className, text) => {
	const node = document.createElement(tag);
	if (className) node.classList.add(...className.split(" "));
	if (text !== undefined) node.textContent = text;
	return node;
};

const mxcHttp = (client, mxc, width, height) => {
	if (!mxc || !client?.mxcUrlToHttp) return null;
	try {
		return client.mxcUrlToHttp(mxc, width, height, "crop", false, false, true);
	} catch {
		return null;
	}
};

const buildProfileSection = async (client) => {
	const section = element("div", "settings-profile");
	const userId = client?.getUserId?.() ?? store.selfId ?? "";
	const self = store.getUserView(null, userId);
	const record = client ? await fetchOwnFlowProfile(client) : emptyFlowProfile();
	const status = element("p", "media-cache-note settings-status");

	let currentAvatarMxc = self?.avatarUrl ?? null;
	let currentBannerMxc = record.bannerMxc;

	let fieldCounter = 0;
	const field = (labelText, control) => {
		const wrapper = element("div", "settings-field");
		const label = element("label", null, labelText);
		// Associate label and control so clicking the label focuses
		// (or opens) the field.
		if (control.id === undefined || control.id === "") control.id = `settings-field-${++fieldCounter}`;
		label.htmlFor = control.id;
		wrapper.append(label, control);
		return wrapper;
	};

	// Display name + avatar (standard Matrix profile).
	const nameInput = element("input");
	nameInput.type = "text";
	nameInput.value = self?.name ?? "";
	nameInput.maxLength = 256;

	const avatarPreview = element("img", "settings-avatar-preview");
	const avatarUrl = mxcHttp(client, currentAvatarMxc, 96, 96);
	if (avatarUrl) avatarPreview.src = avatarUrl;
	else avatarPreview.alt = "";
	const avatarInput = element("input");
	avatarInput.type = "file";
	avatarInput.accept = "image/*";
	let avatarFile = null;
	avatarInput.addEventListener("change", () => {
		avatarFile = avatarInput.files?.[0] ?? null;
		if (avatarFile) avatarPreview.src = URL.createObjectURL(avatarFile);
	});

	// Name colour.
	const useColour = element("input");
	useColour.type = "checkbox";
	useColour.checked = record.nameColour !== null;
	const colourInput = element("input", "settings-colour-input");
	colourInput.type = "color";
	colourInput.value = record.nameColour ?? "#7dd3fc";
	const colourPreview = element("span", "settings-name-preview", self?.name ?? "Your name");
	const syncColourPreview = () => { colourPreview.style.color = useColour.checked ? colourInput.value : ""; };
	colourInput.addEventListener("input", syncColourPreview);
	nameInput.addEventListener("input", () => { colourPreview.textContent = nameInput.value.trim() || "Your name"; });
	useColour.addEventListener("change", syncColourPreview);
	syncColourPreview();
	const colourRow = element("div", "settings-row");
	colourRow.append(useColour, colourInput, colourPreview);

	// Gradient (two profile colours).
	const useGradient = element("input");
	useGradient.type = "checkbox";
	useGradient.checked = record.gradient !== null;
	const gradientFrom = element("input", "settings-colour-input");
	gradientFrom.type = "color";
	gradientFrom.value = record.gradient?.[0] ?? "#1e3a5f";
	const gradientTo = element("input", "settings-colour-input");
	gradientTo.type = "color";
	gradientTo.value = record.gradient?.[1] ?? "#115e59";
	const gradientPreview = element("div", "settings-gradient-preview");
	const syncGradient = () => {
		gradientPreview.style.background = useGradient.checked
			? `linear-gradient(100deg, ${gradientFrom.value}, ${gradientTo.value})`
			: "";
	};
	gradientFrom.addEventListener("input", syncGradient);
	gradientTo.addEventListener("input", syncGradient);
	useGradient.addEventListener("change", syncGradient);
	syncGradient();
	const gradientRow = element("div", "settings-row");
	gradientRow.append(useGradient, gradientFrom, gradientTo, gradientPreview);

	// Banner.
	const bannerPreview = element("img", "settings-banner-preview");
	const bannerHttp = mxcHttp(client, currentBannerMxc, 640, 170);
	if (bannerHttp) bannerPreview.src = bannerHttp;
	const bannerInput = element("input");
	bannerInput.type = "file";
	bannerInput.accept = "image/*";
	let bannerFile = null;
	let bannerRemoved = false;
	bannerInput.addEventListener("change", () => {
		bannerFile = bannerInput.files?.[0] ?? null;
		bannerRemoved = false;
		if (bannerFile) bannerPreview.src = URL.createObjectURL(bannerFile);
	});
	const removeBanner = element("button", "button", "Remove banner");
	removeBanner.type = "button";
	removeBanner.addEventListener("click", () => {
		bannerFile = null;
		bannerInput.value = "";
		bannerRemoved = true;
		bannerPreview.removeAttribute("src");
	});

	const bioInput = element("textarea");
	bioInput.rows = 2;
	bioInput.maxLength = 160;
	bioInput.value = record.bio;
	const bioCount = element("span", "settings-count", `${bioInput.value.length}/160`);
	bioInput.addEventListener("input", () => { bioCount.textContent = `${bioInput.value.length}/160`; });

	const websiteInput = element("input");
	websiteInput.type = "url";
	websiteInput.placeholder = "https://your-website.example";
	websiteInput.value = record.website ?? "";

	const aboutInput = element("textarea");
	aboutInput.rows = 4;
	aboutInput.maxLength = 2000;
	aboutInput.value = record.about;

	const publicToggle = element("input");
	publicToggle.type = "checkbox";
	publicToggle.checked = record.publicPage;
	const publicLabel = element("label", null, " Public page (anyone with the link can view it, no account needed)");
	publicLabel.prepend(publicToggle);

	const save = element("button", "button media-cache-primary", "Save profile");
	save.type = "button";
	save.addEventListener("click", async () => {
		status.textContent = "Saving…";
		save.disabled = true;
		const done = [];
		const failed = [];
		try {
			if (!client) throw new Error("Not connected");

			const website = websiteInput.value.trim();
			if (website !== "" && !/^https?:\/\//i.test(website)) throw new Error("Website must start with https://");

			// Standard Matrix profile first, on its own: it must not
			// fail just because the FLow profile endpoint is absent.
			try {
				let avatarMxc = currentAvatarMxc;
				if (avatarFile) ({ content_uri: avatarMxc } = await client.uploadContent(avatarFile));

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

			// FLow profile record (custom endpoint, may not exist yet).
			try {
				let bannerMxc = bannerRemoved ? null : currentBannerMxc;
				if (bannerFile) ({ content_uri: bannerMxc } = await client.uploadContent(bannerFile));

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

	section.append(
		field("Display name", nameInput),
		field("Avatar", avatarInput),
		avatarPreview,
		element("div", "settings-field-label", "Name colour"),
		colourRow,
		element("div", "settings-field-label", "Profile gradient (popover and public page)"),
		gradientRow,
		field("Banner", bannerInput),
		bannerPreview,
		removeBanner,
		field("Short bio (160 characters)", bioInput),
		bioCount,
		field("Website (quick link)", websiteInput),
		field("About me (Markdown subset: paragraphs, lists, **bold**, *italic*, `code`, links)", aboutInput),
		publicLabel,
		element("p", "media-cache-note", "Your public page shows your banner, avatar, name colour, bio and About, with your status dot. Detailed presence is not shown."),
		save,
		status
	);
	return section;
};

export const openSettings = async (cache, { client, onLogout, initialTab = "profile" } = {}) => {
	if (typeof document === "undefined") return null;

	const dialog = element("dialog", "media-cache-dialog settings-dialog");
	dialog.append(element("h2", null, "Settings"));

	const tabs = element("div", "settings-tabs");
	const tabButtons = new Map();
	const panels = new Map();
	for (const [id, label] of [["profile", "Profile"], ["storage", "Storage"]]) {
		const button = element("button", "settings-tab", label);
		button.type = "button";
		button.dataset.tab = id;
		button.addEventListener("click", () => selectTab(id));
		tabButtons.set(id, button);
		tabs.append(button);
		panels.set(id, element("div", "settings-tab-panel"));
	}
	const selectTab = (id) => {
		for (const [tabId, button] of tabButtons) {
			button.classList.toggle("selected", tabId === id);
			button.setAttribute("aria-selected", String(tabId === id));
		}
		for (const [tabId, panel] of panels) panel.hidden = tabId !== id;
	};
	dialog.append(tabs);

	panels.get("profile").append(await buildProfileSection(client));
	dialog.append(panels.get("profile"));
	panels.get("storage").append(await storageSettingsSection(cache, { onLogout }));
	dialog.append(panels.get("storage"));

	const close = element("button", "button media-cache-primary", "Close");
	close.addEventListener("click", () => dialog.close());
	dialog.append(close);

	selectTab(initialTab === "storage" ? "storage" : "profile");
	showDialog(dialog);
	return dialog;
};
