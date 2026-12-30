# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

**d.s. Stalker** (formerly RuLeaks.Следопыт; repo, packages and comments still use the old name) — a Russian-language HUMINT/OSINT web workbench: search through the RuLeaks API, dossiers on
persons/groups, and investigations (relationship graph, facts, hypotheses). Login is by a signed link from the site's
Telegram bot (dsStalker-bot); users and tokens live in the site DB and a valid token is full access. User-facing strings are written in Russian (the default
interface language) and translated to Ukrainian and English by dictionaries (see «Interface language» below); code comments are mostly Russian.
Design rationale lives in `ARCHITECTURE.md` (keep it in sync when an architectural decision changes).

Related projects (separate repos, read them when integrating):
- `D:\GoProjs\dsstalker-api-gate` — Go API gateway the search talks to (its `CLAUDE.md` documents the job model, throttle, error codes).
- `D:\PyProjs\dsStalker-bot` — the site's own Telegram bot (polling, Python), works on the site DB: creates tokens
  (`/iamadmin`), binds one to a user (`/set_token`), `/webauth` login link, user notifications from the
  `bot_notifications` queue.
- `D:\PyProjs\dsStalkerWorker` — headless Python worker for long tasks (`/worker/v1` client; see «Long tasks» →
  workers). Its `executors/gateway.py` is a port of `adapters/http/gateway.ts` + `tasks/gatewayWork.ts` — keep in step;
  `executors/pindex.py` answers the work of `tasks/pindexWork.ts`.
- `D:\PyProjs\pyruleaks-bot` — the old Python Telegram bot. The site no longer reads its DB; still the reference for
  the search menu and gateway client (`app/api/endpoints.py`, `app/api/client.py`).
- `D:\HtmlProjs\ruleaks-link` — landing page the visual style is taken from.

## Commands

```bash
npm install
npm run dev            # server (tsx watch, :3001) + web (Vite, :5173, proxies /trpc, /geo, /scans, /site-archive, /user-files → server); same as run-devel.cmd
npm run typecheck      # tsc --noEmit in every workspace; there is no linter yet
npm test               # node:test, apps/server/tests; the PostgreSQL variants need FT_TEST_PG_BIN (PostgreSQL 18 bin directory)
npm run i18n-check [-- <path part>]   # every Russian UI string has an English translation and goes through t()
npm run build          # web production build (apps/web/dist)
npm run typecheck -w @ft/server   # one workspace
npm run db -- status | up [N] | down [N] | create <name> | manual <file>   # DB migrations against [project-db]
npm run scans-check -- <uuid> [photo]   # scanstore (photo: photostore) → app chain without browser/nginx (meta, image, sha256, /scans route)
npm run google-login [-- <token>]   # master token of the service Google account → [google-search] master-token
                       # db-upgrade.cmd = `up` + `status` (like `alembic upgrade head`)
```

Migrations: never edit an applied file in `packages/db/migrations`; add a new one (`npm run db -- create …`). The user
applies schema changes to the production DB themselves — generate SQL with `npm run db -- manual <file>` and do not run
DDL through the `ruleaksfoottracker-prod` MCP server unless asked (read-only queries are fine).

Vite uses `strictPort` and the server exits on `EADDRINUSE`: a second `npm run dev` fails instead of silently moving
ports. `.claude/launch.json` defines the `foottracker` preview (runs `npm run dev`); stop it before the user runs their own.

The in-memory stores reset on every server restart, and `tsx watch` restarts on any server-file save — sessions are
lost too, so re-login after editing server code.

Git: commit on the current branch (`main`); do not create branches unless asked. `2_git_pull.cmd`/`3_git_push.cmd`
read the GitHub token from the gitignored `gittoken` file. Never stage `config.ini`, `.mcp.json` or `gittoken` — they
hold live credentials (all three are gitignored; `.mcp.json` was purged from history once already).

## Configuration

One `config.ini` at the repo root (template with comments: `config.example.ini`), loaded by `packages/config`
(`loadConfig()`), which both the server and `vite.config.ts` use. It walks up from cwd to find the file; `FT_CONFIG`
overrides the path, and any key can be overridden by `FT_<SECTION>_<KEY>` env vars (`[project-db] password` →
`FT_PROJECT_DB_PASSWORD`). Values are Zod-validated (ini turns `true/false` into booleans — `str()`/`bool()` coerce);
unknown keys are logged as warnings.

`[config] auth` picks the login mode: `internal` (default — the site's own users/tokens tables in `[project-db]`, login
by the bot's link; the old name `bot-db` is a startup error, a leftover `[bot-db]` section a warning),
`none` (solo, no login — every request runs as the single solo user; loopback only) or `password-sha256` (one user,
`auth.password` checks sha256 against `password-sha256`, fail limit per IP (5/min) and per process (60/min, so rotating
or spoofed addresses don't help; `auth-guard.ts`: the attempts live in the `auth_guard` table, without `[project-db]` in a
local SQLite file, so a restart does not reset them); the hash is mixed into the cookie-signing
secret so a password change ends all sessions, and only the solo user's sessions are accepted). In both solo modes
`SoloBridge` (`adapters/solo.ts`) replaces the bot: access is always active/unlimited, the API token is `[api] token`,
`dev-login` is forced off, and `deps.soloUserId` is upserted at startup from `user-tg-id`/`user-name`.
Bot-only procedures (`start`/`status`/`devConfirm`) answer `NOT_FOUND`; the web reads `auth.mode`.
`npm run password-hash` asks for the password and writes the hash into `config.ini` line by line (comments kept;
offers to switch `auth`; creates the file from the template if missing; `-- --print` only prints). The line-by-line
ini editing is `packages/config/src/ini-edit.ts` (`setIniValue` / `getIniValue`), shared with `npm run google-login`.

Each data source is switched independently by its `enabled` flag:

| Section | `enabled = true` | `enabled = false` |
|---|---|---|
| `[project-db]` | `adapters/postgres/*`: users, tokens, sessions, search history, dossiers, investigations, lists and long tasks in PostgreSQL; startup fails if any migration is unapplied | in-memory store with demo seed data (long tasks then die with the process); `auth = internal` then uses `MemoryBotBridge` with three demo profiles |
| `[api]` | `HttpGateway`: real dsstalker-api-gate | `MemoryGateway`: fake deterministic results |
| `[scanstore-api]` | `HttpScanStore`: document scans from scanstore-api-gate | `deps.scans = null`, scans are not shown |
| `[photostore-api]` | `HttpPhotoStore`: persons' photos from photostore-api-gate | `deps.photos = null`, photos are not shown |

`[config] geo-search` (default `false`) switches the «Поиск по геоданным» section; `[geo-search]` configures its map
(see «Geo search» below). `[config] pages-search` (default `true`) switches «Поиск личных страниц»; `[pages-search]`
sets the per-site timeout and concurrency (see «Personal pages search» below). `[config] google-search` (default
`false`) switches «Поиск по Google»; `[google-search]` holds the service account's master token, the request timeout
and the pause between searches — an empty token means fake demo answers (see «Google search» below).
`[config] email-search` (default `true`) switches «Поиск по Email»; `[email-search]` holds per-part switches for the
keyless checks and the API keys of the keyed ones (see «Email search» below).
`[config] site-archive` (default `false`) says whether the page-archiving service exists; off — no archive controls in
dossiers. `[site-archive]` holds its API URL and key (empty key — fake demo files), timeouts, poll interval and how
long finished files stay downloadable; `[userstorage] store-dir` — the directory of the users' file storage on the
server itself (empty — none): page archives now, later dossier media over the embed limit and other user files;
`[google-drive]` — the OAuth client for saving archives to the users' own Google
Drives (empty `client-id` — an in-memory fake Drive) and `token-secret` that encrypts their refresh tokens (see «Site
archives» below).

`[config] workers` (default `false`) switches the external workers (dsStalkerWorker): the `/worker/v1` routes and the
«Воркеры» dialog; `[workers] gateway-url` is the gateway address handed to them (empty — `[api] base-url`). They only
get work when `[api] enabled = true` (see «Long tasks»).

`[server] secure-cookie` (default `true`) sets the cookies' Secure flag; it no longer depends on `host`, because
production listens on 127.0.0.1 behind nginx (browsers accept Secure cookies on http://localhost, so dev works).
With it the cookies are `__Host-ft_sid` / `__Host-ft_login` (no `Domain`, so a sibling subdomain cannot set or
overwrite them); without it the old `ft_sid` / `ft_login` — `__Host-` requires Secure. Old-name cookies are cleared on
login/logout. Clearing a `__Host-` cookie needs the same Secure/Path (`clearOpts` in `routers/auth.ts`).

`same-origin.ts` (an `onRequest` hook on every route but `/health`) refuses requests from other pages with 403
`CROSS_SITE`: `Sec-Fetch-Site` must be `same-origin` or `none`; without it `Origin` must match `Host`; a request with
neither is not from a browser and passes. With `auth = none` the same hook also refuses any request whose `Host` is
not a local name (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`) with 403 `BAD_HOST` — a page whose name was
rebound to 127.0.0.1 is «same-origin» to the browser, and there is no login to stop it. SameSite=Lax does not cover sibling subdomains (same site) — the
WACZ player on `waczplayer.<domain>` runs archived JS. So proxies must pass `Host` unchanged: nginx
`proxy_set_header Host $host`, Vite proxy `changeOrigin: false`.

`[server] trust-proxy` (default `false`) makes Fastify take the client address from `X-Forwarded-For`; production runs behind
nginx/Cloudflare, so without it `req.ip` is the proxy and the per-IP password rate limit is shared by everyone. Values:
`false`, a comma list of proxy addresses/subnets (`127.0.0.1`, `10.0.0.0/8`, `loopback`) or `true` (trust everyone —
the leftmost XFF value is client-written, so it only warns). No hop count: Fastify 5.12 treats a number as «trust
nobody», so digits are a config error. Production chain: Cloudflare → hypervisor nginx (TLS, `real_ip` from Cloudflare, re-sends a verified
`CF-Connecting-IP`) → LXC nginx (`real_ip` from the hypervisor only) → app: use `127.0.0.1` (`deploy/nginx/`).

Production security headers (CSP, X-Frame-Options, nosniff, Referrer-Policy…) are set by nginx, not Fastify — nginx serves
the page: `deploy/nginx/` (snippet + example `server { }` + README). The CSP is `script-src 'self'`, so the web has no
inline scripts (the pre-render theme switch is `public/theme-init.js`) — keep it that way; a new external origin
(images, frames, fetch) needs a matching CSP source there.

`[alerting]` (optional; keys as in the gateway's section, hence underscores: `type = blindpostman`, `api_url`,
`api_token`, `send_to_user_alias`, `send_to_group_alias`) sends the server's errors through the REST API of the
blind-postman bot (`D:\GoProjs\blind-postman`, `POST /api/v1/messages`, Bearer token). No section — nothing is sent; a
section with a bad value stops the start. `apps/server/src/alerting.ts` mirrors the gateway's `commons/alerting.go`:
`alert(key, text)` never waits or throws — a bounded queue (64) with one worker, each recipient its own request, a
network error / 5xx / 429 retried (5 s, 30 s), a 4xx not; one key goes out at most once per 5 min and the repeats
arrive as a count; the text is prefixed with `foottracker@<host>` and the time. `finalAlert()` is the last call
before `process.exit` and waits for the queue (≤ 3 s). Alerted: unhandled tRPC errors (`trpc:<procedure>`), 5xx of the
other routes, `uncaughtException` / `unhandledRejection` and a failed start (the process then exits), pool errors of
the site DB, losing the instance lock (the session that holds it — the server then exits), the gateway being down / timing out / answering 503 or non-JSON, a broken step-2 search, the scan
store failing, the Google service account refused (`AUTH`) or blocked (`BLOCKED`). Not alerted: user-level refusals
(4xx, subscription, bad input) and a normal stop by signal — `tsx watch` restarts would flood the chat. An alert goes
to Telegram's servers, so it carries the procedure name and the error text only — never the request input, a
searched value or dossier content; keys come from a fixed set, never from a request.

`[telegram] login-secret` (shared with the bot, ≥32 chars) enables login by a signed one-time link from the bot:
`/login?tg=…&ts=…&n=…&sig=…[&name=…][&nick=…]`, `sig = base64url(HMAC-SHA256(secret, "tg\nts\nn\nname\nnick"))`,
valid `login-link-ttl-sec` (180 s), single use (`adapters/login-link.ts`, `auth.loginWithLink`, web `/login` —
it shows whose account it is and waits for «Войти», never logs in by itself: the link may be someone else's).
Exact format and a Python reference are in ARCHITECTURE.md §4.0; `npm run login-link -- <tgId>` makes a test link.
`[telegram] site-url` (`https://<site>`, no path) is the base of the «Открыть» button in bot notifications; empty —
no button.

`[server] dev-login` (default `false`; internal mode only; a startup error when `host` is not loopback or the server is
behind a reverse proxy — `trust-proxy` or `[telegram] site-url` set — the same signs make an empty `cookie-secret` an
error, since production listens on 127.0.0.1 behind nginx) enables login without the bot: demo-profile buttons, or a
Telegram-ID field when `[project-db]` is on (the user must already be in `users`), plus a «Войти как …» button when `[config] dev-quick-login-tg-id` is
set (the ID comes from the server via `auth.devLogin`, never from the bundle).

## Architecture

npm workspaces, all TypeScript ESM consumed as source (no build step for packages; imports use `.ts` extensions):

- `packages/shared` (`@ft/shared`) — Zod domain schemas (`domain.ts`) shared by server input validation and web types;
  the search catalogs (`search.ts`) mirroring the bot's endpoint paths and param names, plus gateway response shapes.
- `packages/config` (`@ft/config`) — config loader described above.
- `packages/db` (`@ft/db`) — site database (PostgreSQL 18 on a remote LXC host): SQL migrations in `migrations/`
  (node-pg-migrate, the schema's source of truth — see `packages/db/README.md`), `src/pg.ts` connection helper shared
  with the server (`@ft/db/pg`), `sql/` one-off scripts (role/database creation, generated manual-apply copy of the
  first migration — pure SQL, they get pasted into a remote psql, so no psql meta-commands), and the tuned
  `config/postgresql.conf` (changed lines marked `# tuned:`).
- `apps/server` (`@ft/server`) — Fastify + tRPC 11 backend-for-frontend. The browser only ever talks to `/trpc`.
- `apps/web` (`@ft/web`) — React 19 SPA: Vite 8, TanStack Router (code-based routes in `src/router.tsx`) + Query,
  tRPC react-query client, Tailwind 4, React Flow (graph), TipTap 3 (Markdown editor), dnd-kit. The web imports only
  the *type* `AppRouter` from `@ft/server/router`.

### Server: ports and adapters

Routers (`src/routers/*`) depend only on interfaces in `src/ports.ts` (`BotBridge`, `SearchGateway`, `*Repo`). Concrete
adapters are chosen in `src/deps.ts` from the config flags: `adapters/memory/*` (stores + `seed.ts` demo data, fake bot,
fake gateway), `adapters/internal.ts`, `adapters/http/gateway.ts`, `adapters/pg.ts` (pool with libpq-like `sslmode`,
`prefer` falls back to plain TCP), `adapters/login-requests.ts` (in-memory login nonces of the dev login).
Adding PostgreSQL storage means new repo adapters + a branch in `deps.ts`; routers and web stay unchanged.

- **Procedures** (`src/trpc.ts`): `publicProcedure` → `authedProcedure` (session cookie `__Host-ft_sid`, signed) →
  `activeProcedure` (access active, i.e. a valid token). No access = read-only site: reads work, search and every
  mutation throw `FORBIDDEN SUBSCRIPTION_INACTIVE` — except the user's own settings and withdrawals of what they
  granted or started (`settings.update`, `siteArchive.disconnectDrive`, `workers.revoke`, `dismiss` of a finished
  job card, cancels): losing the token must not lock someone out of revoking access. Machine-readable error codes travel in the error `message`
  (`NO_SESSION`, `VERSION_CONFLICT`, `NO_RIGHTS`, …) and are mapped to Russian text in `apps/web/src/lib/errors.ts`.
  Unhandled errors leave the server as `INTERNAL` with no stack (`errorFormatter` in `trpc.ts`); details go to the log.
  The access answer is cached 60 s (`loadAccess`).
- **Authorization** happens only in `src/authz.ts` (`can()`/`roleOf()`: owner/editor/viewer from `ownerId`,
  `visibility`, `shares`). Routers load objects through a local `load(ctx, id, action)`; an object the user may not read
  is reported as `NOT_FOUND`. When only the right to read plus title/cover is needed (group members, graph nodes,
  relations, export/PDF pre-checks), use `dossiers.heads(ids)` (`DossierHead`, one query) instead of a full `get()`
  per dossier; for the rights alone pass `{ noCovers: true }` — covers are data URLs, up to 1 MiB each. `shares` (who else has access) go only to the owner — `withRole` / `present` strip them for everyone else, in
  dossiers, investigations and lists alike. Dossiers,
  investigations and lists are `private | shared | public`; `public` = anyone with the link `/p/<token>`, no login, view
  and PDF only (see «Public links»). `roleOf()` ignores `public` on purpose: an id never grants access. Only
  investigations are also listed and opened by id for signed-in users (`roleOfInvestigation`).
- **Optimistic locking**: dossiers/investigations carry `version`; repos throw `VersionConflict` → tRPC `CONFLICT`.
  The graph editor saves the whole graph (`saveGraph`) debounced, with the version. When only the version grew (title,
  a fact) and the server's graph is the one the editor already knows (`sameGraph`), unsaved changes stay and go out with
  the new version; they are replaced only when someone else changed the graph. A network / 5xx failure is retried.
- **Entry stamps** (`@ft/shared` `stamp.ts`): `updateItem`, `upsertFact`, `upsertHypothesis` take `base` — a hash of the
  entry as the user saw it when the editor opened; it differs from the stored one → `CONFLICT ITEM_CHANGED`
  (`routers/stamps.ts`). The object's version is useless for this: it grows with every edit next to the entry. View
  fields (`collapsed`, `color`, `parentId`) are outside the stamp and change only through `dossiers.setItemView`; facts'
  marks on a hypothesis — through `investigations.setEvidence`. Never send a whole entry to change one flag. Long texts
  (summary, descriptions) keep the opened text in the draft state and show `ChangedNote` when it changed.
- Page state belongs to one object: `defaultRemountDeps` in `router.tsx` remounts the page when the route *params*
  change (`/dossiers/A` → `/dossiers/B`), otherwise an open draft would be saved into the other object.

### Public links

`/p/<token>` (web `features/public/`, no app shell, same page for everyone) → `routers/publicLink.ts` (`get`,
`exportPdf`; with `guest.*` below the only procedures over user data without a login) → `public/view.ts`. The token (`public_token` column, CHECK: set
exactly while `visibility = 'public'`) is issued and erased by the repos' `update` together with the visibility: closing
kills the link for good, reopening makes another. It is returned to the owner only. `public/view.ts` is the one place that
decides what leaves the site, for the page and the PDF alike: no owner / shares / uid, no search snapshots, no page
archives, no HUMINT alias or note, other dossiers only if they are public and of the same owner (linked by their own
token). A new field that must not be public has to be stripped there. Server-stored media: `GET /user-files/public/<token>/<file>`.
`setVisibility` is an `authedProcedure`: closing works without access, opening does not (`checkOpening`).
List PDF — `pdf/listReport.ts` (`listPdfRows` caps rows). Test: `tests/public-link.test.ts`. ARCHITECTURE.md §9.0.

### Guest access

One person without an account, by Telegram ID (`routers/guests.ts`: `guests.*` for the owner, `guest.*` for the guest; rules in
`guest/access.ts`, `guest/link.ts`; `GuestRepo`, migration `20261229120000_guest-access`). The owner hands over
`t.me/<bot>?start=g_<code>`; dsStalker-bot checks the presser's ID in `guest_grants` and gives a signed one-time link
`/g/<code>?…`; `guest.open` turns it into the cookie `__Host-ft_guest` (24 h, unrelated to user sessions). The signed string
starts with `guest`, so it never passes as a login link — format shared with the bot (`loginlink.guest_link`), pinned by the same
value in both test suites. Rights are re-read on every request. Content = `public/view.ts` (`guestPage`), so what must not
leave the site is stripped in one place; the PDF carries a watermark with the guest's ID. Guests are never put into `users`. Web:
`features/public/` (`ObjectPage` shared by `PublicPage` / `GuestPage`), `components/Guests.tsx` in the share dialog. Off unless
`auth = internal` and `login-secret` is set. Without the bot: `npm run guest-link -- <code> <tgId>`. Test: `tests/guest-access.test.ts`.
ARCHITECTURE.md §9.0.1.

### PostgreSQL store

`adapters/postgres/*` implement the repo ports against the schema in `packages/db/migrations`. Things that are not
obvious from the schema:
- All ids are UUID v7: `newId()` from `@ft/shared` is used by routers *and* by the browser (graph nodes/edges are
  created client-side), so the DB never assigns ids the client already references. Non-uuid ids from requests are
  treated as "not found" (`mustUuid`) or rejected as `BAD_ID` (`newObjectId` → tRPC `BAD_REQUEST`).
- Every mutation of a dossier/investigation goes through `lockAndBump` (row lock + `version + 1`, optional expected
  version → `VersionConflict`); child tables are rewritten inside the same transaction.
- `saveGraph` upserts nodes/edges by id (ON CONFLICT … WHERE same investigation) and deletes the ones missing from the
  payload; facts, edge↔fact and hypothesis evidence links are re-inserted only for objects of the same investigation.
- jsonb params must be `JSON.stringify`-ed (`json()`), otherwise node-postgres turns JS arrays into PG arrays.
- Media: a small image stays in the item's `data.url` (data URL) and a `media` row with the sha256 of that string
  satisfies the FK (`storage_key = inline/<owner>/<sha>`). Cover = `cover_media_id`. A file over the embed limit goes
  to the server storage instead (see «Server-stored media» below) and the item's `url` is `/user-files/media/…`.
  Embedded media are capped (`@ft/shared` `media.ts`: 1 MiB per file, 5 MiB per dossier, external URLs are free);
  `checkMediaLimits` in `routers/dossiers.ts` throws `BAD_REQUEST MEDIA_TOO_LARGE` / `MEDIA_QUOTA`, the web pre-checks
  files and tells the user to keep big files on their Google Drive and add a link (when they have no server quota).
  Import obeys the same limits: big files go to the importer's server storage, no quota for them — the import is refused.
  They are written before the import transaction (`offloadDossierMedia`) and bound to the dossier inside it
  (`withStoredMedia`, `ArchiveStoreRepo.adopt`): never call `reserve` inside a long transaction — its advisory lock would hold up
  every other save. Lock `users` rows with `FOR NO KEY UPDATE`: plain `FOR UPDATE` blocks every insert that references the user.
  Server-stored media (`@ft/shared` `media.ts`: `SERVER_MEDIA_PATH`, `serverMediaRef` / `serverMediaUrl`,
  `SERVER_MEDIA_MAX_BYTES` = 25 MiB, `SERVER_MEDIA_TYPES`; `isLocalPdf` = a PDF the browser viewer opens — embedded
  or server-stored): `user-files.ts` — `POST /user-files/media/<dossier>` (raw body, `Content-Length` required;
  editors with active access; charged to the uploader's quota in the same storage as page archives — «Site archives»;
  the type is sniffed from the signature: JPEG / PNG / GIF / WebP / PDF, never taken from the browser; a refusal first
  drains the body, otherwise the page sees a network error instead of the code) and
  `GET /user-files/media/<dossier>/<file>` (any reader of the dossier; ETag = sha256, `private, immutable`, `nosniff`,
  CSP `sandbox`). `archive/store.ts` `storeMedia` writes to `<store-dir>/tmp` first, then reserves by the real size
  and renames. The file row (`archive_store_files.kind = 'media'`, migration `20261212120000_user-store-media`) is
  unattached (`item_id NULL`) until `addItem` / `addItems` / `updateItem` saves an item with its URL
  (`checkServerMedia` in `routers/dossiers.ts`: the file must belong to this dossier and to no other item —
  `BAD_REQUEST MEDIA_FILE_GONE`; a PDF gets `format: 'pdf'` from the file's type) and `attach`es it; unattached files
  older than an hour are swept. Freed with the item, the dossier, a replaced file, an import overwrite. Web:
  `features/dossiers/bigMedia.ts` (`useBigMedia`) — a picked or pasted file over 1 MiB is uploaded on submit, not on
  pick; `PdfFrame` fetches a server PDF into a `blob:`. Export and the PDF report read such files through
  `inlineServerMedia` (the `.ftx` carries the bytes like an embedded image; import puts files over 1 MiB back into
  the importer's quota via `offloadDossierMedia`). `userStorage.status` is the user's storage view (it replaced
  `siteArchive.storage`). Vite proxies `/user-files`; nginx needs `location /user-files/` with `client_max_body_size`.
  Google Drive links (`lib/driveLinks.ts`): a share link pasted into the media URL field is stored as the Drive
  thumbnail URL (`thumbnail?id=…&sz=w1600`; the file must be shared «by link»), and for a video `embedUrl` holds the
  Drive `…/preview` player, opened in an iframe dialog from the gallery (lightbox is images only); the schema accepts
  only that player (`DRIVE_EMBED_RE`) — any other URL would frame a foreign page in a shared dossier. `embedUrl` is not
  in the export v1 format: an exported video comes back as its thumbnail image.
  PDF in media: an embedded file is `data:application/pdf` in `url` (same limits), a Drive PDF is the thumbnail plus
  `embedUrl` like a video; `format: 'pdf'` marks both (`isPdfMedia`; an embedded one is recognised by the URL alone,
  so it survives export, which does not carry `format`). `MediaItem.url` accepts a data URL only if it is an image or
  a PDF (`MEDIA_DATA_URL_RE`). The gallery shows a document tile (`components/PdfPreview.tsx` `PdfThumb`) and opens
  `PdfFrame`: the data URL becomes a `blob:` of type `application/pdf` after a `%PDF-` signature check and goes to an
  iframe (browser viewer) — hence `frame-src blob:` in the nginx CSP. A PDF cannot be the cover, is not in the image
  lightbox, and the PDF report only lists it by caption — like every media file it cannot embed (an external URL, a file
  missing from the storage), under «Не вошли в отчёт».
- Dossiers/investigations are soft-deleted (`deleted_at`); search history "clear" deletes the rows with their results.
  A search attached to a dossier as a snapshot is `pinned`: it is only hidden (`hidden_at`), its `saved` copy dropped.
  It stays while a live dossier refers to it: removing the item or the dossier calls `releaseSnapshots`
  (`adapters/postgres/searches.ts`) — an unused hidden snapshot is deleted, a visible one becomes an ordinary search;
  an import calls `searches.release` once at its end; «clear» also removes unused ones left from before.
- `json()` in `adapters/postgres/db.ts` is the only way to a jsonb param: it also drops NUL and replaces lone surrogates,
  which PostgreSQL refuses together with the whole value (they come in foreign answers).
- Repos that write `created_by`/`granted_by` take an `actorId` argument (memory adapters ignore it).
- Tags: `tag_texts` (shared, uppercase) → `tags` (per-user dictionary entry: text + color) → `dossier_tags` /
  `investigation_tags`. Objects carry `Tag[]` on read and take `patch.tagIds` on update; `checkTagIds`
  (`routers/tags.ts`) lets an editor add only tags from their own dictionary. UI: `components/Tags.tsx`.
- Person relations: `relation_texts` (shared, lowercase) → `relation_types` (`owner_id NULL` = predefined) →
  `dossier_relations` (from → to, type, per-side `from_note`/`to_note`; shown on both dossiers, each side sees and
  edits its own note). Own router `routers/relations.ts`, not part of
  `Dossier`; `Conflict(code)` from `ports.ts` maps to tRPC `CONFLICT` with that code. Deleting an own type removes its
  relations too, so it needs edit rights on every one of them (`RelationRepo.ofType`, re-checked inside the
  transaction) — otherwise `RELATION_TYPE_USED`.

### Export / import file

`dossiers.exportFile` / `investigations.exportFile` (authed, read access) → `apps/server/src/export/build.ts` builds an
encrypted ZIP (`.ftx`, returned as base64; the web downloads it from `components/ExportDialog.tsx`). The format is the
Zod schemas in `packages/shared/src/export.ts`: unencrypted `version.v1`, everything else AES-256 with a password
derived from the user's export password (empty if none) by `export/password.ts`. No DB ids in the file — local keys
(`d1`, `n1`, `s1`…), tags/relation types as text, data-URL images as `media/` files, Markdown dossier links as `ft:d1`.
The salt/iterations and the JSON shape are part of the format: changing them means a new `version.vN`, not an edit
of v1. Dossiers/investigations carry a cross-database `uid` (column, not the PK) written to the file.
Import (`routers/imports.ts`: `upload` chunks → `inspect` → `commit`; the file waits up to 30 minutes in `import_uploads` / `import_chunks` —
`adapters/postgres/uploads.ts`, the package is parsed again on commit — or, without `[project-db]`, in server memory, `export/uploads.ts`; when the
common budget is short, uploads untouched for `IDLE_MS` = 5 min give way)
matches objects by `uid` among the importer's own live objects and fully overwrites them (`replaceContent` in the
repos; the dialog lists them first), otherwise creates private copies with that `uid`. tRPC reserves procedure names
like `apply`/`call`. Details: ARCHITECTURE.md §7.1.
Overwriting keeps what the file does not carry (`export/merge.ts`): group members outside the file (`membersOmitted`),
page archives (the link keeps its id — archive files are bound to it), attribute colours and pairs, collapsed notes,
links to dossiers outside the file; a new item field that is not exported must be added there. The file is parsed in
a worker thread (`export/parse.ts`), all its JSON is capped at 32 MiB and 3 million values (`MAX_JSON_*` in `read.ts`,
the exporter checks the same), NUL is removed from its strings (`stripNul`), unreadable dates become the import time; a file holds at most `MAX_RECORDS` = 50 000 rows to insert (`countRecords`). Items, facts and
hypotheses are written in batches (`inChunks` in `adapters/postgres/db.ts` + `jsonb_to_recordset`), never a query per row.

### PDF report

`dossiers.exportPdf` / `investigations.exportPdf` (authed, read access) → `apps/server/src/pdf/report.ts` builds the
pdfmake `Content[]`; the layout itself runs in a worker thread (`pdf/worker.ts`, driven by `pdf/render.ts`: one worker
per process, jobs queued, stopped after 5 min idle, 10 min per job) because pdfmake lays out synchronously and a big
report would stall every request. Content crosses to the worker via structuredClone, so it must contain no functions:
table layouts are referenced by name and registered from `pdf/theme.ts` (`addTableLayouts`); footer, styles and
`pageBreakBefore` live in the worker. pdfmake is loaded there via `createRequire` with the Roboto TTFs shipped in the
`pdfmake` package (the CJS module exports an instance, so ESM named imports don't work); `pdf/markdown.ts` (marked lexer
→ pdfmake blocks), `pdf/graph.ts` (graph as SVG from saved node positions). pdfmake's URL and local-file access is
locked down; only data-URL images render. Raster ones go through `pdf/images.ts` `prepareImages` in the worker (`sharp`,
a native dependency): sound JPEG / plain PNG are embedded as they are, WebP / GIF / AVIF / PNG with alpha / damaged files
are re-encoded, unreadable ones become «[изображение не читается]» — pdfkit itself would fail the whole report.
Optional password = native PDF AES-256 encryption. The web uses the same `ExportDialog` with `format="pdf"`.
`search.exportTgPdf` (`pdf/tgReport.ts`) builds a report from a saved Telegram search snapshot (all or only the selected
messages, at most `TG_PDF_MAX` = 5000), like the bot's HTML reports. `search.exportAttrPdf` / `search.exportAttrXlsx` export an attribute/geo search result (only the marked values if any,
narrowed by the active attribute filter; `export/attrPick.ts`): `pdf/attrReport.ts` mirrors the result page and adds
print/copy restrictions, orientation, watermark (`PdfJob.permissions` — restrictions need encryption, so they are set
under a random owner password even without an open password), `xlsx/` is an own minimal OOXML writer (rows / columns
layout; ARCHITECTURE.md §7.3).
Emoji render with monochrome Noto Emoji
(`@fontsource/noto-emoji`, the WOFF file — pdfkit fails on WOFF2) via `pdf/emoji.ts`; the dossier report's `clean()`
strips emoji instead. Keep messages longer than a page breakable: an `unbreakable` block or a
`dontBreakRows` row taller than a page is silently lost, so set either only through `fits` / `rowsFit` (`pdf/fit.ts`).

### Search (bot parity)

Three sections mirror the bot's menu: `attr` (`/search`, `/deepsearch`), `tg` (`/tgsearch`, Telegram comments
service `/tgcmnts/v1/*`), `fuzzy` (`/regsearch`, glob masks). `routers/search.ts` builds the gateway path/params from
the `@ft/shared` catalogs, resolves a Telegram user from ID / @nick (`search_ids.bynik`; several IDs → job state
`choose`; a group / channel ID, i.e. a negative number, is refused — `isTgGroupId`) / phone (raw phone search → first `tgids`), and stores each job as a snapshot (`SearchJob`, with per-section
history and `clearHistory`). The gateway keeps results only minutes, hence snapshots.

Telegram mode `byname` («Пользователи по имени», `search/tgNames.ts`): the gateway's `search_ids.byname` (API 17, inline,
whole display name, ≤ 1000 users; `SearchGateway.tgUsersByName`) and, when the pool has a usable token, FunStat's
`users/name_usage`, run in parallel and merged by Telegram ID. One FunStat request per search (page of 100, ≤ 20 s) —
the swagger gives no price for the method. A failed source becomes `sources.*.error` in the result; the job fails only
when neither answered. The snapshot has its own shape (`TgNamesResult`), not the gateway's.

Name search (`name` kind, `parseNameQuery` in `@ft/shared` `search.ts` — the rules of the gateway's
`partNameBDayParams`): any Cyrillic letters (Ukrainian too), hyphen and apostrophe (all its variants become `'`), up to three name parts, an initial is one letter (`И`, `И.`, `И*`), `*` in the date or instead
of the 2nd/3rd part = not given. A single initial needs a full date of birth (gateway ≥ 1.40), without it only
«surname + both initials». The address refinement is the query tail `+адрес:слово` (one word, as in the bot's
`name_refinement.py`; the «Уточнение по адресу» field under the search line is a view of that tail) → param `addrpart`
and the path `raw_search.bypartname_bday_addr` (`rawSearchPath`); with it and a full date the name may be left out.
`nameQueryProblem` gives the Russian refusal for the page (tag + disabled button) and for `planAttr` (`BAD_REQUEST`) —
the gateway's own refusal is English. A cut answer (`job.truncated`, `truncated_by`: `limit` | `time`) shows a warning
above the result.

Gateway contract that `HttpGateway` reproduces (see the gateway's CLAUDE.md and the bot's `client.py`/`overload.py`):
`Authorization` is the user's raw UUID token (no "Bearer"); business errors come as HTTP 200 `{"error":{"code","text"}}`
(5 overload → retry ≤10 s, 6 DB maintenance, 8 job result expired), 401 = token rejected, 503 = tokens DB down; slow
searches answer `job.state = "need-db-request"` and are polled via `/<service>/v1/job.results?jobid=`. The gateway
throttles each token to one API request per `min-msec-between-reqs` and each job poll to once per
`min-msec-between-job-results` — the client queues requests per token and skips polls that are too early instead of
getting refused. It reads the intervals from the gateway's own `GET /limits` (first request, then every 10 min;
`[api] min-interval-ms` is only the fallback for a gateway without it), counts the interval from the *send* time of
the last accepted request (as the gateway does; a code-5 refusal moves neither window) and uses sequence codes: a
successful answer carries `sequence-code`, the next request sends it back in the `Sequence-Code` header and skips the
interval, up to `max_sequence_length` requests per chain — so a list search runs three rows back to back per
interval. A code-5 refusal is retried after growing pauses (0.25 → 2 s, ≤ 10 s in all).

The attribute search page has two tabs: «Интерактивный поиск» (the form above) and «Поиск списком» (`?tab=list`,
`features/search/ListSearchTab.tsx`, settings in `ListSetup` — `listSearch.ts`) — batch search over a list from «Списки».
The page picks and checks the source list (any readable; not empty, with at least one column of a searchable type —
`LIST_SEARCH_KINDS` / `listSearchColumns` in `@ft/shared` `lists.ts`), its search variants — one per searchable column
plus «ФИО + дата рождения» for every names × bdays column pair (`listSearchVariants`; it skips a row
without a date — `listRowQueries`; the separate «ФИО без даты» variant is off by default when a date column exists,
and chosen together with the dated one it searches only the rows without a date; the `ambiguity` rule of the name variants — two nested checkboxes shared by them on the page (`ListSetup.nameRule`), sent as `skip` | `source` per checked name variant
id — writes the finds only when the answer holds one «ФИО + дата рождения», and then as exactly one row — `one` of `aggregateLeakTuples`, the most frequent value wins a conflict (`singlePerson`; a cut answer or no dated
record is ambiguous too), otherwise nothing or one row of the source name (+ date of a dated search) + `copies`, counted in `ambiguous`; `phoneKinds` — two nested checkboxes under the phone variant, both on by default: `mobile` (+79…) / `landline` (every other number), `listPhoneKind` on the normalized number, a phone of an unchosen kind counts as an empty cell; `keepUnfound` — a checkbox under the variants: a row whose searches all answered and found nothing, and an admitted row with nothing to search by, each give one result row of the source values the chosen variants search by + `copies` — `listSourceCells`, `PlannedListRow.own` / `before` / `after` (rows without a search ride in the plan on the neighbouring searched row), counted in `bare`; without it such rows give nothing), `foldAddrs` — ids of the text-list columns collecting `addrs` whose «Сворачивать адреса» checkbox is on: `uniqueAddresses` (`@ft/shared` `address.ts`, rules, no external service) drops an address whose whole content is in a fuller one when the row is written; in doubt both stay; an optional
row selection — start row, how many rows, admission condition by a flag or a colour-mark column (`ListRowFilter`,
`planListRows`; rows failing the condition or having no value for the chosen variants are skipped and not counted; optional
`markColumnId` — a flag column of the source list the job raises on a row once all its searches answered and
everything found was written (an answer the gateway cut — `job.truncated` — is written but not marked, and counted
in `truncated`), so «флаг снят» as the admission condition resumes a search; needs edit rights on the
source) — and the results list (editable ones only; its
columns to write into are toggle buttons, all on by default, `locked` columns are not offered; the source list itself may be picked — shown in yellow —
then the finds go into the very rows searched by (`inPlace` / `fillRow` in `search/listSearch.ts`): `bestLeakRow` picks one consistent folded row,
`fillListCells` fills only empty cells and adds missing items to text lists, no rows are added or cleared — the server drops `targetMode`,
`keepUnfound`, `copies` and always applies the single-person rule to name searches; the filter then sees the whole row; every chosen text-list column needs
the leak field it collects — guessed from its title, `guessListField`; «Взять из исходного списка» —
`copies: { from, to }[]`, `ListColumnCopy`: those result columns are filled from the source row in every row found by it, the
search neither writes them nor folds by them, the filter sees them; `copyListCells` is the only place that carries a value —
a future transform goes there as an optional field of `ListColumnCopy`; a non-empty list needs «очистить» or «дописать в
конец» — `ListTargetMode`), plus an optional result-row filter next to the button (`ListRowCheck[]` — a tree: a condition
is age over / under N years by the date-of-birth column, a column empty / filled, or `words` — the column has any
of the comma-separated words as a whole word, case-insensitive (`listCellHasWord`); a `group` is conditions in
brackets, each node has a `join` to the previous one — `and` binds tighter than `or`, `listRulesHold`; nesting is capped
by the schema, `LIST_CHECK_DEPTH`; the page has an И / ИЛИ toggle before each node, checkboxes + «Сгруппировать
отмеченные» for siblings and the filter in words — `listRowPasses`, a row without a date
fails an age check; rejected rows are counted, not written). The two icon buttons at the right of the tab row
(`ListPresets.tsx`, portalled into a slot of `AttrSearchPage`) save / load all the tab's parameters: a preset is the
whole `ListSearchRequest` under a name, so saving is enabled only when nothing in the setup blocks a start; presets are
personal and live in `settings.listSearchPresets` (no table; the server stores `params` as an opaque size-capped
object, the page parses it with `listPresetParams` and shows a stale one as outdated); the load dialog deletes them. «Искать по списку» queues a long task of kind `list-search` (`routers/listSearch.ts` → `search/listSearch.ts`; see
«Long tasks» below: one unfinished per user, waits as `queued` while the runner's slots are busy, driven by the
server, not by polls, survives a server restart; no snapshots in «История»):
for each picked source row it runs the chosen raw searches, folds all leak tuples into rows with
`aggregateLeakTuples` (`@ft/shared` `listSearch.ts`) and appends them to the results list at once, then saves the progress, so a stopped job
loses nothing (a row whose finds do not fit under `LIST_MAX_ROWS` is not written at all and stays unprocessed). Folding: only fields that have a column count; tuples merge unless a single-value (attribute) column
has different values in both, text-list columns just accumulate; values are compared normalized (`attrValueKey`, dates
in any notation, names compare as word sets — `nameDistance`: any word order, ≤ 2 mistyped letters at an equal word count, a partial name matches a full one holding all its words; an exact name outranks a similar one). «Not contradicting» is not transitive, so tuples are taken from
the most filled to the least and each joins the row it shares most matching columns with (then most shared text-list
values, then the earlier row). The page polls `listSearch.current` (progress window with «Свернуть», a status card
with the last processed source row — the way to resume by hand after a failure or a cancel). Task data: `params` =
the request + list titles + result columns as of the start, `plan` = snapshot of the picked source rows with their
queries and copied cells, `progress` = the page counters (`done` is also the next plan row). After a restart the interrupted row is
searched again; result row ids are derived from (task, source row, n) — `resultRowId` — and inserting a taken id adds
nothing, so there are no duplicates. Each pickup re-reads the gateway token and re-checks the rights to both lists;
every step does it again in its write transaction (`current`), together with the columns (a removed or retyped result / mark column
fails the task — the store would silently drop the values) and the target's row count.
The companion bot reports the end (`notify/task.ts`: counters only, no list titles, no error text).
ARCHITECTURE.md §5.0.1.

Job progress is advanced only when the browser polls `search.job` (TanStack Query, also in background tabs); a job
nobody polls stays `running` until `[api] job-timeout-sec`. `pollEvery` (`features/search/job.ts`, shared by all the search pages)
keeps polling, slower, after a network / 5xx error and stops on a 4xx. A server-side poller is planned.

Saved-for-editing data (attr search, simple and deep, and geo search): «Сохранить для редактирования» on the result
bar (`search.save`) copies `result` into `search_jobs.saved`; the original snapshot is never changed (dossiers and
export files refer to it). A job with `saved` (`SearchJob.saved`, yellow diskette in «История») is served by
`search.job` and by the PDF/Excel export (`loadAttrJob`) with the saved copy in `result`, and the page shows it in
edit mode (`Card editing`: yellow border, `*` instead of the dot, a delete icon per value). `search.savedRemove`
takes `valIds` (deep rows — marked `DeepRow.removed`, not dropped: other rows' «найдено через» point at their
`val_id`) or `values` (`SavedValueRef`: leak index, tuple, field, value, `step2`); emptied tuples and leaks stay in
place so indexes do not shift and are skipped by `tupleLive` / `leakLive`. The edit itself is `removeSavedValues` in
`@ft/shared`, shared by the server and the page's optimistic update; edits of one job are queued (`savedTurn`) —
each rewrites the whole copy. «Очистить историю» drops `saved` together with the history row.
Deleting a value is two-step (`ConfirmDeleteBtn`, as in dossier attributes). «Отменить» on the result bar undoes the
last deletions: the page keeps the last three moves in state (`UndoMove`, lost on reload or another job; a move is
one deletion — a value or a whole graph card) and `search.savedRestore` (`restoreSavedValues`) clears `removed` on
deep rows / puts simple values back at their index (`SavedValueRestore.at`, `by` for step-2 values).
In edit mode «Во весь экран» puts `?full=true` on `/search` / `/search/geo` (as the graph editor does): `AppShell`
drops the sidebar and banners, `SearchLayout full` hides the title and history, the page hides its form — nothing is
unmounted. `?full` without an open saved result (reload, plain result) is removed from the address.
In that full-screen view a saved deep result has a «Граф» / «Список» toggle: `features/search/DeepGraph.tsx` (lazy,
React Flow) draws it like `/graph-view/` of the old web GUI — the queried value (`link4_id = 0`) as the root card,
the values found via one value as a card linked to that parent row. Inside a card the values are grouped by leak
record — `DeepRow.tuple_id` (gateway API 9; 0 on the queried value, absent in older snapshots → one group) — with a
«запись N из M» rule between records. `deepGraph.ts` builds the cards
(`buildDeepGraph`; a `removed` row stays as a struck-through connector while live values hang on it) and the
left-to-right tree layout (`layoutDeepGraph`, heights estimated from the text). Cards are dragged by the header,
long ones fold («Свернуть» keeps the first rows and every linked row), a value or a whole card with everything found
via it (second click) is deleted through the same `search.savedRemove`. Card positions are not stored.

«Дополнительный поиск вторым шагом» (attr, exclusive with deep; `params.step2` = fields to take, `params.step2by` =
kinds to search by): after the raw search, `search/step2.ts` runs up to `STEP2_MAX_SEARCHES` raw searches (round-robin
over kinds) by the found INN/SNILS/passport/foreign passport/birth certificate/mobile phone/email/Telegram ID/military number/link
(`STEP2_SOURCES`; the gateway has no OGRNIP search) in the background — not driven by polls — and adds the chosen fields of their tuples to
the step-1 tuple that held the identifier (`LeakTuple.step2`: `{f, v, by}`; the step-2 leak name is dropped). UI, PDF
and Excel show them in the same record below a dashed rule as «ТЕЛЕФОН² (найден по паспорту)». The job stays `running` with no `gatewayJobId`
while `result.step2` records progress; a poll after a server restart resumes it (ARCHITECTURE.md §5.0).

### Geo search

`/search/geo` (`features/search/GeoSearchPage.tsx` + `GeoPicker.tsx`): MapLibre GL map with a draggable marker
(Latitude/Longitude fields) and a radius circle in km. Search is its own history section `geo` (DB enum value added
by a migration) → `raw_search.byloc_radius` (`lat`, `lon`, `radius` in whole metres ≤ 50 000); the answer has the raw
attribute-search shape and is rendered by `AttrSearchPage`'s exported `JobView`. Query text / `?q=` is
`lat, lon @metres` (the `geolocs` format, `geoQuery`/`parseGeoloc`). «Из ссылки» / pasting a map URL into a coordinate field
takes the point from a Google Maps (`!3d…!4d…` place, else `/@lat,lon` view centre), Yandex (`pt`/`ll`, lon first) or
OSM link (`features/search/mapLinks.ts`); short `maps.app.goo.gl` links carry no coordinates.
`geo.config` (`routers/geo.ts`) returns the map settings or `null` when `[config] geo-search` is off (the nav item
and the page hide). `[geo-search] tiles`: `raster` — public raster tiles (dev only), `pmtiles` — own Protomaps vector
tiles (`tools/geo/` builds the Europe+Russia extract, zoom ≤ 14). Local `pmtiles`/`assets` paths are served by the
server itself at `/geo/tiles.pmtiles` and `/geo/assets/*` behind the session (`geo-files.ts`; the browser reads the file
with Range requests); https URLs are fetched by the browser directly (dev). Vite proxies `/geo` like `/trpc`; the
production proxy must too. The MapLibre worker is wired via `?worker&url` + `setWorkerUrl` (its own `import.meta.url`
lookup breaks after Vite bundling). Map controls are restyled in `styles.css` under `.ft-map.maplibregl-map` (the
lazy chunk's CSS loads later, so equal-specificity selectors would lose).

The page once had a second tab «Фото ВК» (VK photos geotagged inside the circle, `photos.search`) — removed: VK no
longer supports that API. What is left of it is the image proxy the VK people search uses for avatars (images never
load from VK's CDN in the browser — VK is blocked in some countries and the CSP has no foreign image source):
`vk-photo-files.ts` serves `GET /geo/vk-photo/<sig>/<url>` behind the session, through `pages/outbound.ts`, images
only; the URL is HMAC-signed with a per-process key (`proxied` in `vk/photos.ts`), so only URLs that came in a VK
answer are fetched. The route exists whenever `[config] vk-search` is on, whatever `geo-search` says.

### VK search

`/search/vk` («Поиск по VK», `features/search/VkSearchPage.tsx`, `routers/vk.ts`, `apps/server/src/vk/people.ts`,
`@ft/shared` `vkPeople.ts`): people search of the old desktop d.s.Stalker (`D:\Projects\DSStalker\SRCs\svkapi.pas`,
`SearchUsers`) — `users.search` through the token pool: `q` (name), optional `birth_day` / `birth_month` /
`birth_year` (independent parts, `vkPeopleProblem` validates) and `hometown`; fields
`nickname,bdate,photo_100,contacts,city,country`, `count = 1000` (VK gives no more per query). `vk.config` is `null`
when `[config] vk-search = false` (default `true`) or the pool has no usable tokens — the nav item hides (asked
every minute). `vk.people` is an `activeProcedure` mutation; nothing is stored (no history, no snapshot), the result
lives in the page. Avatars go through `/geo/vk-photo` (`proxied` from `vk/photos.ts`; VK's placeholder pictures are
dropped). The page sorts (VK order / date of birth / last name), links a person to the attribute search
(«Фамилия Имя [дата]») and adds marked pages to a dossier's «Соцсети» via `AddPagesDialog`. The diag log line
carries counts and which refinements were set, never the name. Not run against live VK (blocked on the dev machine).
Second tab «Участники группы» (`?tab=members`, `vk.members`, `searchVkMembers`): the same `users.search` with
`group_id` — VK filters the community's members itself, so nothing is downloaded or stored (the desktop app pulled
the whole list with `groups.getMembers` into a local DB and filtered there). The group is a link, a short name or a
number (`parseVkGroupRef`), resolved by `groups.getById` (answer is an array in 5.131, `{ groups }` in newer
versions); the name is optional there. `VkGroupError`: `GROUP_BAD` (not a group reference), `GROUP_NOT_FOUND`
(VK errors 100 / 125, deactivated), `GROUP_NO_ACCESS` (15 / 203 / 7 on the search) → `VK_GROUP_*` in `lib/errors.ts`.
The name / date / city fields are shared by the tabs, each tab keeps its own result.

### Personal pages search

`/search/pages` (`features/search/PagesSearchPage.tsx`): a nickname **or e-mail** → links to the person's pages and
registrations, a TypeScript port of three OSINT tools (`apps/server/src/pages/`). The query is parsed by
`parsePagesQuery` (`@ft/shared`): an e-mail is searched both as an e-mail and by the nickname taken from the part before
`@` (`user+tag@…` → `user`); anything else is a nickname.
- **By nickname** — [Sherlock](https://github.com/sherlock-project/sherlock). `sites.json` is Sherlock's `data.json`
  verbatim (MIT, `LICENSE.sherlock`; refresh `npm run pages-sites-update`), `checkSite` in `check.ts` is the per-site
  verdict (`errorType` message / status_code / response_url, `regexCheck`, `urlProbe`, WAF fingerprints) — keep in step
  with `sherlock.py`.
- **By e-mail** — [holehe](https://github.com/megadose/holehe) + [blackbird](https://github.com/p1ngul1n0/blackbird):
  probe a site's register / password-recovery endpoint and read whether the address is taken. `email-sites.json` is
  blackbird's `email-data.json` verbatim (refresh `npm run pages-email-update`); `email-sites.ts` parses it and appends
  a small code-defined `EXTRA` set of holehe-style checks (e.g. Mail.ru) that are not in blackbird. `checkEmailSite` in
  `check.ts` ports blackbird's verdict (`eCode`+`eString` = taken, `mCode`+`mString` = free, `inputOp` sha256,
  `preCheck` cookie) — this is also holehe's method. Adding more holehe modules = new entries in `EXTRA`.
  The placeholder is blackbird's `{account}` (not Sherlock's `{}`), substituted with context-aware encoding
  (`fillAccount`: percent-encoding in the URL and form bodies, JSON escaping in JSON bodies — `user+tag@…` must survive).
- **Per-site fixes** — `site-overrides.ts` (`SITE_OVERRIDES`, keyed by the `sites.json` name, applied in `allSites()`):
  `disabled` drops a closed site from the list, `patch` replaces `Site` fields, `notFoundMsg` / `claimedMsg` are body strings that turn a standard «найдено» into
  «нет» (the probe becomes GET), `verify` is an arbitrary check after a positive verdict. Add a problem site there
  instead of editing `sites.json` (it is overwritten by `pages-sites-update`); an override for an unknown name is
  logged at startup. Bot-protection pages are detected by `isWafChallenge` from headers too (`x-amzn-waf-action`,
  `cf-mitigated`), which also covers HEAD probes — 7Cups answers 202 + AWS WAF challenge for every nick.
  Probes that submit a real registration (password in the body) or password-recovery form are flagged `sideEffect`
  (`isSideEffect`) and skipped unless `[pages-search] side-effect-probes = true`: they can create an account on the
  target's address or notify them. All probe requests go through `pages/outbound.ts` (`outboundFetch`): redirects are
  followed manually (≤5 hops, 301/302/303 → GET) and every hop must be http(s) to a public address (`isPublicIp`:
  only ipaddr.js `unicast`, IPv4-mapped IPv6 reduced to IPv4 — `[::ffff:7f00:1]` is loopback). Literal IPs are checked
  per hop; names are checked at connect time by the `lookup` of an undici `Agent`, so a second DNS answer cannot
  rebind to an internal address — hence `fetch` from the `undici` package, not the global one (its agent does not fit
  Node's bundled undici). Refusals are `OutboundBlocked` → status `unknown`, so a site cannot bounce the server to
  localhost, the DB, scanstore or cloud metadata.

`jobs.ts` runs all checks for a query (nickname sites + e-mail sites) through `concurrency` workers; each `SiteResult`
carries `by: 'username' | 'email'`, shown in the UI as «по нику» / «по e-mail». Jobs live in server memory (one running
per user, `MAX_RUNNING` per process → `PAGES_BUSY`, finished jobs live an hour → the section's own «История»; with
`[project-db]` the start and the outcome are kept in `transient_searches`, `adapters/postgres/transient-searches.ts`, so a finished job survives a restart and an unfinished one becomes cancelled). The browser never talks to the sites (CORS); `pages.job` is polled every second while `running` and returns
only `found` until the job ends. `pages.config` is `null` when `[config] pages-search = false`. Verdicts are heuristic
(a site that answers 200 for any input gives a false «найдено»; WAF pages → «защита от ботов»), and the site lists age —
refresh them periodically. Found pages go to a dossier's «Соцсети и ссылки» via `AddPagesDialog` (the `by` reaches the
source note).

### Google search (GHunt port)

`/search/google` (`features/search/GoogleSearchPage.tsx` + `Google*Result.tsx`, `GoogleParts.tsx`, `routers/google.ts`,
`apps/server/src/google/`): a TypeScript port of [GHunt](https://github.com/mxrch/GHunt) (AGPL-3.0 — see
`google/NOTICE.ghunt` for the file map and the upstream revision). Search-type tabs under the page title (`ModeTabs` in `common.tsx`, shared with the Telegram and fuzzy searches) are GHunt's
modules (`GOOGLE_MODES` in `@ft/shared` `google.ts`, with input parsers `parseGaiaId` / `parseDriveRef` /
`parseBssids` / `parseDalQuery`, `googleQueryProblem`, `normalizeGoogleQuery`, per-mode steps `GOOGLE_STEPS` and the
`GoogleReport` union discriminated by `mode`). `ghunt email` is not a button here: it is `huntGoogleEmail` in
`hunter.ts`, the «Аккаунт Google» part of «Поиск по Email» (old `?mode=email` links redirect there). `hunter.ts`
(`GhuntHunter.run(mode, …)`) dispatches:

- **gaia** (`ghunt gaia`): `lookupByGaia` (`/v2/people?person_id=`, answer in `personResponse[0]`) → Maps. No Play Games
  or calendar (they need the address); the UI offers to search on by the profile's e-mail.
- **drive** (`ghunt drive`, `drive.ts`): `drive/v2internal/files/<id>` with the «Google Диск» app OAuth token
  (`DRIVE_APP`); a `resourcekey` from the link goes in `X-Goog-Drive-Resource-Keys`. 404 / 403 «no access» = not found
  (not shared by link). Users from permissions + permissionsSummary, last modifying user, source app brand
  (`clientauthconfig.googleapis.com`, pantheon key, no auth), folder child count, comment authors.
- **geolocate** (`ghunt geolocate`, `geolocate.ts`): Geolocation API with the Maps JS sample key (Origin-bound), a dummy
  second AP when only one BSSID is given; address via Nominatim at `[google-search] reverse-geocode` (admin-configured,
  plain `fetch`, so a self-hosted one on the LAN works; empty = no address; the public OSM one warns off-loopback —
  the coordinates leave to it). The UI shows the point on the geo-search map and links to a leak search in that radius
  (only when `[config] geo-search` is on).
- **spiderdal** (`ghunt spiderdal`, `dal.ts`): BFS over Digital Asset Links statements (keyless), site + `www.` variant;
  unlike GHunt it is capped (`MAX_ASSETS` 150, `MAX_ROUNDS` 8 → `truncated`), an asset that did not answer is
  only counted (`failed`; all of them — an error, a captcha stops the crawl), then a Google Play HEAD per package
  (404 = private app).

Every part after the fatal first request is a `GoogleSection` (`ok` / `error` / `skipped`), so one failing does not sink
the report. Found e-mails and Gaia IDs (profile, Drive users, Hunter colleagues) carry a «search on» button
(`Searchable` in `GoogleParts.tsx`): on its own section's page it runs there (`GoogleRunContext` / `EmailRunContext` in
`googleSearch.ts`; `null` = no subscription, no button), elsewhere it navigates — e-mails to «Поиск по Email», Gaia IDs
to «Поиск по Google» (hidden when that section is off).

- **One service Google account** for gaia / drive and the e-mail part of «Поиск по Email». `google/account.ts` holds
  the one `GoogleSession` per process (`googleSession()`) and the shared queue `googleSlot(minIntervalMs, signal, fn)`
  both sections go through, so they never hit Google at the same time. The config holds only its Android master token
  (`[google-search] master-token`, `aas_et/…`; `npm run google-login` exchanges a one-time `oauth2_4/…` token from
  `accounts.google.com/EmbeddedSetup`, or takes a master token / GHunt Companion string / GHunt `creds.m`, validates it
  with a real People lookup of the account's own address and writes it to `config.ini`). `session.ts` derives
  everything else in memory: per-app OAuth tokens (`android.googleapis.com/auth`), web-session cookies (Chrome token →
  `OAuthLogin` uberauth → `MergeSession`) and the `SAPISIDHASH` header + web-client API key/Origin (`apiKeyHeaders` in
  `knowledge.ts`) for the internal web APIs. No OSIDs.
- **No master token**: `GhuntHunter` gets `session = null` and sends gaia / drive to `DemoHunter` (`demo.ts`; the e-mail
  part — `demoGoogleEmail`,
  fake query-deterministic reports; not found: addresses with `nobody`/`none`, Gaia IDs not starting with 1, file IDs
  with `none`); geolocate and spiderdal stay real. `google.config.demoModes` lists the faked modes; the banner shows
  only on those.
- **Hand-rolled pieces**: gRPC over `node:http2` (`net.ts` `grpcUnary` — Node's fetch is HTTP/1.1) and a minimal
  protobuf writer/reader (`proto.ts`; field numbers reach 3·10⁸, so tags are computed arithmetically, not with 32-bit
  shifts); a PNG decoder + average hash (`flathash.ts`) replacing PIL/imagehash for «default profile picture» — the
  photo is requested as a 64 px PNG (`=s64-rp`) and compared with two reference hashes (GHunt's old silhouette and the
  current `/a/default-user`, which GHunt's hash does not match).
- **`net.ts`**: `gfetch` never follows redirects (a redirect to `/sorry` = captcha → `BLOCKED`), enforces an allowlist
  of Google hosts and a per-request timeout; `apiError` maps a Google `{"error": …}` body to a `GoogleError`. Codes
  (`AUTH`, `BLOCKED`, `TIMEOUT`, `HTTP`, `PARSE`, `NOTFOUND`, `GEOCODER` — Nominatim, not Google; only `AUTH` / `BLOCKED` raise an alert about the service account) map to generic Russian texts for the user
  (`googleErrorText`); `AUTH` at login means an explicit refusal only (`loginError` in `session.ts`) — a 5xx or an empty
  answer is `HTTP`, so a Google outage raises no «new master token» alert. Google's actual answer goes to the server log as `google: …`. The profile-photo URL comes from
  Google's response, so it is fetched through `pages/outbound.ts`.
- **No `CheckCookie`**: GHunt validates the session with `accounts.google.com/CheckCookie`; Google now answers HTTP
  200 on a good session (used to be 302) just like on a bad one, so it can no longer tell them apart. The session is
  instead validated by its real use — `webApi` retries once on 401, dropping and regenerating cookies. Cookies are
  cached `COOKIE_TTL` (30 min). Play Games search returns gRPC NOT_FOUND (status 5) when the account has no player
  profile — mapped to `NOTFOUND` and treated as «no profile», not an error.
- **`jobs.ts`**: jobs like the pages search (run in memory, kept in `transient_searches`; an hour of «История», polled every second, shown in
  `ProgressDialog` by step), but strictly sequential (`googleSlot`) with `min-interval-sec` between runs, keyless modes included —
  one account and one server IP, and Google answers bursts with captchas and account locks. One unfinished job per user
  (a new search cancels it — in solo mode everyone is the same user), `MAX_PENDING` per process → `GOOGLE_BUSY`.
- **Live-verified against Google**: email and gaia on the service account itself. Drive, geolocate and spiderdal were
  ported 1:1 from GHunt but have not been run against live targets yet.
- Found links (Maps contributor page, calendar .ics, the Drive file, a Maps link to the Wi-Fi point, DAL sites and
  public Play pages) go to a dossier through `AddPagesDialog` (its `note` prop).

### Email search (GHunt + MOSINT)

The section is labelled «Исследовать Email» in the UI (sidebar group of its own, between the searches and the dossiers);
«Поиск по Email» in comments and older text is the same section.

`/search/email` (`features/search/EmailSearchPage.tsx` + `EmailReportView.tsx`, `emailSearch.ts`, `routers/email.ts`,
`apps/server/src/email/`, `NOTICE.mosint`): one e-mail address → one report combining `ghunt email` and
[MOSINT](https://github.com/alpkeskin/mosint) (MIT). The input takes only an address: `parseEmail` in `@ft/shared`
`email.ts` (RFC-ish syntax, lowercased, IDN domain → punycode, `mailto:` stripped) replaces MOSINT's verifier.
`emailDomainInfo` classifies the domain — `gmail` / `free` (built-in provider list) / `disposable` (built-in list of the
known temp-mail services) / `corporate` — and the checks depend on it (`skipReasons` in `email/report.ts`): RDAP, IP
geolocation and Hunter run only for a corporate domain; DNS runs always (for free providers the UI shows it compact).
`emailDomainTypo` / `emailTypoFix` (the `typo` check of deep-email-validator, i.e. mailcheck) suggest the intended domain
when the typed one is one or two edits away from a known provider or has a mistyped zone (`gmial.com`, `yandex.con`);
providers shorter than 7 characters are not compared. It is only a hint — under the input (click fills the fixed
address) and in the report's «Домен» row — never a refusal: a real domain may sit one letter from a known one.
Parts (`EMAIL_PARTS`, each an `EmailSection`: `ok` / `error` / `skipped` with a reason) run in parallel:

- **dns** (`dns.ts`, system resolver, nothing leaves to third parties): MX (provider by host — `MX_PROVIDERS`, Gmail vs
  Google Workspace), null MX, A/AAAA/NS/TXT, SPF (`all` qualifier, `include:`/`redirect=` → known senders), DMARC
  policy, records that got no answer in `failed` (the part fails only when none did; an empty field then means «unknown», not
  «none»), DMARC of the nearest parent domain when there is no own record (`sp=`, else `p=`; `dmarcDomain`), `spoofable` (no DMARC enforcement and SPF not `-all`, as EmailRep; `null` — unknown), verification TXT tokens → services.
- **mailbox** (`smtp.ts`, off by default — `[email-search] smtp-check`): does the mailbox exist — the method of
  [deep-email-validator](https://github.com/mfbx9da4/deep-email-validator) (MIT) ported, not installed: connect to the
  MX on port 25, EHLO (+ STARTTLS when offered), `MAIL FROM`, `RCPT TO`, no message sent. Added over the library:
  a second `RCPT TO` for a random name (accepted too → `catchall`, nothing can be said), 4xx and anti-spam 5xx are
  `unknown` (`greylist` / `blocked`), not «missing», a refused connection is `no-connect` (outbound port 25 closed),
  multi-line replies, only public IPs from DNS (`isPublicIp`). Verdict + reason are `EmailMailbox` / `MAILBOX_REASONS`
  in `@ft/shared`; connection trouble is a verdict, not a part error. `smtp-helo` should equal the server's PTR name,
  `smtp-from` a real address whose SPF allows the server; the target's mail server logs our IP. Verified against a
  fake SMTP server (12 scenarios) and one live Gmail «no such user» over STARTTLS.
- **rdap** (`rdap.ts`): rdap.org bootstrap via `pages/outbound.ts` (it redirects to the registry); the domain and its
  parents; `.ru`/`.рф`/`.su` have no RDAP → `null`. Replaces EmailRep's domain age without a key.
- **ipgeo** (`ipgeo.ts`): ipapi.co for the domain A and the primary MX host, public IPs only, sequential.
- **google**: `huntGoogleEmail` through `googleSlot` (note «в очереди к Google»); no master token → `demoGoogleEmail`
  without the queue, `email.config.googleDemo` shows the banner. Runs for every domain — a Google account can sit on
  any address.
- **sites**: the pages-search e-mail checks (`allEmailSites` + `checkEmailSite`, `[pages-search]` timeout / concurrency /
  side-effect setting) plus MOSINT's Instagram in `email-sites.ts` `EXTRA` (Twitter, Spotify are in blackbird's file).
  `eCode: 0` in an `EmailSite` = any HTTP status. «Free» needs the site's own sign of it (`emailVerdict`: `mString` /
  `mCode`, or `freeString` for the `EXTRA` ones); any other answer is `unknown`, «ответ сайта не распознан».
- **hibp** / **breachdirectory** / **intelx** / **pastes** / **emailrep** (`breaches.ts`), **hunter** (`hunterio.ts`):
  keyed services ([email-search] `*-key`; empty = skipped «нет ключа»). psbdmp is keyless but its domain no longer
  resolves (Nov 2026), so `pastes` defaults to `false`. IntelX polls results ≤10 s and terminates the search.
- **web** (`web.ts`): MOSINT scrapes Google SERP; Google gives no results without JavaScript, so the server scrapes
  DuckDuckGo's HTML endpoint (`parseDuckHtml`, `blocked` on its anomaly page); the UI adds manual-search links
  (Google, Яндекс, Bing, DuckDuckGo) that the user's browser opens.

`email/http.ts`: `xfetch` (global fetch, `redirect: 'manual'`, timeout + cancel, fixed hosts only), body size cap,
`EmailError` codes (`AUTH`, `LIMIT`, `TIMEOUT`, `HTTP`, `PARSE`, `NET`) → generic Russian texts (`emailErrorText`);
details go to the log as `email: <part> — …`. `email/jobs.ts`: jobs like pages (run in memory, kept in `transient_searches`; one running per user,
`MAX_RUNNING` → `EMAIL_BUSY`, an hour of «История» with a hit count); the view carries per-part state + note
(«Регистрации на сайтах: 12 из 15») and the report only once finished. Keys never reach the browser —
`email.config` returns only which parts are available. Verified live only with `info@example.com`; the keyed services
have not been run (no keys).

### Progress window

`components/ProgressDialog.tsx` is the modal for long processes (gauge, status line, elapsed time, «Отмена»; Esc =
cancel, no closing by clicking outside). Two ways to drive it: `<ProgressDialog>` with props when the state comes from a
polled server job (pages search, Google search, Email search, site archives — with `onHide` = «Свернуть»), or `useProcess()` + `<ProcessDialog>` for browser-side async flows — `run(title, fn)`
shows the window for the promise, `p.set()` moves the bar, `p.signal` goes into tRPC calls via the vanilla client
(`utils.client.x.mutate(input, { signal })` — `useMutation` has no signal), cancel rejects with `ProcessCancelled`
(`isCancelled(e)` — don't toast it). Used by `ExportDialog` (file/PDF), `ImportDialog` (upload chunks are determinate,
inspect/commit indeterminate; commit is not cancellable) and `TgPdfDialog`.

### Planned stop

`service-stop.sh` / `service-restart.sh` first run `tools/announce-stop.ts [sec = 15]`: a request to
`POST /internal/announce-stop` signed with the cookie secret (nginx does not proxy `/internal/`), then they wait and stop the
service (`now` as the argument skips it, Ctrl+C cancels both; a failed announcement never blocks the stop).
`apps/server/src/maintenance.ts` holds the state and the tabs' SSE streams: `/trpc/app.events` (session needed; `state`,
`ping` every 20 s, `bye` from `preClose`, which also ends the streams so they do not hold `closeHttp`) and the public
`/trpc/app.status` — under `/trpc/` on purpose, no proxy needs a new rule. Web: `lib/maintenance.ts` `useMaintenanceWatch`
(in `Root`) + `components/Maintenance.tsx` — countdown over everything (minimizes to a strip), then «Приложение обновляется…»
with the page `inert` until the server answers: same commit → queries are refetched and the page stays, another commit →
reload (a dirty graph first gets up to 10 s to save). Two 5xx probes in a row show the same screen without an announcement;
no connection at all does not (it is the user's network). Sessions survive. ARCHITECTURE.md §9.2.

### Long tasks

Hours-long operations live in a queue in the site DB, not in server memory (ARCHITECTURE.md §5.7): table `tasks`
(migration `20261206180000_tasks`), port `TaskRepo` (`adapters/postgres/tasks.ts`; `adapters/memory/tasks.ts` without
`[project-db]`), runner `apps/server/src/tasks/runner.ts` started from `index.ts` with the list of handlers. Kinds:
`list-search`, `list-fill` (site only), `pindex`, `pindex-search` and `pindex-list` (workers only); the short in-memory jobs (pages, Google, Email, site archives) are not tasks.

- A task has `params` (fixed at start), `plan` (a snapshot of the work, may be megabytes — read once per pickup by
  `tasks.plan(id)`, never selected with the task, erased at the end) and `progress` (page counters = resume point).
  A partial unique index allows one unfinished task of a kind per owner (`TaskBusy`).
- The runner claims queued tasks and running ones whose lease expired (`FOR UPDATE SKIP LOCKED`, `SLOTS` at once),
  renews the lease by a timer (60 s lease, 20 s beat — one step may wait minutes on the gateway) and writes progress
  and the result only `WHERE runner = <its name>`; the name is new for every process start, so a task taken over after
  a crash cannot be changed by the old runner (`beat` → `lost`). A step that writes elsewhere must first call `tasks.hold(id, runner)`
  in the same transaction and throw `TaskLost` when it is false. SIGTERM / SIGINT (`stopTasks`) puts its tasks back to
  `queued`; after a crash they resume when the lease runs out. `attempts` counts pickups after a crash and is reset by
  every saved progress — more than five in a row fail the task. An exception in a handler (usually one failed DB
  query) is not a result either: the lease is cut to `RETRY_MS` (5 s) and the task is picked up again through the same
  path (a worker gets `lost`); a refusal not worth retrying is returned by the handler itself (`StepFailed`). A runner
  that re-claims its own still-running task (DB down longer than the lease) does not start it twice.
- Cancel: a queued task is cancelled at once, a running one gets `cancel_requested` (seen at the next beat; the
  runner's own task is aborted immediately by `abortTask`).
- The result and the bot notification are written in one transaction (`TaskRepo.finish(…, notify)`), so the message is
  neither lost nor sent twice; no message for a cancelled task, one shorter than two minutes, or in solo modes.
- A kind is a `StepHandler` (`tasks/steps.ts`), so the site's runner and an external worker execute the same task:
  `open(task)` → `StepRun` (re-reads token, rights, plan; `context` = what the executor needs for the whole task),
  `run.next()` → `{ seq, total?, work }` (`total` = steps in the whole task, only for the percentage in the worker's window), `run.apply(seq, result)` (fold, write, counters — the result is foreign data,
  validate it; must be idempotent: the last step is repeated after a crash), `exec()` = the step done on the site,
  `capability` = what the executor must be able to do, `remote` = may go to workers. `stepTaskHandler(h)` adapts it
  to the runner's `TaskHandler` (`run(task, ctl)`), and the list of step handlers in `index.ts` feeds both
  `startTasks` and `registerWorkerApi`. No migration for a new kind: `kind` is text. Capabilities are `pindex` (below) and
  `gateway` (`tasks/gatewayWork.ts`: `work = { calls, maxFails }`, `result = { outcomes }`, `context` = gateway URL,
  the owner's token, intervals) — its shapes are part of the worker protocol.
- `pindex` (`search/pindex.ts`, work shapes `tasks/pindexWork.ts`, rules `@ft/shared` `pindex.ts` — a port of the
  Delphi `TDM.CalculatePIndex`, tests `tests/pindex.test.ts`): PIndex of the Telegram ID in a list cell, started from
  the cell menu (`features/lists/usePindex.ts`). `startPindex` itself fetches `comments.get` with the user's token (which
  marks a tracked user's comments as seen, like the ordinary search) and puts the texts into `plan`; a worker with
  capability `pindex` (its own `[pindex] api-url`) rates them by 10, the site adds the group-colour boost, sums and writes
  the sum into the row's PIndex column (-3…3 is the class of one text, a user's PIndex has no limit). Any failed text fails the task, nothing is
  written. The site cannot do this work: `startTasks` gets `pindexOnSite`, which only fails a task no worker took
  within 60 s or a worker dropped — a worker-only kind needs such a handler, or the task blocks the owner's next one forever.
- `pindex-search` (`search/pindexSearch.ts`, tests `tests/pindex-search.test.ts`): PIndex of a finished Telegram «Комментарии»
  search, started from the «⋯» menu of its result bar (`components/ActionsMenu.tsx` — a new action = an entry in `actions` of
  `TgJobView`; no entries, no button). Same steps as `pindex` (`RatingRun` in `search/pindex.ts`), but the texts come from the
  snapshot, not from the gateway, and the class of every comment is kept: `search_jobs.pindex` (`SearchPindex`, migration
  `20261230120000_search-pindex`; `marks` by `tgCommentKey`, −3…3 without the group boost, which counts only in `sum`; no key = not
  rated). `pindex.searchMarks` feeds `PindexPanel` (counts + filter, several classes at once) and the badge on each comment.
  Not exported (`.ftx`, PDF).
- `pindex-list` (`search/pindexList.ts`, tests `tests/pindex-list.test.ts`): the same for a whole list — operation «Расчет PIndex»
  (`PindexOperation.tsx`, `usePindexList.ts`). `plan` = distinct Telegram IDs with their rows; the site fetches each user's
  comments between steps and hands the worker empty steps (`texts: []`) while they load; steps are numbered by `progress.step`,
  no `total`. A user that fails keeps the old cell, five failures in a row stop the task. Without a worker it is not failed but
  goes back to the queue (`pindexListOnSite` → outcome `requeue`, `TaskRepo.requeue`) — a worker or site restart must not end it.
- **External workers** (`[config] workers`; migration `20261206200000_workers`: table `workers`, `tasks.site_after`):
  `worker-api.ts` registers `POST /worker/v1/{pair,hello,claim,tasks/:id/result,tasks/:id/beat,release}` (Bearer
  `<worker id>.<secret>`, sha256 in the DB, timing-safe compare; requests with `Origin` / `Sec-Fetch-Site` / a
  cookie are refused; failed pairings are rate-limited per IP and per process). `tasks/remote.ts` (`RemoteTasks`)
  runs the same queue rules for them: runner name `worker:<id>:<boot>` (`boot` = random per worker process start),
  lease + fencing, `settleTask` for the result and notification, per-task serialization, the `StepRun` kept in
  memory and reopened from the DB after a site restart, a result with an unexpected `seq` (a repeat after a lost
  answer) just gets the expected unit. `claim` is a long poll (≤ 25 s, woken by `wakeTasks` through `waitQueued`);
  the binding is re-read after a claim, so a worker revoked while it waited gets nothing. A task claimed again by the same runner name
  after a site restart (`prevRunner`) waits one more lease before it is issued — the worker is most likely still running it.
  A result body may be 64 MiB (`RESULT_BODY_LIMIT`); outcome `code: 413` = did not fit, not a gateway failure.
  A personal worker (`owner_id`) claims only its owner's tasks, a shared one (`owner_id NULL`) any — so only an admin
  (`users.isAdmin`, or the solo user) pairs or revokes a shared one (`routers/workers.ts`: `config` → null when
  off, `list`, `pair` → one-time code kept 10 min in `worker_pairings`, in memory without `[project-db]`, by `adapters/worker-pairings.ts`, `revoke`).
  Routing: if a worker for the owner was seen within `WORKER_ONLINE_MS` (60 s), the task is queued with
  `site_after = now + 30 s` and the site's own runner (`claim(…, { site: true })`) skips it until then; a released
  task goes back with `site_after = now`. The worker gets the owner's gateway token in `context` and calls the
  gateway itself; a clash with the site's own requests on that token is the gateway's code 5, which both retry.
  UI: `components/Workers.tsx` (opened from the user dialog), the running worker's name on the list-search card
  (`ListSearchJobView.worker`). The dialog also offers worker installers for download: `[workers] downloads-dir`
  (absolute; empty — no block) holds the files the server admin puts there, `WORKER_BUILDS` in `@ft/shared`
  `workerBuilds.ts` is the catalog (variant id → label + file name; so far `win-x64-gui` = `dsStalkerWorker_Install_win_x64.exe` — the installer, not the worker's own `dsStalkerWorker.exe`; a
  new variant = a line there + the file), `worker-downloads.ts` lists the present ones in `workers.config.builds`
  (size, mtime, sha256 cached per size + mtime) and serves `GET /trpc/workers.file/<id>` to any logged-in user —
  under `/trpc/` on purpose (no proxy rule; with WireGuard there is no public `/worker/`), the file name never comes
  from the request. Test: `tests/worker-downloads.test.ts`. nginx needs `location /worker/` (and no bot challenge in front of it); Vite proxies
  `/worker`. ARCHITECTURE.md §5.7.
- **Workers over WireGuard** (`[workers] transport = wireguard`, default `https`; `deploy/workers-wireguard/README.md`,
  design in dsStalkerWorker `docs/wireguard.md`): worker ↔ UDP relay VDS (DNAT + MASQUERADE into the `wgr` tunnel the
  LXC keeps open) ↔ interface `wgw` (`10.78.0.0/16`: `.0.1` site, `.1.0`–`.254.255` workers, `.255.*` invite entry
  keys). The routes then live only on a second Fastify at `10.78.0.1:<wg-api-port>` (`worker-listener.ts`, retries
  `listen` every 15 s until `wgw` exists); `workerOf` requires `request.socket.remoteAddress === workers.tunnel_ip`
  (and refuses tunnel workers over https). `workers.pair` returns `{ kind: 'invite', invite }` instead of
  `{ kind: 'code', code }`: `dsw1.` + base64url JSON with relays, the wgw key, the API address and a one-time entry
  private key (`workers-wg.ts` `Invite`; Node makes X25519 keys itself) plus, since invite `v` 2, a one-time pairing
  code `c` that the worker must send to `pair` as `inviteCode` (sha256 in `worker_pairings.code_hash`): the site knows
  an invite by its entry address, and the kernel may still map that address to the key of an earlier invite until the
  root unit applies the peers file. A worker older than 0.4.1 refuses a `v` 2 invite («обновите dsStalkerWorker»). `pair` over the tunnel is recognised by the
  entry address (`pairings.consumeEntry`), takes `wgPublicKey`, assigns a random `tunnel_ip` (Conflict
  `TUNNEL_IP` → retry, `WG_KEY` → 409) and answers `tunnel` + `relays`; `hello` adds `relays`. Peers: `WgPeersWriter`
  writes `[workers] wg-peers-file` (workers + revoked ones for 24 h + live entry keys) atomically on change and every
  minute; root `dsstalker-wgw-sync` (`.path` unit) validates every line and runs `wg syncconf`. The entry peer is
  held in the file from `consumeEntry` until 2 s after the `pair` answer (`WgPeersWriter.linger` — the answer travels
  through it, and any other rewrite of the file in between must not drop it). The sync unit has no start limit
  (`StartLimitIntervalSec=0`) and repeats until the file stops changing — systemd ignores a change that lands while
  the unit runs. Gateway proxy `GET /worker/v1/gw/<method>`:
  only `/ruleaks/v1/*`, `/tgcmnts/v1/*` and `/limits` (the `Sequence-Code` header is passed too), only from an
  active tunnel worker, token passed as is; `gatewayUrl` in `context` points to it unless `[workers] gateway-url` is set (https only, checked in `validate`) — then workers call
  the public gateway directly, bypassing the relay. An unreachable gateway is 503 `GATEWAY_UNREACHABLE` — on it the worker keeps polling a heavy search (a 502 with JSON ended it). Migration `20261220120000_workers-wireguard`. Tests: `tests/workers-wg.test.ts`, PG part in
  `p3`.
- **Worker file folder** (`worker-files.ts`; design: dsStalkerWorker `docs/local-storage.md`): a WireGuard worker with
  `[storage] dir` reports capability `files` in `hello` and its dswg serves that folder read-only on
  `<tunnel_ip>:8091` (`WORKER_FILES_PORT`), only to `10.78.0.1`. The site calls it itself (`workerFilesNet.base`,
  tests swap it for a local server): `list`, `stat` (`hash=1` → sha256 computed by the worker), `raw` (Range), `find`
  (moved file by size + sha256). Paths: `isWorkerPath` in `@ft/shared` = dswg's `validName`. Browsing/attaching — the
  worker's owner only (`fileWorker`: own, has `files`, online); reading an attached file — any dossier reader while
  that worker is online. Used by «Подключить готовый WACZ» → «Из папки файлов воркера» (`attachWorkerFile`,
  `startWorkerAttach`, `LinkArchive.storage = 'worker'`, file `workerId` / `workerPath` / `workerName`;
  `openRecordFile` → `locateRecordFile`). `workerPath` / `workerName` go only to whoever attached the file
  (`hideWorkerPaths` in `withRole` — folder names on someone's PC are not for every reader). Error codes `WORKER_*` (texts in `lib/errors.ts`). Tests:
  `tests/worker-files.test.ts`. Writing: only into the worker's `dsStalker/` subfolder (dswg `store.go`), at
  `dsStalker/<dossier>/<item>/<archive>.<pdf|wacz>` built from ids (`workerStorePath`; `STORE_PATH` = dswg
  `storeRel`): `putWorkerFile` (Content-Length + X-Sha256; `FULL` → `WORKER_STORE_FULL`), `deleteWorkerFile`,
  `listWorkerStore` (`workers.store`: used / limit / free). No DB table — dossiers are the truth: `dropWorkerSaved` on
  record removal, eviction in `attachRecord` and dossier delete; `reconcileWorkerStore` (files with no record, older
  than an hour and not being saved right now — `holdWorkerPaths`, any new caller of `putWorkerFile` must hold its paths; matched by path alone, since re-pairing gives the same computer a new worker id) 30 s after `hello` with
  `files` and every 6 h, only with the project DB. Attaching from `dsStalker/` is refused and the folder is not listed
  (`inWorkerStore`): the site deletes files there. A connection gets 8 s (`CONNECT_MS`), then `WORKER_OFFLINE`; a request without a body
  that broke on a reused connection (the worker was restarted) is repeated once on a new one. `workers.files` is a mutation
  so that folder names never get into a URL.

### Site archives

A dossier web link can be captured as **PDF** and/or **WACZ** (nothing else) by the separate service
RuLeaks.ArchiveBox (ArchiveBox fork in the same LXC, `D:\PyProjs\RuLeaksArchiveBox`; the API contract is its
`docs/ARCHITECTURE.md` §4.1 — keep `adapters/http/archivebox.ts` in step with it). Port `SiteArchiver` (`ports.ts`):
`HttpSiteArchiver` (`POST cli/add` with an explicit plugin list — `chrome,modalcloser,istilldontcareaboutcookies,ublock`
+ `pdf` / `archivewebpage`; poll `core/snapshots?crawl_id=…&with_archiveresults=true` until `sealed`; files read from
the service's disk: `output_dir` + `output_files` keys, never outside the snapshot folder; `DELETE crawls/crawl/{id}`)
or `DemoSiteArchiver` (no `api-key`: ~15 s of stages, fake PDF via `renderPdf` and a minimal WACZ; a URL with `fail`
makes the PDF fail). `deps.siteArchive = null` when `[config] site-archive` is off.

`archive/jobs.ts`: in-memory jobs driven by the server itself (not by browser polls — the progress window can be
hidden), sha256 per file when done, files kept `keep-min`, then the crawl is deleted from the service (also on cancel,
failure, «Удалить сейчас», timeout). Only the dossier's editors start a job, only for a link of that dossier (the URL
comes from the item); only the starter sees it and downloads. Limits: 2 running per user, 4 captures per process (a job already
`uploading` does not count), a finished job being saved by hand cannot be dismissed or evicted, a repeat for a
link already capturing returns that job. `routers/siteArchive.ts` (`config` → null when off, `start`, `job`, `list`,
`cancel`, `dismiss`); files: `GET /site-archive/<job>/<pdf|wacz>` (`archive-files.ts`; PDF `?inline=1`, WACZ download
only — it holds foreign pages with scripts). Vite and nginx proxy `/site-archive`.

UI (`features/dossiers/SiteArchive.tsx` + `siteArchive.ts`): «Архив страницы» format checkboxes in the add-web-link
dialog (save, then start, then the progress window), an archive icon on a saved link (`ArchiveStartDialog`), the
progress window (`ProgressDialog` with the new `onHide` = «Свернуть»), a status chip under the link (active job first,
else the last finished one, so a cancelled retake does not hide a ready archive) and the result dialog. Error codes
`ARCHIVE_*` / `DRIVE_*` are in `lib/errors.ts` (`codeText` for codes that arrive as a field). ARCHITECTURE.md §6.1.

«Открыть с сервера» (`siteArchive.preview`, `ScanEye` icon on a link, only with a player): a job with `preview = true`
— WACZ only, never uploaded to Drive (`saveToDrive` → `ARCHIVE_PREVIEW`), so dossier **read** access is enough; when
done `WebLinks.tsx` opens it in the player, closing the player `dismiss`es the job. `latestFor` skips previews (no
chip), its progress window has no «Свернуть». For links reachable only from the server's address (VPN otherwise).

Egress channels (exit nodes of the service — the site sees the node's address; fork's ARCHITECTURE.md §6
«Каналы выхода»): `siteArchive.channels` (service `GET ruleaks/channels`, 15 s cache in `archive/jobs.ts`, 404 from an
older service → `[]`); `start`/`preview` take an optional `channel`, checked by `resolveChannel` (unknown →
`ARCHIVE_CHANNEL`, none → the service default) and sent in `cli/add`. With 2+ channels the UI shows a «Канал» select
(`ChannelField`; `PreviewStartDialog` before «Открыть с сервера»), remembered in `localStorage` `ft.archiveChannel`; a
node that is down is marked. The channel `{name, label}` is kept in `ArchiveJobView.channel` and `LinkArchive.channel`.
`DemoSiteArchiver` has three fake channels (one down — its captures fail).

Permanent storage is the Google Drive of whoever captured the archive. Port `DriveStorage` (`ports.ts`):
`HttpDriveStorage` (`adapters/http/drive.ts`: OAuth code flow with `drive.file` + `openid email`, `prompt=consent`;
the app creates its own folder (`[google-drive] folder-name`) and a subfolder per dossier found by
`appProperties.ftDossier`; every file carries `ftDossier` / `ftItem` / `ftSha256`; resumable upload in one PUT; no
Picker, so the CSP is unchanged) or `DemoDriveStorage` (`adapters/memory/drive.ts`, no `client-id`). Connections:
`drive_accounts` table (`DriveAccountRepo`, refresh token sealed with AES-256-GCM by `token-secret`). Connected →
the job uploads right after capture (state `uploading`, `ArchiveJobView.drive`), then drops the crawl; otherwise
«Сохранить на Google Диск» in the result dialog (`siteArchive.saveToDrive`) while the files are still in the service.
The record is `LinkItem.archives` (`LinkArchive`, item JSONB) written only by `archive/save.ts`: the dossiers router
strips `archives` from `addItem`/`addItems` and keeps the stored ones on `updateItem` — a client-written record could
point at another user's file. `LinkArchive.url` is the captured page (old records get it when the link's address is
changed, `archivesOf`); when it differs from the link, the UI says the archive is of another page. Routes under `/site-archive/` (already proxied): `google/connect?back=` → Google →
`google/callback` (signed one-time `state` bound to the user; the only path `same-origin.ts` lets in cross-site),
`saved/<dossier>/<item>/<archive>/<format>` — any reader of the dossier, streamed from the owner's Drive after checking
`appProperties` and size, sha256 verified on the fly (mismatch aborts the transfer). `siteArchive.drive` /
`disconnectDrive` / `removeSaved` (trashes the files only when the Drive owner removes it). UI: `DriveLine` (connect /
«Сохранится на Google Диск …» / disconnect) under the format checkboxes, `SavedArchives` under each web link.
A ready WACZ captured elsewhere can be attached to a link instead («Подключить готовый WACZ» tab of the archive
dialog, `WaczAttachForm`; server `archive/attach.ts`, editors with active access): from the computer — `POST
/user-files/wacz/<dossier>/<item>` into the user's server quota (`storeWacz`; `storage = 'server'`), or a Google Drive
file shared «by link» (`parsePublicDriveLink`; `siteArchive.attachDriveLink` / `attachJob` / `attachCancel` — an
in-memory job downloads it once to check it and take size + sha256; `storage = 'drive-link'`, `publicDriveId`, the
file stays there and is read keyless by `archive/driveLink.ts`, hosts limited to Google's; its 60 s timeout is for
the response headers and for each next chunk of the body, never for the whole file); or a file in the folder of the
user's own WireGuard worker («Из папки файлов воркера» — see «Worker file folder» under «Long tasks»: not copied, read
over the tunnel, up to `WORKER_WACZ_MAX_BYTES` = 16 GiB; no PDF from one over 1 GiB — the print service's limit).
All are checked by `archive/wacz.ts` (`inspectWacz`: ZIP central
directory, `datapackage.json`, WARC entries; `WACZ_NOT_WACZ`), the first two capped by `WACZ_ATTACH_MAX_BYTES` (1 GiB), and
recorded with `attachRecord` (`archive/save.ts`); `LinkArchive.origin` marks them, `pageUrl` (the WACZ's
`mainPageURL`) is where the player starts. nginx `/user-files/` needs `client_max_body_size` ≥ 1 GiB for it; Cloudflare in front still refuses bodies over 100 MB (plan
limit) — the page then shows `WACZ_PROXY_SIZE` (attach such a file by a Drive link).
Without `mainPageURL` / `mainPageDate` (ArchiveWeb.page writes neither; its `created` is the session start) the
address and time of the record come from the first page of `pages/pages.jsonl`.
«Сведения» on a saved WACZ (`WaczMetaDialog` in `features/dossiers/WaczMeta.tsx`, `siteArchive.waczMeta`, any reader of
the dossier): `readWaczMeta` reads `datapackage.json`, `datapackage-digest.json` and `pages/pages.jsonl` by Range
(`rangeSource` over `openRecordFile` — `archive/recordFile.ts`, the one opener of a record's file for all three
storages, also used by the player), cached by the file's sha256. The signature is checked like ArchiveWeb.page /
authsign make it: ECDSA P-384 over SHA-256 of the `hash` string, signature r‖s base64, key SPKI DER — it proves only
that `datapackage.json` is unchanged since signing with that (anonymous, browser-made) key; resources are checked by
presence and size. «Проверить sha256 файлов» (`siteArchive.waczVerify` / `waczVerifyJob` / `waczVerifyCancel`,
`archive/verify.ts`, in-memory jobs, result cached by archive id + file sha256) streams every resource
(`verifyWaczResources`, `ZipSource.stream`) and compares its sha256 with `datapackage.json` — step 1 of the
wacz-auth spec; the whole archive is read, from Drive too (a read, so `authedProcedure` although a mutation). `bad`
means the content differs; a failed read of the archive itself must throw (job `failed`, not cached), never become
`bad`. The file is foreign: one ZIP entry is read once whatever `resources` repeats, inflating stops at the size from
the ZIP directory, pages beyond the shown 200 are only counted — keep such bounds when reading more of a WACZ. Shown as text, never as links (foreign data).
PDF of an attached WACZ's main page («PDF из WACZ» on a record with a WACZ and no PDF, or «Сразу сделать PDF главной
страницы» in the attach form; `siteArchive.waczPdf` / `waczPdfJob` / `waczPdfCancel`, editors with active access):
the WACZ is streamed to the ArchiveBox fork's `POST ruleaks/wacz-pdf?url&ts&layout` (its ARCHITECTURE.md §4.2 — keep
`HttpSiteArchiver.waczPdf` in step; Chrome there opens the page through wabac.js with the network locked, layout
`a4` | `single`), `archive/waczPdf.ts` runs the in-memory jobs one at a time (3 per user, 10 queued; a second order
for the same record gets the same job, another user's — `WACZ_PDF_RUNNING`; a job cancelled in the queue ends at
once), the page is `record.pageUrl ?? record.url` at `cdxTimestamp(record.at)`. The record, the rights and the file
are read again when the job's turn comes (`source()`), not taken from the order: the archive may be gone by then. The PDF goes into the record itself (`addRecordFile` in
`archive/save.ts`: rights, record and «no PDF yet» rechecked in the transaction — `WACZ_PDF_EXISTS`,
`ARCHIVE_RECORD_GONE`): the orderer's server quota first, else their Drive when the record is theirs and not on the
server; a record may thus mix storages per file. Codes `WACZ_PDF_*`; an older service (404) → `WACZ_PDF_UNSUPPORTED`.
Where to save is checked before printing (`waczPdfRefusal`, the same order as `save`); reading the WACZ and the service's own
work have separate time limits (`WACZ_PDF_LIMITS`): a slow or broken source is `WACZ_PDF_SOURCE` and raises no alert.
The in-memory archive jobs (Drive-link attach, sha256 check, PDF from WACZ) are lost with a server restart: the job
query then answers `null`, and the web hooks (`useWaczAttachJob`, `useWaczVerify`, `useWaczPdf`) turn that into a
failed job with `JOB_LOST` (`ARCHIVE_JOB_LOST`) — a new job hook must do the same, or its window waits forever.
Tests: `apps/server/tests/wacz.test.ts` (a local fake server stands in for Google — `setPublicDriveBase`).
Archives are not in `.ftx` export or the PDF report.

Where a capture is saved is the user's choice («Куда сохранить», `TargetField` in `SiteArchive.tsx`; `ARCHIVE_TARGETS`
in `@ft/shared`; `start` takes `target`, absent = the old rule «Drive if connected»; remembered in localStorage
`ft.archiveTarget`): `download` (nothing saved), `server`, `drive`, `worker` (own file worker, online; `workerId` in
`start` / `save`, remembered in `ft.archiveWorker`; `useTargetChoice` returns the whole `TargetChoice`).
`siteArchive.save({ id, target, workerId? })` saves a finished job from the result dialog (it replaced
`saveToDrive`). `archive/save.ts` `saveArchive(deps, target, …)` writes the record for all; `LinkArchive.storage`
(`'drive'` when absent) says where the files are, a file has `driveFileId`, `storeId` or `workerId` + `workerPath`
(`workerSaved: true` — the site saved it and deletes it with the record; without it — the user's own attached file).
Server storage (`[userstorage] store-dir`; migration `20261211120000_archive-store`; port `ArchiveStoreRepo`,
`adapters/postgres|memory/archiveStore.ts`; disk layer `archive/store.ts`): a file is
`<store-dir>/<owner id>/<archive_store_files.id>.<pdf|wacz>` — the path is built only from ids. Space is charged to
whoever captured the archive: `reserve` checks the owner's quota and the total limit under one advisory lock and
inserts `reserved` rows (`StoreRefused`: `STORE_DENIED` / `STORE_QUOTA` / `STORE_FULL`; `statfs` free space vs
`min_free` is checked before it), the file is copied to `.part` with size + sha256 verified, renamed, then `commit`;
any failure removes files and rows, `reserved` rows older than an hour are swept, and so are archives stored over an hour ago that no
record of a live dossier refers to (`dropOrphanArchives`). Quotas:
`archive_store_settings` (one row: default quota — 0 = denied until the admin allows, total limit, min free) and
`archive_store_quotas` (own quota per user; no row = default). `siteArchive.storage` gives the user's view
(`off` | `denied` | `ok`, used, quota). Files are served by the same `saved/…` route and the WACZ player
(`openStored`: the row must belong to that link and match the record's size and sha256). Space is freed at once when
the archive record is removed (by any editor — unlike Drive files), evicted (over 50 per link), or the link / dossier
is deleted or overwritten by import (`dropDossierStore`); lowering a quota deletes nothing. Quotas may not promise
more than the volume has: the unused parts of all quotas (`storePromisedBytes`) must fit into free space minus 20 GiB
(`STORE_QUOTA_RESERVE_BYTES`, `storeQuotaFits` in `@ft/shared` — the page and `setSettings` / `setQuota` both check,
`BAD_REQUEST STORE_OVERCOMMIT`; lowering is always allowed, no check when the free space is unknown). Admin: «Настройки» →
«Хранилище файлов» (`features/admin/ArchiveStore.tsx`, `admin.archiveStore.get | setSettings | setQuota`; the tab
shows when `admin.config.archiveStore`). The quota table has the same user search field as the activity table (`useUserSearch`). Backup of the directory is the server admin's job. ARCHITECTURE.md §6.1.

WACZ viewer: ReplayWeb.page 2.5.6 (AGPL-3.0, unmodified `replay/ui.js` + `replay/sw.js` from the npm package; version
and sha256 in `apps/waczplayer/NOTICE` — never edit them, configure only through attributes in `player.js`) on its own
subdomain (`[site-archive] player-url`, empty — no «Просмотр» button). The page is `apps/waczplayer/public`, served by
the subdomain's nginx straight from the repo (`deploy/nginx/waczplayer.conf.example`; own CSP with `connect-src 'self'`,
no X-Frame-Options, `frame-ancestors` = the site). `siteArchive.playerLink` → `https://waczplayer…/#t=<token>&url=…`:
the token (`archive/player.ts`, HMAC on the cookie secret, bound to the viewer, `player-link-min`) sits in the
fragment; the player fetches `/wacz/<token>/archive.wacz` from its own origin (nginx proxies `/wacz/` to the app, so the
same-origin hook passes it), rights re-checked per request, Range supported (`ArchiveFile.open(range)`,
`DriveStorage.open(…, range)`). `player.js` registers the same service worker (`replay/sw.js?serveIndex=1`, scope
`/replay/`) and mounts `<replay-web-page>` only once it is active — otherwise the first visit's `/replay/` frame hits the
server. Dev: `[site-archive] player-port` starts a second Fastify on 127.0.0.1 (`player-server.ts`, same headers as the
nginx block); `DemoSiteArchiver`'s WACZ really plays (gzip WARC record, CDXJ index). The Claude browser pane allows a
service worker only on a registered preview origin — attach the player port as a `url` preview before testing there.

### Lists

«Списки» (sidebar hint «пакетные операции», `/lists`, `/lists/$id?tab=structure|data`): named tables of typed columns
for batch work. `@ft/shared` `lists.ts` holds the schemas and the cell rules: a column type is an `ATTR_TYPES` key or
an auxiliary one (`LIST_AUX_TYPES`: `text`, `textlist`, `flag`, `color`, `pindex` — «PIndex», a signed whole number (≤ 9 digits) or empty, the cell colour follows its range: `pindexColor`); a cell is always a string (a `textlist` cell
is its unique items joined with `; ` — `textListItems` / `joinTextList`, a `;` inside an item becomes `,`; the grid
shows one item per line, so row heights vary and `DataTab` windows rows by prefix sums; `'1'` for a flag, `#rrggbb`
for a colour mark, empty ones are not stored — `normalizeListCell`, `applyListCells`, `rowsForColumns`,
`parseClipboardTable`). A cell's manual fill is one more entry of the row's `cells` under `listFillKey(<column id>)` = `fill:<id>` (no migration; written by the same `setCells`,
allowed in a `locked` column, impossible for `color` / `pindex` — `listFillable`), so code walking over `cells` must expect such keys (`listCellType`); what to show —
`listCellFill`, text colour on it — `listFillInk` (grid, PDF, Excel). Test: `tests/list-fill.test.ts`. Access is like dossiers (`private | shared | public`), tags from the users' dictionaries.
`routers/lists.ts`: properties and structure are versioned (`update`, `saveColumns`), row edits are not
(`addRows` / `setCells` / `removeRows` answer only `{ version, updatedAt }` and do not raise the version — a running
list search writes rows for hours and must not turn a tag or title edit into `VERSION_CONFLICT`; rights are checked on
`head()`, the list without rows). Storage: `adapters/postgres/lists.ts` with `[project-db]` (migration `20261206120000_lists`:
`lists` with the columns as a jsonb array, `list_rows` = jsonb `cells` + fractional `position` so a middle insert
touches no other row (renumbered when the gap is exhausted), `list_shares`, `list_tags`; row id is the PK and inserts
are `ON CONFLICT DO NOTHING`, so a repeated request adds nothing), otherwise `adapters/memory/lists.ts` (lost on
restart, each user gets a fictional demo list on first access). The port takes `tagIds` like dossiers. Up to
`LIST_MAX_ROWS` = 100 000 rows; `lists.get` still returns the whole list (no row paging — ~24 MB JSON at the limit).
Web: `features/lists/` — `ListsPage` (like the investigations
list), `ListPage` (header + tabs), `StructureTab` (draft of columns, saved by a button, warns about erased values; the draft
lives in `ListPage`, so switching tabs keeps it, a dot on the tab marks it, and columns added to the list meanwhile join it — `draftColumns`; structure templates —
`StructureTemplates.tsx`: personal sets of column titles and types in `settings.listTemplates`, no table, ≤ 50;
`applyListTemplate` in `@ft/shared` puts one into the draft, replacing the structure or adding the missing columns — a
column with the same shown title and type keeps its id, hence its data; `StructureFromList.tsx` does the same with the
columns of another readable list; the slider button of a column opens `ColumnProperties.tsx` on the right — extended properties, so far
«Неизменяемая» = `ListColumn.locked` (optional key in the columns jsonb): its values are never written — by hand, paste, import, dedupe or a list
search (`listOpenColumns`; `BAD_REQUEST LIST_COLUMN_LOCKED` in `setCells` / `addRows`), rows can still be deleted; any new writer of cells must respect it),
`DataTab` (Excel-like grid: one active cell, keyboard, a right-click cell menu (`CellMenu.tsx`, a new action = an entry in `menuItems`;
«Поиск в Telegram» of a Telegram ID column — `listCellTgUser`, ID or nick → `/search/telegram?mode=comments` with the same way back;
«Поиск по атрибуту» — `listCellQuery` → `/search?kind&q&list=<id>&row&col&top&find`: `BackToList` and the browser's Back return to the same cell, first visible row
and table filter, `ListPlace` in `lists.ts`), paste of a TSV table from the clipboard, windowed rows),
`lists.ts` (`useListOps`: optimistic cache update + sequential requests), `rowQueue.ts` (the queue, one per list,
outside components: while it is not empty `lists.get` is not refetched, and whatever replaces the whole list —
structure, import — goes through `queue.run`; change the cache only with `queue.patch`). Data-grid column widths come from the
column type (`columnWidth` in `lists.ts`: a date or a number is narrow, a name wider, an address widest; a text /
text-list column takes the width of the attribute guessed from its title — `guessListField`); the user drags the
header border (double click fits the content, «Сбросить ширины» returns the defaults) and the widths are remembered
per list in localStorage `ft.list.widths.<list id>` (`useColumnWidths`) — a per-browser view setting, not list data. `lists.exportXlsx` (authed, read access;
«Excel» button in the list header) → `xlsx/listBook.ts`: the whole list as a sheet (text cells, flag = «да», colour
mark = cell fill) plus an «О списке» sheet; long loops of
the xlsx writer yield to other requests through `breather()` (`breathe.ts`). Import («Импорт» button, editors only → `ImportXlsxDialog.tsx`) is
browser-only, no new procedures and no library: `xlsxRead.ts` reads the `.xlsx` (own ZIP reader +
`DecompressionStream('deflate-raw')` + `DOMParser`; shared/inline strings, numbers, dates by cell format, booleans,
solid cell fills; sheets and shared strings are unpacked and parsed in 1 MiB portions with pauses — `elements` — under
book-wide limits on bytes and rows, so an inflated file cannot hang the tab), `importXlsx.ts` maps file columns to list columns (`defaultTargets` by header = column title, a
list without columns gets new columns typed by header/content; `planImport`), the dialog lets the user pick per file
column an existing column, a new column of a type, or skip; then `saveColumns` (new columns) + `addRows` in chunks
of 1000 inside `useProcess`. Rows are only appended; an exported file imports back without manual mapping.
A file that is not an Excel workbook is read as CSV: `CsvSettings.tsx` first asks for the encoding, the delimiter and
whether the first row is headers (all guessed, `csvRead.ts`) over a preview of the first 100 rows, then the same mapping
step follows (`readCsv` returns the same `XlsxSheet`). Quoting rules — `parseDelimited` in `@ft/shared`, shared with the
clipboard paste. Tests: `apps/server/tests/list-csv.test.ts`.
Operations tab (`?tab=operations`, `OperationsTab.tsx`: operations on the left, settings on the right; a new one = an entry in
`OPERATIONS` + its settings component): the operation is a pure function in `@ft/shared` `listOps.ts`, used by the page
for the preview and by the server through `DataListRepo.rewriteRows` (one transaction, structure version checked, not
raised). So far «Дедупликация» (`lists.dedupe`, `dedupeListRows`, `DedupeOperation.tsx`): rows with one value of a column
merge into the first; each other column takes the first non-empty value or joins the distinct ones with a separator —
and «Сортировка» (`lists.sort`, `sortListRows`, `SortOperation.tsx`): columns by priority with a direction, saved as the
rows' `position`; empty values last either way — and «Расчет PIndex», a long task instead of a rewrite (`pindex-list`, «Long tasks»);
its entry is disabled with the reason until the list has both columns and a capable worker is online; «Заливка цветом по условию»
(`FillOperation.tsx`, `fillListEdits` → ordinary `setCells`): checked / unchecked rows (`checked` lives in `ListPage`) or a special
condition by column type (`LIST_FILL_SPECIAL`). The FunStat one («Большая разница количества комментариев с FunStat», Telegram ID columns) is a
long task `list-fill` run by the site only (`search/listFill.ts`, `routers/listFill.ts`, `tests/list-fill-job.test.ts`): the gateway's `comments.summary`
count (`SearchGateway.tgCommentCount`) against FunStat's `messages_count`, threshold `funstatGapBig`; no answer after three tries stops the
task at that row, by the user's decision; only a user hidden in FunStat (403) is skipped and counted (`hidden`). Tests: `apps/server/tests/list-dedupe.test.ts`, `list-sort.test.ts`. A cell with line breaks is multi-line in the data grid (`cellLines`).
ARCHITECTURE.md §7.4.

### Trackings

«Отслеживания» (`/trackings`, below «Списки» after a divider; tabs like the attribute search, so far only «Комментарии в
Telegram»): the gateway's `/tgcmnts/v1/trackings.*` (its CLAUDE.md, «Trackings»). The gateway keeps the list, per API
token (≤ 1000); the site stores no copy. `routers/trackings.ts`: `list` / `check` / `remove` / `seenAttrs` (authed),
`add` / `freeze` (active); `SearchGateway.tracking*` in both adapters (`MemoryGateway` invents something new 20 s after
a view); `GatewayError` lives in `ports.ts`. Things that are not obvious:
- Comments and reactions become «seen» when a `comments.get` / `comments.likes` answer reaches the token — i.e. by the
  ordinary Telegram search, whoever runs it with that token. A name / nick / phone change is reported by
  `trackings.check` **once**, so the server keeps it in `users.settings.trackedAttrs` (tgid → time; not in
  `UserSettingsPatch`) until `seenAttrs`. The gateway's `trackings.check` is called only by `checkTrackings` (`apps/server/src/trackings/changes.ts`); do not call it
  anywhere that drops its answer.
- Background check (`trackings/watch.ts`, every 30 min, first one a minute after the start; not in solo modes): every user
  with a valid token, one after another, whether the site is open or not; news goes to the companion bot
  (`notify/trackings.ts`: counts only, no IDs). Skipped while the user's «Отслеживания» page is open — it polls
  `check` every minute (`pageChecked`; a background tab does not poll). `users.settings.trackedKnown` (`<tgid>:<kind>` →
  change time | viewed-up-to point) holds what the user has already seen on the page or been told: a message is sent
  once per tracked user and kind until the data is viewed, not for every new comment. Survives a restart.
  A refusal to one user (401 and other business codes) does not stop a round; three outages in a row do, and the next
  round starts with the user after the one it stopped at.
- `trackings.add` on an existing tracking clears its `notify_alias`, so `add` reads the list first.
- Times are the gateway database's local time, shown as they come (`fmtUtc`), not converted.
- `TrackButton` (`features/trackings/`) on the Telegram search result bar adds / removes the searched user; there is
  none for the full-text search, which has no single user. A paused tracking counts as tracked.
- `list` adds `dossiers` to each row — those the user may read that hold the ID as a `tgids` attribute
  (`DossierRepo.attrs`, compared with `attrValueKey`); `DossiersButton` is a link for one, a menu for several.

ARCHITECTURE.md §7.5.

### Document scans

Leak tuples carry `scans` — uuids in scanstore-api-gate (`D:\GoProjs\scanstore-api-gate`, API in its README; the
gateway answers them as `prm = 'scan'`). Not a `LEAK_FIELDS` attribute: «Поиск по атрибутам» shows them in a separate
box (`features/search/ScansBox.tsx`, thumbnails + full-screen viewer with ←/→, rotate, save to file, copy as PNG, save to a dossier's media via `SaveScanDialog.tsx` — data URL, album «Сканы документов», source `document` `scanstore:<uuid>`) and as a «Сканы документов» chip in the
field filter. The browser never talks to scanstore: `scan-files.ts` proxies `GET /scans/<uuid>` with the site's
`[scanstore-api] token` (session required, subscription not checked; ETag/304 passed through), `scans.config` /
`scans.meta` (`routers/scans.ts`, metadata without `metainfo`, cached forever — scans are immutable) give captions.
Vite proxies `/scans`; the production proxy must too. Every `/scans` request is logged as `scans <uuid> → <status> …` (401 reason, upstream error, bytes sent); a failed
thumbnail re-fetches its URL and shows the HTTP status/type. The startup log and `/health` carry the version and commit (`version.ts`); the version is `APP_VERSION` in
`packages/shared/src/version.ts` (bumped by hand on release, also shown on the login screen), not the package.json versions.

Photos of persons are the same thing from photostore-api-gate (`D:\GoProjs\photostore-api-gate`, `[photostore-api]`): key
`photos` of a tuple (gateway API 13), served at `/scans/<jobId>/photo/<uuid>` — under the `/scans/` prefix on purpose, so no
proxy needs a new rule. `LeakImageField` (`scans` | `photos`, `@ft/shared`) names the kind everywhere: `permitsScans(…, field)`,
the filter chips, the step-2 fields, the PDF options. Both are shown together — one `ScansBox` (photos first within a
record), one viewer, one PDF section. Photos have no captions: their `/meta` (face vectors) is never requested, and the
store keeps no two files with one sha256. Saved to a dossier they go to the album «Фото персоны», source
`photostore:<uuid>`. ARCHITECTURE.md §5.2.

### Users and tokens (auth = internal)

Users and tokens live in the site DB (ARCHITECTURE.md §4.3): migration `20261128120000_users-tokens` — `users`
(`tg_id`, `admin`, `tester_level`, `token_id` → `tokens.row_id`) and `tokens` (`token` uuid, `descr`, `disabled`,
`valid_to` date). No subscriptions: a valid token is full access (`PgUserAccess`, `adapters/postgres/access.ts`) — a
token, not disabled, `valid_to` NULL or ≥ today UTC (inclusive); reasons «Токен не установлен», «Токен отключен
администратором», «Срок действия токена истёк …». `InternalBridge` (`adapters/internal.ts`, the `BotBridge` port — the
name is historical) reads access and the gateway token from there and holds the dev-login nonces. The site only reads
these tables (it writes a user's name, nick and settings); tokens are created and bound by dsStalker-bot, which also
sends the login link (ARCHITECTURE.md §4.0) only to a user with a valid token. The gateway checks tokens against its
own `[tokens-db]`, not the site DB.
Sharing (`share` of dossiers / investigations / lists) takes `target` — a @username, a `t.me/` link or a bare
Telegram ID (`parseShareTarget` in `@ft/shared` `shareTarget.ts`: digits only = ID, a Telegram nick never is;
`findRecipient` in `notify/share.ts` → `BAD_SHARE_TARGET` / `USER_NOT_FOUND` / `USER_NOT_FOUND_TG_ID`). The bot creates
the `users` row with no nick, which the site learns only at the first login, so the ID reaches users who never logged in.
Last activity: `user_activity` (UNLOGGED, one row per user; migration `20261209120000_users-admin-activity`) —
`seen_at` = last request of any kind, `at` / `operation` = last tRPC procedure the user ran (name only, never the
input; job polls and shell queries (`*.config`, `auth.*`) excluded — `POLL` in `apps/server/src/activity.ts`). `noteActivity` in `authedProcedure` marks it in
memory, a timer writes the batch every 10 s through `ActivityRepo` (`deps.activity`, `null` without `[project-db]`).
It tells who is working right now (when to deploy, whom to warn through the bot). ARCHITECTURE.md §4.3.
Admin section «Система» (`/admin`, `features/admin/AdminPage.tsx`, `routers/admin.ts`): for `users.admin` (or the solo
user) — `isAdmin` / `adminProcedure` in `trpc.ts` (others get `NOT_FOUND`, `admin.config` → `null`). Its first tool is
the activity table; the search field above it (`features/admin/userSearch.ts` `useUserSearch` + `UserSearch.tsx`,
shared with the storage-quota table) filters the loaded rows by name, @nick or Telegram ID, and a UUID in it is a site
user id or, when the table has no such user, a token — it finds the user the token is issued to (`admin.userByToken` — a mutation,
so the token is neither in a URL nor in the query cache, never logged or returned; `ActivityRepo.byToken`, the table
then shows only that user; `BAD_TOKEN` when the text has no UUID; actions and «select all» apply to the visible rows only); its rows have checkboxes and «Сообщение отмеченным» sends the admin's plain text to the marked
users through the companion bot (`admin.message` → `deps.notifier`, limits in `@ft/shared` `admin.ts`; hidden when
there is no notifier — solo modes; the log gets counts only, never the text). «Включить / Выключить диагностику»
(`admin.setDiag`) sets `settings.diag` of the marked users (a «диагностика» tag in the row): detailed logging for
that user only — `apps/server/src/diag.ts`. `UserSettingsPatch` omits `diag`, so a user cannot set it. With it
on, lines prefixed `diag <user id> |` carry every tRPC procedure of the user (name, time, outcome — never the input;
successful polls skipped) and the per-minute list-search time report (not logged at all otherwise). In a request use `ctx.user.settings.diag`, in background work `diagOn(deps, userId)`
(cached 30 s); new verbose logging belongs behind it. The entry is the `version X` label at the bottom of the expanded sidebar (plain text for
non-admins; a wrench icon when the sidebar is compact). The page has two sections side by side in its header
(`?section=`): «Система» (tools) and «Настройки» with tabs (`?tab=`) — a new admin tool or settings tab goes there.
First settings tab — «Нативные токены API VK» (`features/admin/VkTokens.tsx`, `admin.vkTokens.*`, table `vk_tokens`,
migration `20261209180000_vk-tokens`, port `VkTokenRepo`, memory adapter without `[project-db]`): a pool of VK user
access tokens for the server's future calls to api.vk.com. The token value never goes back to the browser
(`VkTokenView.tokenMask`, `maskVkToken`) and is never logged; it can be replaced, not read. The input also takes a
whole `…#access_token=…` URL (`parseVkToken` in `@ft/shared` `vkTokens.ts`). Check = `users.get` with no params
(`vk/check.ts`, API 5.131, token in the POST body — the method of `D:\PyProjs\vk_friends\crawler.py`): owner → `ok`,
VK error 5 / 27 / 28 → `invalid`, any other error, timeout or no connection → `error` (says nothing about the token);
run on create, on token replace and by the row / «Проверить все» buttons. `[vk-api]` (`api-url`, `timeout-sec`) —
VK is blocked in some countries, so the dev machine may need a VPN while the production server reaches it directly.
The check and the error codes were verified against live api.vk.com and dev.vk.com/ru/reference/errors (2026-12-09);
a user token is limited to 3 requests per second (error 6), flood answers are 9 / 14 (captcha) / 29.
**Every server request to VK goes through the pool** — `deps.vk.call(method, params)` (`vk/pool.ts`, `VkPool`; one
HTTP request + error classes in `vk/request.ts`: `vkRequest`, `vkErrorKind`). Rotation: among enabled tokens whose
state is not `invalid` / `captcha` / `validation` it takes the one whose next free moment is earliest. Rate: one
request per `[vk-api] min-interval-ms` per token (500 = 2/s, never below 334), re-checked against the real send time;
the admin's check takes the same slot (`slot()`). Reactions: 6 → the token is paused (1 s doubling to 30 s, reset by a
success) and the request goes to another; 9 / 29 → the *method* is held for that token (1 h / 24 h, in memory); 14 /
17 → state `captcha` / `validation` (migration `20261209200000_vk-token-states`), 5 / 18 / 27 / 28 → `invalid` —
written to the DB, alerted (`vk:token-out`), back in work only after the admin's «Проверить» succeeds; 1 / 10 →
retry; any other code is the request's fault → `VkError('API')` to the caller. No usable token → `NO_TOKENS`
(alert `vk:no-tokens`). Runtime counters (`VkTokenUsage`: requests, pause, held methods) are per process and shown in
the table's «Использование» column; «Пробный запрос» (`admin.vkTokens.probe`) sends `users.get` through the pool.
Admin mutations must call `deps.vk.invalidate()` / `forget(id)` — the pool caches the token list for 15 s.
Second settings tab — «JWT токены FunStat» (`features/admin/FunstatTokens.tsx`, `admin.funstatTokens.*`, table
`funstat_tokens`, migration `20261215120000_funstat-tokens`, port `FunstatTokenRepo`, rules in `@ft/shared`
`funstatTokens.ts`): tokens of the FunStat API (database of Telegram comments; swagger
`https://funstatbot.info/swagger/index.html`, GET only, `Authorization: Bearer`). Same secrecy rules as the VK tokens;
each token has its own `rate_limit` (requests per second, default 20) and `expires_on` (inclusive, UTC; the dialog fills
it from the JWT's `exp`). **Every server request to FunStat goes through the pool** — `deps.funstat.get(path, params)`
(`funstat/pool.ts`, `FunstatPool`; one HTTP request in `funstat/request.ts`): a FIFO queue, the token that is free
first, even spacing of 1/X s and never more than X sends in any one-second window. The admin's token check skips the
queue and takes a slot of that very token (`reserve`). 401 → `invalid`, out of work (alert
`funstat:token-out`), another token; 429 → pause; 403 is ambiguous → retried after 1 / 3 / 5 s (as
`D:\PyProjs\FunStatTgIdsMsgCnts` does); anything else, a lost answer included, is **not** retried — many methods are paid
(the «COST» in the swagger summaries). Errors are `FunstatError` → `FUNSTAT_*` in `lib/errors.ts`. Admin mutations must
call `deps.funstat.invalidate()` / `forget(id)`. `[funstat-api]`: `api-url`, `timeout-sec`. `routers/funstat.ts` `userCounts` (`funstat/counts.ts`: the free `messages_count` + `groups_count?onlyMsg=true`, answers cached 1 h in memory, errors not; `null` = no usable token) feeds the «В FunStat сообщений …, групп …» line under the result of the Telegram «Комментарии» search; the query goes with `trpc: { context: { alone: true } }` — outside the tRPC batch (`main.tsx`), so a slow answer holds nobody up; the other user of the pool is the Telegram «Пользователи по имени» search (`search/tgNames.ts`);
the token check works on production with a real token (2026-12-15), 429 / 403 were only seen on a fake server. Tests: `apps/server/tests/funstat.test.ts`.
Bot notifications: port `UserNotifier` (`deps.notifier`) — `PgNotifier` inserts into the bot's queue
`bot_notifications` + `pg_notify` in one query, `LogNotifier` without `[project-db]`, `null` in solo modes. `share`
of dossiers / investigations / lists calls `notify/share.ts` (`notifyShared`): new access or changed rights, in the
recipient's `settings.lang`; never the object's title (a dossier title is usually a leaked name and the text goes to
Telegram); a queue error is logged and alerted, the share stands. The bot-DB bridge (`[bot-db]`, `BotDbBridge`, `TransitionBridge`, `Access.forced`)
is gone.

### Web conventions

- Theme tokens are in `apps/web/src/styles.css` (`@theme`): black background, mint `#2EE0AC`, JetBrains Mono + Manrope;
  border radii are deliberately 3× smaller than Tailwind defaults. Shared primitives are in `src/components/ui.tsx`.
- Dark is the default theme; `<html data-theme="light">` overrides the `--color-*` tokens (`:root[data-theme='light']` in
  `styles.css`). Use tokens, never raw colours: `border-text/30`, `bg-bg/70`, not `white` / `black` (equal in dark, right
  in light). Hex concatenation (`${color}55`) does not work on tokens — `withAlpha`. MapLibre cannot read `var()`: colours
  come from `cssColor()` and the map is rebuilt when the `theme` store changes. Tailwind inlines `--shadow-*`, so their
  colour goes through `--ft-mint-rgb`.
- Dossier duplicates: `itemIdentity` in `@ft/shared` is the only definition, used by the router (`addItem`/`updateItem` →
  `CONFLICT DUPLICATE_ITEM`, `addItems` skips and returns `skipped`) and the web (`findDuplicate`, `markDuplicates`,
  `useTargetItems`, `WarnNote`). A new attribute field that is a number or a document goes into `COMPACT_FIELDS`. ARCHITECTURE.md §6.
- Attribute glyphs: every place that names an attribute (value labels, filter/step-2 chips, card titles, dossier
  attribute rows, list columns, search kinds, history) shows its glyph — the icons of the bot's HTML reports
  (Font Awesome there, lucide here): `lib/attrGlyphs.ts` (`ATTR_GLYPHS` by field / attribute / column type, `attrGlyph`,
  `kindGlyph`), `components/AttrGlyph.tsx`. A native `<select>` cannot draw icons, so attribute-type pickers use
  `components/GlyphSelect.tsx` (Radix DropdownMenu, groups and separators). A new attribute type needs a glyph there.
- Attribute types for manual entry are `ATTR_TYPES` in `@ft/shared` (`attrTypes.ts`): ordered list with its own labels,
  keyed by the gateway field from `LEAK_FIELDS` where one exists (so a hand-typed phone and a found one are the same
  type) and by site-only keys otherwise (`birthaddrs`, `regaddrs`, `liveaddrs`, `vins`). `LEAK_FIELDS` keeps the gateway's
  field set and order (search pages, export) — add a manual type there only when the gateway has the field.
- Attribute rows (`AttributesList` in `DossierPage.tsx`, dnd-kit): drag by the four-dot handle to reorder (positions
  via `reorderItems`; the importance order applies until the user reorders). Linked pairs: the chain button in the
  action row enters «link mode» — the other rows turn into bordered buttons, clicking one makes it the parent
  (`AttributeItem.parentId`, one level, checked by `checkAttrParent` in `routers/dossiers.ts` → `BAD_REQUEST
  BAD_PARENT`; `removeItem` unlinks the children of a removed parent; a type change that breaks the pair unlinks it on
  either side — `relink`, which also drops a stored broken link instead of refusing the edit), the X / Esc cancels. Only the pairs in
  `ATTR_PAIRS` (`attrTypes.ts`: names + bdays, pasps + infos) can be linked. Children are shown right under the
  parent, indented, with a chain icon that unlinks, plus a pair line (`PairActions`): copy «parent child» and, for
  names + bdays, a name search. `color` and `parentId` are UI-only: not exported, not in PDF.
- An `emails` attribute row has an «Исследовать» icon (`ResearchEmailLink`, left of the mailmeteor check; only when the
  value parses as an address and the Email section is on) → `/search/email?q=…&from=<dossier id>`. `?from=` on `/search`
  and `/search/email` shows the way back (`features/search/BackToDossier.tsx`) and survives a new search on the page.
- Dossier links are two sections over one item type: «Соцсети» (pages of the person, `link` with no `kind` or `social`)
  and «Ссылки» (`kind: 'web'`, external sites — `features/dossiers/WebLinks.tsx`, above «Посты и реакции»). A web link
  carries `shots`: page screenshots as data URLs with a calendar date (`LinkShot`, «по состоянию на …»), pasted with
  Ctrl+V into the shot dialog or picked as a file and squeezed by `lib/shotImage.ts` (`fitShot`) under the media
  limits — `itemImages` / `dossierMediaBytes` count shots together with media files. Export carries `kind` and
  `shots` as optional keys (additive to v1); the PDF lists the shot dates only. Found pages (`AddPagesDialog`) go to
  «Соцсети». Web links can be archived to PDF / WACZ (see «Site archives»).
- Add-media dialog: «Из буфера обмена» (`clipboardImage`, Clipboard API) and Ctrl+V anywhere in the open dialog
  (`pastedImage`) take an image from the clipboard; `imageDataUrl` keeps it as is under the file limit and squeezes a
  bigger one (`fitShot`) instead of refusing — a screenshot has no file to put on Google Drive. Helpers: `lib/shotImage.ts`.
- Group members (`MembersEditor`): «Новое досье» creates a person dossier, adds it to the group and opens it with
  `?from=<group id>`; member links carry the same `from`. `/dossiers/$id?from=` shows «← в группу …» right of the
  title (`BackToGroup`), like `/search?from=` shows the way back to the dossier.
- Dossier notes (`NotesList` in `DossierPage.tsx`, dnd-kit): a collapsed note shows a four-dot handle; while one is
  dragged every note is force-collapsed (`forceCollapsed`, own state kept) and the order goes to `reorderItems`. The collapsed state is stored in the note itself (`NoteItem.collapsed`, saved by `setItemView` on
  every toggle when the user may edit; UI-only — not exported, not in PDF), so it survives reopening the dossier.
- Graph notes (`investigations/GraphEditor.tsx`): a node's «Пояснение» is `props.note` (so it travels with `props`
  in export), an edge's is `GraphEdge.label` (≤ 2000; an empty `relation` becomes «связь» in the schema — the DB refuses an empty one); both are 3-row textareas in the side panel. The graph shows an
  edge as «relation · first three words…» (`edgeLabel`), and hovering a node or edge shows the full note in a tooltip
  positioned inside the editor root (absolute, not fixed — React Flow transforms).
- Graph node types are `NodeType` in `@ft/shared` and the `node_type` DB enum (a new type needs a migration, plus
  `NODE_STYLE` and the PDF `COLOR`). `NODE_DOSSIER_KIND` says which types link to a dossier and of which kind:
  `person` → person dossier, `group` («Группа персон») → group dossier; the side panel offers only dossiers of that kind
  and a node still named by default takes the dossier title.
- Graph levels (two, never more): a top-level node may hold an inner graph — nodes whose `GraphNode.parentId` is its id
  (`graph_nodes.parent_id`, cascade delete); an edge lives on the level of its nodes. `@ft/shared` `graph.ts` has the
  rules (`badParentNodes` → `BAD_REQUEST BAD_GRAPH_LEVEL` in `saveGraph`, `sameLevelEdges`, `nodeTitles` =
  «Container › Node» for lists outside the graph). `GraphEditor` keeps the whole graph in state and shows one level by
  marking the rest `hidden` (`enter(id | null)`); the save still sends everything. The export file carries the
  container as an optional `parent` key (additive to v1); the PDF draws inner graphs as separate schemes.
- Block menu («⋯» in a node's top-right corner, rendered in the editor root, not inside the node): enter, open dossier,
  add / remove image, delete. Image and node deletion are only there, not in the side panel. A node with an inner
  graph is deleted by a second click in the menu; the Delete key refuses it (`onBeforeDelete`).
- Graph side links: every block has four connection points (`top`, `bottom`, `left`, `right` handle ids). A side point
  connects only to a side point (`validConnection`; React Flow runs in `ConnectionMode.Loose` so two `source` handles
  can meet), bottom only to top. A side link stores `GraphEdge.sourceSide` / `targetSide` (`left` | `right`, always as
  a pair — `withEdgeSides`; columns `graph_edges.source_side` / `target_side`); no sides = an ordinary bottom → top
  link. Export carries them as optional keys (additive to v1); the PDF graph draws a side link between side midpoints.
- Graph group selection: the toolbar toggle (`boxSelect`) makes a left drag on the pane draw a selection box
  (`selectionOnDrag`, pan moves to the middle / right button; `SelectionMode.Partial`); without it React Flow's own
  Shift + drag does the same. Selected blocks move together by any of them or by the box, and the move is saved like
  a single drag. The side panel still describes one clicked block.
- Graph full screen: `?full=true` on `/investigations/$id` (button right of the editor toolbar, «вернуться в расследование»
  to leave; entering pushes history, leaving replaces). `AppShell` drops the sidebar and banners, `InvestigationPage`
  hides its header with `hidden` — nothing above the editor is unmounted, so the editor keeps its state and level.
- Hypotheses (`investigations/HypothesesPanel.tsx`): a hypothesis has two lists of arguments — «за» / «против» —
  edited in its dialog as note-like Markdown entries (`Hypothesis.args`: `{ id, stance, textMd, createdAt }`, jsonb
  column `hypotheses.arguments`; the server assigns ids and creation times in `upsertHypothesis`, and a request without
  `args` keeps the stored ones). Marking investigation facts as supporting / contradicting (`evidence`) stays;
  `hypothesisScore` counts both for the «за: N / против: N» bar. `textMd` («Общее обоснование») is shown and editable
  only where it was already written. Export carries `args` as an optional key; the PDF prints both lists.
- Graph → dossier and back: every way from a block to its dossier (block menu, double click, side-panel link) adds
  `?inv=<investigation id>&node=<node id>[&invFull=true]` (`backSearch` in `GraphEditor`). The dossier page then shows
  «← в расследование …» (`BackToInvestigation`) leading to `?tab=graph&focus=<node>[&full=true]`, i.e. the same
  block, its level and the same editor view.
- Graph node images: a node linked to a dossier shows the dossier cover, fetched separately by `dossiers.covers`
  (readable ones only; not part of the graph payload, which is re-sent on every save) through `CoversContext`; any
  other node may carry its own `props.image` — a 128×128 WebP data URL made by `lib/squareImage.ts`, non-square
  files go through `components/SquareCropDialog.tsx` (pan + zoom, Telegram-avatar style). Not drawn in the PDF graph.
- Person glyphs (`features/dossiers/glyphs.ts`) are ordinary `PHOTO_ALBUM` media items with an SVG data URL, also set as the
  cover: nothing else has to know about them, but anything that counts or lists photos must skip them with `glyphOf`.
- Interface language (`settings.lang`, `ru` default | `uk` | `en`): gettext-style `lib/i18n.ts` — the key is the Russian
  text itself, each other language has a dictionary `src/i18n/<lang>/*.ts` (a lazy chunk each; `en` is the reference key
  set, `uk` must have the same parts and keys, plural values with three forms like Russian). A new UI string needs an
  entry in every dictionary. Every user-visible string goes through `t('… {x} …', { x })`,
  `tn(n, 'form1|form2|form5')`, `tj()` (with elements), `tc(context, ru)` (a word whose English depends on the place —
  key `context::ru`) or `tx()` (text that came from the server — it answers in
  Russian; dictionary keys with `{name}` act as patterns, collected in `<lang>/server.ts`). Never call `t()` at module
  scope: tables stay Russian and are translated where shown (`t(item.label)`); a language change remounts the tree
  under `Root`. Dates/numbers use `locale()`, not `'ru-RU'`. Data (leak values, user text, stored names the code
  compares with) is not translated; PDF/XLSX reports are Russian only. `npm run i18n-check` must pass (mark non-UI
  Cyrillic with `// i18n-ignore`). ARCHITECTURE.md §9.1.
- User settings: `users.settings` jsonb holds only non-default keys, `@ft/shared` holds the schema and defaults (a new
  setting needs no migration), they arrive with `auth.me`, `useUserSettings()` updates them optimistically via
  `settings.update` (`authedProcedure`: works without a subscription). UI: the user dialog in `AppShell`. ARCHITECTURE.md §9.1.
- Sidebar (`Sidebar` in `AppShell.tsx`): the button in its bottom-left corner collapses it to icons (`w-16`; the header
  row shrinks to the user/settings gear, nav items keep only the icon with the label as `title`). The choice is the
  module-level `sidebarCollapsed` store + localStorage `ft.sidebar.collapsed`. Below `lg` (`useNarrowScreen`) the panel
  is always compact and the button is hidden.
- Page containers are full-width with `pt-2.5 pl-6 pr-[30px]` (no centered max-width); the 10 px top padding puts the
  first line of the page title level with the visible top of the sidebar logo — keep it when adding a page.
- List filters («Все / Мои / Доступные мне») live in `?scope=` and the last choice is remembered in localStorage
  (`rememberedScope` in `lib/listView.ts`): a link to the bare list (`/dossiers`, sidebar) reopens the remembered scope.
- Markdown is the storage format for all long text; `@` in the TipTap editor inserts a plain link
  `[@Title](/dossiers/<id>)` rather than a custom node, so stored text stays portable.
- The TipTap editor lives in `components/MarkdownEditor.tsx` and is never imported directly: `MarkdownEditor` in
  `components/Markdown.tsx` is a `lazy` wrapper (same props), so TipTap / ProseMirror (~480 kB) stay out of the entry
  chunk, which eager pages with a create dialog would otherwise drag in. `MarkdownView` stays eager.
  If the chunk fails to load (a tab opened before a deploy asks for the old hashed file name, nginx answers 404), the
  wrapper falls back to `PlainEditor` — a textarea over the same Markdown with a note — instead of crashing the dialog.
- A bare URL ending in `_` (`https://t.me/ivan_`): GFM cuts the underscores off, i.e. links to another person. The rule that
  keeps them is `@ft/shared` `bareUrl.ts`, used in three places: the editor (marked tokenizer), `MarkdownView`
  (`remarkBareUrl`) and `pdf/markdown.ts` (its own `Marked` instance — `marked.lexer(md, options)` ignores `marked.use`).
- An address typed into a link field goes through `linkUrl` (`lib/linkUrl.ts`: trimmed, `https://` when there is no scheme).
- TipTap silently drops Markdown it has no node for. `components/mdRaw.ts` has the nodes for tables (editable Markdown
  lines) and images (a chip; the file is not loaded); anything else lost on parsing (`losesText` compares the words of
  the text before and after) switches that editor to `PlainEditor`. A new extension must keep the text intact.
- Colour highlighting in Markdown is inline HTML `<mark data-color="yellow">…</mark>` with a colour *name* from
  `HIGHLIGHT_COLORS` (`@ft/shared` `highlight.ts`, also the tag regexes). Three places must agree: the TipTap `Highlight`
  mark in `components/MarkdownEditor.tsx` (own marked tokenizer, so Markdown inside the mark survives), the `remarkHighlight`
  plugin of `MarkdownView` (only this tag pair becomes an element; other HTML stays text — no `rehype-raw`) and
  `pdf/markdown.ts` (tinted `background`). One-line previews strip the tags with `stripHighlight`.
- Every dossier item and fact carries a `source` with an Admiralty-code rating (reliability A–F, credibility 1–6),
  rendered by `SourceBadge`.
- A dialog where text is typed takes `guard` (`Dialog` in `ui.tsx`): after an edit Esc, a click outside and the X ask «Закрыть без
  сохранения?» instead of closing; the dialog's own buttons change `open` directly and do not ask.
- Dialogs center without CSS transforms and editor popups are positioned relative to the editor wrapper: `fixed`
  positioning breaks inside ancestors with `transform`/`backdrop-filter`.
- URL-triggered searches use `useRunOnMount` (ref guard) — React StrictMode would otherwise start them twice.
- Every search page with jobs keeps the shown one in the address: `?job=<id>` replaces the entry once the search has
  started, history opens a job by it, and with it nothing is started on mount — Back and reload show the finished result
  instead of searching again. `useFormOfJob` (`features/search/job.ts`) fills the form from a job opened that way.
- `Field` (`ui.tsx`) is a `<label>`: with buttons, checkboxes or an editor inside pass `group`, otherwise a click on the
  caption presses the first button.
- Search params are parsed as JSON (`parseSearch` in `router.tsx`), except a bare integer of 16+ digits, which stays a
  string: a 21-digit Gaia ID as a JSON number loses precision (…406647 → …400000) before the route's `text` schema
  turns it back into a string, and the search silently hits another account. The same parser drives `stringifySearch`.
- React Fast Refresh: a `.tsx` module exports only components (types are fine); hooks, helpers and constants go to a
  sibling `.ts` (`features/search/job.ts`, `selection.ts`, `foundScans.ts`, `components/process.ts`, `lib/listView.ts`…).
  Pages read route params with `useSearch({ from: '/search' })` / `useParams({ from: … })`, never by importing route
  objects from `router.tsx` (that cycle through `main.tsx`). Either mistake turns every edit into a full page reload,
  which also re-runs a search whose query is in the URL against the real gateway.
