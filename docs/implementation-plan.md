# FLow: Implementation Plan

| | |
|---|---|
| **Status** | Planned: technical shell in place |
| **Version** | 1.0 |
| **Last updated** | 2026-11-13 |
| **Scope** | Homeserver, identity, web/desktop client, Discord mirror, anonymous mode, media, presence |
| **Out of scope for v1** | Matrix federation, native voice/video, mobile apps (conditional) |

---

## 1. Purpose and scope

FLow is a self-hosted Matrix ecosystem made of four parts:

1. **FLow Core**: Matrix homeserver written in TypeScript and hosted on the Mac mini.
2. **FLow ID**: OpenID Connect identity provider (Discord, GitHub, email) and account management.
3. **FLow Web / Desktop**: vanilla Matrix client, then a Tauri shell.
4. **FLow Bridge**: Discord mirror and account integration.

v1 objectives:

- Let users sign in with Discord, GitHub or email, without a Matrix password.
- Provide a client usable every day: spaces, rooms, messages, files, reactions, E2EE.
- Mirror Discord channels into Matrix, preserving history and supporting account migration.
- Expose an anonymous mode that is **read-only**, plus a contact inbox.
- Handle public presence, embeds and shareable files.
- Remain operable on a single machine, without Docker, Python or an external proxy.

---

## 2. Architecture decisions (locked)

| ID | Decision | Rationale | Status |
|---|---|---|---|
| AD-01 | Matrix homeserver **built from scratch in TypeScript** | Rejects Synapse/Python/Docker; full control | Accepted |
| AD-02 | Runtime **Node.js 26 or newer** | Deno to Node migration is decided | Accepted |
| AD-03 | No federation in v1 | Removes state resolution v2, S2S and signatures | Accepted |
| AD-04 | Remote communities through **multi-account** support in the client | Covers the need without S2S | Accepted |
| AD-05 | Server name `flow.wixonic.fr`, base URL `https://api.flow.wixonic.fr` | `.well-known` delegation from Firebase | Accepted |
| AD-06 | `Server` remains the only TLS terminator and host router | No Caddy, no external proxy | Accepted |
| AD-07 | **Linear writes per room** (single extremity) | Removes state resolution v2 | Accepted |
| AD-08 | **Room version 10** only | One compatibility matrix | Accepted |
| AD-09 | **SQLite WAL** storage plus media on disk | Single node, no Postgres | Accepted |
| AD-10 | E2EE **per room**, server stays opaque | Compatible with server features outside encrypted rooms | Accepted |
| AD-11 | Anonymous mode is **read-only** plus a contact inbox | No unauthenticated Matrix writes | Accepted |
| AD-12 | Discord migration: ghost kept, auto-reply, updated profile | Matrix forbids changing event senders | Accepted |
| AD-13 | Self-bot in two tiers: simple OAuth / isolated advanced token | Explicit ToS risk and containment | Accepted |
| AD-14 | Server-side media compression and retention, local export | Mac mini disk constraints | Accepted |
| AD-15 | Tauri v2 for desktop and mobile, **web first** | Maximum UI reuse | Accepted |
| AD-16 | `WixiBot` absorbed, then removed | One maintained Discord bridge | Accepted |

---

## 3. Constraints and prerequisites

### Technical constraints

- No containers, no Python services.
- One `Server` process (or two `launchd`-supervised Node processes).
- TLS certificate covering **`*.flow.wixonic.fr`** (required for `api.flow.wixonic.fr`).
- `flow.wixonic.fr` stays on Firebase; only `api.flow.wixonic.fr` points to the Mac mini.
- E2EE media is opaque: no server-side compression is possible.

### External prerequisites

- [ ] Discord application (client ID and secret) plus a user-installable app.
- [ ] GitHub OAuth application.
- [ ] Transactional SMTP provider for magic links.
- [ ] DNS records: `flow.wixonic.fr` (Firebase), `api.flow.wixonic.fr` (Mac mini).
- [ ] `*.flow.wixonic.fr` certificate or an explicit SAN.
- [ ] Apple and Google developer accounts (mobile phase only).

---

## 4. Target architecture

```txt
                    Firebase
              flow.wixonic.fr
        +---------------------------+
        | FLow SPA / embeds / pages |
        | /.well-known/matrix/*     |
        +-------------+-------------+
                      | HTTPS + CORS
                      v
        +------------------------------------------+
        | Mac mini: Server (Node.js, TLS)          |
        |                                          |
        | api.flow.wixonic.fr                      |
        |   /_matrix/*  -> FLow Core               |
        |   /api/*      -> FLow modules            |
        |   /flow/*     -> FLow ID / internal admin|
        |                                          |
        | FLow Core: SQLite + media                |
        | FLow Bridge: Discord Gateway/REST        |
        +------------------------------------------+
```

Request flow:

1. The client calls `https://api.flow.wixonic.fr/_matrix/client/...`.
2. `Server` routes to `FLow/src/homeserver` (mounted handler, no proxy).
3. FLow modules handle `/api/*` (presence, anonymous, files).
4. FLow Bridge talks to Discord and writes to FLow Core through an internal API.

---

## 5. Repository layout and conventions

### Target layout

```txt
FLow/
├── config/              # runtime configuration (no secrets)
├── docs/                # ADRs, homeserver spec, runbook
├── storage/             # SQLite, media, uploads (gitignored)
└── src/
    ├── homeserver/      # Matrix CS API
    ├── modules/         # handlers mounted by Server
    ├── discord/         # bridge and mirror
    │   └── selfbot/     # isolated advanced control
    ├── shared/          # sqlite, canonical-json, logger, config
    ├── app/             # Tauri v2
    └── web/             # vanilla client (11ty + esbuild)
```

### Symlinks

| Link | Target |
|---|---|
| `Website/src/modules/flow` | `FLow/src/modules` |
| `Website/websites/flow` | `FLow/src/web` |

### Conventions

- `strict` TypeScript, ESM, explicit imports.
- No front-end framework: native DOM plus modules.
- SQLite through `better-sqlite3`, versioned migrations.
- Structured JSON logging with request correlation.
- Every structural decision documented in `FLow/docs/adr/`.

---

## 6. Milestones overview

- [x] **M0: Technical shell**: directory layout, symlinks, 11ty/esbuild build.
- [ ] **M1: Homeserver spike**: `/versions`, `/login`, `/createRoom`, `/send`, `/sync` validated with `matrix-js-sdk`.
- [ ] **M2: FLow Core MVP**: auth, rooms, timeline, media, E2EE keys.
- [ ] **M3: FLow ID**: Discord/GitHub/email OIDC, linking, provisioning.
- [ ] **M4: FLow Web MVP**: client usable every day.
- [ ] **M5: FLow Bridge**: Discord mirror and migration.
- [ ] **M6: Anonymous mode**: public read access and inbox.
- [ ] **M7: Media**: compression, retention, export.
- [ ] **M8: Presence**: public API and embeds.
- [ ] **M9: v1**: hardening, GDPR, runbook.
- [ ] **M10: Desktop**: Tauri macOS.
- [ ] **M11: Mobile**: decision after the crypto spike.
- [ ] **M12: Federation**: deferred.

---

## 7. Phase 0: Foundations

**Objective**: a stable, routed, supervised and backed-up Node runtime.

### 7.1 Repository and tooling

- [ ] `git init` in `FLow/`, LICENSE, `.editorconfig`.
- [ ] `package.json` (ESM), strict `tsconfig.json`.
- [ ] ESLint and Prettier (or Biome) with a `check` script.
- [ ] `dev`, `build`, `start`, `test` scripts.
- [ ] CI: typecheck, lint, unit tests.

### 7.2 Deno to Node migration

- [ ] `Deno.serve` to `node:https` / `node:http`.
- [ ] `Deno.readDir` to `fs.readdir` with symlink handling.
- [ ] `Deno.cron` to an internal scheduler or `node-cron`.
- [ ] `Deno.env`, `Deno.readTextFile`, `Deno.stat` to Node equivalents.
- [ ] Remove `npm:` and `std/` specifiers.
- [ ] Validate `@napi-rs/canvas`, `discord.js` and `fflate` under Node.
- [ ] Load `secrets.ts` from a file outside git.
- [ ] Non-regression tests for existing handlers.

### 7.3 Routing and TLS

- [ ] Handler for `api.flow.wixonic.fr` with `/_matrix/*`, `/api/*`, `/flow/*`.
- [ ] Add `*.flow.wixonic.fr` to the certificate.
- [ ] Publish `.well-known/matrix/client`.
- [ ] Firebase header `Content-Type: application/json` on `/.well-known/**`.
- [ ] Leave `/.well-known/matrix/server` aside until the federation phase.
- [ ] Verify `Server` still rejects IP hosts in production.

### 7.4 Supervision and backups

- [ ] Two `launchd` services (`server`, `flow-jobs`) with `KeepAlive`.
- [ ] Log rotation.
- [ ] Hourly SQLite backup (`sqlite3 .backup`).
- [ ] Daily media backup (`rsync`).
- [ ] Documented restore test.

### Exit criteria

- `npm run build` and `npm run dev` pass.
- `Server` starts under Node and serves `api.flow.wixonic.fr`.
- A backup and a restore have been verified.

---

## 8. Phase 1: FLow Core (homeserver)

**Objective**: a local-only Matrix homeserver compliant with the required Client-Server API subset.

### 8.1 Specification and spike (decision gate)

- [ ] Write `docs/homeserver-spec.md`: endpoints, auth rules, token format, invariants.
- [ ] Implement the minimal spike: `/versions`, `/login`, `/createRoom`, `/send`, `/sync`, `/messages`.
- [ ] Connect `matrix-js-sdk` in Node to the spike.
- [ ] Validate display and sending in Element Web.
- [ ] **Go/no-go decision** before full implementation.

### 8.2 Storage and event model

- [ ] SQLite schema and migrations (`users`, `devices`, `rooms`, `events`, `room_state`, `room_members`, `media`, `e2e_*`).
- [ ] Canonical JSON and `event_id` computation (reference hash).
- [ ] Compliant redaction.
- [ ] Monotonic `stream_ordering` counter.
- [ ] Linear write invariant per room (mutex plus single extremity).

### 8.3 Authentication and sessions

- [ ] Users, devices, access tokens and refresh tokens.
- [ ] Hashed token storage, rotation and revocation.
- [ ] Rate limiting per IP and per account.
- [ ] `/account/whoami`, `/logout`, `/devices`, `/refresh`.

### 8.4 Rooms and state

- [ ] Room creation, aliases, visibility, `m.room.create`.
- [ ] Membership: invite, join, leave, kick, ban.
- [ ] Power levels, join rules, history visibility.
- [ ] Auth rules per event type (room v10).
- [ ] Global and per-room account data.

### 8.5 Sync and timeline

- [ ] `/sync`: `since`, `state`, `timeline`, `ephemeral`, `account_data`.
- [ ] Filters and `lazy_load_members`.
- [ ] Long polling with timeout and clean cancellation.
- [ ] `/messages` (`dir=b`, pagination), `/context`, `/event`, `/relations`.
- [ ] Typing, receipts, read markers, simple presence.

### 8.6 Media

- [ ] `/upload`, `/download`, `/thumbnail`, `mxc://` URLs.
- [ ] Content-addressed storage and deduplication.
- [ ] 256 MiB upload limit, pixel limits, MIME sniffing, `Content-Disposition`.
- [ ] Thumbnails and EXIF stripping through ImageMagick, with fallback.
- [ ] Larger files handled outside the homeserver by Onion Storage Service.

### 8.7 E2EE (opaque server)

- [ ] `/keys/upload`, `/keys/query`, `/keys/claim`.
- [ ] `/sendToDevice` and delivery through `/sync`.
- [ ] Device lists and change notifications.
- [ ] Cross-signing (`/keys/device_signing/upload`, `/keys/signatures/upload`).
- [ ] Key backup (`/room_keys/*`).

### 8.8 Internal API

- [ ] Account provisioning from FLow ID.
- [ ] Bridge impersonation limited to the `@_discord_*` namespace.
- [ ] Account deactivation and erasure.
- [ ] Endpoints restricted to `127.0.0.1` or protected by HMAC.

### 8.9 Quality

- [ ] Unit tests: auth rules, hashes, tokens.
- [ ] Integration tests with `matrix-js-sdk` and a second client.
- [ ] Restart test with `kill -9`.
- [ ] `/sync` load test (100 connections).
- [ ] Security review of JSON parsing and request sizes.

### Exit criteria

- Two clients exchange messages and encrypted DMs.
- A restart loses neither events nor tokens.
- No admin endpoint is publicly reachable.

---

## 9. Phase 2: FLow ID

**Objective**: one identity, multiple providers, linked to a Matrix account.

- [ ] OIDC provider: discovery, `authorize`, `token`, `userinfo`, JWKS.
- [ ] Discord OAuth2 (`identify`, `email`).
- [ ] GitHub OAuth2 (`read:user`, `user:email`).
- [ ] Email magic link through SMTP (signed token, short expiry).
- [ ] `links(provider, provider_id, flow_user_id)` table.
- [ ] Account merge with explicit confirmation.
- [ ] Matrix provisioning on first login (deterministic handle).
- [ ] Handle policy: lowercase, reserved names, one-time change.
- [ ] `m.login.sso` and `m.login.token` in FLow Core (Element compatibility).
- [ ] Session management and revocation.
- [ ] Audit log for sign-ins and links.

### Exit criteria

- An account created through Discord, GitHub or email maps to the same Matrix account.
- Element Web can sign in through the FLow SSO.
- A provider linked later does not create a duplicate account.

---

## 10. Phase 3: FLow Web

**Objective**: a vanilla Matrix client usable every day.

### 10.1 Foundation

- [ ] SPA shell, router, layout, theme.
- [ ] `matrix-js-sdk` integration.
- [ ] rust-crypto (WASM plus worker) and matching CSP.
- [ ] IndexedDB local storage.
- [ ] esbuild build and source maps.

### 10.2 Features

- [ ] SSO login and multi-account support.
- [ ] Space and room lists, unread counts, favourites.
- [ ] Paginated timeline, jump to latest message.
- [ ] Composer: text, markdown, mentions, files, replies.
- [ ] Edit, delete, reactions, threads (read first, then write).
- [ ] DMs and E2EE: lock, device verification, key backup.
- [ ] Profile, avatar, status, settings.
- [ ] Mandatory WixiLand space membership.
- [ ] Local and server search (excluding encrypted rooms).

### 10.3 Resilience

- [ ] PWA and service worker.
- [ ] Outage detection (`/_matrix/client/versions`, 3 s timeout).
- [ ] "FLow is offline" screen with a status link.
- [ ] Read-only mode from the local cache.

### 10.4 Quality

- [ ] Keyboard accessibility and contrast.
- [ ] Responsive desktop and tablet layouts.
- [ ] Playwright E2E tests: login, send, receive, upload.
- [ ] Performance budget (initial bundle, time to first render).

### Exit criteria

- Two members can chat, exchange files and encrypt a DM.
- A network outage shows the offline screen without losing local history.

---

## 11. Phase 4: FLow Bridge (Discord)

**Objective**: a bidirectional Discord mirror with account migration.

### 11.1 Foundation

- [ ] Bridge SQLite schema: users, guilds, channels, messages, webhooks, outbox.
- [ ] Discord client (REST plus Gateway) and guild/channel discovery.
- [ ] Create `@_discord_<id>` ghosts and sync their profiles.
- [ ] Write namespace limited to ghosts.

### 11.2 Discord to Matrix

- [ ] Text and markdown.
- [ ] Attachments (re-upload, expiring URLs).
- [ ] Replies, mentions, edits, deletions.
- [ ] Reactions and threads.
- [ ] Per-channel backfill respecting rate limits.
- [ ] Idempotency by Discord ID and retry queue.

### 11.3 Matrix to Discord

- [ ] Per-channel webhooks (name plus avatar).
- [ ] Attachments, edits, redactions, reactions.
- [ ] Loop prevention (`fr.wixonic.bridge.origin`) and bridge webhook allowlist.

### 11.4 Account migration

- [ ] Ghost kept and active after migration.
- [ ] DM auto-reply: "This user migrated their account: @new".
- [ ] Reply on invite, then decline.
- [ ] Profile: suffixed `displayname`, `status_msg`, `fr.wixonic.flow.migrated_to`.
- [ ] Invite the new account to shared rooms and copy its power level.
- [ ] Choice: ghost keeps mirroring, or the real account is puppeted.

### 11.5 Discord account integration

- [ ] Simple mode: user-installable app plus OAuth.
- [ ] Advanced mode: isolated self-bot token, encrypted at rest, explicit consent.
- [ ] Revocation, audit log, kill switch.
- [ ] Advanced mode forbidden in mobile builds.

### Exit criteria

- A Discord channel and its Matrix room stay consistent for 72 hours.
- No echo loop is detected.
- A migration produces the expected message and profile.

---

## 12. Phase 5: Anonymous mode

**Objective**: public read access without an account, and contact without Matrix writes.

- [ ] Configure public rooms (`history_visibility: world_readable`).
- [ ] Read-only API through an internal identity.
- [ ] `inbox` table and contact request endpoints.
- [ ] Turnstile, quotas per hashed IP, expiry.
- [ ] Relay through a `@concierge` user (anonymous replies come from the web form).
- [ ] User opt-out (`anon_contactable: false`).
- [ ] Reporting connected to existing moderation.
- [ ] Global kill switch.
- [ ] Contact embed UI.

### Exit criteria

- A visitor can read a public room without an account.
- No Matrix write path is exposed to anonymous users.
- A user can refuse all anonymous requests.

---

## 13. Phase 6: FLow Files

**Objective**: replace Onion, manage media and disk usage.

- [ ] Reuse existing logic (SHA-256, expiry, FIFO, quotas).
- [ ] Upload: MIME sniffing, limits, EXIF removal.
- [ ] Images: `sharp` (AVIF/WebP, maximum dimensions).
- [ ] Video: `ffmpeg` plus VideoToolbox, poster.
- [ ] Audio: Opus.
- [ ] Client-side compression before encryption for E2EE media.
- [ ] Per-room retention event (`fr.wixonic.flow.retention`).
- [ ] Redaction and blob deletion job.
- [ ] Orphan media GC and deduplication.
- [ ] Separate download origin plus sandbox CSP.
- [ ] Local `.flow` export (zip plus events plus media) and re-import.
- [ ] `onion.wixonic.fr` redirect to `flow.wixonic.fr/files`.

### Exit criteria

- A shared file expires and is actually removed.
- A room with retention does not keep media beyond its policy.
- A local export re-imports without loss.

---

## 14. Phase 7: FLow Presence

**Objective**: rich presence and public embeds.

- [ ] `presence` table (status, activities, visibility, TTL).
- [ ] Writes from FLow Web (authenticated).
- [ ] Writes from the Discord bridge (`presenceUpdate`, HMAC).
- [ ] Public API `GET /api/presence/:handle` with cache and ETag.
- [ ] SSE for real-time updates.
- [ ] Opt-in, per-field visibility, invisible mode.
- [ ] Public page `/user/:handle`.
- [ ] Lightweight embeds `/embeds/:handle` and `/embeds/:handle/contact`.
- [ ] Cards through `richPicture`, served as `webp`.
- [ ] `frame-ancestors https://wixonic.fr` and CSP.

### Exit criteria

- The existing embed in `websites/root/index.njk` displays real presence.
- No private data is exposed without opt-in.

---

## 15. Phase 8: Customization

**Objective**: exclusive FLow styles, visible outside the client too.

- [ ] `fr.wixonic.flow.profile` account data (colors, font, effect, decoration).
- [ ] Server-side validation and bounded size.
- [ ] Rendering in FLow Web.
- [ ] Decorated avatar composition through canvas to `mxc`.
- [ ] Entitlements (funding SKU, roles) for paid items.
- [ ] Badges and nameplates.
- [ ] Preview and reset.

### Exit criteria

- A style renders in FLow and remains readable in Element.
- A non-entitled item is rejected server-side.

---

## 16. Phase 9: Desktop (Tauri)

**Objective**: a native macOS application around the web client.

- [ ] Tauri v2 shell and web client build.
- [ ] Secure token storage (Keychain).
- [ ] Native notifications.
- [ ] Deep links (`flow://`).
- [ ] Signing and notarization.
- [ ] Auto-update.
- [ ] Tests on Intel and Apple Silicon if applicable.

### Exit criteria

- The application signs in, persists the session and notifies new messages.

---

## 17. Phase 10: Mobile (conditional)

**Objective**: decide and, if feasible, ship iOS and Android.

- [ ] WASM crypto spike in WKWebView and Android WebView.
- [ ] Performance and IndexedDB persistence measurements.
- [ ] Decision: Tauri mobile or native `matrix-rust-sdk` bindings.
- [ ] If go: iOS and Android builds, push notifications, background resume.
- [ ] If no-go: document the decision and defer.

### Exit criteria

- Documented decision, with either a working prototype or a technical justification.

---

## 18. Phase 11: Federation (deferred)

**Objective**: make `@user:flow.wixonic.fr` reachable from the Matrix network.

- [ ] Publish the `/.well-known/matrix/server` delegation.
- [ ] Signing keys and `/_matrix/key/v2/server`.
- [ ] S2S API: `make_join`, `send_join`, `send_leave`, `invite`.
- [ ] State resolution v2.
- [ ] Backfill, `get_missing_events`, federated media.
- [ ] Server ACLs and rate limiting.
- [ ] Interoperability tests with two public homeservers.

**This phase is not required for v1.** Multi-account support covers access to remote communities.

---

## 19. Cross-cutting concerns

### 19.1 Security

- [ ] Secrets outside git, loaded at startup.
- [ ] Hashed tokens, never logged.
- [ ] Encryption at rest for advanced Discord tokens.
- [ ] SSRF allowlist for Discord media.
- [ ] `formatted_body` sanitization and strict CSP.
- [ ] Forced `Content-Type`, `nosniff`, `Content-Disposition` on downloads.
- [ ] Global and per-route rate limiting.
- [ ] Admin endpoints not publicly exposed.
- [ ] Dependency audit and updates.
- [ ] Security review before M9.

### 19.2 Privacy and GDPR

- [ ] Data map (Matrix, Discord, anonymous, presence).
- [ ] Explicit consent for Discord import and self-bot.
- [ ] Retention policy per data type.
- [ ] User data export.
- [ ] Erasure: account, ghosts, bridge, media, inbox.
- [ ] Hashed anonymous IPs, no raw retention.
- [ ] Update `privacy` and `terms` pages.
- [ ] Inform members before enabling the mirror.

### 19.3 Observability

- [ ] Structured logs with `request_id`.
- [ ] `/health` and `/metrics`.
- [ ] Discord alerts (webhook) for critical errors.
- [ ] Disk and SQLite size monitoring.
- [ ] Public status on `status.wixonic.fr`.

### 19.4 Quality

- [ ] Test pyramid: unit, integration, E2E.
- [ ] Migration non-regression tests.
- [ ] `/sync` and upload load tests.
- [ ] Chaos test: restart, network loss, full disk.
- [ ] Systematic code review.

### 19.5 Documentation

- [ ] ADR for every structural decision.
- [ ] `docs/homeserver-spec.md`.
- [ ] `docs/api.md` (OpenAPI or equivalent).
- [ ] `docs/runbook.md`: startup, backup, restore, incident.
- [ ] `docs/contributing.md`.

---

## 20. Risks and mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Homeserver-from-scratch complexity | High | Critical | M1 spike, linear writes, no federation, reference clients |
| `/sync` and pagination bugs | High | High | `matrix-js-sdk` tests, load tests, filters |
| Missing federation | Certain | Medium | Multi-account support, clear communication, phase 11 |
| `api.flow.wixonic.fr` certificate | Medium | Critical | `*.flow.wixonic.fr` in phase 0 |
| Discord ToS (self-bot) | Certain | High | Isolated mode, consent, revocation, no mobile |
| E2EE and compression | Certain | Medium | Client-side compression before encryption |
| Data loss | Medium | Critical | Hourly backups, restore tests |
| Full disk | Medium | High | Retention, compression, quotas, alerts |
| WASM crypto on iOS | Medium | High | Spike before mobile commitment |
| Single process | Medium | High | `launchd KeepAlive`, health checks, restarts |
| Scope creep | High | Medium | Milestones, v1 cutline, deferred backlog |

---

## 21. Out of scope for v1

- Matrix federation (phase 11).
- Native voice and video (Element Call link possible).
- Mobile applications (conditional phase 10).
- Search inside encrypted rooms.
- Mobile push notifications.
- Full Discord account puppeting on mobile.
- Multi-tenant or multiple Matrix domains.
- High availability.

---

## 22. Current state

- [x] `FLow/` layout created (homeserver, modules, discord, shared, web, app).
- [x] `Website/websites/flow` symlink to `FLow/src/web`.
- [x] `Website/src/modules/flow` symlink to `FLow/src/modules`.
- [x] `Server/src/modules` resolves the chain to `FLow/src/modules`.
- [x] `.eleventy.js` fixed to follow symlinks (`findFiles`, `listWebsites`).
- [x] Production and dev builds validated, `build/flow` output unchanged.
- [x] Git index fixed (`git rm --cached` then symlinks added).
- [ ] `FLow` repository initialized with CI.
- [ ] `package.json` and `tsconfig.json`.
- [ ] Node migration.
- [x] Homeserver lot 1: login, profile, sync, devices, E2EE keys.
- [x] Homeserver lot 2: rooms, messages, relations, receipts, tags.
- [x] Homeserver lot 3: media upload, download, thumbnails, EXIF stripping, retention.
- [x] Homeserver lot 4: E2EE keys, to-device messages, cross-signing, key backup, device list changes.
- [ ] Everything else.

---

## 23. Next action

1. Initialize the `FLow` repository and tooling (phase 0.1).
2. Write `docs/homeserver-spec.md` (phase 1.1).
3. Implement the homeserver spike and validate it with `matrix-js-sdk`.

The spike is the first decision gate: it validates the technical bet in a few days, before any heavy commitment.