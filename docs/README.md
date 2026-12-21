# FLow Documentation

FLow is a self-hosted Matrix ecosystem: a homeserver written from scratch in TypeScript, plus (eventually) a web/desktop client, an OpenID Connect identity provider, and a Discord bridge.

> These documents describe the repository as it exists today. When a document and the code disagree, the code wins.

## Components

| Component | Path | State |
|---|---|---|
| **FLow Core** (homeserver) | `src/homeserver/` | Working prototype. Element can register, log in, sync, send messages, upload media, and use E2EE. |
| **FLow Web** (client) | `src/web/` | Partial. Login/register and session restore are wired; the app syncs read-only through a store. Write path and full Matrix rendering remain. |
| **FLow App** (Tauri) | `src/app/` | Shell + bundled web client + media cache built (`.app` bundle verified); Keychain token storage, native notifications, and deep links remain. |
| **FLow ID** (OIDC) | — | Not started. |
| **FLow Bridge** (Discord) | `src/discord/` | Implemented (v1): code-pairing link, bidirectional text/media/edits/deletes/pins relay, opt-in name/topic sync. No reactions/threads. |
| **Internal API** (bridge provisioning) | `src/homeserver/lib/internal-api.ts` | Implemented: loopback HMAC API on `127.0.0.1` (users, join, send, redact, state, media) with kill switch in `src/secrets.json`. |

## What works today

- Registration from Element (`m.login.dummy`; disabled by default in production unless `FLOW_REGISTRATION_ENABLED=true` or `CLIENT=dev`), password login, password change, deactivation, bulk device deletion (`POST /delete_devices` with UIA).
- Discovery through `/.well-known/matrix/client` and `/.well-known/matrix/server`.
- Rooms, state, invites, join/leave/kick/ban, aliases, spaces (read side).
- Messages, edits, reactions, threads through relations, replies, redactions.
- Typing, receipts, read markers, room tags, account data, user directory search.
- Media upload/download (single-range requests honoured), image and video thumbnails, EXIF stripping, retention, orphan cleanup, and a disk cache for remote downloads.
- E2EE plumbing: device keys, one-time keys, to-device messages, cross-signing, key backup.
- Federation subset: signing keys, remote joins (public, invited, restricted), invites, transactions, state/backfill reads, missing-event repair, public rooms directory (`GET`/`POST /publicRooms` locally and over federation), E2EE key forwarding, to-device messages, receipts, typing, presence, remote media, server ACLs. Events are signed over their redacted representation (Matrix `BadSignatureError` fix); outbound transactions are serialised per destination server.
- Presence (local and federated) in `/sync`, and remote history backfill.

## What is not implemented

- **Full federation parity**: spec-exact state resolution v2 (a custom resolver exists — see [Homeserver](homeserver.md#auth-rules)), knocking, remote room upgrades, richer cross-server device-list gossip.
- **Voice/video**: `/voip/turnServer` returns `{}`.
- **Secondary endpoints**: server-side search (`/search`), thread list (`/rooms/{id}/threads`), room summary (`/rooms/{id}/summary`). Room aliases listing and bulk device deletion are implemented.
- **Push notifications**: no pusher endpoints or push gateway.
- **Sliding Sync**: MSC4186 implemented in both shapes — stable (`POST /_matrix/client/v4/sync`) and the historical native unstable endpoint used by current Element X builds — including the to-device, E2EE, account-data, receipts, and typing extensions.
- **FLow ID, FLow Bridge.** FLow Web/App exist as a syncing read-only client with media cache; sending, Keychain token storage, notifications, and deep links are not done.

## Quick start

Requirements:

- Node.js **26.13.1 or newer**.
- ImageMagick 7 (`magick`) for image thumbnails and EXIF stripping, and `ffmpeg` for video thumbnails. Without ImageMagick, uploads still work but image thumbnails and re-encoding are skipped; without ffmpeg, video thumbnails are skipped. Binary lookup order: `FLOW_IMAGEMAGICK_BINARY` / `FLOW_FFMPEG_BINARY` env vars, then known absolute Homebrew locations, then bare names on `PATH` — see [Operations](operations.md#requirements).

```sh
cd src
npm install
npm run dev:homeserver
```

The development server listens on:

- `http://localhost:3073` — Matrix homeserver, `/.well-known/matrix/client`, `/.well-known/matrix/server`.
- `http://localhost:1200` — the surrounding `Server` host router.
- `http://127.0.0.1:2011` — website/client (`npm run website`, which delegates to the sibling `Website` repository).

To connect Element:

1. Open **Edit homeserver**.
2. Use `http://localhost:3073`.
3. Create an account.

Registration is disabled by default in production: it is only enabled when `FLOW_REGISTRATION_ENABLED=true` or `CLIENT=dev` is set (see `src/homeserver/config.ts`). When it is closed, create users with `src/homeserver/scripts/create-user.ts` (see [Operations](operations.md#creating-a-user-without-registration)).

## Documentation map

| Document | What it covers |
|---|---|
| [Architecture](architecture.md) | Products, system diagram, components, identity model, storage, locked decisions, constraints. |
| [Homeserver](homeserver.md) | How FLow Core behaves: accounts, sessions, rooms, events, sync, media, E2EE, federation, limits. |
| [API reference](api.md) | Every implemented endpoint, grouped by domain. |
| [Operations](operations.md) | Running, configuration, user creation, storage, backups, migrations, troubleshooting, security. |
| [Discord bridge](discord-bridge.md) | Design for the Discord mirror. Not implemented. |
| [Roadmap](roadmap.md) | Milestones, definition of done, blockers, backlog, open decisions, risks. |

## Project constraints

- No containers, no Python services. One machine, one TLS terminator (`Server`).
- SQLite in WAL mode, media blobs on disk.
- Room versions `6` through `12` (default `10`); versions `< 6` are rejected.
- Local writes are linear per room (single extremity). Conflicting federated state branches are resolved by `StateResolution` (power-event ordering plus mainline ordering), not a spec-exact state resolution v2.
- Federation is a deliberate subset, not full spec parity.
- Media and E2EE are opaque to the server.