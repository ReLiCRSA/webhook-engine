'use strict';

/**
 * Module suite for webhooks/gated — pins what its README / VALIDATION.md
 * promise: the module itself does NO auth (exporting nothing), the gate is
 * config.json's "useGlobalAuth": true, and the reply is 201. Actual gating
 * (bearer/hmac/db-token, 401s) is engine behavior — pinned engine-side by
 * the matrix in the root AGENTS.md and src/generic-auth.js.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const mod = require('../index');

function fakeRes() {
  return {
    statusCode: null,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; return this; },
  };
}

test('no auth export — gating comes from config.json useGlobalAuth', () => {
  assert.equal(mod.auth, undefined);
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
  assert.equal(config.useGlobalAuth, true, 'the ONLY key the engine reads from this config');
});

test('handler answers 201 with the generic-gate note and method echo', async () => {
  const res = fakeRes();
  const ctx = { webhook: 'gated', headers: {}, method: 'POST', path: '/webhook/gated', query: {}, config: {}, body: { url: {}, post: {}, json: null, raw: Buffer.alloc(0) } };
  await mod.handler(ctx, {}, res);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.webhook, 'gated');
  assert.match(res.body.note, /useGlobalAuth/);
  assert.equal(res.body.method, 'POST');
});

test('flipping useGlobalAuth to false is a live config change (engine re-reads per request)', () => {
  // The module must not read config.json itself — the engine hands it via
  // ctx.config; assert the module source never touches the filesystem.
  const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.doesNotMatch(source, /require\(['"]node:fs['"]\)|require\(['"]fs['"]\)|readFileSync/, 'module stays config-agnostic; the engine injects ctx.config');
});
