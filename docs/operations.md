# Operations

How to run, configure, back up, and debug FLow Core on a single machine.

## Requirements

| Item | Detail |
|---|---|
| Node.js | **26.13.1 or newer** (uses `node:sqlite` and `import.meta.dirname`) |
| ImageMagick | Version 7, binary `magick`. `src/homeserver/config.ts` checks `/opt/homebrew/bin/magick` and `/usr/local/bin/magick`, then `magick` on `PATH`. Without it, upload still works but image thumbnails, re-encoding, and EXIF stripping are skipped |
| ffmpeg | `src/homeserver/config.ts` checks `/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg`, `/opt/homebrew/bin/ffmpeg`, and `/usr/local/bin/ffmpeg`, then `ffmpeg` on `PATH`. Without it, video thumbnails are skipped. Set the `binary` field in the config file for another installation |
| Network | One machine, one TLS terminator (`Server`), SQLite on local disk |
| DNS | `flow.wixonic.fr`, `api.flow.wixonic.fr`, and `id.flow.wixonic.fr` (wildcard certificate) |

No Docker, no Python, no external proxy, no Postgres.

## Development

```sh
cd src
npm install
npm run dev:homeserver
```

This starts the surrounding `Server` process in development mode, including FLow Core, FLow ID, and the bridge when configured. `npm run dev:start` is equivalent; `npm run dev` additionally uses Node's watch mode.

| Port | Purpose |
|---|---|
| `3073` | Matrix homeserver, `/.well-known/matrix/client`, and `/.well-known/matrix/server` (`http://localhost:3073`) |
| `1200` | `Server` host router |
| `3074` | Loopback internal API for service provisioning and the Discord bridge (`http://127.0.0.1:3074`; disabled without `internal.secret`) |
| `3075` | FLow ID service (`http://127.0.0.1:3075` in development) |

To serve the website/client locally, from the same `src/` directory:

```sh
npm run website
```

This delegates to the sibling `Website` repository (checked out next to FLow, with `firebase` on `PATH`): Eleventy builds every site and the Firebase Hosting emulator serves them. The FLow site (landing page and `/app` client) is the `flow` target on `http://127.0.0.1:2011`; the static FLow ID site uses `http://127.0.0.1:2014`. A locally served page talks to the homeserver selected in the sign-in form — by default `flow.wixonic.fr`, resolved through `/.well-known/matrix/client` to the production API. Run `npm run dev:homeserver` alongside and pick Custom `localhost:3073` in the form for a fully local stack.

The QR-login and authorization pages fall back to the production API when no web session is stored. To test them against the local homeserver, first sign in to `localhost:3073` in the same browser and website origin.

### Web and desktop clients

| Path | Content |
|---|---|
| `src/web/` | `flow.wixonic.fr`: landing page, app, public profiles and embeds |
| `src/identity-web/` | `id.flow.wixonic.fr`: FLow ID sign-in and account pages |
| `src/web/shared/` | Code used by both sites, including `configuration.js`, which picks local or production addresses from the page origin |
| `src/app/` | Tauri shell around `src/web/app/` |

`Website` reaches the two sites through the `websites/flow` and `websites/flow-id` symbolic links.

| Command | Run from | Effect |
|---|---|---|
| `npm run testbuild` | `src/web/` | Builds every `Website` site without publishing |
| `npm run publish` | `src/web/` | Builds, then deploys only the `flow` and `flow-id` hosting targets |
| `npm run test:web` | `src/` | Tests the shared client code |
| `npm run build` | `src/app/` | Assembles the desktop front end in `src/app/dist/` |

The logo is `src/web/app/assets/logo.svg`. Replacing that file changes the favicons and sign-in marks of both sites and the desktop app. The native desktop icons are generated copies: run `npx tauri icon ../web/app/assets/logo.svg --output <temporary directory>` from `src/app/`, then copy the files listed in `tauri.conf.json` to `src/app/src-tauri/icons/`.

Web assets are cached for two hours, so a browser can keep old files for that long after a publication.

Public embeds only show real data in production: a public FLow ID profile and a Matrix link. The demonstration cards and contact form appear on local origins only.

Opening the web app twice in the same browser can show the sign-in screen in one tab, because both instances use the same encryption database.

### Discord bridge

The bridge starts automatically when `discord.token` and `internal.secret` exist in `src/secrets.json`. Discord connection failures are retried in the background without stopping the homeserver. See [Discord Bridge](discord-bridge.md#setup) for configuration and pairing.

Slash commands are registered at connection time. To refresh them manually:

```sh
npm run deploy:discord
```

The standalone `CLIENT=dev npm run discord` command is optional. First set `autoStartWithServer: false` in `src/discord/config.ts` and restart `Server`; do not run both bridge instances against the same database.

### FLow ID

FLow ID's API is mounted at `api.flow.wixonic.fr` (development `127.0.0.1:3075`) and uses `storage/flow-id.sqlite`. Its static website is at `id.flow.wixonic.fr` (development `127.0.0.1:2014`). Configure SMTP host, port, TLS mode, and sender in `src/id/config.ts`. Put optional SMTP credentials under `id.smtp.user` and `id.smtp.password` in `src/secrets.json`; configure Discord/GitHub OAuth under `id.oauth.discord` and `id.oauth.github`, each with `clientId` and `clientSecret`.

An empty SMTP host disables delivery but leaves mail queued. TLS is required by default: `secure: true` uses implicit TLS, while `secure: false` requires STARTTLS. Only disable `requireTls` for an isolated, trusted test relay. Without `internal.secret`, local Matrix provisioning also remains queued. The worker retries pending mail and provisioning after startup and periodically thereafter, with backoff. Previously active local handles are queued when the provisioning migration runs. See [API reference](api.md) for endpoints. Matrix SSO / login tokens remain unimplemented.

**Provisioning ownership.** A FLow ID handle is associated with the same local Matrix user ID before provisioning completes. The internal API refuses with `409` — before any rename — when the localpart belongs to a human account that already has a Matrix password (FLow ID accounts are passwordless), and FLow ID removes its link on that refusal. Passwordless accounts are treated as FLow ID-created, so provisioning retries and FLow ID profile-name sync still work; an administrator-created passwordless account remains indistinguishable from an FLow ID-created one. Do not treat the automatic association as proof of Matrix account ownership.

Closing a FLow ID account removes provisioning that is still queued, but cannot recall a request already sent and does not deactivate an existing Matrix account. Such a request can create the Matrix user after closure; reconcile those accounts manually until deprovisioning is implemented.

In production `Server` uses its configured TLS port and routes by `Host` header. The current `Server/src/config.ts` default is `1200`, while federation discovery advertises `api.flow.wixonic.fr:443`: configure the deployment so public port `443` reaches the TLS listener, or change the listener and discovery settings consistently.

- `api.flow.wixonic.fr` → homeserver and FLow ID API (`/api/*`, `/oauth2/*`, and `/.well-known/openid-configuration`)
- `flow.wixonic.fr` → static website/client and Matrix `.well-known` discovery
- `id.flow.wixonic.fr` → static FLow ID website

On the shared API host, `/.well-known/openid-configuration` serves FLow ID rather than Core. Core metadata remains available at `/_matrix/client/v1/auth_metadata` and `/.well-known/oauth-authorization-server`; a client requiring Core OpenID discovery at the conflicting URL needs separate issuers or hosts.

To connect a client:

1. In Element, open **Edit homeserver**.
2. Set `http://localhost:3073` (development) or `https://api.flow.wixonic.fr` (production).
3. Create an account or log in.

## Configuration

Configuration is kept in TypeScript files; credentials belong in `src/secrets.json`. Restart `Server` after changes.

| File | Settings |
|---|---|
| `src/config.ts` | Shared server name, domains and origins, storage directory, internal API address and kill switch, service order |
| `src/homeserver/config.ts` | Registration, federation, request/media limits and binary paths, retention, rate limits |
| `src/discord/config.ts` | Bridge enablement, automatic startup, Discord IDs, media limits, synchronization and pairing retries |
| `src/id/config.ts` | Identity request limits, SMTP connection, and worker settings |
| `Server/src/config.ts` | TLS mode, public router port, and required services (`FLow Core` by default) |

`CLIENT=dev` is the only application environment selector. It changes development addresses and enables registration. Former `FLOW_*` environment overrides are no longer read: migrate any existing settings to the configuration files and secrets before restarting, especially the server name, storage path, registration, media binaries, OAuth, and SMTP. Changing the server name of an existing deployment is a migration, not a routine config edit.

### Secrets and bridge configuration

`src/secrets.json` contains credentials that must not be committed or logged:

| Setting | Effect |
|---|---|
| `discord.token` | Discord bot token required by the bridge |
| `id.oauth.discord`, `id.oauth.github` | Optional OAuth `clientId` and `clientSecret` pairs |
| `id.smtp.user`, `id.smtp.password` | Optional SMTP credentials; connection settings are in `src/id/config.ts` |
| `internal.secret` | Enables the loopback internal API when present |
| `flow.systemPassword` | Optional `@system` password; generated on first bridge startup when absent |

For compatibility, old `discord.clientId`/`guildId`, `internal.port`/`killSwitch`, and `flow.homeserverUrl`/`internalUrl`/`serverName`/`storageDirectory` values are still read. Legacy URLs, server name, storage directory, and port override the shared defaults; either kill-switch setting enables the switch. If a legacy `flow.internalUrl` is present, update it when changing the port. Remove or update stale overrides before migrating to the config files. Protect `src/secrets.json` and include it only in encrypted backups.

What the main settings do:

| Setting | Effect |
|---|---|
| `serverName` | Shared server name in all identifiers. Changing it after accounts exist is a migration, not a config edit |
| `server.versions` | Value returned by `/versions`. Add a version only when its endpoints exist |
| `registration.enabled` | Defaults to `CLIENT=dev`; set it deliberately in `src/homeserver/config.ts` to open production registration |
| `registration.sessionLifetimeMilliseconds` | How long a UIA session stays valid |
| `storage.directory` | Resolved relative to the repository root, not the current directory |
| `federation.enabled` | Turns the Server-Server API, outbox worker, and remote media proxy on or off |
| `federation.port` | Fallback federation port when no `/.well-known/matrix/server` is available |
| `federation.insecureHosts` | Hosts allowed to use plain HTTP. Keep this to loopback hosts |
| `federation.blockedServers` | Servers ignored in both directions. `*` blocks all remote servers |
| `presence.enabled` | Enables local presence storage and `/sync` events |
| `presence.federate` | Sends presence to servers sharing a room |
| `media.*` | Upload size, image limits, ImageMagick policy and binary paths, retention and orphan-cleanup intervals/ages |
| `rateLimiting.trustClientAddressHeader` | Trust `x-client-ip`. Disable it if `Server` does not sanitise the header |

The Ed25519 federation signing key is generated at first start and stored in `server_keys`; it is covered by the SQLite backup. The internal HMAC secret, optional `@system` password, and Discord bot token are stored in `src/secrets.json`. Protect that file and include it only in encrypted backups.

## Creating a user without registration

```sh
cd src/homeserver
node scripts/create-user.ts alice --password 'a long password' --display-name 'Alice' --kind human
```

- `--kind` is `human` (default) or `bot`.
- Ghosts (`@_discord_*`) are provisioned by the bridge through the internal API, not by this script.
- The script validates the localpart and password with the same rules as the HTTP API.
- `--password` is required.

## Storage layout

```text
FLow/
├── storage/
│   ├── flow.sqlite         # homeserver metadata, events, keys, tokens
│   ├── flow.sqlite-wal     # homeserver WAL
│   ├── bridge.sqlite       # Discord bridge pairing and relay state
│   ├── bridge.sqlite-wal   # bridge WAL
│   ├── flow-id.sqlite      # FLow ID accounts and sessions
│   ├── flow-id.sqlite-wal  # FLow ID WAL
│   └── media/              # blobs, never inside SQLite
└── src/homeserver/
```

- SQLite runs in WAL mode with foreign keys enabled and a 5 s busy timeout.
- The path is resolved from the repository root (`src/homeserver/lib/database.ts` → `path.resolve(import.meta.dirname, "../../..", …)`).
- Media is content-addressed on disk and referenced from the `media` table.
- The Discord bridge uses `storage/bridge.sqlite` for pairing, channel, message, ghost, queued-event, and processed-event state. It can contain pending message bodies and webhook tokens.
- FLow ID uses `storage/flow-id.sqlite` for accounts, sessions, pending mail, and Matrix-provisioning work.

## Backups

SQLite in WAL mode must not be copied with `cp` while the server is running.

Preferred:

```sh
sqlite3 storage/flow.sqlite ".backup '/path/backup/flow-$(date +%F-%H%M).sqlite'"
sqlite3 storage/bridge.sqlite ".backup '/path/backup/bridge-$(date +%F-%H%M).sqlite'"
sqlite3 storage/flow-id.sqlite ".backup '/path/backup/flow-id-$(date +%F-%H%M).sqlite'"  # when FLow ID is in use
```

These commands produce individually consistent snapshots without stopping the server. Skip a database that does not exist because its service has never run. They are not an atomic snapshot across services; stop `Server` first if a coordinated cross-database point-in-time backup is required. Then copy `storage/media/` (media blobs are immutable, so a plain copy is safe). Encrypt database and secrets backups: they contain message bodies, webhook tokens, account data, and credentials.

Schedule an hourly backup of all databases in use, and keep at least 24 hourly and 7 daily copies.

To restore:

1. Stop `Server` and any separately running bridge.
2. Restore `storage/flow.sqlite`, `storage/bridge.sqlite`, and `storage/flow-id.sqlite` (when FLow ID is in use) from their respective backups.
3. Restore `storage/media/` and the encrypted secrets backup.
4. Start `Server`, which starts the configured services. Check `/versions`, `/sync`, and `http://127.0.0.1:3074/internal/health`.

## Migrations

Migrations are forward-only TypeScript modules in `src/homeserver/lib/migrations/`. At startup the runner:

1. creates `schema_migrations` if missing;
2. applies pending migrations in order, each in a transaction;
3. stores a SHA-256 checksum of each migration;
4. **refuses to start** if an already-applied migration changed.

Rules:

- Never edit an applied migration. Add a new one.
- Take a backup before any data-rewriting migration.
- SQLite table rebuilds (`CREATE new`, `INSERT SELECT`, `DROP`, `RENAME`) are normal.

### Migration checksum mismatch

Symptom:

```text
Migration 4 (forgotten-rooms) has changed after it was applied
```

Cause: an applied migration file was edited, reformatted, or its content is not what the database recorded.

Fix, in order of preference:

1. **Revert the file** to its applied content (`git diff` / `git checkout -- <file>`).
2. **If the file change is cosmetic** and you are certain the resulting schema is identical, update the stored checksum to the current file hash. Back up the database first.
3. **Never** delete a migration or the `schema_migrations` table on a database with real users.

The checksum is the SHA-256 of the migration module file. To inspect the stored values:

```sh
sqlite3 storage/flow.sqlite "SELECT version, name, checksum FROM schema_migrations ORDER BY version;"
```

## Re-signing local events after the signature fix

Events created before the redacted-signing fix carry an invalid signature in the `events.signatures` column. Remote servers (Synapse in particular) reject them with `BadSignatureError` on every outbox retry, because deliveries re-read the stored signature. Signatures are excluded from the reference hash, so re-signing does **not** change any `event_id` — no room data has to be rewritten.

One-shot script: `src/homeserver/scripts/resign-local-events.ts`. It:

- scans every event joined with its room version, in stream order;
- only touches events sent by a local user or already carrying a local signature (locally stored signed invites included);
- skips events whose recomputed reference hash does not match the stored `event_id` (warning printed);
- re-signs with the current algorithm, verifies the new signature before writing, and writes inside a single transaction (non-dry-run);
- with `--reset-outbox`, also resets `attempts` / `next_attempt_at` / `last_error` on unsent outbox rows for re-signed events, so the next worker pass retries immediately with the fixed signature instead of waiting out the backoff.

Procedure:

1. Back up the database first (see [Backups](#backups)).
2. Stop the `Server` process (single-writer SQLite; avoids lock contention and guarantees the worker does not deliver a half-re-signed batch).
3. Dry run, then the real run:

   ```sh
   cd src/homeserver
   node scripts/resign-local-events.ts --dry-run
   node scripts/resign-local-events.ts --reset-outbox
   ```

   Expected summary: `Scanned N event(s): X re-signed, Y already valid, Z skipped, W outbox row(s) reset.` (prefixed with `[dry-run]` in dry-run mode).
4. Restart the server and re-test federation (invite a remote user, send a DM, join a `matrix.org` room). `BadSignatureError` and `Too many concurrent transactions` should no longer appear.

Running it again is harmless: already-valid events are counted and left untouched.

## TLS certificate renewal

`Server` reads the certificate and key **once at startup** (`Server/src/main.ts`). Renewing the certificate on disk is therefore not enough — the process must be restarted (or otherwise reloaded) afterwards, otherwise it keeps serving the old certificate until expiry.

- Cron (Certbot): make sure `renew.sh` runs with a complete `PATH`, including `/usr/sbin:/sbin` (a minimal cron `PATH` causes `chown: command not found` style failures). Verify `renew.log` ends with `[✓]` after each run.
- Check the SAN list covers the hosts actually terminated by `Server` (at minimum `api.flow.wixonic.fr`, plus any static-site domains terminated by the same server):

  ```sh
  openssl x509 -noout -ext subjectAltName -in <cert-path>
  ```

  `<cert-path>` is the `ssl.certPath` configured in `Server`'s secrets.
- After a successful renewal, restart `Server` (e.g. `launchctl kickstart -k <service>` or your supervisor's restart) and confirm with:

  ```sh
  curl -sI https://api.flow.wixonic.fr/_matrix/client/versions
  echo | openssl s_client -connect api.flow.wixonic.fr:443 -servername api.flow.wixonic.fr 2>/dev/null | grep -E "Verify return code|NotAfter"
  ```

  Wire the restart into the Certbot deploy hook if renewals are unattended.

## Logs and health

- Logs go to stdout/stderr, written by `src/shared/logger.ts`.
- Errors include the Matrix error code and a human-readable message.
- A supervisord/`launchd` job should restart the process on exit and keep exactly one instance running.

Quick health checks:

```sh
curl -s http://localhost:3073/_matrix/client/versions
curl -s http://localhost:3073/.well-known/matrix/client
curl -s http://localhost:3073/.well-known/matrix/server
curl -s http://localhost:3073/_matrix/key/v2/server
curl -s http://localhost:3073/_matrix/client/v3/login
curl -s http://127.0.0.1:3074/internal/health
curl -s http://127.0.0.1:3075/.well-known/openid-configuration
```

Expected: valid JSON, HTTP 200, `m.homeserver.base_url` pointing at the right origin, and a signed key response whose `server_name` matches the configured server name. When the internal API is enabled, the health response contains `ok` and `killSwitch`. When FLow ID is mounted, the OIDC discovery response should contain its issuer and endpoints.

In production, the same checks against the public origin (also verify the advertised room versions):

```sh
curl -s https://flow.wixonic.fr/.well-known/matrix/client
curl -s https://api.flow.wixonic.fr/_matrix/client/versions
curl -s https://api.flow.wixonic.fr/_matrix/client/v3/capabilities
curl -s https://api.flow.wixonic.fr/_matrix/key/v2/server
curl -s https://api.flow.wixonic.fr/.well-known/openid-configuration
```

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Element cannot find the homeserver | `.well-known` not proxied, or Firebase fronts the apex without proxying it | Serve `/.well-known/matrix/client` from `Server`, or reproduce the file at the apex |
| Element says `M_BAD_JSON` on registration | Old server build that validated fields before UIA | Update; the flow-discovery POST must return `401` with `flows` |
| Login works, sync never returns | Process blocked, WAL lock, or a long transaction | Check logs, ensure one writer, restart |
| Media previews missing | ImageMagick not installed or policy rejected the file | Install `magick`, check its logs |
| `spawn magick ENOENT` / `spawn ffmpeg ENOENT` in the logs | The supervised process does not see the binary (minimal `launchd` `PATH`) | Set `media.imagemagick.binary` / `media.ffmpeg.binary` to absolute paths in `src/homeserver/config.ts`, then restart |
| Remote server rejects events with `BadSignatureError` | Events created before the redacted-signing fix still carry the old signature in the DB, and outbox retries resend it | Run the re-signing script ([Re-signing local events](#re-signing-local-events-after-the-signature-fix)), then re-test |
| Remote server logs `Too many concurrent transactions` | Old build sending parallel transactions to one destination | Update; outbound transactions are now serialised per destination server |
| TLS errors right after a certificate renewal | Certbot renewed the files but `Server` still serves the certificate loaded at startup | Restart `Server` after renewal (see [TLS certificate renewal](#tls-certificate-renewal)) |
| `chown: command not found` in the Certbot cron log | Cron `PATH` is missing `/usr/sbin:/sbin` | Add both to the `PATH` in `renew.sh` |
| `404` on remote media or profiles | The remote server is unreachable, the room has no remote member, or federation is disabled | Check `federation.enabled`, the remote `/.well-known/matrix/server`, and the logs |
| Remote join fails with `M_FORBIDDEN` | The room is invite-only, restricted, or the remote server rejected the signature | Invite the user first; check server clocks and key responses |
| Random `M_LIMIT_EXCEEDED` | Rate limiting | Tune `rateLimiting.*` or disable `trustClientAddressHeader` |
| Startup refuses with a migration checksum error | An applied migration changed | See [Migration checksum mismatch](#migration-checksum-mismatch) |

## Security checklist

- [ ] TLS certificate covers `api.flow.wixonic.fr`, the SAN list matches the hosts `Server` terminates, and `Server` is restarted after every renewal.
- [ ] DNS routes the API and both static-site domains to their intended servers, and Matrix `.well-known` discovery is served at the apex.
- [ ] No administrative endpoint is publicly reachable. The internal API must remain bound to `127.0.0.1` and require `internal.secret`.
- [ ] Backups of all SQLite databases and `src/secrets.json` are encrypted at rest. The homeserver backup includes `server_keys`, so a restored server keeps its federation identity.
- [ ] Federation is either enabled deliberately with a valid certificate, or disabled.
- [ ] Rate limiting is on and the client IP header is trustworthy.
- [ ] Logs never contain access tokens or passwords.
- [ ] Disk usage is monitored (media growth, WAL size).

## Not covered yet

- Full federation parity (spec-exact state resolution v2 — a custom resolver exists — knock-restricted joins, richer cross-server device-list gossip). Sliding Sync is implemented in both its stable v4 and historical native unstable forms, sharing one engine.
- Discord bridge gaps: reactions, threads, Matrix-to-Discord redactions, automatic backfill, durable Discord-to-Matrix delivery, account migration, general provisioning, and persistent audit.
- TURN server.
- Push gateway.
- Metrics and alerting.
- Log rotation.
- High availability.
