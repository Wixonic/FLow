import { ErrorCode } from "../../shared/error.ts";
import { HttpBody, HttpBodyLimitError } from "../../shared/http-body.ts";

import { configuration } from "../config.ts";

import { ErrorResponse } from "./route.ts";

export function parseStoredJsonObject(content: string): Record<string, unknown> {
	const value: unknown = JSON.parse(content);

	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Stored JSON is not an object.");

	return value as Record<string, unknown>;
};

export async function readLimitedText(request: Request, maximumBytes: number, tooLargeMessage: string = "Request body is too large."): Promise<string> {
	try {
		return await HttpBody.readText(request, maximumBytes);
	} catch (error) {
		if (error instanceof HttpBodyLimitError) throw new ErrorResponse(tooLargeMessage, {
			errcode: ErrorCode.TooLarge,
			headers: { Connection: "close" },
			cause: error
		});

		throw new ErrorResponse("Could not read the request body.", {
			errcode: ErrorCode.BadJson,
			cause: error
		});
	}
};

export async function readJsonObject(request: Request, allowEmpty: boolean = false): Promise<Record<string, unknown>> {
	const contentType = request.headers.get("content-type");

	if (contentType !== null && !contentType.toLowerCase().includes("application/json")) throw new ErrorResponse("Request body must be JSON.", {
		errcode: ErrorCode.NotJson
	});

	const text = await readLimitedText(request, configuration.request.maximumBodyBytes);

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
