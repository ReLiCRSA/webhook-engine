# webhooks/gated — generic-auth opt-in demo

Shows the other posture: **no `auth` export**, but `config.json` carries
`{ "useGlobalAuth": true }` — the engine's generic auth then gates this
endpoint. The module itself stays completely auth-agnostic; the engine
injects the gate from env config:

- `AUTH_MODE=bearer` → `Authorization: Bearer <token>` (env master token, or
  any db-managed `whk_…` token from `api_tokens`, engine matrix rows 21–25).
- `AUTH_MODE=hmac` → `X-Signature: HMAC-SHA256(body, secret)` hex; multiple
  comma-separated secrets support rotation.
- `AUTH_MODE=hmac,bearer` → both must pass.
- `AUTH_MODE` empty → generic auth is off; with the flag set but no engine
  auth, startup warns and the endpoint behaves like `open`.

The handler answers **201** (deliberately not 200, so replies from this
webhook are distinguishable in the dashboard and replay viewer).

```bash
curl -si -H "Authorization: Bearer dev-token-change-me" \
  -d 'ping' http://127.0.0.1:3000/webhook/gated
```

Validation matrix: see `VALIDATION.md`. config.json here carries only the
engine-read flag — no credentials — so this module has nothing to redact.
