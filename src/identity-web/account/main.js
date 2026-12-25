import { ApiError, apiFetch, apiUrl, escapeHtml } from "../id/api.js";
import { configuration } from "../../web/shared/configuration.js";
import { renderPublicProfileCard } from "../../web/shared/public-profile.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const state = {
	overview: null,
	csrfToken: "",
	matrixServerName: configuration.serverName,
	methodEdit: null,
	linkStep: 1,
	linkHomeserver: "",
	linkUserId: "",
	profileSavedTimer: null,
	publicBusy: false
};

const csrfHeaders = () => ({ "x-csrf-token": state.csrfToken });

const friendlyErrors = {
	INVALID_INPUT: "Check the information you entered and try again.",
	EMAIL_TAKEN: "This email address is already in use.",
	INVALID_CREDENTIALS: "Current password is incorrect.",
	IDENTITY_TAKEN: "This sign-in method is already linked to another account.",
	LAST_SIGN_IN_METHOD: "Keep at least one way to sign in.",
	MATRIX_ACCOUNT_TAKEN: "This Matrix account is already linked to another FLow ID.",
	MATRIX_LINK_FAILED: "Could not verify ownership with Matrix OpenID.",
	CANNOT_UNLINK_LOCAL: "Your FLow account is created automatically and stays linked.",
	UNAUTHENTICATED: "Sign in to continue.",
	NETWORK_ERROR: "Could not reach FLow ID. Try again."
};

const errorText = (error) => {
	if (error instanceof ApiError) return friendlyErrors[error.code] || error.message || "Something went wrong.";
	return error?.message || "Something went wrong.";
};

const showError = (selector, message) => {
	const node = $(selector);
	if (!node) return;
	node.textContent = message;
	node.hidden = !message;
};

const account = () => state.overview?.account;
const handle = () => account()?.handle ?? "";

const initials = () => {
	const name = account()?.displayName || handle() || "?";
	return name.trim().charAt(0).toUpperCase() || "?";
};

const methodLabel = (method) => ({
	email: "Email",
	password: "Password",
	github: "GitHub",
	discord: "Discord"
})[method] ?? method;

const relativeTime = (timestamp) => {
	const diff = Math.max(0, Date.now() - timestamp);
	const minutes = Math.floor(diff / 60_000);
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
	const days = Math.floor(hours / 24);
	if (days < 30) return `${days} day${days === 1 ? "" : "s"} ago`;
	return new Date(timestamp).toISOString().slice(0, 10);
};

/* ---------- Preview / profile ---------- */

const previewCardHtml = () => renderPublicProfileCard({
	handle: handle(),
	displayName: $("[data-profile-name]")?.value.trim() || account()?.displayName,
	bio: $("[data-profile-bio]")?.value.trim() || account()?.bio || ""
}, { arrowSymbol: "i-arrow-right", serverName: state.matrixServerName });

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
	const publicUrl = `${new URL(configuration.webUrl).host}/user/${acc.handle}`;
	$$("[data-public-url], [data-public-url-2]").forEach((node) => { node.textContent = publicUrl; });
	const open = $("[data-public-open]");
	if (open) open.href = `${configuration.webUrl}/user/${encodeURIComponent(acc.handle ?? "")}`;
	const toggle = $("[data-public-toggle]");
	if (toggle) toggle.checked = acc.publicEnabled;
	const label = $("[data-public-label]");
	if (label) label.textContent = acc.publicEnabled ? "On" : "Off";
	const preview = $("[data-public-preview]");
	if (preview) preview.classList.toggle("is-off", !acc.publicEnabled);
};

const fillProfileForm = () => {
	const acc = account();
	if (!acc) return;
	const nameInput = $("[data-profile-name]");
	const bioInput = $("[data-profile-bio]");
	if (nameInput) nameInput.value = acc.displayName;
	if (bioInput) bioInput.value = acc.bio;
	syncIdentityLabels();
	syncProfilePreview();
};

const saveProfile = async () => {
	const acc = account();
	if (!acc) return;
	const nameInput = $("[data-profile-name]");
	const bioInput = $("[data-profile-bio]");
	const button = $("[data-profile-save]");
	const displayName = nameInput.value.trim();
	const bio = bioInput.value.trim();
	if (!displayName) {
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
			body: { displayName, bio }
		});
		state.overview.account = result.account;
		fillProfileForm();
		button.textContent = "Saved";
		if (state.profileSavedTimer) clearTimeout(state.profileSavedTimer);
		state.profileSavedTimer = setTimeout(() => {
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
	if (state.publicBusy) return;
	const acc = account();
	if (!acc) return;
	const toggle = $("[data-public-toggle]");
	const next = Boolean(toggle.checked);
	state.publicBusy = true;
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
		state.publicBusy = false;
	}
};

/* ---------- Matrix accounts ---------- */

const renderMatrixAccounts = () => {
	const container = $("[data-matrix-list]");
	if (!container || !state.overview) return;
	const acc = account();
	const localId = acc?.handle ? `@${acc.handle}:${state.matrixServerName}` : "";
	const rows = (state.overview.matrixAccounts ?? []).map((entry) => {
		const isLocal = entry.homeserver === state.matrixServerName && entry.userId === localId;
		const badge = isLocal ? "F" : entry.homeserver.charAt(0).toUpperCase();
		return `<div class="acc2-row">
			<span class="acc2-ava"><span class="av av-me">${escapeHtml(initials())}</span><span class="hs-badge${isLocal ? " flow" : ""}">${escapeHtml(badge)}</span></span>
			<div class="acc2-rowmain">
				<div class="acc2-rowtitle">${isLocal ? "FLow" : escapeHtml(entry.homeserver)} ${isLocal ? '<span class="mono-tag solid">Default</span>' : ""}</div>
				<div class="acc2-rowsub">${escapeHtml(entry.userId)}</div>
			</div>
			${isLocal ? '<span class="mono-tag">Auto</span>' : `<button type="button" class="btn xs quiet" data-unlink-matrix data-homeserver="${escapeHtml(entry.homeserver)}" data-user="${escapeHtml(entry.userId)}">Unlink</button>`}
		</div>`;
	}).join("");
	container.innerHTML = rows || '<div class="acc2-row"><div class="acc2-rowmain"><div class="acc2-rowsub">No Matrix accounts yet.</div></div></div>';

	$$("[data-unlink-matrix]", container).forEach((button) => {
		button.addEventListener("click", async () => {
			showError("[data-matrix-error]", "");
			button.disabled = true;
			try {
				await apiFetch("/api/v1/me/matrix-accounts", {
					method: "DELETE",
					headers: csrfHeaders(),
					body: { homeserver: button.dataset.homeserver, userId: button.dataset.user }
				});
				state.overview.matrixAccounts = state.overview.matrixAccounts.filter((entry) => !(entry.homeserver === button.dataset.homeserver && entry.userId === button.dataset.user));
				renderMatrixAccounts();
			} catch (error) {
				button.disabled = false;
				showError("[data-matrix-error]", errorText(error));
			}
		});
	});
};

const renderLinkedAccountsCompact = () => {
	const container = $("[data-link-linked]");
	if (!container || !state.overview) return;
	const acc = account();
	const localId = acc?.handle ? `@${acc.handle}:${state.matrixServerName}` : "";
	container.innerHTML = (state.overview.matrixAccounts ?? []).map((entry) => {
		const isLocal = entry.homeserver === state.matrixServerName && entry.userId === localId;
		return `<div class="link-row">
			<span class="hs-glyph${isLocal ? " flow" : ""}">${isLocal ? "F" : escapeHtml(entry.homeserver.charAt(0).toUpperCase())}</span>
			<span class="info"><b>${isLocal ? "FLow — " : ""}${escapeHtml(entry.homeserver)}</b><span>${escapeHtml(entry.userId)}</span></span>
			<span class="mono-tag">Linked</span>
		</div>`;
	}).join("");
};

/* ---------- Sign-in methods ---------- */

const renderMethods = () => {
	const container = $("[data-methods-list]");
	if (!container || !state.overview) return;
	const acc = account();
	const sourceLabel = acc.emailSource === "github" ? "GitHub" : acc.emailSource === "discord" ? "Discord" : "Email";
	const providers = [
		{ id: "github", label: "GitHub" },
		{ id: "discord", label: "Discord" }
	];
	const identityFor = (provider) => state.overview.identities.find((identity) => identity.provider === provider);

	let html = `<div class="acc2-row">
		<span class="acc2-icon"><svg class="ic" aria-hidden="true"><use href="#i-envelope-simple"/></svg></span>
		<div class="acc2-rowmain">
			<div class="acc2-rowtitle">${escapeHtml(acc.email)}</div>
			<div class="acc2-rowsub">Verified via ${sourceLabel}</div>
		</div>
		<button type="button" class="btn xs quiet" data-method-email>Change</button>
	</div>`;
	if (state.methodEdit?.type === "email") {
		html += `<form class="acc2-inline" id="email-change-form">
			${acc.hasPassword ? '<input class="inp" type="password" name="currentPassword" placeholder="Current password" autocomplete="current-password" />' : ""}
			<div class="acc2-inline-row">
				<input class="inp" type="email" name="email" placeholder="new@example.com" autocomplete="email" value="${escapeHtml(state.methodEdit.value ?? "")}" />
				<button type="submit" class="btn xs">Send link</button>
				<button type="button" class="btn xs quiet" data-method-cancel>Cancel</button>
			</div>
			<div class="hint" data-inline-hint></div>
		</form>`;
	}

	html += `<div class="acc2-row">
		<span class="acc2-icon"><svg class="ic" aria-hidden="true"><use href="#i-password"/></svg></span>
		<div class="acc2-rowmain">
			<div class="acc2-rowtitle">Password ${acc.hasPassword ? "" : '<span class="mono-tag">Not set</span>'}</div>
		</div>
		<button type="button" class="btn xs${acc.hasPassword ? " quiet" : ""}" data-method-password>${acc.hasPassword ? "Change" : "Add password"}</button>
	</div>`;
	if (state.methodEdit?.type === "password") {
		html += `<form class="acc2-inline" id="password-form">
			${acc.hasPassword ? '<input class="inp" type="password" name="currentPassword" placeholder="Current password" autocomplete="current-password" />' : ""}
			<div class="acc2-inline-row">
				<input class="inp" type="password" name="password" placeholder="New password, 12 characters minimum" autocomplete="new-password" />
				<button type="submit" class="btn xs">Save</button>
				<button type="button" class="btn xs quiet" data-method-cancel>Cancel</button>
			</div>
			<div class="hint" data-inline-hint></div>
		</form>`;
	}

	for (const provider of providers) {
		const identity = identityFor(provider.id);
		html += `<div class="acc2-row">
			<span class="acc2-icon"><svg class="brand-ic" aria-hidden="true"><use href="#b-${provider.id}"/></svg></span>
			<div class="acc2-rowmain">
				<div class="acc2-rowtitle">${provider.label}</div>
				${identity ? `<div class="acc2-rowsub">${escapeHtml(identity.username || "Linked")}</div>` : ""}
			</div>
			${identity
				? `<button type="button" class="btn xs quiet" data-unlink-identity="${provider.id}">Unlink</button>`
				: `<button type="button" class="btn xs" data-link-identity="${provider.id}">Link</button>`}
		</div>`;
	}

	container.innerHTML = html;

	const emailButton = $("[data-method-email]", container);
	emailButton?.addEventListener("click", () => {
		state.methodEdit = { type: "email", value: "" };
		renderMethods();
	});
	$("#email-change-form", container)?.addEventListener("submit", async (event) => {
		event.preventDefault();
		const form = event.currentTarget;
		const hint = $("[data-inline-hint]", form);
		const email = form.email.value.trim();
		if (!email) {
			hint.className = "hint bad";
			hint.textContent = "Enter a valid email address.";
			return;
		}
		const submit = $("button[type=submit]", form);
		submit.disabled = true;
		hint.className = "hint";
		hint.textContent = "Sending…";
		try {
			await apiFetch("/api/v1/me/email", { method: "POST", headers: csrfHeaders(), body: { email, ...(acc.hasPassword ? { currentPassword: form.currentPassword?.value ?? "" } : {}) } });
			form.email.value = "";
			hint.className = "hint ok";
			hint.textContent = `Confirmation link sent to ${email}.`;
			submit.disabled = false;
		} catch (error) {
			submit.disabled = false;
			hint.className = "hint bad";
			hint.textContent = errorText(error);
		}
	});

	$("[data-method-password]", container)?.addEventListener("click", () => {
		state.methodEdit = { type: "password" };
		renderMethods();
	});
	$("#password-form", container)?.addEventListener("submit", async (event) => {
		event.preventDefault();
		const form = event.currentTarget;
		const hint = $("[data-inline-hint]", form);
		const password = form.password.value;
		if (!password) {
			hint.className = "hint bad";
			hint.textContent = "Enter a new password.";
			return;
		}
		const submit = $("button[type=submit]", form);
		submit.disabled = true;
		hint.className = "hint";
		hint.textContent = "Saving…";
		try {
			const result = await apiFetch("/api/v1/me/password", {
				method: "POST",
				headers: csrfHeaders(),
				body: {
					...(acc.hasPassword ? { currentPassword: form.currentPassword?.value ?? "" } : {}),
					password
				}
			});
			state.overview.account = result.account;
			state.methodEdit = null;
			renderMethods();
		} catch (error) {
			submit.disabled = false;
			hint.className = "hint bad";
			hint.textContent = errorText(error);
		}
	});

	$$("[data-method-cancel]", container).forEach((button) => {
		button.addEventListener("click", () => {
			state.methodEdit = null;
			renderMethods();
		});
	});

	$$("[data-link-identity]", container).forEach((button) => {
		button.addEventListener("click", () => {
			showError("[data-methods-error]", "");
			const url = new URL(apiUrl(`/api/v1/oauth/${button.dataset.linkIdentity}/start`));
			url.searchParams.set("link", "1");
			url.searchParams.set("returnTo", location.href);
			location.href = url.toString();
		});
	});

	$$("[data-unlink-identity]", container).forEach((button) => {
		button.addEventListener("click", async () => {
			showError("[data-methods-error]", "");
			button.disabled = true;
			try {
				await apiFetch(`/api/v1/me/identities/${encodeURIComponent(button.dataset.unlinkIdentity)}`, {
					method: "DELETE",
					headers: csrfHeaders()
				});
				state.overview.identities = state.overview.identities.filter((identity) => identity.provider !== button.dataset.unlinkIdentity);
				renderMethods();
			} catch (error) {
				button.disabled = false;
				showError("[data-methods-error]", errorText(error));
			}
		});
	});
};

/* ---------- Sessions ---------- */

const renderSessions = () => {
	const container = $("[data-sessions-list]");
	if (!container || !state.overview) return;
	container.innerHTML = (state.overview.sessions ?? []).map((session) => {
		const title = session.current ? "This device" : session.device;
		const sub = session.current
			? `${session.device} · ${methodLabel(session.authMethod)} · now`
			: `${methodLabel(session.authMethod)} · ${relativeTime(session.createdAt)}`;
		return `<div class="acc2-row${session.current ? " is-current" : ""}">
			<div class="acc2-rowmain">
				<div class="acc2-rowtitle">${escapeHtml(title)}</div>
				<div class="acc2-rowsub">${escapeHtml(sub)}</div>
			</div>
			${session.current ? "" : `<button type="button" class="btn xs quiet" data-revoke-session="${escapeHtml(session.id)}">Revoke</button>`}
		</div>`;
	}).join("");

	$$("[data-revoke-session]", container).forEach((button) => {
		button.addEventListener("click", async () => {
			showError("[data-sessions-error]", "");
			button.disabled = true;
			try {
				await apiFetch(`/api/v1/me/sessions/${encodeURIComponent(button.dataset.revokeSession)}`, {
					method: "DELETE",
					headers: csrfHeaders()
				});
				state.overview.sessions = state.overview.sessions.filter((session) => session.id !== button.dataset.revokeSession);
				renderSessions();
			} catch (error) {
				button.disabled = false;
				showError("[data-sessions-error]", errorText(error));
			}
		});
	});
};

/* ---------- Add Matrix account modal ---------- */

const linkModal = $("[data-link-modal]");
const linkError = (pane) => $(`[data-link-pane="${pane}"] [data-link-error${pane === 2 ? "-2" : ""}]`);
const clearLinkErrors = () => {
	$$("[data-link-error], [data-link-error-2]").forEach((node) => { node.hidden = true; node.textContent = ""; });
};

const showLinkError = (pane, message) => {
	clearLinkErrors();
	const node = linkError(pane);
	if (node) {
		node.textContent = message;
		node.hidden = false;
	}
};

const setLinkStep = (step) => {
	state.linkStep = step;
	$$("[data-step-dot]", linkModal).forEach((dot) => {
		const value = Number(dot.dataset.stepDot);
		dot.classList.toggle("is-active", value === step);
		dot.classList.toggle("is-done", value < step);
	});
	$$("[data-link-pane]", linkModal).forEach((pane) => {
		pane.classList.toggle("is-active", Number(pane.dataset.linkPane) === step);
	});
	if (step === 2) {
		$$("[data-hs-label]", linkModal).forEach((node) => { node.textContent = state.linkHomeserver; });
	}
};

const openLinkModal = () => {
	if (!linkModal) return;
	clearLinkErrors();
	state.linkStep = 1;
	state.linkHomeserver = "";
	state.linkUserId = "";
	const homeserverInput = $("[data-link-homeserver]", linkModal);
	if (homeserverInput) homeserverInput.value = "";
	const userInput = $("[data-link-user]", linkModal);
	const passwordInput = $("[data-link-password]", linkModal);
	if (userInput) userInput.value = "";
	if (passwordInput) passwordInput.value = "";
	renderLinkedAccountsCompact();
	setLinkStep(1);
	linkModal.classList.add("is-open");
	linkModal.setAttribute("aria-hidden", "false");
	setTimeout(() => homeserverInput?.focus(), 30);
};

const closeLinkModal = () => {
	if (!linkModal) return;
	linkModal.classList.remove("is-open");
	linkModal.setAttribute("aria-hidden", "true");
};

const normalizeHomeserver = (raw) => raw.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
const homeserverValid = (value) => /^(?=.{1,255}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/.test(value);

const resolveMatrixBaseUrl = async (homeserver) => {
	const local = homeserver === "localhost" || homeserver.startsWith("localhost:") || homeserver.startsWith("127.0.0.1");
	const origin = `${local ? "http" : "https"}://${homeserver}`;
	try {
		const response = await fetch(`${origin}/.well-known/matrix/client`, { signal: AbortSignal.timeout(5000) });
		if (response.ok) {
			const data = await response.json();
			const base = data?.["m.homeserver"]?.base_url;
			if (typeof base === "string" && /^https?:\/\//.test(base)) return base.replace(/\/+$/, "");
		}
	} catch {
		// Fall back to the homeserver origin.
	}
	return origin;
};

const linkMatrixAccount = async () => {
	const homeserver = state.linkHomeserver;
	const rawUser = $("[data-link-user]", linkModal)?.value.trim() ?? "";
	const password = $("[data-link-password]", linkModal)?.value ?? "";
	if (!rawUser || !password) {
		showLinkError(2, "Fill in every field.");
		return;
	}
	const userId = rawUser.startsWith("@")
		? rawUser
		: `@${rawUser.replace(/^@/, "").split(":")[0]}:${homeserver}`;
	const verifyButton = $("[data-link-verify]", linkModal);
	const label = verifyButton.textContent;
	verifyButton.disabled = true;
	verifyButton.textContent = "Verifying…";
	clearLinkErrors();

	let baseUrl = "";
	let accessToken = "";
	try {
		baseUrl = await resolveMatrixBaseUrl(homeserver);
		const enteredHost = homeserver.split(":")[0] ?? homeserver;
		const resolvedHost = new URL(baseUrl).hostname;
		if (resolvedHost !== enteredHost && !resolvedHost.endsWith(`.${enteredHost}`)) {
			throw new Error("This homeserver delegates sign-in to an unexpected host.");
		}
		const loginResponse = await fetch(`${baseUrl}/_matrix/client/v3/login`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "m.login.password",
				identifier: { type: "m.id.user", user: userId },
				password,
				initial_device_display_name: "FLow ID"
			})
		});
		const login = await loginResponse.json().catch(() => ({}));
		if (!loginResponse.ok) throw new Error(login.error || login.message || `Sign-in failed (${loginResponse.status}).`);
		accessToken = login.access_token;
		const matrixUserId = typeof login.user_id === "string" ? login.user_id : userId;
		const openidResponse = await fetch(`${baseUrl}/_matrix/client/v3/user/${encodeURIComponent(matrixUserId)}/openid/request_token`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
			body: "{}"
		});
		const openid = await openidResponse.json().catch(() => ({}));
		if (!openidResponse.ok || typeof openid.access_token !== "string") {
			throw new Error(openid.error || openid.message || "Could not get a Matrix OpenID token.");
		}
		// Drop the temporary Matrix session immediately; FLow ID never receives or stores this token.
		await fetch(`${baseUrl}/_matrix/client/v3/logout`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
			body: "{}",
			signal: AbortSignal.timeout(5000)
		}).catch(() => {});
		accessToken = "";

		const result = await apiFetch("/api/v1/me/matrix-accounts", {
			method: "POST",
			headers: csrfHeaders(),
			body: { homeserver, userId: matrixUserId, openidToken: openid.access_token }
		});
		const entry = result.matrixAccount;
		state.overview.matrixAccounts = [
			...(state.overview.matrixAccounts ?? []).filter((existing) => !(existing.homeserver === entry.homeserver && existing.userId === entry.userId)),
			entry
		];
		$$("[data-hs-label]", linkModal).forEach((node) => { node.textContent = entry.homeserver; });
		const mxid = $("[data-linked-mxid]", linkModal);
		if (mxid) mxid.textContent = entry.userId;
		renderMatrixAccounts();
		renderLinkedAccountsCompact();
		setLinkStep(3);
	} catch (error) {
		accessToken = "";
		const message = error instanceof ApiError ? errorText(error) : (error?.message || "Could not link this account.");
		showLinkError(2, message);
	} finally {
		verifyButton.disabled = false;
		verifyButton.textContent = label;
	}
};

/* ---------- Tabs & wiring ---------- */

const setTab = (tab) => {
	$$("[data-account-tab]").forEach((button) => button.classList.toggle("is-active", button.dataset.accountTab === tab));
	$$("[data-account-panel]").forEach((panel) => panel.classList.toggle("is-active", panel.dataset.accountPanel === tab));
};

$$("[data-account-tab]").forEach((button) => {
	button.addEventListener("click", () => {
		setTab(button.dataset.accountTab);
		const url = new URL(location.href);
		url.searchParams.set("tab", button.dataset.accountTab);
		history.replaceState(null, "", url);
	});
});

$("[data-profile-name]")?.addEventListener("input", syncProfilePreview);
$("[data-profile-bio]")?.addEventListener("input", syncProfilePreview);
$("[data-profile-save]")?.addEventListener("click", () => void saveProfile());
$("[data-public-toggle]")?.addEventListener("change", () => void syncPublicToggle());

$("[data-open-add-account]")?.addEventListener("click", openLinkModal);
$$("[data-close-link-modal]", document).forEach((button) => button.addEventListener("click", closeLinkModal));
linkModal?.addEventListener("click", (event) => {
	if (event.target === linkModal) closeLinkModal();
});
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape" && linkModal?.classList.contains("is-open")) closeLinkModal();
});

$("[data-link-next]", linkModal)?.addEventListener("click", () => {
	clearLinkErrors();
	const homeserver = normalizeHomeserver($("[data-link-homeserver]", linkModal)?.value ?? "");
	if (!homeserver || !homeserverValid(homeserver)) {
		showLinkError(1, "Enter a valid homeserver.");
		return;
	}
	if ((state.overview?.matrixAccounts ?? []).some((entry) => entry.homeserver === homeserver)) {
		showLinkError(1, "This homeserver is already linked.");
		return;
	}
	state.linkHomeserver = homeserver;
	const userInput = $("[data-link-user]", linkModal);
	if (userInput) userInput.value = `@${handle()}:${homeserver}`;
	setLinkStep(2);
	setTimeout(() => {
		const passwordInput = $("[data-link-password]", linkModal);
		if (passwordInput && !passwordInput.value) passwordInput.focus();
	}, 30);
});
$$("[data-link-back]", linkModal).forEach((button) => {
	button.addEventListener("click", () => {
		clearLinkErrors();
		setLinkStep(Number(button.dataset.linkBack));
	});
});
$("[data-link-verify]", linkModal)?.addEventListener("click", () => void linkMatrixAccount());
$("[data-link-done]", linkModal)?.addEventListener("click", () => {
	closeLinkModal();
});

$("[data-close-account]")?.addEventListener("click", () => {
	const form = $("[data-close-account-form]");
	if (form) {
		form.hidden = false;
		$("[data-close-account]")?.setAttribute("hidden", "");
		$("input[name=currentPassword]", form)?.focus();
	}
});
$("[data-close-account-cancel]")?.addEventListener("click", () => {
	const form = $("[data-close-account-form]");
	if (form) form.hidden = true;
	$("[data-close-account]")?.removeAttribute("hidden");
});
$("[data-close-account-form]")?.addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = event.currentTarget;
	showError("[data-sessions-error]", "");
	const submit = $("button[type=submit]", form);
	submit.disabled = true;
	try {
		await apiFetch("/api/v1/me/account", {
			method: "DELETE",
			headers: csrfHeaders(),
			body: { currentPassword: form.currentPassword?.value ?? "" }
		});
		location.href = "/id/";
	} catch (error) {
		submit.disabled = false;
		showError("[data-sessions-error]", errorText(error));
	}
});

$("[data-signout-all]")?.addEventListener("click", async () => {
	showError("[data-sessions-error]", "");
	const button = $("[data-signout-all]");
	button.disabled = true;
	try {
		await apiFetch("/api/v1/me/sessions", { method: "DELETE", headers: csrfHeaders() });
		location.href = "/id/";
	} catch (error) {
		button.disabled = false;
		showError("[data-sessions-error]", errorText(error));
	}
});

/* ---------- Boot ---------- */

const boot = async () => {
	const requestedTab = new URLSearchParams(location.search).get("tab");
	try {
		const configPromise = apiFetch("/api/v1/config").catch(() => null);
		const overview = await apiFetch("/api/v1/me/overview");
		state.overview = overview;
		state.csrfToken = overview.csrfToken ?? "";
		const config = await configPromise;
		if (config?.matrixServerName) state.matrixServerName = config.matrixServerName;

		fillProfileForm();
		renderMatrixAccounts();
		renderMethods();
		renderSessions();
		setTab(["profile", "public", "accounts", "methods", "sessions"].includes(requestedTab) ? requestedTab : "profile");
		if (requestedTab === "methods" && new URLSearchParams(location.search).get("linked")) {
			showError("[data-methods-error]", "");
		}
	} catch (error) {
		if (error instanceof ApiError && error.status === 401) {
			location.href = `/id/?return_to=${encodeURIComponent(location.href)}`;
			return;
		}
		showError("[data-profile-error]", errorText(error));
	}
};

void boot();
