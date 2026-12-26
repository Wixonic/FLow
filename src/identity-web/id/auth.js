import { ApiError, apiFetch, apiUrl, escapeHtml, safeReturnTo } from "./api.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const params = new URLSearchParams(location.search);
const returnToKey = "flow.id.returnTo";
let returnTo = safeReturnTo(params.get("return_to") ?? sessionStorage.getItem(returnToKey));
if (params.get("return_to")) {
	try { sessionStorage.setItem(returnToKey, returnTo ?? ""); } catch { /* storage unavailable */ }
}
let oauthConfig = { discord: false, github: false };
let verifyEmail = "";
let resendInterval = null;
let handleContext = null;
let currentHandle = "";
let handleAvailable = false;
let handleCheckSequence = 0;
let handleDebounce = null;
let resetToken = "";
let consentState = null;

const friendlyErrors = {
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
	if (error instanceof ApiError) return error.message || friendlyErrors[error.code] || "Something went wrong.";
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
		const firstField = $("input:not([type=hidden])", root);
		if (firstField && window.matchMedia?.("(pointer: fine)")?.matches) setTimeout(() => firstField.focus(), 20);
	}
};

const completeAuth = () => {
	try { sessionStorage.removeItem(returnToKey); } catch { /* ignore */ }
	location.href = returnTo ?? "/account/";
};

const cleanUrl = () => {
	if (location.search) history.replaceState(null, "", location.pathname);
};

const applyOAuthAvailability = () => {
	$$("[data-oauth]").forEach((button) => {
		const provider = button.dataset.oauth;
		const configured = Boolean(oauthConfig[provider]);
		button.setAttribute("aria-disabled", String(!configured));
	});
};

const startOAuth = (provider) => {
	const container = document.querySelector(".auth-card.is-active");
	const configured = Boolean(oauthConfig[provider]);
	if (!configured) {
		const current = container?.dataset.authPanel;
		if (current) showError(current, friendlyErrors.NOT_CONFIGURED);
		return;
	}
	if (returnTo) {
		try { sessionStorage.setItem(returnToKey, returnTo); } catch { /* ignore */ }
	}
	const url = new URL(apiUrl(`/api/v1/oauth/${provider}/start`));
	if (returnTo) url.searchParams.set("returnTo", returnTo);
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
				const signinEmail = $("#signin-form [name=email]")?.value ?? "";
				const forgotEmail = $("#forgot-form [name=email]");
				if (forgotEmail && signinEmail) forgotEmail.value = signinEmail;
				const notice = $("[data-forgot-notice]", panel("forgot"));
				if (notice) notice.hidden = true;
			}
			setPanel(target);
		}
	});
});

/* ---------- Resend verification countdown ---------- */
const stopResend = () => {
	if (resendInterval) clearInterval(resendInterval);
	resendInterval = null;
};

const startResendCountdown = (seconds = 60) => {
	stopResend();
	const verifyPanel = panel("verify");
	const button = $("[data-resend]", verifyPanel);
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
	resendInterval = setInterval(render, 1000);
};

$("[data-resend]")?.addEventListener("click", async () => {
	if (!verifyEmail) return;
	const button = $("[data-resend]", panel("verify"));
	button.disabled = true;
	try {
		await apiFetch("/api/v1/emails/resend", { method: "POST", body: { email: verifyEmail } });
		startResendCountdown(60);
	} catch (error) {
		button.disabled = false;
		showError("verify", errorText(error));
	}
});

/* ---------- Verify email panel ---------- */
const showVerifyPanel = async (email, { requestResend = false } = {}) => {
	verifyEmail = email;
	const verifyPanel = panel("verify");
	clearPanelMessages(verifyPanel);
	const emailOut = $("[data-verify-email]", verifyPanel);
	if (emailOut) emailOut.textContent = verifyEmail;
	setPanel("verify");
	if (!requestResend) {
		startResendCountdown(60);
		return;
	}
	startResendCountdown(60);
	try {
		await apiFetch("/api/v1/emails/resend", { method: "POST", body: { email: verifyEmail } });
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
		await apiFetch("/api/v1/passwords/reset", { method: "POST", body: { token: resetToken, password } });
		form.reset();
		const signin = panel("signin");
		clearPanelMessages(signin);
		const noticeEl = $("[data-auth-notice]", signin);
		if (noticeEl) {
			noticeEl.textContent = "Password updated. Sign in with your new password.";
			noticeEl.hidden = false;
		}
		setPanel("signin");
	} catch (error) {
		showError("reset", errorText(error));
	} finally {
		submit.disabled = false;
		submit.textContent = label;
	}
});

/* ---------- Handle selection ---------- */
const setHandleCheck = (state, text) => {
	const check = $("[data-handle-check]", panel("handle"));
	if (!check) return;
	if (!text) {
		check.hidden = true;
		check.textContent = "";
		check.className = "handle-check";
		return;
	}
	check.hidden = false;
	check.className = `handle-check${state === "ok" ? "" : state === "pending" ? " pending" : " bad"}`;
	check.innerHTML = state === "ok"
		? `<svg class="ic xs" aria-hidden="true"><use href="#i-check"/></svg>${escapeHtml(text)}`
		: escapeHtml(text);
};

const syncHandleSubmit = () => {
	const submit = $("[data-handle-submit]", panel("handle"));
	if (!submit) return;
	submit.disabled = !(handleAvailable && handleContext);
	submit.textContent = currentHandle ? `Claim @${currentHandle}` : "Claim handle";
};

const setupHandle = (context) => {
	handleContext = context;
	handleAvailable = false;
	currentHandle = "";
	const form = panel("handle");
	clearPanelMessages(form);
	const input = $("[data-handle-input]", form);
	if (input) input.value = "";
	setHandleCheck("pending", "");
	syncHandleSubmit();
	const pill = $("[data-verified-pill]", form);
	const kicker = $("[data-handle-kicker]", form);
	if (context.type === "oauth") {
		if (pill) {
			pill.hidden = false;
			const email = $("[data-verified-email]", pill);
			if (email) email.textContent = context.email;
			const use = $("[data-verified-icon]", pill);
			if (use) use.setAttribute("href", `#b-${context.provider === "discord" ? "discord" : "github"}`);
		}
		if (kicker) kicker.hidden = true;
	} else {
		if (pill) pill.hidden = true;
		if (kicker) kicker.hidden = false;
	}
	setPanel("handle");
	if (window.matchMedia?.("(pointer: fine)")?.matches) setTimeout(() => input?.focus(), 30);
};

const checkHandle = async (raw) => {
	const value = raw.trim().toLowerCase();
	currentHandle = value;
	syncHandleSubmit();
	if (!value) {
		setHandleCheck("pending", "");
		return;
	}
	if (!/^[a-z][a-z0-9_]{2,29}$/.test(value)) {
		handleAvailable = false;
		setHandleCheck("bad", "invalid");
		syncHandleSubmit();
		return;
	}
	const sequence = ++handleCheckSequence;
	setHandleCheck("pending", "checking");
	try {
		const result = await apiFetch(`/api/v1/handles/${encodeURIComponent(value)}`);
		if (sequence !== handleCheckSequence) return;
		handleAvailable = Boolean(result.available);
		if (handleAvailable) setHandleCheck("ok", "available");
		else setHandleCheck("bad", result.reason === "reserved" ? "reserved" : "taken");
	} catch {
		if (sequence !== handleCheckSequence) return;
		handleAvailable = false;
		setHandleCheck("bad", "unavailable");
	}
	syncHandleSubmit();
};

$("[data-handle-input]", panel("handle"))?.addEventListener("input", (event) => {
	const raw = event.currentTarget.value;
	if (handleDebounce) clearTimeout(handleDebounce);
	const value = raw.trim().toLowerCase();
	currentHandle = value;
	handleAvailable = false;
	syncHandleSubmit();
	if (value === "") {
		setHandleCheck("pending", "");
		return;
	}
	if (!/^[a-z][a-z0-9_]{2,29}$/.test(value)) {
		setHandleCheck("bad", "invalid");
		return;
	}
	setHandleCheck("pending", "checking");
	handleDebounce = setTimeout(() => { void checkHandle(raw); }, 220);
});

$("#handle-form")?.addEventListener("submit", async (event) => {
	event.preventDefault();
	if (!handleContext || !handleAvailable) return;
	const form = event.currentTarget;
	clearPanelMessages(form);
	const submit = $("[data-handle-submit]", form);
	submit.disabled = true;
	try {
		if (handleContext.type === "oauth") {
			await apiFetch("/api/v1/oauth/complete", { method: "POST", body: { handle: currentHandle } });
		} else {
			await apiFetch("/api/v1/handles/claim", { method: "POST", body: { token: handleContext.token, handle: currentHandle } });
		}
		completeAuth();
	} catch (error) {
		submit.disabled = false;
		syncHandleSubmit();
		showError("handle", errorText(error));
		if (error instanceof ApiError && (error.code === "HANDLE_TAKEN" || error.code === "INVALID_HANDLE")) {
			handleAvailable = false;
			setHandleCheck("bad", "taken");
			syncHandleSubmit();
		}
	}
});

/* ---------- OIDC consent ---------- */
const pendingConsentKey = "flow.id.consent";
const setupConsent = async (requestId) => {
	const root = panel("consent");
	clearPanelMessages(root);
	try {
		const info = await apiFetch(`/api/v1/oidc/consent/${encodeURIComponent(requestId)}`);
		const me = await apiFetch("/api/v1/me");
		consentState = { requestId, csrfToken: me.csrfToken ?? "" };
		const clientOut = $("[data-consent-client]", root);
		if (clientOut) clientOut.textContent = info.clientName || "this application";
		const scopes = $("[data-consent-scopes]", root);
		if (scopes) {
			scopes.innerHTML = String(info.scope || "openid").split(/\s+/).filter(Boolean).map((scope) => `<span>${escapeHtml(scope)}</span>`).join("");
		}
		setPanel("consent");
	} catch (error) {
		if (error instanceof ApiError && error.status === 401) {
			returnTo = safeReturnTo(location.href);
			try { sessionStorage.setItem(returnToKey, returnTo ?? ""); } catch { /* ignore */ }
			setPanel("signin");
			showError("signin", "Sign in to continue.");
			return;
		}
		setPanel("signin");
		showError("signin", errorText(error));
	}
};

$$("[data-consent-decision]").forEach((button) => {
	button.addEventListener("click", async () => {
		if (!consentState) return;
		const root = panel("consent");
		clearPanelMessages(root);
		button.disabled = true;
		try {
			const result = await apiFetch("/api/v1/oidc/consent", {
				method: "POST",
				headers: { "x-csrf-token": consentState.csrfToken },
				body: { requestId: consentState.requestId, decision: button.dataset.consentDecision }
			});
			location.href = result.redirectUrl;
		} catch (error) {
			button.disabled = false;
			showError("consent", errorText(error));
		}
	});
});
try { sessionStorage.removeItem(pendingConsentKey); } catch { /* ignore */ }

/* ---------- Initial routing ---------- */
const boot = async () => {
	try {
		const config = await apiFetch("/api/v1/config");
		oauthConfig = { discord: Boolean(config.oauthProviders?.discord), github: Boolean(config.oauthProviders?.github) };
	} catch {
		oauthConfig = { discord: false, github: false };
	}
	applyOAuthAvailability();

	const errorCode = params.get("error");
	if (errorCode) {
		setPanel("signin");
		showError("signin", friendlyErrors[errorCode] || "Sign-in failed. Try again.");
		cleanUrl();
		return;
	}

	const consentId = params.get("consent");
	if (consentId) {
		await setupConsent(consentId);
		return;
	}

	const verifyToken = params.get("verify");
	if (verifyToken) {
		const isChange = params.get("change") === "1";
		cleanUrl();
		try {
			if (isChange) {
				await apiFetch("/api/v1/emails/change/verify", { method: "POST", body: { token: verifyToken } });
				setPanel("signin");
				const notice = $("[data-auth-notice]", panel("signin"));
				if (notice) {
					notice.textContent = "Email address updated. Sign in with your new address.";
					notice.hidden = false;
				}
			} else {
				const result = await apiFetch("/api/v1/emails/verify", { method: "POST", body: { token: verifyToken } });
				if (result.needsHandle && result.handleToken) {
					verifyEmail = result.account?.email ?? "";
					setupHandle({ type: "email", token: result.handleToken });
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
		resetToken = reset;
		setPanel("reset");
		return;
	}

	if (params.get("step") === "handle" && params.get("provider")) {
		cleanUrl();
		try {
			const pending = await apiFetch("/api/v1/oauth/pending");
			setupHandle({ type: "oauth", provider: pending.provider, email: pending.email });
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
