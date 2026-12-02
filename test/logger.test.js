'use strict';

/**
 * Log-injection guard tests (src/logger.js): line sinks (stdout, file) must
 * write exactly one physical line per record no matter what control characters
 * reach scope/message — e.g. a webhook name decoded from %0a in a URL, or a
 * multi-line error stack. The logstash (NDJSON) sink stays structurally
 * faithful because JSON.stringify escapes control chars itself.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createLogger, formatLine, escapeControl } = require('../src/logger');

// --- escapeControl -------------------------------------------------------------

test('escapeControl escapes newline/CR/tab with readable escapes', () => {
  assert.equal(escapeControl('a\nb\rc\td'), 'a\\nb\\rc\\td');
});

test('escapeControl kills ESC/ANSI and C1 control characters', () => {
  assert.equal(escapeControl('\u001b[31mred'), '\\x1b[31mred', 'ANSI color injection neutralized');
  assert.equal(escapeControl('a\u0085b'), 'a\\x85b');
  assert.equal(escapeControl('del\u007fhere'), 'del\\x7fhere');
});

test('escapeControl leaves normal (including unicode) text untouched', () => {
  assert.equal(escapeControl('POST /webhook/exämple → 200 ✓'), 'POST /webhook/exämple → 200 ✓');
});

// --- formatLine ------------------------------------------------------------------

test('formatLine keeps one record on one line and does not mutate the record', () => {
  const record = { ts: 'T', level: 'warn', scope: 'webhook:evil\nINJECTED', message: 'one\nINJECTED two' };
  const line = formatLine(record);
  assert.ok(!line.includes('\n'), 'formatted line must contain no raw newline');
  assert.match(line, /webhook:evil\\nINJECTED/);
  assert.match(line, /one\\nINJECTED two/);
  assert.equal(record.scope, 'webhook:evil\nINJECTED', 'structured sinks still see the raw value');
});

// --- end-to-end through the file sink ----------------------------------------------

test('a %0a webhook name cannot forge lines in the file sink', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logger-test-'));
  const file = path.join(dir, 'engine.log');
  try {
    const log = createLogger({ level: 'info', sinks: ['file'], file });
    const evil = 'webhook:' + decodeURIComponent('%0aINJECTED BY ATTACKER');
    log.child(evil).warn(`unknown webhook: ${decodeURIComponent('%0a')} and stack\u0001noise`);
    log.child('engine').error(new Error('line1\nline2').stack);
    log.close();

    const contents = fs.readFileSync(file, 'utf8');
    const lines = contents.split('\n').filter(Boolean);
    assert.equal(lines.length, 2, 'two records must be two physical lines — no forgery');
    assert.ok(lines.every((l) => /^\d{4}-\d{2}-\d{2}T\S+ \[[A-Z ]{5}\] \[/.test(l)), 'every line is a real record start');
    assert.ok(lines[0].includes('\\nINJECTED BY ATTACKER'), 'injected scope renders escaped');
    assert.ok(lines[1].includes('line1\\nline2'), 'multi-line stacks are escaped, still greppable');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
