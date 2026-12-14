'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { gmailSource, createMailroom } = require('../src');
const { parseAddresses, decodeWords, htmlToText } = require('../src/sources/gmail');

// every request goes to the fake below; one that reaches the real fetch is a bug in the test or the source
globalThis.fetch = async (url) => { throw new Error(`a test tried to reach the network: ${url}`); };

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');
const at = (iso) => String(new Date(iso).getTime());

/**
 * A fake Gmail API: labels, messages (newest first, as Gmail lists them), and
 * a log of every request. Answers the URLs gmailSource uses; anything else is
 * a 404.
 */
function fakeGmail({ messages = [], status = {}, labels = null, pageSize = 2 } = {}) {
  const userLabels = labels || [
    { id: 'Label_1', name: 'Bills', type: 'user' },
    { id: 'Label_2', name: 'Receipts', type: 'user' },
    { id: 'Label_3', name: 'To pay', type: 'user' },
    { id: 'INBOX', name: 'INBOX', type: 'system' },
  ];
  const log = [];
  const tokens = [];
  const json = (code, body, headers = {}) => ({
    status: code, ok: code >= 200 && code < 300,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => (body === undefined ? '' : JSON.stringify(body)),
  });
  const fetch = async (url, init) => {
    const u = new URL(url);
    const p = decodeURIComponent(u.pathname.replace('/gmail/v1', ''));
    log.push({ method: init.method, path: p, query: decodeURIComponent(u.search), body: init.body ? JSON.parse(init.body) : null });
    tokens.push(init.headers.Authorization);
    const forced = status[`${init.method} ${p}`];
    if (forced && forced.length) return forced.shift();
    let m;
    if (p === '/users/me/labels') return json(200, { labels: userLabels });
    if (p === '/users/me/messages' && init.method === 'GET') {
      const after = Number(u.searchParams.get('q').match(/^after:(\d+)$/)[1]) * 1000;
      const all = messages.filter((x) => Number(x.internalDate) > after)
        .sort((a, b) => Number(b.internalDate) - Number(a.internalDate));
      const skip = Number(u.searchParams.get('pageToken') || 0);
      const page = all.slice(skip, skip + pageSize);
      return json(200, { messages: page.map((x) => ({ id: x.id, threadId: x.id })), ...(skip + pageSize < all.length ? { nextPageToken: String(skip + pageSize) } : {}) });
    }
    if ((m = p.match(/^\/users\/me\/messages\/([^/]+)\/attachments\/([^/]+)$/))) return json(200, { size: 4, data: b64('%PDF') });
    if ((m = p.match(/^\/users\/me\/messages\/([^/]+)\/modify$/))) return json(200, { id: m[1] });
    if ((m = p.match(/^\/users\/me\/messages\/([^/]+)\/trash$/))) return json(200, { id: m[1] });
    if ((m = p.match(/^\/users\/me\/threads\/([^/]+)\/(modify|trash)$/))) return json(200, { id: m[1] });
    if ((m = p.match(/^\/users\/me\/messages\/([^/]+)$/))) {
      const found = messages.find((x) => x.id === m[1]);
      if (!found) return json(404, { error: { code: 404, message: 'Requested entity was not found.' } });
      if (u.searchParams.get('format') === 'full') return json(200, { ...found, payload: found.full || found.payload });
      return json(200, found);
    }
    return json(404, { error: { message: `no route ${init.method} ${p}` } });
  };
  return { fetch, log, tokens };
}

function msg(id, iso, labelIds = ['INBOX'], extra = {}) {
  return {
    id,
    threadId: id,
    internalDate: at(iso),
    labelIds,
    snippet: `p-${id} &amp; more`,
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'From', value: `"N, ${id}" <${id}@a.example>` },
        { name: 'To', value: 'Me <me@b.example>, other@b.example' },
        { name: 'Subject', value: `s-${id}` },
        { name: 'Content-Type', value: 'multipart/alternative; boundary=x' },
        { name: 'Message-ID', value: `<${id}@mail.a.example>` },
      ],
    },
    ...extra,
  };
}

const source = (fake, opts = {}) => gmailSource({ getToken: async () => 'token', fetch: fake.fetch, sleep: async () => {}, ...opts });

test('list: every id since `since`, the oldest read, oldest first, in the shape the mailroom uses', async () => {
  const fake = fakeGmail({ messages: [
    msg('m1', '2026-12-01T09:00:00Z'),
    msg('m2', '2026-12-01T10:00:00Z', ['INBOX', 'CATEGORY_PROMOTIONS', 'UNREAD']),
    msg('m3', '2026-12-01T11:00:00Z', ['Label_2', 'Label_1']),
    msg('m4', '2026-12-01T12:00:00Z', []),
    msg('m5', '2026-12-01T13:00:00Z', ['SENT']),
    msg('m0', '2026-11-30T09:00:00Z'),
  ] });
  const r = await source(fake).list({ since: '2026-12-01T09:00:00Z', limit: 10 });
  assert.deepEqual(r.mails.map((m) => [m.id, m.folder]), [['m1', 'Inbox'], ['m2', 'Inbox/Promotions'], ['m3', 'Bills'], ['m4', 'Archive']]);
  assert.equal(r.through, '2026-12-01T13:00:00.000Z', 'the sent email is skipped, and still moves the cursor');
  const m1 = r.mails[0];
  assert.deepEqual(m1.from, { name: 'N, m1', address: 'm1@a.example' });
  assert.deepEqual(m1.to, [{ name: 'Me', address: 'me@b.example' }, { name: '', address: 'other@b.example' }]);
  assert.equal(m1.subject, 's-m1');
  assert.equal(m1.preview, 'p-m1 & more');
  assert.equal(m1.receivedAt, '2026-12-01T09:00:00.000Z');
  assert.equal(m1.hasAttachments, false);
  assert.equal(m1.webLink, 'https://mail.google.com/mail/#search/rfc822msgid%3Am1%40mail.a.example');
  const listing = fake.log.filter((l) => l.path === '/users/me/messages');
  assert.ok(listing.length >= 3, 'all pages of ids are listed');
  assert.match(listing[0].query, new RegExp(`after:${Date.parse('2026-12-01T09:00:00Z') / 1000 - 1}`));
  assert.equal(fake.log.filter((l) => l.path === '/users/me/labels').length, 1, 'labels are read once');
});

test('limit reads the oldest ids, and through stops at the last one read', async () => {
  const fake = fakeGmail({ messages: ['m1', 'm2', 'm3', 'm4'].map((id, i) => msg(id, `2026-12-01T0${i + 1}:00:00Z`)) });
  const r = await source(fake).list({ since: '2026-12-01T00:00:00Z', limit: 2 });
  assert.deepEqual(r.mails.map((m) => m.id), ['m1', 'm2']);
  assert.equal(r.through, '2026-12-01T02:00:00.000Z');
  assert.equal(fake.log.filter((l) => /^\/users\/me\/messages\/m/.test(l.path)).length, 2, 'only the two oldest are read');
});

test('an email before `since` (Gmail rounds to the second) is left out', async () => {
  const fake = fakeGmail({ messages: [msg('early', '2026-12-01T09:00:00.200Z'), msg('on', '2026-12-01T09:00:00.500Z')] });
  const r = await source(fake).list({ since: '2026-12-01T09:00:00.500Z' });
  assert.deepEqual(r.mails.map((m) => m.id), ['on']);
});

test('skipLabels: spam, trash and drafts are skipped unless in the inbox; a list of your own replaces them', async () => {
  const messages = [
    msg('spam', '2026-12-01T09:00:00Z', ['SPAM']),
    msg('trash', '2026-12-01T09:01:00Z', ['TRASH']),
    msg('draft', '2026-12-01T09:02:00Z', ['DRAFT']),
    msg('sent-to-self', '2026-12-01T09:03:00Z', ['SENT', 'INBOX']),
  ];
  const r = await source(fakeGmail({ messages })).list({ since: '2026-12-01T00:00:00Z' });
  assert.deepEqual(r.mails.map((m) => [m.id, m.folder]), [['sent-to-self', 'Inbox']]);
  const all = await source(fakeGmail({ messages }), { skipLabels: [] }).list({ since: '2026-12-01T00:00:00Z' });
  assert.deepEqual(all.mails.map((m) => m.folder), ['Spam', 'Trash', 'Drafts', 'Inbox']);
  assert.throws(() => gmailSource({ getToken: async () => 't', skipLabels: 'SENT' }), /skipLabels must be a list/);
});

test('headers: RFC 2047 subjects and names are decoded; multipart/mixed says it has attachments', async () => {
  const m = msg('enc', '2026-12-01T09:00:00Z');
  m.payload.headers = [
    { name: 'From', value: '=?UTF-8?B?QmrDtnJu?= <bjorn@a.example>' },
    { name: 'Subject', value: '=?ISO-8859-1?Q?M=E5nadsrapport_f=F6r_november?=' },
    { name: 'Content-Type', value: 'multipart/mixed; boundary=y' },
  ];
  const [mail] = (await source(fakeGmail({ messages: [m] })).list({ since: '2026-12-01T00:00:00Z' })).mails;
  assert.equal(mail.from.name, 'Björn');
  assert.equal(mail.subject, 'Månadsrapport för november');
  assert.equal(mail.hasAttachments, true);
  assert.equal(mail.webLink, null, 'no Message-ID, no link');
  assert.equal(decodeWords('=?utf-8?q?a?= =?utf-8?q?b?='), 'ab', 'adjacent encoded words join');
  assert.equal(decodeWords('=?bogus-charset?B?QQ==?='), '=?bogus-charset?B?QQ==?=', 'an unknown charset stays as it was');
  assert.deepEqual(parseAddresses('"Doe, J" <j@x.example>, <k@x.example>'), [{ name: 'Doe, J', address: 'j@x.example' }, { name: '', address: 'k@x.example' }]);
});

test('get reads one email; a gone or skipped one is null', async () => {
  const fake = fakeGmail({ messages: [msg('m1', '2026-12-01T09:00:00Z', ['INBOX']), msg('s1', '2026-12-01T09:00:00Z', ['SPAM'])] });
  const src = source(fake);
  assert.equal((await src.get('m1')).subject, 's-m1');
  assert.equal(await src.get('s1'), null);
  assert.equal(await src.get('gone'), null);
});

test('body: plain text first, HTML as text when there is no plain part, or HTML with bodyType html; charset honored', async () => {
  const both = msg('both', '2026-12-01T09:00:00Z', ['INBOX'], { full: { mimeType: 'multipart/alternative', parts: [
    { mimeType: 'text/plain', filename: '', headers: [{ name: 'Content-Type', value: 'text/plain; charset="iso-8859-1"' }], body: { data: Buffer.from('Månadsrapport för november', 'latin1').toString('base64url') } },
    { mimeType: 'text/html', filename: '', headers: [], body: { data: b64('<p>Månadsrapport <b>för</b> november</p>') } },
  ] } });
  const html = msg('html', '2026-12-01T09:00:00Z', ['INBOX'], { full: { mimeType: 'multipart/mixed', parts: [
    { mimeType: 'multipart/alternative', parts: [
      { mimeType: 'text/html', filename: '', headers: [], body: { data: b64('<style>p{}</style><p>Total &amp; due</p><br>Line 2') } },
    ] },
    { mimeType: 'application/pdf', filename: 'bill.pdf', body: { attachmentId: 'att1', size: 4 } },
  ] } });
  const fake = fakeGmail({ messages: [both, html] });
  assert.equal(await source(fake).body('both'), 'Månadsrapport för november');
  assert.equal(await source(fake).body('html'), 'Total & due\n\nLine 2');
  assert.equal(await source(fake, { bodyType: 'html' }).body('both'), '<p>Månadsrapport <b>för</b> november</p>');
  assert.throws(() => gmailSource({ getToken: async () => 't', bodyType: 'markdown' }), /bodyType/);
  assert.equal(htmlToText('<div>a</div><div>b</div>'), 'a\nb');
});

test('attachments: parts with a file name, read inline or by attachment id, as Buffers', async () => {
  const m = msg('att', '2026-12-01T09:00:00Z', ['INBOX'], { full: { mimeType: 'multipart/mixed', parts: [
    { mimeType: 'text/plain', filename: '', headers: [], body: { data: b64('see attached') } },
    { mimeType: 'application/pdf', filename: 'bill.pdf', body: { attachmentId: 'att1', size: 4 } },
    { mimeType: 'text/csv', filename: 'rows.csv', body: { data: b64('a,b'), size: 3 } },
  ] } });
  const fake = fakeGmail({ messages: [m] });
  const got = await source(fake).attachments('att');
  assert.deepEqual(got.map((a) => [a.name, a.contentType, a.size, a.content.toString()]), [['bill.pdf', 'application/pdf', 4, '%PDF'], ['rows.csv', 'text/csv', 3, 'a,b']]);
  assert.ok(Buffer.isBuffer(got[0].content));
  assert.ok(fake.log.some((l) => l.path === '/users/me/messages/att/attachments/att1'));
});

test('headers(): every header of the email', async () => {
  const m = msg('h', '2026-12-01T09:00:00Z');
  m.payload.headers.push({ name: 'Authentication-Results', value: 'dmarc=pass' });
  const got = await source(fakeGmail({ messages: [m] })).headers('h');
  assert.ok(got.some((h) => h.name === 'Authentication-Results' && h.value === 'dmarc=pass'));
});

test('move: a label leaves the inbox; Inbox, Archive and Trash are Gmail\'s own; a missing label or a folder under Inbox is refused', async () => {
  const fake = fakeGmail({ messages: [msg('m1', '2026-12-01T09:00:00Z')] });
  const src = source(fake);
  await src.move('m1', 'bills');
  await src.move('m1', 'Inbox');
  await src.move('m1', 'Archive');
  await src.move('m1', 'Trash');
  const writes = fake.log.filter((l) => l.method === 'POST').map((l) => [l.path, l.body]);
  assert.deepEqual(writes, [
    ['/users/me/messages/m1/modify', { addLabelIds: ['Label_1'], removeLabelIds: ['INBOX'] }],
    ['/users/me/messages/m1/modify', { addLabelIds: ['INBOX'] }],
    ['/users/me/messages/m1/modify', { removeLabelIds: ['INBOX'] }],
    ['/users/me/messages/m1/trash', null],
  ]);
  await assert.rejects(src.move('m1', 'Nope'), /no label "Nope" \(create it in Gmail first\)/);
  await assert.rejects(src.resolveFolder('Inbox/Bills'), /no folders under the inbox; file into a label, such as "Bills"/);
  await assert.rejects(src.resolveFolder(' / '), /empty folder path/);
  assert.equal(await src.resolveFolder('Receipts'), 'Label_2');
});

test('update: categories are labels, added; read toggles UNREAD', async () => {
  const fake = fakeGmail({ messages: [msg('m1', '2026-12-01T09:00:00Z')] });
  const src = source(fake);
  await src.update('m1', { categories: ['To pay'], read: true });
  await src.update('m1', { read: false });
  await src.update('m1', {});
  const writes = fake.log.filter((l) => l.method === 'POST').map((l) => l.body);
  assert.deepEqual(writes, [{ addLabelIds: ['Label_3'], removeLabelIds: ['UNREAD'] }, { addLabelIds: ['UNREAD'], removeLabelIds: [] }]);
  await assert.rejects(src.update('m1', { categories: ['Missing'] }), /no label "Missing"/);
});

test('labels are read again after cacheMs, so a new label is found', async () => {
  const labels = [{ id: 'Label_1', name: 'Bills', type: 'user' }];
  const fake = fakeGmail({ messages: [msg('m1', '2026-12-01T09:00:00Z')], labels });
  const src = source(fake, { cacheMs: 0 });
  await assert.rejects(src.resolveFolder('Taxes'), /no label "Taxes"/);
  labels.push({ id: 'Label_9', name: 'Taxes', type: 'user' });
  assert.equal(await src.resolveFolder('Taxes'), 'Label_9');
  const cached = source(fakeGmail({ labels: [{ id: 'Label_1', name: 'Bills', type: 'user' }] }));
  await cached.resolveFolder('Bills');
  await cached.resolveFolder('Bills');
});

test('a 401 asks for a fresh token once; 429 and a 403 rate limit wait and try again; other 403s fail', async () => {
  const res = (code, body, headers = {}) => ({ status: code, ok: false, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => JSON.stringify(body) });
  const fake = fakeGmail({
    messages: [msg('m1', '2026-12-01T09:00:00Z')],
    status: { 'GET /users/me/labels': [
      res(401, { error: { message: 'expired' } }),
      res(429, { error: { message: 'slow' } }, { 'retry-after': '2' }),
      res(403, { error: { message: 'User-rate limit exceeded', errors: [{ reason: 'userRateLimitExceeded' }] } }),
    ] },
  });
  const asked = [];
  const waits = [];
  const src = gmailSource({ fetch: fake.fetch, getToken: async ({ refresh }) => { asked.push(refresh); return refresh ? 'new' : 'old'; }, sleep: async (ms) => { waits.push(ms); } });
  assert.equal(await src.resolveFolder('Bills'), 'Label_1');
  assert.deepEqual(asked.slice(0, 2), [false, true]);
  assert.deepEqual(waits, [2000, 2000]);

  const denied = fakeGmail({ status: { 'GET /users/me/labels': [res(403, { error: { message: 'Insufficient Permission', errors: [{ reason: 'insufficientPermissions' }] } })] } });
  await assert.rejects(source(denied).resolveFolder('Bills'), (e) => e.status === 403 && /gmail GET \/users\/me\/labels: 403 Insufficient Permission/.test(e.message));
});

test('a request that does not answer fails after timeoutMs; the caller\'s signal stops a listing', async () => {
  const hang = (url, init) => new Promise((ok, no) => {
    if (init.signal.aborted) no(init.signal.reason);
    init.signal.addEventListener('abort', () => no(init.signal.reason), { once: true });
  });
  const slow = gmailSource({ getToken: async () => 't', fetch: hang, timeoutMs: 20 });
  await assert.rejects(slow.list({ since: '2026-12-01T00:00:00Z' }), /gmail GET \/users\/me\/messages: no answer in 20 ms/);
  const ac = new AbortController();
  const waiting = gmailSource({ getToken: async () => 't', fetch: hang, timeoutMs: 0 }).list({ since: '2026-12-01T00:00:00Z', signal: ac.signal });
  ac.abort(new Error('closing'));
  await assert.rejects(waiting, /closing/);
});

test('user: a delegated address is read under /users/<address>, encoded', async () => {
  const seen = [];
  const fetch = async (url) => { seen.push(new URL(url).pathname); return { status: 200, ok: true, headers: { get: () => null }, text: async () => '{"messages":[]}' }; };
  await gmailSource({ getToken: async () => 't', fetch, user: 'a/b@x.example' }).list({ since: '2026-12-01T00:00:00Z' });
  assert.deepEqual(seen, ['/gmail/v1/users/a%2Fb%40x.example/messages']);
});

test('in a mailroom: Gmail and another mailbox in one queue, filed in the mailbox each came from', async () => {
  const fake = fakeGmail({ messages: [msg('g1', '2026-12-01T09:00:00Z', ['INBOX', 'UNREAD'])] });
  const { memorySource } = require('../src');
  const other = memorySource([{ id: 'o1', receivedAt: '2026-12-01T09:00:00Z', from: 'billing@power.example', subject: 'Bill' }]);
  let clock = Date.parse('2026-12-01T10:00:00Z');
  const room = createMailroom({ sources: { gmail: source(fake), other }, store: ':memory:', startFrom: '2026-12-01T00:00:00Z', log: false, now: () => clock });
  const got = [];
  room.subscribe({ name: 'all', match: { text: ['s-g1', 'Bill'] }, file: { folder: 'Bills', read: true }, handle: (m) => { got.push(`${m.mailbox}:${m.sourceId}`); return 'ok'; } });
  await room.tick();
  await room.drain();
  assert.deepEqual(got.sort(), ['gmail:g1', 'other:o1']);
  const writes = fake.log.filter((l) => l.method === 'POST').map((l) => l.body);
  assert.deepEqual(writes, [{ addLabelIds: ['Label_1'], removeLabelIds: ['INBOX'] }, { addLabelIds: [], removeLabelIds: ['UNREAD'] }]);
  assert.equal(other.mails.get('o1').folder, 'Bills');
  clock += 1;
  await room.close();
});

test('list: ids the mailroom has seen are not read again; one that fails stops the listing there, and after three tries it is skipped', async () => {
  const messages = ['m1', 'm2', 'm3', 'm4'].map((id, i) => msg(id, `2026-12-01T0${i + 1}:00:00Z`));
  const fake = fakeGmail({ messages });
  const src = source(fake);
  const r = await src.list({ since: '2026-12-01T00:00:00Z', known: (id) => id === 'm1' || id === 'm2' });
  assert.deepEqual(r.mails.map((m) => m.id), ['m3', 'm4']);
  assert.deepEqual(fake.log.filter((l) => /^\/users\/me\/messages\/m/.test(l.path)).map((l) => l.path), ['/users/me/messages/m3', '/users/me/messages/m4'], 'the seen ones are not read');
  assert.equal(r.more, false);

  const fail = () => ({ status: 500, ok: false, headers: { get: () => null }, text: async () => '{"error":{"message":"Backend Error"}}' });
  const broken = fakeGmail({ messages, status: { 'GET /users/me/messages/m3': Array.from({ length: 12 }, fail) } });
  const b = source(broken);
  const first = await b.list({ since: '2026-12-01T00:00:00Z' });
  assert.deepEqual(first.mails.map((m) => m.id), ['m1', 'm2'], 'what came before the failure is kept');
  assert.equal(first.through, '2026-12-01T02:00:00.000Z', 'and the cursor stops before it');
  assert.equal(first.more, true);
  await b.list({ since: '2026-12-01T02:30:00Z' }).then(() => assert.fail('nothing read before it: the listing fails'), (e) => assert.match(e.message, /500 Backend Error/));
  const third = await b.list({ since: '2026-12-01T02:30:00Z' });
  assert.deepEqual(third.mails.map((m) => m.id), ['m4'], 'the third failure lets it go');
  assert.deepEqual(third.skipped.map((x) => x.id), ['m3']);
  assert.match(third.skipped[0].error, /500 Backend Error/);
});

test('list: more says there is more to read, also when skipped labels make the page look short', async () => {
  const fake = fakeGmail({ messages: [msg('s1', '2026-12-01T01:00:00Z', ['SENT']), msg('m2', '2026-12-01T02:00:00Z'), msg('m3', '2026-12-01T03:00:00Z')] });
  const r = await source(fake).list({ since: '2026-12-01T00:00:00Z', limit: 2 });
  assert.deepEqual(r.mails.map((m) => m.id), ['m2']);
  assert.equal(r.more, true, 'one of two was sent mail: the page is short, and there is more');
  const all = await source(fake).list({ since: '2026-12-01T00:00:00Z', limit: 3 });
  assert.equal(all.more, false);
});

test('fileThread: filing moves and labels the whole conversation', async () => {
  const fake = fakeGmail({ messages: [msg('m1', '2026-12-01T09:00:00Z', ['INBOX'], { threadId: 't9' })] });
  const src = source(fake, { fileThread: true });
  await src.move('m1', 'Bills');
  await src.update('m1', { categories: ['To pay'], read: true });
  await src.move('m1', 'Trash');
  const writes = fake.log.filter((l) => l.method === 'POST').map((l) => [l.path, l.body]);
  assert.deepEqual(writes, [
    ['/users/me/threads/t9/modify', { addLabelIds: ['Label_1'], removeLabelIds: ['INBOX'] }],
    ['/users/me/threads/t9/modify', { addLabelIds: ['Label_3'], removeLabelIds: ['UNREAD'] }],
    ['/users/me/threads/t9/trash', null],
  ]);
  assert.throws(() => source(fake, { fileThread: 'yes' }), /fileThread is true or false/);
});

test('resolveCategory: a category is a label that must exist; unknown options and bad numbers are refused', async () => {
  const src = source(fakeGmail());
  assert.equal(await src.resolveCategory('to pay'), 'Label_3');
  await assert.rejects(src.resolveCategory('Nope'), /no label "Nope"/);
  assert.throws(() => gmailSource({ getToken: async () => 't', skipLabel: ['SENT'] }), /gmailSource: unknown option\(s\) skipLabel; use getToken/);
  assert.throws(() => gmailSource({ getToken: async () => 't', timeoutMs: '60s' }), /timeoutMs must be a number/);
  assert.throws(() => gmailSource({ getToken: async () => 't', user: '' }), /user is 'me' or an address/);
});

test('a getToken that gives no token, or never answers, fails with a clear error', async () => {
  const fake = fakeGmail();
  await assert.rejects(gmailSource({ getToken: async () => null, fetch: fake.fetch }).resolveFolder('Bills'), /gmail: getToken returned null, not an access token \(is the login or refresh token still valid\?\)/);
  await assert.rejects(gmailSource({ getToken: async () => '', fetch: fake.fetch }).resolveFolder('Bills'), /getToken returned an empty string/);
  const hung = gmailSource({ getToken: () => new Promise(() => {}), fetch: fake.fetch, timeoutMs: 20 });
  await assert.rejects(hung.resolveFolder('Bills'), /gmail GET \/users\/me\/labels: no answer in 20 ms/);
});
