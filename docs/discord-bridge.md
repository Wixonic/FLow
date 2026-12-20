# Discord Bridge

Status: **implemented (v1)** in `src/discord/` (Node.js + `discord.js`), with the homeserver loopback internal API in `src/homeserver/lib/internal-api.ts`. Pairing uses one-shot codes exchanged between the two rooms (the Matrix reply is delivered by DM from `@system:flow.wixonic.fr`); mirror rooms must stay unencrypted. Reactions and threads are intentionally not mirrored yet.

The bridge mirrors Discord channels into Matrix rooms, represents Discord users as local ghosts, and supports migrating a Discord identity to a FLow account.

## Scope

What it is:

- A Discord gateway/REST consumer that keeps Matrix mirror rooms in sync.
- A ghost-user provisioner, so Discord messages appear with their original authors.
- An account migration tool from Discord identities to FLow accounts.

What it is not:

- A Discord client replacement. Discord stays the source of truth for its own channels.
- A bridge for encrypted Matrix rooms. See [E2EE constraint](#e2ee-constraint).
- A federated service. Every ghost and every room is local to `flow.wixonic.fr`.

## Identity mapping

| Discord | Matrix |
|---|---|
| User `123456789` | `@_discord_123456789:flow.wixonic.fr` (ghost) |
| Guild | Space (`m.space`) |
| Text channel | Room, one per channel |
| Thread | Room with a parent relation, or a thread in the parent room |
| Webhook | Local bot user that writes the mirrored message |

Ghosts are `kind: "ghost"` users: no password, no devices, no tokens, no E2EE keys, cannot log in, cannot register, cannot join encrypted rooms. **Only the bridge may send events as a ghost**, enforced by the internal API.

## E2EE constraint

A Matrix room is either readable by the server or not.

| Room state | Bridge can read | Bridge can write | Notes |
|---|---|---|---|
| Unencrypted | Yes | Yes | Only workable option for a live mirror |
| Encrypted | No | No | The server and bridge see ciphertext only |

Options:

1. **Mirror rooms are unencrypted (recommended).** Discord history is already stored by Discord; E2EE would only protect the Matrix copy. Mark mirror rooms clearly.
2. **Encrypted rooms are never mirrored.** Users get a private room and a separate read-only mirror room.
3. **Client-side decryption bot.** The bridge runs a Matrix client with device keys, joins the room, and decrypts. Complex, needs verification, and the keys live on the server, which defeats the threat model.

This decision must be made before writing bridge code. It shapes the schema, the permissions, and the user-facing warnings.

## Architecture

```text
Discord Gateway / REST
        |
        v
FLow Bridge (Node process)
  - Discord client + event queue
  - mapping tables (guild/channel/message/webhook)
  - outbox with retries
        |
        v  internal HMAC API on 127.0.0.1
FLow Core (homeserver)
  - provisioning: create ghost/bot users
  - impersonation: send events as a ghost
  - room creation and membership
```

The bridge is a separate process. It never touches `flow.sqlite` directly; all writes go through the internal API so auth, power levels, and audit stay in one place.

## Internal API requirements

These endpoints do not exist yet. They belong to the homeserver work, not the bridge.

| Endpoint | Purpose |
|---|---|
| `POST /internal/users` | Create or update a ghost or bot with `kind`, `displayname`, `avatar_url` |
| `POST /internal/rooms` | Create a mirror room with a fixed set of state events |
| `POST /internal/rooms/{id}/join` | Add a ghost to a room without a token |
| `PUT /internal/rooms/{id}/send/{type}/{txnId}` | Send an event as a ghost, idempotent |
| `PUT /internal/users/{id}/profile` | Update a ghost profile |
| `POST /internal/deactivate` | Deactivate a user during migration |

Rules:

- Bind to `127.0.0.1` only.
- Authenticate with an HMAC over method, path, body hash, timestamp, and nonce. Reject clock skew over 60 s and replay.
- Ghost writes are restricted to the `@_discord_*` namespace.
- Every call is logged with the actor, target, and outcome.
- A global kill switch stops all ghost writes immediately.

## Discord → Matrix

Conversions:

- [ ] Text and Markdown → `m.room.message` with `format: org.matrix.custom.html`.
- [ ] Attachments: download, re-upload to Matrix media, rewrite the URL. Discord CDN URLs expire, so never store them long-term.
- [ ] Replies → `m.in_reply_to`.
- [ ] Mentions → resolved to ghost Matrix IDs, with a fallback to plain text.
- [ ] Edits → new event with `m.replace` relation.
- [ ] Deletions → `m.room.redaction`.
- [ ] Reactions → `m.reaction`.
- [ ] Threads and pins.
- [ ] Per-channel backfill with a cursor, respecting Discord rate limits.
- [ ] Idempotency by Discord message ID; a retry never duplicates a Matrix event.
- [ ] Outbox table with exponential backoff and a dead-letter queue.

## Matrix → Discord

- [ ] One Discord webhook per channel, name and avatar taken from the Matrix sender.
- [ ] Attachments re-uploaded to Discord (size limits apply).
- [ ] Edits and redactions propagated.
- [ ] Reactions propagated.
- [ ] **Loop prevention:** every mirrored Matrix event carries `fr.wixonic.bridge.origin`; events with that marker are never sent back.
- [ ] Only messages from allow-listed senders (humans and the bridge's own bot) are forwarded.

## Account migration

Matrix forbids changing the sender of past events, so a migrated user keeps their ghost in history.

- [ ] Ghost stays active and continues to mirror the Discord user.
- [ ] DM auto-reply: "This user migrated their account: `@new:flow.wixonic.fr`."
- [ ] On invite, reply once, then decline.
- [ ] Ghost profile gains a suffix, a status message, and `fr.wixonic.flow.migrated_to`.
- [ ] The real account is invited to shared rooms and receives the ghost's power level.
- [ ] Choose per user: keep mirroring as a ghost, or puppet the real account.

## Discord account integration

Two tiers, with explicit risk:

| Tier | Mechanism | Risk |
|---|---|---|
| **Simple** | User-installable Discord app + OAuth. The user keeps using Discord normally | Low, ToS-compliant |
| **Advanced** | Isolated self-bot token, encrypted at rest, explicit consent | High, against Discord ToS |

Advanced mode requirements:

- Token encrypted at rest with a key outside the repository.
- Explicit consent screen naming the risk and the exact scopes.
- Revocation endpoint and audit log.
- Kill switch.
- **Never** shipped in a mobile build.

## Planned data model

| Table | Purpose |
|---|---|
| `bridge_users` | Discord ID ↔ Matrix ghost ID, migration state, tokens |
| `bridge_guilds` | Discord guild ↔ Matrix space |
| `bridge_channels` | Discord channel ↔ Matrix room, webhook, backfill cursor |
| `bridge_messages` | Discord message ID ↔ Matrix event ID, hashes, timestamps |
| `bridge_webhooks` | Webhook ID ↔ channel and token reference |
| `bridge_outbox` | Pending operations, attempts, next retry, dead-letter flag |
| `bridge_audit` | Who did what, when, result |

Store raw Discord IDs as text. Never reuse a Matrix event ID as a primary key for a Discord message; keep both sides explicit.

## Exit criteria

- A Discord channel and its Matrix room stay consistent for 72 hours.
- No echo loop, including edits, deletions, and reactions.
- A migration produces the expected message, profile, and room invitations.
- The kill switch stops all writes within one second.

## Open questions

| Question | Impact |
|---|---|
| E2EE vs mirror (above) | Blocks the schema and permissions |
| Threads as rooms or as Matrix threads | Affects room count and notifications |
| Backfill depth and retention | Disk, rate limits, and legal exposure |
| Ghost profile sync frequency | API quota vs freshness |
| Advanced mode at all | Legal/ToS risk vs features |
