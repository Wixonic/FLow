import { errorMessage, loginToHomeserver, registerToHomeserver } from "../../scripts/matrix/client.js";

export const renderAuth = (container, { onSuccess } = {}) => {
	const auth = container.querySelector(".auth");
	const form = container.querySelector("#auth-form");
	if (!auth || !form) return null;

	const title = form.querySelector("#auth-title");
	const error = form.querySelector("#auth-error");
	const servers = [...form.querySelectorAll('input[name="homeserver"]')];
	const customHomeserver = form.querySelector("#auth-homeserver-custom");
	const userId = form.querySelector("#auth-user-id");
	const password = form.querySelector("#auth-password");
	const confirmField = form.querySelector("#auth-password-confirm-field");
	const confirm = form.querySelector("#auth-password-confirm");
	const submit = form.querySelector("#auth-submit");
	const toggle = form.querySelector("#auth-toggle");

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
		title.textContent = register ? "Create account" : "Sign in";
		submit.textContent = register ? "Create account" : "Sign in";
		toggle.textContent = register ? "Already have an account? Sign in" : "No account yet? Create one";
		confirmField.hidden = !register;
		confirm.required = register;
		password.autocomplete = register ? "new-password" : "current-password";
	};

	toggle.addEventListener("click", () => setMode(mode === "login" ? "register" : "login"));

	const selectedServer = () => form.querySelector('input[name="homeserver"]:checked')?.value;
	const homeserverValue = () => (selectedServer() === "custom" ? customHomeserver.value.trim() : selectedServer() ?? "");

	const syncCustomHomeserver = () => {
		const custom = selectedServer() === "custom";
		customHomeserver.hidden = !custom;
		if (custom) customHomeserver.focus();
	};
	servers.forEach((radio) => radio.addEventListener("change", syncCustomHomeserver));

	const handleSubmit = async (event) => {
		event.preventDefault();
		clearError();

		if (!homeserverValue() || !userId.value.trim() || !password.value) {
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
			const credentials = { server: homeserverValue(), userId: userId.value, password: password.value };
			result = mode === "register" ? await registerToHomeserver(credentials) : await loginToHomeserver(credentials);
		} catch (error_) {
			submit.disabled = false;
			submit.textContent = label;
			showError(errorMessage(error_));
			return;
		}

		auth.remove();
		onSuccess?.(result);
	};

	form.addEventListener("submit", handleSubmit);

	return () => {
		servers.forEach((radio) => radio.removeEventListener("change", syncCustomHomeserver));
		form.removeEventListener("submit", handleSubmit);
		auth.remove();
	};
};
