'use strict';

// What the mailroom does when a part of it misbehaves: a mailbox that hangs,
// a model that is slow or down, a handler that will not stop, email that shows
// up late, a lock another process took.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMailroom, memorySource, aiTriage, graphSource } = require('../src');

const T0 = Date.parse('2026-12-14T10:00:00Z');
const at = (min) => new Date(T0 + min * 60e3).toISOString();
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const HOUR = 60 * 60e3;

function room0({ sources, ...rest }) {
  let t = T0;
  const errors = [];
  const room = createMailroom({
    sources, store: ':memory:', startFrom: at(-60), log: false,
    onError: (e, ctx) => errors.push({ msg: e.message, ...ctx }),
    now: () => t,
    ...rest,
  });
  return { room, errors, advance: (ms) => { t += ms; } };
}

test('a mailbox that hangs is cut by listTimeoutMs: the others go on, and close() does not wait for it', async () => {
  const hung = { list: () => new Promise(() => {}) };   // ignores its signal too
  const home = memorySource([{ id: 'bill', receivedAt: at(1), from: 'b@power.example', subject: 'Your bill' }]);
  const { room, errors } = room0({ sources: { home, stuck: hung }, listTimeoutMs: 50 });
  const got = [];
  room.subscribe({ name: 'bills', match: { subject: 'bill' }, handle: async (m) => { got.push(m.id); } });
  const r = await room.tick();
  await room.drain();
  assert.deepEqual(got, ['home:bill']);
  assert.match(r.error, /stuck: the mailbox did not answer in 50 ms \(listTimeoutMs\)/);
  assert.match(room.status().mailboxes.stuck.error, /did not answer in 50 ms/);
  assert.ok(errors.some((e) => e.stage === 'list' && e.mailbox === 'stuck'));
  const started = Date.now();
  await room.close({ graceMs: 10 });
  assert.ok(Date.now() - started < 1000, 'close is not held by the hung mailbox');
});

test('a source that waits on Retry-After stops waiting when close() gives up', async () => {
  const fetch = async () => ({ status: 429, ok: false, headers: { get: (k) => (k === 'retry-after' ? '30' : null) }, text: async () => '{}' });
  const source = graphSource({ getToken: async () => 'token', fetch });
  const room = createMailroom({ sources: { main: source }, store: ':memory:', log: false, onError: () => {} });
  room.subscribe({ name: 'x', match: { subject: 'x' }, handle: async () => {} });
  const ticking = room.tick();
  await sleep(30);
  const started = Date.now();
  await room.close({ graceMs: 20 });
  assert.ok(Date.now() - started < 1000, `close took ${Date.now() - started} ms`);
  await ticking;
});

test('a triage out of time keeps the batches the model answered; the rest waits for the next tick', async () => {
  const mails = ['a', 'b', 'c'].map((x, i) => ({ id: x, receivedAt: at(i + 1), from: 'n@shop.example', subject: `invoice ${x}` }));
  let calls = 0;
  const ask = async (system, prompt, { signal }) => {
    calls++;
    const ids = [...prompt.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
    if (calls > 1) await new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true }));
    return JSON.stringify({ emails: ids.map((id) => ({ id, subscribers: ['bills'] })) });
  };
  const { room } = room0({ sources: { main: memorySource(mails) }, triage: aiTriage({ ask, batchSize: 1 }), triageTimeoutMs: 80 });
  const got = [];
  room.subscribe({ name: 'bills', interest: 'invoices', handle: async (m) => { got.push(m.sourceId); } });
  const r = await room.tick();
  await room.drain();
  assert.deepEqual(got, ['a'], 'the answered batch is kept');
  assert.equal(r.held, 2, 'what was not answered is held, not dropped');
  assert.equal(room.unsorted().length, 2);
  await room.close();
});

test('parked email is tried again in one triage call; a model that is down does not count as a try', async () => {
  const mails = ['a', 'b', 'c'].map((x, i) => ({ id: x, receivedAt: at(i + 1), from: 'n@shop.example', subject: `note ${x}` }));
  let calls = 0;
  const triage = async () => { calls++; throw new Error('model down'); };
  const { room, advance } = room0({ sources: { main: memorySource(mails) }, triage });
  room.subscribe({ name: 'notes', interest: 'notes', handle: async () => {} });
  for (let i = 0; i < 6; i++) { await room.tick(); advance(5 * 60e3); }
  assert.deepEqual(room.unsorted().map((h) => h.state), ['parked', 'parked', 'parked']);
  const tries = room.unsorted().map((h) => h.tries);
  advance(HOUR);
  calls = 0;
  await room.tick();
  assert.equal(calls, 1, 'one call for every parked email that is due');
  assert.deepEqual(room.unsorted().map((h) => h.tries), tries, 'the model being down is not the email\'s fault');
  await room.close();
});

test('email that shows up later than the overlap is found by the hourly look back, sorted, and counted as late', async () => {
  const source = memorySource([{ id: 'first', receivedAt: at(1), from: 'b@power.example', subject: 'bill one' }]);
  const { room, advance } = room0({ sources: { main: source } });
  const got = [];
  room.subscribe({ name: 'bills', match: { subject: 'bill' }, handle: async (m) => { got.push(m.sourceId); } });
  await room.tick();
  advance(30 * 60e3);
  source.add({ id: 'first', receivedAt: at(1), from: 'b@power.example', subject: 'bill one' });
  source.add({ id: 'quarantined', receivedAt: at(-40), from: 'b@power.example', subject: 'bill two' });
  await room.tick();
  assert.deepEqual(got, ['first'], 'too old for the overlap');
  advance(HOUR);
  const r = await room.tick();
  await room.drain();
  assert.deepEqual(got, ['first', 'quarantined']);
  assert.equal(r.late, 1);
  assert.ok(room.status().mailboxes.main.late >= 1);
  await room.close();
});

test('startFrom: nothing before it is read, not even in the overlap', async () => {
  const source = memorySource([
    { id: 'before', receivedAt: at(-5), from: 'b@power.example', subject: 'bill before' },
    { id: 'after', receivedAt: at(5), from: 'b@power.example', subject: 'bill after' },
  ]);
  const { room } = room0({ sources: { main: source }, startFrom: at(0) });
  const got = [];
  room.subscribe({ name: 'bills', match: { subject: 'bill' }, handle: async (m) => { got.push(m.sourceId); } });
  await room.tick();
  await room.drain();
  assert.deepEqual(got, ['after']);
  await room.close();
});

test('a mailbox that fails for an hour keeps what it had seen: its overlap is not sorted again', async () => {
  const a = memorySource([{ id: 'ad', receivedAt: at(1), from: 'promo@shop.example', subject: 'sale' }]);
  const b = memorySource();
  const asked = [];
  const triage = async (mails) => { asked.push(...mails.map((m) => m.id)); return new Map(); };
  const { room, advance } = room0({ sources: { a, b }, triage });
  room.subscribe({ name: 'x', interest: 'invoices', handle: async () => {} });
  await room.tick();
  assert.deepEqual(asked, ['a:ad']);
  const list = a.list;
  a.list = async () => { throw new Error('offline'); };
  for (let i = 0; i < 12; i++) {
    advance(5 * 60e3);
    b.add({ id: `n${i}`, receivedAt: at(5 * (i + 1)), from: 'news@paper.example', subject: 'news' });   // b's cursor moves on
    await room.tick();
  }
  a.list = list;
  advance(5 * 60e3);
  await room.tick();
  assert.deepEqual(asked.filter((x) => x.startsWith('a:')), ['a:ad'], 'not asked again');
  await room.close();
});

test('a handler that timed out and still runs: its retry waits for it, without a busy loop', async () => {
  const source = memorySource([{ id: 'bill', receivedAt: at(1), from: 'b@power.example', subject: 'bill' }]);
  const room = createMailroom({ sources: { main: source }, store: ':memory:', startFrom: at(-60), log: false, onError: () => {}, retry: { delays: [0], maxAttempts: 3 } });
  let release;
  const hang = new Promise((ok) => { release = ok; });
  let runs = 0;
  room.subscribe({ name: 'bills', match: { subject: 'bill' }, timeoutMs: 20, handle: async () => { runs++; if (runs === 1) await hang; } });
  let claims = 0;
  const claim = room.store.claim;
  room.store.claim = (...args) => { claims++; return claim(...args); };
  room.start({ everyMs: 60e3, keepAlive: false });
  await sleep(300);
  assert.ok(claims < 10, `${claims} claims in 300 ms`);
  assert.equal(runs, 1, 'not run again while the first still runs');
  release();
  await sleep(100);
  assert.equal(runs, 2, 'its retry starts when it ends');
  await room.close({ graceMs: 50 });
});

test('a subscriber replaced under its name while its deliveries run: the new one takes the rest', async () => {
  const source = memorySource([1, 2, 3].map((i) => ({ id: `m${i}`, receivedAt: at(i), from: 'b@bank.example', subject: `bill ${i}` })));
  const room = createMailroom({ sources: { home: source }, store: ':memory:', startFrom: at(-60), log: false });
  const calls = [];
  const off = room.subscribe({ name: 'bills', match: { subject: 'bill' }, handle: async (m) => { calls.push(`old ${m.sourceId}`); await sleep(40); } });
  await room.tick();
  await sleep(10);
  assert.equal(off(), true);
  room.subscribe({ name: 'bills', match: { subject: 'bill' }, handle: async (m) => { calls.push(`new ${m.sourceId}`); } });
  await room.drain();
  assert.deepEqual(calls, ['old m1', 'new m2', 'new m3']);
  await room.close();
});

test('a lock another process took: the mailroom says so once and writes nothing more', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailroom-'));
  const file = path.join(dir, 'm.db');
  try {
    const source = memorySource([{ id: 'bill', receivedAt: at(1), from: 'b@power.example', subject: 'bill' }]);
    const errors = [];
    const room = createMailroom({ sources: { main: source }, store: file, startFrom: at(-60), log: false, onError: (e, ctx) => errors.push({ msg: e.message, ...ctx }) });
    room.subscribe({ name: 'bills', match: { subject: 'bill' }, handle: async () => {} });
    const lock = room.store.getMeta('lock');
    room.store.setMeta('lock', { ...lock, token: 'another-process' });
    const r = await room.tick();
    await room.tick();
    assert.equal(r.closed, true);
    assert.equal(room.catalog().length, 0, 'nothing was written');
    assert.equal(errors.filter((e) => e.stage === 'lock').length, 1, 'said once');
    assert.match(errors.find((e) => e.stage === 'lock').msg, /another process took this store's lock/);
    await room.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replay leaves an email the triage still holds unsorted, so it is not filed before it is decided', async () => {
  const source = memorySource([{ id: 'trip', receivedAt: at(1), from: 'x@air.example', subject: 'Your trip' }]);
  let down = true;
  const triage = async (mails) => {
    if (down) throw new Error('model down');
    return new Map(mails.map((m) => [m.id, ['travel']]));
  };
  const { room } = room0({ sources: { main: source }, triage });
  room.subscribe({ name: 'ledger', match: { subject: 'trip' }, file: { folder: 'Ledger' }, handle: async () => {} });
  room.subscribe({ name: 'travel', interest: 'trips', file: { folder: 'Travel' }, handle: async () => {} });
  await room.tick();
  await room.drain();
  await room.replay('ledger', { since: at(-60) });
  await room.tick();
  await room.drain();
  assert.equal(source.mails.get('trip').folder, 'Inbox', 'not filed while held');
  down = false;
  await room.tick();
  await room.drain();
  await room.tick();
  await room.drain();
  assert.equal(source.mails.get('trip').folder, 'Ledger', 'filed once the triage decided');
  assert.deepEqual(room.catalog()[0].deliveries.map((d) => `${d.subscriber}:${d.status}`).sort(), ['ledger:done', 'travel:done']);
  await room.close();
});

test('replay says how far it got when it stops at its limit', async () => {
  const source = memorySource([1, 2, 3].map((i) => ({ id: `m${i}`, receivedAt: at(i), from: 'b@bank.example', subject: `bill ${i}` })));
  const { room, errors } = room0({ sources: { main: source } });
  room.subscribe({ name: 'bills', match: { subject: 'bill' }, handle: async () => {} });
  const r = await room.replay('bills', { since: at(0), limit: 2 });
  assert.equal(r.truncated, true);
  assert.equal(r.through, at(2));
  assert.match(errors.find((e) => e.stage === 'replay').msg, new RegExp(`run it again with since: '${at(2)}'`));
  await room.close();
});

test('mailboxes: a subscriber takes email only from the mailboxes it names, by rule and by triage', async () => {
  const mk = () => memorySource([{ id: 'x', receivedAt: at(1), from: 'n@shop.example', subject: 'invoice' }]);
  const a = mk();
  const b = mk();
  const asked = [];
  const triage = async (mails) => { asked.push(...mails.map((m) => m.id)); return new Map(mails.map((m) => [m.id, ['ai-b']])); };
  const { room } = room0({ sources: { a, b }, triage });
  const got = [];
  room.subscribe({ name: 'rule-a', mailboxes: ['a'], match: { subject: 'invoice' }, handle: async (m) => { got.push(`rule-a ${m.id}`); } });
  room.subscribe({ name: 'ai-b', mailboxes: ['b'], interest: 'invoices', handle: async (m) => { got.push(`ai-b ${m.id}`); } });
  await room.tick();
  await room.drain();
  assert.deepEqual(got.sort(), ['ai-b b:x', 'rule-a a:x']);
  assert.deepEqual(asked, ['b:x'], 'the model is not asked about email nobody curious can take');
  assert.throws(() => room.subscribe({ name: 'z', mailboxes: ['c'], match: { subject: 'x' }, handle: async () => {} }), /mailboxes: no mailbox "c"/);
  assert.throws(() => room.subscribe({ name: 'z', mailboxes: [], match: { subject: 'x' }, handle: async () => {} }), /mailboxes must be a list/);
  await room.close();
});

test('file per mailbox: each mailbox gets its own filing, and only the folders and labels it needs are checked', async () => {
  const resolved = [];
  const withChecks = (name) => {
    const s = memorySource([{ id: 'x', receivedAt: at(1), from: 'b@power.example', subject: 'bill' }]);
    s.resolveFolder = async (f) => { resolved.push(`${name} folder ${f}`); };
    s.resolveCategory = async (c) => { resolved.push(`${name} category ${c}`); if (c === 'Missing') throw new Error(`no label "${c}"`); };
    return s;
  };
  const hotmail = withChecks('hotmail');
  const gmail = withChecks('gmail');
  const { room, errors } = room0({ sources: { hotmail, gmail } });
  room.subscribe({
    name: 'bills', match: { subject: 'bill' },
    file: { hotmail: { folder: 'Bills' }, gmail: { folder: 'Paid', categories: ['Missing'] } },
    handle: async () => {},
  });
  assert.throws(() => room.subscribe({ name: 'z', match: { subject: 'x' }, file: { yahoo: { folder: 'A' } }, handle: async () => {} }), /file: no mailbox "yahoo"/);
  await room.tick();
  await room.drain();
  assert.equal(hotmail.mails.get('x').folder, 'Bills');
  assert.equal(gmail.mails.get('x').folder, 'Paid');
  assert.deepEqual(resolved.sort(), ['gmail category Missing', 'gmail folder Paid', 'hotmail folder Bills']);
  assert.ok(errors.some((e) => e.stage === 'file-check' && e.mailbox === 'gmail' && /no label "Missing"/.test(e.msg)));
  await room.close();
});

test('filing that failed is counted and listed; the catalog searches each word anywhere; empty fields are empty strings', async () => {
  const source = memorySource([
    { id: 'bill', receivedAt: at(1), from: { address: 'billing@power.example' }, subject: 'Your invoice is here' },
    { id: 'ok', receivedAt: at(2), from: 'b@bank.example', subject: 'bill paid' },
  ]);
  source.move = async (id) => { if (id === 'bill') throw new Error('folder gone'); return id; };
  const { room, advance } = room0({ sources: { main: source } });
  room.subscribe({ name: 'bills', match: { subject: ['invoice', 'bill'] }, file: { folder: 'Bills' }, handle: async () => {} });
  await room.tick();
  await room.drain();
  for (let i = 0; i < 3; i++) { advance(HOUR); await room.tick(); await room.drain(); }
  assert.equal(room.status().fileFailed, 1);
  assert.deepEqual(room.catalog({ filing: 'failed' }).map((m) => m.sourceId), ['bill']);
  assert.deepEqual(room.catalog({ filing: 'done' }).map((m) => m.sourceId), ['ok']);
  assert.throws(() => room.catalog({ filing: 'maybe' }), /filing/);
  assert.deepEqual(room.catalog({ text: 'invoice power' }).map((m) => m.sourceId), ['bill'], 'each word, in any field');
  assert.equal(room.catalog({ text: 'invoice bank' }).length, 0);
  const bill = room.catalog({ text: 'invoice' })[0];
  assert.equal(bill.from.name, '');
  assert.equal(typeof bill.preview, 'string');
  await room.close();
});
