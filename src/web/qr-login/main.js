const code = new URLSearchParams(location.search).get("user_code") || "";
const error = document.getElementById("error");
const loginForm = document.getElementById("login-form");
const actions = document.getElementById("actions");

document.getElementById("code").textContent = code;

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

const call = async (path, body) => {
	const response = await fetch(baseUrl + path, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${token}`
		},
		body: JSON.stringify(body)
	});
	const data = await response.json().catch(() => ({}));
	if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
	return data;
};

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

const decide = async (decision) => {
	showError("");

	try {
		await call(`/_matrix/client/v1/oauth2/device_authorization/${decision}`, { user_code: code });
		loginForm.hidden = true;
		actions.hidden = true;
		document.getElementById("done").hidden = false;
	} catch (caught) {
		showError(caught.message);
	}
};

document.getElementById("approve").addEventListener("click", () => decide("approve"));
document.getElementById("deny").addEventListener("click", () => decide("deny"));