# webhooks/open — the open endpoint

Deliberately minimal: **no `auth` export and no config.json**. The engine
leaves such endpoints open and warns about them at startup (rule 3). Handy
for development and for webhooks that do their own transport-level security
(IP allowlists, CDN signatures…). To gate it instead: export `auth(ctx)` or
add `config.json` with `{ "useGlobalAuth": true }`.

The handler answers **200** with a note; it accepts any method and does not
read the body — good target for GET/query and form-POST shapes.

```bash
curl -s 'http://127.0.0.1:3000/webhook/open?x=1'
curl -s -d 'a=1&b=2' http://127.0.0.1:3000/webhook/open
```

Validation matrix: see `VALIDATION.md`. It is also the engine matrix's row-4/5
target and the replay demo (`POST /api/calls/<id>/replay` of one of its rows).
