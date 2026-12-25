import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface FlowSecrets {
	discord?: {
		token?: string;
		clientId?: string;
		client_id?: string;
		guildId?: string;
		guild_id?: string;
	};
	internal?: {
		secret?: string;
		killSwitch?: boolean;
		port?: number;
	};
	flow?: {
		homeserverUrl?: string;
		internalUrl?: string;
		serverName?: string;
		systemPassword?: string;
		storageDirectory?: string;
	};
	id?: {
		oauth?: {
			discord?: { clientId?: string; clientSecret?: string };
			github?: { clientId?: string; clientSecret?: string };
		};
		smtp?: { user?: string; password?: string };
	};
	[key: string]: unknown;
}

export class Secrets {
	static readonly path = path.resolve(import.meta.dirname, "../secrets.json");

	static read(): FlowSecrets {
		try {
			const value: unknown = JSON.parse(readFileSync(Secrets.path, "utf8"));
			if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("The secrets file must contain an object.");
			return value as FlowSecrets;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
			throw new Error(`Could not read secrets from ${Secrets.path}.`, { cause: error });
		}
	}

	static write(secrets: FlowSecrets): void {
		const temporaryPath = `${Secrets.path}.${process.pid}.tmp`;
		writeFileSync(temporaryPath, JSON.stringify(secrets, null, "\t"), { mode: 0o600 });
		renameSync(temporaryPath, Secrets.path);
		chmodSync(Secrets.path, 0o600);
	}
};