# VALIDATION — webhooks/gated

Module rows supplementing the engine matrix in the root AGENTS.md. The gate
itself is engine code (`src/generic-auth.js`); these rows verify the module's
posture end-to-end through it.

## Unit suite (no DB, no network — runs under `npm test`)

`test/gated.test.js` pins: no `auth` export, `useGlobalAuth: true` present in
config.json, handler 201 + note, module never reads config.json itself.

## Preconditions (live rows)

Engine running, `DISABLE_TEST_WEBHOOKS` unset, `.env` defaults
(`AUTH_MODE=bearer`, `AUTH_BEARER_TOKEN=dev-token-change-me`). Hmac rows
re-run the engine with `AUTH_MODE=hmac`, `AUTH_HMAC_SECRETS=secretA` (+
`secretB` during rotation).

## Matrix (bearer mode)

| # | Request | Expected | DB row `auth` |
|---|---------|----------|---------------|
| G1 | `POST /webhook/gated`, no credentials | 401 | `denied` |
| G2 | with `Authorization: Bearer <master>` | 201 | `generic` |
| G3 | with a db-managed token (`POST /api/tokens` as master → `whk_…`) | 201 | `generic` (log line names the token — rule 15) |
| G4 | revoke that token, retry G3 | 401 | `denied` |

## Matrix (hmac mode)

| # | Request | Expected | DB row `auth` |
|---|---------|----------|---------------|
| G5 | valid `X-Signature` from secret A **or** rotated secret B | 201 | `generic` |
| G6 | wrong `X-Signature` | 401 | `denied` |

## Replay

| # | Check | Expected |
|---|-------|----------|
| G7 | `POST /api/calls/<G2-id>/replay` with engine token | 200 (replay answered 201); `generic`, `replayedFromId` set — replay forwards the **caller's** credentials (stored ones are redacted) |
| G8 | (hmac mode) replay a G5 row | 201; body re-signed with the engine's current secret |

## Degraded mode (Postgres stopped, rule 14)

| # | Check | Expected |
|---|-------|----------|
| D1 | G2 with DB down | still **201** — master token is env-only, no DB touch |
| D2 | G3 with DB down | **401** — db tokens need the table; degrade closed, engine stays up (engine matrix row 26) |
| D3 | DB restored, no restart | G3 works again immediately |
