'use strict';

/**
 * Example webhook module.
 *
 * Demonstrates MODULE-LEVEL AUTH: exporting `auth(ctx)` replaces the engine's
 * generic (env-configured) auth for this webhook. Any logic works: IP
 * allowlists, API keys, OAuth, signature checks against ctx.body.raw (a
 * Buffer of the exact request bytes), database lookups via the Prisma client
 * (see src/db.js getPrisma()), ...
 *
 * Credentials (AGENTS.md rule 9): this module is its own credential file.
 * The bearer token is read from webhooks/example/config.json ("bearerToken")
 * FIRST and from the env var AUTH_BEARER_TOKEN only as a fallback. The value
 * shipped in git is the documented dev default — edit it on the host, or
 * keep it in env for deployments that keep secrets out of git.
 *
 * Exports:
 *   auth(ctx)     -> Promise<boolean>  (required here; absence = open unless
 *                                       config.json "useGlobalAuth": true)
 *   handler(ctx, req, res)             -> write the response yourself
 */

const crypto = require('crypto');

function constEq(a, b) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

module.exports = {
  // ctx: { webhook, headers, method, path, query, config, body: { url, post, json, raw } }
  async auth(ctx) {
    const header = String(ctx.headers['authorization'] || '');
    const match = header.match(/^Bearer\s+(\S+)$/i);
    if (!match) return false;
    const expected = (ctx.config && ctx.config.bearerToken) || process.env.AUTH_BEARER_TOKEN;
    if (!expected) return false; // no credential configured anywhere → deny
    return constEq(match[1], expected);
  },

  async handler(ctx, req, res) {
    // Module-owned config lives in webhooks/example/config.json — the engine
    // re-reads it on every request and hands it to us as ctx.config ({} when
    // absent). So editing "settings.response" changes this reply live, with
    // no restart. The engine itself only reads "useGlobalAuth".
    const settings = (ctx.config && ctx.config.settings) || {};
    const response = settings.response || { message: 'hello world (add settings.response to config.json)' };

    res.status(200).json({
      // The configured reply comes first (top level): {"message":"hello solar system",...}
      ...response,
      // Then everything the engine normalized, so you can still watch traffic
      // shapes in the dashboard (and the Postgres call log).
      webhook: ctx.webhook,
      method: ctx.method,
      path: ctx.path,
      query: ctx.query,
      body: {
        url: ctx.body.url,
        post: ctx.body.post,
        json: ctx.body.json,
        // ctx.body.raw is a Buffer of the exact request bytes (rule 6);
        // decode for the JSON reply — this demo endpoint only ever serves text.
        raw: Buffer.isBuffer(ctx.body.raw) ? ctx.body.raw.toString('utf8') : ctx.body.raw,
      },
    });
  },
};
