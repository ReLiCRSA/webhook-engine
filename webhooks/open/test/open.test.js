'use strict';

/**
 * Module suite for webhooks/open — pins what its README / VALIDATION.md
 * promise: NO auth export (endpoint stays open regardless of engine
 * AUTH_MODE) and a 200 note reply. No engine, no database, no network.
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

test('no auth export — the engine leaves this endpoint open', () => {
  assert.equal(mod.auth, undefined, 'exporting auth would change the posture to module');
});

test('handler answers 200 with the open-endpoint note', async () => {
  const res = fakeRes();
  const ctx = { webhook: 'open', headers: {}, method: 'GET', path: '/webhook/open', query: { x: '1' }, body: { url: {}, post: {}, json: null, raw: Buffer.alloc(0) } };
  await mod.handler(ctx, {}, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.webhook, 'open');
  assert.match(res.body.note, /no auth configured/);
});

test('no config.json — open posture is the absence of auth, not a flag', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'config.json')), false);
});
