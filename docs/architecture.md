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
                                              | internal HMAC API (planned)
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

## Request flow

1. A client reads `https://flow.wixonic.fr/.well-known/matrix/client`.
2. It discovers `https://api.flow.wixonic.fr`.
3. `Server` routes the request to the FLow homeserver handler.
4. The homeserver answers using SQLite and the media directory.
5. The bridge, once implemented, writes to the homeserver through an internal API.
6. Remote homeservers discover FLow through `/.well-known/matrix/server` or `api.flow.wixonic.fr:8448`, then use signed `/_matrix/federation/*` requests.

## Components

### FLow Core (`src/homeserver/`)

The Matrix homeserver. It is mounted as a handler by the surrounding `Server` process; it does not open its own port in production.

- Client-Server API plus a Server-Server API subset (joins, invites, transactions, state reads, public rooms directory, E2EE forwarding, media). Room versions `6`–`12`; events are signed/verified over their redacted representation.
- One module per domain: `client`, `user`, `device`, `room`, `event`, `synchronizer`, `sliding-sync`, `media`, `encryption`, `receipt`, `tag`, `typing`, `presence`, `federation`.
- `src/homeserver/components/server.ts` owns the route table.
- `src/homeserver/lib/` contains storage, migrations, routing, rate limiting, UIA, request signing, federation transport, and helpers.

### FLow modules (`src/modules/`)

Handlers mounted by `Server` next to the homeserver:

- `homeserver.ts` — mounts the homeserver on `api.flow.wixonic.fr` (or `localhost:3073` in development).
- `well-known.ts` — serves `/.well-known/matrix/client` on `flow.wixonic.fr` (or `localhost:3073` in development).
- `well-known-server.ts` — serves `/.well-known/matrix/server` so remote homeservers find the federation endpoint.

`Server/src/modules` is a symlink chain that ends in `FLow/src/modules`, so adding a file here makes it load automatically.

### FLow Web (`src/web/`)

The client. A static landing page plus the app under `src/web/app/` (design ported from Mercury, adapted to spaces/rooms). Login/register and session restore are wired, and the client now syncs read-only through a store (`src/web/app/scripts/matrix/store.js`, view-model mapping in `mapping.js`): spaces via `m.space.child`, DMs via `m.direct`, real rooms/members/messages with incremental timeline rendering and backwards pagination. Sending, full Matrix rendering (formatted bodies, media), and unread badges are the next tranches. The stack is vanilla JS (the Website/Eleventy build only bundles `.js`/`.css` entry points), `matrix-js-sdk`, rust-crypto WASM served locally, IndexedDB, and esbuild.

### FLow App (`src/app/`)

A Tauri v2 shell around the web client (`src/app/src-tauri/`, modeled on Mercury). The desktop build must be **fully local by preference**: everything the design needs is bundled at build time — the web client build itself, fonts, icons, images (including the site background), CSS/JS, and the rust-crypto WASM. No CDN or remote asset fetches at runtime; the only network traffic leaves the machine toward the configured homeserver (and Matrix media/federation endpoints). This keeps the app self-contained, portable, and usable offline for its local UI.

Media cache (`src/web/app/scripts/lib/media-cache.js`, shared web/desktop): two layers — in-memory dedup of concurrent requests (Mercury `Collection` pattern) and a persistent blob store (files under `appData/cache/media/` via Tauri commands on desktop, Cache Storage best-effort on web). Entries are keyed by mxc URL + variant (thumbnail dimensions/method or original) and indexed locally (size, kind, last access, pinned, server-missing) so quota (default 10 GiB), LRU eviction of unpinned entries, per-kind/per-server purge, and storage stats work without re-requesting anything. Because server retention (`m.room.retention`) deletes media blobs, the local cache doubles as an archive: fetches are hybrid — avatars/thumbnails on render, originals on open/play, low-priority archival of synced-timeline originals when a room opens, thumbnails only when paginating history. Optional compression then encryption at rest is opt-in (see [Roadmap](roadmap.md#desktop-and-mobile-m10-m11)).

### FLow ID

An OIDC provider that links Discord, GitHub, and email identities to one Matrix account. Not started. It is a prerequisite for passwordless login and for account linking in the bridge.

### FLow Bridge (`src/discord/`)

Mirrors Discord channels into Matrix rooms and handles account migration. Not started. See [discord-bridge.md](discord-bridge.md).

## Identity model

| Kind | Password | Devices | Tokens | E2EE keys | Can log in |
|---|---|---|---|---|---|
| `human` | yes | yes | yes | yes | yes |
| `ghost` | no | no | no | no | no |
| `bot` | optional | yes | yes | optional | yes |
| `remote` | no | no | no | remote only | no |

Ghosts represent Discord users as `@_discord_<id>:flow.wixonic.fr`. They are local virtual users: they cannot authenticate, register, or participate in encrypted rooms. Only the bridge may send events as a ghost.

## Data and storage

- **SQLite** (`node:sqlite`, WAL) for all metadata and events.
- **Media on disk** under `storage/media/`.
- **Migrations** are TypeScript modules under `src/homeserver/lib/migrations/`. They are forward-only and checksum-locked; an applied migration must never be edited.
- **Timestamps** are Unix milliseconds.
- **Stream ordering** is a single global counter used as the `/sync` cursor.
- **Federation keys** are generated at first start and stored in `server_keys`; remote keys are cached in `remote_server_keys`.
- **Federation outbox** (`federation_outbox`) makes event delivery durable across restarts, with retry backoff.
- **Federation pending events** (`federation_pending_events`) holds PDUs whose ancestors are missing until they can be repaired.
- **Remote E2EE keys** are cached in `e2ee_remote_device_keys`; presence lives in `presence`.

## Locked decisions

| ID | Decision | Rationale |
|---|---|---|
| AD-01 | Homeserver built from scratch in TypeScript | Rejects Synapse, Python, Docker; full control |
| AD-02 | Node.js 26+ | Deno migration is complete |
| AD-03 | Federation is a deliberate subset | Joins (public, invited, restricted), invites, transactions, backfill, missing-event repair, public rooms directory, E2EE forwarding, presence, media, and ACLs; conflicting state is resolved by a custom `StateResolution`, not a spec-exact state resolution v2 |
| AD-04 | Remote communities via federation and multi-account in the client | Federation covers direct joins; multi-account remains useful |
| AD-05 | Server name `flow.wixonic.fr`, base URL `https://api.flow.wixonic.fr` | Stable public identity |
| AD-06 | `Server` is the only TLS terminator and host router | No external proxy |
| AD-07 | Linear local writes per room (single extremity) | Local writes stay simple; conflicting federated branches go through `StateResolution` |
| AD-08 | Room versions `6`–`12` (default `10`) | Interoperates with current Synapse rooms (incl. opaque v12 room IDs and `additional_creators`); versions `< 6` are rejected |
| AD-09 | SQLite WAL plus media on disk | Single node, no Postgres |
| AD-10 | E2EE per room; server stays opaque | Compatible with server features outside encrypted rooms |
| AD-11 | Anonymous mode is read-only plus a contact inbox | No unauthenticated Matrix writes |
| AD-12 | Discord migration keeps the ghost, adds an auto-reply and a migrated profile | Matrix forbids changing event senders |
| AD-13 | Self-bot in two tiers: simple OAuth / isolated advanced token | Explicit ToS risk and containment |
| AD-14 | Server-side media compression and retention, local export | Disk constraints on the Mac mini |
| AD-15 | Tauri v2 for desktop and mobile, web first | Maximum UI reuse |
| AD-16 | `WixiBot` is absorbed, then removed | One maintained Discord bridge |
| AD-17 | `.well-known/matrix/client` is served by a FLow module | Removes the Firebase dependency for discovery; if Firebase fronts `flow.wixonic.fr`, it must proxy this path or reproduce the file |
| AD-18 | Custom profile has one canonical server-side record, published via a custom `/_flow` API (account data is only a private mirror; standard/federation profile fields are opportunistic) | Account data is owner-private and cannot display anything to others; per-room state copies would cost O(users × rooms). See [Roadmap](roadmap.md#customization--profile-m8) |
| AD-19 | FLow Files expiry is enforced by a permanent SHA-256 registry: identical bytes always restore or refuse under their original expiry | Makes expiry non-circumventable by re-upload, at the accepted cost that the hosting server can correlate identical files across rooms |
| AD-20 | The FLow AI agent is a per-user server ghost (`@_agent_of_<localpart>:…`); server-tier model processing is an explicit, user-chosen exception to AD-10 opacity for submitted context only | The agent must act and answer server-side (mentions, private space); BYOK/external tiers require a warning because content leaves FLow entirely |

## Technical constraints

- No containers, no Python services.
- One `Server` process, or two `launchd`-supervised Node processes.
- TLS certificate covering `api.flow.wixonic.fr` (and `flow.wixonic.fr` when the same `Server` process terminates both). `Server` reads the certificate and key once at startup, so it must be restarted (or reloaded) after each renewal — see [Operations](operations.md#tls-certificate-renewal).
- `flow.wixonic.fr` and `api.flow.wixonic.fr` resolve to the same machine, unless Firebase fronts the apex domain.
- Federation uses port `8448` by default, or the port advertised in `/.well-known/matrix/server`.
- E2EE media is opaque: the server cannot compress or inspect it.

## External prerequisites (not yet provisioned)

- Discord application (client ID, secret, user-installable app).
- GitHub OAuth application.
- SMTP provider for email magic links.
- DNS records for `flow.wixonic.fr` and `api.flow.wixonic.fr`.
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