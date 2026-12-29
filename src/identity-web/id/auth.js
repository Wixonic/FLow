import { ApiError, apiFetch, apiUrl, safeReturnTo } from "./api.js";
import { bindHandlePanel } from "./auth-handle.js";
import { bindConsentPanel } from "./auth-consent.js";
import { session_storage } from "../../web/shared/storage.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const params = new URLSearchParams(location.search);
const return_to_key = "flow.id.returnTo";
let return_to = safeReturnTo(params.get("return_to") ?? session_storage.getItem(return_to_key));
if (params.get("return_to")) session_storage.setItem(return_to_key, return_to ?? "");
let oauth_config = { discord: false, github: false };
let verify_email = "";
let resend_interval = null;
let reset_token = "";

const friendly_errors = {
	INVALID_CREDENTIALS: "Incorrect email or password.",
	EMAIL_TAKEN: "This email address is already in use.",
	HANDLE_TAKEN: "This handle is unavailable.",
	INVALID_HANDLE: "Choose a valid handle.",
	EMAIL_NOT_VERIFIED: "Confirm your email before signing in.",
	HANDLE_REQUIRED: "Choose your handle to finish creating your account.",
	INVALID_TOKEN: "This link is invalid or has expired.",
	OAUTH_STATE_INVALID: "This sign-in attempt is invalid or has expired. Try again.",
	OAUTH_FAILED: "Sign-in was cancelled or failed. Try again.",
	OAUTH_EMAIL_REQUIRED: "A verified email address is required to continue.",
	NOT_CONFIGURED: "This sign-in provider is not configured yet.",
	INVALID_INPUT: "Check the information you entered and try again.",
	NETWORK_ERROR: "Could not reach FLow ID. Try again."
};

const errorText = (error) => {
	if (error instanceof ApiError) return error.message || friendly_errors[error.code] || "Something went wrong.";
	return error?.message || "Something went wrong.";
};

const panel = (name) => $(`[data-auth-panel="${name}"]`);

const clearPanelMessages = (root) => {
	$$("[data-auth-error]", root).forEach((node) => { node.hidden = true; node.textContent = ""; });
};

const showError = (name, message) => {
	const root = panel(name);
	if (!root) return;
	clearPanelMessages(root);
	const error = $("[data-auth-error]", root);
	if (error) {
		error.textContent = message;
		error.hidden = false;
	}
};

const showNotice = (name, message) => {
	const root = panel(name);
	if (!root) return;
	const notice = $("[data-auth-notice]", root);
	if (notice) {
		notice.textContent = message;
		notice.hidden = false;
	}
};

const setPanel = (name) => {
	$$("[data-auth-panel]").forEach((card) => card.classList.toggle("is-active", card.dataset.authPanel === name));
	const root = panel(name);
	if (root) {
		const first_field = $("input:not([type=hidden])", root);
		if (first_field && window.matchMedia?.("(pointer: fine)")?.matches) setTimeout(() => first_field.focus(), 20);
	}
};

const completeAuth = () => {
	session_storage.removeItem(return_to_key);
	location.href = return_to ?? "/account/";
};

const cleanUrl = () => {
	if (location.search) history.replaceState(null, "", location.pathname);
};

const applyOAuthAvailability = () => {
	$$("[data-oauth]").forEach((button) => {
		const provider = button.dataset.oauth;
		const configured = Boolean(oauth_config[provider]);
		button.setAttribute("aria-disabled", String(!configured));
	});
};

const startOAuth = (provider) => {
	const container = document.querySelector(".auth-card.is-active");
	const configured = Boolean(oauth_config[provider]);
	if (!configured) {
		const current = container?.dataset.authPanel;
		if (current) showError(current, friendly_errors.NOT_CONFIGURED);
		return;
	}
	if (return_to) session_storage.setItem(return_to_key, return_to);
	const url = new URL(apiUrl(`/api/v1/oauth/${provider}/start`));
	if (return_to) url.searchParams.set("returnTo", return_to);
	location.href = url.toString();
};

$$("[data-oauth]").forEach((button) => {
	button.addEventListener("click", () => startOAuth(button.dataset.oauth));
});

$$("[data-auth-jump]").forEach((button) => {
	button.addEventListener("click", () => {
		const target = button.dataset.authJump;
		if (target) {
			if (target === "forgot") {
				const signin_email = $("#signin-form [name=email]")?.value ?? "";
				const forgot_email = $("#forgot-form [name=email]");
				if (forgot_email && signin_email) forgot_email.value = signin_email;
				const notice = $("[data-forgot-notice]", panel("forgot"));
				if (notice) notice.hidden = true;
			}
			setPanel(target);
		}
	});
});

/* ---------- Resend verification countdown ---------- */
const stopResend = () => {
	if (resend_interval) clearInterval(resend_interval);
	resend_interval = null;
};

const startResendCountdown = (seconds = 60) => {
	stopResend();
	const verify_panel = panel("verify");
	const button = $("[data-resend]", verify_panel);
	if (!button) return;
	let remaining = seconds;
	const render = () => {
		if (remaining <= 0) {
			button.disabled = false;
			button.textContent = "Resend email";
			stopResend();
			return;
		}
		button.disabled = true;
		button.textContent = `Resend in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`;
		remaining--;
	};
	render();
	resend_interval = setInterval(render, 1000);
};

$("[data-resend]")?.addEventListener("click", async () => {
	if (!verify_email) return;
	const button = $("[data-resend]", panel("verify"));
	button.disabled = true;
	try {
		await apiFetch("/api/v1/emails/resend", { method: "POST", body: { email: verify_email } });
		startResendCountdown(60);
	} catch (error) {
		button.disabled = false;
		showError("verify", errorText(error));
	}
});

/* ---------- Verify email panel ---------- */
const showVerifyPanel = async (email, { requestResend: request_resend = false } = {}) => {
	verify_email = email;
	const verify_panel = panel("verify");
	clearPanelMessages(verify_panel);
	const email_out = $("[data-verify-email]", verify_panel);
	if (email_out) email_out.textContent = verify_email;
	setPanel("verify");
	if (!request_resend) {
		startResendCountdown(60);
		return;
	}
	startResendCountdown(60);
	try {
		await apiFetch("/api/v1/emails/resend", { method: "POST", body: { email: verify_email } });
	} catch {
		startResendCountdown(0);
	}
};

/* ---------- Sign in ---------- */
$("#signin-form")?.addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = event.currentTarget;
	clearPanelMessages(form);
	const email = form.email.value.trim();
	const password = form.password.value;
	if (!email || !password) {
		showError("signin", "Fill in every field.");
		return;
	}
	const submit = $("button[type=submit]", form);
	const label = submit.textContent;
	submit.disabled = true;
	submit.textContent = "Signing in…";
	try {
		await apiFetch("/api/v1/sessions", { method: "POST", body: { email, password } });
		completeAuth();
	} catch (error) {
		submit.disabled = false;
		submit.textContent = label;
		if (error instanceof ApiError && error.code === "EMAIL_NOT_VERIFIED") {
			await showVerifyPanel(email, { requestResend: true });
			return;
		}
		showError("signin", errorText(error));
	}
});

/* ---------- Sign up ---------- */
$("#signup-form")?.addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = event.currentTarget;
	clearPanelMessages(form);
	const email = form.email.value.trim();
	const password = form.password.value;
	if (!email || !password) {
		showError("signup", "Fill in every field.");
		return;
	}
	const submit = $("button[type=submit]", form);
	const label = submit.textContent;
	submit.disabled = true;
	submit.textContent = "Creating account…";
	try {
		const data = await apiFetch("/api/v1/accounts", { method: "POST", body: { email, password } });
		await showVerifyPanel(data.account.email);
		form.reset();
	} catch (error) {
		showError("signup", errorText(error));
	} finally {
		submit.disabled = false;
		submit.textContent = label;
	}
});

/* ---------- Forgot password ---------- */
$("#forgot-form")?.addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = event.currentTarget;
	clearPanelMessages(form);
	const notice = $("[data-forgot-notice]", form);
	if (notice) notice.hidden = true;
	const email = form.email.value.trim();
	if (!email) {
		showError("forgot", "Enter your email address.");
		return;
	}
	const submit = $("button[type=submit]", form);
	const label = submit.textContent;
	submit.disabled = true;
	submit.textContent = "Sending…";
	try {
		await apiFetch("/api/v1/passwords/forgot", { method: "POST", body: { email } });
		if (notice) {
			notice.textContent = "If this address matches an account, a reset link is on its way.";
			notice.hidden = false;
		}
	} catch (error) {
		showError("forgot", errorText(error));
	} finally {
		submit.disabled = false;
		submit.textContent = label;
	}
});

/* ---------- Reset password ---------- */
$("#reset-form")?.addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = event.currentTarget;
	clearPanelMessages(form);
	const password = form.password.value;
	if (!password) {
		showError("reset", "Enter a new password.");
		return;
	}
	const submit = $("button[type=submit]", form);
	const label = submit.textContent;
	submit.disabled = true;
	submit.textContent = "Saving…";
	try {
		await apiFetch("/api/v1/passwords/reset", { method: "POST", body: { token: reset_token, password } });
		form.reset();
		const signin = panel("signin");
		clearPanelMessages(signin);
		const notice_el = $("[data-auth-notice]", signin);
		if (notice_el) {
			notice_el.textContent = "Password updated. Sign in with your new password.";
			notice_el.hidden = false;
		}
		setPanel("signin");
	} catch (error) {
		showError("reset", errorText(error));
	} finally {
		submit.disabled = false;
		submit.textContent = label;
	}
});

const setup_handle = bindHandlePanel({ $, panel, clearPanelMessages, setPanel, completeAuth, showError, errorText });
const setup_consent = bindConsentPanel({
	$, $$, panel, clearPanelMessages, setPanel, showError, errorText,
	rememberReturnTo: (url) => {
		return_to = safeReturnTo(url);
		session_storage.setItem(return_to_key, return_to ?? "");
	}
});

/* ---------- Initial routing ---------- */
const boot = async () => {
	try {
		const config = await apiFetch("/api/v1/config");
		oauth_config = { discord: Boolean(config.oauthProviders?.discord), github: Boolean(config.oauthProviders?.github) };
	} catch {
		oauth_config = { discord: false, github: false };
	}
	applyOAuthAvailability();

	const error_code = params.get("error");
	if (error_code) {
		setPanel("signin");
		showError("signin", friendly_errors[error_code] || "Sign-in failed. Try again.");
		cleanUrl();
		return;
	}

	const consent_id = params.get("consent");
	if (consent_id) {
		await setup_consent(consent_id);
		return;
	}

	const verify_token = params.get("verify");
	if (verify_token) {
		const is_change = params.get("change") === "1";
		cleanUrl();
		try {
			if (is_change) {
				await apiFetch("/api/v1/emails/change/verify", { method: "POST", body: { token: verify_token } });
				setPanel("signin");
				const notice = $("[data-auth-notice]", panel("signin"));
				if (notice) {
					notice.textContent = "Email address updated. Sign in with your new address.";
					notice.hidden = false;
				}
			} else {
				const result = await apiFetch("/api/v1/emails/verify", { method: "POST", body: { token: verify_token } });
				if (result.needsHandle && result.handleToken) {
					verify_email = result.account?.email ?? "";
					setup_handle({ type: "email", token: result.handleToken });
				} else {
					completeAuth();
				}
			}
		} catch (error) {
			setPanel("signin");
			showError("signin", errorText(error));
		}
		return;
	}

	const reset = params.get("reset");
	if (reset) {
		cleanUrl();
		reset_token = reset;
		setPanel("reset");
		return;
	}

	if (params.get("step") === "handle" && params.get("provider")) {
		cleanUrl();
		try {
			const pending = await apiFetch("/api/v1/oauth/pending");
			setup_handle({ type: "oauth", provider: pending.provider, email: pending.email });
		} catch (error) {
			setPanel("signin");
			showError("signin", errorText(error));
		}
		return;
	}

	setPanel("signin");
};

void boot();

window.addEventListener("beforeunload", stopResend);
