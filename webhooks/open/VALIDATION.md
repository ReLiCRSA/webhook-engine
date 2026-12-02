# VALIDATION — webhooks/open

Module rows supplementing the engine matrix in the root AGENTS.md.

## Unit suite (no DB, no network — runs under `npm test`)

`test/open.test.js` pins: no `auth` export, no config.json (open posture =
absence of auth), handler 200 + note.

## Preconditions (live rows)

Engine running, `DISABLE_TEST_WEBHOOKS` unset. Generic auth config varies per
row — `open` must be **unaffected** by it (that's the point).

## Matrix

| # | Request | Expected | DB row `auth` |
|---|---------|----------|---------------|
| O1 | `GET /webhook/open?x=1` (AUTH_MODE=bearer) | 200, note echoes webhook name | `none` |
| O2 | `POST /webhook/open` form body `a=1&b=2` | 200 | `none` (stored row's `body.url` shows `{a:"1",b:"2"}`) |
| O3 | switch engine to `AUTH_MODE=hmac` (+secrets), retry O1 | still **200** — open webhooks ignore AUTH_MODE (engine matrix row 14) | `none` |
| O4 | `GET /webhook/open` with a bogus `Authorization` header | still 200 — credentials are not consulted at all | `none` |
| O5 | replay a stored O1 row: `POST /api/calls/<id>/replay` (engine token) | 200 (replay answered 200); new `open`/GET row, query rebuilt, `replayedFromId` set | `none` |
| O6 | `DISABLE_TEST_WEBHOOKS=true`, retry O1 | 404 like an unknown webhook (engine invariant) | `denied` |

## Degraded mode (Postgres stopped, rule 14)

| # | Check | Expected |
|---|-------|----------|
| D1 | O1 with DB down | **200** — no auth, no DB dependency |
| D2 | log during D1 | connection-retry warning; no request failure, no crash |
| D3 | DB restored, no restart | rows resume |
