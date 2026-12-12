# AGENTS.md

Working rules for agents (and humans) in this repository. The README.md holds
setup and API reference; this file holds the invariants that must not be
broken. Module-specific rules, docs and validations are **owned by the module
directory** and discovered from here (each webhook ships its own README.md /
VALIDATION.md) — keep this file module-agnostic.

## Hard rules

1. **One directory per webhook.** `webhooks/<name>/index.js` exports
   `{ handler, auth? }`. A webhook must never import another webhook's code.
2. **The engine owns the response lifecycle; the module owns the reply.**
   Modules write the response via `res` inside `handler(ctx, req, res)`. The
   engine observes (status, duration) via the `wrapResponse`/`invoke`
   pipeline in `src/invoke.js` and must never short-circuit a module that
   already responded (the safety timer writes 500 only if the handler never
   responds/throws within 30 s).
3. **Auth chain order is fixed:** module `auth(ctx)` → generic auth **only if**
   `webhooks/<name>/config.json` has `"useGlobalAuth": true` → open. Auth
   failure → 401 (`auth=denied`); unknown webhook → 404 (`auth=denied`, row
   stores the requested name). `/api/*` is always gated by generic auth.
4. **All DB access goes through the Prisma client** (`src/db.js` — singleton
   `getPrisma()`). No hand-written SQL in engine or modules. New engine models
   go in `prisma/schema.prisma` + `npm run prisma:migrate`. **Module-owned
   extension tables are the exception to "no raw SQL":** they live in
   `webhooks/<name>/migrations/<timestamp>_<slug>/migration.sql` (plain
   Postgres DDL in one `BEGIN … COMMIT`, UTC timestamp strictly newer than
   every row in `_prisma_migrations`, append-only — never renamed/backdated).
   Each such webhook also ships a `webhooks/<name>/model.prisma` fragment
   (models/enums/types only, no `datasource`/`generator` block, `@map`/`@@map`
   mirroring the DDL): `npm run prisma:generate` (`scripts/prisma-generate.js`)
   assembles engine schema + fragments into `prisma/generated/schema.prisma`
   (build output, gitignored) so modules get typed models
   (`getPrisma().exampleEvent`) — `npm run db:migrate` also runs it as its
   final step (skip with `npm run db:migrate -- --skip-generate`) —
   and `npm run db:check` fails on fragment/DB
   drift or model/table collisions. Fragments must **never** be merged into
   `prisma/schema.prisma`: the migration path (`prisma migrate deploy`,
   `npm run db:migrate`) deliberately uses the engine-only schema, and
   `prisma migrate dev` must not run against a database that has webhook
   extensions — it drift-detects them and offers a full schema reset
   (data loss); only `prisma migrate deploy` (no-op, tolerates unknown ledger
   rows) + `npm run db:migrate` (or the README's manual apply flow) is safe.
5. **Record every webhook call** (success, auth failure, unknown webhook) via
   `recordWebhookCall(ctx, status, auth, durationMs)` *after* the response
   ends. Recording errors are logged, never thrown into the request path.
6. **Capture the raw body before anything reads the stream** (see
   `captureRawBody` in `src/app.js`). `ctx.body.raw` is a **Buffer** holding the
   exact bytes sent by the client — HMAC auth signs them, the parsed views
   (`url`/`post`/`json`) must describe that same body, and replays resend them.
   Captures are capped by `MAX_BODY_BYTES` (default 1 MiB) → 413, before
   auth/module code runs; on overflow the request stream is paused (never
   destroyed mid-response — RST would eat the flushed 413). Persistence tags
   the representation: `body.raw` only when UTF-8-exact, `body.rawB64`
   (base64) for binary bytes — `serializeRawBytes`/`storedRawBytes` in
   `src/raw-body.js` own that contract; no component may UTF-8-transcode
   raw bytes.
7. **Never store secrets verbatim.** `Authorization` is redacted before
   persistence (`redactAuthorization` in `src/db.js`: bearer → 4-char display
   prefix — deliberate, same rationale as `DISPLAY_PREFIX_LEN`; Basic → fully
   redacted). Any new header stored for logging must be checked for secret
   material first. Stored headers are bounded by `sanitizeHeaders`: fixed
   allowlist + at most 20 extra `x-*` headers, values truncated at 256 chars
   (unbounded header stuffing must not balloon the JSON column). Db-managed API
   bearer tokens (`api_tokens`) are stored **hashed** (`tokenHash` =
   sha256, unique index); the plaintext exists only in the `POST /api/tokens`
   response (shown once) and the `prefix` column holds display-only first
   10 chars. No API or dashboard path may return the hash or plaintext.
8. **Logger contract:** single-argument `log[level]("message")`, scopes via
   `logger.createLogger(...)` children. Keep the line format and the
   structured NDJSON shape of the logstash sink stable; sinks are selected by
   `LOG_SINKS` (`stdout|file|logstash`). Line sinks escape control characters
   (one record = one physical line): request-derived data must never be able
   to forge log lines — never bypass `formatLine` to write raw text there.
9. **config.json is re-read per request; index.js is cached.** Treat
   `webhooks/<name>/config.json` as a live config file (no restart to change
   auth mode); module restarts require a server restart (or nodemon). It is also
   the module's **credential file**: a webhook must be self-contained, so its
   webhook secrets and API tokens are read from its own config.json first and
   from an env var only as a fallback (the module's own README names its
   fallback vars). config.json **is git-tracked**, so never commit a real
   credential — ship placeholders, edit them on the host, and let env be the
   fallback for deployments that keep secrets out of git. `GET /api/webhooks`
   hands config.json to the dashboard, which is safe only because
   `redactConfig` in `src/app.js` masks values under keys matching
   `secret|token|key|credential|signature` — keep credential key names inside
   that pattern (or add a redacted accessor before exposing a new config field).
10. **Dashboard is built output, not live source.** `web/dist` is served at
    `/` and is checked for existence at `createApp` time — rebuild with
    `npm run web:build` **and restart the engine** after frontend changes.
    Dev workflow: `npm run web:dev` (Vite on 5173, proxies `/api` → 3000).
11. **Node version:** repo runs on Node **22+** (`engines: ">=22"` — `node --test` glob patterns
    need ≥21; Node 26 is what production hosts run). Avoid deprecated stdlib APIs
    (e.g. `url.parse` for form data — use `URLSearchParams`/`querystring`).
12. **npm install scripts** are gated by `allowScripts`; approve only
    reviewed packages. Approvals for a package must run from the directory
    whose lockfile it belongs to (`cd web && npm install-scripts approve ...`
    for dashboard deps) — root-level approval fails with ENOMATCH.
13. **Killing processes:** identify the exact PID with `pgrep -af 'node src/server\.js'` and `kill <PID>`. **Never** `pkill -f` broad patterns — they
    match the calling shell's own command line.
14. **DB is optional at runtime.** A down database must not prevent startup,
    must not fail requests, and must not crash the engine; expect
    per-request retry logging instead.
15. **Auth values in the call log** are exactly `none | generic | module |
    denied`. Do not introduce new values without updating the dashboard and
    schema docs. Callers authenticated with a db-managed bearer token
    (`api_tokens`) log as `generic` too — which token authenticated appears
    in the log **line** only (`auth=generic token="name"`).

## Verification matrix

A full validation pass is **discovered, not enumerated**: the engine matrix
below **plus every module-owned matrix in the webhook directories** —
`ls webhooks/*/VALIDATION.md`. Each module file carries its own matrix, curl
commands and preconditions, and **all of its rows must hold too**; a module
that ships a VALIDATION.md is automatically part of the pass with no change to
this file. (Module docs live in `webhooks/<name>/README.md`.)

Engine rows — run against a live server (defaults from `.env`:
`AUTH_MODE=bearer`, `AUTH_BEARER_TOKEN=dev-token-change-me`,
`DISABLE_TEST_WEBHOOKS` **unset**). All rows must hold:

| # | Request | Expected status | Expected `auth` in DB row |
|---|---------|-----------------|---------------------------|
| 1 | `POST /webhook/example` with `Authorization: Bearer dev-token-change-me`, JSON body | 200 | `module` |
| 2 | `POST /webhook/example` with wrong bearer token | 401 | `denied` |
| 3 | `POST /webhook/nope` (unknown webhook) | 404 | `denied` |
| 4 | `GET /webhook/open?x=1` | 200 | `none` |
| 5 | `POST /webhook/open` with form body | 200 | `none` |
| 6 | `POST /webhook/gated`, no credentials (config.json `useGlobalAuth`) | 401 | `denied` |
| 7 | `POST /webhook/gated` with `Authorization: Bearer dev-token-change-me` | 201 | `generic` |
| 8 | `GET /api/calls` without token | 401 | (no row; API is not a webhook) |
| 9 | `GET /api/calls?limit=10` with token → contains rows 1–7 | 200 | — |
| 10 | `GET /` | 200, dashboard `index.html` | — |
| 11 | `GET /api/webhooks` with token | 200, `example→module`, `gated→generic`, `open→none` | — |
| 12 | (hmac mode) `POST /webhook/gated` with `X-Signature` from secret A or from rotated secret B | 201 | `generic` |
| 13 | (hmac mode) `POST /webhook/gated` with wrong `X-Signature` | 401 | `denied` |
| 14 | (hmac mode) `GET /webhook/open` | 200 | `none` (open webhooks ignore AUTH_MODE) |
| 15 | `_prisma_migrations` after the demo webhook migration is applied | 4 rows: `20261102224736_init`, `20261103095217_example_events`, `20261105124922_add_replay_column`, `20261111101500_add_api_tokens` (chronological) | — |
| 16 | `npx prisma migrate deploy` after step 15 (with assembled `DATABASE_URL`) | 200 / "No pending migrations to apply", exit 0; `example_events` exists | — |
| 17 | `POST /api/calls/<row-4-id>/replay` with token | 200 (replay answered 200); new row for `open`, GET, query rebuilt | `none`, `replayedFromId` = id of row 4 |
| 18 | `POST /api/calls/<row-7-id>/replay` with token | 200 (replay answered 201) | `generic` (replay forwards the **caller's** Authorization; stored originals are redacted), `replayedFromId` set |
| 19 | `POST /api/calls/999999/replay` with token → 404; without token → 401; `POST /api/calls/abc/replay` with token → 400 | — | (401 stores no row; API is not a webhook) |
| 20 | (hmac mode) `POST /api/calls/<row-12-id>/replay` with valid API credentials | 200 (replay answered 201) | `generic` (body re-signed with the engine's current secret), `replayedFromId` set |
| 21 | `GET /api/whoami` with the master token | 200 `principal.source: "master"` | — (API is not a webhook) |
| 22 | `POST /api/tokens` with master, body `{"name":"e2e","expiresAt":"<future YYYY-MM-DD>"}` | 201; response carries a `whk_…` plaintext (the only copy); `token.expiresAt` = end of that UTC day | — |
| 23 | `GET`/`POST /api/tokens`, `POST /api/tokens/<id>/revoke` with the **row-22 token** | 403 `master token required` (db tokens never manage the table) | — |
| 24 | `GET /api/calls` and `POST /webhook/gated` with the row-22 token | 200 / 201 (db tokens have full generic-auth access); `GET /api/whoami` → `source: "db-token"` + name | `generic` (log line names the token) |
| 25 | `POST /api/tokens/<row-22-id>/revoke` with master, then retry the row-24 requests | 200 (row now `status: revoked`, kept as audit trail); retries → 401; unknown id → 404, non-numeric → 400 | retry row `denied` |
| 26 | (Postgres stopped) `GET /api/tokens` with master; `POST /webhook/gated` with a db token | 503; 401 — while the master still gets 201 and `/webhook/open` stays up | — |

Invariants to re-check after any change:

- Startup log prints one line per webhook with its effective auth posture
  (`module` / `generic (config.json useGlobalAuth)` / `OPEN: no auth`), and
  lists open webhooks as warnings. With bearer generic auth the auth line
  reads `generic auth enabled: bearer token (env master; + db-managed
  tokens via api_tokens)`.
- Token management is **master-only**: the dashboard's tokens button appears
  only when `GET /api/whoami` reports `source: master`; the API answers 403
  for every other principal (and for `AUTH_MODE` setups without a master).
  A token's plaintext appears in exactly one response (creation); `GET
  /api/tokens` exposes metadata only — never `tokenHash` or a plaintext.
- With `DISABLE_TEST_WEBHOOKS=true`: startup prints a "test webhooks disabled"
  line, the built-in webhooks (`example`, `open`, `gated`) are absent from the
  startup log and `GET /api/webhooks`, and requests to them 404 like unknown
  webhooks (`auth=denied`). Unset: the full matrix above must pass.
- A webhook module is self-contained: it runs with **no module-specific env
  vars** in the engine's environment (its own config.json carries its
  credentials; env vars are only the fallback). `GET /api/webhooks` shows the
  module's config.json with the value of every
  `webhookSecret`/`apiKey`/`apiToken`/`token` key as `***`, and a module with
  a status route reports each credential's **source** (`config.json` /
  `env NAME` / `missing`) — never a value. The concrete per-module checks live
  in that module's VALIDATION.md.
- `GET /` serves the built dashboard only when `web/dist` exists **before**
  the engine starts (otherwise the placeholder page is shown — restart needed
  after a build).
- The dashboard's 401 → token prompt → localStorage flow works with a fresh
  browser profile; stored tokens survive reload.
- With `LOG_SINKS=stdout,file,logstash`: file sink lines are identical to
  stdout; the logstash sink delivers NDJSON batches (no crash on flush
  failure when the endpoint is down).
- `npm run prisma:generate` prints one fragment line per
  `webhooks/<name>/model.prisma`, assembles engine schema + fragments into
  `prisma/generated/schema.prisma`, and the generated client exposes typed
  models for extension tables (one typed model per model declared in a
  fragment — e.g. `exampleEvent` from the demo webhook); a model/table collision
  exits 1 without generating. `npm run db:check` exits 0 on a fully migrated database.
  `npm run db:migrate` finishes with that same client regeneration (its step 3),
  and `npm run db:migrate -- --skip-generate` omits it.
- `node --check` passes on every `src/*.js` **and** every `webhooks/**/*.js`
  (excluding `node_modules`) — module code is loaded in-process, so a syntax
  error there is a runtime failure.
- `npm test` (the engine suite plus the module suites: `node --test
  "test/**/*.test.js" "webhooks/*/test/**/*.test.js"`) passes with no
  database and no network — the engine suite runs the token/generic-auth
  logic against a fake Prisma client. A module's suites are first-class
  deliverables, not extras — which behaviours they pin is module detail,
  stated by that module's README/VALIDATION.md, not by this file.
- With Postgres stopped (`docker compose stop`), rule 14 extends to modules:
  provider deliveries must still ack normally, and the engine stays up and
  serves the other webhooks. Each module's degraded-mode contract — which
  routes answer 503/200-with-error, what gets logged, what resumes without a
  restart — is stated in that module's VALIDATION.md and must hold there.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Rules:
- When graphify-out/graph.json exists, use the graph before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. For a precise structural lookup, run a terse `file:line` command — `graphify def NAME`, `graphify callers NAME` / `graphify callees NAME` (add `--depth 3` for callers of callers), `graphify chain FROM TO`, `graphify importers FILE`, `graphify tests NAME`, or `graphify outline FILE`; `callers` already cross-checks with rg, so do not grep again to confirm. Use `graphify query "<question>"` for a broad question about how a feature spans files. Read raw files only for the lines these commands point to. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. When the answer is under a Markdown heading, `graphify section "<heading>"` prints that section's text, so the .md need not be opened. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.
