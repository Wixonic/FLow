import { PublicNetwork } from "../shared/public-network.ts";

import type { AccountService, MatrixAccountRecord } from "./accounts.ts";
import type { IdConfig } from "./config.ts";
import { IdError, invalidInput } from "./errors.ts";

export interface MatrixLinkerOptions {
	readonly fetch?: typeof fetch;
	readonly timeoutMs?: number;
	readonly allowInsecure?: boolean;
	readonly resolveHost?: (hostname: string, signal: AbortSignal) => Promise<unknown>;
}

const homeserverPattern = /^(?=.{1,255}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/;
const userIdPattern = /^@[^:\s]{1,255}:[^\s]{1,255}$/;

const isLoopbackHost = (hostname: string): boolean => hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";

export const normalizeHomeserver = (raw: unknown): string => {
	if (typeof raw !== "string") throw invalidInput("Enter a valid homeserver.");
	const value = raw.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
	if (!homeserverPattern.test(value)) throw invalidInput("Enter a valid homeserver.");
	return value;
};

export const parseMatrixUserId = (raw: unknown): { userId: string; localpart: string; homeserver: string } => {
	if (typeof raw !== "string") throw invalidInput("Enter a valid Matrix user ID.");
	const userId = raw.trim();
	if (!userIdPattern.test(userId)) throw invalidInput("Enter a valid Matrix user ID.");
	const separator = userId.indexOf(":");
	const localpart = userId.slice(1, separator);
	const homeserver = userId.slice(separator + 1).toLowerCase();
	if (localpart === "" || !homeserverPattern.test(homeserver)) throw invalidInput("Enter a valid Matrix user ID.");
	return { userId: `@${localpart}:${homeserver}`, localpart, homeserver };
};

export class MatrixLinker {
	private readonly service: AccountService;
	private readonly config: IdConfig;
	private readonly fetchImpl: typeof fetch;
	private readonly timeoutMs: number;
	private readonly allowInsecure: boolean;
	private readonly resolveHost: (hostname: string, signal: AbortSignal) => Promise<unknown>;

	constructor(service: AccountService, config: IdConfig, options: MatrixLinkerOptions = {}) {
		this.service = service;
		this.config = config;
		this.fetchImpl = options.fetch ?? globalThis.fetch;
		this.timeoutMs = options.timeoutMs ?? 8_000;
		this.allowInsecure = options.allowInsecure ?? false;
		this.resolveHost = options.resolveHost ?? ((hostname, signal) => PublicNetwork.resolve(hostname, signal));
	}

	private originFor(homeserver: string): URL {
		const parsed = new URL(`https://${homeserver}`);
		const hostname = parsed.hostname.toLowerCase();
		if (isLoopbackHost(hostname)) {
			if (!this.allowInsecure) throw new IdError("MATRIX_LINK_FAILED", 400, "Homeserver must use HTTPS.");
			return new URL(`http://${homeserver}`);
		}
		return parsed;
	}

	private async assertPublicHost(url: URL): Promise<void> {
		if (this.allowInsecure) return;
		const hostname = PublicNetwork.normalizeHostname(url.hostname);
		try {
			await this.resolveHost(hostname, AbortSignal.timeout(this.timeoutMs));
		} catch {
			throw new IdError("MATRIX_LINK_FAILED", 400, "Homeserver must resolve to a public address over HTTPS.");
		}
	}

	private async fetchValidated(url: string, init: RequestInit): Promise<Response> {
		let current = url;
		let headers = new Headers(init.headers);
		for (let hop = 0; hop <= 3; hop++) {
			await this.assertPublicHost(new URL(current));
			const response = await this.fetchImpl(current, { ...init, headers, redirect: "manual" });
			if (response.status < 300 || response.status >= 400) return response;
			const location = response.headers.get("location");
			if (!location) return response;
			const next = new URL(location, current);
			next.username = "";
			next.password = "";
			if (next.protocol !== "https:" && !(next.protocol === "http:" && this.allowInsecure)) {
				throw new IdError("MATRIX_LINK_FAILED", 400, "Homeserver redirect must use HTTPS.");
			}
			if (next.origin !== new URL(current).origin) headers.delete("authorization");
			current = next.toString();
		}
		throw new IdError("MATRIX_LINK_FAILED", 400, "Homeserver redirected too many times.");
	}

	private validateBaseUrl(raw: string): string {
		let url: URL;
		try {
			url = new URL(raw);
		} catch {
			throw new IdError("MATRIX_LINK_FAILED", 400, "The homeserver returned an invalid base URL.");
		}
		if (url.username !== "" || url.password !== "") throw new IdError("MATRIX_LINK_FAILED", 400, "The homeserver returned an invalid base URL.");
		if (url.protocol === "http:") {
			if (!isLoopbackHost(url.hostname) && !this.allowInsecure) throw new IdError("MATRIX_LINK_FAILED", 400, "Homeserver must use HTTPS.");
		} else if (url.protocol !== "https:") {
			throw new IdError("MATRIX_LINK_FAILED", 400, "The homeserver returned an invalid base URL.");
		}
		return url.toString().replace(/\/+$/, "");
	}

	async resolveBaseUrl(rawHomeserver: string): Promise<string> {
		const homeserver = normalizeHomeserver(rawHomeserver);
		const origin = this.originFor(homeserver);
		try {
			const response = await this.fetchValidated(`${origin.origin}/.well-known/matrix/client`, {
				headers: { accept: "application/json", "user-agent": "FLow-ID" },
				signal: AbortSignal.timeout(this.timeoutMs)
			});
			if (response.ok) {
				const body = await response.json() as { "m.homeserver"?: { base_url?: unknown } };
				if (typeof body?.["m.homeserver"]?.base_url === "string") {
					const baseUrl = this.validateBaseUrl(body["m.homeserver"].base_url);
					await this.assertPublicHost(new URL(baseUrl));
					return baseUrl;
				}
			}
		} catch (error) {
			if (error instanceof IdError) throw error;
			// Fall back to the homeserver origin when well-known is unavailable.
		}
		return origin.toString().replace(/\/+$/, "");
	}

	async verifyOpenIdProof(input: { homeserver: unknown; userId: unknown; openidToken: unknown }): Promise<{ homeserver: string; userId: string }> {
		const homeserver = normalizeHomeserver(input.homeserver);
		const parsedUser = parseMatrixUserId(input.userId);
		if (parsedUser.homeserver !== homeserver) throw invalidInput("The Matrix user ID does not belong to this homeserver.");
		const token = input.openidToken;
		if (typeof token !== "string" || token.length < 8 || token.length > 4096 || /[\u0000-\u0020\u007f]/.test(token)) {
			throw invalidInput("Enter a valid Matrix OpenID token.");
		}

		let baseUrl: string;
		try {
			baseUrl = await this.resolveBaseUrl(homeserver);
		} catch (error) {
			if (error instanceof IdError) throw error;
			throw new IdError("MATRIX_LINK_FAILED", 400, "Could not reach the homeserver.");
		}

		let response: Response;
		try {
			const endpoint = new URL("/_matrix/federation/v1/openid/userinfo", baseUrl);
			endpoint.searchParams.set("access_token", token);
			response = await this.fetchValidated(endpoint.toString(), {
				headers: {
					accept: "application/json",
					authorization: `Bearer ${token}`,
					"user-agent": "FLow-ID"
				},
				signal: AbortSignal.timeout(this.timeoutMs)
			});
		} catch {
			throw new IdError("MATRIX_LINK_FAILED", 400, "Could not verify ownership with Matrix OpenID.");
		}

		if (!response.ok) throw new IdError("MATRIX_LINK_FAILED", 400, "The homeserver rejected the OpenID proof.");
		let body: { sub?: unknown };
		try {
			body = await response.json() as { sub?: unknown };
		} catch {
			throw new IdError("MATRIX_LINK_FAILED", 400, "The homeserver returned an invalid OpenID response.");
		}
		if (typeof body.sub !== "string" || body.sub.trim().toLowerCase() !== parsedUser.userId.toLowerCase()) {
			throw new IdError("MATRIX_LINK_FAILED", 400, "The homeserver returned a different Matrix account.");
		}
		return { homeserver, userId: parsedUser.userId };
	}

	async link(accountId: string, input: { homeserver: unknown; userId: unknown; openidToken: unknown }): Promise<MatrixAccountRecord> {
		const proof = await this.verifyOpenIdProof(input);
		return this.service.linkMatrixAccount(accountId, proof);
	}

	localMatrixUserId(handle: string): string {
		return `@${handle}:${this.config.matrixServerName}`;
	}
}

export const matrixLinkerUsesConfig = (config: IdConfig): string => config.matrixServerName;
