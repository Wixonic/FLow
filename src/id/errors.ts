export type IdErrorCode =
	| "INVALID_INPUT"
	| "INVALID_HANDLE"
	| "HANDLE_TAKEN"
	| "HANDLE_REQUIRED"
	| "EMAIL_TAKEN"
	| "INVALID_CREDENTIALS"
	| "EMAIL_NOT_VERIFIED"
	| "INVALID_TOKEN"
	| "UNAUTHENTICATED"
	| "FORBIDDEN"
	| "NOT_FOUND"
	| "ACCOUNT_CLOSED"
	| "NOT_CONFIGURED"
	| "OAUTH_STATE_INVALID"
	| "OAUTH_FAILED"
	| "OAUTH_EMAIL_REQUIRED"
	| "IDENTITY_TAKEN"
	| "LAST_SIGN_IN_METHOD"
	| "MATRIX_ACCOUNT_TAKEN"
	| "CANNOT_UNLINK_LOCAL"
	| "MATRIX_LINK_FAILED"
	| "INVALID_CLIENT"
	| "INVALID_GRANT"
	| "INVALID_REDIRECT_URI"
	| "TOO_MANY_REQUESTS"
	| "CONSENT_REQUIRED";

export class IdError extends Error {
	readonly code: IdErrorCode;
	readonly status: number;

	constructor(code: IdErrorCode, status: number, message: string) {
		super(message);
		this.name = "IdError";
		this.code = code;
		this.status = status;
	}
}

export const invalidInput = (message = "Invalid input.") => new IdError("INVALID_INPUT", 400, message);
