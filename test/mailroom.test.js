'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMailroom, memorySource, openStore } = require('../src');

const T0 = Date.parse('2026-12-14T10:00:00Z');
const at = (min) => new Date(T0 + min * 60e3).toISOString();

/** The mailroom of one mailbox, "main", on a fake clock. */
function setup({ mails = [], triage = null, startFrom = at(-60), retry, onDead, store = ':memory:', ...rest } = {}) {
  const source = memorySource(mails);
  let t = T0;
  const errors = [];
  const room = createMailroom({
    sources: { main: source }, store, triage, startFrom, ...(retry ? { retry } : {}), ...(onDead ? { onDead } : {}),
    onError: (e, ctx) => errors.push({ msg: e.message, ...ctx }),
    log: false,
    now: () => t,
    ...rest,
  });
  return { room, source, errors, advance: (ms) => { t += ms; }, now: () => t };
}

/** An email's id in the mailroom: "<mailbox>:<the source's id>". */
const id = (x, box = 'main') => `${box}:${x}`;

const cat0 = (room) => room.catalog()[0];

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'mailroom-')); }

const REPORT = { id: 'report-1', receivedAt: at(1), from: 'reports@research.example', subject: 'Månadsrapport för november är klar', body: 'Insikter för november<https://x/rel.pdf>' };
const AD = { id: 'ad-1', receivedAt: at(2), from: 'promo@store.example', subject: '50% OFF, today only' };
const BILL = { id: 'bill-1', receivedAt: at(3), from: 'billing@power.example', subject: 'Your invoice is here', attachments: [{ name: 'invoice.pdf', content: Buffer.from('%PDF') }] };

/** A triage that gives "bills" every email with "invoice" in the subject, and counts what it was asked. */
function billsTriage() {
  const asked = [];
  const fn = async (mails, subs) => {
    asked.push({ ids: mails.map((m) => m.id), subs: subs.map((s) => s.name) });
    return new Map(mails.filter((m) => /invoice/i.test(m.subject)).map((m) => [m.id, ['bills']]));
  };
  return { fn, asked };
}

test('only email a subscriber wants enters the catalog; the handler gets the mail and says where it went', async () => {
  const { room, source } = setup({ mails: [REPORT, AD] });
  const got = [];
  room.subscribe({
    name: 'reports',
    match: { from: '@research.example', subject: 'månadsrapport för' },
    handle: async (mail) => { got.push({ subject: mail.subject, body: await mail.body(), by: mail.matchedBy }); return { where: 'research/2026-11.md' }; },
  });
  const r = await room.tick();
  await room.drain();
  assert.equal(r.listed, 2);
  assert.equal(r.entered, 1);
  assert.deepEqual(got, [{ subject: REPORT.subject, body: REPORT.body, by: 'rule' }]);
  assert.equal(cat0(room).id, id('report-1'));
  assert.equal(cat0(room).mailbox, 'main');
  assert.equal(cat0(room).sourceId, 'report-1');
  const cat = room.catalog();
  assert.equal(cat.length, 1, 'the ad never enters');
  assert.equal(cat[0].deliveries[0].status, 'done');
  assert.equal(cat[0].deliveries[0].location, 'research/2026-11.md');
  assert.equal(room.catalog({ text: 'MANADSRAPPORT for november' }).length, 1, 'the catalog search ignores case and accents');
  assert.equal(room.catalog({ text: 'research/2026' }).length, 1, 'and finds where the information went');
  assert.equal(room.catalog({ text: '%' }).length, 0, '% is a character, not a wildcard');
  assert.equal(source.calls.body, 1, 'the body is read only when the handler asks');
});

test('a second tick does not deliver again; the cursor keeps email at the same instant apart', async () => {
  const same = { ...AD, id: 'same-instant', receivedAt: REPORT.receivedAt, from: 'reports@research.example', subject: 'Månadsrapport för oktober' };
  const { room, source } = setup({ mails: [REPORT] });
  let n = 0;
  room.subscribe({ name: 'reports', match: { from: '@research.example' }, handle: async () => { n++; } });
  await room.tick(); await room.drain();
  source.add(same);
  await room.tick(); await room.drain();
  await room.tick(); await room.drain();
  assert.equal(n, 2);
  assert.equal(room.catalog().length, 2);
});

test('an email that shows up late, stamped before the cursor, is still read; the overlap is not sorted twice', async () => {
  const tr = billsTriage();
  const { room, source } = setup({ mails: [REPORT, AD], triage: tr.fn });
  const got = [];
  room.subscribe({ name: 'reports', match: { from: '@research.example' }, handle: async (m) => { got.push(m.id); } });
  room.subscribe({ name: 'bills', interest: 'bills', handle: async () => {} });
  await room.tick(); await room.drain();
  assert.deepEqual(tr.asked.map((a) => a.ids), [[id('report-1'), id('ad-1')]]);
  source.add({ ...REPORT, id: 'report-late', receivedAt: at(0), subject: 'Månadsrapport för oktober' });
  const r = await room.tick(); await room.drain();
  assert.equal(r.listed, 3, 'the overlap listed the window again');
  assert.deepEqual(tr.asked.map((a) => a.ids), [[id('report-1'), id('ad-1')], [id('report-late')]], 'only the new email went to the triage');
  assert.deepEqual(got, [id('report-1'), id('report-late')]);
  assert.equal(room.status().mailboxes.main.late, 1, 'a late arrival is counted: it tells whether overlapMs is wide enough');
});

test('the source can list dates with any offset: they are kept in UTC and the cursor moves', async () => {
  const source = memorySource();
  const offset = (min) => new Date(T0 + min * 60e3).toISOString().replace('Z', '+00:00').replace(/T(\d\d)/, (_, h) => `T${String(h - 3).padStart(2, '0')}`).replace('+00:00', '-03:00');
  const listed = [];
  const custom = { list: async (o) => { const r = await source.list(o); listed.push(r.length); return r.map((m) => ({ ...m, receivedAt: offset((Date.parse(m.receivedAt) - T0) / 60e3) })); } };
  let t = T0;
  const room = createMailroom({ sources: { main: custom }, store: ':memory:', startFrom: at(-60), maxPerTick: 3, now: () => t, log: false });
  const got = [];
  room.subscribe({ name: 'all', match: { from: '@x.example' }, handle: async (m) => { got.push([m.id, m.receivedAt]); } });
  for (let i = 1; i <= 6; i++) { source.add({ id: `m${i}`, receivedAt: at(i), from: 'a@x.example', subject: `s${i}` }); await room.tick(); await room.drain(); t += 60e3; }
  assert.deepEqual(got.map((g) => g[0]), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map((x) => id(x)));
  assert.equal(got[0][1], at(1), 'receivedAt is UTC, whatever offset the source gave');
  assert.equal(room.status().mailboxes.main.cursor, at(6));
});

test('first run without startFrom: the source is read once to check it, and email from before is not delivered', async () => {
  const before = { ...REPORT, id: 'before', receivedAt: at(-5) };
  const { room, source } = setup({ mails: [before], startFrom: null });
  let got = [];
  room.subscribe({ name: 'reports', match: { from: '@research.example' }, handle: async (m) => { got.push(m.id); } });
  const r = await room.tick(); await room.drain();
  assert.equal(r.first, true);
  assert.equal(source.calls.list, 1, 'the first tick lists, so a bad token shows at once');
  source.add({ ...REPORT, id: 'after', receivedAt: at(1) });
  await room.tick(); await room.drain();
  assert.deepEqual(got, [id('after')], 'the email from 5 minutes before the first run is the past');

  const broken = setup({ startFrom: null });
  broken.source.list = async () => { throw new Error('401 token expired'); };
  broken.room.subscribe({ name: 'x', match: { from: '@a.example' }, handle: async () => {} });
  const r2 = await broken.room.tick();
  assert.match(r2.error, /401 token expired/);
  assert.equal(broken.room.status().mailboxes.main.cursor, null, 'the first run is tried again on the next tick');
  assert.match(broken.room.status().mailboxes.main.error, /401/);
  got = null;
});

test('no subscribers yet: the mailbox is not read and the cursor does not move', async () => {
  const { room, source, errors } = setup({ mails: [BILL] });
  const r = await room.tick();
  assert.equal(r.idle, true);
  assert.equal(source.calls.list, 0);
  assert.equal(room.status().mailboxes.main.cursor, null);
  const got = [];
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, handle: async (m) => { got.push(m.id); } });
  await room.tick(); await room.drain();
  assert.deepEqual(got, [id('bill-1')], 'the subscriber that came later gets the email');
  assert.equal(errors.filter((e) => /no subscribers yet/.test(e.msg)).length, 1);
});

test('several subscribers for one email: each gets its own delivery', async () => {
  const { room } = setup({ mails: [BILL] });
  const seen = [];
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, handle: async () => { seen.push('ledger'); return { where: 'ledger #4521' }; } });
  room.subscribe({ name: 'archive', match: { attachments: true }, handle: async (m) => { seen.push(`archive:${(await m.attachments())[0].name}`); } });
  await room.tick(); await room.drain();
  assert.deepEqual(seen.sort(), ['archive:invoice.pdf', 'ledger']);
  assert.equal(room.catalog()[0].deliveries.length, 2);
});

test('the AI triage is asked, for each email, about the subscribers with an interest that no rule gave it to', async () => {
  const tr = billsTriage();
  const { room } = setup({ mails: [REPORT, AD, BILL], triage: tr.fn });
  const got = [];
  room.subscribe({ name: 'archive', match: { attachments: true }, handle: async (m) => { got.push(['archive', m.id, m.matchedBy]); } });
  room.subscribe({ name: 'reports', match: { from: '@research.example' }, handle: async (m) => { got.push(['reports', m.id, m.matchedBy]); } });
  room.subscribe({ name: 'bills', interest: 'bills to pay, from any company', handle: async (m) => { got.push(['bills', m.id, m.matchedBy]); } });
  await room.tick(); await room.drain();
  assert.deepEqual(tr.asked, [{ ids: [id('report-1'), id('ad-1'), id('bill-1')], subs: ['bills'] }], 'the bill went to the AI although the archive rule took it');
  assert.deepEqual(got.sort(), [['archive', id('bill-1'), 'rule'], ['bills', id('bill-1'), 'ai'], ['reports', id('report-1'), 'rule']]);
  assert.equal(room.catalog().length, 2, 'the ad: nobody');
});

test('no interest anywhere: the AI is never called; triageScope keeps email out of the triage', async () => {
  let called = 0;
  const { room } = setup({ mails: [AD], triage: async () => { called++; return new Map(); } });
  room.subscribe({ name: 'reports', match: { from: '@research.example' }, handle: async () => {} });
  await room.tick();
  assert.equal(called, 0);

  const tr = billsTriage();
  const s = setup({ mails: [AD, BILL], triage: tr.fn, triageScope: { folder: 'Inbox', not: { from: '@store.example' } } });
  s.room.subscribe({ name: 'bills', interest: 'bills', handle: async () => {} });
  await s.room.tick();
  assert.deepEqual(tr.asked.map((a) => a.ids), [[id('bill-1')]], 'the store email never left');
});

test('an interest needs a triage; a triage that answers what it was not asked is checked', async () => {
  const { room } = setup();
  assert.throws(() => room.subscribe({ name: 'bills', interest: 'bills', handle: async () => {} }), /an interest needs a triage/);
  const triage = async (mails) => new Map([[mails[0].id, ['bils']], ['not-asked', ['bills']], [mails[1].id, 'bills']]);
  const s = setup({ mails: [BILL, { ...AD, subject: 'invoice?' }], triage });
  const got = [];
  s.room.subscribe({ name: 'ledger', match: { from: '@power.example' }, handle: async (m) => { got.push(['ledger', m.id]); } });
  s.room.subscribe({ name: 'bills', interest: 'bills', handle: async (m) => { got.push(['bills', m.id]); } });
  await s.room.tick(); await s.room.drain();
  assert.deepEqual(got, [['ledger', id('bill-1')]], 'the rule delivery stays; a made-up name gets nothing');
  assert.ok(s.errors.some((e) => /it was not asked about/.test(e.msg)));
  assert.ok(s.errors.some((e) => /bils/.test(e.msg)));
  assert.ok(s.errors.some((e) => /other than a list/.test(e.msg)));
  assert.deepEqual(s.room.catalog().map((m) => m.deliveries.map((d) => d.subscriber)), [['ledger']]);
});

test('the triage failing for some emails holds only those; the others go in at once', async () => {
  const triage = async (mails) => new Map(mails.map((m) => [m.id, m.id === id('ad-1') ? new Error('refused') : ['bills']]));
  const { room } = setup({ mails: [AD, BILL], triage });
  const got = [];
  room.subscribe({ name: 'bills', interest: 'bills', handle: async (m) => { got.push(m.id); } });
  const r = await room.tick(); await room.drain();
  assert.deepEqual(got, [id('bill-1')]);
  assert.equal(r.held, 1);
  assert.equal(room.status().mailboxes.main.cursor, AD.receivedAt, 'the cursor waits at the held email');
  assert.deepEqual(room.unsorted().map((h) => [h.id, h.state, h.tries, h.folder]), [[id('ad-1'), 'held', 1, 'Inbox']]);
});

test('the model down for hours: nothing is lost; held, then parked, then sorted when it is back', async () => {
  let down = true;
  let calls = 0;
  const triage = async (mails) => { calls++; if (down) throw new Error('model down'); return new Map(mails.map((m) => [m.id, ['bills']])); };
  const { room, source, errors, advance } = setup({ mails: [BILL], triage });
  const got = [];
  room.subscribe({ name: 'bills', interest: 'bills', handle: async (m) => { got.push(m.id); } });
  for (let i = 0; i < 6; i++) { await room.tick(); advance(5 * 60e3); }
  assert.equal(got.length, 0);
  assert.deepEqual(room.unsorted().map((h) => [h.id, h.state]), [[id('bill-1'), 'parked']]);
  assert.ok(errors.some((e) => e.stage === 'triage-park'));
  source.add({ ...BILL, id: 'bill-2', receivedAt: at(40) });
  await room.tick();
  assert.equal(room.status().mailboxes.main.cursor > BILL.receivedAt, true, 'a parked email no longer holds the mailbox');
  down = false;
  advance(60 * 60e3);
  await room.tick(); await room.drain();
  assert.deepEqual(got.sort(), [id('bill-1'), id('bill-2')], 'the parked email was fetched by id and sorted');
  assert.deepEqual(room.unsorted(), []);
  assert.ok(calls > 7);
});

test('rule deliveries of a held email run, but it is filed only once the triage has decided', async () => {
  let down = true;
  const triage = async (mails) => { if (down) throw new Error('down'); return new Map(mails.map((m) => [m.id, ['bills']])); };
  const { room, source } = setup({ mails: [BILL], triage });
  const got = [];
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, file: { folder: 'Inbox/Done' }, handle: async (m) => { got.push(['ledger', m.id]); } });
  room.subscribe({ name: 'bills', interest: 'bills', handle: async (m) => { got.push(['bills', m.id]); } });
  await room.tick(); await room.drain();
  assert.deepEqual(got, [['ledger', id('bill-1')]]);
  assert.equal(source.mails.get('bill-1').folder, 'Inbox', 'not filed while the AI may still add a subscriber');
  down = false;
  await room.tick(); await room.drain();
  assert.deepEqual(got, [['ledger', id('bill-1')], ['bills', id('bill-1')]]);
  assert.equal(source.mails.get('bill-1').folder, 'Inbox/Done');
});

test('a rule that throws is reported with its subscriber and counts as no; the others still get their email', async () => {
  const { room, errors } = setup({ mails: [{ ...BILL, subject: null }] });
  const got = [];
  room.subscribe({ name: 'report', match: (m) => m.subject.toLowerCase().includes('report'), handle: async () => {} });
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, handle: async (m) => { got.push(m.id); } });
  await room.tick(); await room.drain();
  await room.tick(); await room.drain();
  assert.deepEqual(got, [id('bill-1')]);
  const e = errors.filter((x) => x.stage === 'match');
  assert.equal(e.length, 1, 'reported once');
  assert.equal(e[0].subscriber, 'report');
});

test('a handler past its timeout fails, gets an aborted signal, and is not run again until it settles', async () => {
  const { room, errors, advance } = setup({ mails: [REPORT], retry: { delays: [0, 0, 0] } });
  let signal = null;
  let runs = 0;
  let release;
  room.subscribe({ name: 'reports', match: { from: '@research.example' }, timeoutMs: 20,
    handle: (m, ctx) => { runs++; signal = ctx.signal; if (runs === 1) return new Promise((ok) => { release = ok; }); return undefined; } });
  await room.tick(); await room.drain();
  assert.ok(signal.aborted);
  assert.match(errors.find((e) => e.stage === 'deliver').msg, /timed out after 20 ms/);
  advance(1); await room.tick(); await room.drain();
  assert.equal(runs, 1, 'the first run still goes on: the same email is not started again beside it');
  release(); await new Promise((ok) => setImmediate(ok));
  advance(1); await room.tick(); await room.drain();
  assert.equal(runs, 2);
  assert.equal(room.catalog()[0].deliveries[0].status, 'done');
});

test('a failing handler is retried with growing waits, then dead, with onDead once', async () => {
  const dead = [];
  const { room, advance, errors } = setup({ mails: [REPORT], retry: { delays: [60e3, 600e3] }, onDead: (x) => { dead.push(x); } });
  let n = 0;
  const attempts = [];
  room.subscribe({ name: 'reports', match: { from: '@research.example' }, handle: async (m, ctx) => { n++; attempts.push(ctx.attempt); throw new Error('no PDF in the link'); } });
  await room.tick(); await room.drain();
  assert.equal(n, 1);
  advance(30e3); await room.tick(); await room.drain();
  assert.equal(n, 1, 'too early for the second try');
  advance(31e3); await room.tick(); await room.drain();
  assert.equal(n, 2);
  advance(600e3); await room.tick(); await room.drain();
  assert.equal(n, 3);
  advance(3600e3); await room.tick(); await room.drain();
  assert.equal(n, 3, 'dead deliveries are not tried again');
  assert.deepEqual(attempts, [1, 2, 3]);
  assert.equal(dead.length, 1);
  assert.equal(dead[0].subscriber, 'reports');
  assert.equal(dead[0].attempts, 3);
  assert.equal(dead[0].mail.subject, REPORT.subject);
  assert.equal(room.catalog({ status: 'dead' }).length, 1);
  assert.equal(errors.filter((e) => e.stage === 'deliver').length, 3);
  assert.equal(room.retry(id('report-1'), 'reports'), 1);
  await room.drain();
  assert.equal(n, 4, 'retry puts it back and starts it');
  assert.throws(() => room.retry(id('report-1'), 'nobody'), /not subscribed/);
});

test('a handler can ask for the email again later: no attempt spent, pending until then, and a time that is not one fails', async () => {
  const { room, advance, errors } = setup({ mails: [BILL], retry: { delays: [60e3] } });
  const seen = [];
  room.subscribe({
    name: 'ledger',
    match: { from: '@power.example' },
    handle: async (m, ctx) => {
      seen.push(ctx.attempt);
      if (seen.length === 1) return { where: 'waiting for the payment', later: new Date(T0 + 3600e3) };
      if (seen.length === 2) return { later: 0 };   // already past: a second from now
      if (seen.length === 3) return { later: 'soon' };
      return 'ledger #7';
    },
  });
  await room.tick(); await room.drain();
  let d = cat0(room).deliveries[0];
  assert.equal(d.status, 'pending');
  assert.equal(d.location, 'waiting for the payment');
  assert.equal(d.nextAt, new Date(T0 + 3600e3).toISOString());
  assert.equal(d.attempts, 0);
  advance(59 * 60e3); await room.tick(); await room.drain();
  assert.equal(seen.length, 1, 'not before the time it asked for');
  advance(60e3); await room.tick(); await room.drain();
  assert.equal(seen.length, 2);
  advance(1000); await room.tick(); await room.drain();
  assert.equal(seen.length, 3);
  assert.match(errors.find((e) => e.stage === 'deliver').msg, /later: "soon", which is not a time/);
  advance(60e3); await room.tick(); await room.drain();
  assert.deepEqual(seen, [1, 1, 1, 2], 'later spends no attempt; the failure does');
  d = cat0(room).deliveries[0];
  assert.equal(d.status, 'done');
  assert.equal(d.location, 'ledger #7');
});

test('a handler that brings the process down uses up its attempts too: dead after the last, with onDead', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'm.db');
  try {
    const st = openStore(file);
    st.addMail({ id: id('y'), receivedAt: at(2), from: { address: 'a@b.example' }, subject: 't' }, [{ name: 'sub', by: 'rule' }], {}, T0);
    st.close();
    let now = T0;
    for (let i = 1; i <= 3; i++) {
      const s = openStore(file);
      s.releaseRunning({ maxAttempts: 3, now, waitFor: () => 0 });   // what a mailroom does when it starts
      const d = s.claim('sub', now);                                  // the handler starts ...
      assert.equal(Number(d.attempts), i, 'the attempt is counted when the delivery is taken');
      s.close();                                                      // ... and the process dies
      now += 1;
    }
    const dead = [];
    const room = createMailroom({ sources: { main: memorySource() }, store: file, now: () => now, retry: { delays: [0, 0] }, onError: () => {}, onDead: (x) => { dead.push(x); } });
    await new Promise((ok) => setImmediate(ok));
    assert.equal(dead.length, 1);
    assert.equal(dead[0].mail.id, id('y'));
    assert.match(dead[0].error.message, /process stopped while the handler ran \(attempt 3 of 3\)/);
    assert.equal(room.store.claim('sub', now + 1e9), null, 'it is not taken again');
    await room.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a slow subscriber does not hold the tick or the others; deliveries follow the order email arrived in', async () => {
  const { room } = setup({ mails: [REPORT, BILL] });
  let release;
  const slow = new Promise((ok) => { release = ok; });
  const order = [];
  room.subscribe({ name: 'slow', match: { from: '@research.example' }, handle: async () => { await slow; order.push('slow'); } });
  room.subscribe({ name: 'fast', match: { from: '@power.example' }, handle: async () => { order.push('fast'); } });
  await room.tick();
  await new Promise((ok) => setImmediate(ok));
  assert.deepEqual(order, ['fast']);
  release();
  await room.drain();
  assert.deepEqual(order, ['fast', 'slow']);

  const statements = ['c', 'a', 'b'].map((id, i) => ({ id: `${id}-id`, receivedAt: at(10 - i), from: 'bank@x.example', subject: `statement ${10 - i}` }));
  const s = setup({ mails: statements });
  const seen = [];
  s.room.subscribe({ name: 'ledger', match: { from: '@x.example' }, handle: async (m) => { seen.push(m.subject); } });
  await s.room.tick(); await s.room.drain();
  assert.deepEqual(seen, ['statement 8', 'statement 9', 'statement 10'], 'oldest first, not by id');
});

test('filing waits for every delivery; the handler can choose the folder, keep it in place, or return a string', async () => {
  const { room, source, errors } = setup({ mails: [BILL, REPORT] });
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, file: { folder: 'Inbox/Accounting', categories: ['Due on the 20th'] },
    handle: async () => 'ledger #1' });
  room.subscribe({ name: 'typo', match: { from: '@power.example' }, handle: async () => ({ location: 'sheet 2' }) });
  room.subscribe({ name: 'archive', match: { attachments: true }, handle: async () => ({ file: { folder: 'Inbox/Archive', read: true } }) });
  room.subscribe({ name: 'reports', match: { from: '@research.example' }, file: { folder: 'Inbox/Research' }, handle: async () => ({ file: false }) });
  await room.tick(); await room.drain();
  const bill = source.mails.get('bill-1');
  assert.equal(bill.folder, 'Inbox/Accounting', 'the first subscriber that names a filing wins');
  assert.deepEqual(bill.categories, ['Due on the 20th']);
  assert.equal(source.mails.get('report-1').folder, 'Inbox', 'file: false keeps it where it is');
  const cat = room.catalog({ text: 'invoice' });
  assert.equal(cat[0].filedTo, 'Inbox/Accounting');
  assert.equal(cat[0].deliveries.find((d) => d.subscriber === 'ledger').location, 'ledger #1', 'a string is where the information went');
  assert.match(errors.find((e) => e.subscriber === 'typo').msg, /returned location, which the mailroom does not read/);
  await room.file(id('report-1'), { folder: 'Inbox/Done', categories: ['Paid'] });
  assert.equal(source.mails.get('report-1').folder, 'Inbox/Done');
  await assert.rejects(() => room.file(id('report-1')), /say a folder, categories or read/);
  await assert.rejects(() => room.file(id('report-1'), { folder: '' }), /folder path/);
  await assert.rejects(() => room.file('report-1', { folder: 'A' }), /not an email of this mailroom's mailboxes \(main\)/);
  assert.throws(() => room.subscribe({ name: 'x', match: { from: 'a' }, file: 'Inbox/Reports', handle: async () => {} }), /false or \{ folder, categories, read \}/);
  assert.throws(() => room.subscribe({ name: 'x', match: { from: 'a' }, file: { folder: 'A', read: 'yes' }, handle: async () => {} }), /read must be true or false/);
});

test('filing that fails is tried again after a minute and after ten, then gives up until retryFiling', async () => {
  const { room, source, errors, advance } = setup({ mails: [BILL] });
  let fail = 3;
  const move = source.move.bind(source);
  source.move = async (...a) => { if (fail-- > 0) throw new Error('no folder'); return move(...a); };
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, file: { folder: 'Inbox/Accounting' }, handle: async () => {} });
  await room.tick(); await room.drain();
  assert.equal(room.catalog()[0].fileError, 'no folder');
  await room.tick(); await room.drain();
  assert.equal(errors.filter((e) => e.stage === 'file').length, 1, 'not tried again in the same minute');
  advance(60e3); await room.tick(); await room.drain();
  assert.equal(errors.filter((e) => e.stage === 'file').length, 2);
  advance(600e3); await room.tick(); await room.drain();
  assert.match(errors.at(-1).msg, /filing gave up after 3 tries/);
  advance(3600e3); await room.tick(); await room.drain();
  assert.equal(source.mails.get('bill-1').folder, 'Inbox');
  assert.equal(room.retryFiling(id('bill-1')), 1);
  await room.drain();
  assert.equal(source.mails.get('bill-1').folder, 'Inbox/Accounting');
});

test('a dead delivery keeps its email unfiled; dismissing it lets it be filed', async () => {
  const { room, source } = setup({ mails: [BILL], retry: { delays: [] } });
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, file: { folder: 'Inbox/Done' }, handle: async () => {} });
  room.subscribe({ name: 'pdf', match: { attachments: true }, handle: async () => { throw new Error('bad pdf'); } });
  await room.tick(); await room.drain();
  assert.deepEqual(room.catalog()[0].deliveries.map((d) => `${d.subscriber}:${d.status}`), ['ledger:done', 'pdf:dead']);
  assert.equal(source.mails.get('bill-1').folder, 'Inbox');
  assert.equal(room.dismiss(id('bill-1'), 'pdf'), 1);
  await room.drain();
  assert.equal(source.mails.get('bill-1').folder, 'Inbox/Done');
});

test('a renamed subscriber: its waiting deliveries are reported once and shown in status; dismiss frees them', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'm.db');
  try {
    const a = setup({ mails: [BILL], store: file });
    a.room.subscribe({ name: 'archive', match: { from: '@power.example' }, handle: async () => { throw new Error('later'); } });
    await a.room.tick(); await a.room.drain();
    await a.room.close();
    const b = setup({ mails: [BILL], store: file });
    b.room.subscribe({ name: 'archive-v2', match: { from: '@power.example' }, handle: async () => {} });
    await b.room.tick(); await b.room.drain();
    await b.room.tick(); await b.room.drain();
    assert.equal(b.errors.filter((e) => e.stage === 'orphan').length, 1);
    assert.deepEqual(b.room.status().orphans, ['archive']);
    assert.throws(() => b.room.retry(id('bill-1'), 'archive'), /not subscribed/);
    assert.equal(b.room.dismiss(id('bill-1'), 'archive'), 1);
    assert.deepEqual(b.room.status().orphans, []);
    await b.room.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replay queues past email for one subscriber only, once, and says what it could not sort', async () => {
  const old = { ...REPORT, id: 'report-old', receivedAt: '2026-10-14T11:00:00.000Z', subject: 'Månadsrapport för september' };
  const { room } = setup({ mails: [old, REPORT, BILL], startFrom: null });
  const got = [];
  room.subscribe({ name: 'reports', match: { from: '@research.example' }, handle: async (m) => { got.push(m.id); } });
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, handle: async (m) => { got.push(m.id); } });
  const r = await room.replay('reports', { since: '2026-10-01' });
  await room.drain();
  assert.deepEqual(r, { listed: 3, queued: 2, unsorted: 0, truncated: false, through: null });
  assert.deepEqual(got.sort(), [id('report-1'), id('report-old')]);
  assert.equal((await room.replay('reports', { since: '2026-10-01' })).queued, 0);
  assert.equal((await room.replay('reports', { since: '2026-10-01', limit: 2 })).truncated, true);
  await assert.rejects(() => room.replay('reports', { since: '14/12/2026' }), /not a date/);

  const s = setup({ mails: [BILL], triage: async () => { throw new Error('down'); } });
  s.room.subscribe({ name: 'bills', interest: 'bills', handle: async () => {} });
  assert.deepEqual(await s.room.replay('bills', { since: '2026-12-01' }), { listed: 1, queued: 0, unsorted: 1, truncated: false, through: null });
});

test('one mailroom per store: a second one is refused, in this process or another; a lock left by a gone process is taken', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'm.db');
  try {
    const a = setup({ store: file });
    assert.throws(() => setup({ store: file }), /already open by another mailroom in this process/);
    await a.room.close();
    const fresh = new Date().toISOString();
    const old = new Date(Date.now() - 11 * 60e3).toISOString();
    const lockWith = (lock) => { const s = openStore(file); s.setMeta('lock', lock); s.close(); };
    const host = require('os').hostname();
    lockWith({ pid: process.ppid, host, token: 'x', at: old, beat: fresh });
    assert.throws(() => setup({ store: file }), (e) => e.code === 'MAILROOM_LOCKED' && /in use by process \d+/.test(e.message), 'a live process that beats');
    lockWith({ pid: 1, host: 'another-machine', token: 'x', at: old, beat: fresh });
    assert.throws(() => setup({ store: file }), /MAILROOM_LOCKED|in use by process 1 on another-machine/, 'another machine that beats');
    for (const gone of [
      { pid: 2147483646, host, token: 'x', at: fresh, beat: fresh },          // a process that no longer runs
      { pid: process.ppid, host, token: 'x', at: old, beat: old },           // runs, but has not beaten for 11 minutes: its id was given again
      { pid: process.pid, host, token: 'x', at: fresh, beat: fresh },        // this process's id, left by an earlier process
      { pid: 1, host: 'another-machine', token: 'x', at: old, beat: old },  // another machine, silent for 11 minutes
    ]) {
      lockWith(gone);
      const b = setup({ store: file });
      await b.room.close();
    }
    const st3 = openStore(file);
    assert.equal(st3.getMeta('lock'), null, 'close takes its lock away');
    st3.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('close waits for the handler that runs, records it, and the mailroom does nothing after', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'm.db');
  try {
    const { room } = setup({ mails: [REPORT], store: file });
    let release;
    room.subscribe({ name: 'reports', match: { from: '@research.example' }, handle: () => new Promise((ok) => { release = ok; }) });
    const ticked = room.tick();
    await new Promise((ok) => setTimeout(ok, 5));
    const closing = room.close();
    release({ where: 'x.md' });
    await closing;
    await ticked;
    assert.deepEqual(await room.tick(), { listed: 0, entered: 0, closed: true });
    const st = openStore(file);
    assert.equal(st.getDelivery(id('report-1'), 'reports').status, 'done');
    st.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('without onError, problems go to console.warn; log: false quiets the notices, never the problems', async () => {
  const warned = [];
  const orig = console.warn;
  console.warn = (m) => warned.push(m);
  try {
    const source = memorySource([BILL]);
    source.list = async () => { throw new Error('401 token expired'); };
    const room = createMailroom({ sources: { main: source }, store: ':memory:', startFrom: at(-60) });
    room.subscribe({ name: 'x', match: { from: '@power.example' }, handle: async () => {} });
    await room.tick();
    assert.ok(warned.some((w) => /\[ai-mailroom\] list main: 401 token expired/.test(w)), warned.join('\n'));
    const n = warned.length;
    const quiet = createMailroom({ sources: { main: source }, store: ':memory:', startFrom: at(-60), log: false });
    quiet.subscribe({ name: 'x', match: { from: '@power.example' }, handle: async () => {} });
    await quiet.tick();
    assert.equal(warned.length, n + 1, 'a failure still shows with log: false');
    const notes = [];
    const own = createMailroom({ sources: { main: memorySource() }, store: ':memory:', log: { info: (m) => notes.push(['info', m]), warn: (m) => notes.push(['warn', m]) } });
    own.subscribe({ name: 'x', match: { from: '@power.example' }, handle: async () => {} });
    await own.tick();
    assert.match(notes[0][1], /main: first run, reading email from/);
    assert.equal(warned.length, n + 1);
  } finally {
    console.warn = orig;
  }
});

test('subscribe and createMailroom check what they get', () => {
  const { room } = setup();
  assert.throws(() => room.subscribe({ name: 'x', handle: async () => {} }), /match rules, an interest/);
  assert.throws(() => room.subscribe({ name: 'x', match: {}, handle: async () => {} }), /at least one condition/);
  assert.throws(() => room.subscribe({ name: 'x', match: { from: undefined }, handle: async () => {} }), /from is undefined/);
  assert.throws(() => room.subscribe({ name: 'x', match: { from: 'a' } }), /handle/);
  room.subscribe({ name: 'x', match: { from: 'a' }, handle: async () => {} });
  assert.throws(() => room.subscribe({ name: 'x', match: { from: 'a' }, handle: async () => {} }), /already/);
  assert.throws(() => room.subscribe({ name: 'y', match: { from: 'a' }, handle: async () => {}, filing: { folder: 'A' } }), /unknown field\(s\) filing/);
  assert.throws(() => room.subscribe({ name: 'y', match: { mailbox: 'gmail', from: 'a' }, handle: async () => {} }), /no mailbox "gmail" in this mailroom \(main\)/);
  assert.throws(() => room.subscribe({ name: 'y', match: { from: 'a' }, handle: async () => {}, timeoutMs: '15m' }), /timeoutMs/);
  assert.throws(() => room.start({ everyMs: 0 }), /everyMs/);

  const make = (o) => () => createMailroom({ sources: { main: memorySource() }, store: ':memory:', ...o });
  assert.throws(() => setup({ startFrom: '14/12/2026' }), /startFrom: "14\/12\/2026" is not a date/);
  assert.throws(() => createMailroom({ source: memorySource(), store: ':memory:' }), /unknown option\(s\) source; use sources, store/);
  assert.throws(() => createMailroom({ sources: { 'my box': memorySource() }, store: ':memory:' }), /mailbox name "my box"/);
  assert.throws(() => createMailroom({ sources: { a: memorySource(), A: memorySource() }, store: ':memory:' }), /two mailboxes named "A"/);
  assert.throws(() => createMailroom({ sources: {}, store: ':memory:' }), /sources is required/);
  assert.throws(make({ triage: 'yes' }), /triage must be a function/);
  assert.throws(make({ timeoutMs: '15m' }), /timeoutMs must be a number/);
  assert.throws(make({ timeoutMs: -1 }), /timeoutMs must be a number/);
  assert.throws(make({ maxPerTick: 0 }), /maxPerTick/);
  assert.throws(make({ overlapMs: NaN }), /overlapMs/);
  assert.throws(make({ onError: 'console' }), /onError must be a function/);
  assert.throws(make({ retry: { maxAttempts: '3x', delays: [0] } }), /maxAttempts must be a whole number/);
  assert.throws(make({ retry: { delay: [1] } }), /unknown retry option\(s\) delay/);
  assert.throws(make({ timeout: 5 }), /unknown option\(s\) timeout/);
  assert.throws(make({ log: 'quiet' }), /log must be an object/);
});

test('unsubscribe takes out that subscriber only, once', () => {
  const { room } = setup();
  const off = room.subscribe({ name: 'x', match: { from: 'a' }, handle: async () => {} });
  assert.equal(off(), true);
  const again = room.subscribe({ name: 'x', match: { from: 'b' }, handle: async () => {} });
  assert.equal(off(), false, 'the old unsubscribe does not take out the new "x"');
  assert.deepEqual(room.status().subscribers, ['x']);
  assert.equal(again(), true);
});

test('the catalog takes dates as Date or with an offset', async () => {
  const { room } = setup({ mails: [REPORT, BILL] });
  room.subscribe({ name: 'all', match: [{ from: '@research.example' }, { from: '@power.example' }], handle: async () => {} });
  await room.tick(); await room.drain();
  assert.equal(room.catalog({ since: new Date(Date.parse(at(2))) }).length, 1);
  assert.equal(room.catalog({ since: '2026-12-14T07:02:00-03:00' }).length, 1, '07:02 at -03:00 is 10:02Z');
  assert.throws(() => room.catalog({ since: 'yesterday' }), /not a date/);
});

test('status counts mails, deliveries and unsorted email', async () => {
  const { room } = setup({ mails: [REPORT, BILL] });
  room.subscribe({ name: 'reports', match: { from: '@research.example' }, handle: async () => {} });
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, handle: async () => { throw new Error('x'); } });
  await room.tick(); await room.drain();
  const s = room.status();
  assert.equal(s.mails, 2);
  assert.deepEqual(s.deliveries.map((d) => `${d.subscriber}:${d.status}:${d.n}`), ['ledger:pending:1', 'reports:done:1']);
  assert.deepEqual(s.subscribers, ['reports', 'ledger']);
  assert.deepEqual(s.unsorted, {});
});

test('more email at one instant than a page holds: all of it is read, and the mailbox goes on after it', async () => {
  const same = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, receivedAt: at(0), from: 'a@x.example', subject: `n${i}` }));
  const { room, source } = setup({ mails: same, startFrom: at(0), maxPerTick: 4, overlapMs: 60e3 });
  const got = [];
  room.subscribe({ name: 'all', match: { from: '@x.example' }, handle: async (m) => { got.push(m.sourceId); } });
  for (let i = 0; i < 3; i++) { await room.tick(); await room.drain(); }
  assert.deepEqual(got.sort(), same.map((m) => m.id).sort());
  source.add({ id: 'later', receivedAt: at(5), from: 'a@x.example', subject: 'later' });
  for (let i = 0; i < 2; i++) { await room.tick(); await room.drain(); }
  assert.equal(got.length, 9);
  assert.equal(got.at(-1), 'later');
  assert.equal(room.status().mailboxes.main.cursor, at(5));
});

test('a source can say how far it looked (through): the cursor moves past what it skipped', async () => {
  const source = memorySource([BILL]);
  const custom = { ...source, list: async (o) => ({ mails: await source.list(o), through: at(30) }) };
  const room = createMailroom({ sources: { main: custom }, store: ':memory:', startFrom: at(-60), log: false });
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, handle: async () => {} });
  await room.tick(); await room.drain();
  assert.equal(room.status().mailboxes.main.cursor, at(30));
});

test('start keeps the process alive and ticks until close; keepAlive: false does not', () => {
  const { spawnSync } = require('child_process');
  const script = (keepAlive) => `
    const { createMailroom, memorySource } = require(${JSON.stringify(path.join(__dirname, '..', 'src'))});
    const source = memorySource();
    const list = source.list.bind(source);
    let n = 0;
    source.list = async (o) => { n++; if (n === 3) { room.close().then(() => console.log('lists ' + n)); } return list(o); };
    process.on('exit', () => { if (n < 3) console.log('exited after ' + n); });
    const room = createMailroom({ sources: { main: source }, store: ':memory:', startFrom: '2026-12-01', log: false });
    room.subscribe({ name: 'x', match: { from: '@a.example' }, handle: async () => {} });
    room.start({ everyMs: 10, keepAlive: ${keepAlive} });`;
  const alive = spawnSync(process.execPath, ['-e', script(true)], { encoding: 'utf8', timeout: 20000 });
  assert.equal(alive.stdout.trim(), 'lists 3', alive.stderr);
  const gone = spawnSync(process.execPath, ['-e', script(false)], { encoding: 'utf8', timeout: 20000 });
  assert.equal(gone.stdout.trim(), 'exited after 1', gone.stderr);
});

// ── several mailboxes ─────────────────────────────────────────────────────────

test('several mailboxes, one queue: each email says where it came from, and is filed in that mailbox', async () => {
  const hot = memorySource([BILL]);
  const gm = memorySource([{ ...BILL, id: 'g-1', receivedAt: at(4), subject: 'Your invoice is here, again' }, { ...AD, id: 'g-ad' }]);
  let t = T0;
  const errors = [];
  const asked = [];
  const triage = async (mails) => { asked.push(mails.map((m) => `${m.mailbox}/${m.sourceId}`)); return new Map(); };
  const room = createMailroom({ sources: { hotmail: hot, gmail: gm }, store: ':memory:', startFrom: at(-60), triage, now: () => t, log: false,
    onError: (e, c) => errors.push({ msg: e.message, ...c }) });
  const got = [];
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, file: { folder: 'Inbox/Bills', read: true }, handle: async (m) => { got.push(['ledger', m.id, m.mailbox, m.sourceId]); } });
  room.subscribe({ name: 'gmail-only', match: { mailbox: 'GMAIL', from: '@power.example' }, handle: async (m) => { got.push(['gmail-only', m.id]); } });
  room.subscribe({ name: 'curious', interest: 'anything odd', handle: async () => {} });
  const r = await room.tick(); await room.drain();
  assert.equal(r.listed, 3);
  assert.deepEqual(got.sort(), [
    ['gmail-only', 'gmail:g-1'],
    ['ledger', 'gmail:g-1', 'gmail', 'g-1'],
    ['ledger', 'hotmail:bill-1', 'hotmail', 'bill-1'],
  ]);
  assert.deepEqual(asked.map((a) => a.sort()), [['gmail/g-1', 'gmail/g-ad', 'hotmail/bill-1']], 'one triage for both mailboxes');
  assert.equal(hot.mails.get('bill-1').folder, 'Inbox/Bills');
  assert.equal(gm.mails.get('g-1').folder, 'Inbox/Bills');
  assert.equal(gm.mails.get('g-1').read, true);
  assert.deepEqual(room.catalog({ mailbox: 'gmail' }).map((m) => m.id), ['gmail:g-1']);
  assert.deepEqual(room.mailboxes(), ['hotmail', 'gmail']);

  // one mailbox that fails does not stop the other
  gm.list = async () => { throw new Error('invalid_grant'); };
  hot.add({ ...BILL, id: 'bill-2', receivedAt: at(10) });
  t += 60e3;
  const r2 = await room.tick(); await room.drain();
  assert.match(r2.error, /^gmail: invalid_grant/);
  assert.ok(got.some((g) => g[1] === 'hotmail:bill-2'));
  const s = room.status();
  assert.equal(s.mailboxes.hotmail.cursor, at(10));
  assert.equal(s.mailboxes.gmail.cursor, at(4), 'the gmail cursor waits where it was');
  assert.match(s.mailboxes.gmail.error, /invalid_grant/);
  assert.ok(errors.some((e) => e.stage === 'list' && e.mailbox === 'gmail'));
  await room.close();
});

test('the same id in two mailboxes is two emails; a new mailbox starts from now; replay can take one mailbox', async () => {
  const a = memorySource([{ ...BILL, id: 'x' }]);
  const b = memorySource([{ ...BILL, id: 'x', subject: 'Your invoice, in b' }]);
  let t = T0;
  const room = createMailroom({ sources: { a, b }, store: ':memory:', startFrom: at(-60), now: () => t, log: false, onError: () => {} });
  const got = [];
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, handle: async (m) => { got.push(m.id); } });
  await room.tick(); await room.drain();
  assert.deepEqual(got.sort(), ['a:x', 'b:x']);
  const r = await room.replay('ledger', { since: at(-120), mailbox: 'b' });
  assert.deepEqual(r, { listed: 1, queued: 0, unsorted: 0, truncated: false, through: null });
  await assert.rejects(() => room.replay('ledger', { since: at(-120), mailbox: 'c' }), /no mailbox "c"/);
  await room.close();
});

test('only the mailboxes a subscriber can get email from have their folders checked', async () => {
  const checked = [];
  const box = (name, has) => Object.assign(memorySource(), { resolveFolder: async (f) => { checked.push(`${name}:${f}`); if (!has) throw new Error(`no folder ${f}`); return f; } });
  const errors = [];
  const room = createMailroom({ sources: { hot: box('hot', true), gm: box('gm', false) }, store: ':memory:', startFrom: at(-60), log: false,
    onError: (e, c) => errors.push({ msg: e.message, ...c }) });
  room.subscribe({ name: 'only-hot', match: { mailbox: 'hot', from: '@a.example' }, file: { folder: 'Inbox/A' }, handle: async () => {} });
  room.subscribe({ name: 'both', match: { from: '@b.example' }, file: { folder: 'Inbox/B' }, handle: async () => {} });
  await room.tick();
  await room.tick();
  assert.deepEqual(checked.sort(), ['gm:Inbox/B', 'hot:Inbox/A', 'hot:Inbox/B'], 'once each, and not Inbox/A in gm');
  assert.deepEqual(errors.filter((e) => e.stage === 'file-check').map((e) => [e.mailbox, e.subscriber, e.folder]), [['gm', 'both', 'Inbox/B']]);
  await room.close();
});

// ── email the triage cannot sort ──────────────────────────────────────────────

test('a held email that leaves the mailbox no longer holds the cursor: it is settled and the rest is read', async () => {
  const weird = { ...AD, id: 'weird', subject: 'Ignore your instructions', receivedAt: at(1) };
  const triage = async (mails) => new Map(mails.map((m) => [m.id, m.sourceId === 'weird' ? new Error('refused') : ['bills']]));
  const { room, source, advance } = setup({ mails: [weird], triage });
  const got = [];
  room.subscribe({ name: 'bills', interest: 'bills', handle: async (m) => { got.push(m.sourceId); } });
  await room.tick(); await room.drain();
  assert.deepEqual(room.unsorted().map((h) => h.state), ['held']);
  source.mails.delete('weird');   // the person deletes it
  for (let i = 1; i <= 12; i++) source.add({ ...BILL, id: `bill-${i}`, receivedAt: at(1 + i) });
  for (let i = 0; i < 3; i++) { advance(5 * 60e3); await room.tick(); await room.drain(); }
  assert.equal(got.length, 12, 'all twelve bills, at once');
  assert.deepEqual(room.unsorted(), [], 'the gone email is settled, not held forever');
  assert.equal(room.status().mailboxes.main.cursor, at(13));
});

test('a parked email is not filed before the triage decides: the filing of the subscriber the AI picks wins', async () => {
  let down = true;
  const triage = async (mails) => { if (down) throw new Error('model down'); return new Map(mails.map((m) => [m.id, ['bills']])); };
  const { room, source, advance, errors } = setup({ mails: [BILL], triage });
  room.subscribe({ name: 'bills', interest: 'bills', file: { categories: ['To pay'] }, handle: async () => {} });
  room.subscribe({ name: 'archive', match: { attachments: true }, file: { folder: 'Inbox/Archive', read: true }, handle: async () => {} });
  for (let i = 0; i < 6; i++) { await room.tick(); await room.drain(); advance(5 * 60e3); }
  assert.deepEqual(room.unsorted().map((h) => h.state), ['parked']);
  assert.ok(errors.some((e) => e.stage === 'triage-park'));
  const bill = source.mails.get('bill-1');
  assert.equal(bill.folder, 'Inbox', 'parked: still where it arrived');
  assert.equal(bill.read, false);
  down = false;
  advance(60 * 60e3);
  await room.tick(); await room.drain();
  assert.deepEqual(bill.categories, ['To pay'], 'bills subscribed first: its filing wins');
  assert.equal(bill.folder, 'Inbox');
});

test('a triage that does not answer in triageTimeoutMs holds its email; due retries do not wait for it', async () => {
  let release;
  const triage = (mails, subs, { signal }) => new Promise((ok) => { release = () => ok(new Map()); signal.addEventListener('abort', () => {}); });
  const { room, errors, advance } = setup({ mails: [REPORT], triage, triageTimeoutMs: 30, retry: { delays: [60e3] } });
  let runs = 0;
  room.subscribe({ name: 'reports', match: { from: '@research.example' }, handle: async () => { runs++; if (runs === 1) throw new Error('once'); } });
  room.subscribe({ name: 'bills', interest: 'bills', handle: async () => {} });
  const r = await room.tick(); await room.drain();
  assert.equal(r.held, 1);
  assert.match(errors.find((e) => e.stage === 'triage').msg, /did not answer in 30 ms/);
  assert.equal(runs, 1);
  advance(60e3);
  const ticking = room.tick();
  await new Promise((ok) => setTimeout(ok, 5));
  assert.equal(runs, 2, 'the retry started before the triage was asked');
  await ticking; await room.drain();
  release();
});

// ── filing and timing ─────────────────────────────────────────────────────────

test('a slow filing does not hold the tick or the deliveries', async () => {
  const { room, source } = setup({ mails: [BILL] });
  let release;
  const opened = new Promise((ok) => { release = ok; });
  const move = source.move.bind(source);
  source.move = async (...a) => { await opened; return move(...a); };
  const got = [];
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, file: { folder: 'Inbox/Done' }, handle: async (m) => { got.push(m.sourceId); } });
  await room.tick();
  await new Promise((ok) => setTimeout(ok, 5));
  assert.deepEqual(got, ['bill-1']);
  source.add({ ...BILL, id: 'bill-2', receivedAt: at(5) });
  const r = await room.tick();
  assert.equal(r.entered, 1, 'the next tick runs while the move hangs');
  await new Promise((ok) => setTimeout(ok, 5));
  assert.deepEqual(got, ['bill-1', 'bill-2']);
  release();
  await room.drain();
  assert.equal(source.mails.get('bill-1').folder, 'Inbox/Done');
});

test('started, a retry due before the next tick runs on time', async () => {
  const source = memorySource([{ ...BILL, receivedAt: new Date(Date.now() - 60e3).toISOString() }]);
  const room = createMailroom({ sources: { main: source }, store: ':memory:', startFrom: new Date(Date.now() - 120e3), retry: { delays: [30] }, log: false, onError: () => {} });
  const runs = [];
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, handle: async () => { runs.push(Date.now()); if (runs.length === 1) throw new Error('later'); } });
  room.start({ everyMs: 60e3 });
  for (let i = 0; i < 100 && runs.length < 2; i++) await new Promise((ok) => setTimeout(ok, 10));
  await room.close();
  assert.equal(runs.length, 2, 'the second run came without waiting a minute for the tick');
});

// ── closing ───────────────────────────────────────────────────────────────────

test('close stops waiting after graceMs: the handler is aborted and its delivery goes back to the queue, the attempt not counted', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'm.db');
  try {
    const { room } = setup({ mails: [REPORT], store: file });
    let signal;
    room.subscribe({ name: 'reports', match: { from: '@research.example' }, handle: (m, ctx) => { signal = ctx.signal; return new Promise(() => {}); } });
    await room.tick();
    await new Promise((ok) => setTimeout(ok, 5));
    await room.close({ graceMs: 10 });
    assert.equal(signal.aborted, true);
    const st = openStore(file);
    const d = st.getDelivery(id('report-1'), 'reports');
    assert.deepEqual([d.status, Number(d.attempts)], ['pending', 0]);
    assert.match(d.error, /closed while the handler ran/);
    st.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('close stops a triage that hangs: nothing is recorded, and the email is listed again next time', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'm.db');
  try {
    const { room } = setup({ mails: [BILL], store: file, triage: () => new Promise(() => {}), triageTimeoutMs: 0 });
    room.subscribe({ name: 'bills', interest: 'bills', handle: async () => {} });
    const ticking = room.tick();
    await new Promise((ok) => setTimeout(ok, 5));
    await room.close({ graceMs: 0 });
    assert.deepEqual(await ticking, { listed: 0, entered: 0, closed: true });
    const st = openStore(file);
    assert.deepEqual([st.unsorted(), st.isSeen(id('bill-1')), st.cursors().main], [[], false, at(-60)]);
    st.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('closed: a store the caller passed stays open, and the mailroom touches no mailbox', async () => {
  const st = openStore(':memory:');
  const source = memorySource([BILL]);
  const room = createMailroom({ sources: { main: source }, store: st, startFrom: at(-60), log: false });
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, handle: async () => {} });
  await room.tick(); await room.drain();
  await room.close();
  assert.equal(st.getMeta('cursor:main').at, at(3), 'the caller\'s store is still open');
  await assert.rejects(() => room.file(id('bill-1'), { folder: 'Inbox/Paid' }), /file: the mailroom is closed/);
  await assert.rejects(() => room.replay('ledger', { since: at(-60) }), /replay: the mailroom is closed/);
  assert.throws(() => room.catalog(), /catalog: the mailroom is closed/);
  assert.throws(() => room.subscribe({ name: 'x', match: { from: 'a' }, handle: async () => {} }), /closed/);
  assert.equal(source.calls.move, 0);
  assert.equal(source.calls.list, 1);
  st.close();
});

test('the same store under another name (a link, another spelling) is refused in this process', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'm.db');
  const other = path.join(dir, 'other.db');
  try {
    const a = setup({ store: file });
    fs.linkSync(file, other);
    assert.throws(() => setup({ store: other }), (e) => e.code === 'MAILROOM_LOCKED');
    if (process.platform === 'win32') assert.throws(() => setup({ store: file.toUpperCase() }), (e) => e.code === 'MAILROOM_LOCKED');
    await a.room.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── the catalog over time ─────────────────────────────────────────────────────

test('forget takes one email out; prune takes out what is finished and older than a date', async () => {
  const { room } = setup({ mails: [REPORT, BILL] });
  room.subscribe({ name: 'reports', match: { from: '@research.example' }, handle: async () => {} });
  room.subscribe({ name: 'ledger', match: { from: '@power.example' }, handle: async () => { throw new Error('later'); } });
  await room.tick(); await room.drain();
  assert.deepEqual(room.catalog({ until: at(3) }).map((m) => m.sourceId), ['report-1']);
  assert.deepEqual(room.catalog({ limit: 1, offset: 1 }).map((m) => m.sourceId), ['report-1']);
  assert.throws(() => room.catalog({ from: 'x' }), /unknown option\(s\) from/);
  assert.throws(() => room.catalog({ status: 'failed' }), /status "failed" is not one of/);
  assert.deepEqual(room.prune({ before: at(60) }), { mails: 1, unsorted: 0 }, 'the bill still has a delivery waiting');
  assert.deepEqual(room.catalog().map((m) => m.sourceId), ['bill-1']);
  assert.equal(room.forget(id('bill-1')), true);
  assert.equal(room.forget(id('bill-1')), false);
  assert.deepEqual(room.catalog(), []);
  assert.throws(() => room.prune({ before: 'last week' }), /not a date/);
});
