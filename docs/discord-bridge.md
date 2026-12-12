# Discord Bridge

Status: **tranche 1 implemented** — Discord → Matrix mirror (messages, edits, deletions, reactions, attachments, backfill) plus the homeserver internal API it depends on. Matrix → Discord forwarding, account migration and the advanced self-bot tier are **not yet implemented** (see the checklists below).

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

## Internal API (implemented)

Implemented in `src/homeserver/components/internal.ts`, mounted on the homeserver under `/_internal/*`. It is **disabled unless a secret of 16+ characters is configured** via `internal.secret` in `src/secrets.json` (or `FLOW_INTERNAL_SECRET`); with no secret every call returns `403`.

| Endpoint | Purpose |
|---|---|
| `GET /_internal/health` | Liveness + kill-switch state (still HMAC-authenticated) |
| `POST /_internal/users` | Create or update a ghost or bot: `{localpart, kind, displayname?, password? (bot only, required on creation), avatar_url?}` → `{user_id, created}` |
| `PUT /_internal/users/{userId}/profile` | Partial profile update (`displayname` and/or `avatar_url`, `null` clears) |
| `POST /_internal/rooms` | Create a room as a bot user: `{creator_identifier, name?, topic?, alias_localpart?, visibility?, type?: "m.space", invite?, initial_state?}` → `{room_id, created}`. An existing `alias_localpart` returns the existing room. |
| `POST /_internal/rooms/{roomId}/join` | Add a ghost/bot without a token: the room creator invites if needed, then the user joins → `{joined}` |
| `PUT /_internal/rooms/{roomId}/send/{eventType}/{txnId}` | Send an event as a ghost or bot, idempotent per `(sender, txnId)`: `{sender, content, state_key?, redacts?}` → `{event_id}` |
| `POST /_internal/deactivate` | Deactivate a ghost/bot and revoke its tokens |

Rules:

- Authenticate with an HMAC-SHA256 over method, pathname, timestamp (Unix ms), nonce and the SHA-256 of the raw body — see `src/shared/internal-auth.ts` for the exact signing string and header names (`x-flow-internal-timestamp|nonce|signature`). Clock skew over 60 s and nonce replays are rejected.
- When the surrounding `Server` stamps `x-client-ip` from the socket address, non-loopback sources are rejected before the HMAC check. In production the routes share the public `api.flow.wixonic.fr` origin, so **the secret is the real boundary**: keep it private, and prefer running the bridge on the same machine.
- Ghost writes are restricted to local ghost/bot senders; ghost senders must use the `@_discord_*` namespace, ghosts cannot send state events, and humans are never impersonated.
- Every accepted/rejected call is audit-logged (action + outcome, never bodies or secrets).
- Kill switches stop writes immediately with `503`: `internal.killSwitch: true` in `src/secrets.json` (or `FLOW_INTERNAL_KILL_SWITCH=1`) on the homeserver, `FLOW_BRIDGE_KILL_SWITCH=1` on the bridge (its outbox worker pauses). Both are read per request/loop, no restart needed.

## Discord → Matrix

Conversions (Discord → Matrix, implemented in `src/discord/lib/bridge.ts` + `convert.ts`):

- [x] Text and Markdown → `m.room.message` with `format: org.matrix.custom.html` (subset converter: bold/italic/underline/strike/code/blocks/quotes/links, everything else escaped).
- [x] Attachments: download, re-upload to Matrix media through the bridge bot, rewrite the URL. Discord CDN URLs expire, so never store them long-term.
- [x] Replies → `m.in_reply_to`.
- [x] Mentions → resolved to ghost Matrix IDs (with a fallback MXID before first sight), channels/roles/custom emoji rendered as text.
- [x] Edits → new event with `m.replace` relation.
- [x] Deletions → `m.room.redaction` (text and attachment events).
- [x] Reactions added/removed → `m.reaction` / redaction of the reaction event.
- [ ] Threads and pins.
- [x] Per-channel backfill with a cursor (`npm run backfill`), respecting Discord rate limits (429 `retry_after` honored).
- [x] Idempotency by Discord message ID at three layers (bridge mapping table, outbox dedupe keys, internal-API transaction IDs); a retry never duplicates a Matrix event.
- [x] Outbox table with exponential backoff and a dead-letter queue (12 attempts).
- [x] Every mirrored event carries `fr.wixonic.bridge.origin` (guild/channel/message IDs) for loop prevention.
- [x] Ghost profiles sync on sight (display name + avatar re-uploaded to Matrix media when changed).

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

## Data model (implemented)

The bridge owns a private SQLite database (`BRIDGE_STORAGE_DIR/bridge.sqlite`, default `src/discord/storage/`). It never touches `flow.sqlite`.

| Table | Purpose |
|---|---|
| `bridge_users` | Discord ID ↔ Matrix ghost ID, last synced display name / avatar URL |
| `bridge_guilds` | Discord guild ↔ Matrix space |
| `bridge_channels` | Discord channel ↔ Matrix room, name/topic, backfill cursor |
| `bridge_messages` / `bridge_message_events` | Discord message ID ↔ Matrix event ID(s) (text + attachments) |
| `bridge_reactions` | (message, user, emoji) ↔ Matrix reaction event ID |
| `bridge_media` | Source-URL hash → Matrix `content_uri` (avatar/attachment upload cache) |
| `bridge_outbox` | Pending operations, attempts, next retry, dead-letter flag, last error |
| `meta` | Bot password/token and gateway session (resume across restarts) |

Store raw Discord IDs as text. Never reuse a Matrix event ID as a primary key for a Discord message; keep both sides explicit.

## Running the bridge

Discord side (developer portal):

1. Create a bot application; enable the **Message Content Intent** (privileged — without it, other people's message text arrives empty and the bridge logs a warning). The bridge does **not** request the Server Members intent.
2. Invite the bot to **every** guild it will mirror with **View Channel + Read Message History** (`permissions=66560`) **and the `applications.commands` OAuth scope** (required for the `/flow-bridge` slash commands, which the bridge registers itself per guild on startup/`GUILD_CREATE`). **No Administrator permission is required** — mirroring is read-only. Channels where the bot lacks View Channel simply never reach it (Discord filters them; private channels stay private). For the upcoming Matrix → Discord direction, also grant: Add Reactions, Send Messages, Embed Links, Attach Files, Manage Webhooks, Send Messages in Threads (the portal's default install set may include more — moderation permissions such as Ban/Kick/Manage Roles are never required by the bridge, and least-privilege invites are preferred).

### Permission requirements (both sides)

- **Discord side (no Administrator needed):** in each guild, the bot must be the guild owner, hold the Administrator bit, or have View Channel + Read Message History at guild level (`computeDiscordGuildAccess`, cached 5 minutes; transient API errors retry through the outbox rather than caching a guess). A guild that fails the check is skipped entirely — no space, no rooms, no messages — with an error log naming the missing permissions, until they are granted. Missing permissions for the *next* tranche (Matrix → Discord: Add Reactions, Send Messages, Embed Links, Attach Files, Manage Webhooks, Send Messages in Threads) are reported as warnings by `npm run check`, never as failures. Note that guild-level permissions do not override per-channel overwrites: channels the bot cannot view are simply not mirrored.
- **Matrix side:** the bridge bot (`@flow_bridge`) is the creator of every space/room and therefore holds power level 100. When a room under a bridge alias already exists (manually created, or the bot was kicked/demoted), adoption is verified against `m.room.power_levels` + membership before any state is sent; a room the bot does not administer triggers the alias fallback and is reported as a conflict (see `/flow-bridge repair`).

`npm run check` audits both sides in one pass (every in-scope guild the bot belongs to, every mapped Matrix space/room) and exits non-zero listing each failure.

### Which guild mirrors where

The bot joins several Discord servers; mirroring never crosses between them:

- Every mapping is keyed by Discord snowflake IDs (globally unique): `bridge_guilds` (guild → space) and `bridge_channels` (channel → guild + room). Room aliases derive deterministically from the IDs (`#discord-guild-<guildId>`, `#discord-<channelId>`), so the pairing re-derives identically even if the bridge database is lost — and a squatted alias is caught by the power-level check above.
- At send time the room is resolved from the message's `channel_id`. The message's `guild_id` is cross-checked against the stored channel mapping and, for unmapped channels, against Discord's own channel record; any mismatch skips the message with an error instead of mirroring it into the wrong server. Re-ensuring a channel under a different guild than its stored mapping is refused outright.
- The Matrix space tree itself carries the pairing (`m.space.child` / `m.space.parent` state events sent by the bot), independent of the bridge database.
- `npm run status` prints the full routing table (guild → space → channels → rooms) for eyeballing.

### Connecting a guild (the full flow)

1. A guild admin invites the bot with View Channel + Read Message History (and the `applications.commands` scope) — that invitation *is* the opt-in; nothing mirrors before the bot is in the guild with those permissions.
2. On `GUILD_CREATE` the bridge interoperates with nothing pre-existing: it **creates** the guild's Matrix space (`#discord-guild-<guildId>`, type `m.space`, created by `@flow_bridge`) and one room per text/announcement channel inside it, recording the pairing in `bridge_guilds`/`bridge_channels`. That creation is how the bot "knows" the linked Matrix guild — it is the creator, it is power level 100 there, and the mapping is keyed by the Discord guild ID. Note where that space lives: on **this** homeserver (`flow.wixonic.fr`), because the internal API is local-only and `@flow_bridge` is a local account — the bridge cannot create spaces on other homeservers. The guild's Matrix mirror is therefore hosted by whoever runs this FLow instance, and initially owned by the bridge bot. A guild admin reclaims co-ownership with `/flow-bridge owner <@mxid>` (grants PL 100 to that Matrix user in the space and every channel room; the bot keeps its own PL 100 so it can keep linking channels), or sidesteps the default space entirely with `/flow-bridge link` below.
3. If the community already has a Matrix space (created by hand in Element), a guild admin can point the guild at it instead from any mirrored channel:

   ```
   /flow-bridge link #my-space:flow.wixonic.fr
   ```

   The bot resolves the alias, verifies it administers that space (invite `@flow_bridge:flow.wixonic.fr` into the space and grant power level 100 first — the bot refuses otherwise, with instructions), records the pairing, and re-links every existing channel room into the adopted space (`m.space.child`/`m.space.parent` state events, detached from the previous default space). `/flow-bridge unlink` clears the pairing; a fresh default space is then created and *new* channels land there (existing rooms/history stay in the previously linked space).

### Guild self-service commands

Slash commands (`/flow-bridge …`) registered automatically per guild, usable by a guild owner / Administrator-permission holder in any mirrored channel, answered in the interaction response, and refused with an explanation for non-admins:

| Command | Effect |
|---|---|
| `/flow-bridge status` | Guild/space mapping, enabled state, this channel's state, bridge bot MXID |
| `/flow-bridge disable` / `enable` | Stop/resume mirroring for the whole guild (rooms and history are kept) |
| `/flow-bridge pause` / `resume` | Stop/resume mirroring for the current channel only |
| `/flow-bridge backfill [limit]` | Queue this channel's recent history (oldest first, capped by `FLOW_BRIDGE_BACKFILL_MAX`) |
| `/flow-bridge link <#alias\|!roomId>` | Adopt an existing Matrix space as this guild's space (see above) |
| `/flow-bridge unlink` | Detach from the current space; a fresh default space is created |
| `/flow-bridge repair` | Clear dead-lettered ops for this guild, detach room mappings the bot no longer administers, and re-provision |
| `/flow-bridge owner <@mxid>` | Grant that Matrix user power level 100 in this guild's space and channel rooms (co-ownership of the mirror) |

Conflicts are detected, surfaced in `/flow-bridge status`, and resolved by `/flow-bridge repair`: dead-lettered outbox ops (cleared and retried), mappings pointing at rooms the bot no longer administers or that no longer exist (detached and re-provisioned), and alias squats (a pre-existing `#discord-…` room the bot does not administer is passed over automatically at creation time in favour of a fresh room — grant the bot PL 100 on the squatted room and `repair` will re-adopt it).

Known limits of this tranche: mirror rooms are created **public** (any FLow user can join/read them — do not bridge a guild whose content must stay private until per-guild visibility exists), DMs/threads/forums are not mirrored, and there is no per-channel exclusion list beyond `pause`.

Secrets live in **`src/secrets.json`** (git-ignored — paste the values there, no `.env`):

```json
{
	"discord": { "token": "" },
	"internal": { "secret": "", "killSwitch": false },
	"bridge": { "botPassword": "" }
}
```

- `discord.token` — the bot token (bridge only).
- `internal.secret` — the internal-API HMAC secret, **16+ characters, required to enable the internal API** on the homeserver. Both processes read the same file, so they agree by construction. Changes take effect without a restart (the file is re-read on mtime change).
- `internal.killSwitch` — `true` freezes internal-API writes on both sides.
- `bridge.botPassword` — optional; when empty the bridge generates the bot password once and stores it in its own database.

Environment variables still win when set (`DISCORD_TOKEN`, `FLOW_INTERNAL_SECRET`, `FLOW_BRIDGE_KILL_SWITCH`, …), which is how tests stay hermetic (`FLOW_SECRETS_FILE` can point at an alternate file).

Bridge environment (non-secret settings):

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `FLOW_INTERNAL_URL` | no | `http://127.0.0.1:3073` | Internal API base |
| `FLOW_MATRIX_URL` | no | `FLOW_INTERNAL_URL` | Public client API base (bot login, media upload) |
| `FLOW_BOT_LOCALPART` | no | `flow_bridge` | Bridge bot localpart |
| `FLOW_BOT_PASSWORD` | no | generated once, stored in the bridge DB | Bot password |
| `FLOW_BOT_DISPLAYNAME` | no | `FLow Bridge` | Bot display name |
| `BRIDGE_STORAGE_DIR` | no | `src/discord/storage` | Bridge SQLite directory |
| `FLOW_BRIDGE_GUILD_IDS` | no | all guilds | Comma-separated guild allowlist |
| `FLOW_BRIDGE_KILL_SWITCH` | no | off | `1` pauses the outbox worker (or set `internal.killSwitch` in `src/secrets.json`) |
| `FLOW_BRIDGE_BACKFILL_MAX` | no | `500` | Max messages per backfill run/channel |
| `FLOW_BRIDGE_MAX_ATTACHMENT_BYTES` | no | 100 MiB | Skip larger Discord attachments |

Modes (`cd src/discord`):

```sh
npm run check     # internal API health + bot provisioning/login + gateway + permission audit on both sides
npm start         # gateway consumer + outbox worker (the long-running mode)
npm run backfill  # mirror recent history for mapped channels (optional channel ID argument)
npm run status    # mapping/outbox counts as JSON
npm test          # converter, bridge-service and internal-API suites
```

Mirrors are **unencrypted public rooms** (`#discord-<channelId>`) grouped under a space (`#discord-guild-<guildId>`), both created by the bridge bot. Only text and announcement channels mirror; DMs, threads, voice and forums are skipped for now.

## Exit criteria

- [ ] A Discord channel and its Matrix room stay consistent for 72 hours. (Pending a real bot token; covered by unit/integration tests until then.)
- [x] No echo loop source: mirrored events carry `fr.wixonic.bridge.origin`, and the bot's own Discord messages are never mirrored. (Matrix → Discord does not exist yet, so there is nothing to echo.)
- [ ] A migration produces the expected message, profile, and room invitations. (Migration not implemented yet.)
- [x] The kill switch stops all writes within one second (per-request env check server-side, per-tick on the bridge).

## Open questions

| Question | Impact |
|---|---|
| Threads as rooms or as Matrix threads | Affects room count and notifications |
| Backfill depth and retention | Disk, rate limits, and legal exposure |
| Ghost profile sync frequency | API quota vs freshness |
| Matrix → Discord mechanics (webhooks per channel vs bot send) | Next tranche; loop prevention marker already emitted |
| Advanced mode at all | Legal/ToS risk vs features |

Resolved: E2EE vs mirror → mirror rooms are unencrypted (option 1 above); the bridge refuses nothing server-side, but it only ever creates unencrypted rooms.
