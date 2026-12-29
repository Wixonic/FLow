import { $, $$, account, csrfHeaders, errorText, handle, initials, showError, state } from "./account-state.js";
import { ApiError, apiFetch, escapeHtml } from "../id/api.js";

let link_homeserver = "";

export const renderMatrixAccounts = () => {
	const container = $("[data-matrix-list]");
	if (!container || !state.overview) return;
	const acc = account();
	const local_id = acc?.handle ? `@${acc.handle}:${state.matrix_server_name}` : "";
	const rows = (state.overview.matrixAccounts ?? []).map((entry) => {
		const is_local = entry.homeserver === state.matrix_server_name && entry.userId === local_id;
		const badge = is_local ? "F" : entry.homeserver.charAt(0).toUpperCase();
		return `<div class="acc2-row">
			<span class="acc2-ava"><span class="av av-me">${escapeHtml(initials())}</span><span class="hs-badge${is_local ? " flow" : ""}">${escapeHtml(badge)}</span></span>
			<div class="acc2-rowmain">
				<div class="acc2-rowtitle">${is_local ? "FLow" : escapeHtml(entry.homeserver)} ${is_local ? '<span class="mono-tag solid">Default</span>' : ""}</div>
				<div class="acc2-rowsub">${escapeHtml(entry.userId)}</div>
			</div>
			${is_local ? '<span class="mono-tag">Auto</span>' : `<button type="button" class="btn xs quiet" data-unlink-matrix data-homeserver="${escapeHtml(entry.homeserver)}" data-user="${escapeHtml(entry.userId)}">Unlink</button>`}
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
	const local_id = acc?.handle ? `@${acc.handle}:${state.matrix_server_name}` : "";
	container.innerHTML = (state.overview.matrixAccounts ?? []).map((entry) => {
		const is_local = entry.homeserver === state.matrix_server_name && entry.userId === local_id;
		return `<div class="link-row">
			<span class="hs-glyph${is_local ? " flow" : ""}">${is_local ? "F" : escapeHtml(entry.homeserver.charAt(0).toUpperCase())}</span>
			<span class="info"><b>${is_local ? "FLow — " : ""}${escapeHtml(entry.homeserver)}</b><span>${escapeHtml(entry.userId)}</span></span>
			<span class="mono-tag">Linked</span>
		</div>`;
	}).join("");
};

const link_modal = $("[data-link-modal]");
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
	$$("[data-step-dot]", link_modal).forEach((dot) => {
		const value = Number(dot.dataset.stepDot);
		dot.classList.toggle("is-active", value === step);
		dot.classList.toggle("is-done", value < step);
	});
	$$("[data-link-pane]", link_modal).forEach((pane) => {
		pane.classList.toggle("is-active", Number(pane.dataset.linkPane) === step);
	});
	if (step === 2) {
		$$("[data-hs-label]", link_modal).forEach((node) => { node.textContent = link_homeserver; });
	}
};

const openLinkModal = () => {
	if (!link_modal) return;
	clearLinkErrors();
	link_homeserver = "";
	const homeserver_input = $("[data-link-homeserver]", link_modal);
	if (homeserver_input) homeserver_input.value = "";
	const user_input = $("[data-link-user]", link_modal);
	const password_input = $("[data-link-password]", link_modal);
	if (user_input) user_input.value = "";
	if (password_input) password_input.value = "";
	renderLinkedAccountsCompact();
	setLinkStep(1);
	link_modal.classList.add("is-open");
	link_modal.setAttribute("aria-hidden", "false");
	setTimeout(() => homeserver_input?.focus(), 30);
};

const closeLinkModal = () => {
	if (!link_modal) return;
	link_modal.classList.remove("is-open");
	link_modal.setAttribute("aria-hidden", "true");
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
	const homeserver = link_homeserver;
	const raw_user = $("[data-link-user]", link_modal)?.value.trim() ?? "";
	const password = $("[data-link-password]", link_modal)?.value ?? "";
	if (!raw_user || !password) {
		showLinkError(2, "Fill in every field.");
		return;
	}
	const user_id = raw_user.startsWith("@")
		? raw_user
		: `@${raw_user.replace(/^@/, "").split(":")[0]}:${homeserver}`;
	const verify_button = $("[data-link-verify]", link_modal);
	const label = verify_button.textContent;
	verify_button.disabled = true;
	verify_button.textContent = "Verifying…";
	clearLinkErrors();

	let base_url = "";
	let access_token = "";
	try {
		base_url = await resolveMatrixBaseUrl(homeserver);
		const entered_host = homeserver.split(":")[0] ?? homeserver;
		const resolved_host = new URL(base_url).hostname;
		if (resolved_host !== entered_host && !resolved_host.endsWith(`.${entered_host}`)) {
			throw new Error("This homeserver delegates sign-in to an unexpected host.");
		}
		const login_response = await fetch(`${base_url}/_matrix/client/v3/login`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "m.login.password",
				identifier: { type: "m.id.user", user: user_id },
				password,
				initial_device_display_name: "FLow ID"
			})
		});
		const login = await login_response.json().catch(() => ({}));
		if (!login_response.ok) throw new Error(login.error || login.message || `Sign-in failed (${login_response.status}).`);
		access_token = login.access_token;
		const matrix_user_id = typeof login.user_id === "string" ? login.user_id : user_id;
		const openid_response = await fetch(`${base_url}/_matrix/client/v3/user/${encodeURIComponent(matrix_user_id)}/openid/request_token`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${access_token}` },
			body: "{}"
		});
		const openid = await openid_response.json().catch(() => ({}));
		if (!openid_response.ok || typeof openid.access_token !== "string") {
			throw new Error(openid.error || openid.message || "Could not get a Matrix OpenID token.");
		}
		// Drop the temporary Matrix session immediately; FLow ID never receives or stores this token.
		await fetch(`${base_url}/_matrix/client/v3/logout`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${access_token}` },
			body: "{}",
			signal: AbortSignal.timeout(5000)
		}).catch(() => {});
		access_token = "";

		const result = await apiFetch("/api/v1/me/matrix-accounts", {
			method: "POST",
			headers: csrfHeaders(),
			body: { homeserver, userId: matrix_user_id, openidToken: openid.access_token }
		});
		const entry = result.matrixAccount;
		state.overview.matrixAccounts = [
			...(state.overview.matrixAccounts ?? []).filter((existing) => !(existing.homeserver === entry.homeserver && existing.userId === entry.userId)),
			entry
		];
		$$("[data-hs-label]", link_modal).forEach((node) => { node.textContent = entry.homeserver; });
		const mxid = $("[data-linked-mxid]", link_modal);
		if (mxid) mxid.textContent = entry.userId;
		renderMatrixAccounts();
		renderLinkedAccountsCompact();
		setLinkStep(3);
	} catch (error) {
		access_token = "";
		const message = error instanceof ApiError ? errorText(error) : (error?.message || "Could not link this account.");
		showLinkError(2, message);
	} finally {
		verify_button.disabled = false;
		verify_button.textContent = label;
	}
};

export const bindMatrixAccounts = () => {
	if (!link_modal) return;
	$("[data-open-add-account]")?.addEventListener("click", openLinkModal);
	$$("[data-close-link-modal]", document).forEach((button) => button.addEventListener("click", closeLinkModal));
	link_modal?.addEventListener("click", (event) => {
		if (event.target === link_modal) closeLinkModal();
	});
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && link_modal?.classList.contains("is-open")) closeLinkModal();
	});

	$("[data-link-next]", link_modal)?.addEventListener("click", () => {
		clearLinkErrors();
		const homeserver = normalizeHomeserver($("[data-link-homeserver]", link_modal)?.value ?? "");
		if (!homeserver || !homeserverValid(homeserver)) {
			showLinkError(1, "Enter a valid homeserver.");
			return;
		}
		if ((state.overview?.matrixAccounts ?? []).some((entry) => entry.homeserver === homeserver)) {
			showLinkError(1, "This homeserver is already linked.");
			return;
		}
		link_homeserver = homeserver;
		const user_input = $("[data-link-user]", link_modal);
		if (user_input) user_input.value = `@${handle()}:${homeserver}`;
		setLinkStep(2);
		setTimeout(() => {
			const password_input = $("[data-link-password]", link_modal);
			if (password_input && !password_input.value) password_input.focus();
		}, 30);
	});
	$$("[data-link-back]", link_modal).forEach((button) => {
		button.addEventListener("click", () => {
			clearLinkErrors();
			setLinkStep(Number(button.dataset.linkBack));
		});
	});
	$("[data-link-verify]", link_modal)?.addEventListener("click", () => void linkMatrixAccount());
	$("[data-link-done]", link_modal)?.addEventListener("click", () => {
		closeLinkModal();
	});
};
