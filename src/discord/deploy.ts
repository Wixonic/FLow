import { loadConfig } from "./config.ts";
import { BridgeDiscordClient } from "./lib/discord-client.ts";

// One-shot registration of the /bridge slash commands. Normal startup in main.ts also registers them; this script is handy to force a refresh.
const config = loadConfig();

if (!config.discordToken) throw new Error("Missing Discord token (secrets.json -> discord.token).");

const discord = new BridgeDiscordClient();

// Minimal context: command registration only needs the loaded definitions.
const ctx = {
	config,
	logger: console as any
} as any;

try {
	await discord.init(ctx);
	const applicationId = config.discordApplicationId ?? discord.client?.application?.id;
	if (!applicationId || !discord.client) throw new Error("Discord application not found after login.");

	const definitions = discord.commandDefinitions();
	const route = config.discordGuildId ? `/applications/${applicationId}/guilds/${config.discordGuildId}/commands` : `/applications/${applicationId}/commands`;

	await discord.client.rest.put(route as any, { body: definitions });
	console.log(`Commands registered (${config.discordGuildId ? "guild" : "global"}).`);
} finally {
	await discord.destroy().catch(() => undefined);
}