import type { Migration } from "../migration.ts";

import { migration0001 } from "./0001-initial.ts";
import { migration0002 } from "./0002-rooms.ts";
import { migration0003 } from "./0003-e2ee-room-key-backup.ts";
import { migration0004 } from "./0004-forgotten-rooms.ts";

export const migrations: readonly Migration[] = [
	migration0001,
	migration0002,
	migration0003,
	migration0004
];