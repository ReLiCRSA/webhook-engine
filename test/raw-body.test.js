'use strict';

/**
 * Byte-fidelity and body-size-cap tests (src/raw-body.js, captureRawBody in
 * src/app.js, HMAC in src/generic-auth.js, replay headers in src/replay.js).
 *
 * Pins AGENTS.md rule 6 (ctx.body.raw = the EXACT bytes the client sent) and
 * the MAX_BODY_BYTES cap (oversized bodies → 413 before auth/module runs).
 * No database, no network beyond loopback.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('node:http');

const {
  BodyTooLargeError,
  serializeRawBytes,
  storedRawBytes,
  toBuffer,
} = require('../src/raw-body');
const { captureRawBody, createApp } = require('../src/app');
const { buildContext } = require('../src/normalize');
const { checksum, createGenericAuth } = require('../src/generic-auth');
const { buildReplayHeaders } = require('../src/replay');
const logger = require('../src/logger');

// --- captureRawBody: cap enforcement ------------------------------------------

function fakeReq(chunks, headers = {}) {
  const { Readable } = require('node:stream');
  const req = Readable.from(chunks);
  req.headers = headers;
  return req;
}

test('captureRawBody returns the exact bytes as a Buffer', async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); // PNG magic
  const req = fakeReq([bytes.subarray(0, 4), bytes.subarray(4)]);
  const raw = await captureRawBody(req);
  assert.ok(Buffer.isBuffer(raw));
  assert.ok(raw.equals(bytes));
  assert.ok(req._rawBody.equals(bytes)); // cached for the rest of the pipeline
});

test('captureRawBody throws BodyTooLargeError mid-stream past the cap', async () => {
  const prev = process.env.MAX_BODY_BYTES;
  process.env.MAX_BODY_BYTES = '64';
  try {
    const req = fakeReq([Buffer.alloc(40), Buffer.alloc(40)], {});
    await assert.rejects(captureRawBody(req), (e) => e instanceof BodyTooLargeError && e.limit === 64);
    req.destroy(); // cap path pauses the stream — close it explicitly in the unit test
  } finally {
    if (prev === undefined) delete process.env.MAX_BODY_BYTES;
    else process.env.MAX_BODY_BYTES = prev;
  }
});

test('captureRawBody rejects on a lying/oversized Content-Length without reading the body', async () => {
  const prev = process.env.MAX_BODY_BYTES;
  process.env.MAX_BODY_BYTES = '64';
  try {
    let iterated = false;
    const req = {
      headers: { 'content-length': '999999' },
      async *[Symbol.asyncIterator]() {
        iterated = true;
      },
    };
    await assert.rejects(captureRawBody(req), BodyTooLargeError);
    assert.equal(iterated, false, 'body must not be read when Content-Length already exceeds the cap');
  } finally {
    if (prev === undefined) delete process.env.MAX_BODY_BYTES;
    else process.env.MAX_BODY_BYTES = prev;
  }
});

// --- storage representation: raw (UTF-8 exact) vs rawB64 (binary) --------------

test('serializeRawBytes keeps text bodies as exact UTF-8 strings', () => {
  const text = '{"naïve":" payloads ✓"}';
  const stored = serializeRawBytes(Buffer.from(text, 'utf8'));
  assert.equal(stored.raw, text);
  assert.equal(stored.rawB64, undefined);
  assert.ok(storedRawBytes(stored).equals(Buffer.from(text, 'utf8')));
});

test('binary bodies round-trip exactly through rawB64', () => {
  const binary = Buffer.from([0xff, 0xfe, 0x00, 0x41, 0x80, 0x81]); // invalid UTF-8
  const stored = serializeRawBytes(binary);
  assert.equal(stored.raw, undefined);
  assert.ok(storedRawBytes(stored).equals(binary), 'recovered bytes must equal the client bytes');
});

test('storedRawBytes rebuilds legacy (pre-rawB64) rows and empty bodies', () => {
  assert.ok(storedRawBytes({ raw: 'plain text' }).equals(Buffer.from('plain text', 'utf8')));
  assert.equal(storedRawBytes(null).length, 0);
  assert.equal(storedRawBytes({}).length, 0);
  assert.equal(toBuffer(undefined).length, 0);
});

// --- HMAC signs the exact bytes -------------------------------------------------

test('checksum signs raw bytes; a UTF-8-mangled string verifies DIFFERENTLY (the I-1 bug)', () => {
  const binary = Buffer.from([0xff, 0xfe, 0x41]);
  const reference = crypto.createHmac('sha256', 'k1').update(binary).digest('hex');
  assert.equal(checksum(binary, 'k1'), reference);
  const mangled = Buffer.from(binary).toString('utf8'); // what capture used to do
  assert.notEqual(checksum(mangled, 'k1'), reference);
});

test('generic HMAC auth accepts a signature over the exact captured bytes', async () => {
  const binary = Buffer.from([0x00, 0xff, 0x10, 0x7f]);
  const signature = crypto.createHmac('sha256', 's3cr3t').update(binary).digest('hex');
  const auth = createGenericAuth({ AUTH_MODE: 'hmac', AUTH_HMAC_SECRETS: 's3cr3t' });
  const ctx = { headers: { 'x-signature': signature } };
  const { ok } = await auth.verifyIdentity(ctx, binary);
  assert.equal(ok, true);
  const stale = await auth.verifyIdentity(ctx, binary.toString('utf8'));
  assert.equal(stale.ok, false, 'signature must stay bound to the exact bytes');
});

// --- buildContext carries Buffers ------------------------------------------------

test('buildContext exposes the exact bytes in ctx.body.raw and parses text views from them', () => {
  const json = Buffer.from('{"a":1}');
  const ctx = buildContext(json, { method: 'POST', headers: { 'content-type': 'application/json' }, query: {}, originalUrl: '/webhook/x' }, 'x');
  assert.ok(Buffer.isBuffer(ctx.body.raw));
  assert.ok(ctx.body.raw.equals(json));
  assert.deepEqual(ctx.body.json, { a: 1 });

  const binary = Buffer.from([0xff, 0xfe]);
  const ctx2 = buildContext(binary, { method: 'POST', headers: {}, query: {}, originalUrl: '/webhook/x' }, 'x');
  assert.ok(ctx2.body.raw.equals(binary), 'non-UTF-8 payload must survive normalization');
});

// --- replay headers from the stored bytes -----------------------------------------

test('buildReplayHeaders recomputes content-length and HMAC from the exact bytes', () => {
  const binary = Buffer.from([0xff, 0xfe, 0x41]);
  const auth = createGenericAuth({ AUTH_MODE: 'hmac', AUTH_HMAC_SECRETS: 'rotate-me' });
  const headers = buildReplayHeaders(
    { headers: { 'content-type': 'application/octet-stream' } },
    { callerAuthorization: null, genericAuth: auth, rawBody: storedRawBytes(serializeRawBytes(binary)), callId: 7 }
  );
  assert.equal(headers['content-length'], String(binary.length));
  assert.equal(
    headers['x-signature'],
    crypto.createHmac('sha256', 'rotate-me').update(binary).digest('hex')
  );
  assert.equal(headers['x-replay'], '7');
});

// --- route level: oversized bodies answer 413, pre-auth, and the engine survives ---

function buildApp() {
  const log = logger.createLogger({ level: 'error', sinks: [] });
  return createApp({ logger: log, genericAuth: null, port: 0 }).app;
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function post(server, path, body) {
  return new Promise((resolve, reject) => {
    let resolved = false;
    let reqError = null;
    const req = http.request(
      { host: '127.0.0.1', port: server.address().port, path, method: 'POST', headers: { 'content-type': 'application/octet-stream' } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          resolved = true;
          resolve({ status: res.statusCode, body: text });
        });
      }
    );
    // The server FINs the connection after the 413 — an aborted write while
    // still uploading is expected. Only fail if NO complete response arrived.
    req.on('error', (e) => (reqError = e));
    req.on('close', () => {
      if (!resolved) reject(reqError || new Error('connection closed without a complete response'));
    });
    req.end(body);
  });
}

test('oversized body is answered 413 before the module runs, engine stays up', async () => {
  const prev = process.env.MAX_BODY_BYTES;
  process.env.MAX_BODY_BYTES = '64';
  const server = await listen(buildApp());
  try {
    const res = await post(server, '/webhook/open', Buffer.alloc(200, 0x61));
    assert.equal(res.status, 413);
    assert.match(JSON.parse(res.body).error, /MAX_BODY_BYTES/);

    // Default cap applies when the env var is unset: 1 MiB + 1 byte → 413.
    delete process.env.MAX_BODY_BYTES;
    const big = await post(server, '/webhook/open', Buffer.alloc(1024 * 1024 + 1, 0x62));
    assert.equal(big.status, 413);

    // Engine alive and still answering after both rejections (the cap must not
    // wedge the dispatcher). Under-cap dispatch itself is pinned by the
    // captureRawBody unit tests — not exercised here to keep the suite
    // database-free (a 200 would record a live row in Postgres).
    process.env.MAX_BODY_BYTES = '64';
    const again = await post(server, '/webhook/open', Buffer.alloc(200, 0x63));
    assert.equal(again.status, 413);
  } finally {
    if (prev === undefined) delete process.env.MAX_BODY_BYTES;
    else process.env.MAX_BODY_BYTES = prev;
    server.close();
  }
});
