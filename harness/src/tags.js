/**
 * Uniform request tagging.
 *
 * The adapter contract requires every HTTP request to carry
 * `platform`, `family`, `operation`, `route` and `step`. Adapters emit tags
 * through four different hooks (ctx.tag, ctx.tags.add, ctx.onRequest,
 * ctx.recordRequest); the harness provides all of them from one sink.
 */

export const REQUIRED_TAGS = Object.freeze(['platform', 'family', 'operation', 'route', 'step']);
export const TAG_HEADER = 'x-commerce-bench-tags';
export const MAX_TAG_LENGTH = 200;

/** Coerce tag values to bounded strings. */
export function normalizeTags(tags = {}, defaults = {}) {
  const merged = { ...defaults, ...tags };
  const out = {};
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined || value === null) continue;
    out[key] = String(value).slice(0, MAX_TAG_LENGTH);
  }
  return out;
}

export function validateTags(tags = {}) {
  const missing = REQUIRED_TAGS.filter((key) => !tags[key]);
  return { valid: missing.length === 0, missing, tags };
}

export function assertTags(tags = {}) {
  const result = validateTags(tags);
  if (!result.valid) {
    throw new Error(`request tags are missing: ${result.missing.join(', ')}`);
  }
  return result.tags;
}

function utf8Bytes(text) {
  const bytes = [];
  for (let index = 0; index < text.length; index += 1) {
    let code = text.codePointAt(index);
    if (code > 0xffff) index += 1;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return bytes;
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function base64urlEncodeBytes(bytes) {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index];
    const b = bytes[index + 1];
    const c = bytes[index + 2];
    out += B64URL[a >> 2];
    out += B64URL[((a & 3) << 4) | ((b ?? 0) >> 4)];
    if (b === undefined) break;
    out += B64URL[((b & 15) << 2) | ((c ?? 0) >> 6)];
    if (c === undefined) break;
    out += B64URL[c & 63];
  }
  return out;
}

function base64urlDecodeBytes(text) {
  const clean = String(text).replace(/=+$/, '');
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (const char of clean) {
    const value = B64URL.indexOf(char);
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return bytes;
}

/** base64url(JSON(tags)), used for the x-commerce-bench-tags header. */
export function encodeTags(tags) {
  return base64urlEncodeBytes(utf8Bytes(JSON.stringify(tags)));
}

export function decodeTags(text) {
  const bytes = base64urlDecodeBytes(text);
  let decoded = '';
  for (let index = 0; index < bytes.length;) {
    const byte = bytes[index];
    if (byte < 0x80) {
      decoded += String.fromCharCode(byte);
      index += 1;
    } else if (byte < 0xe0) {
      decoded += String.fromCharCode(((byte & 0x1f) << 6) | (bytes[index + 1] & 0x3f));
      index += 2;
    } else if (byte < 0xf0) {
      decoded += String.fromCharCode(((byte & 0x0f) << 12) | ((bytes[index + 1] & 0x3f) << 6) | (bytes[index + 2] & 0x3f));
      index += 3;
    } else {
      const code = ((byte & 0x07) << 18) | ((bytes[index + 1] & 0x3f) << 12)
        | ((bytes[index + 2] & 0x3f) << 6) | (bytes[index + 3] & 0x3f);
      decoded += String.fromCodePoint(code);
      index += 4;
    }
  }
  return JSON.parse(decoded);
}

/**
 * One sink fanned out to every adapter hook shape.
 * Returns a function `emit(tags)` plus the hook objects to put on ctx.
 */
export function createTagSink({ platform, onTag = null, maxRecords = 10000 } = {}) {
  const records = [];
  const emit = (fields = {}) => {
    const tags = normalizeTags(fields, { platform });
    if (records.length < maxRecords) records.push(tags);
    if (typeof onTag === 'function') {
      try {
        onTag(tags);
      } catch {
        /* tagging must never break a request */
      }
    }
    return tags;
  };
  return {
    emit,
    records,
    hooks: {
      tag: (fields) => emit(fields),
      tags: { add: (fields) => emit(fields) },
      onRequest: (fields) => emit(fields),
      recordRequest: (record) => emit(record),
    },
  };
}

/** All emitted records carry the five contract tags. */
export function taggingReport(records) {
  const missing = [];
  records.forEach((record, index) => {
    const result = validateTags(record);
    if (!result.valid) missing.push({ index, missing: result.missing, record });
  });
  return { total: records.length, complete: missing.length === 0, missing };
}
