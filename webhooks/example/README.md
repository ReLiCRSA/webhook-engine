# webhooks/example — module-level auth demo

The reference module: it shows **module auth** (exported `auth(ctx)` replaces
the engine's generic auth for this webhook), **module-owned live config**, and
**config.json as the credential file** (AGENTS.md rule 9).

## What it does

- `auth(ctx)` — bearer check. Credential source order:
  1. `webhooks/example/config.json` → `"bearerToken"` (primary)
  2. env `AUTH_BEARER_TOKEN` (fallback only)
  Nothing configured anywhere → deny (fail closed). Comparison is
  `crypto.timingSafeEqual`.
- `handler` — replies with `settings.response` from config.json (re-read per
  request, no restart) plus the engine's normalized views (`method`, `path`,
  `query`, `body.url/post/json/raw`). `ctx.body.raw` is a Buffer of the exact
  request bytes; the echo decodes it as text.

## Credential handling

The `bearerToken` shipped in git is the dev default from `.env.example`.
**Edit it on the host** for anything real (the file is tracked — never commit
a real credential). The key name contains `token`, so `GET /api/webhooks`
redacts its value to `***`. Deployments that keep secrets out of git can
delete the key and rely on the env fallback.

## Extension tables

This module owns two Prisma migrations (`migrations/`) and a schema fragment
(`model.prisma`) — the pattern for module-owned tables. `npm run
prisma:generate` assembles the fragment so modules get typed models
(`getPrisma().exampleEvent`); `npm run db:check` fails on drift. Never merge
fragments into the engine `prisma/schema.prisma` (see root AGENTS.md rule 4).

## Try it

```bash
curl -s -u x --header "Authorization: Bearer dev-token-change-me" \
  -H 'content-type: application/json' -d '{"hello":"world"}' \
  http://127.0.0.1:3000/webhook/example
# → 200 {"message":"hello solar system",...,"body":{"raw":"{\"hello\":\"world\"}"}}
```

Validation matrix (live-server rows + unit-suite notes): see `VALIDATION.md`.
