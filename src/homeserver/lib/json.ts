import { ErrorCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";

import { ErrorResponse } from "./route.ts";

export function parseStoredJsonObject(content: string): Record<string, unknown> {
	const value: unknown = JSON.parse(content);

	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Stored JSON is not an object.");

	return value as Record<string, unknown>;
};

export async function readJsonObject(request: Request, allowEmpty: boolean = false): Promise<Record<string, unknown>> {
	const contentType = request.headers.get("content-type");

	if (contentType !== null && !contentType.toLowerCase().includes("application/json")) throw new ErrorResponse("Request body must be JSON.", {
		errcode: ErrorCode.NotJson
	});

	const contentLength = request.headers.get("content-length");

	if (contentLength !== null) {
		const declaredLength = Number(contentLength);

		if (Number.isFinite(declaredLength) && declaredLength > configuration.request.maximumBodyBytes) throw new ErrorResponse("Request body is too large.", {
			errcode: ErrorCode.TooLarge
		});
	}

	let text: string;

	try {
		text = await request.text();
	} catch (error) {
		throw new ErrorResponse("Could not read the request body.", {
			errcode: ErrorCode.BadJson,
			cause: error
		});
	}

	if (Buffer.byteLength(text, "utf8") > configuration.request.maximumBodyBytes) throw new ErrorResponse("Request body is too large.", {
		errcode: ErrorCode.TooLarge
	});

	if (text.trim() === "") {
		if (allowEmpty) return {};

		throw new ErrorResponse("Request body is empty.", {
			errcode: ErrorCode.BadJson
		});
	}

	let value: unknown;

	try {
		value = JSON.parse(text);
	} catch (error) {
		throw new ErrorResponse("Request body is not valid JSON.", {
			errcode: ErrorCode.BadJson,
			cause: error
		});
	}

	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ErrorResponse("Request body must be a JSON object.", {
		errcode: ErrorCode.BadJson
	});

	return value as Record<string, unknown>;
};