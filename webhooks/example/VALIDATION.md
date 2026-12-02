# VALIDATION — webhooks/example

Module-owned validation matrix. These rows join the engine matrix in the root
AGENTS.md: **a full pass means engine rows + every module's rows**.

## Unit suite (no DB, no network — runs under `npm test`)

`test/example.test.js` pins: credential source order (config.json first, env
fallback), fail-closed when nothing is configured, malformed-header denies,
`settings.response` live-config reply, raw Buffer echo. All rows must pass.

## Preconditions (live rows)

Engine running (`npm start`, port 3000), `DISABLE_TEST_WEBHOOKS` unset,
`.env` defaults (`AUTH_MODE=bearer`, `AUTH_BEARER_TOKEN=dev-token-change-me`),
and `webhooks/example/config.json` bearerToken matching the token you send
(the dev default matches `.env.example` out of the box).

## Matrix

| # | Request | Expected | DB row `auth` |
|---|---------|----------|---------------|
| E1 | `POST /webhook/example` with `Authorization: Bearer <module token>`, JSON body | 200; reply starts with config's `message`, echoes `body.raw` | `module` |
| E2 | same with wrong bearer token | 401 | `denied` |
| E3 | same with **no** Authorization header | 401 | `denied` |
| E4 | edit `settings.response` in config.json, retry E1 (no restart) | 200 with the new message — live config | `module` |
| E5 | edit `bearerToken`, retry with the OLD token | 401 — config.json is live for auth too | `denied` |
| E6 | `GET /api/webhooks` with engine token | `example.config.bearerToken` shows `***` (redacted) | — |
| E7 | remove `bearerToken` key from config.json, retry E1 with the `.env` token | 200 — env fallback engages | `module` |
| E8 | engine generic auth (e.g. a db token) sent to E1 | irrelevant: module auth **replaces** generic; module check is what runs | per E1–E3 |

## Extension tables

| # | Check | Expected |
|---|-------|----------|
| T1 | `_prisma_migrations` after `npm run db:migrate` | includes `20261103095217_example_events` (module-owned, applied via `prisma migrate deploy` flow) |
| T2 | `npm run prisma:generate` | prints one line for `webhooks/example/model.prisma`; assembled client exposes `exampleEvent` |
| T3 | `npm run db:check` on a fully migrated DB | exit 0 (no drift vs the fragment) |

## Degraded mode (Postgres stopped, rule 14)

| # | Check | Expected |
|---|-------|----------|
| D1 | E1 with DB down | still **200** — auth reads config.json/env, never the DB |
| D2 | log line during D1 | `[db] failed to record webhook call for example…` (recording errors are logged, not thrown) |
| D3 | DB brought back, no engine restart | rows record again immediately |
