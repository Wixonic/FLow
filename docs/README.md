# FLow Documentation

FLow is a self-hosted Matrix ecosystem: a TypeScript homeserver, web and desktop clients, a partial identity service, and a Discord bridge.

> These documents describe the current working tree. When a document and the code disagree, the code is authoritative.

Status labels are **implemented**, **partial**, **prototype**, or **planned**.

## Components

| Component | Path | State |
|---|---|---|
| **FLow Core** (homeserver) | `src/homeserver/` | **Working prototype.** Matrix Client-Server API, partial federation, media, E2EE, Sliding Sync, presence, and moderation. |
| **FLow Web** (client) | `src/web/` | **Partial read/write client.** Login/session restore, sync, text/reply/edit sending, reactions, redactions, media upload/rendering, room/space creation, unread badges, and profile/presence/moderation UI. Full Matrix parity and some FLow server APIs remain. |
| **FLow App** (Tauri) | `src/app/` | **Partial.** Tauri shell, bundled web client, media-cache backend, and release `.app`. Keychain token storage, native notifications, and deep links remain. Third-party link embeds can fetch remote assets. |
| **FLow ID** (identity) | `src/id/` | **Partial.** Mounted service with auth/account/public UI, OAuth/OIDC, Matrix OpenID linking, SMTP outbox and deterministic local provisioning. Matrix SSO login remains; Web multi-account switching is implemented. |
| **FLow Bridge** (Discord) | `src/discord/` | **Implemented, partial v1.** Channel pairing and bidirectional text/media/edits/deletions/pins. Reactions, threads, Matrix-to-Discord redactions, and account migration remain. |
| **Internal API** (service provisioning) | `src/homeserver/lib/internal-api.ts` | **Implemented.** Loopback HMAC API on `127.0.0.1:3074` for system/ghost and FLow ID local provisioning plus mirror writes. General provisioning outside FLow ID, room creation, and migration deactivation remain. |

## Current limitations

- Federation is a deliberate subset, not full Matrix Server-Server parity. Spec-exact state resolution v2, knocking, and remote room upgrades remain.
- Voice/video, server-side search, thread listing, room summary, and push notifications are not implemented. Ordinary FLow access tokens do not expire; OAuth refresh tokens are supported.
- FLow ID still needs Matrix SSO / login tokens on FLow Core. (Web multi-account switching is implemented; OAuth/QR login exists separately and is not Matrix SSO.)
- FLow Web still needs Matrix parity and the canonical profile and FLow Files server APIs.
- The Discord bridge does not mirror reactions or threads. Matrix-to-Discord messages have a persistent retry queue, but Discord-to-Matrix delivery, account migration, and audit are not fully durable.

## Quick start

Requirements:

- Node.js **26.13.1 or newer**.
- Optional ImageMagick 7 (`magick`) for image thumbnails and EXIF stripping.
- Optional `ffmpeg` for video thumbnails.

```sh
cd src
npm install
npm run dev:homeserver
```

`Server` starts the homeserver, FLow ID, and the Discord bridge in one process. The bridge stays inactive without its credentials. Development services:

| URL | Purpose |
|---|---|
| `http://localhost:3073` | Matrix homeserver and Matrix discovery files |
| `http://localhost:1200` | Surrounding `Server` host router |
| `http://127.0.0.1:3074` | Loopback internal API, when `internal.secret` is configured |
| `http://127.0.0.1:3075` | FLow ID service |
| `http://127.0.0.1:2011` | Website/client through `npm run website` and the sibling `Website` repository |
| `http://127.0.0.1:2014` | FLow ID static website through the same website build |

To connect Element:

1. Open **Edit homeserver**.
2. Use `http://localhost:3073`.
3. Create an account or log in.

Registration is enabled by `CLIENT=dev` and disabled by default in production. To open it in production, edit `registration.enabled` in `src/homeserver/config.ts`; otherwise create users with `src/homeserver/scripts/create-user.ts`. See [Operations](operations.md#creating-a-user-without-registration).

For the Discord bridge, configure `src/secrets.json` and follow [Discord Bridge Setup](discord-bridge.md#setup). For FLow ID configuration, see [Operations](operations.md#flow-id).

## Documentation map

| Document | What it covers |
|---|---|
| [Architecture](architecture.md) | Products, system diagram, components, identity model, storage, decisions, and constraints. |
| [Homeserver](homeserver.md) | Accounts, sessions, rooms, events, sync, media, E2EE, federation, and limits. |
| [API reference](api.md) | Implemented endpoints, grouped by domain. |
| [Operations](operations.md) | Running, configuration, secrets, user creation, storage, backups, migrations, and troubleshooting. |
| [Discord bridge](discord-bridge.md) | Current capabilities, setup, pairing, internal API, storage, and planned work. |
| [Roadmap](roadmap.md) | Milestones, implementation status, remaining work, open decisions, and risks. |

## Project constraints

- No containers or Python services. One machine, with `Server` as the TLS terminator.
- SQLite in WAL mode; media blobs on disk. FLow ID and the Discord bridge use separate SQLite databases.
- Room versions `6` through `12` (default `10`); versions below `6` are rejected.
- Local writes are linear per room. Conflicting federated state branches use a custom `StateResolution`, not spec-exact state resolution v2.
- Federation is a deliberate subset, not full spec parity.
- Media and E2EE are opaque to the homeserver, except for explicitly documented FLow features.
