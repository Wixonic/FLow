# Discord Bridge

Status: **implemented in source, with a partial v1 feature set**. `Server` starts the bridge from `src/discord/` in the same Node.js process as FLow Core and FLow ID. It uses `discord.js`, the Matrix Client-Server API, and the homeserver's loopback internal API; a standalone entry point is also available.

The current bridge pairs Discord channels with Matrix rooms and mirrors text, media, edits, deletions, pins, and selected presence/ephemeral events. Mirror rooms must be unencrypted. Reactions, threads, Matrix-to-Discord redactions, and account migration are not implemented.

## Current capabilities

| Area | Implemented behavior |
|---|---|
| Pairing | One-shot Discord/Matrix channel pairing, unlink and status commands, admin/power-level checks, and optional webhook creation |
| Discord → Matrix | Text and Markdown/HTML, attachments and embed media, mapped user mentions, replies, edits, deletions as redactions, pins, and manual backfill |
| Matrix → Discord | Text and media through a channel webhook or bot fallback, limited edit propagation, pin propagation, and opt-in name/topic synchronization |
| Ephemeral events | Discord presence, typing indicators, and read receipts are synchronized to Matrix |
| Reliability | Matrix-to-Discord timeline messages and pins are queued in SQLite with per-room ordering and retries; origin markers prevent relay loops |

The following remain unimplemented:

- Reactions in either direction and Discord threads.
- Matrix-to-Discord redactions and removal of pins.
- Automatic backfill, a durable Discord-to-Matrix outbox, and a dead-letter queue.
- Discord account migration, OAuth/self-bot modes, guild Spaces, and bridge-managed room creation.
- Persistent bridge audit records.

## Architecture

```text
Discord Gateway / REST
         |
         v
FLow Bridge (src/discord/)
  - Discord client and slash commands
  - Pairing and channel mapping
  - bridge.sqlite storage
         |
         |--> Matrix Client-Server API (@system login, sync, join, and media)
         |
         |--> Loopback internal HMAC API
         |    (system/ghost and FLow ID local provisioning, plus mirror writes)
         v
FLow Core (homeserver)
  - SQLite metadata and events
  - Media on disk
```

The bridge never opens `flow.sqlite` directly. It stores its own state in `storage/bridge.sqlite` by default and uses the public Matrix API for `@system` plus the internal API for ghost/system provisioning and mirror writes.

## Setup

### Prerequisites

- A running FLow homeserver.
- A Discord bot token in `src/secrets.json` under `discord.token`.
- An HMAC secret in `src/secrets.json` under `internal.secret` to enable the internal API.
- Shared domains, storage, and internal API settings in `src/config.ts`; bridge options in `src/discord/config.ts`.

Example configuration with placeholders:

```json
{
  "discord": {
    "token": "<discord-bot-token>"
  },
  "internal": {
    "secret": "<hmac-secret>"
  }
}
```

The shared configuration supplies the bridge's Matrix URL, internal API address, server name, and storage directory. The previous `flow.homeserverUrl`, `flow.internalUrl`, `flow.serverName`, `flow.storageDirectory`, `internal.port`, and `internal.killSwitch` secrets-file settings are still read for compatibility and can override shared settings. Remove or update stale values when migrating; the legacy kill switch remains effective. Restart `Server` after changing settings.

If `flow.systemPassword` is absent, the bridge generates one and writes it to the secrets file on first startup.

### Run locally

From `src/`:

```sh
npm run dev:homeserver
```

This starts all three services. The bridge skips startup if its token or the internal secret is missing, and retries in the background when Discord or the homeserver is unavailable. It registers its slash commands on connection. To register them separately:

```sh
npm run deploy:discord
```

For a separate bridge process, set `autoStartWithServer: false` in `src/discord/config.ts`, restart `Server`, then run `CLIENT=dev npm run discord`. Leave `enabled: true`. Never run the standalone and integrated bridge against the same database at once.

Shutdown stops accepting new Discord events and waits for handlers already running before closing the database. There is no global shutdown deadline, so a stuck third-party operation can delay exit. Connection-cancellation and handler-draining tests use simulated Discord connections.

## Delivery and privacy

For joined rooms, timeline messages and pin events are written to `pending_matrix_events` in the same transaction as the Matrix sync cursor. Events in rooms listed in `@system`'s global `m.direct` account data are not queued or relayed. A failed delivery is retried with backoff and blocks later events in that room, not other rooms. The prepared text and boundaries are kept stable across retries, and successfully sent parts are recorded before the next part is attempted.

Delivery is **not exactly once**: a lost Discord response or a crash between a send and its SQLite write can still cause duplicates. For a message already partially sent by an older version without a delivery plan, the remaining split is reconstructed once after migration and may differ if its profile or links changed. A permanently failing event remains queued and can block its room; there is no automatic dead-letter queue. Discord-to-Matrix events and initial state/metadata updates do not have this persistent retry guarantee, and backfill remains manual.

Pairing codes and message excerpts are not deliberately written to logs. Pending events can contain message bodies and pairing commands, while the database also holds webhook tokens. Treat `bridge.sqlite`, its WAL, and backups as sensitive. Discord-origin media downloads require HTTPS, check each redirect and resolved address, and enforce configured byte and time limits.

## Pairing flow

1. In Discord, run `/bridge link` to create a one-shot code.
2. The target Matrix room must be unencrypted. The sender must be joined with power level `100`, and `@system` must already be joined.
3. In the Matrix room, send `!bridge link <code>`.
4. `@system` posts the second code in the same Matrix room.
5. In Discord, run `/bridge confirm code:<code>` to complete the link and optionally create a webhook.

## Identity and room mapping

| Discord | Matrix |
|---|---|
| User `123456789` | `@_discord_123456789:flow.wixonic.fr` (ghost) |
| Guild | Stored as metadata; no Matrix Space is created |
| Text channel | Matrix mirror room |
| Thread | Not mirrored; linking a thread is rejected |
| Webhook | Used for Matrix-to-Discord messages when available, with bot fallback |

Ghosts have no password, login access tokens, or E2EE keys and cannot authenticate. The internal API may create a synthetic `__bridge__` device row for transaction idempotency. Discord webhook messages are ignored by the Discord-to-Matrix relay.

## E2EE constraint

The server and bridge cannot read the contents of an encrypted Matrix room. Mirror rooms must therefore be unencrypted. Both channel pairing and internal mirror writes reject encrypted rooms.

## Internal API

The internal API is a separate HTTP listener bound to `127.0.0.1`, with default port `3074`. It is not mounted on the public router. Without `internal.secret`, it remains disabled. With `internal.killSwitch: true` in `src/config.ts` or the legacy secrets setting, signed non-health requests are rejected with `503`, while the health endpoint remains available.

| Method and path | Purpose |
|---|---|
| `GET /internal/health` | Returns health and kill-switch state; no HMAC required |
| `POST /internal/users` | Provision or update the `system` bot or numeric Discord ghosts |
| `POST /internal/id/users` | Provision or update a FLow ID local human by handle |
| `PUT /internal/users/{userId}/presence` | Set presence/status for a ghost or the system bot |
| `POST /internal/media?filename=&content_type=&uploader=` | Stream a media upload for a ghost or the system bot |
| `GET /internal/rooms/{roomId}/info?user_id=` | Read room encryption, name, membership, and power-level information |
| `POST /internal/rooms/{roomId}/join` | Join a ghost/system user to an existing unencrypted room |
| `PUT /internal/rooms/{roomId}/typing/{userId}` | Set typing state in an unencrypted room |
| `POST /internal/rooms/{roomId}/receipt/{receiptType}/{eventId}` | Set an `m.read` receipt |
| `PUT /internal/rooms/{roomId}/send/{type}/{txnId}` | Send an idempotent `m.room.message` |
| `PUT /internal/rooms/{roomId}/redact/{eventId}/{txnId}` | Create an idempotent redaction |
| `PUT /internal/rooms/{roomId}/state/{type}/{stateKey}` | Set `m.room.pinned_events`, `m.room.name`, or `m.room.topic` |

The API does **not** provide arbitrary human provisioning through `/internal/users`, bridge-managed room creation, profile updates through a separate endpoint, or migration deactivation. FLow ID local humans are provisioned through the dedicated `/internal/id/users` endpoint.

### Authentication and security

Except for the health endpoint, requests use HMAC-SHA256 over:

```text
method + "\n" + pathname + "\n" +
timestamp + "\n" + nonce + "\n" +
SHA256(body)
```

The required headers are `x-flow-timestamp` (Unix milliseconds), `x-flow-nonce`, and `x-flow-signature` (hexadecimal HMAC). Timestamps outside a 60-second window are rejected.

Security details and exceptions:

- Media uploads sign an empty body hash because the payload is streamed.
- Query parameters are not included in the signed pathname.
- Replay protection uses an in-memory nonce map and is cleared when the process stops or restarts.
- Operational logs are written, but there is no persistent per-call audit table.
- The kill switch rejects signed internal API requests other than health; it does not stop public Matrix API calls or Discord sends.

## Bridge storage

The bridge uses a separate SQLite database, `storage/bridge.sqlite` by default, with tables including:

- `pairing_codes`
- `channels`
- `messages`
- `ghosts`
- `bridge_direct_rooms` (`direct_rooms` is retained for migration from the old schema)
- `bridge_state`
- `processed_events`
- `pending_matrix_events`
- `matrix_message_parts`
- `bridge_migrations`

Back up `bridge.sqlite` together with `flow.sqlite`, `flow-id.sqlite` when FLow ID is in use, the media directory, and the secrets file. See [Operations](operations.md#backups).

## Planned work

- Add reactions and thread handling.
- Add Matrix-to-Discord redactions and pin removal.
- Add automatic backfill, durable Discord-to-Matrix delivery, and a dead-letter queue.
- Design account migration, including the required internal deactivation/provisioning endpoints.
- Evaluate guild Spaces, bridge-managed rooms, OAuth, and isolated self-bot modes. OAuth/self-bot modes remain future design and carry explicit terms-of-service risks.
- Add persistent audit records and expand end-to-end Discord coverage.
