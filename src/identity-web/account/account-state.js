import { ApiError } from "../id/api.js";
import { configuration } from "../../web/shared/configuration.js";

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

export const state = {
	overview: null,
	csrf_token: "",
	matrix_server_name: configuration.serverName,
	method_edit: null,
};

export const csrfHeaders = () => ({ "x-csrf-token": state.csrf_token });

const friendly_errors = {
	INVALID_INPUT: "Check the information you entered and try again.",
	EMAIL_TAKEN: "This email address is already in use.",
	INVALID_CREDENTIALS: "Current password is incorrect.",
	IDENTITY_TAKEN: "This sign-in method is already linked to another account.",
	LAST_SIGN_IN_METHOD: "Keep at least one way to sign in.",
	MATRIX_ACCOUNT_TAKEN: "This Matrix account is already linked to another FLow ID.",
	MATRIX_LINK_FAILED: "Could not verify ownership with Matrix OpenID.",
	CANNOT_UNLINK_LOCAL: "Your FLow account is created automatically and stays linked.",
	UNAUTHENTICATED: "Sign in to continue.",
	NETWORK_ERROR: "Could not reach FLow ID. Try again."
};

export const errorText = (error) => {
	if (error instanceof ApiError) return friendly_errors[error.code] || error.message || "Something went wrong.";
	return error?.message || "Something went wrong.";
};

export const showError = (selector, message) => {
	const node = $(selector);
	if (!node) return;
	node.textContent = message;
	node.hidden = !message;
};

export const account = () => state.overview?.account;
export const handle = () => account()?.handle ?? "";

export const initials = () => {
	const name = account()?.displayName || handle() || "?";
	return name.trim().charAt(0).toUpperCase() || "?";
};
