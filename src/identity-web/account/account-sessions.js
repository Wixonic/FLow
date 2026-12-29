import { $, $$, csrfHeaders, errorText, showError, state } from "./account-state.js";
import { apiFetch, escapeHtml } from "../id/api.js";
import { formatRelativeTime } from "../../web/shared/time.js";

const methodLabel = (method) => ({
	email: "Email",
	password: "Password",
	github: "GitHub",
	discord: "Discord"
})[method] ?? method;

const relativeTime = (timestamp) => formatRelativeTime(timestamp, { style: "long" });

export const renderSessions = () => {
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

export const bindAccountSessions = () => {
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
};
