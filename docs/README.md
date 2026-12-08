# FLow Documentation

FLow is a self-hosted Matrix ecosystem: a TypeScript homeserver, an identity provider, a web/desktop client, and a Discord bridge.

> These documents describe **the repository as it exists today**. When a document and the code disagree, the code wins.

## Status at a glance

| Component | Path | State |
|---|---|---|
| **FLow Core** (Matrix homeserver) | `src/homeserver/` | Working prototype. Element can register, log in, sync, send messages, upload media, and use E2EE. No federation. |
| **FLow Web** (client) | `src/web/` | Not started. The current files are a static landing page. |
| **FLow App** (Tauri desktop) | `src/app/` | Not started. |
| **FLow ID** (OIDC identity) | — | Not started. |
| **FLow Bridge** (Discord) | `src/discord/` | Not started. Design only. |
| **Internal API** (provisioning, ghost impersonation) | — | Not started. |
| **Tests** | `src/` | Typecheck passes; integration checks are ad hoc. No committed test suite yet. |

## What works today

- Account creation from Element (`/register` with `m.login.dummy`).
- Password login, password change, account deactivation.
- Client discovery through `/.well-known/matrix/client`.
- Rooms, state, invites, join/leave/kick/ban.
- Messages, edits, reactions, threads through relations, replies, redactions.
- Typing, receipts, read markers, room tags, account data.
- Media upload/download, thumbnails, EXIF stripping, retention.
- Server-side E2EE support: device keys, one-time keys, to-device messages, cross-signing, key backup.
- Space hierarchy (read side).

## What does not work

- **Federation.** `@user:flow.wixonic.fr` is not reachable from the public Matrix network.
- **Remote users and media.** Any server name other than `flow.wixonic.fr` is rejected.
- **Native voice/video.** `/voip/turnServer` returns an empty object.
- **Server-side search, thread list, room summary, room aliases listing, bulk device deletion.**
- **Push notifications.** No pusher endpoints.
- **Presence.** `/sync` always returns an empty `presence.events` array.
- **The FLow client, FLow ID, and the Discord bridge.**

## Read next

1. [Architecture](architecture.md) — components, data flow, locked decisions.
2. [Roadmap](roadmap.md) — what is done, what blocks the FLow-exclusive features, and in what order to build.
3. [Homeserver](homeserver.md) — the actual Matrix Client-Server API behaviour.
4. [Operations](operations.md) — running, configuration, storage, backups, troubleshooting.
5. [Discord bridge](discord-bridge.md) — design only, not implemented.

## Quick start (development)

Requirements:

- Node.js **26.13.1 or newer**.
- ImageMagick 7 (`magick`) for thumbnails and EXIF stripping. Media still works without it, but thumbnails are skipped.

```sh
cd src
npm install
npm run dev:homeserver
```

The development server listens on:

- `http://localhost:3073` — Matrix homeserver (also serves `/.well-known/matrix/client`).
- `http://localhost:1200` — the surrounding `Server` process.

Connect Element:

1. Open Element → **Edit homeserver**.
2. Use `http://localhost:3073`.
3. Create an account.

Registration is enabled in `src/homeserver/config.ts`:

```ts
registration: {
  enabled: true,
  sessionLifetimeMilliseconds: 10 * 60_000
}
```

Set `enabled: false` to close registrations and create users with `src/homeserver/scripts/create-user.ts`.

## Project constraints

- No containers, no Python services.
- One TLS terminator (`Server`), no Caddy or external proxy.
- SQLite in WAL mode, plus media on disk.
- Room version 10 only.
- Linear writes per room (single extremity).
- No federation in v1.
- Media and E2EE are opaque to the server.
