# FLow: Homeserver Specification

| | |
|---|---|
| **Status** | Draft for implementation |
| **Version** | 1.0 |
| **Last updated** | 2026-11-27 |
| **Scope** | Matrix Client-Server API subset required for Element compatibility |
| **Out of scope** | Federation, SSO, voice/video, mobile apps, custom media restore |

---

## 1. Purpose

This document defines the behaviour of the FLow homeserver before implementation.

The goal is a local-only Matrix homeserver that Element Web and Element Desktop can use without patching:

- sign in with a password;
- synchronise rooms and timelines;
- create rooms, invite members, send messages;
- upload and download media;
- use end-to-end encryption.

The server follows the Matrix specification wherever a standard behaviour exists. Custom FLow features are added only when the standard cannot cover the need.

---

## 2. Compatibility target

| Item | Decision |
|---|---|
| Client | Element Web and Element Desktop |
| API | Matrix Client-Server API, starting at `v1.1` |
| Room version | `10` only |
| Federation | Disabled |
| Server name | `flow.wixonic.fr` |
| Base URL | `https://api.flow.wixonic.fr` |
| Development URL | `http://localhost:3073` |
| Media | Standard Matrix media API, no custom restore endpoint |
| Event signatures | Not signed in the first implementation |

`/_matrix/client/versions` advertises `v1.1` at first. Later spec versions are added only when their cumulative endpoints are implemented.

---

## 3. Naming and discovery

### 3.1 Identifiers

| Type | Format | Example |
|---|---|---|
| User | `@localpart:flow.wixonic.fr` | `@alice:flow.wixonic.fr` |
| Room | `!opaque:flow.wixonic.fr` | `!AbCdEfGhIjKlMnOpQr:flow.wixonic.fr` |
| Alias | `#localpart:flow.wixonic.fr` | `#general:flow.wixonic.fr` |
| Event | `$reference-hash` | `$base64url` |
| Media | `mxc://flow.wixonic.fr/media-identifier` | `mxc://flow.wixonic.fr/AbCdEf...` |

Room identifiers and media identifiers are opaque random values. Clients must not parse them.

### 3.2 Localparts

The localpart is the part before the colon in a user identifier. It is not the display name.

Rules:

- lowercase only, normalised with `toLowerCase()`;
- allowed characters: `a-z`, `0-9`, `.`, `_`, `-`;
- length 1 to 64;
- no leading or trailing `.`, `_` or `-`;
- reserved: `admin`, `system`, `_discord_*`, `_flow_*`;
- display name and avatar are stored separately and keep their original case.

`Wix` and `wix` resolve to the same account. The account is stored as `wix`.

### 3.3 Discovery

`.well-known/matrix/client` is served by Firebase, outside this repository:

```json
{
  "m.homeserver": {
    "base_url": "https://api.flow.wixonic.fr"
  }
}
```

Requirements:

- `Content-Type: application/json`;
- CORS enabled;
- no `/.well-known/matrix/server` until federation exists.

In development, Element is pointed directly to `http://localhost:3073`.

---

## 4. Authentication

### 4.1 User kinds

| Kind | Password | Devices | Access tokens | E2EE keys | Can log in |
|---|---|---|---|---|---|
| `human` | yes | yes | yes | yes | yes |
| `ghost` | no | no | no | no | no |
| `bot` | optional | yes | yes | optional | yes |

Ghost users are virtual Discord users. They exist only as room members and event senders. They cannot authenticate.

### 4.2 Passwords

| Item | Decision |
|---|---|
| Algorithm | `scrypt` from `node:crypto` |
| Cost | `N = 32768`, `r = 8`, `p = 1` |
| Salt | 16 random bytes per user |
| Derived key | 32 bytes |
| Storage format | `scrypt$N$r$p$salt$hash` |
| Comparison | `timingSafeEqual` |
| Execution | asynchronous `scrypt` |
| Minimum length | 8 characters |
| Maximum length | 128 bytes |

Parameters are stored with the hash so they can be raised later without invalidating existing accounts.

### 4.3 Devices

- The client may send `device_id` in the login request.
- If provided, it is validated with `^[A-Za-z0-9._-]{1,64}$`.
- If absent, the server generates one.
- Element generates and stores its own device identifier. The server must accept it, otherwise each login creates a new device and breaks E2EE.
- At most one active access token per device. A new login for the same device revokes the previous token.

### 4.4 Access tokens

| Item | Decision |
|---|---|
| Format | `flow_` + 32 random bytes encoded as base64url |
| Storage | SHA-256 hex digest only |
| Plaintext storage | never |
| Transport | `Authorization: Bearer <token>` |
| Fallback | `?access_token=` for clients that need it |
| Expiry | long-lived in the first implementation |
| Refresh tokens | deferred until FLow ID |
| Revocation | per token and per device |

Tokens are never written to logs.

### 4.5 Login

Initial flows:

```json
{
  "flows": [
    {
      "type": "m.login.password"
    }
  ]
}
```

Login request:

```json
{
  "type": "m.login.password",
  "identifier": {
    "type": "m.id.user",
    "user": "alice"
  },
  "password": "secret",
  "device_id": "ELEMENTDEVICE",
  "initial_device_display_name": "Element Web"
}
```

Login response:

```json
{
  "user_id": "@alice:flow.wixonic.fr",
  "access_token": "flow_...",
  "device_id": "ELEMENTDEVICE"
}
```

`m.login.sso` and `m.login.token` are added with FLow ID. `m.login.password` remains available.

### 4.6 Session endpoints

- `GET /_matrix/client/v3/account/whoami`
- `POST /_matrix/client/v3/logout`
- `POST /_matrix/client/v3/logout/all`
- `GET /_matrix/client/v3/devices`
- `GET /_matrix/client/v3/devices/{deviceIdentifier}`
- `PUT /_matrix/client/v3/devices/{deviceIdentifier}`
- `DELETE /_matrix/client/v3/devices/{deviceIdentifier}`

The `DELETE` endpoint also revokes all access tokens for the device.

---

## 5. Storage

### 5.1 Engine

| Item | Decision |
|---|---|
| Engine | `node:sqlite` |
| API | `DatabaseSync` and `StatementSync` |
| File | `storage/flow.sqlite` |
| Journal | WAL |
| Foreign keys | enabled |
| Busy timeout | 5000 ms |
| Synchronous | `NORMAL` |
| Writer | single process, single writer |
| Long tasks | never inside a database transaction |

The synchronous API is acceptable because the server is a single node and writes are short. Long polling, media processing and network calls are asynchronous and never block a transaction.

### 5.2 Migrations

Migrations are TypeScript modules in `src/homeserver/lib/migrations/`.

Each migration exposes:

- `version`: integer, strictly increasing;
- `name`: descriptive name;
- `up`: function that receives the database and applies the change.

The runner in `src/homeserver/lib/database.ts`:

1. opens the database;
2. applies pragmas;
3. creates `schema_migrations` if missing;
4. reads applied versions;
5. applies pending migrations in order, each inside a transaction;
6. computes a SHA-256 checksum of each migration;
7. refuses to start if an applied migration has a different checksum.

Rules:

- never edit an applied migration;
- always add a new version;
- forward-only, no down migrations;
- SQLite `ALTER TABLE` is limited, so complex changes rebuild the table;
- a backup is taken before a migration that rewrites data.

`schema_migrations`:

| Column | Type | Notes |
|---|---|---|
| `version` | INTEGER | primary key |
| `name` | TEXT | migration name |
| `checksum` | TEXT | SHA-256 of the migration source |
| `applied_at` | INTEGER | Unix time in milliseconds |

### 5.3 Schema

All table and column names use `snake_case`. All identifiers are text. All timestamps are Unix milliseconds.

#### 5.3.1 Authentication and account

`users`:

| Column | Type | Notes |
|---|---|---|
| `user_identifier` | TEXT | primary key |
| `localpart` | TEXT | unique, lowercase |
| `kind` | TEXT | `human`, `ghost` or `bot` |
| `password_hash` | TEXT | null for ghosts |
| `display_name` | TEXT | editable by the user, managed by the bridge for ghosts |
| `avatar_url` | TEXT | `mxc://` URL |
| `created_at` | INTEGER | |
| `deactivated_at` | INTEGER | null when active |

`devices`:

| Column | Type | Notes |
|---|---|---|
| `user_identifier` | TEXT | |
| `device_identifier` | TEXT | |
| `display_name` | TEXT | |
| `created_at` | INTEGER | |
| `last_seen_at` | INTEGER | |

Primary key: `(user_identifier, device_identifier)`.

`access_tokens`:

| Column | Type | Notes |
|---|---|---|
| `token_hash` | TEXT | primary key |
| `user_identifier` | TEXT | |
| `device_identifier` | TEXT | |
| `created_at` | INTEGER | |
| `expires_at` | INTEGER | null means no expiry |
| `last_used_at` | INTEGER | |

`filters`:

| Column | Type | Notes |
|---|---|---|
| `user_identifier` | TEXT | |
| `filter_identifier` | TEXT | |
| `content` | TEXT | JSON |

Primary key: `(user_identifier, filter_identifier)`.

`account_data`:

| Column | Type | Notes |
|---|---|---|
| `user_identifier` | TEXT | |
| `type` | TEXT | |
| `content` | TEXT | JSON |
| `stream_ordering` | INTEGER | |

Primary key: `(user_identifier, type)`.

`transactions`:

| Column | Type | Notes |
|---|---|---|
| `user_identifier` | TEXT | |
| `device_identifier` | TEXT | |
| `transaction_identifier` | TEXT | |
| `event_identifier` | TEXT | null for non-event transactions |
| `response` | TEXT | JSON |
| `created_at` | INTEGER | |

Primary key: `(user_identifier, device_identifier, transaction_identifier)`.

#### 5.3.2 Stream ordering

`stream`:

| Column | Type | Notes |
|---|---|---|
| `name` | TEXT | primary key, single row `global` |
| `value` | INTEGER | current ordering |

Every persisted change takes the next global value inside the same transaction as the write. This value is the sync cursor.

#### 5.3.3 Rooms and events

`rooms`:

| Column | Type | Notes |
|---|---|---|
| `room_identifier` | TEXT | primary key |
| `creator` | TEXT | user identifier |
| `room_version` | TEXT | `10` |
| `created_at` | INTEGER | |

`events`:

| Column | Type | Notes |
|---|---|---|
| `event_identifier` | TEXT | primary key |
| `room_identifier` | TEXT | |
| `sender` | TEXT | user identifier |
| `type` | TEXT | event type |
| `state_key` | TEXT | null for non-state events |
| `origin_server_ts` | INTEGER | |
| `content` | TEXT | JSON |
| `prev_events` | TEXT | JSON array |
| `auth_events` | TEXT | JSON array |
| `depth` | INTEGER | |
| `stream_ordering` | INTEGER | unique |
| `redacts` | TEXT | null unless the event is a redaction |
| `unsigned` | TEXT | JSON |
| `hashes` | TEXT | JSON |
| `signatures` | TEXT | JSON, empty object initially |

`room_state`:

| Column | Type | Notes |
|---|---|---|
| `room_identifier` | TEXT | |
| `type` | TEXT | |
| `state_key` | TEXT | |
| `event_identifier` | TEXT | current state event |

Primary key: `(room_identifier, type, state_key)`.

`room_members`:

| Column | Type | Notes |
|---|---|---|
| `room_identifier` | TEXT | |
| `user_identifier` | TEXT | |
| `membership` | TEXT | `join`, `invite`, `leave`, `ban` or `knock` |
| `event_identifier` | TEXT | |
| `display_name` | TEXT | |
| `avatar_url` | TEXT | |

Primary key: `(room_identifier, user_identifier)`.

`room_aliases`:

| Column | Type | Notes |
|---|---|---|
| `alias` | TEXT | primary key |
| `room_identifier` | TEXT | |

`room_account_data`:

| Column | Type | Notes |
|---|---|---|
| `user_identifier` | TEXT | |
| `room_identifier` | TEXT | |
| `type` | TEXT | |
| `content` | TEXT | JSON |
| `stream_ordering` | INTEGER | |

Primary key: `(user_identifier, room_identifier, type)`.

`receipts`:

| Column | Type | Notes |
|---|---|---|
| `room_identifier` | TEXT | |
| `user_identifier` | TEXT | |
| `receipt_type` | TEXT | |
| `event_identifier` | TEXT | |
| `stream_ordering` | INTEGER | |

Primary key: `(room_identifier, user_identifier, receipt_type)`.

`room_tags`:

| Column | Type | Notes |
|---|---|---|
| `user_identifier` | TEXT | |
| `room_identifier` | TEXT | |
| `tag` | TEXT | |
| `content` | TEXT | JSON |

Primary key: `(user_identifier, room_identifier, tag)`.

#### 5.3.4 Media

`media`:

| Column | Type | Notes |
|---|---|---|
| `media_identifier` | TEXT | primary key |
| `content_hash` | TEXT | SHA-256 of the stored blob |
| `content_type` | TEXT | |
| `size` | INTEGER | bytes |
| `filename` | TEXT | optional |
| `uploader` | TEXT | user identifier |
| `created_at` | INTEGER | |
| `width` | INTEGER | optional |
| `height` | INTEGER | optional |
| `deleted_at` | INTEGER | null while the blob exists |

`media_thumbnails`:

| Column | Type | Notes |
|---|---|---|
| `media_identifier` | TEXT | |
| `width` | INTEGER | |
| `height` | INTEGER | |
| `content_type` | TEXT | |
| `path` | TEXT | |
| `size` | INTEGER | |

Primary key: `(media_identifier, width, height, content_type)`.

Blobs are stored on disk, never in SQLite. Content-addressed deduplication is used only for unencrypted media. Encrypted media is stored byte-for-byte.

#### 5.3.5 End-to-end encryption

| Table | Purpose |
|---|---|
| `e2ee_device_keys` | device keys per user and device |
| `e2ee_one_time_keys` | one-time keys, claimable once |
| `e2ee_cross_signing` | master, self-signing and user-signing keys |
| `e2ee_room_key_versions` | key backup versions, authentication data and etag |
| `e2ee_room_keys` | key backup sessions |
| `to_device` | queued to-device messages |
| `device_list_changes` | device list change notifications |

All E2EE content is opaque JSON. The server validates shape and size, never decrypts.

#### 5.3.6 Indexes

Minimum indexes:

- `events(room_identifier, stream_ordering)`
- `events(room_identifier, type, state_key, stream_ordering)`
- `events(room_identifier, sender, stream_ordering)`
- `events(room_identifier, redacts)`
- `events(room_identifier, json_extract(content, '$."m.relates_to".event_id'), stream_ordering)`
- `room_members(user_identifier, membership)`
- `room_members(room_identifier, membership)`
- `access_tokens(user_identifier)`
- `receipts(room_identifier, stream_ordering)`
- `receipts(user_identifier, room_identifier, stream_ordering)`
- `room_tags(user_identifier, room_identifier)`
- `media(content_hash)`
- `to_device(user_identifier, device_identifier, stream_ordering)`

---

## 6. Event model

### 6.1 Room version

Only room version `10` is accepted. `/capabilities` reports:

```json
{
  "capabilities": {
    "m.room_versions": {
      "default": "10",
      "available": {
        "10": "stable"
      }
    }
  }
}
```

### 6.2 Event shape

```json
{
  "auth_events": [],
  "content": {},
  "depth": 1,
  "hashes": {
    "sha256": "..."
  },
  "origin_server_ts": 0,
  "prev_events": [],
  "room_id": "!room:flow.wixonic.fr",
  "sender": "@alice:flow.wixonic.fr",
  "signatures": {},
  "type": "m.room.message",
  "unsigned": {}
}
```

State events also include `state_key`.

### 6.3 Event identifiers

Event identifiers use the Matrix v10 reference hash:

1. redact the event with the room version 10 redaction algorithm;
2. remove `signatures`, `unsigned` and `age_ts`;
3. encode with canonical JSON;
4. hash with SHA-256;
5. encode as unpadded URL-safe base64;
6. prefix with `$`.

The content hash in `hashes.sha256` is computed over the full event without `unsigned`, `signatures` and `hashes`.

Events are not signed in the first implementation. `signatures` stays an empty object. Signatures can be added later without changing event identifiers because signatures are excluded from the reference hash.

### 6.4 Writes

- One extremity per room. New events use the current extremity as `prev_events`.
- `depth` is one greater than the depth of the previous event.
- `auth_events` contains the create event, the power levels, the sender membership, the join rules and any other event required by the v10 auth rules.
- The event, its state change, the stream ordering and the transaction record are written in one SQLite transaction.
- Writes for the same room are serialised through a per-room promise chain.
- No state resolution v2 is implemented. The linear invariant removes the need for it.

### 6.5 Auth rules

The server implements the room version 10 auth rules for:

- `m.room.create`;
- `m.room.member` with `join`, `invite`, `leave`, `ban` and `kick`;
- restricted joins are allowed when the user is a member of one of the rooms listed in `m.room.join_rules.allow`; the join event carries `join_authorised_via_users_server` naming a local member with invite power;
- `m.room.power_levels`;
- `m.room.join_rules`;
- `m.room.history_visibility`;
- `m.room.guest_access`;
- `m.room.third_party_invite` is rejected until needed;
- all other state events require the sender to be joined and to have sufficient power level;
- `m.room.redaction` follows the v10 rules.

### 6.6 Redaction

Redaction follows the room version 10 algorithm. The redacted event keeps only the allowed top-level fields and the allowed content keys for its type. The original event is not overwritten; a redaction event is stored and the redacted view is returned to clients.

---

## 7. Sync

`GET /_matrix/client/v3/sync` supports:

- `since`;
- `timeout`;
- `filter` as a filter identifier or inline JSON;
- `full_state`;
- `set_presence`.

`include_leave` is read from the filter (`room.include_leave`, default false). Left rooms are only returned when it is set, and forgotten rooms are never returned.

`next_batch` is the current global `stream.value` as a string. It is opaque to clients. The server never reuses or decreases it.

Initial sync returns:

- joined rooms with state, timeline, ephemeral events, account data and unread notifications;
- invited rooms;
- left rooms;
- global account data;
- presence;
- to-device events;
- device list changes;
- one-time key counts when E2EE is implemented.

Incremental sync returns only changes with `stream_ordering > since`. The response always contains a new `next_batch`.

When a room was joined after `since`, its `state` contains the full current state instead of only the changes made after `since`. The client has no state for that room yet, so it would otherwise miss events such as `m.room.create`, `m.room.power_levels` or `m.room.encryption` sent before the join.

Long polling:

- if no change exists, the request waits up to `timeout` milliseconds;
- `timeout` is capped at 30000 ms;
- an in-process event emitter wakes waiters after a committed write;
- the listener is registered before the database read to avoid missed wakeups;
- timers and listeners are removed when the request finishes.

Timeline limits:

- initial sync: 20 events per room by default;
- incremental sync: all new events, capped by the filter;
- `lazy_load_members` is supported;
- `unread_notifications` and `summary` are computed from receipts and membership.

Ephemeral events:

- typing;
- receipts;
- presence.

Typing is kept in memory with a 30-second expiry. It does not need persistence.

---

## 8. API surface

### 8.1 Lot 1: login, profile and sync

| Method | Path | Authentication |
|---|---|---|
| GET | `/_matrix/client/versions` | no |
| GET | `/_matrix/client/v3/login` | no |
| POST | `/_matrix/client/v3/login` | no |
| GET | `/_matrix/client/v3/account/whoami` | yes |
| POST | `/_matrix/client/v3/logout` | yes |
| POST | `/_matrix/client/v3/logout/all` | yes |
| GET | `/_matrix/client/v3/capabilities` | yes |
| GET | `/_matrix/client/v3/pushrules/` | yes |
| POST | `/_matrix/client/v3/user/{userIdentifier}/filter` | yes |
| GET | `/_matrix/client/v3/user/{userIdentifier}/filter/{filterIdentifier}` | yes |
| GET | `/_matrix/client/v3/sync` | yes |
| GET | `/_matrix/client/v3/joined_rooms` | yes |
| GET | `/_matrix/client/v3/profile/{userIdentifier}` | no |
| GET | `/_matrix/client/v3/profile/{userIdentifier}/displayname` | no |
| PUT | `/_matrix/client/v3/profile/{userIdentifier}/displayname` | yes |
| GET | `/_matrix/client/v3/profile/{userIdentifier}/avatar_url` | no |
| PUT | `/_matrix/client/v3/profile/{userIdentifier}/avatar_url` | yes |
| GET | `/_matrix/client/v3/user/{userIdentifier}/account_data/{type}` | yes |
| PUT | `/_matrix/client/v3/user/{userIdentifier}/account_data/{type}` | yes |
| GET | `/_matrix/client/v3/devices` | yes |
| GET | `/_matrix/client/v3/devices/{deviceIdentifier}` | yes |
| PUT | `/_matrix/client/v3/devices/{deviceIdentifier}` | yes |
| DELETE | `/_matrix/client/v3/devices/{deviceIdentifier}` | yes |
| GET | `/_matrix/client/v3/account/3pid` | yes |
| GET | `/_matrix/client/v3/thirdparty/protocols` | yes |
| GET | `/_matrix/client/v3/voip/turnServer` | yes |

`GET /_matrix/client/v3/pushrules/` returns a well-formed empty rule set:

```json
{
  "global": {
    "content": [],
    "override": [],
    "room": [],
    "sender": [],
    "underride": []
  }
}
```

`GET /_matrix/client/v3/account/3pid` returns an empty list.

`GET /_matrix/client/v3/thirdparty/protocols` returns an empty object until application services are supported.

`GET /_matrix/client/v3/voip/turnServer` returns `{}` until calls are supported.

### 8.2 Lot 2: rooms and messages

| Method | Path |
|---|---|
| POST | `/_matrix/client/v3/createRoom` |
| GET | `/_matrix/client/v3/joined_rooms` |
| GET | `/_matrix/client/v3/directory/room/{roomAlias}` |
| PUT | `/_matrix/client/v3/directory/room/{roomAlias}` |
| DELETE | `/_matrix/client/v3/directory/room/{roomAlias}` |
| GET | `/_matrix/client/v3/publicRooms` |
| GET | `/_matrix/client/v1/rooms/{roomIdentifier}/hierarchy` |
| GET | `/_matrix/client/v3/rooms/{roomIdentifier}/state` |
| GET | `/_matrix/client/v3/rooms/{roomIdentifier}/state/{eventType}/{stateKey}` |
| PUT | `/_matrix/client/v3/rooms/{roomIdentifier}/state/{eventType}/{stateKey}` |
| GET | `/_matrix/client/v3/rooms/{roomIdentifier}/members` |
| GET | `/_matrix/client/v3/rooms/{roomIdentifier}/joined_members` |
| POST | `/_matrix/client/v3/join/{roomIdentifierOrAlias}` |
| POST | `/_matrix/client/v3/rooms/{roomIdentifier}/join` |
| POST | `/_matrix/client/v3/rooms/{roomIdentifier}/leave` |
| POST | `/_matrix/client/v3/rooms/{roomIdentifier}/forget` |
| POST | `/_matrix/client/v3/rooms/{roomIdentifier}/invite` |
| POST | `/_matrix/client/v3/rooms/{roomIdentifier}/kick` |
| POST | `/_matrix/client/v3/rooms/{roomIdentifier}/ban` |
| POST | `/_matrix/client/v3/rooms/{roomIdentifier}/unban` |
| PUT | `/_matrix/client/v3/rooms/{roomIdentifier}/send/{eventType}/{transactionIdentifier}` |
| PUT | `/_matrix/client/v3/rooms/{roomIdentifier}/redact/{eventIdentifier}/{transactionIdentifier}` |
| GET | `/_matrix/client/v3/rooms/{roomIdentifier}/messages` |
| GET | `/_matrix/client/v3/rooms/{roomIdentifier}/context/{eventIdentifier}` |
| GET | `/_matrix/client/v3/rooms/{roomIdentifier}/event/{eventIdentifier}` |
| GET | `/_matrix/client/v3/rooms/{roomIdentifier}/relations/{eventIdentifier}` |
| GET | `/_matrix/client/v3/rooms/{roomIdentifier}/relations/{eventIdentifier}/{relationType}` |
| GET | `/_matrix/client/v3/rooms/{roomIdentifier}/relations/{eventIdentifier}/{relationType}/{eventType}` |
| PUT | `/_matrix/client/v3/rooms/{roomIdentifier}/typing/{userIdentifier}` |
| POST | `/_matrix/client/v3/rooms/{roomIdentifier}/receipt/{receiptType}/{eventIdentifier}` |
| POST | `/_matrix/client/v3/rooms/{roomIdentifier}/read_markers` |
| GET | `/_matrix/client/v3/user/{userIdentifier}/rooms/{roomIdentifier}/tags` |
| PUT | `/_matrix/client/v3/user/{userIdentifier}/rooms/{roomIdentifier}/tags/{tag}` |
| DELETE | `/_matrix/client/v3/user/{userIdentifier}/rooms/{roomIdentifier}/tags/{tag}` |
| GET | `/_matrix/client/v3/user/{userIdentifier}/rooms/{roomIdentifier}/account_data/{type}` |
| PUT | `/_matrix/client/v3/user/{userIdentifier}/rooms/{roomIdentifier}/account_data/{type}` |
| POST | `/_matrix/client/v3/user_directory/search` |

`transactionIdentifier` is idempotent per user and device. Repeating a transaction returns the original event identifier.

`GET /hierarchy` walks `m.space.child` events depth-first, including child spaces before their siblings, and returns the requested room first. A room is included when the user is joined or invited, when the join rule is `public` or `knock`/`knock_restricted`, when the room is `world_readable`, or when the room is `restricted` and the user is a member of one of its allowed rooms. Children without a `via` array are ignored. `suggested_only`, `max_depth` (default 3), `limit` (default 20) and `from` (offset pagination) are supported. The requesting user must be able to view the root room.

### 8.3 Lot 3: media

| Method | Path |
|---|---|
| POST | `/_matrix/media/v3/upload` |
| GET | `/_matrix/media/v3/download/{serverName}/{mediaIdentifier}/{fileName}` |
| GET | `/_matrix/media/v3/thumbnail/{serverName}/{mediaIdentifier}` |
| GET | `/_matrix/media/v3/config` |
| GET | `/_matrix/media/v3/preview_url` |
| GET | `/_matrix/client/v1/media/download/{serverName}/{mediaIdentifier}/{fileName}` |
| GET | `/_matrix/client/v1/media/thumbnail/{serverName}/{mediaIdentifier}` |
| GET | `/_matrix/client/v1/media/config` |
| GET | `/_matrix/client/v1/media/preview_url` |

### 8.4 Lot 4: end-to-end encryption

| Method | Path |
|---|---|
| POST | `/_matrix/client/v3/keys/upload` |
| POST | `/_matrix/client/v3/keys/query` |
| POST | `/_matrix/client/v3/keys/claim` |
| PUT | `/_matrix/client/v3/sendToDevice/{eventType}/{transactionIdentifier}` |
| POST | `/_matrix/client/v3/keys/device_signing/upload` |
| POST | `/_matrix/client/v3/keys/signatures/upload` |
| GET | `/_matrix/client/v3/room_keys/version` |
| POST | `/_matrix/client/v3/room_keys/version` |
| PUT | `/_matrix/client/v3/room_keys/version/{version}` |
| DELETE | `/_matrix/client/v3/room_keys/version/{version}` |
| PUT | `/_matrix/client/v3/room_keys/keys` |
| GET | `/_matrix/client/v3/room_keys/keys` |
| PUT | `/_matrix/client/v3/room_keys/keys/{roomIdentifier}` |
| GET | `/_matrix/client/v3/room_keys/keys/{roomIdentifier}` |
| PUT | `/_matrix/client/v3/room_keys/keys/{roomIdentifier}/{sessionIdentifier}` |
| GET | `/_matrix/client/v3/room_keys/keys/{roomIdentifier}/{sessionIdentifier}` |
| DELETE | `/_matrix/client/v3/room_keys/keys` |
| DELETE | `/_matrix/client/v3/room_keys/keys/{roomIdentifier}` |
| DELETE | `/_matrix/client/v3/room_keys/keys/{roomIdentifier}/{sessionIdentifier}` |

---

## 9. Media

### 9.1 Standard behaviour

Media uses the standard Matrix media API. There is no custom restore endpoint, no P2P transfer and no server-side decryption.

### 9.2 Unencrypted media

For rooms without `m.room.encryption`:

- content type is detected from magic bytes;
- EXIF and GPS metadata are stripped;
- images are resized and re-encoded with ImageMagick;
- thumbnails are generated with ImageMagick;
- content-addressed deduplication is allowed;
- file size and pixel limits are enforced.

The upload limit is **256 MiB per attachment**. Larger files are not handled by the homeserver media API; they use the existing Onion Storage Service from WixiBot (temporary link-based storage).

ImageMagick rules:

- invoked with `execFile`, never through a shell;
- hardened `policy.xml`: no `URL`, `HTTPS`, `FTP`, `MVG`, `MSL`;
- memory, map, disk and time limits;
- timeout per job;
- maximum concurrent jobs;
- SVG requires explicit sanitisation or is rejected;
- fallback: if ImageMagick is missing or fails, the original is served and the error is logged.

### 9.3 Encrypted media

The media upload endpoint does not carry a room identifier. Encrypted media is therefore detected from the upload `Content-Type` (`application/octet-stream`) and from bytes that do not match a known media signature.

For encrypted media:

- the server stores the ciphertext byte-for-byte;
- no compression, no thumbnail, no deduplication, no EXIF handling;
- the server cannot see the file key or the IV, because they are inside the encrypted event;
- upload size limits are enforced;
- thumbnails, if any, are generated by the client and uploaded as encrypted media.

Compression must happen on the client before encryption. FLow Web and FLow Desktop implement this. Element users can configure image quality in Element, but the server cannot force it.

### 9.4 Retention

Retention uses the standard `m.room.retention` state event.

- Default: no retention, events and media are kept.
- A room may set `max_lifetime` and `min_lifetime`.
- A background job deletes expired media blobs and optionally old events.
- If a media blob is deleted, the `media` row keeps its metadata with `deleted_at` set.
- Downloading a deleted blob returns `404 M_NOT_FOUND`.
- There is no re-upload or restore path; this is standard behaviour.

### 9.5 Disk layout

```text
storage/
├── flow.sqlite
└── media/
    ├── Ab/
    │   └── AbCdEfGhIjKlMnOpQr
    └── ...
```

The first two characters of the media identifier select the directory. Thumbnails live next to the original with a suffix describing their size and type.

---

## 10. Discord ghosts

### 10.1 Model

Discord users are represented as Matrix ghosts:

```text
@_discord_<discord-identifier>:flow.wixonic.fr
```

They are local virtual users. They do not exist on the federated Matrix network. They have no password, no device, no access token and no E2EE keys.

### 10.2 Rules

- `users.kind = 'ghost'`;
- `password_hash` is null;
- `Client.authenticate` never resolves a ghost;
- `GET /devices` returns an empty list;
- `PUT /profile` is forbidden;
- `GET /profile` returns the bridge-managed profile;
- `/_matrix/client/v3/keys/query` returns no keys for a ghost;
- ghosts are excluded from `user_directory/search` by default;
- a ghost cannot register, log in or reset a password;
- a ghost cannot be a room admin;
- a ghost cannot participate in an encrypted room.

### 10.3 Impersonation

Only the bridge may send events as a ghost.

- The bridge calls an internal endpoint protected by HMAC.
- The target sender must match `@_discord_*:flow.wixonic.fr`.
- The target must already be a member of the room.
- The server signs nothing for the ghost because events are not signed initially.
- Every impersonation is written to the audit log.
- The bridge cannot impersonate a human or a bot.

### 10.4 Profile and moderation

- The bridge updates `display_name` and `avatar_url` from Discord.
- A profile change emits `m.room.member` updates so Element refreshes the member list.
- Kicking or banning a ghost stops the mirror for that room.
- Migration keeps the ghost active, with an auto-reply and a migrated profile, as defined in AD-12.

---

## 11. Security

- Passwords are hashed with scrypt.
- Access tokens are stored as SHA-256 hashes.
- Tokens are never logged.
- Rate limiting applies per source address and per account.
- JSON request bodies are limited in size.
- Media uploads are limited in size and pixel count.
- Content types are detected from magic bytes.
- Downloads force `Content-Type`, `X-Content-Type-Options: nosniff` and a safe `Content-Disposition`.
- `preview_url` and Discord media fetching use an SSRF allowlist.
- ImageMagick runs with a hardened policy and resource limits.
- Internal endpoints require HMAC and are restricted to the internal network or `127.0.0.1`.
- No admin endpoint is publicly reachable.
- Error responses follow the Matrix format.

---

## 12. Errors

Matrix error shape:

```json
{
  "errcode": "M_FORBIDDEN",
  "error": "Human readable message"
}
```

Required codes:

- `M_FORBIDDEN`
- `M_UNKNOWN_TOKEN`
- `M_MISSING_TOKEN`
- `M_BAD_JSON`
- `M_NOT_JSON`
- `M_NOT_FOUND`
- `M_LIMIT_EXCEEDED`
- `M_UNRECOGNIZED`
- `M_UNKNOWN`
- `M_TOO_LARGE`
- `M_UNKNOWN_POS`
- `M_USER_IN_USE`
- `M_INVALID_USERNAME`
- `M_WEAK_PASSWORD`

Rate limit responses include `retry_after_ms` and a `Retry-After` header.

---

## 13. Testing and acceptance

### 13.1 Lot 1

- `matrix-js-sdk` logs in with a password.
- Element Web logs in and shows an empty room list.
- The session survives a page reload.
- The session survives a server restart.
- Profile display name and avatar are returned.
- Account data is persisted.
- Device list and logout work.

### 13.2 Lot 2

- Two accounts create a room and exchange messages.
- Invite, join, leave, kick and ban work.
- Edits, reactions, threads and redactions work through relations.
- `/messages` paginates backwards.
- Typing and read receipts appear.
- Tags and direct messages are stored.
- A transaction retry does not duplicate an event.

### 13.3 Lot 3

- Upload and download work for unencrypted media.
- Thumbnails are generated for unencrypted images.
- EXIF is removed.
- ImageMagick failure falls back to the original.
- Encrypted media is stored byte-for-byte.
- Retention deletes blobs and downloads return `404`.

### 13.4 Lot 4

- Two Element clients establish an encrypted DM.
- Device verification works.
- Key backup and restore work.
- One-time keys are claimed once.
- To-device messages are delivered through sync.
- Device list changes are propagated.

### 13.5 Operational

- Restart with `kill -9` loses no committed event or token.
- Migrations apply from an empty database.
- An applied migration with a changed checksum blocks startup.
- 100 concurrent `/sync` connections do not corrupt state.
- A restore from backup works.

---

## 14. Deferred

- Matrix federation.
- Event signatures.
- Refresh tokens.
- FLow ID, OIDC and `m.login.sso` / `m.login.token`.
- Native registration.
- Password reset.
- Third-party identifiers.
- Push notifications.
- Voice and video.
- Search inside encrypted rooms.
- Server-side compression or transcoding of encrypted media.
- Custom media restore, P2P media transfer and ephemeral relays.
- Mobile applications.

---

## 15. Decisions log

| Date | Decision |
|---|---|
| 2026-11-25 | `node:sqlite` as the database engine |
| 2026-11-25 | scrypt for password hashing |
| 2026-11-25 | no refresh tokens in lot 1 |
| 2026-11-25 | events are not signed initially |
| 2026-11-25 | reference hash event identifiers |
| 2026-11-25 | global stream counter for `next_batch` |
| 2026-11-25 | schema with `users.kind` |
| 2026-11-25 | ImageMagick for unencrypted media, with fallback |
| 2026-11-25 | TypeScript migrations in `lib/migrations` |
| 2026-11-25 | standard Matrix behaviour for retention and media |
| 2026-11-27 | `room_tags` table for room tags |
| 2026-11-27 | event relations queried through an expression index on `m.relates_to` |
| 2026-11-27 | 256 MiB media upload limit; larger files use Onion Storage Service |
| 2026-11-27 | key backup versions stored in `e2ee_room_key_versions`, opaque `auth_data`, monotonic etag |
| 2026-11-27 | `device_lists.changed` derived from `device_list_changes` restricted to users sharing a room |
| 2026-11-27 | to-device messages deleted only up to the client `since` cursor (at-least-once delivery) |
| 2026-11-27 | `/sync` timeline filters applied in SQL before `LIMIT` |
| 2026-11-27 | `/keys/signatures/upload` only accepts signatures made by the authenticated user |
| 2026-11-27 | preview URLs require authentication; IPv4 and IPv6 private/transition ranges are blocked |
| 2026-11-27 | `power_level_content_override` validated against the power level schema at room creation |
| 2026-11-27 | rooms joined after `since` receive their full state in incremental `/sync` |
| 2026-11-27 | `/hierarchy` walks space children depth-first and filters rooms by visibility |
| 2026-11-27 | restricted joins authorised through an allowed room, with `join_authorised_via_users_server` |
| 2026-11-27 | `/sync` honours `room.include_leave` (default false) and omits forgotten rooms |
| 2026-11-27 | `POST /rooms/{roomIdentifier}/forget` backed by `forgotten_rooms` |
| 2026-11-27 | empty `/thirdparty/protocols` response (no application services) |