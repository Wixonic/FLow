import { $, $$, account, csrfHeaders, errorText, showError, state } from "./account-state.js";
import { apiFetch, apiUrl, escapeHtml } from "../id/api.js";

export const renderMethods = () => {
	const container = $("[data-methods-list]");
	if (!container || !state.overview) return;
	const acc = account();
	const source_label = acc.emailSource === "github" ? "GitHub" : acc.emailSource === "discord" ? "Discord" : "Email";
	const providers = [
		{ id: "github", label: "GitHub" },
		{ id: "discord", label: "Discord" }
	];
	const identityFor = (provider) => state.overview.identities.find((identity) => identity.provider === provider);

	let html = `<div class="acc2-row">
		<span class="acc2-icon"><svg class="ic" aria-hidden="true"><use href="#i-envelope-simple"/></svg></span>
		<div class="acc2-rowmain">
			<div class="acc2-rowtitle">${escapeHtml(acc.email)}</div>
			<div class="acc2-rowsub">Verified via ${source_label}</div>
		</div>
		<button type="button" class="btn xs quiet" data-method-email>Change</button>
	</div>`;
	if (state.method_edit?.type === "email") {
		html += `<form class="acc2-inline" id="email-change-form">
			${acc.hasPassword ? '<input class="inp" type="password" name="currentPassword" placeholder="Current password" autocomplete="current-password" />' : ""}
			<div class="acc2-inline-row">
				<input class="inp" type="email" name="email" placeholder="new@example.com" autocomplete="email" value="${escapeHtml(state.method_edit.value ?? "")}" />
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
	if (state.method_edit?.type === "password") {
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

	const email_button = $("[data-method-email]", container);
	email_button?.addEventListener("click", () => {
		state.method_edit = { type: "email", value: "" };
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
		state.method_edit = { type: "password" };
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
			state.method_edit = null;
			renderMethods();
		} catch (error) {
			submit.disabled = false;
			hint.className = "hint bad";
			hint.textContent = errorText(error);
		}
	});

	$$("[data-method-cancel]", container).forEach((button) => {
		button.addEventListener("click", () => {
			state.method_edit = null;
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
