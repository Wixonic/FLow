# Roadmap

This document answers two questions:

1. What is actually done?
2. What must be finished before building FLow-exclusive features (Discord bridge, anonymous mode, presence, embeds)?

Status legend: **Done**, **Implemented**, **Partial**, **Prototype**, **Not started**, **Deferred**.

Last checked against the working tree on 2026-12-30; where this file and the code disagree, the code is authoritative.

## Milestones

| ID | Milestone | State | Notes |
|---|---|---|---|
| M0 | Technical shell | **Done** | Repository layout, symlinks, 11ty/esbuild build |
| M1 | Homeserver spike | **Done** | Core endpoints validated with Element |
| M2 | FLow Core MVP | **Partial ~85 %** | Core Client-Server API works (incl. room aliases listing, bulk device deletion, `POST /publicRooms`, and OAuth/QR login: MSC4108 rendezvous, device authorization grant, authorization code grant with PKCE, refresh-token rotation/revocation); `/search`, `/threads`, `/summary`, and general internal provisioning remain |
| M3 | FLow ID | **Partial** | Identity service mounted (`src/modules/id.ts`), auth/account-center/public web UI, Discord/GitHub OAuth, OIDC provider, Matrix OpenID linking, local Matrix provisioning, Web multi-account switching; Matrix SSO/login-token remain |
| M4 | FLow Web MVP | **Partial read/write client** | Login/session restore (incl. multi-account registry/switching), sync, text/reply/edit sending, reactions/redactions, media upload/rendering, room/space creation, and unread badges are wired. Full Matrix parity and canonical FLow server APIs remain |
| M5 | FLow Bridge | **Implemented, partial v1** | Channel pairing and partial bidirectional mirroring are implemented, with a Matrix-to-Discord retry queue; reactions, threads, Matrix-to-Discord redactions, migration, reverse-direction durability, and audit remain. See [discord-bridge.md](discord-bridge.md) |
| M6 | Anonymous mode | **Prototype (UI only)** | Dev-only contact-form mock in `src/web/embeds/` with no backend; read-only public access, `@concierge` relay, Turnstile, quotas, and kill switch remain |
| M7 | Media | **Partial** | Upload, image/video thumbnails, EXIF, retention, orphan cleanup, Range downloads, and remote-media cache done; server-side transcoding, per-user quotas, `.flow` export, and a separate download origin remain |
| M8 | Presence and embeds | **Partial** | Local/federated presence, FLow status/AFK/DND fields, client presence UI, and Discord ghost presence sync (idle/DND via `fr.wixonic.flow.status`) are implemented; custom status text handling, public rich-presence API/SSE, activities, and full embeds remain (public-profile page/embed is partial via FLow ID: handle/display name/bio only) |
| M9 | v1 hardening | **Not started** | GDPR, runbook, security review |
| M10 | Desktop (Tauri) | **Partial** | Shell, bundled client, and media-cache backend in `src/app/`; Keychain tokens, native notifications, and deep links remain. Third-party link embeds can fetch remote assets |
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

## Remaining integration blockers

The loopback internal API and a read/write web client already exist. Remaining blockers are:

1. **FLow ID Matrix SSO.** `m.login.sso` / `m.login.token` on FLow Core. (Web multi-account switching is implemented; OAuth/QR login exists separately.)
2. **Canonical FLow server APIs.** Profile and Files endpoints needed by the existing client UI.
3. **Bridge completion.** Reactions, threads, Matrix-to-Discord redactions, reverse-direction durability, and audit.

Everything else is either optional or can land after the first exclusive feature.

## Recommended order

### If the goal is to demo an exclusive feature quickly

1. Complete FLow ID Matrix SSO on FLow Core.
2. Implement the canonical profile and Files APIs required by the existing client UI.
3. Finish bridge reactions, threads, and redactions; validate pairing and relay behavior.
4. Harden desktop notifications and FLow Web Matrix parity.

### If the goal is the finished product

1. Close the homeserver gaps below, including general internal provisioning.
2. Complete FLow ID Matrix SSO on FLow Core.
3. Implement the FLow profile and Files server APIs.
4. Finish bridge reliability and design account migration.
5. Harden FLow Web/App and federation.

## FLow-exclusive features

### FLow ID (M3)

Identity service in `src/id/`, mounted on `api.flow.wixonic.fr` (dev `127.0.0.1:3075`), with a separate static site at `id.flow.wixonic.fr`. Account/session, OAuth/OIDC, Matrix OpenID linking, deterministic local provisioning (`/internal/id/users`), SMTP outbox transport and the auth/account/public web UI are implemented. `m.login.sso` / `m.login.token` on FLow Core remain (OAuth/QR login is implemented separately and does not replace them). Multi-account registry and switching (add/switch/remove, via reload) are implemented in FLow Web. Local-part ownership and account-closure reconciliation also need work; see [Operations](operations.md#flow-id).

### FLow Bridge (M5)

Implemented partial v1 bridge with ghost users, channel pairing, text/media/edits/deletions/pins, webhooks, selected ephemeral events (including Discord ghost presence: online/idle/DND mirrored to Matrix presence with `fr.wixonic.flow.status`), and a persistent Matrix-to-Discord retry queue. Reactions, threads, Matrix-to-Discord redactions, automatic backfill, durable Discord-to-Matrix delivery, account migration, and persistent audit remain. See [discord-bridge.md](discord-bridge.md).

### Anonymous mode (M6)

Read-only public access to rooms marked `world_readable`, plus a contact inbox for visitors without an account. No backend is implemented yet: the contact form in `src/web/embeds/` (follow-up-code thread UI) is a dev-only mock with fake data. No unauthenticated Matrix writes: anonymous messages are relayed by a `@concierge` identity. Requires Turnstile, per-IP quotas, expiry, a global kill switch, and an internal API extension for `@concierge` provisioning.

### FLow Files (M7)

Timeline file cards and regular Matrix uploads are implemented, but the large-file deposit bar is a non-functional placeholder. Media lifecycle beyond the current upload, image/video thumbnails, retention, orphan cleanup, Range downloads, and remote-media cache: video and audio transcoding, client-side compression before encryption, per-user quotas, local `.flow` export and re-import, and a separate download origin with a sandbox CSP.

**FIFO sharing, salon-only (decided 2026-12-15).** Replaces the former temporary link-based Onion storage for files above the 256 MiB Matrix limit, reusing its SHA-256 / expiry / FIFO / quota logic:

- In-room only: a file above 256 MiB is automatically routed to FLow Files instead of Matrix media; smaller files stay regular attachments. At deposit the file attaches directly inside the chatbox, integrated and non-intrusive, with a small expiry hint. The timeline card uses a totally reorganized layout (icon tile, name with size at right, uploader line, hairline footer with expiry at left and Download / Copy link / Copy SHA-256 at right, corner ticks; no gauge; a progress bar appears only while downloading, labelled with its percentage). Pasting a FLow Files link in a message unfurls into the same file card component and the pasted link text disappears. When a Files link is shared outside FLow, the server generates an OG nameplate for external platforms (content-height plate over a dot grid, flat black with no gradient and no top bar: file name, size, full uploader username and expiry, no URL printed on the card; never shown inside FLow); after expiry or revocation that preview goes deliberately generic ("Unavailable file", no filename leak). Anyone with the link can download (un-guessable token, separate from any `mxc` id). Client UI copy is English.
- Storage is one global, strict, first-come budget (~150 GiB on the Mac mini, machine-wide, no per-user sub-quota in v1 — flood/eviction abuse is accepted knowingly and can be revisited). When full, the oldest deposited files are evicted first (strict FIFO by deposit time, downloads do not protect a file).
- Expiry is a free future date chosen at deposit (calendar picker) and is **not circumventable for the same content**: a permanent server hash registry (SHA-256 → original expiry) restores a re-uploaded identical blob with its original date before expiry and refuses it after. Accepted cost: the server can correlate identical files across rooms. After expiry the card stays in history, the re-request button is removed, and the file is definitively dead. There is no per-file size ceiling — only the global budget bounds a file. The depositor may revoke a link early; revocation writes a revoked tombstone for the hash (no re-upload of the same content afterwards).
- Copies remain on clients. An evicted (not yet expired) file can be re-requested in one click ("Request file") by any current room member: the request is signalled in the room, but the UI stays discreet: card status words stay single-word ("Evicted", then "Reuploading…"), with no separate timeline line and no progress bar (progress bars are download-only, labelled with the percentage). Members who hold the file also get a popup anchored at the bottom of the channel above the composer (titled "Re-upload requested by @user", Re-upload / Not now actions, no side accent bar), visible to holders only. The expired card status is the single word "Expired", with no date. The first holder who accepts re-uploads the identical blob (server verifies SHA-256), or a holder with auto-rehost enabled accepts automatically. Restoring never modifies the blob or its expiry.
- Prerequisites found by audit: the sender must cache/pin its own original at deposit and recipients must archive/pin Files originals (`m.file`/video/audio downloads and the `pinned`/`serverMissing` media-cache paths are not wired today); client hashing/upload must stream (the cache is in-memory today); Files storage is a raw passthrough path (the Matrix image pipeline re-encodes before hashing, which would destroy byte identity); serve-time expiry checks, a dedicated revocable token, unique-inode quota accounting (dedup hardlinks), and coordination with the room-retention and 30-day orphan jobs are all new work.

### FLow Presence (M8)

Basic local/federated presence, FLow status/AFK/DND fields, and the client presence picker are implemented. Rich opt-in presence (status, activities, visibility, TTL), a public API with ETags and SSE, and full embeds for external sites remain; the public-profile page/embed is partial via FLow ID (`GET /api/public/users/:handle`, handle/display name/bio only, placeholder banner, no status dot yet). Discord ghost presence (online/idle/DND) is mirrored to Matrix with `fr.wixonic.flow.status`. Custom status text handling needs correction: current client updates omit `status_msg` and clear an existing value.

**Decided model (2026-12-15).** Presence is: Matrix status (`online` / `unavailable` / `offline`, DND carried by status + custom status), a custom status text, and later activities — music currently listened to, film, current video game. Activity sources (manual entry, Discord bridge, desktop OS detection) are deferred; v1 presence is status + custom status only. The custom status offers several auto-expiry options at once — until changed, 24 h, end of session (default TBD). Visibility defaults to "talkable" peers (same space or same room/channel), with opt-out restrictions to friends (definition TBD) or to nobody, and opt-in publication beyond rooms; the public user page shows the status dot only in v1 (no detailed presence). Global vs per-field levels are decided when activities return. Presence ("currently") is ephemeral and distinct from the durable profile favorites sections (music, films/series, games) on the public page. The server already stores and syncs `status_msg` (255 chars) to co-members; the web client currently drops it. Proposed status set (awaiting validation on the v2 board, 2026-12-15): Online (green, soft pulse ring), Live (red, faster pulse), Idle (a yellow crescent alone on transparent), Busy (a solid red disc with the bar cut through it as a transparent mask slot with square ends, contained inside the disc), Invisible (a thick hollow ring keeping the same outer diameter, the ring extending inward), Offline (no dot, dimmed avatar); indicators are 11px in the you-bar, member list and profile popover (13px on large avatars), their interiors stay transparent where hollow, and the avatar is cut out at the indicator with a mask (a small clearance gap, dots pulled in onto the avatar edge, no black backing disc), and the popover shows the animated dot only (no repeated "Online" text).

### Customization — profile (M8+)

Exclusive visual identity, now scoped as the customizable profile. **Correction to the former wording:** `fr.wixonic.flow.profile` account data alone cannot publish anything (account data is private to the owner's own devices). The decided architecture is a hybrid with one canonical server-side profile record per local user:

- Writes go through an authenticated custom `/_flow` API (`PUT /_flow/v1/me/profile`); the server validates strictly (hex colours, enums, local `mxc` banner uploaded by the owner, length/control-character/bidi rules) and stores the record, then mirrors it to `fr.wixonic.flow.profile` account data for the owner's other devices. The generic account-data `PUT` for that type must pass the same validator (or be refused) so it cannot bypass validation.
- Reads: FLow clients use a custom batch read with an MXID cache (refreshed lazily at next display, including the next message — no realtime push in v1). The same namespaced fields are also included opportunistically in the standard `GET /_matrix/client/v3/profile/:id` and federation `query/profile` responses; non-FLow servers/clients ignore or drop them (graceful degradation in Element). No per-room state copies and no presence abuse for durable fields.
- Banner reuses the Matrix media repository (`mxc`, existing thumbnails and CSP/sandbox serving) with banner-specific limits (raster only, unencrypted, non-animated, upload-only-by-owner). **Trap:** the orphan cleanup deletes unreferenced media after 30 days — the profile banner reference must be added to the anti-orphan and retention reference checks before first deployment, or banners will be deleted.

**Profile v1 fields (decided 2026-12-15):** solid name colour (member list, popover and public page first; message authors later, which requires repainting rendered history); banner image; two profile colours used as the gradient background of the popover and public page; short bio (plain text, linkified); longer About me in sanitized Markdown (subset only, no raw HTML or external images) on the public page. Later, in order: avatar decorations, Discord-like nameplates, profile effects, profile frame, durable music/films/series/games favorites, creations, mini-blog. Badges/entitlements are server-assigned only, never user-written. Roles may also carry their own colours (future; proposed design: an icon in the role chip (for example a shield for admins) with the colour on the icon and a neutral label, in the popover and on the public page; whether the top role colour tints the name is TBD against the profile name colour).

**Public user page and embed.** Opt-in per user (default off), addressed by localpart (`/user/:handle`, local accounts; ghosts excluded in v1). It shows banner, avatar, name colour, gradient, bio and About, then a website quick link at the very bottom of the page (same row design as the popover; other connections such as YouTube, Discord and GitHub planned in the same system later), then the later sections when non-empty (empty sections are absent, never empty boxes). A server-generated OG card (nameplate format, corrected 2026-12-15: wide short content-height plate with tight spacing, avatar, coloured name, handle, one-line bio, flat black over a dot-grid background, no gradient and no top bar) is the link-preview embed; the public page carries no footer tagline, and the anonymous message block copy is kept short. Anonymous messages appear only behind a separate opt-in toggle (default off) and only through the M6 `@concierge` relay (Turnstile, strict per-IP quotas, expiry, global kill switch — never an anonymous profile write). They are **two-way**: the owner replies instantly in a dedicated concierge inbox thread, and the visitor resumes the same thread with a secret follow-up code kept in the public page's browser `localStorage` (the code is a bearer secret — anyone holding it can read/reply as that visitor, with no email/account recovery). When the page is embedded as an `<iframe>` on a third-party site, the host page must preserve/pass that code (storage partitioning may require a postMessage handoff instead of direct iframe storage; exact mechanism TBD with the embed implementation). The status dot is always shown on FLow surfaces including the public page; detailed presence (custom status and activities) is not shown on the public page in v1. When the visitor is signed in, the anonymous form shows their account identity instead of the optional nickname field.

**Current partial implementation (2026-12-30).** FLow ID serves `GET /api/public/users/:handle` (explicit public projection) and FLow Web renders `/user/:handle` and the embed routes from that projection only: handle, display name, and bio, with an empty placeholder banner and no name colour, gradient, About, website row, or status dot yet. The canonical homeserver profile record described above remains pending, as does any anonymous-contact backend (the embed contact form is a dev-only mock).

**Onboarding (TODO, parked 2026-12-15 by user decision; animations and detailed design later, with the liquid layer below).** A skippable, interactive **feature presentation** in FLow Web — not a setup wizard: short hands-on steps that present FLow-exclusive features with real choices/buttons (never plain text walls), each step skippable and the whole tour skippable (skip marks it seen; it is never forced again). It can be replayed anytime (Settings entry), and an interrupted tour resumes where it left off, with progress synced per account across devices. The tour does not collect profile fields itself; it ends by linking to Profile settings; Settings already has Profile, Devices, and Storage tabs. Features that require a local `flow.wixonic.fr` account are not displayed at all when signed in via FLow ID to another homeserver.

### FLow AI assistant (decided 2026-12-15, not in v1)

A dedicated per-user agent, beyond Matrix-standard clients:

- Identity: a server-provisioned ghost companion, e.g. `@_agent_of_<localpart>:flow.wixonic.fr` (same provisioning pattern as Discord ghosts; local accounts only — remote/FLow ID accounts on other homeservers do not get one). It has a private space with its owner: in the DM list the agent entry sits above the owner's other DMs under a slim `FLow AI` heading, labelled simply `FLow AI` with no subtitle and no raw `@_agent_of_...` id shown anywhere in the UI (technical id only); one compact heading plus one row, no separate Assistant section/space and no rail entry (the rail holds spaces only, and the `list` button belongs to the mobile titlebar, desktop room list is not collapsible). It can write in the owner's rooms when mentioned. A side panel (304px, replacing the members column when open; on mobile full-width to the right of the rail, spaces always visible) hosts the agent conversation; a robot toggle button sits in the room header whenever the panel is closed, and shows the active state while it is open. A context/mode strip is shown **only in BYOK mode** (the external-provider warning), local/FLow modes have no strip. Panel content (DM entry label `FLow AI` and the in-chat panel validated by the user on 2026-12-15; header with robot avatar and `FLow AI` only, empty thread, `Ask FLow AI…` composer) stays deliberately minimal, the rest TBD later; automations/reminders carry no "soon" labelling in the UI design.
- Access: local (decrypted) messages on the client plus public messages; summaries, automatic reminders and automations are planned — automation execution location is undecided and explicitly **not a priority**.
- Models: a decision model routes between tiers — on-device model, hosted cheap FLow LLM, and BYOK (user's own provider key). The routing mode is the **user's choice** (settings), not imposed. Any BYOK send requires a warning that content leaves FLow to the chosen provider. Client↔FLow-server traffic carrying submitted context is encrypted/authenticated in transit; a server-run tier necessarily processes that context in plaintext in memory (see AD-20).
- **v1 interface only:** a disabled-looking robot button in the composer, immediately before Send — `robot.svg`, 34×36px, opacity .38, `aria-disabled` (focusable, tooltip on hover and focus, cursor not-allowed, click does nothing), tooltip exactly `FLow AI (soon™)`. No functional AI ships in v1.

### FLow Web interface decisions (decided 2026-12-15)

Mercury-derived monochrome shell, kept as-is unless listed: pure-black background everywhere (no layered greys), current density (28px room rows, .9rem messages), transparent auth over `background.webp` (no card), and the currently dead buttons (create space, explore, room/section gears) left untouched in this phase.

- You-bar: aligned-pill variant — avatar inside the pill instead of overflowing; the 21rem width (and composer clearance `calc()`) is unchanged. Settings is a real centred round button (38px, hover background), not a bare icon. The presence dot is 13px with the proposed six-status set (see Presence), pending validation.
- Composer: a Send button is added. Input focus is **border accent only — never an outline/ring outside the input**, anywhere.
- Mentions gain a 12% white background with no underline (revised 2026-12-15); links carry a semi-transparent underline at rest and a full underline on hover, and author names underline on hover; timestamps are HH:MM with no seconds. Blockquotes keep a left bar with the `>` marker hidden once rendered, while footnotes render tiny with no bar and the `-#` syntax hidden once rendered. No long dashes in product UI copy, use the bullet separator. The user's own selected reaction is strengthened (always monochrome).
- The room header carries no member count; the count lives only in the members panel header, rendered as `128 members • 12 onlines` with a dynamic plural s on both words (JS pluralization, singular drops both).
- Room list notification badges (decided 2026-12-15): a simple discreet dot = unread, a plain white number badge (like classic unread counts) = mentions and replies; no per-type badge colours or icons, and no counts on category headers. All room rows share one design, bridged rooms (such as pont-discord) included, with the Join pill kept where relevant.
- Messages: the avatar top aligns with the author line (a reply line above does not offset it); ephemeral messages get a light blue background, failed messages a light red background with a Resend action; a lock by the timestamp signals an E2EE message from a verified identity; no border or frame is shown on messages at hover. The typing indicator is reworked (holder avatar plus name plus bouncing dots above the composer, no mono sentence).
- Profile popover: the presence dot is 13px and pulled close to the avatar corner (the status dot itself is always shown on FLow surfaces); the user's website is allowed as a quick link row at the very bottom of the popover (and at the very bottom of the public page, whose background outside the card is a dot grid); other connections (Discord, GitHub) join the same area later. Roles may carry icons instead of a plain coloured dot, with the colour on the icon itself and neutral labels (for example a shield for admins). Other connections (YouTube, Discord, GitHub and more) are planned in the same quick-link row system.
- Typography is frozen in `.flow-app` with the website host's current stack (`"Open Sans", "Roboto", -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", "Helvetica Neue", Arial, sans-serif`) so FLow stops silently inheriting it; no new webfont is downloaded (the host currently declares only Open Sans regular/italic, so 600/700 are synthesized).
- Contrast floor of 55% for informational dimmed text (timestamps, "(edited)", placeholders, auth `@`/`:domain` affixes, counts, hints). Exceptions: `.muted` system lines keep italic only with **full normal colour** (opacity removed), and `.note` footnotes (tiny, `-#` prefix, no bar) intentionally stay smaller (`.9em`, opacity .8 — not 0.6–0.7rem).
- Scrollbars: styled thin monochrome (6px, white 18% thumb, 32% on hover, transparent track, explicit `scrollbar-color`) on timeline/members/textarea; rail and room list stay scrollbar-free. The current global `scrollbar-color: inherit` defines no colour and is replaced.
- Mobile (≤38rem): drawers start at the right of the rail — spaces always visible and tappable — and cover the you-bar. Rooms drawer toggles from the empty first titlebar column (`list` ↔ `x`); members open from the header `user-list` icon button (no count in the header, ≤75rem) and close with `arrow-line-right`; tablet members are a ~270px right panel, phone members fill the area right of the rail. Drawers are mutually exclusive and close on Escape, backdrop, or selecting a room.
- Icons are user-provided Phosphor SVGs in `src/web/app/assets/icon/`: `list` (open rooms), `x` (close rooms, titlebar toggle), `user-list` (members button), `arrow-line-right` (close members panel), `robot` (FLow AI button).
- Server detection: the client detects whether the connected homeserver is a FLow server by probing a dedicated public `/_flow/v1/info` marker (works on any domain, not just `flow.wixonic.fr`) and indicates it with a discreet, borderless FLow logo button in the titlebar, just before the homeserver domain at the right, separated by a bullet (the current logo asset is a placeholder only and is not final; the user will design and provide the final FLow logo later). The titlebar shows no connection indicator, no sync text and no space count, and `FLow` is centred with normal letter spacing (absolutely centred in the titlebar, not grid-centred). On a FLow server the logo is white and discreet; clicking it opens the FAQ about FLow's special features (profile, presence, FLow Files FIFO, FLow AI) as an in-app panel rendering the same component as the public FAQ page, one public page shown in-app without leaving the client, no iframe. On any other server the logo is red; when the homeserver is disconnected the logo and domain turn dark red and a hover popover reports the disconnection and retry state. FLow-only features stay hidden on non-FLow servers, per the gating rule above. Motion language is still to be validated component by component (proposals: 150–220ms ease transitions, functional loops only, `prefers-reduced-motion` disables all).
- Liquid layer (direction chosen 2026-12-15, revised same day after review): morphing is kept for avatars (the agent as a white morphing blob with the black robot icon on top, and the large public-page avatar morphing its shape; not for other surfaces); the liquid-fill button and the liquid file card were rejected and removed. The primary button hover is a simple #fff to #ccc background shift. The final logo is user-provided later (the current asset is a placeholder) and may reuse the morph language. Onboarding and FLow ID animations come later.

**Implementation status (current working tree).** Phase 1 Mercury polish, phase 2 typography/contrast/scrollbars, and phase 3 mobile drawers are implemented. FLow Web also includes multi-account registry/switching (add/switch/remove, via reload), tabbed profile settings, profile popover and member name colours, a presence picker with FLow status/AFK/DND fields, a moderation prototype, reply previews, exact mention resolution, E2EE lock, ephemeral/failed message treatments, file-card corner ticks, encrypted attachment mapping/decryption, and a titlebar server logo (placeholder asset, not the final logo) with disconnect popover. The Files timeline card and regular Matrix uploads exist; the large-file deposit bar for files over 256 MiB is a non-functional placeholder. `GET /_flow/v1/info` and room/space moderation endpoints are implemented. FLow ID `GET /api/public/users/:handle` is implemented and powers the partial `/user/:handle` page and embed route (handle/display name/bio only); the canonical homeserver profile and Files server APIs remain pending. The `/features` public page and FAQ panel remain pending, and onboarding stays parked. Standard Matrix profile writes exist; verify the deployed build. Current presence updates omit `status_msg`, which clears an existing custom status message; custom status text and public rich-presence APIs remain. The global `overflow: hidden` on `.flow-app *` became `overflow: clip` to avoid scroll containers in WebKit. Encrypted attachments (`content.file`) are mapped and decrypted in the media cache, and identical-data signatures reduce rail/room-list/member rebuilds.

### Desktop and mobile (M10, M11)

A Tauri v2 shell around the web client. The shell, bundled build (`src/app/build.mjs` → `dist/` + `version.json` manifest), and media-cache backend are implemented; Keychain token storage, native notifications, and deep links remain. Client JS/CSS, icons/images, and WASM are bundled locally, but no font files are currently packaged. Third-party link embeds can fetch remote assets at runtime (see [Architecture](architecture.md#flow-app-srcapp)). Sessions currently use `localStorage`. Mobile is deferred until a WASM crypto spike answers whether `matrix-rust-sdk` bindings are required.

Media cache (anti-spam + archive, the server retention deletes local media):

- [x] Desktop/web cache primitives: in-memory request dedup, Tauri file storage, Cache Storage fallback, variant keys, and a persistent index with pinned/server-missing fields.
- [ ] User-controlled storage — partial: stats, quota (default **10 GiB**), LRU, and settings exist. A per-server purge button, 50 GiB/unlimited popup options, and consistent pinned/serverMissing protections remain.
- [ ] Hybrid fetch policy — partial: the classifier and auto-archive toggle exist. Room-open timeline archival, distinct pagination contexts, manual pinning, and server-missing marking are not wired.
- [ ] Encryption at rest — partial: gzip/AES-GCM and migration primitives exist. The key is stored in webview `localStorage`, not an OS keychain; recovery export, background migration, and popup trigger remain.

## Homeserver backlog

| Priority | Item | Why |
|---|---|---|
| P0 | Internal API: general provisioning outside FLow ID, persistent audit | Loopback HMAC API, bridge mirror writes, and FLow ID local provisioning are implemented; migration needs more |
| P0 | `m.login.sso` / `m.login.token` | Element sign-in through FLow ID |
| P1 | `/search` | Server-side search (unencrypted rooms) |
| P1 | `/rooms/{id}/threads` | Thread list in Element |
| P1 | `/rooms/{id}/summary` | Room tiles and member counts |
| P1 | Real TURN credentials in `/voip/turnServer` | 1:1 voice/video |
| P2 | `device_lists.left` | Device-list correctness across leaves; fallback keys are implemented |
| P2 | Pushers (`/pushers`) and push gateway | Mobile notifications |
| P2 | Presence public API and embeds | Rich presence outside `/sync` |
| P2 | Room upgrade (`/upgrade`) | Room version migration |
| P3 | Third-party identifiers (`/account/3pid/*`) | Email/phone linking (FLow ID may replace this) |

## Open and resolved decisions

| Decision | Options | Impact |
|---|---|---|
| Discord mirror E2EE | **Resolved:** mirror rooms must be unencrypted; encrypted rooms are not mirrored | Pairing and internal mirror writes reject encrypted rooms |
| Remote access | Federation subset plus multi-account client | Federation covers direct joins; multi-account still helps with matrix.org accounts |
| Voice/video | Legacy 1:1 VoIP only; Element Call + LiveKit later | Not required for v1 |
| FLow ID provisioning | **Resolved:** deterministic local `@handle:flow.wixonic.fr` through `/internal/id/users` | Matrix SSO/login tokens and account migration remain |
| Client scope | Daily driver vs companion app | Affects how much Matrix parity is required |
| FLow Web artistic direction | Pitch-black base kept; goal is a more technological, code-inflected identity without genre clichés (Wixonic, 2026-12-15) | Liquid layer for FLow surfaces chosen 2026-12-15 (scope: FLow-only vs global, to validate on the v2 board); logos and onboarding/FLow ID animations later, by the user |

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
| Data loss | Critical | Hourly backups of homeserver, bridge, and FLow ID databases |
| Disk exhaustion | High | Retention, quotas, alerts |
| Single process | High | `launchd` keep-alive, health checks |
| Scope creep | Medium | This roadmap and the v1 cutline |
