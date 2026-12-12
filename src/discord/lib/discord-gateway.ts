import type { Logger } from "../../shared/logger.ts";

// Discord Gateway (WebSocket) client over the native WebSocket: hello /
// identify / resume, heartbeat with zombie detection, and automatic
// reconnect with exponential backoff. Dispatches are handed to the
// callback untouched; the bridge service decides what to enqueue.

export interface GatewaySession {
	sessionId: string;
	resumeUrl: string;
	seq: number | null;
};

export interface GatewayCallbacks {
	onDispatch(eventName: string, data: unknown): void;
	onReady?(data: { user: { id: string }; session_id: string; resume_gateway_url: string }): void;
	getSession(): GatewaySession | null;
	setSession(session: GatewaySession | null): void;
};

const gatewayVersion = 10;

// GUILDS | GUILD_MESSAGES | GUILD_MESSAGE_REACTIONS | MESSAGE_CONTENT.
// MESSAGE_CONTENT is privileged: the bot needs "Message Content Intent"
// enabled in the Discord developer portal or message text arrives empty
// (the bridge logs a loud warning when it sees that). GUILD_MEMBERS is
// deliberately not requested; profiles sync from message authors.
export const bridgeIntents = (1 << 0) | (1 << 9) | (1 << 10) | (1 << 15);

const sleep = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

interface GatewayPayload {
	op: number;
	t?: string;
	s?: number | null;
	d?: unknown;
};

export class DiscordGateway {
	private readonly token: string;
	private readonly gatewayUrlProvider: () => Promise<string>;
	private readonly callbacks: GatewayCallbacks;
	private readonly logger: Logger;
	private readonly intents: number;

	private socket: WebSocket | undefined;
	private heartbeatInterval: ReturnType<typeof setInterval> | undefined;
	private heartbeatAcknowledged = true;
	private lastSequence: number | null = null;
	private stopped = false;
	private backoffMilliseconds = 1_000;

	constructor(
		token: string,
		gatewayUrlProvider: () => Promise<string>,
		callbacks: GatewayCallbacks,
		logger: Logger,
		intents: number = bridgeIntents
	) {
		this.token = token;
		this.gatewayUrlProvider = gatewayUrlProvider;
		this.callbacks = callbacks;
		this.logger = logger;
		this.intents = intents;
	};

	async start(): Promise<void> {
		this.stopped = false;
		await this.connectLoop();
	};

	stop(): void {
		this.stopped = true;
		this.clearHeartbeat();
		try {
			this.socket?.close();
		} catch {
			// Already closed.
		}
		this.socket = undefined;
	};

	private async connectLoop(): Promise<void> {
		while (!this.stopped) {
			try {
				const session = this.callbacks.getSession();
				const url = session?.resumeUrl ?? await this.gatewayUrlProvider();
				await this.connect(url);

				if (this.stopped) return;

				this.logger.warn("Discord gateway connection closed; reconnecting.");
			} catch (error) {
				this.logger.warn("Discord gateway connection failed:", error instanceof Error ? error.message : error);
			}

			if (this.stopped) return;

			const wait = this.backoffMilliseconds + Math.random() * 500;
			this.backoffMilliseconds = Math.min(this.backoffMilliseconds * 2, 60_000);
			await sleep(wait);
		}
	};

	private connect(url: string): Promise<void> {
		return new Promise((resolve) => {
			const socket = new WebSocket(`${url}${url.includes("?") ? "&" : "?"}v=${gatewayVersion}&encoding=json`);
			this.socket = socket;
			let settled = false;

			const finish = (): void => {
				if (settled) return;
				settled = true;
				this.clearHeartbeat();
				resolve();
			};

			socket.addEventListener("open", () => {
				this.logger.info("Discord gateway socket open.");
			});

			socket.addEventListener("message", (event) => {
				this.handleMessage(socket, event.data);
			});

			socket.addEventListener("error", () => {
				this.logger.warn("Discord gateway socket error.");
			});

			socket.addEventListener("close", (event) => {
				this.logger.warn(`Discord gateway socket closed (${event.code}).`);
				finish();
			});
		});
	};

	private clearHeartbeat(): void {
		if (this.heartbeatInterval !== undefined) clearInterval(this.heartbeatInterval);
		this.heartbeatInterval = undefined;
	};

	private send(socket: WebSocket, op: number, data?: unknown): void {
		try {
			socket.send(JSON.stringify(data === undefined ? { op } : { op, d: data }));
		} catch (error) {
			this.logger.debug("Discord gateway send failed:", error instanceof Error ? error.message : error);
		}
	};

	private startHeartbeat(socket: WebSocket, intervalMilliseconds: number): void {
		this.clearHeartbeat();
		this.heartbeatAcknowledged = true;

		// First heartbeat after a jittered fraction of the interval,
		// exactly like Discord expects.
		const firstBeat = setTimeout(() => this.beat(socket), Math.random() * intervalMilliseconds);
		firstBeat.unref?.();

		this.heartbeatInterval = setInterval(() => this.beat(socket), intervalMilliseconds);
		this.heartbeatInterval.unref?.();
	};

	private beat(socket: WebSocket): void {
		if (!this.heartbeatAcknowledged) {
			this.logger.warn("Discord gateway heartbeat not acknowledged; forcing reconnect.");
			try {
				socket.close(4000);
			} catch {
				// Already closing.
			}
			return;
		}

		this.heartbeatAcknowledged = false;
		this.send(socket, 1, this.lastSequence);
	};

	private handleMessage(socket: WebSocket, raw: unknown): void {
		let payload: GatewayPayload;

		try {
			payload = JSON.parse(String(raw)) as GatewayPayload;
		} catch {
			this.logger.debug("Ignoring non-JSON gateway frame.");
			return;
		}

		if (typeof payload.s === "number") {
			this.lastSequence = payload.s;

			const session = this.callbacks.getSession();
			if (session) this.callbacks.setSession({ ...session, seq: payload.s });
		}

		switch (payload.op) {
			case 0: {
				const data = payload.d as { user?: { id: string }; session_id?: string; resume_gateway_url?: string } | undefined;

				if (payload.t === "READY" && data?.user && data.session_id && data.resume_gateway_url) {
					this.backoffMilliseconds = 1_000;
					this.callbacks.setSession({
						sessionId: data.session_id,
						resumeUrl: data.resume_gateway_url,
						seq: this.lastSequence
					});
					this.callbacks.onReady?.({
						user: data.user,
						session_id: data.session_id,
						resume_gateway_url: data.resume_gateway_url
					});
				}

				if (payload.t !== undefined) this.callbacks.onDispatch(payload.t, payload.d);
				return;
			}

			case 1:
				this.beat(socket);
				return;

			case 7:
				this.logger.info("Discord requested a gateway reconnect.");
				try {
					socket.close(4001);
				} catch {
					// Already closing.
				}
				return;

			case 9: {
				// Invalid session: resumable only when d is true.
				if (payload.d !== true) this.callbacks.setSession(null);
				try {
					socket.close(4002);
				} catch {
					// Already closing.
				}
				return;
			}

			case 10: {
				const hello = payload.d as { heartbeat_interval?: number } | undefined;
				const interval = hello?.heartbeat_interval ?? 41_250;
				this.startHeartbeat(socket, interval);

				const session = this.callbacks.getSession();

				if (session) {
					this.logger.info("Resuming Discord gateway session.");
					this.send(socket, 6, {
						token: this.token,
						session_id: session.sessionId,
						seq: session.seq ?? this.lastSequence ?? 0
					});
				} else {
					this.logger.info("Identifying with Discord gateway.");
					this.send(socket, 2, {
						token: this.token,
						properties: {
							os: "linux",
							browser: "flow-bridge",
							device: "flow-bridge"
						},
						intents: this.intents
					});
				}
				return;
			}

			case 11:
				this.heartbeatAcknowledged = true;
				return;

			default:
				this.logger.debug(`Ignoring gateway op ${payload.op}.`);
		}
	};
};
