'use strict';

/**
 * Raw-body byte fidelity (AGENTS.md rule 6: ctx.body.raw must be the EXACT
 * bytes the client sent).
 *
 * Strings are not safe carriers for arbitrary bytes: UTF-8 decoding of a
 * non-UTF-8 payload replaces invalid sequences with U+FFFD and re-encoding
 * produces different bytes — which would corrupt HMAC signatures, stored
 * call bodies, and replay resends. So the pipeline carries Buffers end to
 * end, and only the JSON body column in Postgres uses a tagged encoding:
 *
 *   body.raw     string   — present only when the bytes round-trip exactly
 *                           through UTF-8 (text bodies: JSON, forms, XML…)
 *   body.rawB64  string   — present only when they do NOT (binary bodies);
 *                           base64 of the exact bytes, raw is then absent
 *
 * Legacy rows (written before this change) store `raw` as a possibly-mangled
 * string; storedRawBytes() re-encodes those as UTF-8, which is the best
 * possible reconstruction.
 */

/** Thrown by body capture when the request body exceeds the configured cap. */
class BodyTooLargeError extends Error {
  constructor(limitBytes) {
    super(`request body exceeds ${limitBytes} bytes`);
    this.name = 'BodyTooLargeError';
    this.limit = limitBytes;
  }
}

/** Normalize a captured body (Buffer or legacy string) to a Buffer. */
function toBuffer(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw === undefined || raw === null) return Buffer.alloc(0);
  return Buffer.from(String(raw), 'utf8');
}

/**
 * Serialize exact body bytes for the JSON `body` column. UTF-8 round-trip is
 * injective, so when re-encoding the decoded text yields the original bytes
 * the text form is stored as-is; anything else goes to base64.
 * @returns {{ raw?: string, rawB64?: string }}
 */
function serializeRawBytes(raw) {
  const buf = toBuffer(raw);
  if (buf.length === 0) return { raw: '' };
  const text = buf.toString('utf8');
  if (Buffer.from(text, 'utf8').equals(buf)) return { raw: text };
  return { rawB64: buf.toString('base64') };
}

/**
 * Recover the exact bytes from a stored body JSON (rawB64 wins when present;
 * otherwise UTF-8 of `raw`, matching what record time guaranteed for text).
 */
function storedRawBytes(body) {
  if (!body || typeof body !== 'object') return Buffer.alloc(0);
  if (typeof body.rawB64 === 'string') return Buffer.from(body.rawB64, 'base64');
  if (body.raw === undefined || body.raw === null) return Buffer.alloc(0);
  if (Buffer.isBuffer(body.raw)) return body.raw;
  return Buffer.from(String(body.raw), 'utf8');
}

module.exports = { BodyTooLargeError, toBuffer, serializeRawBytes, storedRawBytes };
