'use strict';

/**
 * A MIME parser for whole messages, as IMAP and .eml files give them
 * (RFC 5322, RFC 2045-2047, RFC 2231), with no dependency.
 *
 * It works on bytes: parts are found with Buffer searches and bodies are
 * decoded from their bytes; only header sections become strings, so a large
 * attachment never does. Email in the wild is often broken, and the parser
 * keeps what it can instead of throwing: a missing final boundary ends the
 * last part at the end of the message, malformed base64 is decoded leniently,
 * and input it cannot read at all becomes one text/plain part with the bytes.
 *
 * A part is { headers, contentType, params, disposition, filename, encoding,
 * content, parts }. A leaf holds its decoded bytes in `content`; a multipart
 * holds its children in `parts`. An attached message (message/rfc822) is a
 * leaf holding that message as it was: parseMessage reads it, when wanted.
 */

const { isUtf8 } = require('node:buffer');
const { decodeWords, htmlToText } = require('./gmail');

const MAX_DEPTH = 20;   // multiparts nested deeper stay leaves, so a crafted message cannot exhaust the stack
const TYPE = /^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/;
const BODY_TYPES = new Set(['text/plain', 'text/html']);
const EXTENSIONS = {
  'application/pdf': '.pdf', 'image/png': '.png', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/pjpeg': '.jpg',
  'text/plain': '.txt', 'text/html': '.html', 'message/rfc822': '.eml',
};

const B64 = new Int8Array(256).fill(-1);
'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.split('').forEach((c, i) => { B64[c.charCodeAt(0)] = i; });
const HEX = new Int8Array(256).fill(-1);
'0123456789abcdef'.split('').forEach((c, i) => { HEX[c.charCodeAt(0)] = i; HEX[c.toUpperCase().charCodeAt(0)] = i; });

const isBlank = (b) => b === 0x20 || b === 0x09;

/** Bytes from whatever came in; a string is taken as bytes (latin1), as an IMAP literal is. */
function toBuffer(raw) {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw == null) return Buffer.alloc(0);
  return Buffer.from(String(raw), 'latin1');
}

/**
 * Lenient base64: bytes outside the alphabet (line breaks, spaces, junk) are
 * skipped, and an '=' closes the quartet it is in, so chunks pasted together
 * decode too. A last quartet with no '=' was cut (a partial fetch) and is
 * dropped, unless `whole` says the input is complete: then it only lacks its
 * padding, and decodes.
 */
function base64(buf, whole) {
  const out = Buffer.alloc(Math.floor(buf.length * 3 / 4) + 3);
  let o = 0;
  let acc = 0;
  let n = 0;
  const close = () => {
    if (n === 2) out[o++] = (acc >> 4) & 255;
    else if (n === 3) { out[o++] = (acc >> 10) & 255; out[o++] = (acc >> 2) & 255; }
    acc = 0;
    n = 0;
  };
  for (let i = 0; i < buf.length; i++) {
    const v = B64[buf[i]];
    if (v >= 0) {
      acc = (acc << 6) | v;
      if (++n === 4) {
        out[o++] = acc >> 16;
        out[o++] = (acc >> 8) & 255;
        out[o++] = acc & 255;
        acc = 0;
        n = 0;
      }
    } else if (buf[i] === 0x3d) close();
  }
  if (whole) close();
  return out.subarray(0, o);
}

/**
 * Quoted-printable: '=XX' is a byte and '=' at the end of a line a soft break
 * (CRLF or a bare LF); an '=' that is neither stays as it is. The whitespace
 * that ends a line is dropped, since RFC 2045 lets a gateway add it, and so is
 * an escape cut at the very end ('=' or '=X', from a partial fetch).
 */
function quotedPrintable(buf) {
  const len = buf.length;
  const out = Buffer.alloc(len);
  let o = 0;
  for (let i = 0; i < len; i++) {
    const c = buf[i];
    if (isBlank(c)) {
      let j = i + 1;
      while (j < len && isBlank(buf[j])) j++;
      const endsLine = j === len || buf[j] === 0x0a || buf[j] === 0x0d;
      if (!endsLine) while (i < j) out[o++] = buf[i++];
      i = j - 1;
      continue;
    }
    if (c !== 0x3d) { out[o++] = c; continue; }
    if (i + 1 >= len) break;
    if (HEX[buf[i + 1]] >= 0) {
      if (i + 2 >= len) break;
      if (HEX[buf[i + 2]] >= 0) { out[o++] = HEX[buf[i + 1]] * 16 + HEX[buf[i + 2]]; i += 2; continue; }
    }
    let j = i + 1;
    while (j < len && isBlank(buf[j])) j++;
    if (j === len) break;
    if (buf[j] === 0x0a) { i = j; continue; }
    if (buf[j] === 0x0d) { i = buf[j + 1] === 0x0a ? j + 1 : j; continue; }
    out[o++] = c;
  }
  return out.subarray(0, o);
}

/** `whole` says the bytes are a complete body, not a partial fetch (see base64). */
function transfer(buf, encoding, whole) {
  const enc = String(encoding || '').trim().toLowerCase();
  if (enc === 'base64') return base64(buf, whole);
  if (enc === 'quoted-printable') return quotedPrintable(buf);
  return buf;
}

/**
 * Undoes a Content-Transfer-Encoding: base64, quoted-printable, anything else
 * as it is. Safe on a partial fetch: a base64 quartet or a QP escape cut at
 * the end is dropped, not guessed.
 */
function decodeTransfer(buf, encoding) {
  return transfer(toBuffer(buf), encoding, false);
}

/**
 * Bytes to text in a charset: TextDecoder's labels (utf-8, iso-8859-1,
 * windows-1252, us-ascii, gb2312...). An unknown charset reads as UTF-8 rather
 * than failing, and a UTF-8 byte order mark wins over the label and is dropped.
 */
// windows-1252's 0x80-0x9F; the rest is latin1
const CP1252 = [
  0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
];

/** windows-1252 (what latin1 and iso-8859-1 mean in email), by hand: Node 22.13 decodes it as plain latin1. */
function cp1252(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    out += String.fromCharCode(...Array.from(bytes.subarray(i, i + 8192), (b) => (b >= 0x80 && b < 0xa0 ? CP1252[b - 0x80] : b)));
  }
  return out;
}

function decodeCharset(buf, charset) {
  const bytes = toBuffer(buf);
  let label = String(charset || '').trim().replace(/^["']|["']$/g, '') || 'utf-8';
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) label = 'utf-8';
  let decoder;
  try {
    decoder = new TextDecoder(label);
  } catch {
    decoder = new TextDecoder('utf-8');
  }
  if (decoder.encoding === 'windows-1252') return cp1252(bytes);
  try {
    return decoder.decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/**
 * Header lines to [{ name, value }], in order. A line that starts with
 * whitespace continues the one before (RFC 5322 unfolding: the line break goes,
 * the whitespace stays). Lines that are not 'name: value', such as an mbox
 * "From " line, are skipped.
 */
function parseHeaders(text) {
  const headers = [];
  let last = null;
  for (const line of text.split(/\r?\n/)) {
    if (line[0] === ' ' || line[0] === '\t') {
      if (last) last.value += line;
      continue;
    }
    last = null;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).replace(/[ \t]+$/, '');
    if (!/^[!-9;-~]+$/.test(name)) continue;
    last = { name, value: line.slice(colon + 1) };
    headers.push(last);
  }
  for (const h of headers) h.value = h.value.trim();
  return headers;
}

/**
 * An entity's headers and body, split at the first empty line. With no empty
 * line it is all headers; with no header at all it is all body, so a part
 * that lost its headers keeps its text. Headers are read as UTF-8 when they
 * are valid UTF-8 (RFC 6532), else as latin1; `utf8` says which.
 */
function splitEntity(buf) {
  let headEnd = buf.length;
  let bodyStart = buf.length;
  if (buf[0] === 0x0a) { headEnd = 0; bodyStart = 1; }
  else if (buf[0] === 0x0d && buf[1] === 0x0a) { headEnd = 0; bodyStart = 2; }
  else {
    const lf = buf.indexOf('\n\n');
    const crlf = buf.indexOf('\n\r\n');
    if (lf !== -1 && (crlf === -1 || lf < crlf)) { headEnd = lf + 1; bodyStart = lf + 2; }
    else if (crlf !== -1) { headEnd = crlf + 1; bodyStart = crlf + 3; }
  }
  const head = buf.subarray(0, headEnd);
  const utf8 = isUtf8(head);
  const headers = parseHeaders(head.toString(utf8 ? 'utf8' : 'latin1'));
  if (!headers.length && headEnd > 0) return { headers, body: buf, utf8 };
  return { headers, body: buf.subarray(bodyStart), utf8 };
}

function unquote(v) {
  if (v[0] !== '"') return v;
  let out = '';
  for (let i = 1; i < v.length; i++) {
    if (v[i] === '\\' && i + 1 < v.length) out += v[++i];
    else if (v[i] === '"') break;
    else out += v[i];
  }
  return out;
}

/** '%E2%82%AC' and the plain characters around it, as bytes (RFC 2231). */
function percentDecode(s) {
  return Buffer.concat(s.split(/(%[0-9A-Fa-f]{2})/).map((t) => (/^%[0-9A-Fa-f]{2}$/.test(t) ? Buffer.from([parseInt(t.slice(1), 16)]) : Buffer.from(t, 'utf8'))));
}

/**
 * An RFC 2231 value from its sections, in order. Section 0 may start with
 * charset'language'; encoded sections next to each other are decoded together,
 * so a character split between two sections survives.
 */
function joinSections(sections) {
  let charset = 'utf-8';
  let out = '';
  let pending = [];
  const flush = () => {
    if (pending.length) out += decodeCharset(Buffer.concat(pending), charset);
    pending = [];
  };
  for (const s of sections) {
    if (!s.encoded) { flush(); out += s.value; continue; }
    let v = s.value;
    if (s.n === 0) {
      const m = v.match(/^([^']*)'[^']*'([\s\S]*)$/);
      if (m) { charset = m[1] || 'utf-8'; v = m[2]; }
    }
    pending.push(percentDecode(v));
  }
  flush();
  return out;
}

/**
 * 'type/sub; a=1; b="x y"' -> { value: 'type/sub', params: { a: '1', b: 'x y' } }.
 * The value and the parameter names are lowercased; RFC 2231 forms (name*,
 * name*0, name*0*) are put back together and decoded, and win over a plain
 * name= of the same name, which clients send beside them for older readers.
 */
function parseValue(s) {
  const segments = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted && ch === '\\' && i + 1 < s.length) { cur += ch + s[++i]; continue; }
    if (ch === '"') quoted = !quoted;
    if (ch === ';' && !quoted) { segments.push(cur); cur = ''; continue; }
    cur += ch;
  }
  segments.push(cur);
  const plain = new Map();
  const extended = new Map();   // name -> sections
  for (const seg of segments.slice(1)) {
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const name = seg.slice(0, eq).trim().toLowerCase();
    if (!name) continue;
    const value = unquote(seg.slice(eq + 1).trim());
    const m = name.match(/^(.+?)\*(\d+)?(\*?)$/);
    if (!m) {
      if (!plain.has(name)) plain.set(name, value);
      continue;
    }
    const n = m[2] === undefined ? 0 : Number(m[2]);
    const sections = extended.get(m[1]) || [];
    if (!sections.some((x) => x.n === n)) sections.push({ n, encoded: m[2] === undefined || m[3] === '*', value });
    extended.set(m[1], sections);
  }
  const params = {};
  for (const [name, value] of plain) params[name] = value;
  for (const [name, sections] of extended) params[name] = joinSections(sections.sort((a, b) => a.n - b.n));
  return { value: segments[0].trim().toLowerCase(), params };
}

/**
 * The parts of a multipart body, as [start, end) ranges, or null when no
 * delimiter is found at all. A delimiter is a line that is exactly
 * '--boundary' or '--boundary--', with only whitespace after it, so the
 * boundary's text inside a line is not one. The line break before a delimiter
 * belongs to it, not to the part. Preamble and epilogue are left out; with no
 * closing delimiter the last part runs to the end.
 */
function splitMultipart(body, delim) {
  const ranges = [];
  let found = false;
  let start = -1;   // -1 in the preamble
  let from = 0;
  for (;;) {
    const i = body.indexOf(delim, from);
    if (i === -1) break;
    from = i + 1;
    if (i > 0 && body[i - 1] !== 0x0a) continue;
    let j = i + delim.length;
    const closing = body[j] === 0x2d && body[j + 1] === 0x2d;
    if (closing) j += 2;
    while (j < body.length && (isBlank(body[j]) || body[j] === 0x0d)) j++;
    if (j < body.length && body[j] !== 0x0a) continue;
    found = true;
    if (start >= 0) {
      let end = i;
      if (end > start && body[end - 1] === 0x0a) {
        end--;
        if (end > start && body[end - 1] === 0x0d) end--;
      }
      ranges.push([start, end]);
    }
    if (closing) return ranges;
    start = Math.min(j + 1, body.length);
    from = start;
  }
  if (!found) return null;
  if (start >= 0 && start < body.length) ranges.push([start, body.length]);
  return ranges;
}

function rawLeaf(buf) {
  return { headers: [], contentType: 'text/plain', params: {}, disposition: null, filename: null, encoding: '7bit', content: Buffer.from(buf), parts: [] };
}

function parseEntity(buf, depth, defaultType) {
  try {
    const { headers, body, utf8 } = splitEntity(buf);
    const head = { headers };
    const type = parseValue(header(head, 'Content-Type'));
    const cd = parseValue(header(head, 'Content-Disposition'));
    const contentType = TYPE.test(type.value) ? type.value : defaultType;
    // RFC 2183: an unknown disposition is treated as attachment
    const disposition = !cd.value ? null : cd.value === 'inline' ? 'inline' : 'attachment';
    const filename = decodeWords(cd.params.filename || type.params.name || '').trim() || null;
    const encoding = (header(head, 'Content-Transfer-Encoding').trim().split(/[\s;(]/)[0] || '7bit').toLowerCase();
    const part = { headers, contentType, params: type.params, disposition, filename, encoding, content: null, parts: [] };
    if (contentType.startsWith('multipart/') && type.params.boundary && depth < MAX_DEPTH) {
      const ranges = splitMultipart(body, Buffer.from(`--${type.params.boundary}`, utf8 ? 'utf8' : 'latin1'));
      if (ranges) {
        // RFC 2046: in a digest, a part with no Content-Type is a message
        const inner = contentType === 'multipart/digest' ? 'message/rfc822' : 'text/plain';
        part.content = Buffer.alloc(0);
        part.parts = ranges.map(([s, e]) => parseEntity(body.subarray(s, e), depth + 1, inner));
        return part;
      }
    }
    const decoded = transfer(body, encoding, true);
    part.content = decoded === body ? Buffer.from(body) : decoded;   // a copy: a part does not hold the whole message
    return part;
  } catch {
    return rawLeaf(buf);
  }
}

/**
 * A whole message (a Buffer, or a string of latin1 bytes) as its root part.
 * Never throws: input it cannot read is one text/plain leaf with the bytes.
 */
function parseMessage(raw) {
  let buf;
  try {
    buf = toBuffer(raw);
  } catch {
    buf = Buffer.alloc(0);
  }
  return parseEntity(buf, 0, 'text/plain');
}

/** The first header of that name, any case; '' when there is none. Not RFC 2047-decoded. */
function header(part, name) {
  const want = String(name).toLowerCase();
  const h = ((part && part.headers) || []).find((x) => String(x.name).toLowerCase() === want);
  return h ? String(h.value) : '';
}

/** A leaf's content as text, in its charset (UTF-8 when it names none). */
function textOf(part) {
  return decodeCharset(part && part.content, (part && part.params && part.params.charset) || 'utf-8');
}

/** Every leaf under a part, depth first, in order (the part itself when it is one). */
function leaves(part) {
  const out = [];
  const walk = (p) => {
    if (!p) return;
    if (p.parts && p.parts.length) p.parts.forEach(walk);
    else out.push(p);
  };
  walk(part);
  return out;
}

/** A file rather than the text of the email: a text part with a name is a body only when it says inline. */
function isAttachment(p) {
  return p.disposition === 'attachment' || (!!p.filename && !(BODY_TYPES.has(p.contentType) && p.disposition === 'inline'));
}

/**
 * The body as a string, as the other sources give it: with 'text' the first
 * plain-text part, else the first HTML part as text; with 'html' the first
 * HTML part, else the first plain-text one. Taking the first of the preferred
 * type picks it among the alternatives of a multipart/alternative too.
 */
function bodyOf(root, bodyType = 'text') {
  const candidates = leaves(root).filter((p) => BODY_TYPES.has(p.contentType) && !isAttachment(p));
  const plain = candidates.find((p) => p.contentType === 'text/plain');
  const html = candidates.find((p) => p.contentType === 'text/html');
  if (bodyType === 'html') return html ? textOf(html) : plain ? textOf(plain) : '';
  if (plain) return textOf(plain);
  return html ? htmlToText(textOf(html)) : '';
}

/** A name for a file that came without one; an attached message is named after its subject. */
function nameOf(p) {
  if (p.filename) return p.filename;
  if (p.contentType === 'message/rfc822') {
    const subject = decodeWords(header(splitEntity(p.content), 'Subject')).replace(/\s+/g, ' ').trim();
    return `${subject || 'message'}.eml`;
  }
  return `attachment${EXTENSIONS[p.contentType] || ''}`;
}

/**
 * The files: every leaf with a file name or disposition attachment, and every
 * attached message. Inline images with a name count, as in the Gmail source.
 * `size` is the decoded size.
 */
function attachmentsOf(root) {
  return leaves(root)
    .filter((p) => p.filename || p.disposition === 'attachment' || p.contentType === 'message/rfc822')
    .map((p) => ({ name: nameOf(p), contentType: p.contentType, size: p.content.length, content: p.content }));
}

module.exports = { parseMessage, header, decodeTransfer, decodeCharset, textOf, leaves, bodyOf, attachmentsOf };
