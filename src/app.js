'use strict';

/**
 * Express application: routing, raw-body capture, dashboard API, static web.
 *
 * Routes:
 *   /webhook/:name(/...)   dispatch to webhooks/<name> via the invoke pipeline
 *   /api/webhooks          list discovered webhooks + their auth mode
 *   /api/calls?webhook=&method=&status=&since=&limit=&offset=
 *   /api/calls/:id/replay  replay one recorded call (loopback re-dispatch)
 *   /api/whoami            how this caller authenticated (master|db-token|hmac)
 *   /api/tokens            db bearer tokens — GET list, POST create, DELETE :id
 *                          (master-token principals only; other callers 403)
 *   /                       static web/dist (dashboard)
 *
 * The raw request body is always captured first, before anything else reads
 * the stream, as a Buffer of the exact client bytes (rule 6) — modules get
 * it via ctx.body.raw, generic HMAC auth signs these bytes, and replay
 * resends them. Bodies over MAX_BODY_BYTES are answered 413 up front.
 */

const fs = require('fs');
const path = require('path');
const express = require('express');

const discover = require('./discover');
const { createGenericAuth } = require('./generic-auth');
const { buildContext } = require('./normalize');
const { BodyTooLargeError, toBuffer } = require('./raw-body');
const db = require('./db');
const { listCalls } = db;
const apiTokens = require('./api-tokens');
const { invoke } = require('./invoke');
const { replayCall } = require('./replay');

const WEB_DIST = path.join(__dirname, '..', 'web', 'dist');

// Unbounded body capture is a memory-exhaustion DoS: any unauthenticated
// client could stream gigabytes into /webhook/<anything>. Bodies are capped
// (Content-Length pre-check + per-chunk accounting for chunked requests) and
// oversized requests are answered 413 BEFORE the module or auth ever sees
// them. MAX_BODY_BYTES is read per request, like config.json.
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

function maxBodyBytes() {
  const n = Number(process.env.MAX_BODY_BYTES);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_BODY_BYTES;
}

/**
 * Capture the raw request body as a Buffer — the EXACT bytes the client sent
 * (rule 6; a string would lossily transcode non-UTF-8 payloads). Rejects with
 * BodyTooLargeError as soon as the accumulated size crosses the cap.
 *
 * Manual 'data' listeners, not for-await: throwing out of a stream's async
 * iterator destroys the stream (and its socket), which swallows the 413 the
 * dispatcher then tries to write. On overflow we PAUSE the stream — the
 * socket stays open, the 413 flushes, and the dispatcher tears the request
 * down after the response finishes.
 */
async function captureRawBody(req) {
  if (req._rawBody !== undefined) return req._rawBody;
  const limit = maxBodyBytes();
  const declared = Number(req.headers && req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLargeError(limit);
  const chunks = [];
  let total = 0;
  const raw = await new Promise((resolve, reject) => {
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limit) {
        req.pause();
        reject(new BodyTooLargeError(limit));
        return;
      }
      chunks.push(chunk);
    });
    req.once('end', () => resolve(Buffer.concat(chunks)));
    req.once('aborted', () => reject(new Error('request aborted during body capture')));
    req.once('error', reject);
  });
  req._rawBody = raw;
  return raw;
}

/**
 * config.json may carry module secrets (webhook secrets, API tokens). The
 * dashboard API must never echo them: string values under keys whose WORDS
 * look secret-bearing (secret/token/key/credential/signature/password/
 * authorization/…) are replaced with '***'. Word-split matching (kebab,
 * snake_case and camelCase) keeps AGENTS.md rule 9's promise literally true:
 * `key`, `clientKey`, `apiKey`, `signing_key` all mask, while words that
 * merely contain those substrings do not false-positive (e.g. `monkey`,
 * `keyspace` stay visible as non-credential settings). Keys ending in
 * Comment/Help are documentation-only and pass through. Structure and
 * non-secret settings stay visible.
 */
const SECRET_KEY_WORDS = new Set([
  'secret', 'token', 'key', 'credential', 'credentials', 'signature',
  'password', 'passwd', 'apikey', 'authorization', 'cert', 'certificate',
]);

function keyLooksSecret(key) {
  const words = String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
  return words.some((w) => SECRET_KEY_WORDS.has(w));
}
const DOC_KEY_RE = /(comment|help|note|description|instructions)$/i;

function redactConfig(value, key = '') {
  if (Array.isArray(value)) return value.map((v) => redactConfig(v, key));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactConfig(v, k);
    return out;
  }
  if (DOC_KEY_RE.test(key)) return value;
  if (keyLooksSecret(key) && value != null && value !== '') return '***';
  return value;
}

/**
 * Generic-auth gate for /api/* and anything else marked protected. Beyond the
 * boolean gate it tags req.authPrincipal ({ source: master|db-token|hmac, … })
 * so the token-management routes can enforce the master-only rule: the env
 * bearer token (AUTH_BEARER_TOKEN) is the only credential allowed to
 * create/list/revoke db tokens; db tokens access everything else.
 */
function makeAuthGuard(genericAuth, logger) {
  return async function guard(req, res, next) {
    if (!genericAuth) return next();
    const raw = await captureRawBody(req).catch(() => '');
    const ctx = buildContext(raw, req, 'api');
    const { ok, principal } = await genericAuth.verifyIdentity(ctx, raw);
    if (!ok) {
      logger.warn(`api ${req.method} ${req.path} → 401 (auth failed)`);
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    req.authPrincipal = principal || { source: 'unknown' };
    next();
  };
}

/** Master-only gate for the /api/tokens routes (403 for everyone else). */
function makeMasterOnlyGuard(logger) {
  return function masterOnly(req, res) {
    if (!req.authPrincipal || req.authPrincipal.source !== 'master') {
      logger.warn(
        `api ${req.method} ${req.path} → 403 (token management requires the env master bearer token; caller: ` +
          `${req.authPrincipal ? req.authPrincipal.source : 'none'}`
      );
      res.status(403).json({ error: 'master token required' });
      return false;
    }
    return true;
  };
}

function mapTokenError(res, e, route, log) {
  if (e instanceof apiTokens.TokenInputError) {
    res.status(400).json({ error: e.message });
    return;
  }
  if (db.isDbUnreachable(e)) {
    log.warn(`${route}: database unavailable (${e.message})`);
    res.status(503).json({ error: 'database unavailable' });
    return;
  }
  log.error(`${route} failed: ${e.stack || e.message}`);
  res.status(500).json({ error: 'internal error' });
}

function createApp({ logger, genericAuth, port }) {
  const app = express();
  const apiRouter = express.Router();

  // --- webhook dispatch (all methods: GET, POST, PATCH, DELETE, ...) -------
  // Mounted at /webhook (not /webhook/:name) so req.path is relative and the
  // name can be derived for every HTTP method. This middleware is TERMINAL:
  // it owns the response end-to-end and never calls next().
  app.use(
    '/webhook',
    async (req, res) => {
      // decodeURIComponent throws on malformed percent-encoding (e.g.
      // "/webhook/%"). This middleware is async and Express 4 does not catch
      // rejected promises — an unguarded throw is an unhandled rejection that
      // kills the process pre-auth, so decode defensively and answer 400.
      let name;
      try {
        name = decodeURIComponent(req.path.split('/').filter(Boolean)[0] || '');
      } catch {
        res.status(400).json({ error: 'malformed percent-encoding in path' });
        return;
      }
      if (!name) {
        res.status(400).json({ error: 'expected /webhook/<name>' });
        return;
      }
      try {
        // Capture the raw body stream once, before the module runs — modules
        // read it from ctx.body, and generic HMAC auth signs these exact bytes.
        const raw = await captureRawBody(req);
        const ctx = buildContext(raw, req, name);
        await invoke({ req, res, webhookName: name, rawBody: raw, ctx, db, logger, discover, genericAuth });
      } catch (e) {
        if (e instanceof BodyTooLargeError) {
          logger.warn(`webhook ${name}: ${e.message} → 413`);
          // Tear the upload down only AFTER the 413 has been fully flushed,
          // and GRACEFULLY: req.destroy() sends TCP RST, which discards the
          // just-sent response from the client's receive buffer when it is
          // still mid-upload. socket.end() sends FIN so the 413 is delivered;
          // a timer handles clients that linger without reading it.
          res.setHeader('connection', 'close');
          res.once('finish', () => {
            req.socket.end();
            setTimeout(() => req.socket.destroy(), 5000).unref();
          });
          res.status(413).json({ error: `request body exceeds ${e.limit} bytes (MAX_BODY_BYTES)` });
          return;
        }
        logger.error(`webhook dispatch error: ${e.stack || e.message}`);
        if (!res.headersSent) res.status(500).end('internal error');
      }
    }
  );

  // --- dashboard API ---------------------------------------------------------
  apiRouter.use(makeAuthGuard(genericAuth, logger));

  apiRouter.get('/webhooks', (req, res) => {
    const webhooks = discover.listWebhooks().map((w) => {
      // getWebhook re-reads config.json fresh (like the request path), so a
      // config edit is reflected here without a restart too.
      const entry = discover.getWebhook(w.name);
      const mod = entry ? entry.module : null;
      const config = (entry && entry.config) || {};
      let authMode;
      if (mod && typeof mod.auth === 'function') authMode = 'module';
      else if (config.useGlobalAuth === true) authMode = genericAuth ? 'generic' : 'none (global auth disabled)';
      else authMode = 'none';
      return { name: w.name, auth: authMode, config: redactConfig(config) };
    });
    res.json({ webhooks });
  });

  apiRouter.get('/calls', async (req, res) => {
    const { webhook, method, status, since, limit, offset } = req.query;
    // Validate before Prisma sees them: junk filters answered 500 (NaN status
    // made Prisma throw) or were silently ignored — the dashboard builds
    // these query strings, so bad input is a 400, not a server error.
    if (status !== undefined && !/^\d{3}$/.test(String(status))) {
      res.status(400).json({ error: 'status must be a three-digit HTTP status code' });
      return;
    }
    if (since !== undefined && Number.isNaN(Date.parse(String(since)))) {
      res.status(400).json({ error: 'since must be a parseable date (e.g. 2026-12-01 or ISO 8601)' });
      return;
    }
    if (limit !== undefined && !/^\d+$/.test(String(limit))) {
      res.status(400).json({ error: 'limit must be a non-negative integer' });
      return;
    }
    if (offset !== undefined && !/^\d+$/.test(String(offset))) {
      res.status(400).json({ error: 'offset must be a non-negative integer' });
      return;
    }
    try {
      const result = await listCalls({ webhook, method, status, since, limit, offset });
      res.json({ total: result.total, limit: Number(limit) || 100, offset: Number(offset) || 0, rows: result.rows });
    } catch (e) {
      if (db.isDbUnreachable(e)) {
        logger.warn(`api /calls: database unavailable (${e.message})`);
        res.status(503).json({ error: 'database unavailable' });
        return;
      }
      logger.error(`api /calls failed: ${e.message}`);
      res.status(500).json({ error: 'internal error' });
    }
  });

  // Replay one recorded call: re-dispatches it to this engine over loopback
  // (see src/replay.js). The replay authenticates with the CALLER's
  // credentials — the original ones were redacted at rest and are gone.
  apiRouter.post('/calls/:id/replay', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'expected numeric call id' });
      return;
    }
    if (!port) {
      logger.error('api /calls/:id/replay: engine port not configured (createApp port option)');
      res.status(500).json({ error: 'internal error' });
      return;
    }
    try {
      const result = await replayCall({
        callId: id,
        port,
        callerAuthorization: req.headers['authorization'] || null,
        genericAuth,
        db,
        logger,
      });
      if (result.notFound) {
        res.status(404).json({ error: `call not found: ${id}` });
        return;
      }
      // The replay RAN even if the webhook answered 401/500 — that outcome is
      // recorded as data (call row), not as an API error.
      res.json(result);
    } catch (e) {
      if (db.isDbUnreachable(e)) {
        logger.warn(`api /calls/${id}/replay: database unavailable (${e.message})`);
        res.status(503).json({ error: 'database unavailable' });
        return;
      }
      logger.error(`api /calls/${id}/replay failed: ${e.stack || e.message}`);
      res.status(500).json({ error: 'internal error' });
    }
  });

  // Who am I? The dashboard uses this to decide whether the current caller
  // is the env MASTER (may manage db tokens) or a db token (may not).
  apiRouter.get('/whoami', (req, res) => {
    res.json({ principal: req.authPrincipal || { source: 'none' } });
  });

  // --- db-managed bearer tokens (master-only management) ---------------------
  // GET  /tokens             → metadata for every token (never hash or plaintext)
  // POST /tokens             → { name, expiresAt? } ; response carries the ONLY
  //                            copy of the plaintext (sha256 at rest, rule 7)
  // POST /tokens/:id/revoke  → soft revoke (sets revokedAt; row kept as audit
  //                            trail) — same shape as /calls/:id/replay
  const masterOnly = makeMasterOnlyGuard(logger);

  apiRouter.get('/tokens', (req, res) => {
    if (!masterOnly(req, res)) return;
    apiTokens
      .listTokens()
      .then((tokens) => res.json({ total: tokens.length, tokens }))
      .catch((e) => mapTokenError(res, e, 'api /tokens', logger));
  });

  apiRouter.post('/tokens', (req, res) => {
    if (!masterOnly(req, res)) return;
    let input;
    try {
      input = apiTokens.parseTokenRequest(req._rawBody || '');
    } catch (e) {
      res.status(400).json({ error: e.message });
      return;
    }
    apiTokens
      .createToken(input)
      .then(({ plaintext, token }) => {
        logger.info(`api POST /tokens → created db token "${token.name}" (#${token.id}) by master`);
        res.status(201).json({ token, plaintext });
      })
      .catch((e) => mapTokenError(res, e, 'api POST /tokens', logger));
  });

  apiRouter.post('/tokens/:id/revoke', (req, res) => {
    if (!masterOnly(req, res)) return;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'expected numeric token id' });
      return;
    }
    apiTokens
      .revokeToken(id)
      .then((token) => {
        if (!token) {
          res.status(404).json({ error: `token not found: ${id}` });
          return;
        }
        logger.info(`api POST /tokens/${id}/revoke → revoked db token "${token.name}" by master`);
        res.json({ token });
      })
      .catch((e) => mapTokenError(res, e, `api POST /tokens/${id}/revoke`, logger));
  });

  app.use('/api', apiRouter);

  // --- static dashboard -------------------------------------------------------
  if (fs.existsSync(WEB_DIST)) {
    app.use(express.static(WEB_DIST));
    // SPA-ish fallback for any GET that is not an API call, not a webhook, and
    // not a static asset hit by express.static above.
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/webhook/')) {
        next();
        return;
      }
      res.sendFile(path.join(WEB_DIST, 'index.html'));
    });
  } else {
    app.get('/', (req, res) => {
      res.status(200).type('text/html').send(
        '<!doctype html><title>webhook-engine</title><h1>webhook-engine</h1>' +
          '<p>The dashboard is not built yet. Run <code>npm run web:build</code> and restart, or' +
          ' use <code>npm run web:dev</code> for development.</p>'
      );
    });
  }

  // --- 404 fallback -------------------------------------------------------------
  app.use((req, res) => {
    res.status(404).json({ error: 'not found' });
  });

  return { app, genericAuth, apiRouter };
}

module.exports = { createApp, captureRawBody, redactConfig, keyLooksSecret, WEB_DIST };
