# FLow Documentation

FLow is a self-hosted Matrix ecosystem: a homeserver written from scratch in TypeScript, plus (eventually) a web/desktop client, an OpenID Connect identity provider, and a Discord bridge.

> These documents describe the repository as it exists today. When a document and the code disagree, the code wins.

## Components

| Component | Path | State |
|---|---|---|
| **FLow Core** (homeserver) | `src/homeserver/` | Working prototype. Element can register, log in, sync, send messages, upload media, and use E2EE. |
| **FLow Web** (client) | `src/web/` | Not started. Only a static landing page exists. |
| **FLow App** (Tauri) | `src/app/` | Shell + bundled web client + media cache built (`.app` bundle verified); Keychain token storage, native notifications, and deep links remain. |
| **FLow ID** (OIDC) | — | Not started. |
| **FLow Bridge** (Discord) | `src/discord/` | Not started. Design only. |
| **Internal API** (bridge provisioning) | — | Not started. |

## What works today

- Registration from Element (`m.login.dummy`), password login, password change, deactivation.
- Discovery through `/.well-known/matrix/client` and `/.well-known/matrix/server`.
- Rooms, state, invites, join/leave/kick/ban, aliases, spaces (read side).
- Messages, edits, reactions, threads through relations, replies, redactions.
- Typing, receipts, read markers, room tags, account data, user directory search.
- Media upload/download (single-range requests honoured), image and video thumbnails, EXIF stripping, retention, orphan cleanup, and a disk cache for remote downloads.
- E2EE plumbing: device keys, one-time keys, to-device messages, cross-signing, key backup.
- Federation subset: signing keys, remote joins (public, invited, restricted), invites, transactions, state/backfill reads, missing-event repair, E2EE key forwarding, to-device messages, receipts, typing, presence, remote media, server ACLs.
- Presence (local and federated) in `/sync`, and remote history backfill.

## What is not implemented

- **Full federation**: state resolution v2, knocking, remote room upgrades, richer cross-server device-list gossip.
- **Voice/video**: `/voip/turnServer` returns `{}`.
- **Secondary endpoints**: server-side search, thread list, room summary, room aliases listing, bulk device deletion.
- **Push notifications**: no pusher endpoints.
- **FLow ID, FLow Bridge.** FLow Web/App exist as a syncing read-only client with media cache; sending, Keychain token storage, notifications, and deep links are not done.

## Quick start

Requirements:

- Node.js **26.13.1 or newer**.
- ImageMagick 7 (`magick`) for image thumbnails and EXIF stripping, and `ffmpeg` for video thumbnails. Without ImageMagick, uploads still work but image thumbnails and re-encoding are skipped; without ffmpeg, video thumbnails are skipped.

```sh
cd src
npm install
npm run dev:homeserver
```

The development server listens on:

- `http://localhost:3073` — Matrix homeserver, `/.well-known/matrix/client`, `/.well-known/matrix/server`.
- `http://localhost:1200` — the surrounding `Server` host router.

To connect Element:

1. Open **Edit homeserver**.
2. Use `http://localhost:3073`.
3. Create an account.

Registration is enabled by default in `src/homeserver/config.ts`. Set `registration.enabled` to `false` to close sign-ups, then create users with `src/homeserver/scripts/create-user.ts` (see [Operations](operations.md#creating-a-user-without-registration)).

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
- Room version 10 only.
- Local writes are linear per room (single extremity). Federated rooms accept remote PDUs with their own depth and a stable tie-break instead of state resolution v2.
- Federation is a deliberate subset, not full spec parity.
- Media and E2EE are opaque to the server.