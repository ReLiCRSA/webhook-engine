'use strict';

/**
 * Tests for the config redactor (AGENTS.md rule 9: keys matching
 * secret|token|key|credential|signature must be masked — I-6) and for
 * /api/calls query validation (I-7: junk filters answer 400, never 500).
 * No database: the 400 paths are validated before Prisma is ever touched.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createApp, redactConfig, keyLooksSecret } = require('../src/app');
const logger = require('../src/logger');

// --- redactConfig --------------------------------------------------------------

test('redactConfig masks the rule-9 word set in every naming style', () => {
  const cfg = {
    key: 'k32',
    clientKey: 'ck',
    accessKey: 'ak',
    api_key: 'ak',
    webhookSecret: 'ws',
    bearerToken: 'whk_x',
    signingSignature: 'sig',
    password: 'pw',
    credentialFile: 'creds.json',
    authorization: 'Basic xyz',
    certificate: 'pem',
  };
  const out = redactConfig(cfg);
  for (const k of Object.keys(cfg)) {
    assert.equal(out[k], '***', `${k} must be masked (rule 9)`);
  }
});

test('redactConfig masks nested and arrayed credentials, keeps structure', () => {
  const out = redactConfig({
    useGlobalAuth: true,
    settings: { apiKey: 'sk-live', response: { message: 'hi' } },
    endpoints: [{ url: 'https://x', token: 't' }],
  });
  assert.equal(out.useGlobalAuth, true, 'engine flags are not credentials');
  assert.equal(out.settings.apiKey, '***');
  assert.equal(out.settings.response.message, 'hi');
  assert.equal(out.endpoints[0].url, 'https://x');
  assert.equal(out.endpoints[0].token, '***');
});

test('redactConfig does not over-mask words that merely contain secret substrings', () => {
  const cfg = { monkey: 'banana', keyspace: 'ks', bucketName: 'tb', comment: 'token lives in vault' };
  const out = redactConfig(cfg);
  assert.equal(out.monkey, 'banana');
  assert.equal(out.keyspace, 'ks');
  assert.equal(out.bucketName, 'tb');
  assert.equal(out.comment, 'token lives in vault', 'doc keys pass through');
});

test('keyLooksSecret: camel/snake/kebab word detection', () => {
  assert.ok(keyLooksSecret('clientKey'));
  assert.ok(keyLooksSecret('API_KEY'));
  assert.ok(keyLooksSecret('webhook-secret'));
  assert.ok(!keyLooksSecret('useTLS'));
  assert.ok(!keyLooksSecret('useGlobalAuth'));
  assert.ok(!keyLooksSecret('response'));
});

// --- /api/calls validation (I-7) -------------------------------------------------

function buildApp() {
  const log = logger.createLogger({ level: 'error', sinks: [] });
  return createApp({ logger: log, genericAuth: null, port: 0 }).app;
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function get(server, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, text }));
    }).on('error', reject);
  });
}

test('GET /api/calls rejects junk filters with 400 instead of 500/ignored', async () => {
  const server = await listen(buildApp());
  try {
    for (const path of [
      '/api/calls?status=abc',
      '/api/calls?status=99',
      '/api/calls?since=not-a-date',
      '/api/calls?limit=ten',
      '/api/calls?offset=-1',
    ]) {
      const res = await get(server, path);
      assert.equal(res.status, 400, `${path} must answer 400, got ${res.status}`);
      assert.ok(JSON.parse(res.text).error, `${path} must carry an error message`);
    }
  } finally {
    server.close();
  }
});
