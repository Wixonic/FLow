import type { ErrorResponseOptions } from "../homeserver/route.ts";

export const HTTPCode = {
	OK: {
		Status: 200,
		StatusText: "OK"
	},
	NoContent: {
		Status: 204,
		StatusText: "No Content"
	},
	NotFound: {
		Status: 404,
		StatusText: "Not Found"
	},
	MethodNotAllowed: {
		Status: 405,
		StatusText: "Method Not Allowed"
	},
	InternalServerError: {
		Status: 500,
		StatusText: "Internal Server Error"
	},
	NotImplemented: {
		Status: 501,
		StatusText: "Not Implemented"
	}
} as const;
export type HTTPCode = (typeof HTTPCode)[keyof typeof HTTPCode];

export const ErrorCode = {
	Unknown: "M_UNKNOWN"
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export const ErrorDefault: Record<ErrorCode, ErrorResponseOptions> = {
	[ErrorCode.Unknown]: {
		status: HTTPCode.InternalServerError.Status,
		statusText: HTTPCode.InternalServerError.StatusText
	}
};