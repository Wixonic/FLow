import type { DatabaseSync } from "node:sqlite";

export interface Migration {
	readonly version: number;
	readonly name: string;
	readonly filePath: string;
	readonly foreignKeys?: "off";
	readonly up: (database: DatabaseSync) => void;
};