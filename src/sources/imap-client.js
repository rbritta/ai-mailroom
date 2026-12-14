'use strict';

/**
 * A small IMAP4rev1 client (RFC 3501), with only what a mailbox source needs:
 * LOGIN, CAPABILITY, LIST, EXAMINE/SELECT and the UID forms of SEARCH, FETCH,
 * STORE, MOVE, COPY and EXPUNGE. One command at a time on one connection, over
 * TLS. No dependencies.
 *
 * `run(command)` sends one command and gives back everything the server said
 * until its tagged answer: `{ status, code, text, data }`, where `data` holds
 * the untagged responses (`{ kind: 'FETCH', num, value }`, `{ kind: 'SEARCH',
 * value: [...] }`, `{ kind: 'OK', code, text }`...). A NO or BAD answer
 * rejects with an `ImapError`. A command past `timeoutMs`, an aborted signal or
 * a dropped connection ends the connection: what the server would say next can
 * no longer be matched to a command.
 *
 * Values come out of the parser as: strings (atoms and quoted strings, UTF-8),
 * Buffers (literals: header and body bytes), arrays (parenthesized lists) and
 * null (NIL). `quote(s)` and `literal(buf)` build the arguments of a command.
 */

const tls = require('tls');

class ImapError extends Error {
  constructor(message, { status = null, code = null } = {}) {
    super(message);
    this.name = 'ImapError';
    this.status = status;
    this.code = code;
  }
}

const SP = 0x20;
const CR = 0x0d;
const LF = 0x0a;

/** An argument sent as a literal ({n} then the bytes), for text a quoted string cannot carry. */
const literal = (buf) => ({ literal: Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8') });

/** A string argument: quoted when it is plain ASCII, else a literal. */
function quote(s) {
  const t = String(s);
  if (/^[\x20-\x7e]*$/.test(t)) return `"${t.replace(/[\\"]/g, (c) => `\\${c}`)}"`;
  return literal(t);
}

/**
 * Splits a response into values. `segments` alternate text (Buffer) and
 * literal bytes: a text segment that ends in `{n}` is followed by its literal.
 */
function parseValues(segments) {
  const root = [];
  const stack = [root];
  const top = () => stack[stack.length - 1];
  for (let s = 0; s < segments.length; s++) {
    const seg = segments[s];
    if (seg.isLiteral) { top().push(seg.bytes); continue; }
    const b = seg.bytes;
    let i = 0;
    while (i < b.length) {
      const c = b[i];
      if (c === SP || c === CR || c === LF) { i++; continue; }
      if (c === 0x28) { const list = []; top().push(list); stack.push(list); i++; continue; }   // (
      if (c === 0x29) { if (stack.length > 1) stack.pop(); i++; continue; }                     // )
      if (c === 0x22) {                                                                          // "
        const out = [];
        i++;
        while (i < b.length && b[i] !== 0x22) {
          if (b[i] === 0x5c && i + 1 < b.length) i++;
          out.push(b[i]);
          i++;
        }
        i++;
        top().push(Buffer.from(out).toString('utf8'));
        continue;
      }
      if (c === 0x7b) {                                                                          // {n} literal marker
        const close = b.indexOf(0x7d, i);
        if (close !== -1 && /^\{\d+\+?\}$/.test(b.toString('latin1', i, close + 1))) { i = close + 1; continue; }
      }
      // an atom; a [section] inside it may hold spaces and parens: BODY[HEADER.FIELDS (FROM TO)]<0>
      const start = i;
      let depth = 0;
      while (i < b.length) {
        const d = b[i];
        if (d === 0x5b) depth++;
        else if (d === 0x5d) depth = Math.max(0, depth - 1);
        else if (!depth && (d === SP || d === 0x28 || d === 0x29 || d === CR || d === LF || d === 0x22)) break;
        i++;
      }
      const atom = b.toString('utf8', start, i);
      top().push(atom.toUpperCase() === 'NIL' ? null : atom);
    }
  }
  return root;
}

/** `* OK [UIDVALIDITY 3] text` and `A1 NO [CODE] text`: the code and the text. */
function statusParts(rest) {
  const m = /^\[([^\]]*)\]\s?(.*)$/s.exec(rest);
  return m ? { code: m[1], text: m[2] } : { code: null, text: rest };
}

/**
 * Opens a connection and logs in. `connect(options)` makes the socket (tls.connect
 * by default; a test passes net.connect). Resolves to the client.
 */
async function openImap({ host, port = 993, user, password, connect = null, timeoutMs = 60e3, signal = null }) {
  if (signal && signal.aborted) throw signal.reason;
  const socket = connect ? connect({ host, port }) : tls.connect({ host, port, servername: host });
  const c = client(socket, { timeoutMs, name: host });
  try {
    await c.greeting(signal);
    if (!c.capabilities.size) await c.capability(signal);
    if (c.capabilities.has('LOGINDISABLED')) throw new ImapError(`${host} does not take LOGIN on this connection`);
    if (!c.preauth) {
      try {
        await c.run(['LOGIN', quote(user), quote(password)], { signal });
      } catch (e) {
        if (e instanceof ImapError) throw new ImapError(`${host} refused the login: ${e.message}. With Gmail, Yahoo or iCloud, use an app password`, { status: e.status, code: e.code });
        throw e;
      }
    }
    await c.capability(signal);   // servers may say more once logged in
    return c;
  } catch (e) {
    c.destroy(e);
    throw e;
  }
}

function client(socket, { timeoutMs, name }) {
  let buf = Buffer.alloc(0);
  let segments = [];        // the response being read
  let need = 0;             // bytes of literal still to read
  let tagN = 0;
  let current = null;       // { tag, data, resolve, reject, cont }
  let greeted = null;
  let closedError = null;
  const queue = [];
  const self = {
    capabilities: new Set(),
    preauth: false,
    selected: null,         // { name, write, uidValidity, exists, permanentFlags }
    get closed() { return !!closedError; },
  };

  const fail = (e) => {
    if (closedError) return;
    closedError = e;
    if (greeted) greeted.reject(e);
    if (current) current.reject(e);
    current = null;
    for (const q of queue.splice(0)) q.reject(e);
    socket.destroy();
  };
  socket.on('error', (e) => fail(new ImapError(`${name}: ${e.message}`)));
  socket.on('close', () => fail(new ImapError(`${name}: the connection closed`)));
  socket.on('data', (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    try { drain(); } catch (e) { fail(e); }
  });

  function drain() {
    for (;;) {
      if (need) {
        if (buf.length < need) return;
        segments.push({ isLiteral: true, bytes: buf.subarray(0, need) });
        buf = buf.subarray(need);
        need = 0;
        continue;
      }
      const eol = buf.indexOf('\r\n');
      if (eol === -1) return;
      const line = buf.subarray(0, eol);
      buf = buf.subarray(eol + 2);
      const lit = /\{(\d+)\+?\}$/.exec(line.toString('latin1', Math.max(0, line.length - 24)));
      segments.push({ isLiteral: false, bytes: line });
      if (lit) { need = Number(lit[1]); if (need) continue; segments.push({ isLiteral: true, bytes: Buffer.alloc(0) }); continue; }
      const done = segments;
      segments = [];
      response(done);
    }
  }

  function response(segs) {
    const head = segs[0].bytes;
    const first = head.toString('utf8');
    if (first.startsWith('+')) { if (current && current.cont) current.cont(); return; }
    if (first.startsWith('* ')) {
      const rest = first.slice(2);
      const st = /^(OK|NO|BAD|BYE|PREAUTH)\b ?(.*)$/is.exec(rest);
      if (st) {
        const kind = st[1].toUpperCase();
        const { code, text } = statusParts(st[2]);
        if (code && /^CAPABILITY /i.test(code)) setCaps(code.slice(11));
        if (greeted) {
          if (kind === 'BYE') { greeted.reject(new ImapError(`${name} said BYE: ${text}`)); return; }
          self.preauth = kind === 'PREAUTH';
          greeted.resolve();
          greeted = null;
          return;
        }
        if (kind === 'BYE') { fail(new ImapError(`${name} closed the connection: ${text}`)); return; }
        if (current) current.data.push({ kind, code, text });
        return;
      }
      const values = parseValues([{ isLiteral: false, bytes: head.subarray(2) }, ...segs.slice(1)]);
      let num = null;
      if (typeof values[0] === 'string' && /^\d+$/.test(values[0])) num = Number(values.shift());
      const kind = String(values.shift() || '').toUpperCase();
      if (kind === 'CAPABILITY') setCaps(values.join(' '));
      if (current) current.data.push({ kind, num, value: num !== null && kind === 'FETCH' ? values[0] : values });
      return;
    }
    // tagged
    const sp = first.indexOf(' ');
    const tag = first.slice(0, sp);
    if (!current || tag !== current.tag) return;
    const m = /^(OK|NO|BAD)\b ?(.*)$/is.exec(first.slice(sp + 1));
    const status = m ? m[1].toUpperCase() : 'BAD';
    const { code, text } = statusParts(m ? m[2] : first);
    if (code && /^CAPABILITY /i.test(code)) setCaps(code.slice(11));
    const done = current;
    current = null;
    if (status === 'OK') done.resolve({ status, code, text, data: done.data });
    else done.reject(new ImapError(`${status}${code ? ` [${code}]` : ''} ${text}`.trim(), { status, code }));
    next();
  }

  function setCaps(s) {
    self.capabilities = new Set(String(s).trim().split(/\s+/).filter(Boolean).map((x) => x.toUpperCase()));
  }

  /** Limits a wait: past `timeoutMs`, or when the signal aborts, the connection ends. */
  function limited(p, signal, what) {
    return new Promise((ok, no) => {
      let t = null;
      const stop = () => { const e = signal.reason; fail(e instanceof Error ? e : new ImapError(`${name}: aborted`)); no(e); };
      if (signal) {
        if (signal.aborted) { stop(); return; }
        signal.addEventListener('abort', stop, { once: true });
      }
      if (timeoutMs) {
        t = setTimeout(() => {
          const e = new ImapError(`${name}: no answer to ${what} in ${Math.round(timeoutMs / 1000)} s`);
          fail(e);
          no(e);
        }, timeoutMs);
      }
      p.then(ok, no).finally(() => { clearTimeout(t); if (signal) signal.removeEventListener('abort', stop); });
    });
  }

  self.greeting = (signal) => {
    if (closedError) return Promise.reject(closedError);
    return limited(new Promise((resolve, reject) => { greeted = { resolve, reject }; }), signal, 'the greeting');
  };

  function next() {
    if (current || !queue.length || closedError) return;
    current = queue.shift();
    current.start();
  }

  /**
   * Sends one command: `parts` are strings (sent as they are, space-separated)
   * and `literal()` arguments. Resolves to `{ status, code, text, data }`.
   */
  self.run = (parts, { signal = null } = {}) => {
    if (closedError) return Promise.reject(closedError);
    const list = Array.isArray(parts) ? parts : [parts];
    const what = String(typeof list[0] === 'string' ? list[0] : 'a command').split(' ').slice(0, 2).join(' ');
    const p = new Promise((resolve, reject) => {
      const tag = `M${++tagN}`;
      const job = { tag, data: [], resolve, reject, cont: null };
      job.start = async () => {
        try {
          let out = `${tag}`;
          for (const a of list) {
            if (a && a.literal) {
              socket.write(`${out} {${a.literal.length}}\r\n`);
              await new Promise((ok) => { job.cont = ok; });
              job.cont = null;
              socket.write(a.literal);
              out = '';
            } else {
              out += ` ${a}`;
            }
          }
          socket.write(`${out}\r\n`);
        } catch (e) {
          reject(e);
        }
      };
      queue.push(job);
      next();
    });
    return limited(p, signal, what);
  };

  self.capability = async (signal) => { await self.run('CAPABILITY', { signal }); };

  /**
   * EXAMINE (read only) or SELECT (to change flags and move): the mailbox's state. The folder
   * already open is kept, unless `fresh` (a listing wants the count of now, not of then).
   */
  self.open = async (mailbox, { write = false, fresh = false, signal = null } = {}) => {
    const s = self.selected;
    if (!fresh && s && s.name === mailbox && (s.write || !write)) return s;
    self.selected = null;
    const r = await self.run([write ? 'SELECT' : 'EXAMINE', quote(mailbox)], { signal });
    const state = { name: mailbox, write, uidValidity: null, exists: 0, permanentFlags: [] };
    for (const d of r.data) {
      if (d.kind === 'EXISTS') state.exists = d.num;
      const code = d.code || '';
      if (/^UIDVALIDITY /i.test(code)) state.uidValidity = code.slice(12).trim();
      if (/^PERMANENTFLAGS /i.test(code)) state.permanentFlags = code.slice(15).replace(/[()]/g, '').trim().split(/\s+/).filter(Boolean);
    }
    self.selected = state;
    return state;
  };

  self.logout = async () => {
    if (closedError) return;
    try { await self.run('LOGOUT'); } catch { /* the server may close first */ }
    fail(new ImapError(`${name}: logged out`));
  };

  self.destroy = (e) => fail(e || new ImapError(`${name}: closed`));
  self.ref = () => { if (socket.ref) socket.ref(); };
  self.unref = () => { if (socket.unref) socket.unref(); };

  return self;
}

module.exports = { openImap, quote, literal, parseValues, ImapError };
