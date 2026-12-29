# Wire protocol for Artideck 2.3.18

This describes the contract exercised against a loopback HTTP and WebSocket recorder and then against this Worker. The clients were the installed macOS CLI and its matching daemon. All example IDs and credentials are placeholders. Accepted replies below are the shapes this implementation supplies. No hosted service traffic or production responses were used.

## Identity and startup

The hub sends `Authorization: Bearer <token>`, `X-Ryugi-Version: 2.3.18` and `X-Ryugi-Package: artideck`. CLI reads also sent `X-Ryugi-Plugins`. JSON writes use `application/json`. A token supplied to `publish --login --with-token` goes to `GET /api/me` as a bearer credential. The login output used the top-level `login` field. A 200 response here means authenticated. `POST /api/logout` signs out. The static secret remains valid until rotated.

| Method and path | Observed request and supported response |
| --- | --- |
| GET /api/me | Returns `{id,login,plan}`. |
| GET /api/billing | Returns `{plan:"free"}`. No billing integration. |
| PUT /api/hub-keys | Registers `{hostId,publicKey}`. |
| GET /api/hub-keys | Returns `{keys:[{hostId,publicKey}]}`. |
| GET /api/inbox?display=1, /api/offline/pending, /api/continue-queue | Background polls receive empty collections. The personal server has no offline queue or inbox service. |
| GET /api/spaces | The daemon resolves a team slug to its ID. |
| POST /api/projects/transfer | `{project,space}` moves matching personal rows to an existing space. Returns `{moved}`. |

The dashboard exchanges a token at `POST /api/login` for an opaque HttpOnly cookie. The Swift app flow uses `GET /auth/app?state=…&challenge=…`, a redirect to the fixed same-origin `/auth/app/callback?state=…&code=…`, then `POST /auth/app/token` with `{code,verifier}` for `{login,token}`. The code is single-use and valid for two minutes. These endpoints follow the public Swift sources. The CLI probe used token login only.

## Reservation, publication and administration

All routes here require owner access. A space can accompany the request as `?space=<id>`. The browser-facing URL is `<origin>/a/<id>`. Swift accepts 21 URL-safe word characters (including hyphen) or 32 lowercase hexadecimal digits.

1. `POST /api/artifacts` carries `{type,visibility,project,slug,purpose,disciplines,id}` and optionally `space` and `live:true`. A signed-in start can reserve a private live address before there are any files. Return a flat object with the same ID, absolute URL and visibility. An unpublished reservation has `version:null`. The hub also sends `POST /api/artifacts/:id/seen` with `{title,edited:true}`.
2. `POST /api/artifacts/:id/versions` proposes a snapshot. See the abbreviated example below. Subsequent requests may include `baseSourceHash`, `visibility`, `onProfile`, `expiresInDays` or `expiresAt:null`. The CLI converted an absolute --delete-after date into days. Preserving an omitted expiry matters. A document payload contains Lexical state and comments. A ref node points to its target via `to`.
3. Missing data requires **HTTP 409** with `{"code":"missing_blobs","error":"Missing blobs","missing":["<sha256>"]}`. The probe confirmed that a 200 with missing hashes skipped upload and 400/422 stopped the publish.
4. The hub sends raw bytes as `application/octet-stream` to `PUT /api/artifacts/:id/blobs/:hash` for each missing digest and repeats step 2. Only the complete manifest advances the version. The Worker returns a flat record with `id,url,version,visibility,onProfile,keyed,sourceHash,updatedAt`. A changed base can return 409 with `code:"publish_behind"`.
5. Both unpublish and delete use `DELETE /api/artifacts/:id`. The --confirm-public flag appends `?public=1`. Deletion removes the address and metadata, invalidating existing grants. The same local artifact can subsequently publish again.

```json
{
  "title": "Cloud trial",
  "payload": {
    "title": "Cloud trial",
    "state": { "root": { "type": "root", "children": [] } },
    "comments": { "version": 1, "threads": [] }
  },
  "files": [
    { "path": "doc.xml", "hash": "<64 lowercase hex digits>" },
    { "path": "properties.json", "hash": "<64 lowercase hex digits>" }
  ],
  "project": "project",
  "slug": "probe",
  "sourceHash": "<sha256>",
  "trigger": "manual",
  "purpose": "design",
  "disciplines": ["backend"],
  "visibility": "private"
}
```

`GET`, `PUT` and `DELETE /api/artifacts/:id/share-key` return `{shareKey:null}` or `{shareKey:{key,url,expiresAt}}`. The key link has `?key=…`. PUT accepts `expires` of `1d`, `7d`, `30d` or `never`. Rotation sends `regenerate:true`. A keyed artifact is private. The CLI's targeted list combines daemon publication state with this GET.

`GET /api/artifacts?semantic=1` expects `schema:"ryugi.cloud-list/v1"`, `artifacts` and optional `page:{total,nextCursor}`. This Worker uses a descending updatedAt and ascending ID cursor. The list supports type, visibility, project, module, space, limit and cursor. A changing library can change between requests. The Swift library uses `GET /api/account/artifacts?space=…` and reads the same array. Items have id, absolute url, type, title, project, updatedAt and nullable integer version. `GET /api/account/spaces` returns `spaces` with id, kind (personal or team), slug, name and plan.

## Read and download

- `GET /api/a/:id?semantic=1` must include `schema:"ryugi.cloud-read/v1"`, `snapshot` (a string, here `v<number>`), id, type, visibility, version, title, updatedAt and `files` as **path strings**. Without a snapshot the tested CLI failed to build its follow-up action. Unpublished semantic reads return HTTP 409 with `code:"artifact_unpublished"` and artifact metadata.
- --detail adds `detail=1`. --source added `detail=1&no-comments=1`. Document `content` is the actual LiteXML text. A comments object needs `threads`. --download adds `download=1`. It reads each file from `contentBase + encodedRelativePath` **without authorization**. A trailing slash on contentBase is required.
- Without semantic mode Swift expects type, optional title, updatedAt, visibility, Boolean owner and published, access, optional contentBase/liveContentBase, integer or null version and payload. The query accepts `key` and `page`. The hub includes `pages.json`, `pages/<page>.xml` and `pages/<page>.state.json` in a multipage manifest. The Worker selects the latter's state for the requested page and exposes the tree, order and current page in payload.
- The signed path is specific to this server. `GET /content/:id/:version/:until/:signature/<path>` checks HMAC-SHA-256 over ID, revocation epoch, version and expiry in milliseconds, then checks the exact file entry. Grants last up to 15 minutes, bounded by key expiry. Key rotation, revocation, visibility changes and deletion invalidate old grants. Public and key readers cannot request earlier private versions.
- `GET /api/a/:id/ref` returns status, type, title and optional verify tally. `GET /api/a/:id/comments` returns threads, signedIn, canComment and canRemove. Threads have id, anchor, status, statusAt and messages. Owner POST accepts `{op:"create",anchor,text}`, `{op:"reply",threadId,text}` and `{op:"answer",ask,choice,answer}` and returns an id. DELETE appends `/:threadId/:messageId` and tombstones a message. Snapshot comments and subsequent cloud messages are merged on read.
- The Swift client maps 401 to sign-in required, 403 to forbidden, 404 to not found and 410 to expired. Errors include a code and error text. See the [Swift client](../../ios/Packages/ArtideckKit/Sources/ArtideckKit/CloudClient.swift) and the [contract test](../tests/Contract.swift).

## WebSocket relay

The host opens `/api/relay/host?reject=close&park=<hostId>` or a space-qualified connection. Swift opens `/api/relay/a/:id?reject=close`. Both authenticate at upgrade. The optional personal relay keeps one routing table across the owner's hubs. Without RELAY the authenticated upgrade gets HTTP 503 and snapshots remain usable.

| Direction | Text frame |
| --- | --- |
| Host → relay | `{"t":"hello","version":"2.3.18","documentFormat":1,"ids":["<id>"],"local":{"hostId":"…","port":38488,"embed":true,"embedDocument":true}}` |
| Relay → host | `{"t":"watch","ids":["<id>"]}` replaces the set currently viewed. This enabled real daemon event delivery. |
| Relay → viewer | `{"t":"presence","online":true,"version":"2.3.18","documentFormat":1,"daemon":true,"machine":"<hostId>"}` |
| Viewer → relay | `{"t":"request","rid":1,"body":{"op":"meta"}}` |
| Relay → host | Same request with the server-assigned string `conn` and artifact `id`. |
| Host → relay | `{"t":"reply","conn":"…","rid":1,"body":{"ok":true,"data":{}}}` or a body with `ok:false,error`. |
| Relay → viewer | Reply matched by conn, with rid and body preserved. Offline requests get `{t:"error",rid,error:"offline"}`. |
| Host → relay → viewers | `{t:"event",id,body}` becomes `{t:"event",body}` only for that ID. |
| Either client → relay | Literal `ping` receives literal `pong`. |

A real host answered meta, state and a nested `{op:"comment",comment:{op:"create",blockId:"*",quote:"",text:"…"}}`. The captured events included doc-comments, doc-update, doc-status, change and cloud-publication. Host LAN announcements and terminal features are ignored. The Swift rejection code 4429 is reserved for capacity or subscription refusal. This deployment has no subscription gate.
