import type { DatabaseSync } from "node:sqlite";

export interface Migration {
	readonly version: number;
	readonly name: string;
	readonly filePath: string;
	readonly up: (database: DatabaseSync) => void;
};