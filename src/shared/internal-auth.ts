import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Shared HMAC authentication for the internal (loopback/trusted-process) API
// implemented by `src/homeserver/components/internal.ts` and consumed by
// `src/discord/`. The secret itself only ever travels through the
// FLOW_INTERNAL_SECRET environment variable on both sides.
//
// Signing string (newline-joined, UTF-8):
//   METHOD "\n" PATH "\n" TIMESTAMP "\n" NONCE "\n" SHA256_HEX(raw body)
// PATH is the URL pathname only (no query string). TIMESTAMP is Unix
// milliseconds. The signature is the lowercase hex HMAC-SHA256.

export const INTERNAL_TIMESTAMP_HEADER = "x-flow-internal-timestamp";
export const INTERNAL_NONCE_HEADER = "x-flow-internal-nonce";
export const INTERNAL_SIGNATURE_HEADER = "x-flow-internal-signature";

export const INTERNAL_MAX_SKEW_MS = 60_000;

const noncePattern = /^[A-Za-z0-9_-]{16,128}$/;

export interface InternalSignatureInput {
	method: string;
	path: string;
	timestamp: number;
	nonce: string;
	bodyHash: string;
};

export type InternalVerification =
	| { ok: true }
	| { ok: false; reason: string };

export function internalBodyHash(body: string | Buffer): string {
	return createHash("sha256").update(body).digest("hex");
};

export function internalSignature(secret: string, input: InternalSignatureInput): string {
	const stringToSign = [
		input.method.toUpperCase(),
		input.path,
		String(input.timestamp),
		input.nonce,
		input.bodyHash
	].join("\n");

	return createHmac("sha256", secret).update(stringToSign, "utf8").digest("hex");
};

export function createInternalHeaders(secret: string, method: string, path: string, body: string | Buffer): Record<string, string> {
	const timestamp = Date.now();
	const nonce = randomBytes(16).toString("hex");
	const signature = internalSignature(secret, {
		method,
		path,
		timestamp,
		nonce,
		bodyHash: internalBodyHash(body)
	});

	return {
		[INTERNAL_TIMESTAMP_HEADER]: String(timestamp),
		[INTERNAL_NONCE_HEADER]: nonce,
		[INTERNAL_SIGNATURE_HEADER]: signature
	};
};

export function verifyInternalSignature(
	secret: string,
	input: InternalSignatureInput & { signature: string | null; now?: number }
): InternalVerification {
	const now = input.now ?? Date.now();

	if (!Number.isSafeInteger(input.timestamp) || input.timestamp <= 0) return {
		ok: false,
		reason: "invalid-timestamp"
	};

	if (Math.abs(now - input.timestamp) > INTERNAL_MAX_SKEW_MS) return {
		ok: false,
		reason: "timestamp-skew"
	};

	if (!noncePattern.test(input.nonce)) return {
		ok: false,
		reason: "invalid-nonce"
	};

	if (input.signature === null || input.signature === "") return {
		ok: false,
		reason: "missing-signature"
	};

	const expected = Buffer.from(internalSignature(secret, input), "utf8");
	const provided = Buffer.from(input.signature.toLowerCase(), "utf8");

	if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) return {
		ok: false,
		reason: "bad-signature"
	};

	return { ok: true };
};
