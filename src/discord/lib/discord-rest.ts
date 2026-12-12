import type { Logger } from "../../shared/logger.ts";

import type { DiscordChannel, DiscordGuild, DiscordMessage, DiscordUser } from "./types.ts";

// Minimal Discord REST client over fetch: bot-token auth, 429/backoff
// retries honoring Discord's rate-limit fields. Attachment downloads go
// through download() without the bot token (CDN URLs are signed; leaking
// the token to a third-party host would be worse than useless).

const apiBaseUrl = "https://discord.com/api/v10";

const sleep = (milliseconds: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, milliseconds));

export class DiscordRest {
	private readonly token: string;
	private readonly logger: Logger;

	constructor(token: string, logger: Logger) {
		this.token = token;
		this.logger = logger;
	};

	async getGatewayBot(): Promise<{ url: string }> {
		return this.request<{ url: string }>("GET", "/gateway/bot");
	};

	async getUser(userId: string): Promise<DiscordUser> {
		return this.request<DiscordUser>("GET", `/users/${userId}`);
	};

	async getCurrentUser(): Promise<DiscordUser> {
		return this.request<DiscordUser>("GET", "/users/@me");
	};

	async getCurrentUserGuilds(): Promise<Array<{ id: string; name: string; owner?: boolean }>> {
		return this.request<Array<{ id: string; name: string; owner?: boolean }>>("GET", "/users/@me/guilds");
	};

	async getGuildMember(guildId: string, userId: string): Promise<{ roles?: string[] }> {
		return this.request<{ roles?: string[] }>("GET", `/guilds/${guildId}/members/${userId}`);
	};

	async getGuildChannels(guildId: string): Promise<DiscordChannel[]> {
		return this.request<DiscordChannel[]>("GET", `/guilds/${guildId}/channels`);
	};

	// Register (overwrite) the bot's application commands in one guild.
	// Guild commands propagate instantly, unlike global ones (~1h).
	async registerGuildCommands(applicationId: string, guildId: string, commands: unknown[]): Promise<void> {
		await this.request("PUT", `/applications/${applicationId}/guilds/${guildId}/commands`, commands);
	};

	// Acknowledge an interaction with a deferred response (the follow-up
	// edit below is what the user actually sees).
	async deferInteraction(interactionId: string, token: string): Promise<void> {
		await this.request("POST", `/interactions/${interactionId}/${token}/callback`, { type: 5 });
	};

	async editInteractionResponse(applicationId: string, token: string, content: string): Promise<void> {
		await this.request("PATCH", `/webhooks/${applicationId}/${token}/messages/@original`, { content: content.slice(0, 2_000) });
	};

	async getChannel(channelId: string): Promise<DiscordChannel> {
		return this.request<DiscordChannel>("GET", `/channels/${channelId}`);
	};

	async getGuild(guildId: string): Promise<DiscordGuild> {
		return this.request<DiscordGuild>("GET", `/guilds/${guildId}`);
	};

	async getMessage(channelId: string, messageId: string): Promise<DiscordMessage> {
		return this.request<DiscordMessage>("GET", `/channels/${channelId}/messages/${messageId}`);
	};

	async fetchMessages(channelId: string, options: { before?: string; limit?: number } = {}): Promise<DiscordMessage[]> {
		const parameters = new URLSearchParams();
		parameters.set("limit", String(Math.min(Math.max(options.limit ?? 100, 1), 100)));
		if (options.before !== undefined) parameters.set("before", options.before);

		return this.request<DiscordMessage[]>("GET", `/channels/${channelId}/messages?${parameters.toString()}`);
	};

	async download(url: string): Promise<{ bytes: Uint8Array; contentType: string }> {
		let lastError: Error | undefined;

		for (let attempt = 0; attempt < 4; attempt++) {
			try {
				const response = await fetch(url);

				if (response.status === 429) {
					await sleep(1_000 * (attempt + 1));
					continue;
				}

				if (!response.ok) throw new Error(`Download failed (${response.status}) for ${url}`);

				return {
					bytes: new Uint8Array(await response.arrayBuffer()),
					contentType: response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() || "application/octet-stream"
				};
			} catch (error) {
				lastError = error instanceof Error ? error : new Error(String(error));
				await sleep(500 * 2 ** attempt);
			}
		}

		throw lastError ?? new Error(`Download failed for ${url}`);
	};

	private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
		let lastError: Error | undefined;

		for (let attempt = 0; attempt < 6; attempt++) {
			let response: Response;

			try {
				response = await fetch(`${apiBaseUrl}${path}`, {
					method,
					headers: {
						authorization: `Bot ${this.token}`,
						...(body === undefined ? {} : { "content-type": "application/json" })
					},
					body: body === undefined ? undefined : JSON.stringify(body)
				});
			} catch (error) {
				lastError = error instanceof Error ? error : new Error(String(error));
				await sleep(Math.min(1_000 * 2 ** attempt, 30_000));
				continue;
			}

			if (response.status === 429) {
				const body = await response.json().catch(() => ({})) as { retry_after?: number };
				const retryAfterSeconds = body.retry_after
					?? Number(response.headers.get("retry-after") ?? "1");
				const waitMilliseconds = Math.min(Math.max(retryAfterSeconds * 1_000, 250), 60_000);

				this.logger.debug(`Discord rate-limited on ${method} ${path}; waiting ${waitMilliseconds} ms.`);
				await sleep(waitMilliseconds);
				continue;
			}

			if (response.status >= 500) {
				await sleep(Math.min(1_000 * 2 ** attempt, 30_000));
				continue;
			}

			if (!response.ok) {
				const body = await response.json().catch(() => ({})) as { message?: string; code?: number };
				throw new Error(`Discord API ${method} ${path} failed (${response.status}${body.code !== undefined ? `, code ${body.code}` : ""}): ${body.message ?? "unknown error"}`);
			}

			if (response.status === 204) return null as T;

			return await response.json() as T;
		}

		throw lastError ?? new Error(`Discord API ${method} ${path} failed after retries`);
	};
};
