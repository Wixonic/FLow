import { readdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
	ActivityType,
	Client as DiscordClient,
	Events,
	GatewayIntentBits,
	Partials,
	type ChatInputCommandInteraction
} from "discord.js";

import type { BridgeContext } from "./context.ts";

export interface BridgeCommand {
	data: { name: string; toJSON(): unknown };
	execute: (ctx: BridgeContext, interaction: ChatInputCommandInteraction) => Promise<void>;
}

export interface BridgeEvent {
	type: string;
	execute: (ctx: BridgeContext, ...args: any[]) => Promise<void>;
}

// Simplified version of the WixiBot loader: commands and events are plain modules exporting `command` / `event`, discovered from their folders.
export class BridgeDiscordClient {
	client: DiscordClient | null = null;

	private readonly commands = new Map<string, BridgeCommand>();
	private readonly activeEvents = new Set<Promise<void>>();
	private readonly channelChains = new Map<string, Promise<void>>();
	private acceptingEvents = false;
	private destroyTask: Promise<void> | undefined;

	get user() {
		return this.client?.user ?? null;
	}

	getCommand(name: string): BridgeCommand | undefined {
		return this.commands.get(name);
	}

	commandDefinitions(): unknown[] {
		return [...this.commands.values()].map((command) => command.data.toJSON());
	}

	async init(ctx: BridgeContext, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		this.commands.clear();
		await this.loadCommands();
		signal?.throwIfAborted();
		await this.loadEvents(ctx);
		signal?.throwIfAborted();

		this.client = new DiscordClient({
			intents: [
				GatewayIntentBits.Guilds,
				GatewayIntentBits.GuildMessages,
				GatewayIntentBits.MessageContent,
				GatewayIntentBits.GuildModeration,
				// Privileged intent: required for presenceUpdate events
				// (ghost presence sync). Must be enabled in the
				// Developer Portal, like Message Content.
				GatewayIntentBits.GuildPresences
			],
			partials: [Partials.Message, Partials.Channel, Partials.User],
			presence: {
				status: "online",
				activities: [{ name: "Discord ↔ Matrix", type: ActivityType.Watching }]
			}
		});

		this.client.on("error", (error) => ctx.logger.error("Discord client error:", error));

		// Events were bound during loadEvents against a placeholder client reference; rebind them now that the real client exists.
		this.acceptingEvents = true;
		await this.bindEvents(ctx);
		signal?.throwIfAborted();

		if (!signal) {
			await this.client.login(ctx.config.discordToken);
			return;
		}

		const restoreRequests = this.abortStartupRequests(signal);
		const login = this.client.login(ctx.config.discordToken);
		void login.finally(restoreRequests).catch(() => undefined);
		let abort: (() => void) | undefined;
		try {
			await Promise.race([
				login,
				new Promise<never>((_resolve, reject) => {
					abort = () => reject(signal.reason);
					signal.addEventListener("abort", abort, { once: true });
					if (signal.aborted) abort();
				})
			]);
		} finally {
			if (abort) signal.removeEventListener("abort", abort);
		}
	}

	private abortStartupRequests(signal: AbortSignal): () => void {
		if (!this.client) return () => undefined;
		const options = this.client.rest.options;
		const original = options.makeRequest;
		const abortable: typeof original = (url, request) => original.call(options, url, {
			...request,
			signal: request.signal ? AbortSignal.any([signal, request.signal]) : signal
		});
		options.makeRequest = abortable;
		return () => {
			if (options.makeRequest === abortable) options.makeRequest = original;
		};
	}

	async destroy(): Promise<void> {
		if (this.destroyTask) return this.destroyTask;
		this.acceptingEvents = false;
		const task = (async () => {
			await Promise.all(this.activeEvents);
			const client = this.client;
			this.client = null;
			await client?.destroy();
		})();
		this.destroyTask = task;
		try {
			await task;
		} finally {
			if (this.destroyTask === task) this.destroyTask = undefined;
		}
	}

	private async loadCommands(): Promise<void> {
		const directory = path.resolve(import.meta.dirname, "../commands");
		let loaded = 0;

		for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
			if (!entry.isFile() || !(entry.name.endsWith(".ts") || entry.name.endsWith(".js"))) continue;

			const module = await import(pathToFileURL(path.join(directory, entry.name)).href);
			if ("command" in module) {
				const command = module.command as BridgeCommand;
				this.commands.set(command.data.name, command);
				loaded++;
			}
		}

		console.log(`[Bridge] Loaded ${loaded} Discord command(s).`);
	}

	private pendingEvents: BridgeEvent[] = [];

	private async loadEvents(_ctx: BridgeContext): Promise<void> {
		const directory = path.resolve(import.meta.dirname, "../events");
		this.pendingEvents = [];

		for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
			if (!entry.isFile() || !(entry.name.endsWith(".ts") || entry.name.endsWith(".js"))) continue;

			const module = await import(pathToFileURL(path.join(directory, entry.name)).href);
			if ("event" in module) this.pendingEvents.push(module.event as BridgeEvent);
		}
	}

	private async bindEvents(ctx: BridgeContext): Promise<void> {
		if (!this.client) return;

		for (const event of this.pendingEvents) {
			const type = event.type === "ready" ? Events.ClientReady : event.type;
			this.client.on(type as any, (...args: any[]) => {
				if (!this.acceptingEvents) return;
				const first = args[0] as { channelId?: unknown; channel?: { id?: unknown }; id?: unknown; name?: unknown; topic?: unknown } | undefined;
				const channelId = typeof first?.channelId === "string"
					? first.channelId
					: typeof first?.channel?.id === "string"
						? first.channel.id
						: typeof first?.id === "string" && ("name" in (first ?? {}) || "topic" in (first ?? {}))
							? first.id
							: null;
				const previous = channelId ? this.channelChains.get(channelId) : undefined;
				const task = (previous ?? Promise.resolve())
					.then(() => event.execute(ctx, ...args))
					.catch((error) => ctx.logger.error(`Event ${event.type} failed:`, error));
				if (channelId) {
					this.channelChains.set(channelId, task);
					void task.finally(() => {
						if (this.channelChains.get(channelId) === task) this.channelChains.delete(channelId);
					});
				}
				this.activeEvents.add(task);
				void task.finally(() => this.activeEvents.delete(task));
			});
		}

		console.log(`[Bridge] Bound ${this.pendingEvents.length} Discord event(s).`);
	}
};
