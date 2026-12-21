# API Reference

This page lists every endpoint FLow Core currently implements. The source of truth is the route table in `src/homeserver/components/server.ts`; this document mirrors it.

Paths use `:parameter` notation for URI segments. All Client-Server endpoints live under `https://api.flow.wixonic.fr` (or `http://localhost:3073` in development).

## Meta and discovery

```text
GET /.well-known/matrix/client    handled by src/modules/well-known.ts
GET /.well-known/matrix/server    handled by src/modules/well-known-server.ts
GET /_matrix/client/versions
GET /_matrix/client/v3/capabilities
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
POST /_matrix/client/v3/account/password
POST /_matrix/client/v3/account/deactivate
POST /_matrix/client/v3/logout
POST /_matrix/client/v3/logout/all
GET  /_matrix/client/v3/account/3pid
GET  /_matrix/client/v3/thirdparty/protocols
GET  /_matrix/client/v3/voip/turnServer
```

`/account/3pid` returns an empty list, `/thirdparty/protocols` returns `{}`, and `/voip/turnServer` returns `{}`. Registration (`GET`/`POST /register`, `GET /register/available`) is closed by default in production unless `FLOW_REGISTRATION_ENABLED=true` or `CLIENT=dev`; when closed, `GET /register` and `register/available` return `403 M_FORBIDDEN`.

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
- `POST /join/:roomIdentifierOrAlias` and `POST /rooms/:roomIdentifier/join` accept repeated `?server_name=` via servers for remote rooms, including opaque v12 room IDs without a server part.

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
GET  /_matrix/client/v1/auth_metadata                          (public)
POST /_matrix/client/v1/oauth2/register                        (public, dynamic client registration)
POST /_matrix/client/v1/oauth2/device_authorization            (public, form-encoded)
POST /_matrix/client/v1/oauth2/token                           (public, form-encoded: device_code / refresh_token / authorization_code grants)
POST /_matrix/client/v1/oauth2/revoke                          (public, form-encoded)
POST /_matrix/client/v1/oauth2/device_authorization/approve    (authenticated; called by the web consent page)
POST /_matrix/client/v1/oauth2/device_authorization/deny       (authenticated; called by the web consent page)
POST /_matrix/client/v1/oauth2/authorize                       (authenticated; called by the web consent page, returns { code, redirect_uri })
POST /_matrix/client/unstable/org.matrix.msc4108/rendezvous    (public, text/plain channel creation)
PUT  /_matrix/client/unstable/org.matrix.msc4108/rendezvous/:channelIdentifier   (public, If-Match)
GET  /_matrix/client/unstable/org.matrix.msc4108/rendezvous/:channelIdentifier   (public, If-None-Match)
DEL  /_matrix/client/unstable/org.matrix.msc4108/rendezvous/:channelIdentifier   (public)
```

The `authorization_endpoint` and `verification_uri` in the metadata point to the web interface (`FLOW_OAUTH_WEB_BASE_URL`, default `https://flow.wixonic.fr`): `/oauth/authorize/` and `/qr-login/?user_code=…`. The `issuer` and the token/registration/device-authorization/revocation endpoints point at the API host instead (`FLOW_OAUTH_API_BASE_URL`, default `https://api.<server_name>`), which also serves the same metadata at `/.well-known/oauth-authorization-server` and `/.well-known/openid-configuration`. The core serves no HTML; consent is collected by the web app and reported through the authenticated approve/deny/authorize endpoints. Advertised `unstable_features` include `org.matrix.msc4108`.

## Federation (inbound)

```text
GET  /_matrix/federation/v1/version
GET  /_matrix/key/v2/server
GET  /_matrix/key/v2/server/:keyIdentifier
POST /_matrix/key/v2/query
GET  /_matrix/federation/v1/query/directory
GET  /_matrix/federation/v1/query/profile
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

All federation endpoints above require a valid `X-Matrix` signature except `GET /_matrix/federation/v1/version` and the `/_matrix/key/v2/*` endpoints. `GET`/`POST /_matrix/federation/v1/publicRooms` are authenticated and back the client-side `?server=` proxy; `PUT /_matrix/federation/v1/send/...` accepts PDUs across room versions `6`–`12`, including v12 PDUs without `room_id`.