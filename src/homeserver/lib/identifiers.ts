import { configuration } from "../config.ts";

export interface ParsedIdentifier {
	localpart: string;
	serverName: string;
};

export interface ParsedRoomIdentifier {
	localpart: string;
	serverName: string | undefined;
};

const serverNamePattern = /^(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::[0-9]{1,5})?$/;
const opaqueRoomIdentifierPattern = /^[A-Za-z0-9_-]{1,255}$/;

export class Identifiers {
	static isLocalServer(serverName: string): boolean {
		return Identifiers.normalizeServerName(serverName) === configuration.server.name;
	};

	static normalizeServerName(serverName: string): string {
		return serverName.trim().toLowerCase();
	};

	static validateServerName(value: unknown): string {
		if (typeof value !== "string") throw new Error("The server name must be a string.");

		const serverName = Identifiers.normalizeServerName(value);

		if (serverName.length === 0 || serverName.length > 255 || !serverNamePattern.test(serverName)) throw new Error("Invalid server name.");

		return serverName;
	};

	static parseUserIdentifier(identifier: string): ParsedIdentifier | undefined {
		return Identifiers.parse(identifier, "@");
	};

	static parseRoomIdentifier(identifier: string): ParsedRoomIdentifier | undefined {
		const colonParsed = Identifiers.parse(identifier, "!");

		if (colonParsed) return colonParsed;

		if (!identifier.startsWith("!")) return undefined;

		const localpart = identifier.slice(1);

		if (!opaqueRoomIdentifierPattern.test(localpart)) return undefined;

		return {
			localpart,
			serverName: undefined
		};
	};

	static parseAlias(identifier: string): ParsedIdentifier | undefined {
		return Identifiers.parse(identifier, "#");
	};

	static serverNameOf(identifier: string): string | undefined {
		if (identifier.startsWith("@")) return Identifiers.parseUserIdentifier(identifier)?.serverName;
		if (identifier.startsWith("!")) return Identifiers.parseRoomIdentifier(identifier)?.serverName;
		if (identifier.startsWith("#")) return Identifiers.parseAlias(identifier)?.serverName;

		return undefined;
	};

	static buildUserIdentifier(localpart: string, serverName: string): string {
		return `@${localpart}:${Identifiers.normalizeServerName(serverName)}`;
	};

	static buildRoomIdentifier(identifier: string, serverName: string): string {
		return `!${identifier}:${Identifiers.normalizeServerName(serverName)}`;
	};

	static buildAlias(localpart: string, serverName: string): string {
		return `#${localpart}:${Identifiers.normalizeServerName(serverName)}`;
	};

	private static parse(identifier: string, sigil: string): ParsedIdentifier | undefined {
		if (!identifier.startsWith(sigil)) return undefined;

		const separator = identifier.indexOf(":", 1);

		if (separator <= 1 || separator === identifier.length - 1) return undefined;

		return {
			localpart: identifier.slice(1, separator),
			serverName: Identifiers.normalizeServerName(identifier.slice(separator + 1))
		};
	};
};