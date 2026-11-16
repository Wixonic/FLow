import { ErrorCode, HTTPCode } from "../../shared/error.ts";
import { Freezer } from "../../shared/freezer.ts";
import { logger, type Logger } from "../../shared/logger.ts";

import { configuration } from "../config.ts";
import { BaseComponent } from "../lib/base.ts";
import { RateLimiter } from "../lib/rate-limit.ts";
import { HomeserverRequestAugmentation, type HomeserverRequest } from "../lib/request.ts";
import { ErrorResponse, Route, RouteStatus, Router, type RouteParameters } from "../lib/route.ts";

import { Client } from "./client.ts";

export class Server extends BaseComponent {
	private static readonly routes: readonly Route[] = Freezer.deepFreeze([
		Route.get("/_matrix/client/versions", (logger, server) => Response.json({
			unstable_features: server.unstableFeatures,
			versions: server.versions
		}), false, false),
		Route.get("/_matrix/client/v3/login", (logger, server) => Response.json({
			flows: []
		}), true, false)
	]);

	readonly versions = configuration.server.versions;

	readonly unstableFeatures = configuration.server.unstableFeatures;

	private readonly router = new Router();

	private readonly sourceAddressRateLimiter = new RateLimiter(configuration.rateLimiting.sourceAddress);

	private readonly accountRateLimiter = new RateLimiter(configuration.rateLimiting.account);

	constructor(inheritedLogger?: Logger) {
		super(inheritedLogger ?? logger.clone("[Homeserver]"));

		for (const route of Server.routes) {
			if (this.router.add(route)) this.logger.debug(`Endpoint "${route.method} ${route.path}" added.`);
			else this.logger.warn(`Endpoint "${route.method} ${route.path}" overwritten.`);
		}

		this.logger.info("Ready.");
	};

	async handle(logger: Logger, rawRequest: Request): Promise<Response> {
		const request = HomeserverRequestAugmentation.augment(rawRequest);
		logger = logger.clone(`[Homeserver] [Request ${request.id}]`);

		const match = this.router.match(request.method, request.path);

		switch (match.status) {
			case RouteStatus.NotFound:
				logger.debug(`No handler found for "${request.method} ${request.path}".`);
				return new ErrorResponse(`No handler found for "${request.method} ${request.path}".`, {
					errcode: ErrorCode.NotFound,
					status: HTTPCode.NotFound.Status
				}).toResponse();

			case RouteStatus.MethodNotAllowed:
				logger.debug(`Method "${request.method}" not allowed for "${request.path}".`);
				return new ErrorResponse(`Method "${request.method}" not allowed for "${request.path}".`, {
					errcode: ErrorCode.Unrecognized,
					status: HTTPCode.MethodNotAllowed.Status
				}).toResponse();

			case RouteStatus.Matched:
				return this.handleRoute(logger, match.route, request, match.parameters);
		}
	};

	private async handleRoute(logger: Logger, route: Route, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		try {
			const rateLimited = route.rateLimited && configuration.rateLimiting.enabled;

			if (rateLimited) this.enforceRateLimit(this.sourceAddressRateLimiter, `sourceAddress:${HomeserverRequestAugmentation.getClientAddress(request)}`);

			await Client.authenticate(request);

			if (rateLimited && request.client) this.enforceRateLimit(this.accountRateLimiter, `account:${request.client.userIdentifier}`);

			if (route.requiresAuthentication && !request.client) throw new ErrorResponse("Missing access token.", {
				errcode: ErrorCode.MissingToken,
				status: HTTPCode.Unauthorized.Status,
				statusText: HTTPCode.Unauthorized.StatusText
			});

			logger.debug(`Handling request for "${request.method} ${request.path}".`);

			const response = await route.listener(logger, this, request, parameters);

			return response ?? new ErrorResponse(`No response returned for "${request.method} ${request.path}".`, {
				errcode: ErrorCode.Unknown
			}).toResponse();
		} catch (error) {
			const parsedError: ErrorResponse =
				error instanceof ErrorResponse ? error : new ErrorResponse(
					`An unexpected error occurred: ${error instanceof Error ? `${error.name} - ${error.message}` : String(error)}`, {
					cause: error
				});

			if (parsedError.status >= HTTPCode.InternalServerError.Status) logger.error(`Error while handling request for "${request.method} ${request.path}":`, error);
			else logger.debug(`Request for "${request.method} ${request.path}" rejected with ${parsedError.errcode}.`);

			return parsedError.toResponse();
		}
	};

	private enforceRateLimit(limiter: RateLimiter, key: string): void {
		const result = limiter.consume(key);

		if (result.allowed) return;

		throw new ErrorResponse("Too many requests.", {
			errcode: ErrorCode.LimitExceeded,
			status: HTTPCode.TooManyRequests.Status,
			statusText: HTTPCode.TooManyRequests.StatusText,
			headers: {
				"Retry-After": String(Math.max(1, Math.ceil(result.retryAfterMilliseconds / 1000)))
			},
			extra: {
				retry_after_ms: result.retryAfterMilliseconds
			}
		});
	};
};