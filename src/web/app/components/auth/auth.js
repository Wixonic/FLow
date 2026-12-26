import { errorMessage, loginToHomeserver, registerToHomeserver } from "../../scripts/matrix/client.js";

export const renderAuth = (container, { onSuccess, onCancel } = {}) => {
	const auth = container.querySelector(".auth");
	const form = container.querySelector("#auth-form");
	if (!auth || !form) return null;

	const title = form.querySelector("#auth-title");
	const error = form.querySelector("#auth-error");
	const servers = [...form.querySelectorAll('input[name="homeserver"]')];
	const customHomeserver = form.querySelector("#auth-homeserver-custom");
	const userId = form.querySelector("#auth-user-id");
	const userIdPrefix = form.querySelector("#auth-user-id-prefix");
	const userIdSuffix = form.querySelector("#auth-user-id-suffix");
	const password = form.querySelector("#auth-password");
	const confirmField = form.querySelector("#auth-password-confirm-field");
	const confirm = form.querySelector("#auth-password-confirm");
	const submit = form.querySelector("#auth-submit");
	const toggle = form.querySelector("#auth-toggle");
	const cancel = form.querySelector("#auth-cancel");

	let mode = "login";

	const showError = (message) => {
		error.textContent = message;
		error.hidden = false;
	};

	const clearError = () => {
		error.textContent = "";
		error.hidden = true;
	};

	const setMode = (next) => {
		mode = next;
		clearError();
		const register = mode === "register";
		title.textContent = register ? "Create your FLow account" : "Sign in to your homeserver";
		submit.textContent = register ? "Create account" : "Sign in";
		toggle.textContent = register ? "Already have an account? Sign in" : "No account yet? Create one";
		confirmField.hidden = !register;
		confirm.required = register;
		password.autocomplete = register ? "new-password" : "current-password";
	};

	const onToggle = () => setMode(mode === "login" ? "register" : "login");
	toggle.addEventListener("click", onToggle);

	// Shown only when adding an account from inside the app: dropping
	// back out reloads into the previously active account.
	if (cancel && onCancel) {
		cancel.hidden = false;
		cancel.addEventListener("click", () => onCancel());
	}

	const selectedServer = () => form.querySelector('input[name="homeserver"]:checked')?.value;
	const homeserverValue = () => (selectedServer() === "custom" ? customHomeserver.value.trim() : selectedServer() ?? "");

	// Just the server name out of a typed/pasted value ("https://example.org/"
	// still yields "example.org"), lower-cased like Matrix server names.
	const serverNameOf = (value) => value.trim().replace(/^https?:\/\//i, "").split("/")[0].trim().toLowerCase();

	// An address is not a server name: the homeserver then resolves a bare localpart itself.
	const isAddress = () => /:\/\/|^(localhost|127\.0\.0\.1)\b/.test(homeserverValue());

	// Split whatever was typed ("wixonic", "@wixonic", "@wixonic:matrix.org")
	// into localpart + optional hand-typed server name.
	const userIdParts = (raw) => {
		const trimmed = raw.trim();
		const withoutAt = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
		const separator = withoutAt.indexOf(":");
		return {
			localpart: separator >= 0 ? withoutAt.slice(0, separator) : withoutAt,
			serverName: separator >= 0 ? withoutAt.slice(separator + 1).trim() : "",
			hasSeparator: separator >= 0
		};
	};

	// "wixonic" -> "@wixonic:<selected homeserver>"; a hand-typed server wins.
	const fullUserId = () => {
		const { localpart, serverName } = userIdParts(userId.value);
		if (!serverName && isAddress()) return localpart;

		const domain = serverNameOf(serverName) || serverNameOf(homeserverValue());
		return localpart && domain ? `@${localpart}:${domain}` : "";
	};

	// Keep the placeholder-grey "@" / ":domain" affixes in sync: the domain
	// follows the selected homeserver (":domain" until a custom one is
	// typed), and each affix hides once the user already typed that part,
	// so a pasted "@wixonic:matrix.org" is never shown doubled.
	const measure = document.createElement("canvas").getContext("2d");

	const syncUserIdAffixes = () => {
		const parts = userIdParts(userId.value);
		userIdPrefix.hidden = userId.value.trim().startsWith("@");
		userIdSuffix.hidden = parts.hasSeparator || isAddress();
		userIdSuffix.textContent = `:${serverNameOf(parts.serverName) || serverNameOf(homeserverValue()) || "domain"}`;

		// Size the input to its text so the suffix hugs the localpart
		// ("@wixonic:flow.wixonic.fr") instead of sitting at the far end,
		// but clamp it to the room left by the prefix and the (possibly
		// truncated) domain suffix so a long User ID never overflows.
		const row = userId.parentElement;
		const rowStyle = getComputedStyle(row);
		const rowWidth = row.clientWidth || row.getBoundingClientRect().width;
		const innerWidth = Math.max(0, rowWidth
			- Number.parseFloat(rowStyle.paddingLeft)
			- Number.parseFloat(rowStyle.paddingRight));
		const prefixWidth = userIdPrefix.hidden ? 0 : userIdPrefix.getBoundingClientRect().width;
		const suffixWidth = userIdSuffix.hidden ? 0 : Math.min(userIdSuffix.scrollWidth, innerWidth * 0.55);

		const font = getComputedStyle(userId);
		measure.font = font.font || `${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
		const wanted = Math.ceil(measure.measureText(userId.value || userId.placeholder).width) + 6;
		const cap = Math.max(44, innerWidth - prefixWidth - suffixWidth - 2);
		userId.style.width = `${Math.max(44, Math.min(wanted, cap))}px`;
	};
	userId.addEventListener("input", syncUserIdAffixes);
	customHomeserver.addEventListener("input", syncUserIdAffixes);
	window.addEventListener("resize", syncUserIdAffixes);

	const syncCustomHomeserver = () => {
		const custom = selectedServer() === "custom";
		customHomeserver.hidden = !custom;
		syncUserIdAffixes();
		if (custom) customHomeserver.focus();
	};
	servers.forEach((radio) => radio.addEventListener("change", syncCustomHomeserver));

	const handleSubmit = async (event) => {
		event.preventDefault();
		clearError();

		if (!homeserverValue() || !fullUserId() || !password.value) {
			showError("Fill in every field.");
			return;
		}

		if (mode === "register" && password.value !== confirm.value) {
			showError("Passwords do not match.");
			return;
		}

		submit.disabled = true;
		const label = submit.textContent;
		submit.textContent = "Connecting…";

		let result;
		try {
			const credentials = { server: homeserverValue(), userId: fullUserId(), password: password.value };
			result = mode === "register" ? await registerToHomeserver(credentials) : await loginToHomeserver(credentials);
		} catch (error_) {
			submit.disabled = false;
			submit.textContent = label;
			showError(errorMessage(error_));
			return;
		}

		window.removeEventListener("resize", syncUserIdAffixes);
		toggle.removeEventListener("click", onToggle);
		auth.remove();
		onSuccess?.(result);
	};

	form.addEventListener("submit", handleSubmit);

	syncUserIdAffixes();

	return () => {
		servers.forEach((radio) => radio.removeEventListener("change", syncCustomHomeserver));
		userId.removeEventListener("input", syncUserIdAffixes);
		customHomeserver.removeEventListener("input", syncUserIdAffixes);
		window.removeEventListener("resize", syncUserIdAffixes);
		toggle.removeEventListener("click", onToggle);
		cancel?.replaceWith(cancel.cloneNode(true));
		form.removeEventListener("submit", handleSubmit);
		auth.remove();
	};
};
