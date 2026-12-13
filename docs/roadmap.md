# Roadmap

This document answers two questions:

1. What is actually done?
2. What must be finished before building FLow-exclusive features (Discord bridge, anonymous mode, presence, embeds)?

Status legend: **Done**, **Partial**, **Not started**, **Deferred**.

## Milestones

| ID | Milestone | State | Notes |
|---|---|---|---|
| M0 | Technical shell | **Done** | Repository layout, symlinks, 11ty/esbuild build |
| M1 | Homeserver spike | **Done** | Core endpoints validated with Element |
| M2 | FLow Core MVP | **Partial ~85 %** | Core Client-Server API works (incl. room aliases listing, bulk device deletion, `POST /publicRooms`); `/search`, `/threads`, `/summary`, and the internal API remain |
| M3 | FLow ID | **Not started** | OIDC, provider linking, Matrix provisioning |
| M4 | FLow Web MVP | **Partial** | App shell (Mercury port) with real login/session restore and read-only `/sync` (`matrix-js-sdk` + rust-crypto): spaces, DMs, rooms, members, messages, incremental rendering, pagination. Write path, full Matrix rendering, badges pending |
| M5 | FLow Bridge | **Not started** | Design in [discord-bridge.md](discord-bridge.md) |
| M6 | Anonymous mode | **Not started** | Read-only public access and inbox |
| M7 | Media | **Partial** | Upload, image/video thumbnails, EXIF, retention, orphan cleanup, Range downloads, and remote-media cache done; transcoding, quotas, `.flow` export, and separate download origin not |
| M8 | Presence and embeds | **Partial** | Local and federated presence in `/sync`; public API, SSE, and embeds remain |
| M9 | v1 hardening | **Not started** | GDPR, runbook, security review |
| M10 | Desktop (Tauri) | **Partial** | Shell + bundled client + media cache in `src/app/`; Keychain tokens, notifications, deep links remain |
| M11 | Mobile | **Deferred** | Decision after a crypto spike |
| M12 | Federation | **Partial** | Joins, invites, backfill, missing-event repair, public rooms directory, E2EE forwarding, presence, media, ACLs; room versions `6`–`12` with redacted signing, custom `StateResolution` (not spec-exact v2), per-destination transaction serialisation |

## Definition of done for the base

The base is finished when this checklist is true. Until then, adding bridge or anonymous features builds on sand.

- [ ] A user can create an account and sign in through Element without errors.
- [ ] Create a room, send text and files, react, reply, edit, redact, reconnect.
- [ ] An encrypted DM works with device verification and key backup.
- [ ] Two FLow accounts can talk to each other, and a second account can reach a remote homeserver (federation or multi-account client).
- [ ] A server restart loses no event and no token.
- [ ] Desktop notifications work (local notifications from `/sync` are enough).
- [ ] No administrative endpoint is publicly reachable.

## Blockers before FLow-exclusive features

Only three things genuinely block the exclusive work:

1. **Internal API.** The bridge needs account provisioning and ghost impersonation (`@_discord_*`) over a private, HMAC-protected API.
2. **FLow ID.** Passwordless sign-in, account linking, and deterministic Matrix provisioning are prerequisites for migration and for the client.
3. **A client (or an explicit decision to use Element during development).** The exclusive features can be demonstrated in Element, but the product needs FLow Web eventually.

Everything else is either optional or can land after the first exclusive feature.

## Recommended order

### If the goal is to demo an exclusive feature quickly

1. **Internal API** — smallest change that unlocks the most.
2. **Discord bridge, read-only** — mirror one Discord channel into one Matrix room; try it in Element.
3. **FLow ID** — Discord/GitHub/email sign-in and provisioning.
4. **FLow Web MVP**.
5. Anonymous mode, presence/embeds, desktop shell.

### If the goal is the finished product

1. Close the homeserver gaps below.
2. **FLow ID + Internal API** (the shared foundation).
3. **FLow Web MVP** (`matrix-js-sdk`, `rust-crypto`, multi-account).
4. **Discord bridge**.
5. Anonymous mode, presence/embeds, desktop shell.

## FLow-exclusive features

### FLow ID (M3)

OpenID Connect provider for Discord, GitHub, and email sign-in. Links external identities to one Matrix account, provisions the account deterministically, and later feeds the bridge's account migration. Requires `m.login.sso` / `m.login.token` on the homeserver and the internal API for provisioning.

### FLow Bridge (M5)

Bidirectional Discord mirror. Ghost users, channel-to-room mapping, backfill, edits, deletions, reactions, webhooks, migration. See [discord-bridge.md](discord-bridge.md).

### Anonymous mode (M6)

Read-only public access to rooms marked `world_readable`, plus a contact inbox for visitors without an account. No unauthenticated Matrix writes: anonymous messages are relayed by a `@concierge` identity. Requires Turnstile, per-IP quotas, expiry, and a global kill switch.

### FLow Files (M7)

Media lifecycle beyond the current upload, image/video thumbnails, retention, orphan cleanup, Range downloads, and remote-media cache: video and audio transcoding, client-side compression before encryption, per-user quotas, local `.flow` export and re-import, and a separate download origin with a sandbox CSP.

### FLow Presence (M8)

Rich, opt-in presence (status, activities, visibility, TTL) written by the client and the Discord bridge, exposed through a public API with ETags and SSE, plus embeds for external sites. Needs presence in `/sync` first.

### Customization (M8+)

Exclusive visual identity in `fr.wixonic.flow.profile` account data: colours, fonts, effects, decorations, badges, nameplates, entitlements. Must degrade gracefully in Element. Server-side validation is mandatory.

### Desktop and mobile (M10, M11)

A Tauri v2 shell around the web client. The shell, bundled build (`src/app/build.mjs` → `dist/` + `version.json` manifest), and the media cache below are implemented; Keychain token storage, native notifications, and deep links remain. Fully local bundle preferred: web assets, fonts, icons, and images are packaged at build time, with no remote/CDN asset fetches at runtime (see [Architecture](architecture.md#flow-app-srcapp)). Mobile is deferred until a WASM crypto spike answers whether `matrix-rust-sdk` bindings are required.

Media cache (anti-spam + archive, the server retention deletes local media):

- [ ] Desktop-first media cache: in-memory request dedup (Mercury `Collection` pattern), blobs under `appData/cache/media/` via Rust commands, web fallback on Cache Storage best-effort. Entries keyed by mxc + variant (thumbnail size/method or original) with an index (size, kind, last access, pinned, server-missing).
- [ ] User-controlled storage: stats and purge actions (thumbnails, unpinned originals, older-than, per-server, all) in settings; quota default **10 GiB**, LRU eviction on unpinned entries only, pinned entries exempt. Popup when the quota is reached proposing to raise it (20 GiB / 50 GiB / unlimited), purge old unpinned entries, or open storage settings; snoozed 7 days after dismissal, once per session.
- [ ] Hybrid fetch policy: avatars/thumbnails archived on render, originals on open/play, room-open archival of synced-timeline originals at low priority, paginated history thumbnails only; manual pin forces archival and exempts from quota/purge. Auto-archive toggle.
- [ ] Encryption at rest, **opt-in** (off by default): compress-then-encrypt pipeline (opportunistic zstd/gzip by mime, AES-GCM via WebCrypto today, streaming Rust format later), master key in the OS keychain, plain → encrypted migration in the background, key export for recovery. Popup proposed once, at the first archival of a decrypted E2EE plaintext blob, offering activation; settings toggle always available.

## Homeserver backlog

| Priority | Item | Why |
|---|---|---|
| P0 | Internal API: provisioning, ghost impersonation, HMAC, audit | Unblocks the bridge and FLow ID |
| P0 | `m.login.sso` / `m.login.token` | Element sign-in through FLow ID |
| P1 | `/search` | Server-side search (unencrypted rooms) |
| P1 | `/rooms/{id}/threads` | Thread list in Element |
| P1 | `/rooms/{id}/summary` | Room tiles and member counts |
| P1 | Sliding Sync (`/_matrix/client/unstable/org.matrix.msc3575/sync`) | Element X / modern clients |
| P1 | Real TURN credentials in `/voip/turnServer` | 1:1 voice/video |
| P2 | E2EE fallback keys, `device_lists.left` | Device-list correctness across leaves |
| P2 | Pushers (`/pushers`) and push gateway | Mobile notifications |
| P2 | Presence public API and embeds | Rich presence outside `/sync` |
| P2 | Room upgrade (`/upgrade`) | Room version migration |
| P3 | Refresh tokens | Token rotation |
| P3 | Third-party identifiers (`/account/3pid/*`) | Email/phone linking (FLow ID may replace this) |

## Open decisions

| Decision | Options | Impact |
|---|---|---|
| E2EE vs Discord mirror | Unencrypted mirror rooms; encrypted non-mirrored rooms; client-side bot | Determines whether the bridge can read room content at all |
| Remote access | Federation subset plus multi-account client | Federation covers direct joins; multi-account still helps with matrix.org accounts |
| Voice/video | Legacy 1:1 VoIP only; Element Call + LiveKit later | Not required for v1 |
| FLow ID provisioning | Deterministic localpart vs user-chosen | Affects migration and the bridge |
| Client scope | Daily driver vs companion app | Affects how much Matrix parity is required |

## Not required before exclusive features

- Full federation parity (spec-exact state resolution v2, knock-restricted joins).
- Group calls, screen sharing, SFU.
- Mobile apps and mobile push.
- Threads write support (read first is enough).
- Server-side search in encrypted rooms.
- Room upgrades.
- Full moderation tooling.
- High availability.

## Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Homeserver-from-scratch complexity | Critical | Linear local writes, deliberate federation subset |
| Sync and pagination bugs | High | Conservative limits and filters |
| Federation correctness | High | Signed events, key checks, conservative join rules |
| Discord ToS (self-bot) | High | Isolated mode, explicit consent, revocation |
| E2EE vs compression | Medium | Client-side compression before encryption |
| Data loss | Critical | Hourly SQLite backup |
| Disk exhaustion | High | Retention, quotas, alerts |
| Single process | High | `launchd` keep-alive, health checks |
| Scope creep | Medium | This roadmap and the v1 cutline |