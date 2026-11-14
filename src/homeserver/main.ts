import { ErrorCode, HTTPCode } from "../shared/error.ts";
import { logger, type Logger } from "../shared/logger.ts";

import { GET, POST, PUT, PATCH, DELETE, ErrorResponse, type Method, type Path, type Route, type RouteListener } from "./route.ts";


const routes: Route[] = [
	GET("/_matrix/client/versions", () => Response.json({
		versions: Server.versions
	}))
];

class Server {
	static readonly versions = ["v1.19"] as const;

	private logger: Logger;

	protected routes: Map<Path, Map<Method, RouteListener>> = new Map();

	constructor() {
		this.logger = logger.clone("[Homeserver]");

		for (const route of routes) {
			let endpoint: Map<Method, RouteListener>;

			if (this.routes.has(route.path)) {
				endpoint = this.routes.get(route.path) as Map<Method, RouteListener>;
				if (endpoint.has(route.method)) this.logger.warn(`Endpoint "${route.method} ${route.path}" overwritten.`);
			} else endpoint = new Map();

			endpoint.set(route.method, route.listener);
			this.routes.set(route.path, endpoint);
			this.logger.debug(`Endpoint "${route.method} ${route.path}" added.`);
		}

		this.logger.info("Ready.");
	};

	async handle(logger: Logger, request: Request): Promise<Response> {
		const url = new URL(request.url);
		const path: Path = url.pathname;
		const method = request.method.toUpperCase() as Method;

		logger.debug(`Handling request for "${method} ${path}"`);

		const endpoint = this.routes.get(path);

		if (!endpoint) {
			logger.debug(`No handler found for "${method} ${path}".`);
			return new ErrorResponse(`No handler found for "${method} ${path}".`, {
				errcode: ErrorCode.Unknown,
				status: HTTPCode.NotFound.Status
			}).toResponse();
		}

		const route = endpoint.get(method);

		if (!route) {
			logger.debug(`Method "${method}" not allowed for "${path}".`);
			return new ErrorResponse(`Method "${method}" not allowed for "${path}".`, {
				errcode: ErrorCode.Unknown,
				status: HTTPCode.MethodNotAllowed.Status
			}).toResponse();
		}

		try {
			const response = await route(logger.clone("[Homeserver]"), request);

			return response ?? new ErrorResponse(`No response returned for "${method} ${path}".`, {
				errcode: ErrorCode.Unknown
			}).toResponse();
		} catch (error) {
			logger.error(`Error while handling request for "${method} ${path}":`, error);

			return new ErrorResponse("Internal Server Error", {
				errcode: ErrorCode.Unknown,
				cause: error
			}).toResponse();
		}
	};
};

export const server = new Server();