# API Reference

This page lists implemented FLow Core endpoints, grouped by domain. The source of truth is the route table in `src/homeserver/components/server.ts`; when this document and the code disagree, the code is authoritative.

Paths use `:parameter` notation for URI segments. All Client-Server endpoints live under `https://api.flow.wixonic.fr` (or `http://localhost:3073` in development).

## Meta and discovery

```text
GET /.well-known/matrix/client    handled by src/modules/well-known.ts
GET /.well-known/matrix/server    handled by src/modules/well-known-server.ts
GET /_matrix/client/versions
GET /_matrix/client/v3/capabilities
GET /_flow/v1/info                         (public FLow feature marker)
GET /_matrix/client/v3/pushrules
GET /_matrix/key/v2/server        also served as GET /_matrix/key/v2/server/:keyIdentifier
```

`/pushrules` returns a well-formed empty rule set. `/capabilities` reports room versions `6` through `12` (`10` default).

## Authentication and account

```text
GET  /_matrix/client/v3/login
POST /_matrix/client/v3/login
GET  /_matrix/client/v3/register
GET  /_matrix/client/v3/register/available
POST /_matrix/client/v3/register
GET  /_matrix/client/v3/account/whoami
POST /_matrix/client/v3/user/:userIdentifier/openid/request_token
POST /_matrix/client/v3/account/password
POST /_matrix/client/v3/account/deactivate
POST /_matrix/client/v3/logout
POST /_matrix/client/v3/logout/all
GET  /_matrix/client/v3/account/3pid
GET  /_matrix/client/v3/thirdparty/protocols
GET  /_matrix/client/v3/voip/turnServer
```

`/account/3pid` returns an empty list, `/thirdparty/protocols` returns `{}`, and `/voip/turnServer` returns `{}`. Registration (`GET`/`POST /register`, `GET /register/available`) is closed by default in production and enabled by `CLIENT=dev`; change `registration.enabled` in `src/homeserver/config.ts` to open it in production. When closed, `GET /register` and `register/available` return `403 M_FORBIDDEN`.

## Devices, filters, and presence

`POST /delete_devices` revokes the listed devices after `m.login.password` UIA; unknown device IDs are ignored. Per spec, `POST /logout` deletes the current device (and its device keys), `POST /logout/all` deletes every device, and `POST /account/password` deletes the other devices unless `logout_devices: false` is sent.

```text
GET    /_matrix/client/v3/devices
POST   /_matrix/client/v3/delete_devices
GET    /_matrix/client/v3/devices/:deviceIdentifier
PUT    /_matrix/client/v3/devices/:deviceIdentifier
DELETE /_matrix/client/v3/devices/:deviceIdentifier
POST   /_matrix/client/v3/user/:userIdentifier/filter
GET    /_matrix/client/v3/user/:userIdentifier/filter/:filterIdentifier
GET    /_matrix/client/v3/presence/:userIdentifier/status
PUT    /_matrix/client/v3/presence/:userIdentifier/status
```

## Profiles and account data

```text
GET /_matrix/client/v3/profile/:userIdentifier
GET /_matrix/client/v3/profile/:userIdentifier/displayname
PUT /_matrix/client/v3/profile/:userIdentifier/displayname
GET /_matrix/client/v3/profile/:userIdentifier/avatar_url
PUT /_matrix/client/v3/profile/:userIdentifier/avatar_url
GET /_matrix/client/v3/user/:userIdentifier/account_data/:type
PUT /_matrix/client/v3/user/:userIdentifier/account_data/:type
```

## Sync

```text
GET  /_matrix/client/v3/sync
GET  /_matrix/client/v3/joined_rooms
POST /_matrix/client/v4/sync
POST /_matrix/client/unstable/org.matrix.simplified_msc3575/sync
```

Simplified Sliding Sync (MSC4186) is served in both shapes, sharing one engine: the stable `POST /_matrix/client/v4/sync` (advertised as `org.matrix.simplified_msc3575.stable`) and the historical native endpoint used by currently published Element X builds, `POST /_matrix/client/unstable/org.matrix.simplified_msc3575/sync` (advertised as `org.matrix.simplified_msc3575`). The two shapes are translated into each other at the edge and are not wire-compatible; connections on the same `conn_id` are namespaced per shape. The stable shape supports lists (ranges and the `is_dm`, `spaces`, `is_encrypted`, `is_invited`, `room_types`/`not_room_types`, `tags`/`not_tags` filters), room subscriptions, `required_state` (include/exclude/lazy members), long polling via the body's `timeout` and `set_presence`, and the stable extensions `to_device`, `e2ee`, `account_data`, `receipts`, and `typing` (unprefixed keys; the `org.matrix.msc45xx.*` aliases are also accepted and echoed back). The unstable shape takes `pos`/`timeout`/`set_presence` as query parameters, `ranges`, required-state `[type, state_key]` pairs with `*` wildcards and the `$LAZY` member marker, `is_invite`, and Synapse-shaped extensions (to-device under `events`, typing/receipts as full ephemeral events, `"*"` in an extension's `rooms` meaning all subscriptions). Unknown `pos` tokens (including tokens issued to another user or device) return `400 M_UNKNOWN_POS`; a `pos` may also be used as `from`/`to` in `/rooms/{id}/messages` and `/relations`.

## Rooms

```text
POST   /_matrix/client/v3/createRoom
GET    /_matrix/client/v3/directory/room/:roomAlias
PUT    /_matrix/client/v3/directory/room/:roomAlias
DELETE /_matrix/client/v3/directory/room/:roomAlias
GET    /_matrix/client/v3/directory/list/room/:roomIdentifier
PUT    /_matrix/client/v3/directory/list/room/:roomIdentifier
GET    /_matrix/client/v3/publicRooms
POST   /_matrix/client/v3/publicRooms
GET    /_matrix/client/v3/rooms/:roomIdentifier/aliases
GET    /_matrix/client/v1/rooms/:roomIdentifier/hierarchy
GET    /_matrix/client/v3/rooms/:roomIdentifier/state
GET    /_matrix/client/v3/rooms/:roomIdentifier/state/:eventType
GET    /_matrix/client/v3/rooms/:roomIdentifier/state/:eventType/:stateKey
PUT    /_matrix/client/v3/rooms/:roomIdentifier/state/:eventType
PUT    /_matrix/client/v3/rooms/:roomIdentifier/state/:eventType/:stateKey
GET    /_matrix/client/v3/rooms/:roomIdentifier/members
GET    /_matrix/client/v3/rooms/:roomIdentifier/joined_members
POST   /_matrix/client/v3/join/:roomIdentifierOrAlias
POST   /_matrix/client/v3/rooms/:roomIdentifier/join
POST   /_matrix/client/v3/rooms/:roomIdentifier/leave
POST   /_matrix/client/v3/rooms/:roomIdentifier/forget
POST   /_matrix/client/v3/rooms/:roomIdentifier/invite
POST   /_matrix/client/v3/rooms/:roomIdentifier/kick
POST   /_matrix/client/v3/rooms/:roomIdentifier/ban
POST   /_matrix/client/v3/rooms/:roomIdentifier/unban
```

Notes:

- `createRoom` accepts `room_version` `6`–`12` (default `10`); other values return `403 M_FORBIDDEN`.
- `GET /directory/list/room/:roomIdentifier` is public and returns `{ "visibility": "public" | "private" }` (`404` for unknown rooms); `PUT` requires authentication and room-admin permission (creator or the `m.room.canonical_alias` power level) and sets that visibility (`visibility` defaults to `public`). Only rooms whose directory visibility is `public` appear in `/publicRooms`; `createRoom`'s `visibility` parameter sets it initially.
- `GET /publicRooms` is public; `POST /publicRooms` requires authentication and accepts `filter.generic_search_term` for local filtering. Both proxy to `GET`/`POST /_matrix/federation/v1/publicRooms` when `?server=` names a remote server.
- `GET /rooms/:roomIdentifier/aliases` requires membership and returns `{ "aliases": [...] }` for the local aliases of the room.
- Both join endpoints accept repeated `?server_name=` via servers for remote rooms. `/join/:roomIdentifierOrAlias` can bootstrap an unknown remote room, including an opaque v12 ID without a server part; `/rooms/:roomIdentifier/join` requires an already known room.

## Messages, relations, and ephemeral events

```text
PUT  /_matrix/client/v3/rooms/:roomIdentifier/send/:eventType/:transactionIdentifier
PUT  /_matrix/client/v3/rooms/:roomIdentifier/redact/:eventIdentifier/:transactionIdentifier
GET  /_matrix/client/v3/rooms/:roomIdentifier/messages
GET  /_matrix/client/v3/rooms/:roomIdentifier/context/:eventIdentifier
GET  /_matrix/client/v3/rooms/:roomIdentifier/event/:eventIdentifier
GET  /_matrix/client/v3/rooms/:roomIdentifier/relations/:eventIdentifier
GET  /_matrix/client/v3/rooms/:roomIdentifier/relations/:eventIdentifier/:relationType
GET  /_matrix/client/v3/rooms/:roomIdentifier/relations/:eventIdentifier/:relationType/:eventType
PUT  /_matrix/client/v3/rooms/:roomIdentifier/typing/:userIdentifier
POST /_matrix/client/v3/rooms/:roomIdentifier/receipt/:receiptType/:eventIdentifier
POST /_matrix/client/v3/rooms/:roomIdentifier/read_markers
```

Transactions are idempotent per user and device: repeating a transaction returns the original event ID.

## Tags, room account data, user directory

```text
GET    /_matrix/client/v3/user/:userIdentifier/rooms/:roomIdentifier/tags
PUT    /_matrix/client/v3/user/:userIdentifier/rooms/:roomIdentifier/tags/:tag
DELETE /_matrix/client/v3/user/:userIdentifier/rooms/:roomIdentifier/tags/:tag
GET    /_matrix/client/v3/user/:userIdentifier/rooms/:roomIdentifier/account_data/:type
PUT    /_matrix/client/v3/user/:userIdentifier/rooms/:roomIdentifier/account_data/:type
POST   /_matrix/client/v3/user_directory/search
```

## Media

```text
POST /_matrix/media/v3/upload
GET  /_matrix/media/v3/config
GET  /_matrix/media/v3/download/:serverName/:mediaIdentifier
GET  /_matrix/media/v3/download/:serverName/:mediaIdentifier/:fileName
GET  /_matrix/media/v3/thumbnail/:serverName/:mediaIdentifier
GET  /_matrix/media/v3/preview_url
GET  /_matrix/client/v1/media/config
GET  /_matrix/client/v1/media/download/:serverName/:mediaIdentifier
GET  /_matrix/client/v1/media/download/:serverName/:mediaIdentifier/:fileName
GET  /_matrix/client/v1/media/thumbnail/:serverName/:mediaIdentifier
GET  /_matrix/client/v1/media/preview_url
```

Media `config` endpoints require authentication; the legacy `/_matrix/media/v3/download` and `/thumbnail` routes remain accessible without a token for compatibility, while `/_matrix/client/v1/media/*` requires it. Thumbnails require `width` and `height` query parameters and accept `method=scale|crop`.

## End-to-end encryption

```text
POST /_matrix/client/v3/keys/upload
POST /_matrix/client/v3/keys/query
POST /_matrix/client/v3/keys/claim
PUT  /_matrix/client/v3/sendToDevice/:eventType/:transactionIdentifier
POST /_matrix/client/v3/keys/device_signing/upload
POST /_matrix/client/v3/keys/signatures/upload    returns { failures }
GET  /_matrix/client/v3/room_keys/version
POST /_matrix/client/v3/room_keys/version
GET  /_matrix/client/v3/room_keys/version/:version
PUT  /_matrix/client/v3/room_keys/version/:version
DEL  /_matrix/client/v3/room_keys/version/:version
GET  /_matrix/client/v3/room_keys/keys
PUT  /_matrix/client/v3/room_keys/keys
DEL  /_matrix/client/v3/room_keys/keys
GET  /_matrix/client/v3/room_keys/keys/:roomIdentifier
PUT  /_matrix/client/v3/room_keys/keys/:roomIdentifier
DEL  /_matrix/client/v3/room_keys/keys/:roomIdentifier
GET  /_matrix/client/v3/room_keys/keys/:roomIdentifier/:sessionIdentifier
PUT  /_matrix/client/v3/room_keys/keys/:roomIdentifier/:sessionIdentifier
DEL  /_matrix/client/v3/room_keys/keys/:roomIdentifier/:sessionIdentifier
```

## QR-code login (MSC4108) and OAuth

```text
GET  /.well-known/oauth-authorization-server                  (public)
GET  /.well-known/openid-configuration                        (public)
GET  /_matrix/client/v1/auth_metadata                          (public)
POST /_matrix/client/v1/oauth2/register                        (public, dynamic client registration)
POST /_matrix/client/v1/oauth2/device_authorization            (public, form-encoded)
POST /_matrix/client/v1/oauth2/token                           (public, form-encoded: device_authorization_grant / refresh_token / authorization_code grants; `device_code` is a parameter)
POST /_matrix/client/v1/oauth2/revoke                          (public, form-encoded)
GET  /_matrix/client/v1/oauth2/clients/:clientId               (public; returns { client_id, client_name } for the web consent page)
GET  /_matrix/client/v1/oauth2/device_authorization/info       (authenticated; ?user_code=…, pending grants only, returns the requesting client)
POST /_matrix/client/v1/oauth2/device_authorization/approve    (authenticated; called by the web consent page)
POST /_matrix/client/v1/oauth2/device_authorization/deny       (authenticated; called by the web consent page)
POST /_matrix/client/v1/oauth2/authorize                       (authenticated; called by the web consent page, returns { code, redirect_uri }; honours `response_mode` `query`/`fragment`)
POST /_matrix/client/unstable/org.matrix.msc4108/rendezvous    (public, text/plain payload; returns JSON with `url`)
PUT  /_matrix/client/unstable/org.matrix.msc4108/rendezvous/:channelIdentifier   (public, If-Match)
GET  /_matrix/client/unstable/org.matrix.msc4108/rendezvous/:channelIdentifier   (public, text/plain; If-None-Match)
DEL  /_matrix/client/unstable/org.matrix.msc4108/rendezvous/:channelIdentifier   (public)
```

The `authorization_endpoint` and `verification_uri` in the metadata point to the web interface (`client.webOrigin` in `src/config.ts`, default `https://flow.wixonic.fr`): `/oauth/authorize/` and `/qr-login/?user_code=…`. The `issuer` and the token/registration/device-authorization/revocation endpoints point at the API host instead (`oauth.apiBaseUrl` in `src/homeserver/config.ts`). Core metadata is also available at `/.well-known/oauth-authorization-server`. When FLow ID shares that host, its explicit `/.well-known/openid-configuration` route takes precedence over the Core route with the same path; clients requiring Core metadata at that exact URL need separate issuers or hosts. The core serves no HTML; consent is collected by the web app and reported through the authenticated approve/deny/authorize endpoints. Advertised `unstable_features` include `org.matrix.msc4108`.

## FLow ID (`src/id/`, `src/modules/id.ts`)

FLow ID's API, OIDC provider and OAuth callbacks are mounted on `api.flow.wixonic.fr` (development `127.0.0.1:3075`). Its separate static website uses `id.flow.wixonic.fr` (development `127.0.0.1:2014`).

```text
GET  /.well-known/openid-configuration
GET  /oauth2/jwks
POST /oauth2/register
GET  /oauth2/authorize
POST /oauth2/token
GET  /oauth2/userinfo
POST /oauth2/revoke

POST /api/v1/accounts                          { handle?, email, password }
POST /api/v1/emails/verify                     { token }
POST /api/v1/emails/resend                     { email }
POST /api/v1/emails/change/verify              { token }
POST /api/v1/passwords/forgot                  { email }
POST /api/v1/passwords/reset                   { token, password }
GET  /api/v1/handles/:handle                   availability check
POST /api/v1/handles/claim                     { token, handle }
POST /api/v1/sessions                          { email, password }
DELETE /api/v1/sessions/current
GET  /api/v1/me
GET  /api/v1/me/overview                       account, identities, sessions, Matrix accounts, CSRF token
PATCH /api/v1/me/profile                       { displayName?, bio?, publicEnabled? }
POST /api/v1/me/password                       { currentPassword?, password }
POST /api/v1/me/email                          { email }
DELETE /api/v1/me/identities/:provider
GET  /api/v1/me/sessions
DELETE /api/v1/me/sessions/:sessionId
DELETE /api/v1/me/sessions                     sign out everywhere
POST /api/v1/me/matrix-accounts                { homeserver, userId, openidToken }
DELETE /api/v1/me/matrix-accounts              { homeserver, userId }
GET  /api/v1/oauth/:provider/start             GET redirect or POST JSON; provider = discord | github
GET  /api/v1/oauth/:provider/callback
GET  /api/v1/oauth/pending
POST /api/v1/oauth/complete                    { handle, token? }
GET  /api/public/users/:handle                 explicit public projection; hidden states share the same 404
```

OAuth provider credentials are configured under `id.oauth` in `src/secrets.json`; SMTP connection settings are in `src/id/config.ts` and optional SMTP credentials are under `id.smtp` in the secrets file. See [Operations](operations.md#flow-id). External Matrix account linking verifies the supplied short-lived OpenID token directly against the homeserver's federation `openid/userinfo` endpoint and never stores Matrix access tokens. The loopback internal API exposes `POST /internal/id/users` for deterministic local `@handle:flow.wixonic.fr` provisioning. The homeserver exposes `POST /_matrix/client/v3/user/:userIdentifier/openid/request_token` for an authenticated user's own short-lived token and `GET /_matrix/federation/v1/openid/userinfo` for bearer-token userinfo.

## Moderation (FLow)

```text
POST /_matrix/client/v3/rooms/:roomIdentifier/report/:eventIdentifier
GET  /_flow/v1/rooms/:roomIdentifier/moderation
GET  /_flow/v1/rooms/:roomIdentifier/moderation/dossiers?status=open|resolved|dismissed
GET  /_flow/v1/rooms/:roomIdentifier/moderation/dossiers/:dossierIdentifier
POST /_flow/v1/rooms/:roomIdentifier/moderation/dossiers/:dossierIdentifier/resolve
POST /_flow/v1/rooms/:roomIdentifier/moderation/dossiers/:dossierIdentifier/dismiss
POST /_flow/v1/rooms/:roomIdentifier/moderation/dossiers/:dossierIdentifier/reopen
POST /_flow/v1/rooms/:roomIdentifier/moderation/dossiers/:dossierIdentifier/notes
GET  /_flow/v1/spaces/:spaceIdentifier/moderation
GET  /_flow/v1/spaces/:spaceIdentifier/moderation/dossiers?status=open|resolved|dismissed
```

Reports are private: they never add a timeline event and are never federated. They are grouped into a dossier per `(room, reported event sender)`; the reporter is visible to moderators of that room. The reporting body accepts `{ reason?: string, note?: string }`.

Reporting requires joined room membership. Room queue operations require joined membership plus at least one of `redact`, `kick` or `ban`. The endpoints expose counts, dossiers (summary/detail), internal notes and local activity. `resolve` accepts `{ action: "redact" | "kick" | "ban", reason?: string }`, performs the corresponding standard Matrix action under the moderator's identity and records the emitted event IDs on the dossier; a new report reopens a resolved or dismissed dossier. `dismiss` and `reopen` close/open a dossier without a Matrix action. Space endpoints require joined space membership and aggregate only direct non-space child rooms where the requester is joined and can moderate; hidden children are omitted, so a member without child-room moderation power may receive an empty overview. The web client renders this data as the moderation workspace.

## Federation (inbound)

```text
GET  /_matrix/federation/v1/version
GET  /_matrix/key/v2/server
GET  /_matrix/key/v2/server/:keyIdentifier
POST /_matrix/key/v2/query
GET  /_matrix/federation/v1/query/directory
GET  /_matrix/federation/v1/query/profile
GET  /_matrix/federation/v1/openid/userinfo                    (public OpenID proof exchange)
GET  /_matrix/federation/v1/publicRooms
POST /_matrix/federation/v1/publicRooms
PUT  /_matrix/federation/v1/send/:transactionIdentifier
GET  /_matrix/federation/v1/state/:roomIdentifier
GET  /_matrix/federation/v1/state_ids/:roomIdentifier
GET  /_matrix/federation/v1/event/:eventIdentifier
GET  /_matrix/federation/v1/backfill/:roomIdentifier
POST /_matrix/federation/v1/get_missing_events/:roomIdentifier
GET  /_matrix/federation/v1/make_join/:roomIdentifier/:userIdentifier
PUT  /_matrix/federation/v2/send_join/:roomIdentifier/:eventIdentifier
PUT  /_matrix/federation/v2/invite/:roomIdentifier/:eventIdentifier
POST /_matrix/federation/v1/user/keys/query
POST /_matrix/federation/v1/user/keys/claim
GET  /_matrix/federation/v1/user/devices/:userIdentifier
GET  /_matrix/federation/v1/hierarchy/:roomIdentifier
GET  /_matrix/federation/unstable/org.matrix.msc2946/hierarchy/:roomIdentifier
GET  /_matrix/federation/v1/media/download/:mediaIdentifier
GET  /_matrix/federation/v1/media/download/:mediaIdentifier/:fileName
GET  /_matrix/federation/v1/media/thumbnail/:mediaIdentifier
```

All federation endpoints above require a valid `X-Matrix` signature except `GET /_matrix/federation/v1/version`, `GET /_matrix/federation/v1/openid/userinfo` (authenticated by the short-lived OpenID token) and the `/_matrix/key/v2/*` endpoints. `GET`/`POST /_matrix/federation/v1/publicRooms` are authenticated and back the client-side `?server=` proxy; `PUT /_matrix/federation/v1/send/...` accepts PDUs across room versions `6`–`12`, including v12 `m.room.create` events without `room_id`; other v12 PDUs require it.
