# Operations

How to run, configure, back up, and debug FLow Core on a single machine.

## Requirements

| Item | Detail |
|---|---|
| Node.js | **26.13.1 or newer** (uses `node:sqlite` and `import.meta.dirname`) |
| ImageMagick | Version 7, binary `magick`. Without it, media upload still works but image thumbnails, re-encoding, and EXIF stripping are skipped |
| ffmpeg | Binary `ffmpeg` in `PATH` (the Homebrew `ffmpeg-full` formula is keg-only: prepend `/opt/homebrew/opt/ffmpeg-full/bin` to `PATH` or it will not be found). Without it, video thumbnails are skipped |
| Network | One machine, one TLS terminator (`Server`), SQLite on local disk |
| DNS | `flow.wixonic.fr` and `api.flow.wixonic.fr` (wildcard certificate) |

No Docker, no Python, no external proxy, no Postgres.

## Development

```sh
cd src
npm install
npm run dev:homeserver
```

This starts the surrounding `Server` process in development mode:

| Port | Purpose |
|---|---|
| `3073` | Matrix homeserver, `/.well-known/matrix/client`, and `/.well-known/matrix/server` (`http://localhost:3073`) |
| `1200` | `Server` host router |

In production the same process listens on `443` with the wildcard certificate and routes by `Host` header:

- `api.flow.wixonic.fr` → homeserver (`/_matrix/*`)
- `flow.wixonic.fr` → website, client, and `.well-known`

To connect a client:

1. In Element, open **Edit homeserver**.
2. Set `http://localhost:3073` (development) or `https://api.flow.wixonic.fr` (production).
3. Create an account or log in.

## Configuration

All homeserver settings live in `src/homeserver/config.ts` as a frozen TypeScript object. There is no environment file and no database of settings. Change the file, then restart.

Settings you are likely to change:

```ts
server: { name: "flow.wixonic.fr" },

registration: {
  enabled: true,
  sessionLifetimeMilliseconds: 10 * 60_000
},

storage: {
  directory: "storage",
  databaseFileName: "flow.sqlite"
},

federation: {
  enabled: true,
  port: 8448,
  insecureHosts: ["localhost", "127.0.0.1", "::1"],
  blockedServers: []
},

presence: {
  enabled: true,
  federate: true
},

rateLimiting: {
  enabled: true,
  trustClientAddressHeader: true
}
```

Two environment variables override the frozen config without editing the file:

| Variable | Effect |
|---|---|
| `FLOW_SERVER_NAME` | Server name in identifiers and signatures. Defaults to `flow.wixonic.fr` |
| `FLOW_STORAGE_DIRECTORY` | Storage directory, relative to the repository root. Defaults to `storage` |

What the main settings do:

| Setting | Effect |
|---|---|
| `server.name` | Server name in all identifiers. Changing it after accounts exist is a migration, not a config edit |
| `server.versions` | Value returned by `/versions`. Add a version only when its endpoints exist |
| `registration.enabled` | `false` closes `POST /register`. Create users with the script below |
| `registration.sessionLifetimeMilliseconds` | How long a UIA session stays valid |
| `storage.directory` | Resolved relative to the repository root, not the current directory |
| `federation.enabled` | Turns the Server-Server API, outbox worker, and remote media proxy on or off |
| `federation.port` | Fallback federation port when no `/.well-known/matrix/server` is available |
| `federation.insecureHosts` | Hosts allowed to use plain HTTP. Keep this to loopback hosts |
| `federation.blockedServers` | Servers ignored in both directions. `*` blocks all remote servers |
| `presence.enabled` | Enables local presence storage and `/sync` events |
| `presence.federate` | Sends presence to servers sharing a room |
| `media.*` | Upload size, image limits, ImageMagick policy, ffmpeg binary, retention and orphan-cleanup intervals/ages |
| `rateLimiting.trustClientAddressHeader` | Trust `x-client-ip`. Disable it if `Server` does not sanitise the header |

The homeserver holds one secret: the Ed25519 federation signing key generated at first start and stored in `server_keys`. It is covered by the SQLite backup. There are no Discord credentials yet.

## Creating a user without registration

```sh
cd src/homeserver
node scripts/create-user.ts alice --password 'a long password' --display-name 'Alice' --kind human
```

- `--kind` is `human` (default) or `bot`.
- Ghosts (`@_discord_*`) are created only by the bridge, never by this script.
- The script validates the localpart and password with the same rules as the HTTP API.
- `--password` is required.

## Storage layout

```text
FLow/
├── storage/
│   ├── flow.sqlite      # metadata, events, keys, tokens
│   ├── flow.sqlite-wal  # WAL
│   └── media/           # blobs, never inside SQLite
└── src/homeserver/
```

- SQLite runs in WAL mode with foreign keys enabled and a 5 s busy timeout.
- The path is resolved from the repository root (`src/homeserver/lib/database.ts` → `path.resolve(import.meta.dirname, "../../..", …)`).
- Media is content-addressed on disk and referenced from the `media` table.

## Backups

SQLite in WAL mode must not be copied with `cp` while the server is running.

Preferred:

```sh
sqlite3 storage/flow.sqlite ".backup '/path/backup/flow-$(date +%F-%H%M).sqlite'"
```

That produces a consistent snapshot without stopping the server. Then copy `storage/media/` (media blobs are immutable, so a plain copy is safe).

Schedule an hourly backup, and keep at least 24 hourly and 7 daily copies.

To restore:

1. Stop the server.
2. Replace `storage/flow.sqlite` with the backup.
3. Restore `storage/media/`.
4. Start the server and check `/versions` and `/sync`.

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
```

Expected: valid JSON, HTTP 200, `m.homeserver.base_url` pointing at the right origin, and a signed key response whose `server_name` matches the configured server name.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Element cannot find the homeserver | `.well-known` not proxied, or Firebase fronts the apex without proxying it | Serve `/.well-known/matrix/client` from `Server`, or reproduce the file at the apex |
| Element says `M_BAD_JSON` on registration | Old server build that validated fields before UIA | Update; the flow-discovery POST must return `401` with `flows` |
| Login works, sync never returns | Process blocked, WAL lock, or a long transaction | Check logs, ensure one writer, restart |
| Media previews missing | ImageMagick not installed or policy rejected the file | Install `magick`, check its logs |
| `404` on remote media or profiles | The remote server is unreachable, the room has no remote member, or federation is disabled | Check `federation.enabled`, the remote `/.well-known/matrix/server`, and the logs |
| Remote join fails with `M_FORBIDDEN` | The room is invite-only, restricted, or the remote server rejected the signature | Invite the user first; check server clocks and key responses |
| Random `M_LIMIT_EXCEEDED` | Rate limiting | Tune `rateLimiting.*` or disable `trustClientAddressHeader` |
| Startup refuses with a migration checksum error | An applied migration changed | See [Migration checksum mismatch](#migration-checksum-mismatch) |

## Security checklist

- [ ] TLS certificate covers `api.flow.wixonic.fr`.
- [ ] `flow.wixonic.fr` and `api.flow.wixonic.fr` resolve to the same machine, or the apex proxies both.
- [ ] No administrative endpoint is publicly reachable. There are none today; keep it that way, or bind the future internal API to `127.0.0.1`.
- [ ] Backups are encrypted at rest. They include `server_keys`, so a restored server keeps its federation identity.
- [ ] Federation is either enabled deliberately with a valid certificate, or disabled.
- [ ] Rate limiting is on and the client IP header is trustworthy.
- [ ] Logs never contain access tokens or passwords.
- [ ] Disk usage is monitored (media growth, WAL size).

## Not covered yet

- Full federation parity (state resolution v2, knock-restricted joins, richer cross-server device-list gossip).
- Internal API for the bridge (HMAC, `127.0.0.1` binding).
- TURN server.
- Push gateway.
- Metrics and alerting.
- Log rotation.
- High availability.
