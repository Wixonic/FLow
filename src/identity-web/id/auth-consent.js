import { ApiError, apiFetch } from "./api.js";
import { session_storage } from "../../web/shared/storage.js";

export const bindConsentPanel = ({ $, $$, panel, clearPanelMessages: clear_panel_messages, setPanel: set_panel, showError: show_error, errorText: error_text, rememberReturnTo: remember_return_to }) => {
	let consent_state = null;
	const setupConsent = async (request_id) => {
		const root = panel("consent");
		clear_panel_messages(root);
		try {
			const info = await apiFetch(`/api/v1/oidc/consent/${encodeURIComponent(request_id)}`);
			const me = await apiFetch("/api/v1/me");
			consent_state = { requestId: request_id, csrfToken: me.csrfToken ?? "" };
			const client_out = $("[data-consent-client]", root);
			if (client_out) client_out.textContent = info.clientName || "this application";
			const scopes = $("[data-consent-scopes]", root);
			if (scopes) {
				scopes.replaceChildren(...String(info.scope || "openid").split(/\s+/).filter(Boolean).map((scope) => {
					const item = document.createElement("span");
					item.textContent = scope;
					return item;
				}));
			}
			set_panel("consent");
		} catch (error) {
			if (error instanceof ApiError && error.status === 401) {
				remember_return_to(location.href);
				set_panel("signin");
				show_error("signin", "Sign in to continue.");
				return;
			}
			set_panel("signin");
			show_error("signin", error_text(error));
		}
	};

	$$("[data-consent-decision]").forEach((button) => {
		button.addEventListener("click", async () => {
			if (!consent_state) return;
			const root = panel("consent");
			clear_panel_messages(root);
			button.disabled = true;
			try {
				const result = await apiFetch("/api/v1/oidc/consent", {
					method: "POST",
					headers: { "x-csrf-token": consent_state.csrfToken },
					body: { requestId: consent_state.requestId, decision: button.dataset.consentDecision }
				});
				location.href = result.redirectUrl;
			} catch (error) {
				button.disabled = false;
				show_error("consent", error_text(error));
			}
		});
	});
	session_storage.removeItem("flow.id.consent");

	return setupConsent;
};
