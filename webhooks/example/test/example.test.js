'use strict';

/**
 * Module suite for webhooks/example — pins the behaviors its README /
 * VALIDATION.md promise. Pure unit tests: no engine, no database, no network.
 *
 * Pins: credential source order (config.json first, env fallback — rule 9),
 * deny when nothing is configured, constant-time compare behavior, and the
 * live-config reply shape (settings.response wins; raw Buffer echoes as text).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const mod = require('../index');

function fakeRes() {
  return {
    statusCode: null,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; return this; },
  };
}

function ctx({ config = {}, headers = {}, body = {} } = {}) {
  return {
    webhook: 'example',
    headers,
    method: 'POST',
    path: '/webhook/example',
    query: {},
    config,
    body: { url: {}, post: {}, json: null, raw: Buffer.alloc(0), ...body },
  };
}

// --- auth: credential source order (rule 9) -----------------------------------

test('auth: config.json bearerToken is the primary credential', async () => {
  const ok = await mod.auth(ctx({ config: { bearerToken: 'cfg-secret' }, headers: { authorization: 'Bearer cfg-secret' } }));
  assert.equal(ok, true);
  const no = await mod.auth(ctx({ config: { bearerToken: 'cfg-secret' }, headers: { authorization: 'Bearer env-secret' } }));
  assert.equal(no, false, 'config.json wins — an env-master token must not pass when config sets its own');
});

test('auth: env AUTH_BEARER_TOKEN is only the fallback', async () => {
  const prev = process.env.AUTH_BEARER_TOKEN;
  process.env.AUTH_BEARER_TOKEN = 'env-secret';
  try {
    assert.equal(await mod.auth(ctx({ config: {}, headers: { authorization: 'Bearer env-secret' } })), true);
    assert.equal(await mod.auth(ctx({ config: {}, headers: { authorization: 'Bearer nope' } })), false);
  } finally {
    if (prev === undefined) delete process.env.AUTH_BEARER_TOKEN;
    else process.env.AUTH_BEARER_TOKEN = prev;
  }
});

test('auth: nothing configured anywhere → deny (fail closed)', async () => {
  const prev = process.env.AUTH_BEARER_TOKEN;
  delete process.env.AUTH_BEARER_TOKEN;
  try {
    assert.equal(await mod.auth(ctx({ config: {}, headers: { authorization: 'Bearer anything' } })), false);
  } finally {
    if (prev !== undefined) process.env.AUTH_BEARER_TOKEN = prev;
  }
});

test('auth: malformed/missing Authorization header denies', async () => {
  const c = { bearerToken: 's' };
  assert.equal(await mod.auth(ctx({ config: c, headers: {} })), false);
  assert.equal(await mod.auth(ctx({ config: c, headers: { authorization: 'Basic dXNlcjpwYXNz' } })), false);
  assert.equal(await mod.auth(ctx({ config: c, headers: { authorization: 'Bearer' } })), false);
});

test('auth: different-length tokens deny without throwing', async () => {
  assert.equal(await mod.auth(ctx({ config: { bearerToken: 'short' }, headers: { authorization: 'Bearer much-longer-token-value' } })), false);
});

// --- handler: live config + echo shape -----------------------------------------

test('handler: settings.response from ctx.config is the reply head', async () => {
  const res = fakeRes();
  await mod.handler(ctx({ config: { settings: { response: { message: 'hello solar system' } } } }), {}, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.message, 'hello solar system');
  assert.equal(res.body.webhook, 'example');
});

test('handler: no settings → default hint reply', async () => {
  const res = fakeRes();
  await mod.handler(ctx({ config: {} }), {}, res);
  assert.match(res.body.message, /add settings\.response to config\.json/);
});

test('handler: raw Buffer echoes as text (exact bytes, rule 6)', async () => {
  const res = fakeRes();
  const bytes = Buffer.from('{"a":1}', 'utf8');
  await mod.handler(ctx({ body: { raw: bytes, json: { a: 1 } } }), {}, res);
  assert.equal(res.body.body.raw, '{"a":1}');
  assert.deepEqual(res.body.body.json, { a: 1 });
});
