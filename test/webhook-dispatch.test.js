'use strict';

/**
 * Route-level regression tests for the /webhook dispatch middleware (src/app.js).
 *
 * Pins the fix for the malformed percent-encoding crash: decodeURIComponent
 * throws URIError on paths like /webhook/%, and this middleware is async on
 * Express 4 — an unguarded throw becomes an unhandled rejection that kills
 * the process pre-auth (and skips call recording, rule 5). The dispatcher
 * must answer 400 and stay alive instead.
 *
 * No database, no network beyond loopback: the 400 paths return before
 * captureRawBody/invoke, so the (down) database is never touched.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createApp } = require('../src/app');
const logger = require('../src/logger');
const { createGenericAuth } = require('../src/generic-auth');

function buildApp() {
  const log = logger.createLogger({ level: 'error', sinks: [] });
  const genericAuth = createGenericAuth({}); // AUTH_MODE unset → null (open)
  return createApp({ logger: log, genericAuth, port: 0 }).app;
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(server, path) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: server.address().port, path, agent: false }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      })
      .on('error', reject);
  });
}

test('malformed percent-encoding in the webhook name answers 400 instead of crashing the engine', async () => {
  const server = await listen(buildApp());
  try {
    for (const path of ['/webhook/%', '/webhook/%zz', '/webhook/%2', '/webhook/a%4']) {
      const res = await request(server, path);
      assert.equal(res.status, 400, `${path} must answer 400, got ${res.status}`);
      const payload = JSON.parse(res.body);
      assert.ok(payload.error, `${path} must carry an error message`);
    }
    // The engine must still be alive after all of the above: the old bug made
    // these requests unhandled rejections that terminated the process.
    const alive = await request(server, '/webhook/%');
    assert.equal(alive.status, 400);
  } finally {
    server.close();
  }
});

test('missing webhook name still answers 400', async () => {
  const server = await listen(buildApp());
  try {
    const res = await request(server, '/webhook/');
    assert.equal(res.status, 400);
    assert.match(JSON.parse(res.body).error, /expected \/webhook/);
  } finally {
    server.close();
  }
});
