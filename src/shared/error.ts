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
	PreconditionFailed: {
		Status: 412,
		StatusText: "Precondition Failed"
	},
	NotModified: {
		Status: 304,
		StatusText: "Not Modified"
	},
	PayloadTooLarge: {
		Status: 413,
		StatusText: "Payload Too Large"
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
	Unknown: "M_UNKNOWN",
	InvalidParameter: "M_INVALID_PARAM",
	InvalidUsername: "M_INVALID_USERNAME",
	UserInUse: "M_USER_IN_USE",
	RoomInUse: "M_ROOM_IN_USE",
	WeakPassword: "M_WEAK_PASSWORD",
	TooLarge: "M_TOO_LARGE",
	UnknownPosition: "M_UNKNOWN_POS",
	WrongRoomKeysVersion: "M_WRONG_ROOM_KEYS_VERSION",
	InvalidSignature: "M_INVALID_SIGNATURE"
} as const);

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface ErrorResponseOptions {
	errcode?: ErrorCode;
	status?: number;
	statusText?: string;
	headers?: Headers | Record<string, string>;
	cause?: unknown;
	extra?: Record<string, unknown>;
};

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
	[ErrorCode.InvalidParameter]: {
		status: HTTPCode.BadRequest.Status,
		statusText: HTTPCode.BadRequest.StatusText
	},
	[ErrorCode.InvalidUsername]: {
		status: HTTPCode.BadRequest.Status,
		statusText: HTTPCode.BadRequest.StatusText
	},
	[ErrorCode.UserInUse]: {
		status: HTTPCode.BadRequest.Status,
		statusText: HTTPCode.BadRequest.StatusText
	},
	[ErrorCode.RoomInUse]: {
		status: HTTPCode.BadRequest.Status,
		statusText: HTTPCode.BadRequest.StatusText
	},
	[ErrorCode.WeakPassword]: {
		status: HTTPCode.BadRequest.Status,
		statusText: HTTPCode.BadRequest.StatusText
	},
	[ErrorCode.TooLarge]: {
		status: HTTPCode.PayloadTooLarge.Status,
		statusText: HTTPCode.PayloadTooLarge.StatusText
	},
	[ErrorCode.UnknownPosition]: {
		status: HTTPCode.BadRequest.Status,
		statusText: HTTPCode.BadRequest.StatusText
	},
	[ErrorCode.WrongRoomKeysVersion]: {
		status: HTTPCode.Forbidden.Status,
		statusText: HTTPCode.Forbidden.StatusText
	},
	[ErrorCode.InvalidSignature]: {
		status: HTTPCode.BadRequest.Status,
		statusText: HTTPCode.BadRequest.StatusText
	},
	[ErrorCode.Unknown]: {
		status: HTTPCode.InternalServerError.Status,
		statusText: HTTPCode.InternalServerError.StatusText
	}
});