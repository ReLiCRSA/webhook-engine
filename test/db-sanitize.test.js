'use strict';

/**
 * Rule-7 boundary tests for the call-log header guards (src/db.js):
 * sanitizeHeaders (allowlist + x-* count cap + value-length cap) and
 * redactAuthorization (never store bearer tokens verbatim; the 4-char
 * display prefix is deliberate). No database.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const db = require('../src/db');
const { sanitizeHeaders, redactAuthorization, MAX_STORED_X_HEADERS, MAX_HEADER_VALUE_LEN } = db;

test('allowlist headers are always kept; non-x junk is never stored', () => {
  const out = sanitizeHeaders({
    authorization: 'Bearer whk_sup3rlongtokenvalue',
    'x-signature': 'deadbeef',
    'content-type': 'application/json',
    'user-agent': 'curl/8',
    'x-forwarded-for': '203.0.113.7',
    accept: '*/*',
    host: 'example.local',
    cookie: 'session=abc',
  });
  assert.deepEqual(Object.keys(out).sort(), [
    'authorization', 'content-type', 'user-agent', 'x-forwarded-for', 'x-signature',
  ]);
  assert.equal(out['x-signature'], 'deadbeef', 'signature stays for HMAC/replay forensics');
});

test('unbounded x-* stuffing is capped at MAX_STORED_X_HEADERS extras', () => {
  const headers = { 'x-signature': 'sig' };
  for (let i = 0; i < MAX_STORED_X_HEADERS + 15; i++) headers[`x-junk-${i}`] = 'x'.repeat(300);
  const out = sanitizeHeaders(headers);
  const junk = Object.keys(out).filter((k) => k.startsWith('x-junk'));
  assert.equal(junk.length, MAX_STORED_X_HEADERS, 'junk count must be capped');
  assert.equal(out['x-signature'], 'sig', 'allowlist x-header does not consume the junk budget');
});

test('long header values are truncated with an explicit marker', () => {
  const long = 'y'.repeat(MAX_HEADER_VALUE_LEN + 1000);
  const out = sanitizeHeaders({ 'x-huge': long });
  assert.ok(out['x-huge'].startsWith('y'.repeat(MAX_HEADER_VALUE_LEN)));
  assert.match(out['x-huge'], /truncated from 1256 chars/);
  assert.ok(out['x-huge'].length < MAX_HEADER_VALUE_LEN + 40);
});

test('repeated header arrays are capped, each value truncated', () => {
  const many = Array.from({ length: 50 }, (_, i) => `v${i}`);
  const out = sanitizeHeaders({ 'x-multi': many });
  assert.equal(out['x-multi'].length, 10);
  assert.equal(out['x-multi'][0], 'v0');
});

test('bearer Authorization is redacted to a 4-char display prefix, never verbatim', () => {
  const master = 'Bearer dev-token-change-me';
  const out = redactAuthorization(master);
  assert.equal(out, 'Bearer dev-…');
  assert.ok(!out.includes('token-change-me'), 'the rest of the credential never reaches the row');
  assert.equal(redactAuthorization('Bearer whk_abcdefghijklmnop'), 'Bearer whk_…');
});

test('Basic Authorization is fully redacted (base64 user:pass is credential material)', () => {
  assert.equal(redactAuthorization('Basic dXNlcjpwYXNz'), 'Basic [redacted]');
});

test('unknown Authorization schemes pass through as display text', () => {
  assert.equal(redactAuthorization('Digest username="alice"'), 'Digest username="alice"');
});

test('sanitizeHeaders redacts bearer AND caps in one pass (combined posture)', () => {
  const headers = { authorization: 'Bearer abcdefghij' };
  for (let i = 0; i < MAX_STORED_X_HEADERS + 5; i++) headers[`x-filler-${i}`] = 'z'.repeat(500);
  const out = sanitizeHeaders(headers);
  assert.equal(out.authorization, 'Bearer abcd…');
  assert.equal(Object.keys(out).filter((k) => k.startsWith('x-filler')).length, MAX_STORED_X_HEADERS);
  for (const k of Object.keys(out)) if (k.startsWith('x-filler')) assert.ok(out[k].includes('truncated'));
});
