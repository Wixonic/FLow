import type { Migration } from "../migration.ts";

import { migration0001 } from "./0001-initial.ts";
import { migration0002 } from "./0002-rooms.ts";
import { migration0003 } from "./0003-e2ee-room-key-backup.ts";
import { migration0004 } from "./0004-forgotten-rooms.ts";
import { migration0005 } from "./0005-federation.ts";
import { migration0006 } from "./0006-federation-reliability.ts";
import { migration0007 } from "./0007-media-thumbnail-method.ts";
import { migration0008 } from "./0008-media-thumbnail-coalesce.ts";
import { migration0009 } from "./0009-room-directory-and-fallback-keys.ts";
import { migration0010 } from "./0010-sliding-sync.ts";
import { migration0011 } from "./0011-room-tags-account-data.ts";
import { migration0012 } from "./0012-oauth-qr-login.ts";
import { migration0013 } from "./0013-sliding-sync-room-tags-reset.ts";
import { migration0014 } from "./0014-rendezvous-updated-at.ts";
import { migration0015 } from "./0015-media-thumbnail-optimize-frame.ts";
import { migration0016 } from "./0016-presence-flow-fields.ts";
import { migration0017 } from "./0017-moderation.ts";
import { migration0018 } from "./0018-event-origin.ts";
import { migration0019 } from "./0019-openid-tokens.ts";
import { migration0020 } from "./0020-media-thumbnail-extent-background.ts";

export const migrations: readonly Migration[] = [
	migration0001,
	migration0002,
	migration0003,
	migration0004,
	migration0005,
	migration0006,
	migration0007,
	migration0008,
	migration0009,
	migration0010,
	migration0011,
	migration0012,
	migration0013,
	migration0014,
	migration0015,
	migration0016,
	migration0017,
	migration0018,
	migration0019,
	migration0020
];