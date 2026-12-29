import { $, $$, account, csrfHeaders, errorText, handle, initials, showError, state } from "./account-state.js";
import { apiFetch } from "../id/api.js";
import { renderPublicProfileCard } from "../../web/shared/public-profile.js";
import { configuration } from "../../web/shared/configuration.js";

let profile_saved_timer = null;
let public_busy = false;

const previewCardHtml = () => renderPublicProfileCard({
	handle: handle(),
	displayName: $("[data-profile-name]")?.value.trim() || account()?.displayName,
	bio: $("[data-profile-bio]")?.value.trim() || account()?.bio || ""
}, { arrowSymbol: "i-arrow-right", serverName: state.matrix_server_name });

const syncProfilePreview = () => {
	const acc = account();
	if (!acc) return;
	const name = $("[data-profile-name]")?.value.trim() || "Your name";
	const bio = $("[data-profile-bio]")?.value ?? "";
	$$("[data-profile-name-out]").forEach((node) => { node.textContent = name; });
	$$("[data-profile-bio-out]").forEach((node) => { node.textContent = bio.trim() || "No bio yet."; });
	$$("[data-profile-handle-out]").forEach((node) => { node.textContent = `@${acc.handle}`; });
	$$("[data-profile-avatar]").forEach((node) => { node.textContent = name.charAt(0).toUpperCase() || "?"; });
	const count = $("[data-bio-count]");
	if (count) count.textContent = String(bio.length);
	const card = $("[data-preview-card]");
	if (card) card.innerHTML = previewCardHtml();
	const save = $("[data-profile-save]");
	if (save) {
		const dirty = $("[data-profile-name]")?.value.trim() !== acc.displayName || $("[data-profile-bio]")?.value.trim() !== acc.bio;
		save.disabled = !dirty;
	}
};

const syncIdentityLabels = () => {
	const acc = account();
	if (!acc) return;
	const initial = initials();
	$$("[data-user-avatar]").forEach((node) => { node.textContent = initial; });
	$$("[data-profile-avatar]").forEach((node) => { node.textContent = initial; });
	$$("[data-user-handle]").forEach((node) => { node.textContent = `@${acc.handle}`; });
	$$("[data-profile-handle-locked]").forEach((node) => { node.textContent = `@${acc.handle}`; });
	const public_url = `${new URL(configuration.webUrl).host}/user/${acc.handle}`;
	$$("[data-public-url], [data-public-url-2]").forEach((node) => { node.textContent = public_url; });
	const open = $("[data-public-open]");
	if (open) open.href = `${configuration.webUrl}/user/${encodeURIComponent(acc.handle ?? "")}`;
	const toggle = $("[data-public-toggle]");
	if (toggle) toggle.checked = acc.publicEnabled;
	const label = $("[data-public-label]");
	if (label) label.textContent = acc.publicEnabled ? "On" : "Off";
	const preview = $("[data-public-preview]");
	if (preview) preview.classList.toggle("is-off", !acc.publicEnabled);
};

export const fillProfileForm = () => {
	const acc = account();
	if (!acc) return;
	const name_input = $("[data-profile-name]");
	const bio_input = $("[data-profile-bio]");
	if (name_input) name_input.value = acc.displayName;
	if (bio_input) bio_input.value = acc.bio;
	syncIdentityLabels();
	syncProfilePreview();
};

const saveProfile = async () => {
	const acc = account();
	if (!acc) return;
	const name_input = $("[data-profile-name]");
	const bio_input = $("[data-profile-bio]");
	const button = $("[data-profile-save]");
	const display_name = name_input.value.trim();
	const bio = bio_input.value.trim();
	if (!display_name) {
		showError("[data-profile-error]", "Display name cannot be empty.");
		return;
	}
	showError("[data-profile-error]", "");
	button.disabled = true;
	const original = button.textContent;
	button.textContent = "Saving…";
	try {
		const result = await apiFetch("/api/v1/me/profile", {
			method: "PATCH",
			headers: csrfHeaders(),
			body: { displayName: display_name, bio }
		});
		state.overview.account = result.account;
		fillProfileForm();
		button.textContent = "Saved";
		if (profile_saved_timer) clearTimeout(profile_saved_timer);
		profile_saved_timer = setTimeout(() => {
			button.textContent = original;
			syncProfilePreview();
		}, 1400);
	} catch (error) {
		button.disabled = false;
		button.textContent = original;
		showError("[data-profile-error]", errorText(error));
	}
};

/* ---------- Public page ---------- */

const syncPublicToggle = async () => {
	if (public_busy) return;
	const acc = account();
	if (!acc) return;
	const toggle = $("[data-public-toggle]");
	const next = Boolean(toggle.checked);
	public_busy = true;
	showError("[data-public-error]", "");
	try {
		const result = await apiFetch("/api/v1/me/profile", {
			method: "PATCH",
			headers: csrfHeaders(),
			body: { publicEnabled: next }
		});
		state.overview.account = result.account;
		syncIdentityLabels();
	} catch (error) {
		toggle.checked = !next;
		showError("[data-public-error]", errorText(error));
	} finally {
		public_busy = false;
	}
};

export const bindAccountProfile = () => {
	$("[data-profile-name]")?.addEventListener("input", syncProfilePreview);
	$("[data-profile-bio]")?.addEventListener("input", syncProfilePreview);
	$("[data-profile-save]")?.addEventListener("click", () => void saveProfile());
	$("[data-public-toggle]")?.addEventListener("change", () => void syncPublicToggle());
};
