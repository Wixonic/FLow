import { createHash, createHmac, randomUUID } from "node:crypto";

import { configuration } from "../config.ts";

export class InternalApiError extends Error {
	readonly status: number;
	readonly payload: unknown;

	constructor(message: string, status: number, payload?: unknown) {
		super(message);
		this.status = status;
		this.payload = payload;
	}
}

export class InternalApiClient {
	readonly baseUrl: string;
	private readonly secret: string;
	private readonly timeoutMilliseconds: number;

	constructor(baseUrl: string, secret: string, timeoutMilliseconds: number = configuration.internal.requestTimeoutMilliseconds) {
		this.baseUrl = baseUrl.replace(/\/+$/, "");
		this.secret = secret;
		this.timeoutMilliseconds = timeoutMilliseconds;
	}

	async health(signal?: AbortSignal): Promise<boolean> {
		try {
			const timeout = AbortSignal.timeout(configuration.internal.healthTimeoutMilliseconds);
			const response = await fetch(`${this.baseUrl}/internal/health`, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
			return response.ok;
		} catch {
			return false;
		}
	}

	async request<T = Record<string, unknown>>(method: string, pathname: string, body?: unknown, signal?: AbortSignal): Promise<T> {
		const payload = body === undefined ? undefined : JSON.stringify(body);
		const headers = this.signHeaders(method, pathname, payload === undefined ? Buffer.alloc(0) : Buffer.from(payload));
		if (payload !== undefined) headers.set("content-type", "application/json");
		return this.send<T>(method, pathname, headers, payload, this.timeoutMilliseconds, signal);
	}

	async upload<T>(pathname: string, bytes: Uint8Array, contentType: string): Promise<T> {
		const headers = this.signHeaders("POST", pathname, Buffer.from(bytes));
		headers.set("content-type", contentType);
		return this.send<T>("POST", pathname, headers, bytes as unknown as RequestInit["body"], configuration.internal.mediaTimeoutMilliseconds);
	}

	private signHeaders(method: string, pathname: string, body: Buffer): Headers {
		// Sign the full path including the query string (uploader, filename, ...), not just the pathname.
		const signedPath = pathname;
		const timestamp = String(Date.now());
		const nonce = randomUUID();
		const bodyHash = createHash("sha256").update(body).digest("hex");
		const signature = createHmac("sha256", this.secret).update(`${method}\n${signedPath}\n${timestamp}\n${nonce}\n${bodyHash}`).digest("hex");
		return new Headers({ "x-flow-timestamp": timestamp, "x-flow-nonce": nonce, "x-flow-signature": signature });
	}

	private async send<T>(method: string, pathname: string, headers: Headers, body: RequestInit["body"], timeoutMilliseconds: number, signal?: AbortSignal): Promise<T> {
		let response: Response;
		try {
			const timeout = AbortSignal.timeout(timeoutMilliseconds);
			response = await fetch(`${this.baseUrl}${pathname}`, { method, headers, body, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
		} catch (error) {
			throw new InternalApiError(`Could not reach the FLow internal API at ${this.baseUrl}.`, 0, error);
		}

		const text = await response.text();
		let payload: unknown = {};
		if (text.trim() !== "") {
			try {
				payload = JSON.parse(text) as unknown;
			} catch {
				payload = { error: text };
			}
		}

		if (!response.ok) {
			const message = typeof payload === "object" && payload !== null && "error" in payload ? String(payload.error) : `Internal API request failed (${response.status}).`;
			throw new InternalApiError(message, response.status, payload);
		}
		return payload as T;
	}
}
