import { ApiError, apiFetch } from "../id/api.js";
import { $$, errorText, showError, state } from "./account-state.js";
import { bindAccountProfile, fillProfileForm } from "./account-profile.js";
import { bindMatrixAccounts, renderMatrixAccounts } from "./account-matrix.js";
import { renderMethods } from "./account-methods.js";
import { bindAccountSessions, renderSessions } from "./account-sessions.js";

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

bindAccountProfile();
bindMatrixAccounts();
bindAccountSessions();

const boot = async () => {
	const requested_tab = new URLSearchParams(location.search).get("tab");
	try {
		const config_promise = apiFetch("/api/v1/config").catch(() => null);
		const overview = await apiFetch("/api/v1/me/overview");
		state.overview = overview;
		state.csrf_token = overview.csrfToken ?? "";
		const config = await config_promise;
		if (config?.matrixServerName) state.matrix_server_name = config.matrixServerName;

		fillProfileForm();
		renderMatrixAccounts();
		renderMethods();
		renderSessions();
		setTab(["profile", "public", "accounts", "methods", "sessions"].includes(requested_tab) ? requested_tab : "profile");
		if (requested_tab === "methods" && new URLSearchParams(location.search).get("linked")) {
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
