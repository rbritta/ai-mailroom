'use strict';

/**
 * Microsoft Graph as a source: Outlook.com, Hotmail and Microsoft 365 mailboxes.
 *
 * You bring the token: `getToken({ refresh })` returns an access token with
 * Mail.ReadWrite (Mail.Read is enough if nothing is filed). ai-mailroom does
 * not log in; use MSAL or whatever your app already has. With an app-only token
 * (client credentials), pass `mailbox: 'user@domain'` to read that mailbox.
 *
 * Ids are Graph's immutable ids, so a mail keeps its id when it is moved.
 * Folder paths start with the mailbox's own folder name, except the well-known
 * folders at the top, which always read in English (`Inbox`, `Archive`, `Sent
 * Items`, ...) whatever the mailbox language. Sent items, drafts, deleted
 * items, junk and the outbox are skipped by default (`skipFolders`, which also
 * takes paths such as 'Inbox/Newsletters', with everything under them).
 *
 * `bodyType` is what `body()` gives: 'text' (default) or 'html'. Each request
 * gives up after `timeoutMs` (60 s); folder names are read again after
 * `cacheMs` (15 min), so a folder renamed in Outlook shows its new name.
 */

const { httpClient, pause, checkSourceOptions } = require('./http');

const OPTIONS = ['getToken', 'mailbox', 'fetch', 'baseUrl', 'skipFolders', 'bodyType', 'pageSize', 'maxConcurrent', 'maxRetryWaitMs', 'timeoutMs', 'cacheMs', 'sleep'];

const GRAPH = 'https://graph.microsoft.com/v1.0';
const SELECT = 'id,receivedDateTime,from,toRecipients,subject,bodyPreview,parentFolderId,hasAttachments,webLink';
const enc = encodeURIComponent;
const CANONICAL = {
  inbox: 'Inbox', archive: 'Archive', drafts: 'Drafts', sentitems: 'Sent Items',
  deleteditems: 'Deleted Items', junkemail: 'Junk Email', outbox: 'Outbox',
};
const WELL_KNOWN = Object.keys(CANONICAL);
const wellKnownKey = (s) => {
  const k = String(s).toLowerCase().replace(/\s+/g, '');
  return WELL_KNOWN.includes(k) ? k : null;
};

function graphSource(options = {}) {
  checkSourceOptions('graphSource', options, OPTIONS, { pageSize: 1, maxConcurrent: 1, maxRetryWaitMs: 0, timeoutMs: 0, cacheMs: 0 });
  const {
    getToken,
    mailbox = 'me',
    fetch: doFetch = globalThis.fetch,
    baseUrl = GRAPH,
    skipFolders = ['sentitems', 'drafts', 'deleteditems', 'junkemail', 'outbox'],
    bodyType = 'text',
    pageSize = 50,
    maxConcurrent = 4,
    maxRetryWaitMs = 10 * 60e3,
    timeoutMs = 60e3,
    cacheMs = 15 * 60e3,
    sleep = pause,
  } = options;
  if (typeof mailbox !== 'string' || !mailbox) throw new Error('graphSource: mailbox is \'me\' or an address');
  if (bodyType !== 'text' && bodyType !== 'html') throw new Error('graphSource: bodyType is "text" or "html"');
  if (!Array.isArray(skipFolders)) throw new Error('graphSource: skipFolders must be a list of folder names or paths');
  const call = httpClient({
    name: 'graph', base: baseUrl, getToken, fetch: doFetch, maxConcurrent, maxRetryWaitMs, timeoutMs, sleep,
    headers: { Prefer: `IdType="ImmutableId", outlook.body-content-type="${bodyType}"` },
  });
  const me = mailbox === 'me' ? '/me' : `/users/${enc(mailbox)}`;
  const folderPath = new Map();   // folder id -> 'Inbox/Bills'
  const folderId = new Map();     // normalized path -> folder id
  let wellKnownIds = null;        // 'inbox' -> id (null when the mailbox has none)
  let rootId = null;
  let skipPaths = null;
  let cachedAt = Date.now();

  /** Folder names are read again now and then: a folder renamed or moved in Outlook shows as it is now. */
  function fresh() {
    if (Date.now() - cachedAt < cacheMs) return;
    folderPath.clear();
    folderId.clear();
    skipPaths = null;
    cachedAt = Date.now();
  }

  async function root(signal) {
    if (!rootId) rootId = (await call('GET', `${me}/mailFolders/msgfolderroot?$select=id`, null, { signal })).id;
    return rootId;
  }

  /** The ids of the well-known folders, read once. */
  async function wellKnown(signal) {
    if (!wellKnownIds) {
      const ids = new Map();
      for (const name of WELL_KNOWN) {
        try { ids.set(name, (await call('GET', `${me}/mailFolders/${enc(name)}?$select=id`, null, { signal })).id); }
        catch (e) { if (e.status === 404 || e.status === 400) ids.set(name, null); else throw e; }
      }
      wellKnownIds = ids;
    }
    return wellKnownIds;
  }

  async function pathOf(id, signal) {
    if (!id) return '';
    fresh();
    if (folderPath.has(id)) return folderPath.get(id);
    const r = await root(signal);
    if (id === r) return '';
    const known = [...(await wellKnown(signal))].find(([, v]) => v === id);
    let p;
    if (known) p = CANONICAL[known[0]];
    else {
      const f = await call('GET', `${me}/mailFolders/${enc(id)}?$select=id,displayName,parentFolderId`, null, { signal });
      const parent = f.parentFolderId && f.parentFolderId !== r ? await pathOf(f.parentFolderId, signal) : '';
      p = parent ? `${parent}/${f.displayName}` : f.displayName;
    }
    folderPath.set(id, p);
    folderId.set(p.toLowerCase(), id);
    return p;
  }

  async function skipped(signal) {
    fresh();
    if (!skipPaths) {
      const ids = await wellKnown(signal);
      const paths = [];
      for (const name of skipFolders) {
        const key = wellKnownKey(name);
        if (key) {
          const id = ids.get(key);
          if (id) paths.push((await pathOf(id, signal)).toLowerCase());
          continue;
        }
        // a path, as list() shows it: 'Inbox/Newsletters' (the well-known part may be its key)
        const parts = String(name).split('/').map((x) => x.trim()).filter(Boolean);
        if (!parts.length) continue;
        const top = wellKnownKey(parts[0]);
        if (top) parts[0] = CANONICAL[top];
        paths.push(parts.join('/').toLowerCase());
      }
      skipPaths = paths;
    }
    return skipPaths;
  }
  const isSkipped = (folder, skip) => { const low = folder.toLowerCase(); return skip.some((p) => low === p || low.startsWith(`${p}/`)); };

  async function toMail(m, signal) {
    const email = (x) => (x && x.emailAddress) || {};
    return {
      id: m.id,
      receivedAt: new Date(m.receivedDateTime).toISOString(),
      from: { address: email(m.from).address || '', name: email(m.from).name || '' },
      to: (m.toRecipients || []).map((t) => ({ address: email(t).address || '', name: email(t).name || '' })),
      subject: m.subject || '',
      preview: m.bodyPreview || '',
      folder: await pathOf(m.parentFolderId, signal),
      hasAttachments: !!m.hasAttachments,
      webLink: m.webLink || null,
    };
  }

  /**
   * What arrived since `since`, oldest first, up to `limit`. `through` is the
   * time of the last message looked at, skipped ones included, so a mailbox
   * that sends a lot does not make every tick read its sent items again.
   * `more` says it stopped at `limit` with more to read.
   */
  async function list({ since, limit = 500, signal = null } = {}) {
    const filter = enc(`receivedDateTime ge ${new Date(since || 0).toISOString()}`);
    let url = `${me}/messages?$filter=${filter}&$orderby=receivedDateTime%20asc&$select=${SELECT}&$top=${Math.min(pageSize, limit)}`;
    const skip = await skipped(signal);
    const mails = [];
    let through = null;
    let more = false;
    while (url && !more) {
      const page = await call('GET', url, null, { signal });
      url = page['@odata.nextLink'] || null;
      const items = page.value || [];
      for (let i = 0; i < items.length; i++) {
        if (mails.length >= limit) { more = true; break; }
        const m = items[i];
        through = new Date(m.receivedDateTime).toISOString();
        const mail = await toMail(m, signal);
        if (isSkipped(mail.folder, skip)) continue;
        mails.push(mail);
      }
      if (!more && mails.length >= limit && url) more = true;
    }
    return { mails, through, more };
  }

  /** One message's headers by id, as `list` gives them; null when it is gone or in a skipped folder. */
  async function get(id, { signal = null } = {}) {
    let m;
    try { m = await call('GET', `${me}/messages/${enc(id)}?$select=${SELECT}`, null, { signal }); } catch (e) { if (e.status === 404) return null; throw e; }
    const mail = await toMail(m, signal);
    return isSkipped(mail.folder, await skipped(signal)) ? null : mail;
  }

  async function body(id, { signal = null } = {}) {
    const m = await call('GET', `${me}/messages/${enc(id)}?$select=body`, null, { signal });
    return (m.body && m.body.content) || '';
  }

  /** The internet headers ([{ name, value }]): Authentication-Results, Reply-To, Sender... */
  async function headers(id, { signal = null } = {}) {
    const m = await call('GET', `${me}/messages/${enc(id)}?$select=internetMessageHeaders`, null, { signal });
    return m.internetMessageHeaders || [];
  }

  async function attachments(id, { signal = null } = {}) {
    const out = [];
    let url = `${me}/messages/${enc(id)}/attachments`;
    while (url) {
      const page = await call('GET', url, null, { signal });
      for (const a of page.value || []) {
        if (a['@odata.type'] !== '#microsoft.graph.fileAttachment' || !a.contentBytes) continue;
        out.push({ name: a.name, contentType: a.contentType, size: a.size, content: Buffer.from(a.contentBytes, 'base64') });
      }
      url = page['@odata.nextLink'] || null;
    }
    return out;
  }

  /**
   * 'Inbox/Bills/Paid' -> folder id. The first part may be a well-known name
   * (`Inbox`, `inbox`, `Sent Items`, `sentitems`...) or a top folder's display name.
   */
  async function resolveFolder(p, { signal = null } = {}) {
    fresh();
    const parts = String(p).split('/').map((s) => s.trim()).filter(Boolean);
    if (!parts.length) throw new Error('graphSource: empty folder path');
    const key = parts.join('/').toLowerCase();
    if (folderId.has(key)) return folderId.get(key);
    const known = wellKnownKey(parts[0]);
    let id = known ? (await wellKnown(signal)).get(known) : null;
    if (known && !id) throw new Error(`graphSource: this mailbox has no "${parts[0]}" folder`);
    const parent = id ? null : await root(signal);
    for (let i = id ? 1 : 0; i < parts.length; i++) {
      const under = id || parent;
      const name = parts[i].replace(/'/g, "''");
      const found = await call('GET', `${me}/mailFolders/${enc(under)}/childFolders?$filter=${enc(`displayName eq '${name}'`)}&$select=id`, null, { signal });
      const f = (found.value || [])[0];
      if (!f) throw new Error(`graphSource: no folder "${parts.slice(0, i + 1).join('/')}" (create it in the mailbox first)`);
      id = f.id;
    }
    folderId.set(key, id);
    return id;
  }

  async function move(id, folder, { signal = null } = {}) {
    const destinationId = await resolveFolder(folder, { signal });
    const r = await call('POST', `${me}/messages/${enc(id)}/move`, { destinationId }, { signal });
    return r.id || id;
  }

  async function update(id, { categories, read } = {}, { signal = null } = {}) {
    const patch = {};
    if (categories && categories.length) {
      const now = await call('GET', `${me}/messages/${enc(id)}?$select=categories`, null, { signal });
      patch.categories = [...new Set([...(now.categories || []), ...categories])];
    }
    if (read !== undefined) patch.isRead = !!read;
    if (Object.keys(patch).length) await call('PATCH', `${me}/messages/${enc(id)}`, patch, { signal });
  }

  return { list, get, body, headers, attachments, move, update, resolveFolder, folderPathOf: pathOf };
}

module.exports = { graphSource };
