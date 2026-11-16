import { ErrorCode, ErrorDefault, HTTPCode } from "../../shared/error.ts";
import { Freezer } from "../../shared/freezer.ts";
import type { Logger } from "../../shared/logger.ts";

import type { Server } from "../components/server.ts";
import type { HomeserverRequest } from "./request.ts";

export type Path = string;
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";

export type RouteParameters = Record<string, string>;

export type RouteListener = (
	logger: Logger,
	server: Server,
	request: HomeserverRequest,
	parameters: RouteParameters
) => Promise<Response | undefined> | Response | undefined;

export interface ErrorResponseOptions {
	errcode?: ErrorCode;
	status?: number;
	statusText?: string;
	headers?: Headers | Record<string, string>;
	cause?: unknown;
	extra?: Record<string, unknown>;
};

export class ErrorResponse extends Error {
	readonly errcode: ErrorCode;
	readonly status: number;
	readonly statusText: string | undefined;
	readonly headers: Headers;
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
		this.headers = new Headers(options.headers);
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
		const response = Response.json(this.content, {
			status: this.status,
			statusText: this.statusText
		});

		this.headers.forEach((value, name) => response.headers.set(name, value));

		return response;
	};
};

export const RouteStatus = Freezer.deepFreeze({
	Matched: "matched",
	MethodNotAllowed: "method_not_allowed",
	NotFound: "not_found"
} as const);

export type RouteStatus = (typeof RouteStatus)[keyof typeof RouteStatus];

export class Route {
	readonly path: Path;
	readonly method: Method;
	readonly listener: RouteListener;
	readonly rateLimited: boolean;
	readonly requiresAuthentication: boolean;

	private constructor(path: Path, method: Method, listener: RouteListener, rateLimited: boolean, requiresAuthentication: boolean) {
		this.path = path;
		this.method = method;
		this.listener = listener;
		this.rateLimited = rateLimited;
		this.requiresAuthentication = requiresAuthentication;
	};

	static get(path: Path, listener: RouteListener, rateLimited: boolean = true, requiresAuthentication: boolean = true): Route {
		return Route.create("GET", path, listener, rateLimited, requiresAuthentication);
	};

	static post(path: Path, listener: RouteListener, rateLimited: boolean = true, requiresAuthentication: boolean = true): Route {
		return Route.create("POST", path, listener, rateLimited, requiresAuthentication);
	};

	static put(path: Path, listener: RouteListener, rateLimited: boolean = true, requiresAuthentication: boolean = true): Route {
		return Route.create("PUT", path, listener, rateLimited, requiresAuthentication);
	};

	static patch(path: Path, listener: RouteListener, rateLimited: boolean = true, requiresAuthentication: boolean = true): Route {
		return Route.create("PATCH", path, listener, rateLimited, requiresAuthentication);
	};

	static delete(path: Path, listener: RouteListener, rateLimited: boolean = true, requiresAuthentication: boolean = true): Route {
		return Route.create("DELETE", path, listener, rateLimited, requiresAuthentication);
	};

	private static create(method: Method, path: Path, listener: RouteListener, rateLimited: boolean, requiresAuthentication: boolean): Route {
		return new Route(path, method, Route.parseListener(listener), rateLimited, requiresAuthentication);
	};

	private static parseListener(listener: RouteListener): RouteListener {
		return async (logger, server, request, parameters) => {
			try {
				return await listener(logger, server, request, parameters);
			} catch (error) {
				const parsedError: ErrorResponse =
					error instanceof ErrorResponse ? error : new ErrorResponse(
						`An unexpected error occurred: ${error instanceof Error ? `${error.name} - ${error.message}` : String(error)}`, {
						cause: error
					});

				if (parsedError.status >= HTTPCode.InternalServerError.Status) logger.error("Error:", error);
				else logger.debug(`Request rejected with ${parsedError.errcode}.`);

				return parsedError.toResponse();
			}
		};
	};
};

type RouteSegment =
	| { type: "static"; value: string }
	| { type: "parameter"; name: string };

interface CompiledRoute extends Route {
	segments: RouteSegment[];
	staticSegmentCount: number;
};

export type RouteMatch =
	| { status: typeof RouteStatus.Matched; route: Route; parameters: RouteParameters }
	| { status: typeof RouteStatus.MethodNotAllowed }
	| { status: typeof RouteStatus.NotFound };

export class Router {
	private readonly routes: CompiledRoute[] = [];

	add(route: Route): boolean {
		const compiled = Router.compileRoute(route);
		const existingIndex = this.routes.findIndex((existing) => {
			return existing.method === compiled.method && Router.samePattern(existing.segments, compiled.segments);
		});

		if (existingIndex === -1) this.routes.push(compiled);
		else this.routes[existingIndex] = compiled;

		// Static segments win over parameters when both can match a request.
		this.routes.sort((left, right) => right.staticSegmentCount - left.staticSegmentCount);

		return existingIndex === -1;
	};

	match(method: Method, pathname: string): RouteMatch {
		const parts = Router.splitPath(pathname);
		let pathMatched = false;

		for (const route of this.routes) {
			const parameters = Router.matchSegments(route.segments, parts);

			if (!parameters) continue;

			pathMatched = true;

			if (route.method === method) return {
				status: RouteStatus.Matched,
				route,
				parameters
			};
		}

		return pathMatched ? { status: RouteStatus.MethodNotAllowed } : { status: RouteStatus.NotFound };
	};

	private static splitPath(pathname: string): string[] {
		const normalized = pathname.replace(/\/+$/, "");
		if (normalized === "") return [];
		return normalized.replace(/^\/+/, "").split("/");
	};

	private static compileRoute(route: Route): CompiledRoute {
		const segments = Router.splitPath(route.path).map((part): RouteSegment => {
			if (part.startsWith(":")) {
				const name = part.slice(1);

				if (!name) throw new Error(`Invalid route "${route.method} ${route.path}": empty parameter name.`);

				return { type: "parameter", name };
			}

			return { type: "static", value: part };
		});

		return {
			...route,
			segments,
			staticSegmentCount: segments.filter((segment) => segment.type === "static").length
		};
	};

	private static matchSegments(pattern: RouteSegment[], parts: string[]): RouteParameters | undefined {
		if (pattern.length !== parts.length) return undefined;

		const parameters: RouteParameters = {};

		for (let index = 0; index < pattern.length; index++) {
			const segment = pattern[index];
			const part = parts[index];

			if (!segment || part === undefined || part === "") return undefined;

			if (segment.type === "static") {
				if (segment.value !== part) return undefined;
				continue;
			}

			try {
				parameters[segment.name] = decodeURIComponent(part);
			} catch {
				return undefined;
			}
		}

		return parameters;
	};

	private static samePattern(left: RouteSegment[], right: RouteSegment[]): boolean {
		if (left.length !== right.length) return false;

		return left.every((segment, index) => {
			const other = right[index];

			if (!other || other.type !== segment.type) return false;
			if (segment.type === "static" && other.type === "static") return segment.value === other.value;

			return true;
		});
	};
};