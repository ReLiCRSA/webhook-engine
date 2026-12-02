# webhook-engine

A generic Node.js webhook engine. Each webhook lives in its own directory
(`webhooks/<name>/`) with its own `package.json`/`node_modules`, requests are
normalized into a single context object, auth is per-module or generic
(env-configured), every call is logged to PostgreSQL via Prisma, the logger
is pluggable (stdout / file / logstash), and a small React dashboard visualizes
call traffic.

## Quick start

```bash
# 1. dependencies (root + dashboard)
npm install
npm --prefix web install

# 2. configuration — copy/edit .env (see table below); docker-compose.yml reads the same vars
cp .env.example .env     # or edit .env in place

# 3. database — Docker Compose Postgres on 127.0.0.1:5432 (needs a running Docker daemon)
npm run db:up            # = docker compose up -d; data kept in the `pgdata` volume
# The Prisma CLI loads .env itself and only sees the split DB_* vars — export
# the assembled URL first (same recipe as src/db.js resolveDatabaseUrl()):
set -a && . ./.env && set +a
export DATABASE_URL="postgresql://$DB_USER:${DB_PASSWORD}@${DB_HOST}:${DB_PORT}/${DB_NAME}?schema=${DB_SCHEMA}"
npx prisma migrate deploy

# 4. build the dashboard (must happen BEFORE the engine starts serving /)
npm run web:build

# 5. run
npm start                # or: npm run dev (nodemon)
```

The engine listens on `PORT` (default `3000`). Open
`http://localhost:3000/` — the dashboard prompts for the bearer token
(`AUTH_BEARER_TOKEN`) on first load and stores it in the browser's
localStorage.

## Layout

```
src/            engine core
  server.js     entry: env, DB check (non-fatal), startup auth-posture report
  app.js        Express app: routing, raw-body capture, /api router, static web/dist
  discover.js   scans webhooks/ per request (mtime-based), loads index.js modules
  normalize.js  buildContext → { webhook, headers, method, path, query, body }
  generic-auth.js  bearer + multi-secret HMAC-SHA256 rotation; master / db-token principals
  api-tokens.js  db-managed bearer tokens (api_tokens): generate/verify/revoke, hashed at rest
  invoke.js     pipeline: auth → handler → response-wrap → record
  db.js         Prisma singleton, call recording, header redaction, listCalls
  logger.js     pluggable logger (stdout | file | logstash)
test/         engine suites (token store + generic-auth principals, fake Prisma — no DB)
webhooks/       one directory per webhook; each module is self-contained and
                self-documenting (own README.md + VALIDATION.md, see below)
web/            React dashboard (Vite); built output in web/dist, served at /
prisma/         schema + migrations (WebhookCall, ApiToken models)
docker-compose.yml  Postgres 16 on 127.0.0.1:5432 (npm run db:up / db:down)
```

## Environment

All config comes from the environment (loaded from `.env`):

| Variable              | Default                             | Meaning |
|-----------------------|-------------------------------------|---------|
| `PORT`                | `3000`                              | HTTP listen port. |
| `DB_HOST`             | `127.0.0.1`                         | Postgres host. Used by `docker-compose.yml` too (published port side). |
| `DB_PORT`             | `5432`                              | Postgres port. `docker-compose.yml` publishes `127.0.0.1:$DB_PORT:5432`. |
| `DB_USER`             | `postgres`                          | Postgres user (also `POSTGRES_USER` in the container). |
| `DB_PASSWORD`         | —                                   | Postgres password for `DB_USER` (also `POSTGRES_PASSWORD` in the container). |
| `DB_NAME`             | `webhook`                           | Database name (also `POSTGRES_DB` in the container). |
| `DB_SCHEMA`           | `public`                            | Prisma schema name. |
| `DATABASE_URL`        | —                                   | Explicit full connection string; **overrides** the `DB_*` split vars if set. |
| `LOG_SINKS`           | `stdout`                            | Comma-separated: `stdout`, `file`, `logstash`. |
| `LOG_LEVEL`           | `info`                              | `debug`, `info`, `warn`, `error`. |
| `LOG_FILE`            | `./logs/webhook-engine.log`         | Target for the `file` sink. |
| `LOGSTASH_URL`        | `http://127.0.0.1:9200/_bulk`       | `_bulk` endpoint for the `logstash` sink (NDJSON batches). |
| `AUTH_MODE`           | `bearer`                            | `bearer` \| `hmac` \| `hmac,bearer`. **Empty = generic auth disabled** (engine starts with a warning; endpoints without their own auth stay open and are listed at startup). With both modes set, a request must satisfy *both*. |
| `AUTH_BEARER_TOKEN`   | —                                   | **Master** token for `Authorization: Bearer <token>` (bearer mode). It authenticates everything and is the only credential allowed to manage the db-managed bearer tokens (see “API bearer tokens” below); the master itself is never stored in the database. |
| `AUTH_HMAC_SECRETS`   | —                                   | Comma-separated secrets for `X-Signature` (hmac mode). The header must equal `HMAC-SHA256(rawBody, secret)` hex for **at least one** configured secret — multiple secrets enable rotation (old secrets stay valid until removed from the list). |
| `DISABLE_TEST_WEBHOOKS` | empty (tests served)              | `true`/`1`/`yes` stops the built-in test webhooks (`example`, `open`, `gated`) from being discovered: requests to them 404 like unknown webhooks (`auth=denied` rows) and they vanish from the startup log and `GET /api/webhooks`. Re-read per request — flip it without a restart under nodemon. |
| `MAX_BODY_BYTES`      | `1048576` (1 MiB)                   | Raw body cap for every request. Content-Length over the cap is rejected without reading the body; chunked uploads stop at the cap mid-stream. Answer is **413** and the module/auth chain never runs. Re-read per request. |

Notes:

- If the database is down the engine **still starts** (degraded): calls are
  served normally, row recording is skipped with a log line, and each request
  retries the connection.
- Generic auth applies to `/api/*` **always** (a disabled AUTH_MODE leaves the
  API open too — set a token before exposing the engine).

## Webhook module authoring

A webhook is a directory `webhooks/<name>/`:

```
webhooks/my-hook/
  index.js         required — module.exports = { handler, auth? }
  config.json      optional — e.g. { "useGlobalAuth": true }
  package.json     recommended — own deps, installed into its own node_modules
  README.md        recommended — the module's documentation lives **there**, not
                   in this file: routes, settings, credentials, degraded mode.
                   Engine docs stay module-agnostic.
  VALIDATION.md    recommended — the module's own verification matrix + curl
                   commands; the AGENTS.md validation pass discovers it
                   (`ls webhooks/*/VALIDATION.md`) and runs it with the engine's
  test/            optional — `node --test` suites; `npm test` from the repo
                   root runs every `webhooks/*/test/**/*.test.js` (no DB, no
                   network expected)
```

Discovered directories:

- `index.js` exporting `handler` → webhook is routable at
  `POST|GET|... /webhook/<name>` (any HTTP method, including sub-paths like
  `/webhook/<name>/anything`).
- missing `handler` or a load error → reported in the startup log, route 500s.
- `config.json` is **re-read on every request** — editing it does not require a
  restart. `index.js` changes are picked up on restart (nodemon handles that).

### `handler(ctx, req, res)`

The module writes the response itself (`res.status(200).json(...)` etc.):

```js
module.exports = {
  async handler(ctx, req, res) {
    res.status(200).json({ got: ctx.body.json });
  },
};
```

`ctx` is the normalized context:

```
ctx = {
  webhook,              // directory name of the webhook
  headers,              // name -> value, names lower-cased
  method,               // upper-cased HTTP method
  path,                 // full request URL path, no query string
  query,                // parsed query params; {} when empty
  config,               // webhooks/<name>/config.json — live, re-read per
                        // request, {} when the file is absent (see below)
  body: {
    url:  { … },           // application/x-www-form-urlencoded; {} when not sent
    post: { … },           // multipart/form-data (multipart-parser); {} when not sent
    json: { … } | null,    // application/json body; null when not sent
    raw:  Buffer           // the EXACT bytes the client sent (rule 6) — sign
                           // this for HMAC verification; text: raw.toString('utf8')
  }
}
```

The raw body is captured **before** anything else reads the stream, as a
Buffer, so the parsed views and `body.raw` always describe the same bytes.
Bodies larger than `MAX_BODY_BYTES` (default 1 MiB) are answered **413**
before auth or the module ever run.

`req`/`res` are the original Express objects, available for edge cases.

### `auth(ctx)` — module-level auth

Exporting `auth(ctx)` (returning `Promise<boolean>`, or a boolean) makes it the
**sole** auth for this webhook — the engine's generic auth is not applied:

```js
module.exports = {
  async auth(ctx) {
    const header = String(ctx.headers['authorization'] || '');
    const m = header.match(/^Bearer\s+(\S+)$/i);
    return !!m && m[1] === process.env.ENV_FOR_MY_HOOK_TOKEN;
  },
  async handler(ctx, req, res) { /* … */ },
};
```

Put any logic in it you like: API keys, IP allowlists, OAuth, signature checks
against `ctx.body.raw`, database lookups, …

### `config.json` — opting into the generic auth

A webhook with **no** `auth` export stays open unless its `config.json` opts
in:

```json
{ "useGlobalAuth": true }
```

With that flag, the engine applies its env-configured generic auth
(bearer/hmac/both), so `/webhook/my-hook` follows `AUTH_*` settings with zero
code.

`config.json` is also the **module's own live settings file**: the engine only
interprets `useGlobalAuth`, every other key is yours, and the whole parsed
file is handed to `auth(ctx)`/`handler` as `ctx.config` — re-read on every
request, so edits take effect without a restart. A convention like a
`settings` namespace keeps module keys separate from engine keys:

```json
{
  "useGlobalAuth": false,
  "settings": { "response": { "message": "hello solar system" } }
}
```

```js
async handler(ctx, req, res) {
  const reply = (ctx.config.settings || {}).response || { message: 'no config' };
  res.status(200).json(reply); // edits to config.json change the reply live
}
```

### Auth decision order (per webhook)

```
1. module exports auth(ctx)            → only module auth is enforced
2. else config.json useGlobalAuth===true → engine's generic auth (env)
3. else                                → OPEN (logged at startup + per call)
```

`/api/*` is **always** gated by the generic auth regardless of module config.
Auth failures → `401`; unknown webhook names → `404`. All of these are
recorded.

### Using the database from a module

All DB access goes through Prisma. Modules can use the engine's shared
client (same connection, same generated client — no extra Prisma install
needed):

```js
const { getPrisma } = require('../../src/db');

async handler(ctx, req, res) {
  const db = getPrisma();
  const row = await db.webhookCall.findFirst({ orderBy: { id: 'desc' } });
  res.json({ last: row });
}
```

If a module needs a table it owns *end-to-end* (schema history in the engine's
hands), add the model to `prisma/schema.prisma` and run `npm run
prisma:generate` — it stays available through the shared client. If it owns
its migrations too (see "Per-webhook database migrations" below), it ships a
`model.prisma` fragment instead and `npm run prisma:generate` picks it up
automatically.

## Request lifecycle

```
/webhook/<name>/<any path>            (any method)
  ↓ capture raw body (always, first; Buffer of exact bytes, capped by MAX_BODY_BYTES → 413)
  ↓ buildContext(raw, req, name)
  ↓ auth chain (module → generic-if-opted-in → open)     401 on deny, 404 if unknown
  ↓ handler(ctx, req, res)                       module writes the response
  ↓ response wrap observes status + duration
  ↓ (safety timer: 30 s, writes 500 if the handler never responds)
  ↓ recordWebhookCall(ctx, status, auth, durationMs) → Postgres (never blocks the reply)
```

Logged `auth` values: `none` (open), `generic`, `module`, `denied` (auth
failure **and** unknown-webhook 404s).

## Call log

Every webhook call is stored in `webhook_calls` (Prisma model `WebhookCall`):
id, webhook, method, path, query, headers, body (url/post/json/raw — or
rawB64 for binary payloads, see “Body byte fidelity” below), status,
auth, durationMs, replayedFromId (set when the call was created by replaying
another call — see “Replay” below), createdAt. Auth failures and unknown
webhooks are included.

### Body byte fidelity

The captured body is a Buffer of the client's exact bytes end to end
(capture → HMAC → module → record → replay), so a signature always covers
what was actually sent and a replay resends those same bytes (`Content-Length`
recomputed from them). In the JSON `body` column (`src/raw-body.js`):

- `raw` — the body text, stored only when the bytes round-trip exactly
  through UTF-8 (text bodies: JSON, forms, XML…).
- `rawB64` — base64 of the exact bytes, stored instead for binary payloads;
  `raw` is then absent.

Text bodies therefore look the same in the dashboard as they always did;
binary bodies show their base64 in the body tree.

Header handling: only `authorization`, `x-signature`, `content-type`,
`user-agent`, `x-forwarded-for` and other `x-*` headers are stored (max 20
extra `x-*`, values truncated at 256 chars so header-stuffing can't balloon
the table). `Authorization` is redacted — bearer to a 4-char display prefix
(`Bearer dev-t…`), Basic fully — never stored verbatim.

### Dashboard API

| Endpoint | Query params | Effect |
|---|---|---|
| `GET /api/webhooks` | — | Discovered webhooks + effective auth mode (`module` / `generic` / `none`). |
| `GET /api/calls` | `webhook`, `method`, `status`, `since` (ISO date), `limit` (≤500, default 100), `offset` | Newest-first call rows with total count. |
| `POST /api/calls/:id/replay` | — | Re-execute recorded call `:id`; returns `{ original, status, responseBytes, response, call }` where `response` is the webhook's captured answer (`{ status, headers, body, truncated }`, transient, never persisted; body capped at 64 KiB) and `call` is the freshly recorded replay row. 404 unknown id, 400 non-numeric id, 503 database unavailable. |
| `GET /api/whoami` | — | How the caller authenticated: `{ principal: { source: master \| db-token (+tokenId, +name) \| hmac \| none } }`. |
| `GET /api/tokens` | — | **Master only.** All db bearer tokens (metadata: id, name, prefix, createdAt, expiresAt, revokedAt, lastUsedAt, status). Never the token hash or plaintext. |
| `POST /api/tokens` | JSON body `{ "name": "...", "expiresAt": "YYYY-MM-DD"? }` | **Master only.** Creates a token (`whk_` + 32 url-safe chars); response `{ token, plaintext }` carries the plaintext — **shown once**, only its sha256 lives at rest. `expiresAt` is the end of that UTC day; omit for never-expiring. 201 created, 400 missing/invalid name or expiry. |
| `POST /api/tokens/:id/revoke` | — | **Master only.** Soft revoke (sets `revokedAt`, row kept as audit trail). 404 unknown id, 400 non-numeric id. |

All require the generic auth (401 without it). Token management additionally
requires the **env master bearer token**: db-token and hmac principals get
403 `{ error: "master token required" }` there but keep full access to every
other API route (call log, replay, webhooks).

```bash
curl 'http://localhost:3000/api/calls?limit=10' \
  -H 'Authorization: Bearer <token>'

curl 'http://localhost:3000/api/calls?webhook=example&status=401' \
  -H 'Authorization: Bearer <token>'

curl -X POST 'http://localhost:3000/api/calls/42/replay' \
  -H 'Authorization: Bearer <token>'
```

### API bearer tokens (db-managed, master-controlled)

Besides the env master (`AUTH_BEARER_TOKEN`), bearer tokens can live in the
database (`api_tokens`, Prisma model `ApiToken`) — named, optionally expiring,
revocable **without a restart**, managed through the API above or the
dashboard's **tokens** modal. Both authenticate generic auth identically
(`useGlobalAuth` webhooks and `/api/*`, logged as `auth=generic`); only the
master may manage the table (the dashboard shows the tokens button only when
`GET /api/whoami` reports `source: master`).

- **Hashed at rest** (rule 7): only `sha256(token)` is stored; the plaintext
  is returned once in the create response. A lost token is replaced, never
  recovered. `prefix` (first 10 chars) identifies a row in the UI.
- **Expiry** is optional (`expiresAt`, a `YYYY-MM-DD` body value means “end
  of that UTC day”); an expired or revoked token is rejected with 401.
- **Soft revoke**: `revokedAt` is set, the row stays visible as `revoked`
  (audit trail).
- **DB down** (rule 14): token lookup degrades to *no db token works* — the
  master keeps serving and requests never fail or crash.
- The per-request log line names the token (`auth=generic token="ci"`); the
  call-log `auth` column stays exactly `none|generic|module|denied` (rule 15).

```bash
# create (master only) — the plaintext in the response is the only copy
curl -X POST 'http://localhost:3000/api/tokens' \
  -H 'Authorization: Bearer <master>' -H 'Content-Type: application/json' \
  -d '{"name":"ci-deploy","expiresAt":"2027-01-15"}'

# use it like any bearer token, then revoke through the master
curl -s 'http://localhost:3000/api/calls?limit=1' -H 'Authorization: Bearer whk_…'
curl -X POST 'http://localhost:3000/api/tokens/7/revoke' -H 'Authorization: Bearer <master>'
```

### Replay

`POST /api/calls/:id/replay` (and the ↻ replay button in the dashboard)
re-executes a stored call through the **full live dispatch pipeline**: the
engine rebuilds the request (method, path, query string from the stored
query JSON, stored allowlisted headers, the exact `body.raw` bytes) and
re-sends it to **itself** over loopback HTTP (`src/replay.js`). So raw-body
capture, `buildContext`, the auth chain, the safety timer and the call-log
insert all behave exactly as for a real client. The replay is recorded as a
**new row** whose `replayedFromId` points at the row it replayed (the
loopback request carries an `X-Replay: <id>` header, persisted by
`recordWebhookCall`). Replaying a replay is allowed — `replayedFromId` then
points at the immediate parent, so chains stay visible.

The webhook's **answer** is captured (status, headers, body — first 64 KiB,
flagged `truncated`) and returned as `response` so the dashboard can pop up a
modal with JSON trees of the reply right after the replay. This is transient
viewing data: call rows still record only the request side, nothing from the
response is persisted.

Credentials: stored `Authorization` values are redacted at rest, so the
original ones are unrecoverable. The replay instead forwards the
**Authorization header of the API caller** who triggered it, and when
generic HMAC auth is active the body is **re-signed** with the engine's
current secret (`X-Signature`). The replay therefore authenticates however
it actually authenticates — an `auth=denied` row can replay successfully
when the caller supplies valid credentials; the recorded `auth` value is
never inherited from the original.

Known limitations:

- Headers outside the log allowlist were never stored, so they cannot be
  replayed (the stored `Authorization` is a redaction placeholder and the
  stored `X-Signature` is replaced with a fresh one).
- Stored bodies replay byte-exact: text payloads are stored as UTF-8 only
  when the capture guaranteed an exact round-trip, and binary payloads are
  stored base64-tagged (`body.rawB64`) and replayed from those exact bytes.
  Rows recorded before this change may have UTF-8-mangled `raw` values —
  they replay as well as the mangling allows, no better.
- Module-level `auth(ctx)` schemes the engine can't reproduce (API-key
  lookups, IP allowlists, provider signatures) simply see the replay as any
  other request — typically 401, recorded honestly as `auth=denied`.
- A live client may send `X-Replay` itself and self-tag its row; the column
  is cosmetic provenance, not a trust boundary.
- The replay endpoint always answers 200 when the replay *ran* — a 401/500
  from the webhook is data in the new row, not an API error.

## Logging

Line format (stdout and file sinks):

```
2026-11-02T21:40:05.456Z [INFO ] [webhook:example] POST /webhook/example → 200 (12ms) auth=generic bytes_in=134
```

Scopes: engine core logs as `engine`; webhook traffic as `webhook:<name>`;
boot lines as `startup`. The `logstash` sink sends structured NDJSON records
(`@timestamp`, `level`, `scope`, `message`, `service`) in batches to
`LOGSTASH_URL`; flush failures are throttled to stderr and never crash the
engine.

## Dashboard

React + Vite, no router/UI libs. Served by the engine at `/` from `web/dist`
(the directory must exist **before** the engine starts — rebuild and restart
after changing the frontend). Features: bearer-token prompt (401 → prompt →
localStorage), filterable table (webhook / method / status / since), 100-row
pages with load-more, 5 s auto-refresh (toggleable), per-row ↻ replay button
(result + new-row id shown inline, clickable to (re-)open a modal with trees
of the replay's response and recorded request) and `↻#<id>` badges on
replayed rows. A **tokens** button (visible only when `GET /api/whoami`
reports the env master) opens a modal to create/name/expire/revoke db bearer
tokens, with the plaintext token shown once and a copy button.

Development (hot reload; Vite proxies `/api` to `:3000`):

```bash
npm run web:dev        # another terminal: npm start
```

## Database management

Postgres is centrally hosted via `docker-compose.yml` (image `postgres:16`,
loopback-only port `127.0.0.1:5432`, named volume `pgdata`). Requires a
running Docker daemon.

- `npm run db:up` — `docker compose up -d` (starts detached; container
  `webhook-engine-pg`, restart policy `unless-stopped`).
- `npm run db:down` — `docker compose down` (stops and removes the
  container; the `pgdata` volume and its data are kept).
  `npm run db:down -- -v` also removes stored data.
- `npm run db:migrate` (`scripts/db-migrate.js`) — applies **all** migrations:
  engine baseline via `prisma migrate deploy`, then every webhook extension,
  oldest first (see "Per-webhook database migrations" below). Idempotent.
  Ends by regenerating the Prisma client from the assembled schema (engine +
  every `webhooks/<name>/model.prisma` fragment) so typed extension models
  can't lag behind the applied DDL; skip with `npm run db:migrate -- --skip-generate`.
- `npm run db:check` (`scripts/db-check.js`) — read-only drift guard: diffs the
  live database against the assembled *generation* schema (engine schema plus
  every `webhooks/<name>/model.prisma` fragment). Exit 0 = no drift, 1 = drift
  (the printed diff lists the delta). Needs a reachable database.
- `npm run prisma:deploy` (`prisma migrate deploy`) — the safe, non-interactive
  apply path for **engine migrations only** (see "Prisma CLI with the split env
  vars" below).
- `npm run prisma:migrate` (`prisma migrate dev`) is **interactive only**
  (Prisma ≥ 5 refuses it without a TTY) and **drift-detects against webhook
  extension tables**, offering to *reset the whole schema*, wiping all data.
  Do not run it once webhook migrations are applied; it is unusable in CI too.
- `docker-compose.yml` reads `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_PORT`
  from the same `.env`, so the container's credentials/port always match
  the engine's split config.
- For production, point the engine at any Postgres via the `DB_*` vars (or
  an explicit `DATABASE_URL`) and use the same Prisma migrations.

### Prisma CLI with the split env vars

The engine assembles its connection string from `DB_HOST`/`DB_PORT`/`DB_USER`/
`DB_PASSWORD`/`DB_NAME`/`DB_SCHEMA` in `src/db.js` (`resolveDatabaseUrl()`; an
explicit `DATABASE_URL` always wins). The **Prisma CLI does not** — it loads
`.env` by itself and therefore fails with `P1012: Environment variable not
found: DATABASE_URL`. Export the assembled URL in the same shell before any
`npx prisma *` / `npm run prisma:*` call:

```bash
set -a && . ./.env && set +a
export DATABASE_URL="postgresql://$DB_USER:${DB_PASSWORD}@${DB_HOST}:${DB_PORT}/${DB_NAME}?schema=${DB_SCHEMA}"
npx prisma migrate deploy        # or: prisma generate, migrate diff, db execute, …
```

One-shot alternative without touching the shell:

```bash
DATABASE_URL="postgresql://$DB_USER:${DB_PASSWORD}@${DB_HOST}:${DB_PORT}/${DB_NAME}?schema=${DB_SCHEMA}" \
npx prisma migrate deploy
```

Useful non-interactive diagnostics (read-only):

```bash
# schema drift between the live DB and prisma/schema.prisma
npx prisma migrate diff \
  --from-url "$DATABASE_URL" \
  --to-schema-datamodel prisma/schema.prisma --script
```

⚠️ Once any webhook extension tables exist, this diff will list them (it
wants to `DROP` them — that's not real drift, it's the per-webhook
extensions below). That's exactly why `prisma migrate dev` must stay off the
table — and why drift checks against extension tables should use
`npm run db:check`, which diffs against the *assembled* schema (engine +
`webhooks/<name>/model.prisma` fragments) instead.

## Per-webhook database migrations

Webhooks can own database migrations in their own directory, alongside the
engine's Prisma migrations. They are applied by the same `npm run db:migrate`
as the engine's (`scripts/db-migrate.js` — a thin script implementing the
documented flow below; no engine code is involved — by design):

```
webhooks/<name>/migrations/
  <timestamp>_<slug>/
    migration.sql      plain Postgres DDL in one BEGIN … COMMIT block
```

Example (from `webhooks/example`):

```
webhooks/example/migrations/20261103095217_example_events/migration.sql
```

```sql
BEGIN;
CREATE TABLE example_events (
  id         BIGSERIAL PRIMARY KEY,
  payload    JSONB     NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now()
);
COMMIT;
```

### Rules

1. **Layout:** `webhooks/<name>/migrations/<timestamp>_<slug>/migration.sql`.
   The folder **name** (not the path) is the migration's identity.
2. **Timestamp:** same convention as Prisma migrations —
   `YYYYMMDDHHMMSS` from **UTC** (`date -u +%Y%m%d%H%M%S`). It must be strictly
   newer than the newest migration already applied to the database
   (`_prisma_migrations`, both engine and webhook rows), so history stays
   chronological no matter which directory a migration came from.
3. **Append-only.** Never rename, backdate, or edit a migration folder that
   has been applied anywhere. New change → new timestamped folder.
4. **One transaction:** wrap the DDL in `BEGIN; … COMMIT;`. The engine's
   baseline in `prisma/migrations/` always stays the oldest history — never
   put webhook DDL there.
5. **No Prisma models in the *engine* schema.** Extension tables must not be
   added to `prisma/schema.prisma` — that keeps the engine's schema the
   diff/deploy source of truth and `migrate deploy`/`migrate dev` away from
   DDL they never applied. **The typed client is still available:** ship a
   `webhooks/<name>/model.prisma` fragment next to the migrations (models/
   enums/types only, no `datasource`/`generator` block, column names via
   `@map`/`@@map` mirroring the DDL). `npm run prisma:generate` assembles it
   with the engine schema into `prisma/generated/schema.prisma` (gitignored
   build output, `scripts/assemble-schema.js`) and generates typed models —
   the migration path never sees fragments. `npm run db:check` fails when a
   fragment drifts from the live database or collides with another model or
   table name. DDL features Prisma's datamodel can't express (CHECK
   constraints, partial indexes on Prisma 5) stay in `migration.sql` only —
   leave them out of the fragment or `db:check` flags them.
6. **Do not run `prisma migrate dev` after any webhook migration has been
   applied** — it drift-detects the extension tables and offers to reset the
   whole schema (data loss). Only `prisma migrate deploy` is safe; it re-checks
   the ledger, sees nothing pending, and exits 0.
7. **Foreign keys between extension tables need `ON UPDATE CASCADE`.** The
   Prisma fragment declares the relation with the default referential action,
   and `db:check` compares the fragment against the live database: an FK left
   at the Postgres default (`NO ACTION`) is reported as drift. A worked example
   (FK-fix migration + ledger invariants) is documented in the owning module's
   README (its *Ledger* section) — module facts live with the module.

### Applying migrations (engine + webhook, in order)

```bash
npm run db:migrate      # scripts/db-migrate.js
```

The script does the apply steps in one go (no `DATABASE_URL` export needed — it
assembles it from the split `DB_*` vars exactly like `src/db.js` does):

**Step 1 — engine baseline:** runs `npx prisma migrate deploy`. If it fails,
the script stops before touching any webhook migration.

**Step 2 — every remaining migration, engine *and* webhook, oldest first,
skipping what the ledger already has** (ledger = the `_prisma_migrations`
table Prisma keeps in the database). Each pending migration's DDL body and
its ledger `INSERT` run in one `pg` transaction — same row shape `migrate
deploy` would write (checksum = sha256 of `migration.sql`; deploy tolerates
rows it does not know about) — so a failing migration rolls back completely,
is **not** recorded, and `db:migrate` exits 1.

**Step 3 — regenerate the Prisma client** from the assembled generation
schema (`scripts/prisma-generate.js`: engine schema plus every
`webhooks/<name>/model.prisma` fragment → `prisma/generated/schema.prisma`),
so typed extension models are up to date the moment the migrate command
finishes — a fresh clone or a new webhook migration can never leave the
client one generate behind. A fragment collision fails this step (migrations
stay applied); fix the fragment and re-run `npm run prisma:generate`.
Skip with `npm run db:migrate -- --skip-generate` (the manual shell fallback
below does no generating either).

Behaviour and guards:

- Re-running is a no-op: applied migrations are skipped, unapplied files are
  applied, a previously failed one is retried. Idempotent by construction.
- After applying, `npx prisma migrate deploy` stays green ("No pending
  migrations to apply") and the ledger rows sort chronologically with the
  engine ones.
- Aborts with guidance if `_prisma_migrations` contains a *failed* row
  (`finished_at IS NULL`) — resolve those first (`prisma migrate resolve`).
- Rejects migration folders that don't match `<14-digit-UTC>_<slug>`,
  duplicate names, and SQL that isn't exactly one `BEGIN … COMMIT` block.
- Warns (but proceeds) when a pending migration's timestamp is not newer
  than the newest applied one (rule 2) — history stops sorting chronologically.
- Needs the database reachable via the `DB_*` vars (no docker/psql client
  required — `pg`, already a dependency, does the ledger lookups).

<details>
<summary>Manual fallback (no script, plain shell)</summary>

Export the assembled `DATABASE_URL` first
([Prisma CLI with the split env vars](#prisma-cli-with-the-split-env-vars)),
then:

```bash
# Step 1 — engine baseline
npx prisma migrate deploy

# Step 2 — remaining migrations, oldest first; requires docker for the
# ledger lookups (host psql is not needed); `db execute` aborts the whole
# script on any SQL error, so the ledger INSERT is only reached when the
# DDL succeeded
for f in prisma/migrations/*/migration.sql webhooks/*/*/*/migration.sql; do
  [ -f "$f" ] || continue
  name=$(basename "$(dirname "$f")")
  if docker compose exec -T db psql -U "$DB_USER" -d "$DB_NAME" \
       -tAc "SELECT 1 FROM _prisma_migrations WHERE migration_name = '$name'" \
       | grep -q 1; then
    echo "skip $name (already applied)"
    continue
  fi
  checksum=$(sha256sum "$f" | cut -d' ' -f1)
  { cat "$f"
    printf 'INSERT INTO "_prisma_migrations"
            (id, checksum, started_at, finished_at, migration_name, applied_steps_count)
            SELECT gen_random_uuid(), %s, now(), now(), %s, 1
            WHERE NOT EXISTS (
              SELECT 1 FROM _prisma_migrations WHERE migration_name = %s);' \
      "'$checksum'" "'$name'" "'$name'"
  } | DATABASE_URL="$DATABASE_URL" npx prisma db execute --stdin
done
```

</details>

### Using extension tables from a module

All DB access still goes through the Prisma client — no extra dependency.
When the table's webhook ships its `model.prisma` fragment and
`npm run prisma:generate` has been run, modules get a **typed model**:

```js
const { getPrisma } = require('../../src/db');

async handler(ctx, req, res) {
  const db = getPrisma();
  const created = await db.exampleEvent.create({
    data: { payload: { event: 'created', data: ctx.body.json } },
  });
  const recent = await db.exampleEvent.findMany({
    orderBy: { id: 'desc' }, take: 10,
  });
  res.json({ stored: String(created.id), recent });
}
```

- BigInt ids (`@default(autoincrement())` on `BigInt`) come back as `BigInt`
  — `String(...)` them before `res.json()`.
- Workflow for a new table: add the migration folder **and** the matching
  `model.prisma` fragment, then `npm run db:migrate` — it applies the DDL and
  regenerates the client in one command; `npm run db:check` proves fragment
  and applied DDL agree.

The raw API is still there as an escape hatch (complex upserts, DB features
the fragment can't express) — cast JSONB parameters with `::jsonb` (string
parameters arrive as `text`) and quote Prisma-style column names:

```js
const ins = await db.$queryRaw`INSERT INTO example_events (payload)
                     VALUES (${JSON.stringify({ event: 'created' })}::jsonb)
                     RETURNING id`;
```

`$executeRaw` has no result set — use it for pure DML.

### Troubleshooting

- `prisma migrate dev` / `migrate diff` reporting webhook tables as drift (or
  offering a schema reset): expected when comparing against the *engine*
  schema — the extensions are on purpose (rules 5–6); use `migrate deploy`
  and `npm run db:check` (which compares against the assembled schema)
  instead.
- A webhook table exists but its ledger row is missing (e.g. the DDL was
  applied by hand through `psql`): insert the ledger row with the same
  `INSERT` from step 2 (guarded by `WHERE NOT EXISTS`) — `prisma migrate
  deploy` tolerates rows it does not know about.
- `P1012: Environment variable not found: DATABASE_URL`: the CLI didn't get
  the assembled URL — see the section above.

## Smoke test

With the default `.env` (`AUTH_MODE=bearer`, token `dev-token-change-me`):

```bash
npm run db:migrate   # exit 0, "up to date" on a migrated database
npm run db:check     # exit 0, "no drift" when model.prisma fragments match
                     # the live database (exit 1 lists the diff)

B=http://127.0.0.1:3000
T='Authorization: Bearer dev-token-change-me'

curl -s -X POST $B/webhook/example -H "$T" -H 'content-type: application/json' -d '{"hello":"world"}'   # 200, auth=module
curl -s -o /dev/null -w '%{http_code}\n' -X POST $B/webhook/example -H 'Authorization: Bearer wrong' -d '{}'    # 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST $B/webhook/nope -d 'x'                                       # 404
curl -s -o /dev/null -w '%{http_code}\n' "$B/webhook/open?x=1"                                               # 200, auth=none
curl -s -o /dev/null -w '%{http_code}\n' -X POST $B/webhook/gated -d '{}'                                    # 401 (useGlobalAuth)
curl -s -o /dev/null -w '%{http_code}\n' -X POST $B/webhook/gated -H "$T" -d '{}'                           # 201, auth=generic
curl -s -o /dev/null -w '%{http_code}\n' $B/api/calls                                                     # 401
curl -s -o /dev/null -w '%{http_code}\n' $B/                                                             # 200 (dashboard)
curl -s -X POST $B/api/calls/1/replay -H "$T" | head -c 400                                             # 200; new row with replayedFromId=1
```

Db-managed bearer tokens (master-only management, plaintext shown once):

```bash
curl -s $B/api/whoami -H "$T"                                                                                   # 200, principal.source=master
NEW=$(curl -s -X POST $B/api/tokens -H "$T" -H 'content-type: application/json' \
  -d '{"name":"smoke","expiresAt":"2030-12-31"}' \
  | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);console.log(j.plaintext+" "+j.token.id)})')
DT=${NEW% *}; ID=${NEW#* }
curl -s -o /dev/null -w '%{http_code}\n' -X POST $B/webhook/gated -H "Authorization: Bearer $DT" -d '{}'       # 201, auth=generic
curl -s -o /dev/null -w '%{http_code}\n' $B/api/tokens -H "Authorization: Bearer $DT"                          # 403 master token required
curl -s -o /dev/null -w '%{http_code}\n' -X POST $B/api/tokens/$ID/revoke -H "$T"                              # 200, status=revoked
curl -s -o /dev/null -w '%{http_code}\n' -X POST $B/webhook/gated -H "Authorization: Bearer $DT" -d '{}'       # 401 (revoked)
```

HMAC mode, two secrets (rotation in effect):

```bash
BODY='{"k":"v"}'
SIG=$(node -e 'console.log(require("crypto").createHmac("sha256","secret-a").update(process.argv[1],"utf8").digest("hex"))' "$BODY")
curl -s -o /dev/null -w '%{http_code}\n' -X POST $B/webhook/gated -H "X-Signature: $SIG" -H 'content-type: application/json' -d "$BODY"  # 201
```

The engine and its own test fixtures (`example`, `open`, `gated`) are covered
above. Webhook modules extend the checks with **module-owned matrices**:
`ls webhooks/*/VALIDATION.md` discovers them, and the AGENTS.md validation
pass runs every discovered file under the preconditions it states.
