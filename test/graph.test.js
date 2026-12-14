'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { graphSource } = require('../src');

// every request goes to the fake below; one that reaches the real fetch is a bug in the test or the source
globalThis.fetch = async (url) => { throw new Error(`a test tried to reach the network: ${url}`); };

/**
 * A fake Graph: folders by id, messages, and a log of every request. Answers
 * the few URLs graphSource uses; anything else is a 404.
 */
function fakeGraph({ messages = [], status = {}, inboxName = 'Inbox', prefix = '/me' } = {}) {
  const folders = {
    root: { id: 'root', displayName: 'Top of Information Store', parentFolderId: null },
    inbox: { id: 'inbox', displayName: inboxName, parentFolderId: 'root' },
    bills: { id: 'bills', displayName: 'Bills', parentFolderId: 'inbox' },
    paid: { id: 'paid', displayName: "Paid 'old'", parentFolderId: 'bills' },
    sent: { id: 'sent', displayName: 'Sent Items', parentFolderId: 'root' },
    proj: { id: 'proj', displayName: 'Projects', parentFolderId: 'root' },
  };
  const wellKnown = { msgfolderroot: 'root', inbox: 'inbox', sentitems: 'sent' };
  const log = [];
  const tokens = [];
  const json = (code, body, headers = {}) => ({
    status: code, ok: code >= 200 && code < 300,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  });
  const fetch = async (url, init) => {
    const u = new URL(url);
    const p = decodeURIComponent(u.pathname.replace('/v1.0', '')).replace(prefix, '/me');
    log.push({ method: init.method, path: p, query: decodeURIComponent(u.search), body: init.body ? JSON.parse(init.body) : null });
    tokens.push(init.headers.Authorization);
    const forced = status[`${init.method} ${p}`];
    if (forced && forced.length) return forced.shift();
    let m;
    if ((m = p.match(/^\/me\/mailFolders\/([^/]+)\/childFolders$/))) {
      const under = wellKnown[m[1]] || m[1];
      const name = decodeURIComponent(u.searchParams.get('$filter')).match(/displayName eq '(.*)'$/)[1].replace(/''/g, "'");
      return json(200, { value: Object.values(folders).filter((f) => f.parentFolderId === under && f.displayName === name).map((f) => ({ id: f.id })) });
    }
    if ((m = p.match(/^\/me\/mailFolders\/([^/]+)$/))) {
      const f = folders[wellKnown[m[1]] || m[1]];
      return f ? json(200, f) : json(404, { error: { message: 'not found' } });
    }
    if (p === '/me/messages' && init.method === 'GET') {
      const since = u.searchParams.get('$filter').match(/ge (.+)$/)[1];
      const top = Number(u.searchParams.get('$top'));
      const skip = Number(u.searchParams.get('$skip') || 0);
      const all = messages.filter((x) => x.receivedDateTime >= since);
      const page = all.slice(skip, skip + top);
      const next = skip + top < all.length ? `${u.origin}${u.pathname}${u.search.replace(/&\$skip=\d+/, '')}&$skip=${skip + top}` : undefined;
      return json(200, { value: page, ...(next ? { '@odata.nextLink': next } : {}) });
    }
    if ((m = p.match(/^\/me\/messages\/([^/]+)\/attachments$/))) {
      return json(200, { value: [
        { '@odata.type': '#microsoft.graph.fileAttachment', name: 'bill.pdf', contentType: 'application/pdf', size: 4, contentBytes: Buffer.from('%PDF').toString('base64') },
        { '@odata.type': '#microsoft.graph.itemAttachment', name: 'forwarded.eml' },
      ] });
    }
    if ((m = p.match(/^\/me\/messages\/([^/]+)\/move$/))) return json(201, { id: `${m[1]}-moved` });
    if ((m = p.match(/^\/me\/messages\/([^/]+)$/))) {
      if (init.method === 'PATCH') return json(200, {});
      if (u.searchParams.get('$select') === 'internetMessageHeaders') return json(200, { internetMessageHeaders: [{ name: 'Authentication-Results', value: 'dmarc=pass' }] });
      const found = messages.find((x) => x.id === m[1]);
      if (found && /receivedDateTime/.test(u.searchParams.get('$select') || '')) return json(200, found);
      if (u.searchParams.get('$select') === 'body') return json(200, { body: { contentType: 'text', content: 'the body' } });
      if (u.searchParams.get('$select') === 'categories') return json(200, { categories: ['Old'] });
    }
    return json(404, { error: { message: `no route ${init.method} ${p}` } });
  };
  return { fetch, log, tokens };
}

const msg = (id, at, folder, extra = {}) => ({
  id, receivedDateTime: at, parentFolderId: folder, subject: `s-${id}`, bodyPreview: `p-${id}`, hasAttachments: false, webLink: `https://outlook/${id}`,
  from: { emailAddress: { address: `${id}@a.example`, name: `N ${id}` } }, toRecipients: [{ emailAddress: { address: 'me@b.example', name: 'Me' } }], ...extra,
});

test('list: pages, folder paths, sent items skipped, the shape the mailroom uses', async () => {
  const g = fakeGraph({ messages: [
    msg('m1', '2026-12-14T10:00:00Z', 'inbox'),
    msg('m2', '2026-12-14T10:01:00Z', 'sent'),
    msg('m3', '2026-12-14T10:02:00Z', 'paid'),
    msg('m4', '2026-12-14T10:03:00Z', 'proj'),
  ] });
  let n = 0;
  const src = graphSource({ getToken: async () => `t${++n}`, fetch: g.fetch, pageSize: 2 });
  const { mails: got, through } = await src.list({ since: '2026-12-14T00:00:00Z' });
  assert.deepEqual(got.map((m) => [m.id, m.folder]), [['m1', 'Inbox'], ['m3', "Inbox/Bills/Paid 'old'"], ['m4', 'Projects']]);
  assert.equal(through, '2026-12-14T10:03:00.000Z');
  assert.deepEqual(got[0], {
    id: 'm1', receivedAt: '2026-12-14T10:00:00.000Z', from: { address: 'm1@a.example', name: 'N m1' }, to: [{ address: 'me@b.example', name: 'Me' }],
    subject: 's-m1', preview: 'p-m1', folder: 'Inbox', hasAttachments: false, webLink: 'https://outlook/m1',
  });
  const lists = g.log.filter((r) => r.path === '/me/messages');
  assert.equal(lists.length, 2, 'two pages of 2');
  assert.match(lists[0].query, /receivedDateTime ge 2026-12-14T00:00:00\.000Z/);
  assert.match(lists[0].query, /\$orderby=receivedDateTime asc/);
  const folderReads = g.log.filter((r) => /^\/me\/mailFolders\/(bills|paid|inbox)$/.test(r.path)).length;
  await src.list({ since: '2026-12-14T00:00:00Z' });
  assert.equal(g.log.filter((r) => /^\/me\/mailFolders\/(bills|paid|inbox)$/.test(r.path)).length, folderReads, 'folder paths are cached');
});

test('skipFolders takes a path too, with everything under it', async () => {
  const g = fakeGraph({ messages: [msg('m1', '2026-12-14T10:00:00Z', 'inbox'), msg('m2', '2026-12-14T10:01:00Z', 'paid'), msg('m3', '2026-12-14T10:02:00Z', 'proj')] });
  const src = graphSource({ getToken: async () => 't', fetch: g.fetch, skipFolders: ['sentitems', 'inbox/BILLS', 'Projects/'] });
  const { mails, through } = await src.list({ since: '2026-12-14' });
  assert.deepEqual(mails.map((m) => m.id), ['m1'], "Inbox/Bills/Paid 'old' is under inbox/BILLS; Projects/ is a top folder");
  assert.equal(through, '2026-12-14T10:02:00.000Z', 'what was skipped still moves the cursor');
});

test('limit stops the listing', async () => {
  const g = fakeGraph({ messages: [msg('m1', '2026-12-14T10:00:00Z', 'inbox'), msg('m2', '2026-12-14T10:01:00Z', 'inbox'), msg('m3', '2026-12-14T10:02:00Z', 'inbox')] });
  const src = graphSource({ getToken: async () => 't', fetch: g.fetch });
  assert.deepEqual((await src.list({ since: '2026-12-14', limit: 2 })).mails.map((m) => m.id), ['m1', 'm2']);
});

test('a 401 asks for a fresh token once; 429 waits Retry-After and tries again', async () => {
  const resp = (status, headers = {}) => ({ status, ok: false, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => '{"error":{"message":"nope"}}' });
  const g = fakeGraph({ status: { 'GET /me/messages/x': [resp(401), resp(429, { 'retry-after': '2' })] } });
  const asked = [];
  const slept = [];
  const src = graphSource({ getToken: async ({ refresh }) => { asked.push(refresh); return refresh ? 'fresh' : 'old'; }, fetch: g.fetch, sleep: async (ms) => { slept.push(ms); } });
  assert.equal(await src.body('x'), 'the body');
  assert.deepEqual(asked, [false, true, true]);
  assert.deepEqual(slept, [2000]);
  assert.deepEqual(g.tokens, ['Bearer old', 'Bearer fresh', 'Bearer fresh']);
});

test('errors carry the status and Graph\'s message', async () => {
  const g = fakeGraph();
  const src = graphSource({ getToken: async () => 't', fetch: g.fetch });
  await assert.rejects(() => src.move('m1', 'Inbox/Nowhere'), /no folder "Inbox\/Nowhere"/);
  const resp = { status: 403, ok: false, headers: { get: () => null }, text: async () => '{"error":{"message":"Access is denied."}}' };
  const g2 = fakeGraph({ status: { 'GET /me/messages/y': [resp] } });
  const src2 = graphSource({ getToken: async () => 't', fetch: g2.fetch });
  await assert.rejects(() => src2.body('y'), (e) => e.status === 403 && /403 Access is denied\./.test(e.message));
});

test('attachments: file attachments only, as Buffers', async () => {
  const g = fakeGraph();
  const src = graphSource({ getToken: async () => 't', fetch: g.fetch });
  const a = await src.attachments('m1');
  assert.equal(a.length, 1);
  assert.equal(a[0].name, 'bill.pdf');
  assert.equal(a[0].content.toString(), '%PDF');
});

test('move resolves the path (well-known first part, quotes escaped, top folders) and caches it', async () => {
  const g = fakeGraph();
  const src = graphSource({ getToken: async () => 't', fetch: g.fetch });
  assert.equal(await src.move('m1', "Inbox/Bills/Paid 'old'"), 'm1-moved');
  assert.deepEqual(g.log.at(-1), { method: 'POST', path: '/me/messages/m1/move', query: '', body: { destinationId: 'paid' } });
  const before = g.log.length;
  await src.move('m2', "inbox/bills/paid 'old'");
  assert.equal(g.log.length, before + 1, 'the second move of the same path asks nothing but the move');
  await src.move('m3', 'Projects');
  assert.deepEqual(g.log.at(-1).body, { destinationId: 'proj' });
});

test('update merges categories with what the mail has and sets read', async () => {
  const g = fakeGraph();
  const src = graphSource({ getToken: async () => 't', fetch: g.fetch });
  await src.update('m1', { categories: ['Paid', 'Old'], read: true });
  assert.deepEqual(g.log.at(-1), { method: 'PATCH', path: '/me/messages/m1', query: '', body: { categories: ['Old', 'Paid'], isRead: true } });
  const n = g.log.length;
  await src.update('m1', {});
  assert.equal(g.log.length, n, 'nothing to change: no request');
});

test('ids from the mailbox are encoded, so they stay one path segment', async () => {
  const urls = [];
  const fetch = async (url) => { urls.push(url); return { status: 200, ok: true, headers: { get: () => null }, text: async () => '{"body":{"content":"x"}}' }; };
  const src = graphSource({ getToken: async () => 't', fetch });
  await src.body('AAk/../mailFolders?x=+1');
  assert.equal(urls[0], 'https://graph.microsoft.com/v1.0/me/messages/AAk%2F..%2FmailFolders%3Fx%3D%2B1?$select=body');
});

test('getToken is required', () => {
  assert.throws(() => graphSource({}), /getToken/);
});

test('through: sent items after the last email still move the cursor', async () => {
  const g = fakeGraph({ messages: [msg('m1', '2026-12-14T10:00:00Z', 'inbox'), msg('s1', '2026-12-14T10:05:00Z', 'sent'), msg('s2', '2026-12-14T10:06:00Z', 'sent')] });
  const src = graphSource({ getToken: async () => 't', fetch: g.fetch });
  const r = await src.list({ since: '2026-12-14' });
  assert.deepEqual(r.mails.map((m) => m.id), ['m1']);
  assert.equal(r.through, '2026-12-14T10:06:00.000Z');
});

test('a mailbox in another language: the inbox reads Inbox, so the same path works in rules and in filing', async () => {
  const g = fakeGraph({ inboxName: 'Posteingang', messages: [msg('m1', '2026-12-14T10:00:00Z', 'bills')] });
  const src = graphSource({ getToken: async () => 't', fetch: g.fetch });
  const { mails } = await src.list({ since: '2026-12-14' });
  assert.equal(mails[0].folder, 'Inbox/Bills');
  assert.equal(await src.resolveFolder('Inbox/Bills'), 'bills');
  assert.equal(await src.resolveFolder('Posteingang/Bills'), 'bills', 'the name the mailbox shows works too');
  assert.equal(await src.resolveFolder('sent items'), 'sent');
});

test('mailbox: an app-only token reads /users/<mailbox>', async () => {
  const g = fakeGraph({ prefix: '/users/ops@company.example', messages: [msg('m1', '2026-12-14T10:00:00Z', 'inbox')] });
  const urls = [];
  const fetch = (url, init) => { urls.push(url); return g.fetch(url, init); };
  const src = graphSource({ getToken: async () => 't', fetch, mailbox: 'ops@company.example' });
  assert.deepEqual((await src.list({ since: '2026-12-14' })).mails.map((m) => m.id), ['m1']);
  assert.ok(urls.every((u) => u.includes('/v1.0/users/ops%40company.example/')), urls[0]);
});

test('get and headers read one message by id; a gone or skipped message is null', async () => {
  const g = fakeGraph({ messages: [msg('m1', '2026-12-14T10:00:00Z', 'inbox'), msg('s1', '2026-12-14T10:05:00Z', 'sent')] });
  const src = graphSource({ getToken: async () => 't', fetch: g.fetch });
  assert.equal((await src.get('m1')).subject, 's-m1');
  assert.equal(await src.get('s1'), null);
  assert.equal(await src.get('gone'), null);
  assert.deepEqual(await src.headers('m1'), [{ name: 'Authentication-Results', value: 'dmarc=pass' }]);
});

test('a next link to another host is not followed with the token', async () => {
  const fetch = async (url) => ({ status: 200, ok: true, headers: { get: () => null },
    text: async () => JSON.stringify(url.includes('mailFolders') ? { id: 'root', value: [] } : { value: [], '@odata.nextLink': 'https://elsewhere.test/steal' }) });
  const src = graphSource({ getToken: async () => 'SECRET', fetch });
  await assert.rejects(() => src.list({ since: '2026-12-14' }), /a link to https:\/\/elsewhere\.test, not https:\/\/graph\.microsoft\.com; not followed/);
});

test('no more than maxConcurrent requests at a time; a long Retry-After is waited in full up to maxRetryWaitMs', async () => {
  let active = 0;
  let peak = 0;
  const fetch = async () => {
    active++; peak = Math.max(peak, active);
    await new Promise((ok) => setTimeout(ok, 5));
    active--;
    return { status: 200, ok: true, headers: { get: () => null }, text: async () => '{"body":{"content":"x"}}' };
  };
  const src = graphSource({ getToken: async () => 't', fetch });
  await Promise.all(Array.from({ length: 12 }, (_, i) => src.body(`m${i}`)));
  assert.equal(peak, 4);

  const resp = (status, headers = {}) => ({ status, ok: false, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => '{"error":{"message":"slow down"}}' });
  const g = fakeGraph({ status: { 'GET /me/messages/x': [resp(429, { 'retry-after': '120' })], 'GET /me/messages/y': [resp(429, { 'retry-after': '3600' })] } });
  const slept = [];
  const src2 = graphSource({ getToken: async () => 't', fetch: g.fetch, sleep: async (ms) => { slept.push(ms); } });
  assert.equal(await src2.body('x'), 'the body');
  assert.deepEqual(slept, [120000], 'two minutes, not cut to thirty seconds');
  await assert.rejects(() => src2.body('y'), /429 slow down/, 'past maxRetryWaitMs it fails, and the mailroom tries later');
});

test('bodyType asks Graph for text or HTML; another value is refused', async () => {
  const seen = [];
  const fetch = async (url, init) => { seen.push(init.headers.Prefer); return { status: 200, ok: true, headers: { get: () => null }, text: async () => '{"body":{"content":"x"}}' }; };
  await graphSource({ getToken: async () => 't', fetch }).body('m1');
  await graphSource({ getToken: async () => 't', fetch, bodyType: 'html' }).body('m1');
  assert.deepEqual(seen, ['IdType="ImmutableId", outlook.body-content-type="text"', 'IdType="ImmutableId", outlook.body-content-type="html"']);
  assert.throws(() => graphSource({ getToken: async () => 't', bodyType: 'markdown' }), /bodyType/);
});

test('folder paths are read again after cacheMs, so a renamed folder shows its new name', async () => {
  const g = fakeGraph({ messages: [msg('a', '2026-12-01T09:00:00Z', 'bills')] });
  const src = graphSource({ getToken: async () => 't', fetch: g.fetch, cacheMs: 0 });
  assert.equal((await src.list({ since: '2026-12-01T00:00:00Z' })).mails[0].folder, 'Inbox/Bills');
  const before = g.log.filter((l) => l.path === '/me/mailFolders/bills').length;
  await src.list({ since: '2026-12-01T00:00:00Z' });
  assert.ok(g.log.filter((l) => l.path === '/me/mailFolders/bills').length > before, 'read again');

  const g2 = fakeGraph({ messages: [msg('a', '2026-12-01T09:00:00Z', 'bills')] });
  const cached = graphSource({ getToken: async () => 't', fetch: g2.fetch });
  await cached.list({ since: '2026-12-01T00:00:00Z' });
  const once = g2.log.filter((l) => l.path === '/me/mailFolders/bills').length;
  await cached.list({ since: '2026-12-01T00:00:00Z' });
  assert.equal(g2.log.filter((l) => l.path === '/me/mailFolders/bills').length, once, 'kept within cacheMs');
});

test('a request that does not answer fails after timeoutMs, and the mailroom tries on the next tick', async () => {
  const hang = (url, init) => new Promise((ok, no) => {
    if (init.signal.aborted) no(init.signal.reason);
    init.signal.addEventListener('abort', () => no(init.signal.reason), { once: true });
  });
  await assert.rejects(graphSource({ getToken: async () => 't', fetch: hang, timeoutMs: 20 }).body('m1'), /graph GET \/me\/messages\/m1: no answer in 20 ms/);
  assert.throws(() => graphSource({ getToken: async () => 't', timeoutMs: -1 }), /timeoutMs/);
});

test('more: the listing stopped at its limit with more to read; unknown options and bad numbers are refused', async () => {
  const g = fakeGraph({ messages: [msg('a', '2026-12-01T09:00:00Z'), msg('b', '2026-12-01T10:00:00Z'), msg('c', '2026-12-01T11:00:00Z')] });
  const src = graphSource({ getToken: async () => 't', fetch: g.fetch, pageSize: 2 });
  const two = await src.list({ since: '2026-12-01T00:00:00Z', limit: 2 });
  assert.deepEqual(two.mails.map((m) => m.id), ['a', 'b']);
  assert.equal(two.more, true);
  const all = await src.list({ since: '2026-12-01T00:00:00Z', limit: 3 });
  assert.equal(all.more, false);
  assert.throws(() => graphSource({ getToken: async () => 't', skipFolder: ['Inbox/News'] }), /graphSource: unknown option\(s\) skipFolder/);
  assert.throws(() => graphSource({ getToken: async () => 't', pageSize: 0 }), /pageSize must be a number, 1 or more/);
  assert.throws(() => graphSource({ getToken: async () => 't', maxRetryWaitMs: '10m' }), /maxRetryWaitMs must be a number/);
});

