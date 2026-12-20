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

	get user() {
		return this.client?.user ?? null;
	}

	getCommand(name: string): BridgeCommand | undefined {
		return this.commands.get(name);
	}

	commandDefinitions(): unknown[] {
		return [...this.commands.values()].map((command) => command.data.toJSON());
	}

	async init(ctx: BridgeContext): Promise<void> {
		this.commands.clear();
		await this.loadCommands();
		await this.loadEvents(ctx);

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
		await this.bindEvents(ctx);

		await this.client.login(ctx.config.discordToken);
	}

	async destroy(): Promise<void> {
		await this.client?.destroy();
		this.client = null;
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
				void event.execute(ctx, ...args).catch((error) => ctx.logger.error(`Event ${event.type} failed:`, error));
			});
		}

		console.log(`[Bridge] Bound ${this.pendingEvents.length} Discord event(s).`);
	}
};