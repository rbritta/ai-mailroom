'use strict';

/**
 * Gmail as a source, through the Gmail API.
 *
 * You bring the token: `getToken({ refresh })` returns an OAuth access token
 * with the gmail.modify scope (gmail.readonly is enough if nothing is filed).
 * ai-mailroom does not log in; use google-auth-library or whatever your app
 * already has. `user` is 'me' (the token's own account) or, with domain-wide
 * delegation, an address.
 *
 * Ids are Gmail's message ids, which do not change when labels do. Gmail has
 * labels, not folders, so the folder an email shows is:
 *   'Inbox'                   in the inbox (the Primary tab)
 *   'Inbox/Promotions', 'Inbox/Social', 'Inbox/Updates', 'Inbox/Forums'
 *                             in the inbox, in that tab
 *   the name of its label     out of the inbox, with a label of yours (the
 *                             first by name, when it has several)
 *   'Archive'                 out of the inbox, with no label of yours
 * Sent email, drafts, spam and trash are skipped by default (`skipLabels`),
 * unless they are in the inbox.
 *
 * Filing: a folder is a label of yours: the email gets that label and leaves
 * the inbox, as Gmail's "Move to" does. 'Inbox' brings it back to the inbox,
 * 'Archive' takes it out, 'Trash' moves it to the trash. Categories are labels
 * too, added without leaving the inbox. A label must exist in Gmail first.
 *
 * Gmail shows a conversation in the inbox while any of its messages is there.
 * With `fileThread: true`, filing moves and labels the whole conversation the
 * email belongs to, so it leaves the inbox; by default only the email itself.
 *
 * `bodyType` is what `body()` gives: 'text' (default; an email with only HTML
 * is turned into plain text) or 'html'.
 *
 * Listing reads each new message's headers (one request each). Messages the
 * mailroom has already seen are not read again; one that fails to read stops
 * the listing there (what came before it is kept, and `more` says so), and one
 * that fails three times in a row is skipped and named in `skipped`.
 */

const { httpClient, pause, checkSourceOptions } = require('./http');

const OPTIONS = ['getToken', 'user', 'fetch', 'baseUrl', 'skipLabels', 'bodyType', 'fileThread', 'maxConcurrent', 'maxRetryWaitMs', 'timeoutMs', 'cacheMs', 'sleep'];
const SKIP_AFTER = 3;   // a message whose headers fail this many times in a row is skipped

const API = 'https://gmail.googleapis.com/gmail/v1';
const enc = encodeURIComponent;
const TABS = { CATEGORY_PROMOTIONS: 'Promotions', CATEGORY_SOCIAL: 'Social', CATEGORY_UPDATES: 'Updates', CATEGORY_FORUMS: 'Forums' };
const HEADERS = ['From', 'To', 'Subject', 'Content-Type', 'Message-ID'];
const SYSTEM_FOLDERS = { inbox: 'inbox', archive: 'archive', trash: 'trash' };

/** RFC 2047 encoded words (=?utf-8?B?...?=), which some headers still carry. */
function decodeWords(s) {
  return String(s || '').replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=(?:\s+(?==\?))?/g, (all, charset, kind, text) => {
    try {
      const bytes = /b/i.test(kind)
        ? Buffer.from(text, 'base64')
        : Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
      return new TextDecoder(charset.replace(/\*.*$/, '')).decode(bytes);
    } catch {
      return all;
    }
  });
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });
}

/** 'Name <a@b.example>, "Last, First" <c@d.example>' -> [{ name, address }]. */
function parseAddresses(s) {
  const parts = [];
  let cur = '';
  let quoted = false;
  let angle = 0;
  for (const ch of String(s || '')) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '<') angle++;
    else if (!quoted && ch === '>') angle = Math.max(0, angle - 1);
    if (ch === ',' && !quoted && !angle) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => {
    const t = p.trim();
    const m = t.match(/^(.*)<([^>]*)>\s*$/);
    if (m) return { name: decodeWords(m[1].trim().replace(/^"|"$/g, '').replace(/\\"/g, '"')), address: m[2].trim() };
    return { name: '', address: t.replace(/^"|"$/g, '') };
  }).filter((a) => a.address || a.name);
}

function htmlToText(html) {
  return decodeEntities(String(html)
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

function partsOf(payload) {
  const out = [];
  const walk = (p) => { if (!p) return; out.push(p); (p.parts || []).forEach(walk); };
  walk(payload);
  return out;
}

function headerOf(part, name) {
  const h = ((part && part.headers) || []).find((x) => String(x.name).toLowerCase() === name.toLowerCase());
  return h ? String(h.value) : '';
}

function gmailSource(options = {}) {
  checkSourceOptions('gmailSource', options, OPTIONS, { maxConcurrent: 1, maxRetryWaitMs: 0, timeoutMs: 0, cacheMs: 0 });
  const {
    getToken,
    user = 'me',
    fetch: doFetch = globalThis.fetch,
    baseUrl = API,
    skipLabels = ['SENT', 'DRAFT', 'SPAM', 'TRASH', 'CHAT'],
    bodyType = 'text',
    fileThread = false,
    maxConcurrent = 4,
    maxRetryWaitMs = 10 * 60e3,
    timeoutMs = 60e3,
    cacheMs = 15 * 60e3,
    sleep = pause,
  } = options;
  if (typeof user !== 'string' || !user) throw new Error('gmailSource: user is \'me\' or an address');
  if (typeof fileThread !== 'boolean') throw new Error('gmailSource: fileThread is true or false');
  if (bodyType !== 'text' && bodyType !== 'html') throw new Error('gmailSource: bodyType is "text" or "html"');
  if (!Array.isArray(skipLabels)) throw new Error('gmailSource: skipLabels must be a list of label ids, such as SENT');
  const call = httpClient({
    name: 'gmail', base: baseUrl, getToken, fetch: doFetch, maxConcurrent, maxRetryWaitMs, timeoutMs, sleep,
    // Gmail says "slow down" with a 403 too
    retryable: (status, text) => status === 403 && /rateLimitExceeded|userRateLimitExceeded/.test(text),
  });
  const u = `/users/${enc(user)}`;
  const skip = new Set(skipLabels.map(String));
  let labels = null;   // { byId: Map(id -> name), byName: Map(lowercase name -> id), at }

  async function labelMaps(signal) {
    if (labels && Date.now() - labels.at < cacheMs) return labels;
    const r = await call('GET', `${u}/labels`, null, { signal });
    const byId = new Map();
    const byName = new Map();
    for (const l of r.labels || []) {
      if (l.type !== 'user') continue;
      byId.set(l.id, l.name);
      byName.set(String(l.name).toLowerCase(), l.id);
    }
    labels = { byId, byName, at: Date.now() };
    return labels;
  }

  function folderOf(ids, names) {
    if (ids.includes('INBOX')) {
      const tab = ids.find((id) => TABS[id]);
      return tab ? `Inbox/${TABS[tab]}` : 'Inbox';
    }
    if (ids.includes('TRASH')) return 'Trash';
    if (ids.includes('SPAM')) return 'Spam';
    const mine = ids.map((id) => names.byId.get(id)).filter(Boolean).sort((a, b) => a.localeCompare(b));
    if (mine.length) return mine[0];
    if (ids.includes('SENT')) return 'Sent';
    if (ids.includes('DRAFT')) return 'Drafts';
    return 'Archive';
  }

  const skipped = (ids) => !ids.includes('INBOX') && ids.some((id) => skip.has(id));

  async function metadata(id, signal) {
    const q = HEADERS.map((h) => `metadataHeaders=${enc(h)}`).join('&');
    try {
      return await call('GET', `${u}/messages/${enc(id)}?format=metadata&${q}`, null, { signal });
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  async function toMail(m, signal) {
    const ids = m.labelIds || [];
    const head = m.payload || {};
    const messageId = headerOf(head, 'Message-ID').replace(/^<|>$/g, '');
    return {
      id: m.id,
      receivedAt: new Date(Number(m.internalDate)).toISOString(),
      from: parseAddresses(headerOf(head, 'From'))[0] || { address: '', name: '' },
      to: parseAddresses(headerOf(head, 'To')),
      subject: decodeWords(headerOf(head, 'Subject')),
      preview: decodeEntities(m.snippet || ''),
      folder: folderOf(ids, await labelMaps(signal)),
      hasAttachments: /multipart\/mixed/i.test(headerOf(head, 'Content-Type')),
      webLink: messageId ? `https://mail.google.com/mail/#search/rfc822msgid%3A${enc(messageId)}` : null,
    };
  }

  const failures = new Map();   // id -> times in a row its headers failed

  /**
   * What arrived since `since`, oldest first, up to `limit`. Gmail lists ids
   * newest first, so every id since `since` is listed (ids only), and the
   * oldest `limit` that `known` (the mailroom's "seen") does not know are read.
   * `through` is the time of the last one read; `more` says there is more to
   * read; `skipped` names messages that failed too often and were let go.
   */
  async function list({ since, limit = 500, signal = null, known = null } = {}) {
    const from = new Date(since || 0).getTime();
    const q = `after:${Math.max(0, Math.floor(from / 1000) - 1)}`;
    const ids = [];
    let token = null;
    do {
      const page = await call('GET', `${u}/messages?q=${enc(q)}&maxResults=500${token ? `&pageToken=${enc(token)}` : ''}`, null, { signal });
      for (const m of page.messages || []) ids.push(m.id);
      token = page.nextPageToken || null;
    } while (token);
    const todo = [...new Set(ids)].reverse().filter((id) => !(known && known(id)));
    const batch = todo.slice(0, limit);
    const read = await Promise.allSettled(batch.map((id) => metadata(id, signal)));
    if (signal && signal.aborted) throw signal.reason;
    const mails = [];
    const gaveUp = [];
    let through = null;
    let stoppedAt = batch.length;
    for (let i = 0; i < batch.length; i++) {
      const r = read[i];
      if (r.status === 'rejected') {
        const n = (failures.get(batch[i]) || 0) + 1;
        failures.set(batch[i], n);
        if (n >= SKIP_AFTER) { failures.delete(batch[i]); gaveUp.push({ id: batch[i], error: String((r.reason && r.reason.message) || r.reason) }); continue; }
        // nothing read before it: the listing fails, and the mailbox shows the error
        if (!through && !gaveUp.length) throw r.reason;
        stoppedAt = i;
        break;
      }
      failures.delete(batch[i]);
      const m = r.value;
      if (!m || Number(m.internalDate) < from) continue;
      const at = new Date(Number(m.internalDate)).toISOString();
      if (!through || at > through) through = at;
      if (skipped(m.labelIds || [])) continue;
      mails.push(await toMail(m, signal));
    }
    mails.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    const out = { mails, through, more: stoppedAt < batch.length || todo.length > batch.length };
    if (gaveUp.length) out.skipped = gaveUp;
    return out;
  }

  /** One message's headers by id, as `list` gives them; null when it is gone or skipped. */
  async function get(id, { signal = null } = {}) {
    const m = await metadata(id, signal);
    if (!m || skipped(m.labelIds || [])) return null;
    return toMail(m, signal);
  }

  async function full(id, signal) {
    return call('GET', `${u}/messages/${enc(id)}?format=full`, null, { signal });
  }

  async function dataOf(id, part, signal) {
    if (part.body && part.body.data) return part.body.data;
    if (part.body && part.body.attachmentId) return (await call('GET', `${u}/messages/${enc(id)}/attachments/${enc(part.body.attachmentId)}`, null, { signal })).data || '';
    return '';
  }

  function textOf(data, part) {
    const bytes = Buffer.from(data, 'base64url');
    const charset = (headerOf(part, 'Content-Type').match(/charset="?([^";\s]+)/i) || [])[1] || 'utf-8';
    try { return new TextDecoder(charset).decode(bytes); } catch { return bytes.toString('utf8'); }
  }

  async function body(id, { signal = null } = {}) {
    const parts = partsOf((await full(id, signal)).payload);
    const order = bodyType === 'html' ? ['text/html', 'text/plain'] : ['text/plain', 'text/html'];
    for (const type of order) {
      const p = parts.find((x) => x.mimeType === type && !x.filename);
      if (!p) continue;
      const text = textOf(await dataOf(id, p, signal), p);
      return type === 'text/html' && bodyType === 'text' ? htmlToText(text) : text;
    }
    return '';
  }

  /** All the headers ([{ name, value }]): Authentication-Results, Reply-To, Sender... */
  async function headers(id, { signal = null } = {}) {
    const m = await call('GET', `${u}/messages/${enc(id)}?format=metadata`, null, { signal });
    return ((m.payload && m.payload.headers) || []).map((h) => ({ name: h.name, value: h.value }));
  }

  async function attachments(id, { signal = null } = {}) {
    const out = [];
    for (const p of partsOf((await full(id, signal)).payload)) {
      if (!p.filename || !p.body) continue;
      const data = await dataOf(id, p, signal);
      if (!data) continue;
      out.push({ name: p.filename, contentType: p.mimeType, size: Number(p.body.size || 0), content: Buffer.from(data, 'base64url') });
    }
    return out;
  }

  /** 'Bills' -> label id; 'Inbox', 'Archive' and 'Trash' are Gmail's own. */
  async function resolveFolder(path, { signal = null } = {}) {
    const p = String(path || '').split('/').map((s) => s.trim()).filter(Boolean).join('/');
    if (!p) throw new Error('gmailSource: empty folder path');
    const key = p.toLowerCase();
    if (SYSTEM_FOLDERS[key]) return SYSTEM_FOLDERS[key];
    if (key.startsWith('inbox/')) throw new Error(`gmailSource: Gmail has no folders under the inbox; file into a label, such as "${p.slice(6)}"`);
    const id = (await labelMaps(signal)).byName.get(key);
    if (!id) throw new Error(`gmailSource: no label "${p}" (create it in Gmail first)`);
    return id;
  }

  /** A category is a label of yours: it must exist. */
  async function resolveCategory(name, { signal = null } = {}) {
    const id = (await labelMaps(signal)).byName.get(String(name).trim().toLowerCase());
    if (!id) throw new Error(`gmailSource: no label "${name}" (create it in Gmail first)`);
    return id;
  }

  /** The email, or with fileThread its whole conversation: the path that modify and trash act on. */
  async function target(id, signal) {
    if (!fileThread) return `${u}/messages/${enc(id)}`;
    const m = await call('GET', `${u}/messages/${enc(id)}?format=minimal`, null, { signal });
    return `${u}/threads/${enc(m.threadId || id)}`;
  }

  async function move(id, folder, { signal = null } = {}) {
    const label = await resolveFolder(folder, { signal });
    const path = await target(id, signal);
    if (label === 'trash') await call('POST', `${path}/trash`, null, { signal });
    else if (label === 'inbox') await call('POST', `${path}/modify`, { addLabelIds: ['INBOX'] }, { signal });
    else if (label === 'archive') await call('POST', `${path}/modify`, { removeLabelIds: ['INBOX'] }, { signal });
    else await call('POST', `${path}/modify`, { addLabelIds: [label], removeLabelIds: ['INBOX'] }, { signal });
    return id;
  }

  async function update(id, { categories, read } = {}, { signal = null } = {}) {
    const add = [];
    const remove = [];
    for (const c of categories || []) add.push(await resolveCategory(c, { signal }));
    if (read === true) remove.push('UNREAD');
    if (read === false) add.push('UNREAD');
    if (add.length || remove.length) await call('POST', `${await target(id, signal)}/modify`, { addLabelIds: add, removeLabelIds: remove }, { signal });
  }

  return { list, get, body, headers, attachments, move, update, resolveFolder, resolveCategory };
}

module.exports = { gmailSource, parseAddresses, decodeWords, htmlToText };
