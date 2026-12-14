'use strict';

/**
 * Any mailbox with IMAP as a source: Gmail, Yahoo, iCloud, Fastmail, a company
 * server. It logs in with a user and a password; Gmail, Yahoo and iCloud take
 * an app password (made in the account's security page, with two-step
 * verification on), so nothing has to be registered in a developer console.
 * Outlook.com and Hotmail no longer take passwords over IMAP: use graphSource.
 *
 * Ids. IMAP numbers an email inside one folder, and the number changes when the
 * email moves. So the id is the email's Message-ID, which stays with it
 * wherever it goes, and the folder and number are looked up again when needed.
 * An email without a Message-ID gets `uid:<folder>:<uidvalidity>:<uid>`, which
 * does not survive a move. On Gmail (the server says X-GM-EXT-1), the id is
 * Gmail's own message id in hex, the same id the Gmail API gives, and
 * everything is read from the All Mail folder at once.
 *
 * Folders. Paths read like the other sources: `Inbox`, `Inbox/Bills`,
 * `Archive/2026`, whatever the server's separator. Sent, drafts, junk and trash
 * are skipped by the folder's special use (RFC 6154), and `skipFolders` takes
 * paths too (with everything under them); `folders` lists only some (`['Inbox']`
 * on a big account). On Gmail an email's folder is `Inbox`, else its first
 * label by name, else `Archive`, like gmailSource (the tabs are not visible
 * over IMAP).
 *
 * Filing. `move` uses the server's MOVE (or COPY, then expunges that one email
 * with UIDPLUS); on Gmail it changes labels as Gmail's "Move to" does. A
 * category is an IMAP keyword (a label on Gmail), and `read` sets \Seen.
 *
 * One connection, one command at a time; it logs out after `idleMs` (60 s)
 * without use and logs in again when needed. Each command gives up after
 * `timeoutMs` (60 s). Listing reads new email in batches: the headers, the
 * structure (for `hasAttachments`) and the first 2 KB of the text (the preview).
 * The rest is read only when a handler asks for the body, the headers or the
 * attachments.
 */

const { checkSourceOptions } = require('./http');
const { openImap, quote, ImapError } = require('./imap-client');
const { parseMessage, bodyOf, attachmentsOf, decodeTransfer, decodeCharset } = require('./mime');
const { parseAddresses, decodeWords, htmlToText } = require('./gmail');

const OPTIONS = ['host', 'port', 'user', 'password', 'getPassword', 'folders', 'skipFolders', 'bodyType', 'timeoutMs', 'idleMs', 'cacheMs', 'connect'];
const SKIP_USES = ['\\sent', '\\drafts', '\\junk', '\\trash', '\\all', '\\flagged', '\\important'];
const HEADER_FIELDS = 'FROM TO SUBJECT MESSAGE-ID CONTENT-TYPE';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PREVIEW_BYTES = 2048;
const PREVIEW_CHARS = 255;
const FETCH_BATCH = 200;
const KEEP_IDS = 20000;     // where each id was last seen
const KEEP_PARSED = 4;      // emails kept parsed, for a handler that asks the body, then the attachments

// ── modified UTF-7 (RFC 3501 5.1.3): how IMAP writes folder names ───────────

function decodeMailboxName(s) {
  return String(s).replace(/&([^-]*)-/g, (all, b64) => {
    if (!b64) return '&';
    const bytes = Buffer.from(b64.replace(/,/g, '/'), 'base64');
    let out = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    return out;
  });
}

function encodeMailboxName(s) {
  let out = '';
  let run = '';
  const flush = () => {
    if (!run) return;
    const bytes = Buffer.alloc(run.length * 2);
    for (let i = 0; i < run.length; i++) bytes.writeUInt16BE(run.charCodeAt(i), i * 2);
    out += `&${bytes.toString('base64').replace(/=+$/, '').replace(/\//g, ',')}-`;
    run = '';
  };
  for (const ch of String(s)) {
    const c = ch.codePointAt(0);
    if (c >= 0x20 && c <= 0x7e) { flush(); out += ch === '&' ? '&-' : ch; } else run += ch;
  }
  flush();
  return out;
}

// ── small helpers ───────────────────────────────────────────────────────────

const str = (v) => (Buffer.isBuffer(v) ? v.toString('utf8') : v == null ? '' : String(v));

/** [1, 2, 3, 7, 9, 10] -> '1:3,7,9:10' */
function uidSet(uids) {
  const s = [...new Set(uids.map(Number))].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    out.push(j > i ? `${s[i]}:${s[j]}` : `${s[i]}`);
    i = j;
  }
  return out.join(',');
}

/** The date SEARCH SINCE takes: '13-Dec-2026'. */
const searchDate = (ms) => { const d = new Date(ms); return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`; };

/** INTERNALDATE ('14-Dec-2026 10:00:00 -0300') -> ms. */
function internalDate(s) {
  const m = /^\s*(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})/.exec(str(s));
  if (!m) return NaN;
  const mon = MONTHS.findIndex((x) => x.toLowerCase() === m[2].toLowerCase());
  if (mon < 0) return NaN;
  const off = (Number(m[8]) * 60 + Number(m[9])) * (m[7] === '-' ? -1 : 1);
  return Date.UTC(Number(m[3]), mon, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) - off * 60e3;
}

/** A FETCH answer's list of name/value pairs -> { NAME: value }; BODY[...] keeps its section. */
function fetchMap(list) {
  const out = {};
  if (!Array.isArray(list)) return out;
  for (let i = 0; i + 1 < list.length; i += 2) {
    const k = String(list[i]).toUpperCase().replace(/^BODY\.PEEK/, 'BODY');
    out[k.startsWith('BODY[') ? k.replace(/<\d+>$/, '') : k] = list[i + 1];
  }
  return out;
}

/** Unfolded header fields from a block of header bytes. */
function headerFields(bytes) {
  const text = Buffer.isBuffer(bytes) ? new TextDecoder('utf-8').decode(bytes) : str(bytes);
  const out = new Map();
  for (const line of text.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const name = line.slice(0, i).trim().toLowerCase();
    if (!out.has(name)) out.set(name, line.slice(i + 1).trim());
  }
  return out;
}

/**
 * BODYSTRUCTURE -> the leaves: { part: '1.2', type, subtype, params, encoding, disposition, filename }.
 * A single part is (type subtype (params) id desc encoding size ...); a multipart is (part part ... subtype ...).
 */
function leavesOf(bs, prefix = '', depth = 0) {
  if (!Array.isArray(bs) || depth > 20) return [];
  if (Array.isArray(bs[0])) {
    const out = [];
    let n = 0;
    for (const child of bs) {
      if (!Array.isArray(child)) break;
      n++;
      out.push(...leavesOf(child, prefix ? `${prefix}.${n}` : `${n}`, depth + 1));
    }
    return out;
  }
  const params = pairs(bs[2]);
  const type = str(bs[0]).toLowerCase();
  const subtype = str(bs[1]).toLowerCase();
  // the disposition sits after the fields each type has: text has lines, message/rfc822 has three more
  const ext = type === 'text' ? 8 : type === 'message' && subtype === 'rfc822' ? 10 : 7;
  let disposition = null;
  let dparams = {};
  for (let i = ext + 1; i < Math.min(bs.length, ext + 3); i++) {
    if (Array.isArray(bs[i]) && typeof bs[i][0] === 'string' && /^(attachment|inline)$/i.test(bs[i][0])) {
      disposition = bs[i][0].toLowerCase();
      dparams = pairs(bs[i][1]);
      break;
    }
  }
  const filename = dparams.filename || dparams['filename*'] || params.name || null;
  return [{ part: prefix || '1', type, subtype, params, encoding: str(bs[5]).toLowerCase(), disposition, filename }];
}

function pairs(list) {
  const out = {};
  if (!Array.isArray(list)) return out;
  for (let i = 0; i + 1 < list.length; i += 2) out[str(list[i]).toLowerCase()] = str(list[i + 1]);
  return out;
}

const isAttachment = (l) => l.disposition === 'attachment' || !!l.filename || (l.type === 'message' && l.subtype === 'rfc822');

function imapSource(options = {}) {
  checkSourceOptions('imapSource', options, OPTIONS, { port: 1, timeoutMs: 0, idleMs: 0, cacheMs: 0 });
  const {
    host,
    port = 993,
    user,
    password,
    getPassword,
    folders = null,
    skipFolders = [],
    bodyType = 'text',
    timeoutMs = 60e3,
    idleMs = 60e3,
    cacheMs = 15 * 60e3,
    connect = null,
  } = options;
  if (!host || typeof host !== 'string') throw new Error('imapSource: host is required (imap.gmail.com, imap.mail.yahoo.com, imap.mail.me.com...)');
  if (!user || typeof user !== 'string') throw new Error('imapSource: user is required (usually the whole address)');
  if ((password === undefined) === (getPassword === undefined)) throw new Error('imapSource: give password or getPassword({ signal }), one of them');
  if (getPassword !== undefined && typeof getPassword !== 'function') throw new Error('imapSource: getPassword must be a function');
  if (password !== undefined && (typeof password !== 'string' || !password)) throw new Error('imapSource: password must be a string');
  if (bodyType !== 'text' && bodyType !== 'html') throw new Error("imapSource: bodyType is 'text' or 'html'");
  if (folders !== null && (!Array.isArray(folders) || !folders.length)) throw new Error("imapSource: folders is a list of paths, such as ['Inbox']");
  if (!Array.isArray(skipFolders)) throw new Error('imapSource: skipFolders is a list of paths');
  if (connect !== null && typeof connect !== 'function') throw new Error('imapSource: connect must be a function');

  const norm = (p) => String(p || '').split('/').map((s) => s.trim()).filter(Boolean).join('/').toLowerCase();
  const only = folders ? folders.map(norm) : null;
  const skipped = skipFolders.map(norm);
  const under = (path, list) => list.some((s) => path === s || path.startsWith(`${s}/`));

  // ── the connection: one, serialized, logged out when idle ─────────────────

  let conn = null;
  let opening = null;
  let idle = null;
  let chain = Promise.resolve();

  async function connection(signal) {
    if (conn && !conn.closed) return conn;
    if (!opening) {
      opening = (async () => {
        const pass = password !== undefined ? password : await getPassword({ signal });
        if (typeof pass !== 'string' || !pass) throw new Error('imapSource: getPassword gave no password');
        return openImap({ host, port, user, password: pass, connect, timeoutMs, signal });
      })().finally(() => { opening = null; });
    }
    conn = await opening;
    return conn;
  }

  /** Runs `fn(conn)` after whatever runs now; a broken connection is dropped, to be opened again. */
  function session(fn, signal) {
    const run = chain.then(async () => {
      clearTimeout(idle);
      if (signal && signal.aborted) throw signal.reason;
      const c = await connection(signal);
      c.ref();
      try {
        return await fn(c);
      } finally {
        c.unref();   // an idle connection does not keep the process alive
        if (c.closed && conn === c) conn = null;
        if (idleMs && conn) {
          idle = setTimeout(() => { const c2 = conn; conn = null; if (c2) c2.logout(); }, idleMs);
          if (idle.unref) idle.unref();
        }
      }
    });
    chain = run.catch(() => {});
    return run;
  }

  // ── folders ───────────────────────────────────────────────────────────────

  let folderCache = null;

  /** The server's folders: { raw, path, key, uses, selectable }; read again after cacheMs. */
  async function folderList(c, signal) {
    if (folderCache && Date.now() - folderCache.at < cacheMs) return folderCache.list;
    const r = await c.run('LIST "" "*"', { signal });
    const list = [];
    for (const d of r.data) {
      if (d.kind !== 'LIST' || !Array.isArray(d.value)) continue;
      const [flags, delim, name] = d.value;
      const raw = str(name);
      const uses = (Array.isArray(flags) ? flags : []).map((f) => str(f).toLowerCase());
      const sep = delim ? str(delim) : null;
      const parts = sep ? raw.split(sep) : [raw];
      if (/^inbox$/i.test(parts[0])) parts[0] = 'Inbox';
      const path = parts.map(decodeMailboxName).join('/');
      list.push({ raw, path, key: norm(path), uses, sep, selectable: !uses.includes('\\noselect') && !uses.includes('\\nonexistent') });
    }
    folderCache = { at: Date.now(), list };
    return list;
  }

  const gmail = (c) => c.capabilities.has('X-GM-EXT-1');

  /** The folders a listing reads: Gmail's All Mail, or every selectable one not skipped. */
  async function readable(c, signal) {
    const list = await folderList(c, signal);
    if (gmail(c)) {
      const all = list.find((f) => f.uses.includes('\\all'));
      if (!all) throw new Error('imapSource: this Gmail account shows no All Mail folder over IMAP; turn it on in Gmail settings > Labels > Show in IMAP');
      return [all];
    }
    return list.filter((f) => f.selectable && !SKIP_USES.some((u) => f.uses.includes(u))
      && !under(f.key, skipped) && (!only || under(f.key, only)))
      .sort((a, b) => (a.key === 'inbox' ? -1 : b.key === 'inbox' ? 1 : a.key.localeCompare(b.key)));
  }

  // ── where each email is ───────────────────────────────────────────────────

  const where = new Map();   // id -> { raw, uidValidity, uid }
  const remember = (id, loc) => {
    where.delete(id);
    where.set(id, loc);
    if (where.size > KEEP_IDS) where.delete(where.keys().next().value);
  };

  /** Gmail's label list -> the folder the email shows (Inbox, else its first label, else Archive). */
  function gmailFolder(labels) {
    const names = (Array.isArray(labels) ? labels : []).map((l) => str(l));
    if (names.some((l) => /^\\inbox$/i.test(l))) return 'Inbox';
    const mine = names.filter((l) => !l.startsWith('\\')).map(decodeMailboxName).sort((a, b) => a.localeCompare(b));
    return mine[0] || 'Archive';
  }
  const gmailSkips = (labels) => {
    const l = (Array.isArray(labels) ? labels : []).map((x) => str(x).toLowerCase());
    return !l.includes('\\inbox') && (l.includes('\\sent') || l.includes('\\draft'));
  };

  /** Reads the listing fields of some UIDs in the open folder. */
  async function fetchHeads(c, uids, signal) {
    const items = `(UID INTERNALDATE FLAGS BODYSTRUCTURE${gmail(c) ? ' X-GM-MSGID X-GM-LABELS' : ''} BODY.PEEK[HEADER.FIELDS (${HEADER_FIELDS})])`;
    const out = [];
    for (let i = 0; i < uids.length; i += FETCH_BATCH) {
      const r = await c.run(`UID FETCH ${uidSet(uids.slice(i, i + FETCH_BATCH))} ${items}`, { signal });
      for (const d of r.data) if (d.kind === 'FETCH') out.push(fetchMap(d.value));
    }
    return out;
  }

  /** The first 2 KB of each email's text part, as a preview. */
  async function previews(c, heads, signal) {
    const byPart = new Map();
    for (const h of heads) {
      const leaves = leavesOf(h.BODYSTRUCTURE).filter((l) => !isAttachment(l) && l.type === 'text');
      const leaf = leaves.find((l) => l.subtype === 'plain') || leaves.find((l) => l.subtype === 'html');
      if (!leaf) continue;
      h.leaf = leaf;
      if (!byPart.has(leaf.part)) byPart.set(leaf.part, []);
      byPart.get(leaf.part).push(h);
    }
    for (const [part, hs] of byPart) {
      const r = await c.run(`UID FETCH ${uidSet(hs.map((h) => h.UID))} (UID BODY.PEEK[${part}]<0.${PREVIEW_BYTES}>)`, { signal });
      const got = new Map();
      for (const d of r.data) {
        if (d.kind !== 'FETCH') continue;
        const m = fetchMap(d.value);
        got.set(String(m.UID), m[`BODY[${part}]`]);
      }
      for (const h of hs) {
        const bytes = got.get(String(h.UID));
        if (!Buffer.isBuffer(bytes)) continue;
        let text = decodeCharset(decodeTransfer(bytes, h.leaf.encoding), h.leaf.params.charset || 'utf-8');
        if (h.leaf.subtype === 'html') text = htmlToText(text);
        h.preview = text.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_CHARS);
      }
    }
  }

  /** A fetched email -> the listing fields. `at` is { folder, path, uidValidity, gm }. */
  function toMail(h, at) {
    const key = Object.keys(h).find((k) => k.startsWith('BODY[HEADER'));
    const head = headerFields(key ? h[key] : '');
    const messageId = str(head.get('message-id')).replace(/^\s*<|>\s*$/g, '').trim();
    let id;
    if (at.gm && h['X-GM-MSGID'] != null) id = BigInt(str(h['X-GM-MSGID'])).toString(16);
    else id = messageId || `uid:${at.path}:${at.uidValidity}:${h.UID}`;
    const leaves = leavesOf(h.BODYSTRUCTURE);
    return {
      id,
      receivedAt: new Date(internalDate(h.INTERNALDATE)).toISOString(),
      from: parseAddresses(head.get('from'))[0] || { address: '', name: '' },
      to: parseAddresses(head.get('to')),
      subject: decodeWords(head.get('subject') || ''),
      preview: h.preview || '',
      folder: at.folder,
      hasAttachments: leaves.some(isAttachment),
      webLink: at.gm && messageId ? `https://mail.google.com/mail/#search/rfc822msgid%3A${encodeURIComponent(messageId)}` : null,
    };
  }

  /**
   * What arrived since `since`, oldest first, up to `limit` new ones. Each folder
   * is searched by day (SEARCH SINCE), then by the exact time the server got the
   * email. The same email in two folders is listed once (the Inbox one first).
   */
  async function list({ since, limit = 500, signal = null, known = null } = {}) {
    const from = new Date(since || 0).getTime();
    return session(async (c) => {
      const seen = [];
      for (const f of await readable(c, signal)) {
        const st = await c.open(f.raw, { fresh: true, signal });
        if (!st.exists) continue;
        const r = await c.run(`UID SEARCH SINCE ${searchDate(from - 864e5)}`, { signal });
        const uids = r.data.filter((d) => d.kind === 'SEARCH').flatMap((d) => d.value.map(Number)).filter(Number.isFinite);
        if (!uids.length) continue;
        for (const h of await fetchHeads(c, uids, signal)) {
          const t = internalDate(h.INTERNALDATE);
          if (!(t >= from)) continue;
          seen.push({ h, f, t, uidValidity: st.uidValidity });
        }
      }
      seen.sort((a, b) => a.t - b.t);
      const mails = [];
      const ids = new Set();
      let through = null;
      let more = false;
      const fresh = [];
      for (const s of seen) {
        const folder = gmail(c) ? gmailFolder(s.h['X-GM-LABELS']) : s.f.path;
        const draft = { ...toMail(s.h, { folder, path: s.f.path, uidValidity: s.uidValidity, gm: gmail(c) }), _s: s };
        if (ids.has(draft.id)) continue;
        ids.add(draft.id);
        remember(draft.id, { raw: s.f.raw, uidValidity: s.uidValidity, uid: Number(s.h.UID) });
        if (known && known(draft.id)) { through = new Date(s.t).toISOString(); continue; }
        if (fresh.length >= limit) { more = true; break; }
        through = new Date(s.t).toISOString();
        if (gmail(c) && gmailSkips(s.h['X-GM-LABELS'])) continue;
        if (gmail(c) && under(norm(folder), skipped)) continue;
        if (gmail(c) && only && !under(norm(folder), only)) continue;
        fresh.push(draft);
      }
      // the previews, folder by folder (the uids belong to the folder that is open)
      const byFolder = new Map();
      for (const m of fresh) {
        const k = m._s.f.raw;
        if (!byFolder.has(k)) byFolder.set(k, []);
        byFolder.get(k).push(m);
      }
      for (const [raw, ms] of byFolder) {
        await c.open(raw, { signal });
        const heads = ms.map((m) => m._s.h);
        await previews(c, heads, signal);
        for (const m of ms) m.preview = m._s.h.preview || '';
      }
      for (const m of fresh) { delete m._s; mails.push(m); }
      return { mails, through, more };
    }, signal);
  }

  /** Finds the folder and UID of an email by its id; null when it is gone. */
  async function locate(c, id, signal) {
    const loc = where.get(id);
    if (loc) {
      const st = await c.open(loc.raw, { signal });
      if (st.uidValidity === loc.uidValidity) {
        const r = await c.run(`UID SEARCH UID ${loc.uid}`, { signal });
        if (r.data.some((d) => d.kind === 'SEARCH' && d.value.map(Number).includes(loc.uid))) return loc;
      }
      where.delete(id);
    }
    const m = /^uid:(.*):([^:]*):(\d+)$/.exec(id);
    const list = await folderList(c, signal);
    if (m) {
      const f = list.find((x) => x.path === m[1]);
      if (!f) return null;
      const st = await c.open(f.raw, { signal });
      if (String(st.uidValidity) !== m[2]) return null;
      const r = await c.run(`UID SEARCH UID ${m[3]}`, { signal });
      return r.data.some((d) => d.kind === 'SEARCH' && d.value.includes(m[3])) ? { raw: f.raw, uidValidity: st.uidValidity, uid: Number(m[3]) } : null;
    }
    const targets = gmail(c) ? (await readable(c, signal)) : list.filter((f) => f.selectable).sort((a, b) => (a.key === 'inbox' ? -1 : b.key === 'inbox' ? 1 : 0));
    for (const f of targets) {
      const st = await c.open(f.raw, { signal });
      const cmd = gmail(c) && /^[0-9a-f]+$/i.test(id) ? `UID SEARCH X-GM-MSGID ${BigInt(`0x${id}`).toString(10)}` : ['UID SEARCH HEADER Message-ID', quote(`<${id}>`)];
      const r = await c.run(cmd, { signal });
      const uid = r.data.filter((d) => d.kind === 'SEARCH').flatMap((d) => d.value.map(Number)).find(Number.isFinite);
      if (uid) {
        const loc2 = { raw: f.raw, uidValidity: st.uidValidity, uid };
        remember(id, loc2);
        return loc2;
      }
    }
    return null;
  }

  /** One email's listing fields by id; null when it is gone or skipped. */
  async function get(id, { signal = null } = {}) {
    return session(async (c) => {
      const loc = await locate(c, id, signal);
      if (!loc) return null;
      const [h] = await fetchHeads(c, [loc.uid], signal);
      if (!h) return null;
      if (gmail(c) && gmailSkips(h['X-GM-LABELS'])) return null;
      const f = (await folderList(c, signal)).find((x) => x.raw === loc.raw);
      const folder = gmail(c) ? gmailFolder(h['X-GM-LABELS']) : (f ? f.path : loc.raw);
      await previews(c, [h], signal);
      return toMail(h, { folder, path: f ? f.path : loc.raw, uidValidity: loc.uidValidity, gm: gmail(c) });
    }, signal);
  }

  const parsed = new Map();   // id -> the parsed email, the last few
  async function whole(id, signal) {
    if (parsed.has(id)) return parsed.get(id);
    const root = await session(async (c) => {
      const loc = await locate(c, id, signal);
      if (!loc) throw new Error(`imapSource: email ${id} is no longer in the mailbox`);
      const r = await c.run(`UID FETCH ${loc.uid} (UID BODY.PEEK[])`, { signal });
      const m = r.data.filter((d) => d.kind === 'FETCH').map((d) => fetchMap(d.value)).find((x) => Number(x.UID) === loc.uid);
      if (!m || !Buffer.isBuffer(m['BODY[]'])) throw new Error(`imapSource: the server sent no content for ${id}`);
      return parseMessage(m['BODY[]']);
    }, signal);
    parsed.set(id, root);
    if (parsed.size > KEEP_PARSED) parsed.delete(parsed.keys().next().value);
    return root;
  }

  async function body(id, { signal = null } = {}) { return bodyOf(await whole(id, signal), bodyType); }
  async function headers(id, { signal = null } = {}) { return (await whole(id, signal)).headers.map((h) => ({ name: h.name, value: h.value })); }
  async function attachments(id, { signal = null } = {}) { return attachmentsOf(await whole(id, signal)); }

  // ── filing ────────────────────────────────────────────────────────────────

  /** A folder path -> the server's folder; on Gmail 'Inbox', 'Archive' and 'Trash' are Gmail's own. */
  async function resolveWith(c, path, signal) {
    const key = norm(path);
    if (!key) throw new Error('imapSource: empty folder path');
    const list = await folderList(c, signal);
    if (gmail(c)) {
      if (key === 'inbox') return { gmail: 'inbox' };
      if (key === 'archive') return { gmail: 'archive' };
      const trash = list.find((f) => f.uses.includes('\\trash'));
      if (key === 'trash' && trash) return { gmail: 'trash', raw: trash.raw };
      if (key.startsWith('inbox/')) throw new Error(`imapSource: Gmail has no folders under the inbox; file into a label, such as "${path.slice(6)}"`);
    }
    const f = list.find((x) => x.key === key && x.selectable);
    if (!f) throw new Error(`imapSource: no folder "${path}" (create it first)`);
    return gmail(c) ? { gmail: 'label', label: f.raw } : { raw: f.raw };
  }

  async function resolveFolder(path, { signal = null } = {}) {
    return session(async (c) => { await resolveWith(c, path, signal); return norm(path); }, signal);
  }

  async function move(id, folder, { signal = null } = {}) {
    return session(async (c) => {
      const dest = await resolveWith(c, folder, signal);
      const loc = await locate(c, id, signal);
      if (!loc) throw new Error(`imapSource: email ${id} is no longer in the mailbox`);
      await c.open(loc.raw, { write: true, signal });
      if (dest.gmail === 'inbox') await c.run(`UID STORE ${loc.uid} +X-GM-LABELS (\\Inbox)`, { signal });
      else if (dest.gmail === 'archive') await c.run(`UID STORE ${loc.uid} -X-GM-LABELS (\\Inbox)`, { signal });
      else if (dest.gmail === 'label') {
        await c.run(`UID STORE ${loc.uid} +X-GM-LABELS (${quote(dest.label)})`, { signal });
        await c.run(`UID STORE ${loc.uid} -X-GM-LABELS (\\Inbox)`, { signal });
      } else {
        if (c.capabilities.has('MOVE')) await c.run(['UID MOVE', `${loc.uid}`, quote(dest.raw)], { signal });
        else if (c.capabilities.has('UIDPLUS')) {
          await c.run(['UID COPY', `${loc.uid}`, quote(dest.raw)], { signal });
          await c.run(`UID STORE ${loc.uid} +FLAGS.SILENT (\\Deleted)`, { signal });
          await c.run(`UID EXPUNGE ${loc.uid}`, { signal });
        } else throw new Error(`imapSource: ${host} has neither MOVE nor UIDPLUS, so one email cannot be moved alone`);
        where.delete(id);
        if (dest.gmail === 'trash') return id;
        if (id.startsWith('uid:')) return id;   // the new number is unknown: the email is listed again by the next tick
      }
      return id;
    }, signal);
  }

  /** A category is a keyword (a label on Gmail): letters, digits and - _ . only. */
  async function resolveCategory(name, { signal = null } = {}) {
    return session(async (c) => categoryWith(c, name, signal), signal);
  }
  async function categoryWith(c, name, signal) {
    const n = String(name || '').trim();
    if (gmail(c)) {
      const f = (await folderList(c, signal)).find((x) => x.key === norm(n) && x.selectable);
      if (!f) throw new Error(`imapSource: no label "${n}" (create it in Gmail first)`);
      return f.raw;
    }
    if (!/^[A-Za-z0-9_.-]+$/.test(n)) throw new Error(`imapSource: "${n}" cannot be an IMAP keyword; use letters, digits, - _ and . only`);
    return n;
  }

  async function update(id, { categories, read } = {}, { signal = null } = {}) {
    return session(async (c) => {
      const loc = await locate(c, id, signal);
      if (!loc) throw new Error(`imapSource: email ${id} is no longer in the mailbox`);
      const cats = [];
      for (const x of categories || []) cats.push(await categoryWith(c, x, signal));
      const st = await c.open(loc.raw, { write: true, signal });
      if (cats.length && gmail(c)) await c.run(`UID STORE ${loc.uid} +X-GM-LABELS (${cats.map(quote).join(' ')})`, { signal });
      else if (cats.length) {
        if (!st.permanentFlags.includes('\\*') && !cats.every((k) => st.permanentFlags.includes(k))) throw new Error(`imapSource: ${host} keeps no keywords of its own in this folder`);
        await c.run(`UID STORE ${loc.uid} +FLAGS.SILENT (${cats.join(' ')})`, { signal });
      }
      if (read === true) await c.run(`UID STORE ${loc.uid} +FLAGS.SILENT (\\Seen)`, { signal });
      if (read === false) await c.run(`UID STORE ${loc.uid} -FLAGS.SILENT (\\Seen)`, { signal });
    }, signal);
  }

  /** Logs out now; the mailroom's close() calls it. A server that does not answer in 5 s is cut. */
  async function close() {
    clearTimeout(idle);
    const c = conn;
    conn = null;
    if (!c) return;
    const cut = setTimeout(() => c.destroy(), 5e3);
    try { await c.logout(); } finally { clearTimeout(cut); }
  }

  return { list, get, body, headers, attachments, move, update, resolveFolder, resolveCategory, close };
}

module.exports = { imapSource, decodeMailboxName, encodeMailboxName, uidSet, internalDate, leavesOf, ImapError };
