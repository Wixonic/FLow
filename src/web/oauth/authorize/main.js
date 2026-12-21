const params = new URLSearchParams(location.search);
const error = document.getElementById("error");
const loginForm = document.getElementById("login-form");
const actions = document.getElementById("actions");

let baseUrl = "https://api.flow.wixonic.fr";
let token = null;

try {
	const session = JSON.parse(localStorage.getItem("flow.session.v1") || "null");
	if (session?.accessToken) {
		token = session.accessToken;
		baseUrl = session.baseUrl || baseUrl;
	}
} catch {
	// No usable web session: the login form below will be shown.
}

const showError = (message) => {
	error.textContent = message;
};

const showActions = () => {
	loginForm.hidden = true;
	actions.hidden = false;
};

if (token) showActions();

loginForm.addEventListener("submit", async (event) => {
	event.preventDefault();
	showError("");

	let user = document.getElementById("user-id").value.trim();
	if (!user.includes(":")) user = `@${user.replace(/^@/, "")}:flow.wixonic.fr`;
	else if (!user.startsWith("@")) user = `@${user}`;

	try {
		const response = await fetch(`${baseUrl}/_matrix/client/v3/login`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "m.login.password",
				identifier: { type: "m.id.user", user },
				password: document.getElementById("password").value
			})
		});
		const data = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(data.error || "Sign in failed.");
		token = data.access_token;
		showActions();
	} catch (caught) {
		showError(caught.message);
	}
});

document.getElementById("authorize").addEventListener("click", async () => {
	showError("");

	try {
		const response = await fetch(`${baseUrl}/_matrix/client/v1/oauth2/authorize`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${token}`
			},
			body: JSON.stringify({
				client_id: params.get("client_id") || "",
				redirect_uri: params.get("redirect_uri") || "",
				scope: params.get("scope") || "",
				state: params.get("state") || undefined,
				code_challenge: params.get("code_challenge") || "",
				code_challenge_method: params.get("code_challenge_method") || "S256"
			})
		});
		const data = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(data.error || "Authorization failed.");
		location.href = data.redirect_uri;
	} catch (caught) {
		showError(caught.message);
	}
});