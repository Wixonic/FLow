import type { ErrorResponseOptions } from "../homeserver/lib/route.ts";

import { Freezer } from "./freezer.ts";

export const HTTPCode = Freezer.deepFreeze({
	OK: {
		Status: 200,
		StatusText: "OK"
	},
	NoContent: {
		Status: 204,
		StatusText: "No Content"
	},
	BadRequest: {
		Status: 400,
		StatusText: "Bad Request"
	},
	Unauthorized: {
		Status: 401,
		StatusText: "Unauthorized"
	},
	Forbidden: {
		Status: 403,
		StatusText: "Forbidden"
	},
	NotFound: {
		Status: 404,
		StatusText: "Not Found"
	},
	MethodNotAllowed: {
		Status: 405,
		StatusText: "Method Not Allowed"
	},
	TooManyRequests: {
		Status: 429,
		StatusText: "Too Many Requests"
	},
	InternalServerError: {
		Status: 500,
		StatusText: "Internal Server Error"
	},
	NotImplemented: {
		Status: 501,
		StatusText: "Not Implemented"
	}
} as const);
export type HTTPCode = (typeof HTTPCode)[keyof typeof HTTPCode];

export const ErrorCode = Freezer.deepFreeze({
	Forbidden: "M_FORBIDDEN",
	UnknownToken: "M_UNKNOWN_TOKEN",
	MissingToken: "M_MISSING_TOKEN",
	BadJson: "M_BAD_JSON",
	NotJson: "M_NOT_JSON",
	NotFound: "M_NOT_FOUND",
	LimitExceeded: "M_LIMIT_EXCEEDED",
	Unrecognized: "M_UNRECOGNIZED",
	Unknown: "M_UNKNOWN"
} as const);

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export const ErrorDefault: Readonly<Record<ErrorCode, Readonly<ErrorResponseOptions>>> = Freezer.deepFreeze({
	[ErrorCode.Forbidden]: {
		status: HTTPCode.Forbidden.Status,
		statusText: HTTPCode.Forbidden.StatusText
	},
	[ErrorCode.UnknownToken]: {
		status: HTTPCode.Unauthorized.Status,
		statusText: HTTPCode.Unauthorized.StatusText
	},
	[ErrorCode.MissingToken]: {
		status: HTTPCode.Unauthorized.Status,
		statusText: HTTPCode.Unauthorized.StatusText
	},
	[ErrorCode.BadJson]: {
		status: HTTPCode.BadRequest.Status,
		statusText: HTTPCode.BadRequest.StatusText
	},
	[ErrorCode.NotJson]: {
		status: HTTPCode.BadRequest.Status,
		statusText: HTTPCode.BadRequest.StatusText
	},
	[ErrorCode.NotFound]: {
		status: HTTPCode.NotFound.Status,
		statusText: HTTPCode.NotFound.StatusText
	},
	[ErrorCode.LimitExceeded]: {
		status: HTTPCode.TooManyRequests.Status,
		statusText: HTTPCode.TooManyRequests.StatusText
	},
	[ErrorCode.Unrecognized]: {
		status: HTTPCode.NotFound.Status,
		statusText: HTTPCode.NotFound.StatusText
	},
	[ErrorCode.Unknown]: {
		status: HTTPCode.InternalServerError.Status,
		statusText: HTTPCode.InternalServerError.StatusText
	}
});