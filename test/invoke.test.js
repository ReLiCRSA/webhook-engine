'use strict';

/**
 * Pipeline tests for src/invoke.js — response lifecycle and safety timer
 * (AGENTS.md rule 2). Route-level over loopback with a fake discover/db; no
 * real webhook modules, no database, no network beyond 127.0.0.1.
 *
 * Pins:
 *  - handlers MAY answer asynchronously after returning (the old 50 ms grace
 *    finalizer wrongly 500'd them — rule 2 says only the 30 s net cuts off),
 *  - the safety net writes 500 only when nothing was sent yet; with headers
 *    already out it ENDS the partial stream instead of appending JSON,
 *  - plain res.end() records the status the client actually saw (200), not 500.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const { invoke } = require('../src/invoke');
const { buildContext } = require('../src/normalize');
const { captureRawBody } = require('../src/app');
const logger = require('../src/logger');

function harness(mod, { handlerTimeoutMs } = {}) {
  const recorded = [];
  const fakeDb = {
    recordWebhookCall: async (ctx, status, auth, durationMs) => {
      recorded.push({ webhook: ctx.webhook, status, auth, durationMs });
    },
  };
  const fakeDiscover = { getWebhook: () => ({ module: mod, config: {} }) };
  const log = logger.createLogger({ level: 'error', sinks: [] });

  const app = express();
  app.use('/webhook', async (req, res) => {
    const raw = await captureRawBody(req);
    const ctx = buildContext(raw, req, 't');
    await invoke({ req, res, webhookName: 't', rawBody: raw, ctx, db: fakeDb, logger: log, discover: fakeDiscover, genericAuth: null, handlerTimeoutMs });
  });
  return { app, recorded };
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function get(server, path = '/webhook/t') {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, text }));
    }).on('error', reject);
  });
}

async function withServer(mod, opts, fn) {
  const h = harness(mod, opts);
  const server = await listen(h.app);
  try {
    return { result: await fn(server), recorded: h.recorded };
  } finally {
    server.close();
  }
}

test('handler answering asynchronously after returning is NOT finalized early (rule 2)', async () => {
  const mod = {
    handler(ctx, req, res) {
      // returns immediately; replies 200 ms later, like a provider fetch
      setTimeout(() => res.status(200).json({ late: true }), 200);
    },
  };
  const { result, recorded } = await withServer(mod, {}, async (server) => get(server));
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.text), { late: true });
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].status, 200);
});

test('safety net answers 500 when the handler never responds at all', async () => {
  const mod = { handler() {} };
  const { result, recorded } = await withServer(mod, { handlerTimeoutMs: 120 }, async (server) => get(server));
  assert.equal(result.status, 500);
  assert.match(JSON.parse(result.text).error, /handler timeout/);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].status, 500);
});

test('safety net ends a partially streamed response instead of appending JSON', async () => {
  const mod = {
    handler(ctx, req, res) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('partial-stream');
      // never ends — the net must close the stream, not append a 500 body
    },
  };
  const { result, recorded } = await withServer(mod, { handlerTimeoutMs: 120 }, async (server) => get(server));
  assert.equal(result.status, 200);
  assert.equal(result.text, 'partial-stream'); // no {"error":"handler timeout"} glued on
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].status, 200); // recorded as what the client was told
});

test('plain res.end() without status() records the status the client saw (200)', async () => {
  const mod = { handler(ctx, req, res) { res.end('ok'); } };
  const { result, recorded } = await withServer(mod, {}, async (server) => get(server));
  assert.equal(result.status, 200);
  assert.equal(result.text, 'ok');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].status, 200, 'wrapResponse must default to res.statusCode, not 500');
});

test('handler throwing after partial output ends cleanly; before output answers 500', async () => {
  const lateThrow = {
    handler(ctx, req, res) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('half');
      throw new Error('boom after headers');
    },
  };
  const a = await withServer(lateThrow, {}, async (server) => get(server));
  assert.equal(a.result.status, 200);
  assert.equal(a.result.text, 'half');

  const earlyThrow = { handler() { throw new Error('boom'); } };
  const b = await withServer(earlyThrow, {}, async (server) => get(server));
  assert.equal(b.result.status, 500);
  assert.match(JSON.parse(b.result.text).error, /internal error/);
});
