import { ErrorCode, ErrorDefault, HTTPCode } from "../shared/error.ts";
import type { Logger } from "../shared/logger.ts";

export type Path = string;
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type RouteListener = (logger: Logger, request: Request) => Promise<Response | undefined> | Response | undefined;

export interface Route {
	path: Path;
	method: Method;
	listener: RouteListener
};

export interface ErrorResponseOptions {
	errcode?: ErrorCode;
	status?: number;
	statusText?: string;
	cause?: unknown;
	extra?: Record<string, unknown>;
};

export class ErrorResponse extends Error {
	readonly errcode: ErrorCode;
	readonly status: number;
	readonly statusText: string | undefined;
	readonly extra: Record<string, unknown>;

	constructor(message: string, options: ErrorResponseOptions = {}) {
		super(message, {
			cause: options.cause
		});

		this.errcode = options.errcode ?? ErrorCode.Unknown;

		const defaults = ErrorDefault[this.errcode];

		this.status = options.status ?? defaults.status ?? HTTPCode.InternalServerError.Status;

		const httpCode = Object.values(HTTPCode).find((code) => code.Status === this.status);

		this.statusText = options.statusText ?? httpCode?.StatusText ?? defaults.statusText;
		this.extra = options.extra ?? {};
	};

	get content() {
		return {
			errcode: this.errcode,
			error: this.message,
			...this.extra
		};
	};

	toResponse() {
		return Response.json(this.content, {
			status: this.status,
			statusText: this.statusText
		});
	};
};

const parseListener = (listener: RouteListener) => async (logger: Logger, request: Request) => {
	try {
		return await listener(logger, request);
	} catch (error) {
		const parsedError: ErrorResponse =
			error instanceof ErrorResponse ? error : new ErrorResponse(
				`An unexpected error occurred: ${error instanceof Error ? `${error.name} - ${error.message}` : String(error)}`, {
				cause: error
			});
		logger.error("Error:", error);

		return parsedError.toResponse();
	}
};

export const GET = (path: Path, listener: RouteListener): Route => {
	return {
		path,
		method: "GET",
		listener: parseListener(listener)
	};
};

export const POST = (path: Path, listener: RouteListener): Route => {
	return {
		path,
		method: "POST",
		listener: parseListener(listener)
	};
};

export const PUT = (path: Path, listener: RouteListener): Route => {
	return {
		path,
		method: "PUT",
		listener: parseListener(listener)
	};
};

export const PATCH = (path: Path, listener: RouteListener): Route => {
	return {
		path,
		method: "PATCH",
		listener: parseListener(listener)
	};
};

export const DELETE = (path: Path, listener: RouteListener): Route => {
	return {
		path,
		method: "DELETE",
		listener: parseListener(listener)
	};
};