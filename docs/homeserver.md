# FLow Homeserver

Status: **working prototype**. FLow Core targets the Matrix Client-Server API and implements a deliberate subset of the Server-Server API.

This document describes what the homeserver actually does: its behaviour, its deviations from the Matrix specification, and its limits. It does not try to reproduce the specification. For the endpoint list, see [API reference](api.md).

Code map:

| Concern | Location |
|---|---|
| Route table | `src/homeserver/components/server.ts` |
| Configuration | `src/homeserver/config.ts` |
| Storage and helpers | `src/homeserver/lib/` |
| Migrations | `src/homeserver/lib/migrations/` |
| Discovery modules | `src/modules/` |

## Compatibility target

| Item | Value |
|---|---|
| Clients | Element Web and Element Desktop; Element X via stable Sliding Sync |
| API | Matrix Client-Server API, advertised `v1.1` → `v1.11` |
| Room versions | `6` → `12` (default `10`) |
| Federation | Partial: joins, invites, transactions, state reads, public rooms directory, E2EE forwarding, media |
| Server name | `flow.wixonic.fr` |
| Base URL | `https://api.flow.wixonic.fr` |
| Development | `http://localhost:3073` |
| Signed events | Server Ed25519 key (signed after redaction) |
| Media | Standard Matrix media API, local and remote |

`GET /_matrix/client/versions` advertises the full `v1.1` → `v1.11` range so clients enable the right features. Only the endpoints in [API reference](api.md) exist.

## Identifiers

| Type | Format | Example |
|---|---|---|
| User | `@localpart:flow.wixonic.fr` | `@alice:flow.wixonic.fr` |
| Room | `!opaque:flow.wixonic.fr` or `!hash` (v12) | `!AbCdEfGhIjKlMnOpQr:flow.wixonic.fr` |
| Alias | `#localpart:flow.wixonic.fr` | `#general:flow.wixonic.fr` |
| Event | `$reference-hash` | `$base64url` |
| Media | `mxc://flow.wixonic.fr/identifier` | `mxc://flow.wixonic.fr/AbCdEf` |

Room and media identifiers are opaque to clients. v12 room IDs are derived from the create-event reference hash; media identifiers are random. Clients must not parse them.

### Localparts

- Lowercase only, normalised with `toLowerCase()`.
- Allowed characters: `a-z`, `0-9`, `.`, `_`, `-`.
- Length 1 to 64.
- No leading or trailing `.`, `_`, or `-`.
- Reserved: `admin`, `system`, and the prefixes `_discord_*`, `_flow_*`.
- Display name and avatar are stored separately and keep their case.

`Wix` and `wix` resolve to the same account, stored as `wix`.

## Discovery

`GET /.well-known/matrix/client` is served by `src/modules/well-known.ts`:

```json
{
  "m.homeserver": {
    "base_url": "https://api.flow.wixonic.fr"
  }
}
```

`GET /.well-known/matrix/server` is served by `src/modules/well-known-server.ts`:

```json
{
  "m.server": "api.flow.wixonic.fr:443"
}
```

- Development returns `http://localhost:3073` and advertises `localhost:3073`.
- Both responses enable CORS and are cached for one hour.
- Remote servers fall back to `https://<server_name>:8448` when the server file is absent.
- If Firebase fronts `flow.wixonic.fr`, it must proxy both well-known paths to `Server` or reproduce the files.

## Accounts and sessions

### User kinds

| Kind | Password | Devices | Tokens | E2EE keys | Can log in |
|---|---|---|---|---|---|
| `human` | yes | yes | yes | yes | yes |
| `ghost` | no | synthetic `__bridge__` device only | no | no | no |
| `bot` | optional | yes | yes | optional | yes |
| `remote` | no | no | no | remote only | no |

Ghosts represent Discord users as `@_discord_<id>:flow.wixonic.fr`. They are local virtual users: they cannot authenticate, register, or join encrypted rooms. The loopback internal API may create a synthetic `__bridge__` device row for transaction idempotency. Only the bridge may send events as a ghost.

### Passwords

| Item | Value |
|---|---|
| Algorithm | `scrypt` from `node:crypto` |
| Parameters | `N = 32768`, `r = 8`, `p = 1` |
| Salt | 16 random bytes |
| Derived key | 32 bytes |
| Storage | `scrypt$N$r$p$salt$hash` |
| Comparison | `timingSafeEqual` |
| Minimum length | 8 characters |
| Maximum length | 128 bytes |

Parameters are stored with the hash, so they can be raised later without invalidating existing accounts.

### Devices and access tokens

- `device_id` may be supplied by the client; it must match `^[A-Za-z0-9._-]{1,64}$`.
- If absent, the server generates an 8-byte hex identifier.
- One active access token per device. A new login on the same device revokes the previous token.
- Token format: `flow_` followed by 32 random bytes, base64url.
- Only the SHA-256 hex digest is stored.
- Transport: `Authorization: Bearer <token>`, with `?access_token=` as fallback.
- Ordinary FLow access tokens do not expire. OAuth/QR login supports refresh-token rotation and revocation with the configured TTL; refresh tokens are separate from ordinary password-login sessions.

### Login

`GET /_matrix/client/v3/login` currently advertises only `m.login.password`:

```json
{
  "flows": [
    { "type": "m.login.password" }
  ]
}
```

A login request looks like:

```json
{
  "type": "m.login.password",
  "identifier": { "type": "m.id.user", "user": "alice" },
  "password": "secret",
  "device_id": "ELEMENTDEVICE",
  "initial_device_display_name": "Element Web"
}
```

The response contains `user_id`, `access_token`, and `device_id`. Unknown users are checked against a dummy hash to keep timing constant.

`m.login.sso` and `m.login.token` are not implemented. FLow ID provides separate OpenID account linking and short-lived ownership-proof tokens.

### Registration

Registration is controlled by `src/homeserver/config.ts`. It is enabled by `CLIENT=dev` and disabled by default in production:

```ts
registration: {
  enabled: overrides.registrationEnabled ?? sharedConfiguration.development,
  sessionLifetimeMilliseconds: 10 * 60_000
}
```

Set `registration.enabled` to `true` in that file to open registration in production.

| Method | Path | Authentication |
|---|---|---|
| `GET` | `/_matrix/client/v3/register?kind=user` | no |
| `GET` | `/_matrix/client/v3/register/available?username=…` | no |
| `POST` | `/_matrix/client/v3/register?kind=user` | UIA |

Behaviour:

- `GET /register` returns `{ "flows": [{ "stages": ["m.login.dummy"] }] }`, or `403 M_FORBIDDEN` when registration is disabled. This is a Synapse extension used by `matrix-js-sdk`.
- `POST /register` with an empty body or `{}` returns `401` with `flows`, `session`, `params`, and `completed`. Element uses this to discover the flow.
- `POST /register` with `auth: { "type": "m.login.dummy" }` creates the account. `m.login.dummy` is accepted without a session, so one-shot registration works.
- `dry_run: true` validates the username and returns `{}` without creating the account.
- `inhibit_login: true` returns `{ "user_id": … }` without an access token.
- `username` is required. FLow never generates one; a missing username returns `M_BAD_JSON`.

UIA sessions live in memory for 10 minutes and are deleted after successful use. Credentials are always re-checked, so a session cannot be replayed.

### Password change

`POST /_matrix/client/v3/account/password` requires User-Interactive Authentication with `m.login.password`:

```json
{
  "new_password": "…",
  "logout_devices": true,
  "auth": {
    "type": "m.login.password",
    "identifier": { "type": "m.id.user", "user": "@alice:flow.wixonic.fr" },
    "password": "old password",
    "session": "…"
  }
}
```

- By default, the server revokes and deletes other devices. `logout_devices: false` keeps them.
- The current device stays signed in.

### Deactivation

`POST /_matrix/client/v3/account/deactivate` requires `m.login.password` UIA. The server:

- marks `deactivated_at`;
- clears `password_hash`, `display_name`, and `avatar_url`;
- deletes all devices, which cascades to access tokens, E2EE keys, one-time keys, and to-device messages;
- revokes all tokens.

`id_server_unbind_result` defaults to `"no-support"`.

## Storage

### Engine

| Item | Value |
|---|---|
| Engine | `node:sqlite` (`DatabaseSync`) |
| File | `storage/flow.sqlite` |
| Journal | WAL |
| Foreign keys | enabled |
| Busy timeout | 5000 ms |
| Synchronous | `NORMAL` |
| Writers | single process |

Long polling, media processing, and network calls are asynchronous and never run inside a database transaction.

### Migrations

Migrations are TypeScript modules in `src/homeserver/lib/migrations/`. At startup the runner:

1. creates `schema_migrations` if missing;
2. applies pending migrations in version order, each in a transaction;
3. stores a SHA-256 checksum of each migration file;
4. refuses to start if an applied migration's checksum changed.

Rules:

- Never edit an applied migration; add a new version.
- Forward-only: there are no down migrations.
- Complex SQLite changes rebuild the table.
- Back up before a data-rewriting migration.

If a migration file was reformatted after being applied, the server refuses to start. See [Operations](operations.md#migration-checksum-mismatch).

### Tables

The migrations are the authoritative schema.

| Domain | Tables |
|---|---|
| Accounts | `users`, `devices`, `access_tokens`, `transactions`, `filters`, `account_data` |
| Rooms | `rooms`, `events`, `room_state`, `room_members`, `room_aliases`, `room_account_data`, `room_tags`, `receipts`, `forgotten_rooms` |
| Streams | `stream` (single global counter) |
| Media | `media`, `media_thumbnails` |
| Federation | `server_keys`, `remote_server_keys`, `federation_transactions`, `federation_outbox`, `federation_invite_state`, `federation_pending_events`, `federation_backfill` |
| Presence | `presence` |
| E2EE | `e2ee_device_keys`, `e2ee_remote_device_keys`, `e2ee_one_time_keys`, `e2ee_cross_signing`, `e2ee_room_key_versions`, `e2ee_room_keys`, `to_device`, `device_list_changes` |

All identifiers are `TEXT`. All timestamps are Unix milliseconds. Media blobs live on disk, never in SQLite.

## Rooms and events

### Room versions

Room versions `6` through `12` are supported, with `10` as the default. `/capabilities` reports:

```json
{
  "capabilities": {
    "m.room_versions": {
      "default": "10",
      "available": {
        "6": "stable",
        "7": "stable",
        "8": "stable",
        "9": "stable",
        "10": "stable",
        "11": "stable",
        "12": "stable"
      }
    }
  }
}
```

`createRoom` rejects room versions `< 6` or unknown versions with `M_FORBIDDEN`.

### Event shape

```json
{
  "auth_events": [],
  "content": {},
  "depth": 1,
  "hashes": { "sha256": "…" },
  "origin_server_ts": 0,
  "prev_events": [],
  "room_id": "!room:flow.wixonic.fr",
  "sender": "@alice:flow.wixonic.fr",
  "signatures": {
    "flow.wixonic.fr": {
      "ed25519:…": "…"
    }
  },
  "type": "m.room.message",
  "unsigned": {}
}
```

State events also carry `state_key`.

### Event identifiers

Event IDs use the room version's reference hash (`6`–`12`):

1. apply the room version's redaction algorithm (`6`–`7`, `8`–`10`, or `11`–`12`);
2. remove `signatures`, `unsigned`, `age_ts`, and `event_id`;
3. encode as canonical JSON;
4. SHA-256;
5. unpadded base64url;
6. prefix with `$`.

Events are signed (and verified) over this redacted representation using the server's Ed25519 key published at `/_matrix/key/v2/server`. Signatures are excluded from the reference hash, so signing does not change event IDs.

Version-specific rules:

- Room versions `11` and `12` keep `m.room.create` content and `m.room.power_levels.notifications` on redaction, place `redacts` inside `m.room.redaction` content, and omit top-level `origin` and `redacts`.
- Room version `12` supports `additional_creators` (effective infinite power level), omits `m.room.create` from `auth_events`, supports `!hash` opaque room IDs where `m.room.create` omits `room_id`, requires `room_id` on every other PDU, forbids listing room creators in `m.room.power_levels.users`, and authorises redactions with the standard event auth rules instead of the special `redact` power level.

### Writes

- One extremity per room. New events use the current extremity as `prev_events`.
- `depth` is the previous depth plus one for local writes.
- The event, state change, stream ordering, and transaction record are written in one SQLite transaction.
- Writes for the same room are serialised through a per-room queue.
- Conflicting remote state branches are resolved with `StateResolution` (reverse topological power ordering + mainline ordering).

### Auth rules

Room version `6`–`12` auth rules are implemented for:

- `m.room.create`
- `m.room.member` (`join`, `invite`, `leave`, `ban`, `kick`)
- `m.room.power_levels`
- `m.room.join_rules`
- `m.room.history_visibility`
- `m.room.guest_access`
- `m.room.redaction`
- all other state events, through joined membership plus power level (or v12 creator status)

Restricted joins are allowed when the user is a member of a room listed in `m.room.join_rules.allow`; the join event carries `join_authorised_via_users_server`. `m.room.third_party_invite` is rejected.

### Redaction

Room version-specific redaction (`6`–`12`). The original event is kept; the redaction event is stored and clients receive the redacted view.

## Sync

`GET /_matrix/client/v3/sync` supports:

- `since`
- `timeout` (capped at 30 000 ms)
- `filter` (identifier or inline JSON)
- `full_state`
- `set_presence`

`include_leave` is read from the filter (`room.include_leave`, default `false`). Forgotten rooms are never returned.

`next_batch` is the current global stream counter as a string. It is opaque and never decreases.

Initial sync returns:

- joined rooms with state, timeline, ephemeral events, account data, and unread counters;
- invited rooms; left rooms are included for incremental sync or when `include_leave` is enabled;
- global account data;
- presence (local and federated);
- to-device events;
- device-list changes are omitted on initial sync; incremental sync returns derived changes restricted to users sharing a room.

Incremental sync:

- returns changes with `stream_ordering > since`;
- returns full state for rooms joined after `since`;
- always returns a new `next_batch`.

Long polling:

- waits up to `timeout` when nothing changed;
- an in-process notifier wakes waiters after a committed write;
- the listener is registered before the database read;
- timers and listeners are removed when the request ends.

Limits and features:

- initial timeline: 20 events per room by default, 100 maximum;
- incremental timeline: all new events, capped by the filter;
- `lazy_load_members` is supported;
- `unread_notifications` and `summary` are computed from receipts and membership.

Ephemeral events:

- typing (in memory; default 30 s expiry, with request timeouts clamped to 1–120 seconds);
- receipts;
- presence (local and federated, from the `presence` table), including `fr.wixonic.flow.status` (`online`, `idle`, `dnd`) and `fr.wixonic.flow.afk`.

### Sliding Sync (MSC4186, stable + historical native)

Simplified Sliding Sync (MSC4186) is served in both shapes, sharing one engine: the stable `POST /_matrix/client/v4/sync` (advertised as `org.matrix.simplified_msc3575.stable`) and the historical native endpoint `POST /_matrix/client/unstable/org.matrix.simplified_msc3575/sync` (advertised as `org.matrix.simplified_msc3575`), which is what currently published Element X / matrix-rust-sdk builds send their sync loop to. The old MSC3575 proxy protocol is not implemented. The shapes are not wire-compatible: the unstable shape is translated to the stable shape before the engine runs (query `pos`/`timeout`/`set_presence`, `ranges`, required-state `[type, state_key]` pairs with `*` wildcards and `$LAZY`, `is_invite`, Synapse-shaped extensions) and the response is translated back (`invite_state`, `unstable`-style rooms with unread counts, to-device under `events`, typing/receipts as full ephemeral events). Connections are namespaced per shape, so the same `conn_id` can be used on both endpoints independently; a `pos` from one shape is not valid on the other.

Requests carry `conn_id`, `pos`, `timeout`, and `set_presence` in the JSON body. An omitted `set_presence` leaves the current Matrix presence and FLow fields unchanged; an explicit value updates the base state and clears AFK. Lists support inclusive `range`s and the `is_dm`, `spaces`, `is_encrypted`, `is_invited`, `room_types`/`not_room_types`, and `tags`/`not_tags` filters; rooms are ordered by latest activity and `count` ignores the range. Room subscriptions complement list ranges. At most 100 lists and 100 subscriptions per request; `timeline_limit` is capped at 100.

Connection state is persisted (`sliding_sync_connections`, `sliding_sync_rooms`, migration `0010`):

- `pos` is an opaque `v1_<generation>_<stream>` token scoped to the user, device, and `conn_id`.
- Two tokens are valid: the last issued token (presenting it acknowledges the previous response and commits its per-room sent state) and the token used to obtain it (presenting it again regenerates the same delta from the acknowledged baseline, so a lost response is replayed).
- Any other token returns `400 M_UNKNOWN_POS`. Connections expire after one hour without a request and are capped per device.
- Per-room acknowledged state tracks the last-sent stream position, combined `timeline_limit`, combined `required_state`, the state event IDs already sent, and an `is_dm`/tags/membership fingerprint. This drives `initial` room results, delta timelines, `expanded_timeline` when a limit grows, required-state expansion, lazy-member exclusions, and state-deletion stubs.

Room results carry `bump_stamp`, `membership`, `lists`, and — for joined or previously joined rooms — `name`, `avatar`, `heroes`, `is_dm`, `required_state`, `timeline`, `limited`, `num_live`, `prev_batch`, and member counts. Invited rooms return `stripped_state` instead. A `pos` can be used as `from`/`to` in `/messages` and `/relations`.

Extensions (stable keys, with the unstable `org.matrix.msc45xx.*` aliases accepted and echoed): `to_device` (MSC4538; `since` acknowledges messages, `limit` defaults to 100), `e2ee` (MSC4543; device lists plus one-time-key counts), `account_data` (MSC4548; global plus per-room data including a synthesised `m.tag`), `receipts` (MSC4551; bare receipt content, initial receipts for rooms entering scope), and `typing` (MSC4508; bare `{user_ids}` per joined room). Per-room extensions honour the common `lists`/`rooms` scoping from MSC4508. Unknown extensions are ignored. Long polling wakes on room changes and on any enabled extension change.

Limits: 16 connections per device, 1-hour connection TTL, 30 s long-poll cap (shared with `/v3/sync`).

## Media

All media uses the standard Matrix media API. There is no custom restore endpoint, no P2P transfer, and no server-side decryption.

### Unencrypted media

- Content type detected from magic bytes.
- EXIF and GPS metadata stripped.
- Images resized and re-encoded with ImageMagick.
- Thumbnails generated with ImageMagick (`scale` and `crop` are cached separately; concurrent identical requests share one job and the result is published by atomic rename).
- Video thumbnails: one frame (near 1 s, else the first frame) is extracted with ffmpeg and then thumbnailed like an image. Without ffmpeg, video thumbnails return `404`.
- Content-addressed deduplication allowed.
- Downloads honour a single `Range` request (`206` with `Content-Range`, `416` when unsatisfiable, full body for malformed or multi-range). A `:fileName` download segment overrides the stored filename, when valid. Responses carry `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox`; only safe image/audio/video types are served inline, while SVG, HTML, and unknown types are attachments.
- Thumbnails require positive integer `width` and `height` (capped by configuration) and an optional `method` of `scale` (default) or `crop`; invalid values return `M_INVALID_PARAM`.
- `GET /_matrix/client/v1/media/config` and `GET /_matrix/media/v3/config` require authentication.
- Limits: 256 MiB per upload, 100 000 000 pixels, 4096 px maximum dimension.

ImageMagick and ffmpeg run through `execFile`, never a shell, with a hardened `policy.xml`, memory/map/disk limits, a 20 s timeout, and at most 2 concurrent jobs. Binary resolution in `src/homeserver/config.ts` checks known absolute locations (e.g. `/opt/homebrew/bin/magick`, `/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg`), then bare names on `PATH`. Edit the corresponding `binary` setting for other installations. If ImageMagick fails, the original file is served and the error is logged. SVG uploads are always rejected (`403 M_FORBIDDEN`); there is no sanitisation path.

### Encrypted media

The upload endpoint carries no room identifier, so encrypted media is detected from `application/octet-stream` and from bytes that do not match a known media signature.

For encrypted media:

- stored byte-for-byte;
- no compression, thumbnail, deduplication, or EXIF handling;
- the server never sees the file key or IV;
- size limits still apply;
- thumbnails, if any, are generated and uploaded by the client.

Compression must happen on the client before encryption.

### Retention

Retention uses `m.room.retention`:

- default: no retention;
- `max_lifetime` is honoured;
- a background job runs every 60 s;
- media referenced only by events older than `max_lifetime` is deleted;
- events themselves are not deleted;
- deleted blobs return `404 M_NOT_FOUND`;
- media still referenced by a non-expired event is kept.

### Orphan cleanup

Local uploads that nothing references — no event content, avatar (`users.avatar_url`), or account data (global or per-room) — are deleted (blob and thumbnails) once older than `media.orphanMaximumAgeMilliseconds` (default 30 days), by the same 60 s background job. This covers uploads abandoned before the referencing message, avatar, or account-data write happened. There is no per-user storage quota: a referenced file is never collected by this job.

### Remote media

Media downloads and thumbnails accept a `serverName` path segment. Local media is served from disk. Remote media is fetched through the signed federation media endpoint. Full downloads (no `Range`, at most the upload size cap) are cached on disk under a hash of server name and media identifier, metadata sidecar included, and served from there — mxc identifiers are immutable. Range requests are forwarded to the origin or answered from the cache file, including `206`/`416` and `Content-Range`. Remote thumbnails are proxied live and not cached. Upstream headers are never copied to clients: content type, disposition, filename, and caching are regenerated locally, and the same sandbox/nosniff policy applies. Cache entries not refreshed for 30 days are evicted by the orphan job; eviction loses nothing because the origin server stays authoritative.

### URL previews

`GET /preview_url` fetches Open Graph metadata:

- 10 s timeout, 2 MiB maximum, 3 redirects;
- private and transition IP ranges are blocked;
- `previewUrl.allowedHosts` is empty by default, which allows any public host. Set a non-empty list to restrict previews to those hosts (subdomains included); private and loopback addresses are always refused.

## End-to-end encryption

The server is opaque. It stores and relays:

| Endpoint | Purpose |
|---|---|
| `POST /keys/upload` | Device keys and one-time keys |
| `POST /keys/query` | Device keys for users |
| `POST /keys/claim` | Claim one-time keys |
| `PUT /sendToDevice/{type}/{txnId}` | To-device messages |
| `POST /keys/device_signing/upload` | Cross-signing keys |
| `POST /keys/signatures/upload` | Signatures made by the authenticated user |
| `GET/POST/PUT/DELETE /room_keys/version…` | Key backup versions |
| `GET/PUT/DELETE /room_keys/keys…` | Key backup sessions |

Delivery semantics:

- to-device messages are delivered through `/sync` and deleted only up to the client's `since` cursor (at-least-once);
- device list changes are derived per user and restricted to users sharing a room (`device_lists.left` is always empty, and an initial sync omits device list changes);
- `user_signing_keys` are returned only to the owning user and never exposed to other users or federation;
- fallback keys are uploaded, served when one-time keys are exhausted, marked as used, and reported through `device_unused_fallback_key_types`;
- key backup uploads/deletions only affect the current version; a non-current `version` returns `403 M_WRONG_ROOM_KEYS_VERSION` with `current_version`, and `count` reports all stored sessions;
- `POST /_matrix/client/v3/keys/signatures/upload` stores signatures for known local devices, cached remote devices, and cross-signing keys, and reports per-key failures (`M_INVALID_SIGNATURE`, `M_NOT_FOUND`);
- changing cross-signing keys requires `m.login.password` UIA;
- `POST /_matrix/client/v3/delete_devices` revokes multiple devices with `m.login.password` UIA.
- QR-code login (MSC4108) is supported: the rendezvous channel endpoint, `GET /_matrix/client/v1/auth_metadata`, dynamic client registration, the OAuth device authorization grant, the authorization code grant (PKCE S256, `response_mode` `query`/`fragment` honoured) and refresh-token rotation/revocation. Consent happens in the web interface (`client.webOrigin` in `src/config.ts`, default `https://flow.wixonic.fr/qr-login/` and `/oauth/authorize/`), which calls the authenticated approve/deny/authorize APIs, the public client-name lookup (`GET /_matrix/client/v1/oauth2/clients/:clientId`) and the authenticated device-grant info lookup; the core serves no HTML. Issued access tokens are ordinary FLow sessions bound to the device ID requested in the OAuth scope.

Ghosts never receive keys. Encrypted rooms cannot be mirrored by the bridge.

## Federation

Federation is a deliberate subset of the Matrix Server-Server API. It is enabled by default and can be turned off with `federation.enabled = false` in `src/homeserver/config.ts`. The inbound endpoint list is in [API reference](api.md#federation-inbound).

### Identity and trust

- Each server has an Ed25519 signing key generated at first start and stored in `server_keys`.
- `GET /_matrix/key/v2/server` publishes `verify_keys`, `old_verify_keys`, `valid_until_ts`, and a self-signature.
- Remote keys are fetched on demand and cached in `remote_server_keys`; an expired or unknown key triggers one refresh. Published Ed25519 public keys use unpadded base64.
- Inbound requests must carry an `X-Matrix` `Authorization` header. The signature covers the method, URI, origin, destination, and the JSON body.
- Local events are signed with the server key over their redacted representation (room-version specific); verification applies the same redaction to inbound events. Inbound events must have a valid content hash and a signature from the sender's server. Restricted joins must additionally be signed by the server of `join_authorised_via_users_server`, and that server will only sign when the authorising user is joined to the room, has invite power, and belongs to an allowed room.
- Inbound transactions are reserved atomically by `(origin, transaction_id)`, so concurrent retries do not apply PDUs/EDUs twice; `m.direct_to_device` EDUs are deduplicated by `(origin, message_id)`.
- Remote `/keys/query` and `/keys/claim` responses are filtered to the requested server/users/devices and validated (`user_id`/`device_id` matching); cached remote devices missing from a fresh response are purged.
- Room ACL `allow`/`deny` entries are matched as glob patterns (`*`, `?`); `allow_ip_literals` is honoured. Blocked servers and room ACLs are enforced on inbound and outbound federation paths.

### Discovery

1. If the server name contains an explicit port, `https://<server_name>` is used directly.
2. Otherwise `https://<server_name>/.well-known/matrix/server` is fetched and `m.server` is used.
3. If no well-known file exists, `https://<server_name>:8448` is used.
4. `localhost`, `127.0.0.1`, and `::1` may use plain HTTP for local development only (`federation.insecureHosts`).

### Outbound behaviour

- Joining a remote room or alias performs `make_join`, signs the returned template, calls `send_join`, and ingests the returned state and auth chain.
- Restricted rooms are authorised by a local user who is joined to an allowed room and has invite power; the template carries `join_authorised_via_users_server`.
- Inviting a remote user sends the invite through `/v2/invite` with the current stripped room state.
- Every local event in a room with remote members is written to `federation_outbox` and delivered in transactions by a background worker, with exponential backoff and restart durability. Transactions to a given destination are serialised through a per-server queue, so Synapse never sees concurrent transactions from FLow.
- Paginating past the local timeline of a remote room calls `/backfill` and ingests the returned history with negative local stream ordering, so it appears before the known timeline and does not wake `/sync`. Inbound `/backfill` walks the `prev_events` DAG instead of stream ordering.
- Missing ancestors are fetched with `/get_missing_events`; unresolved PDUs wait in `federation_pending_events` and are retried by the worker up to `maximumPendingEventAttempts`, then dropped. Outbox entries stop retrying after `outboxMaximumAttempts`.
- E2EE key queries and claims are split by server and forwarded; remote device keys are cached, and to-device messages are delivered to remote servers. Device-list changes only target servers sharing a joined room.
- The remote room is persisted only after `send_join` succeeds.
- Typing, read receipts, presence, and device-list updates are forwarded as ephemeral EDUs. Private read receipts stay local.
- Remote profiles and aliases are resolved through the federation query endpoints.
- Remote media is proxied through the signed federation media endpoints.
- `federation.blockedServers` and `m.room.server_acl` are enforced on inbound requests and outbound delivery.

### Limits

- Conflicting remote state branches are resolved with `StateResolution` (power events + mainline ordering).
- Inbound events are auth-checked against their `auth_events` (or current state). Missing ancestors are fetched with `get_missing_events`; if they are still unavailable the PDU is queued in `federation_pending_events` and retried.
- Remote room history is backfilled on demand when paginating past the locally known timeline.
- Restricted joins are supported when a local user with invite power is present in one of the allowed rooms. Knock-restricted joins are not supported.
- Remote device-list updates are stored in `e2ee_remote_device_keys` and served as a fallback when the remote server is unavailable. Cross-signing keys are still fetched on demand.
- Presence is federated as `m.presence` EDUs to servers sharing a room (deduplicated within 30 s when unchanged), and outbound federation transactions are serialised per destination server.
- Room upgrades, knocking, and cross-server moderation tools are not federated.
- Remote users are stored as kind `remote`; they cannot log in, receive local devices, or hold local E2EE keys.
- `GET`/`POST /publicRooms` supports local filtering (`generic_search_term`) and proxies `?server=` queries over federation.

## Errors, rate limits, and request sizes

Errors use the Matrix shape:

```json
{
  "errcode": "M_FORBIDDEN",
  "error": "Human-readable message"
}
```

Implemented error codes:

`M_FORBIDDEN`, `M_UNKNOWN_TOKEN`, `M_MISSING_TOKEN`, `M_BAD_JSON`, `M_NOT_JSON`, `M_NOT_FOUND`, `M_LIMIT_EXCEEDED`, `M_UNRECOGNIZED`, `M_UNKNOWN`, `M_TOO_LARGE`, `M_UNKNOWN_POS`, `M_USER_IN_USE`, `M_ROOM_IN_USE`, `M_INVALID_PARAM`, `M_INVALID_USERNAME`, `M_WEAK_PASSWORD`, `M_WRONG_ROOM_KEYS_VERSION`, `M_INVALID_SIGNATURE`.

Rate limiting:

| Scope | Default |
|---|---|
| Source address | 120 requests per 60 s |
| Account | 300 requests per 60 s |
| Client IP header | `x-client-ip` (trusted when `trustClientAddressHeader` is true) |

Rate-limited responses include `retry_after_ms` and `Retry-After`.

Request limits:

- JSON body: 1 MiB.
- Media upload: 256 MiB.
- Image: 100 000 000 pixels, 4096 px per dimension.
- Event type, state key, transaction ID: 255 bytes.
- Redaction reason: 1024 bytes.
- Display name: 256 characters.
- Room name: 256 characters; topic: 1024 characters; alias: 255 characters.

## Known gaps

| Area | Gap |
|---|---|
| Room versions | Versions `< 6` are rejected. |
| Federation | Subset only: no knock-restricted joins, no federated room upgrades. |
| Sync | Sliding Sync in stable (`/v4/sync`) and historical native shapes; the MSC3575 proxy protocol is not served, the `spaces`/`tags` list filters are dropped in the unstable shape, and the profiles/thread/sticky-events extensions are ignored. |
| E2EE | `device_lists.left` is always empty. |
| Remote media | Downloads cached on disk (30-day eviction); thumbnails proxied live. |
| SSRF | Federation/preview hostnames are resolved and checked before the request, but the HTTP client resolves them again; DNS rebinding is not fully mitigated. |
| Voice/video | Signaling events are stored, but `/voip/turnServer` is empty. |
| Presence | Basic and FLow status/AFK presence are implemented; rich activities, public rich-presence APIs, and embeds remain. |
| Search | `/search` is not implemented. |
| Threads | `/rooms/{id}/threads` is not implemented; relations work. |
| Room settings | `/rooms/{id}/summary` is not implemented. |
| Push | No pusher endpoints or push gateway, so mobile push notifications are impossible. |
| SSO | `m.login.sso` and `m.login.token` are not implemented; OAuth/QR login and FLow ID OpenID ownership proofs are implemented separately. |
| Registration | Username is required; the server never generates one. |
| Internal API | Loopback HMAC API implemented for bridge system/ghost and FLow ID local provisioning plus mirror writes; general provisioning outside FLow ID, bridge room creation, migration deactivation, and persistent audit remain. |


