# Architecture

## Product scope

FLow is four products sharing one domain and one identity:

| Product | Purpose |
|---|---|
| **FLow Core** | Matrix homeserver. Speaks the Matrix Client-Server API to clients and a federation subset to other servers. |
| **FLow ID** | OpenID Connect identity provider. Discord, GitHub, and email sign-in. |
| **FLow Web / FLow App** | The daily-driver client, first as a web app, then as a Tauri desktop shell. |
| **FLow Bridge** | Discord mirror and account migration. |

v1 goals:

- Sign in with Discord, GitHub, or email — no Matrix password required.
- A client usable every day: spaces, rooms, files, reactions, E2EE.
- Mirror Discord channels into Matrix, preserving history and supporting migration.
- A read-only anonymous mode plus a contact inbox.
- Public presence, embeds, and shareable files.
- Operable on one machine.

## System diagram

```text
                        Internet
                           |
                    TLS (Server)
                           |
        +------------------+------------------+
        |                                     |
flow.wixonic.fr                     api.flow.wixonic.fr
        |                                     |
   website / client /                 FLow Core (/_matrix/*)
   .well-known/matrix/client           FLow modules (/_flow/*)
   .well-known/matrix/server                  |
                                              |
                                    SQLite + media on disk
                                              ^
                                              | internal HMAC API (loopback)
                                              |
                                     FLow Bridge (Discord)
                                              |
                                    Discord Gateway / REST

                 Other Matrix homeservers
                           |
                  Server-Server API (subset)
                           |
                  FLow Core (/_matrix/federation/*)
```

The FLow ID API shares `api.flow.wixonic.fr`; its static site at `id.flow.wixonic.fr` can be hosted separately from `Server`.

## Request flow

1. A client reads `https://flow.wixonic.fr/.well-known/matrix/client`.
2. It discovers `https://api.flow.wixonic.fr`.
3. `Server` routes the request to the FLow homeserver handler.
4. The homeserver answers using SQLite and the media directory.
5. The Discord bridge writes through the loopback internal API for system/ghost provisioning and mirror operations; `@system` also uses the standard Matrix Client-Server API.
6. Remote homeservers discover FLow through `/.well-known/matrix/server` or `api.flow.wixonic.fr:8448`, then use signed `/_matrix/federation/*` requests.
7. FLow ID's API is mounted at `api.flow.wixonic.fr` (development `127.0.0.1:3075`) and provisions local Matrix users through `/internal/id/users`; its static website is at `id.flow.wixonic.fr`.

`Server` checks that the services required by `Server/src/config.ts` are registered, opens its public listeners, then starts FLow Core, FLow ID, and FLow Bridge in that order. FLow Core is required; the bridge connects and retries in the background so Discord outages do not prevent the homeserver from serving requests. On shutdown, services stop in reverse order, public requests drain, and databases close.

## Components

### FLow Core (`src/homeserver/`)

The Matrix homeserver. It is mounted as a handler by the surrounding `Server` process; it does not open its own port in production.

- Client-Server API plus a Server-Server API subset (joins, invites, transactions, state reads, public rooms directory, E2EE forwarding, media). Room versions `6`–`12`; events are signed/verified over their redacted representation.
- One module per domain: `client`, `user`, `device`, `room`, `event`, `synchronizer`, `sliding-sync`, `media`, `encryption`, `receipt`, `tag`, `typing`, `presence`, `federation`.
- `src/homeserver/components/server.ts` owns the route table.
- `src/homeserver/lib/` contains storage, migrations, routing, rate limiting, UIA, request signing, federation transport, and helpers.
- `src/homeserver/lib/internal-api.ts` starts a separate loopback HMAC API on `127.0.0.1:3074` for system/ghost provisioning, FLow ID local user provisioning, and Discord mirror writes. It is not part of the public route table.

### FLow modules (`src/modules/`)

Handlers and lifecycle services loaded by `Server`:

- `homeserver.ts` — mounts the homeserver on `api.flow.wixonic.fr` (or `localhost:3073` in development).
- `well-known.ts` — serves `/.well-known/matrix/client` on `flow.wixonic.fr` (or `localhost:3073` in development).
- `well-known-server.ts` — serves `/.well-known/matrix/server` so remote homeservers find the federation endpoint.
- `id.ts`, `id-oauth.ts`, `id-discovery.ts` — mount the FLow ID API and discovery routes on `api.flow.wixonic.fr` (or `127.0.0.1:3075` in development).
- `discord.ts` — starts and stops the optional Discord bridge.

`Server/src/modules` is a symlink chain that ends in `FLow/src/modules`, so adding a file here makes it load automatically.

### FLow Web (`src/web/`)

The client. A static landing page plus the app under `src/web/app/` (design ported from Mercury, adapted to spaces/rooms). FLow Web is a partial read/write Matrix client: login/register and session restore, sync and pagination, text/reply/edit sending, reactions, redactions, resend, media upload/rendering, room/space creation, joins, unread/highlight badges, sanitized formatted-body/Markdown rendering, and profile/presence/moderation UI. The stack is vanilla JS (the Website/Eleventy build only bundles `.js`/`.css` entry points), `matrix-js-sdk`, rust-crypto WASM served locally, IndexedDB, and esbuild. Full Matrix parity and the canonical FLow profile and Files server APIs remain.

### FLow App (`src/app/`)

A Tauri v2 shell around the web client (`src/app/src-tauri/`, modeled on Mercury). The shell, bundled client, media-cache backend, and release `.app` are implemented. Client JS/CSS, icons/images, and rust-crypto WASM are bundled locally, but no font files are currently packaged. Third-party link embeds (YouTube, Apple Music, and OpenGraph images) can fetch remote assets at runtime, so network traffic is not limited to the configured homeserver. Keychain token storage, native notifications, and deep links remain; sessions currently use `localStorage`.

Media cache (`src/web/app/scripts/lib/media-cache.js`, shared web/desktop): two layers — in-memory dedup of concurrent requests and a persistent blob store (files under `appData/cache/media/` via Tauri commands on desktop, Cache Storage best-effort on web). Entries are keyed by mxc URL and variant, with a local index for size, kind, last access, pinned, and server-missing state. Quota, LRU eviction, purge, and storage-stats primitives exist. Current consumers use default thumbnail rendering and `original-open` when viewing files, video, audio, or images; room-open timeline archival, distinct pagination policies, manual pinning, and server-missing marking are not wired. Optional compression/encryption primitives exist, but the key is stored in webview `localStorage`, not an OS keychain; recovery export and background migration remain. See [Roadmap](roadmap.md#desktop-and-mobile-m10-m11).

### FLow ID

Identity service in `src/id/`, mounted on `api.flow.wixonic.fr` (or `127.0.0.1:3075` in development), with a separate static website at `id.flow.wixonic.fr`. It owns handles (unique, immutable, tombstoned), email/password verification, login alerts, sessions, profiles and the opt-in public page, Discord/GitHub OAuth, an OIDC provider (authorization code + PKCE, Ed25519 ID tokens, discovery, JWKS, userinfo), and Matrix OpenID account linking. The local `@handle:flow.wixonic.fr` mapping is created automatically and provisioned through the loopback `/internal/id/users` endpoint; FLow Core also exposes `/openid/request_token` and federation `openid/userinfo` for ownership proofs. The web UI covers auth and the account center; FLow Web shows the profile panel. Matrix SSO / `m.login.token` login remains; FLow Web multi-account switching is implemented. See [Operations](operations.md#flow-id) for provisioning ownership and account-closure limitations.

### FLow Bridge (`src/discord/`)

Implemented partial v1 bridge in `src/discord/`. It pairs Discord channels with unencrypted Matrix rooms and mirrors text, media, edits, deletions, pins, and selected ephemeral events. Matrix-to-Discord timeline messages and pins use a persistent per-room retry queue; the reverse direction and metadata synchronization do not have the same durability. Reactions, threads, Matrix-to-Discord redactions, account migration, and persistent audit remain. See [discord-bridge.md](discord-bridge.md).

## Identity model

| Kind | Password | Devices | Tokens | E2EE keys | Can log in |
|---|---|---|---|---|---|
| `human` | yes | yes | yes | yes | yes |
| `ghost` | no | synthetic `__bridge__` device only | no | no | no |
| `bot` | optional | yes | yes | optional | yes |
| `remote` | no | no | no | remote only | no |

Ghosts represent Discord users as `@_discord_<id>:flow.wixonic.fr`. They are local virtual users: they cannot authenticate, register, or participate in encrypted rooms. The internal API may create a synthetic `__bridge__` device row for transaction idempotency. Only the bridge may send events as a ghost.

## Data and storage

- **SQLite** (`node:sqlite`, WAL) for all metadata and events.
- FLow ID uses `storage/flow-id.sqlite`; the Discord bridge uses `storage/bridge.sqlite`.
- **Media on disk** under `storage/media/`.
- **Migrations** are TypeScript modules under `src/homeserver/lib/migrations/`. They are forward-only and checksum-locked; an applied migration must never be edited.
- **Timestamps** are Unix milliseconds.
- **Stream ordering** is a single global counter used as the `/sync` cursor.
- **Federation keys** are generated at first start and stored in `server_keys`; remote keys are cached in `remote_server_keys`.
- **Federation outbox** (`federation_outbox`) makes event delivery durable across restarts, with retry backoff.
- **Federation pending events** (`federation_pending_events`) holds PDUs whose ancestors are missing until they can be repaired.
- **Bridge pending events** (`pending_matrix_events`) and **FLow ID outboxes** persist queued relay, email, and local Matrix-provisioning work separately from the homeserver.
- **Remote E2EE keys** are cached in `e2ee_remote_device_keys`; presence lives in `presence`.

## Locked decisions

| ID | Decision | Rationale |
|---|---|---|
| AD-01 | Homeserver built from scratch in TypeScript | Rejects Synapse, Python, Docker; full control |
| AD-02 | Node.js 26+ | Deno migration is complete |
| AD-03 | Federation is a deliberate subset | Joins (public, invited, restricted), invites, transactions, backfill, missing-event repair, public rooms directory, E2EE forwarding, presence, media, and ACLs; conflicting state is resolved by a custom `StateResolution`, not a spec-exact state resolution v2 |
| AD-04 | Remote communities via federation and multi-account in the client | Federation covers direct joins; multi-account remains useful |
| AD-05 | Server name `flow.wixonic.fr`, base URL `https://api.flow.wixonic.fr` | Stable public identity |
| AD-06 | `Server` terminates TLS and routes API modules | Static sites may be hosted separately |
| AD-07 | Linear local writes per room (single extremity) | Local writes stay simple; conflicting federated branches go through `StateResolution` |
| AD-08 | Room versions `6`–`12` (default `10`) | Interoperates with current Synapse rooms (incl. opaque v12 room IDs and `additional_creators`); versions `< 6` are rejected |
| AD-09 | SQLite WAL plus media on disk | Single node, no Postgres |
| AD-10 | E2EE per room; server stays opaque | Compatible with server features outside encrypted rooms |
| AD-11 | Anonymous mode is read-only plus a contact inbox | No unauthenticated Matrix writes |
| AD-12 | **Future:** Discord migration keeps the ghost, adds an auto-reply and a migrated profile | Matrix forbids changing event senders; migration is not implemented |
| AD-13 | **Future:** Self-bot in two tiers: simple OAuth / isolated advanced token | Explicit ToS risk and containment; neither mode is implemented in the current bridge |
| AD-14 | Server-side media compression and retention, local export | Disk constraints on the Mac mini |
| AD-15 | Tauri v2 for desktop and mobile, web first | Maximum UI reuse |
| AD-16 | `WixiBot` is absorbed, then removed | One maintained Discord bridge |
| AD-17 | `.well-known/matrix/client` is served by a FLow module | Removes the Firebase dependency for discovery; if Firebase fronts `flow.wixonic.fr`, it must proxy this path or reproduce the file |
| AD-18 | Custom profile has one canonical server-side record, published via a custom `/_flow` API (account data is only a private mirror; standard/federation profile fields are opportunistic) | Account data is owner-private and cannot display anything to others; per-room state copies would cost O(users × rooms). See [Roadmap](roadmap.md#customization--profile-m8) |
| AD-19 | FLow Files expiry is enforced by a permanent SHA-256 registry: identical bytes always restore or refuse under their original expiry | Makes expiry non-circumventable by re-upload, at the accepted cost that the hosting server can correlate identical files across rooms |
| AD-20 | **Future:** The FLow AI agent is a per-user server ghost (`@_agent_of_<localpart>:…`); server-tier model processing is an explicit, user-chosen exception to AD-10 opacity for submitted context only | The agent must act and answer server-side (mentions, private space); BYOK/external tiers require a warning because content leaves FLow entirely. This requires an internal API extension; the current API provisions `system`, `_discord_*` ghosts, and FLow ID local humans, but not agent ghosts |

## Technical constraints

- No containers, no Python services.
- One `Server` process mounts the homeserver, FLow ID, and the Discord bridge. A standalone bridge entry point remains available for special deployments, but must not run alongside the integrated bridge.
- TLS certificate covering `api.flow.wixonic.fr`, `flow.wixonic.fr`, and `id.flow.wixonic.fr` when the same `Server` process terminates them. `Server` reads the certificate and key once at startup, so it must be restarted (or reloaded) after each renewal — see [Operations](operations.md#tls-certificate-renewal).
- DNS and hosting must route the API and static sites to their respective servers; Firebase may serve the static domains separately.
- Federation uses port `8448` by default, or the port advertised in `/.well-known/matrix/server`.
- E2EE media is opaque: the server cannot compress or inspect it.

## External prerequisites (not yet provisioned)

- Discord bot token for the current bridge; Discord/GitHub OAuth client credentials for FLow ID. Self-bot modes remain future.
- GitHub OAuth application for FLow ID.
- SMTP provider for FLow ID email verification and magic links.
- DNS records for `flow.wixonic.fr`, `api.flow.wixonic.fr`, and `id.flow.wixonic.fr`.
- Apple and Google developer accounts (mobile phase only).

## Out of scope for v1

- Full Matrix federation parity (spec-exact state resolution v2, cross-server auth chain repair beyond the pending queue, knocking, remote room upgrades). Sliding Sync is implemented in both its stable v4 form and the historical native unstable form current Element X builds use, sharing one engine.
- Native voice and video (an Element Call link is acceptable).
- Mobile apps (conditional phase).
- Search inside encrypted rooms.
- Mobile push notifications.
- Full Discord account puppeting on mobile.
- Multi-tenant or multiple Matrix domains.
- High availability.
