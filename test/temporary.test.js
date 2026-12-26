'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMailroom, memorySource } = require('../src');

const T0 = Date.parse('2026-12-14T10:00:00Z');
const DAY = 24 * 60 * 60e3;
const at = (ms) => new Date(T0 + ms).toISOString();
const UNTIL = at(30 * DAY);
const mail = (id, ms, subject = 'Your export is ready') => ({ id, receivedAt: at(ms), from: 'no-reply@photos.example', subject });

function setup({ source = memorySource(), t = T0, store = ':memory:', ...rest } = {}) {
  const clock = { t };
  const errors = [];
  const room = createMailroom({ sources: { main: source }, store, startFrom: at(-DAY), log: false, now: () => clock.t, onError: (e, ctx) => errors.push({ msg: e.message, ...ctx }), ...rest });
  const got = [];
  const over = [];
  const sub = (extra = {}) => ({
    name: 'export', match: { from: '@photos.example' }, until: UNTIL, once: true,
    handle: async (m) => { got.push(m.sourceId); }, onRetire: (r) => { over.push(r); }, ...extra,
  });
  const round = async (ms) => { if (ms !== undefined) clock.t = T0 + ms; await room.tick(); await room.drain(); };
  return { room, source, clock, errors, got, over, sub, round };
}

async function withFile(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailroom-'));
  try { await fn(path.join(dir, 'mail.db')); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('once: retires on the first email done, dismisses the rest and takes nothing more', async () => {
  const x = setup({ source: memorySource([mail('a', 1), mail('b', 2)]) });
  x.room.subscribe(x.sub());
  await x.round(1000);
  assert.deepEqual(x.got, ['a']);
  assert.deepEqual(x.over, [{ name: 'export', reason: 'done', until: UNTIL, at: at(1000) }]);
  assert.deepEqual(x.room.catalog().map((m) => [m.sourceId, m.deliveries[0].status]), [['b', 'dismissed'], ['a', 'done']]);
  assert.deepEqual(x.room.status().subscribers, []);
  assert.deepEqual(x.room.status().retired, x.over);
  assert.deepEqual(x.room.status().orphans, []);
  x.source.add(mail('c', 5000));
  await x.round(DAY);
  assert.deepEqual(x.got, ['a']);
  assert.equal(x.over.length, 1);
});

test('until: without once it takes every email received before it, then expires', async () => {
  const x = setup({ source: memorySource([mail('a', 1), mail('b', 29 * DAY), mail('late', 30 * DAY)]) });
  x.room.subscribe(x.sub({ once: false }));
  await x.round(1000);
  await x.round(30 * DAY);
  assert.deepEqual(x.got, ['a', 'b'], 'the one received at `until` is not taken');
  assert.equal(x.over.length, 0, 'email may still show up late');
  await x.round(30 * DAY + 10 * 60e3);
  assert.deepEqual(x.over.map((r) => r.reason), ['expired']);
  assert.throws(() => x.room.retry('main:a', 'export', { force: true }), /not subscribed/);
});

test('a retired subscriber stays retired after a restart; another until starts it again', () => withFile(async (store) => {
  const source = memorySource([mail('a', 1)]);
  const one = setup({ source, store });
  one.room.subscribe(one.sub());
  await one.round(1000);
  await one.room.close();

  source.add(mail('b', DAY));
  const two = setup({ source, store });
  assert.equal(two.room.subscribe(two.sub({ until: new Date(UNTIL) }))(), false);
  two.room.subscribe({ name: 'other', match: { from: '@none.example' }, handle: async () => {} });
  await two.round(DAY + 1);
  assert.deepEqual([two.got, two.over], [[], []]);
  await two.room.close();

  source.add(mail('c', 2 * DAY));
  const three = setup({ source, store });
  three.room.subscribe(three.sub({ until: at(60 * DAY) }));
  await three.round(2 * DAY + 1);
  assert.deepEqual(three.got, ['c']);
  await three.room.close();
}));

test('the time ran out while the process was off: what came before until is still delivered', () => withFile(async (store) => {
  const source = memorySource();
  const one = setup({ source, store });
  one.room.subscribe(one.sub());
  await one.round(1000);
  await one.room.close();
  source.add(mail('a', 20 * DAY));
  const two = setup({ source, store });
  two.room.subscribe(two.sub());
  await two.round(40 * DAY);
  assert.deepEqual([two.got, two.over.map((r) => r.reason)], [['a'], ['done']]);
  await two.room.close();
}));

test('it does not expire while its mailbox cannot be read, nor while a delivery waits', async () => {
  const source = memorySource();
  const list = source.list;
  const x = setup({ source });
  let ready = false;
  x.room.subscribe(x.sub({ handle: async (m) => { if (!ready) return { later: at(32 * DAY) }; x.got.push(m.sourceId); } }));
  await x.round(1000);
  source.list = async () => { throw new Error('down'); };
  source.add(mail('a', 29 * DAY));
  await x.round(31 * DAY);
  assert.equal(x.over.length, 0);
  source.list = list;
  await x.round(31 * DAY + 1);
  await x.round(31 * DAY + 60e3);
  assert.equal(x.over.length, 0, 'the handler asked for later');
  ready = true;
  await x.round(32 * DAY);
  assert.deepEqual([x.got, x.over.map((r) => r.reason)], [['a'], ['done']]);
});

test('a dead delivery is not a done one: it goes on listening', async () => {
  const x = setup({ source: memorySource([mail('a', 1)]), retry: { delays: [], maxAttempts: 1 } });
  x.room.subscribe(x.sub({ handle: async (m) => { if (m.sourceId === 'a') throw new Error('no'); x.got.push(m.sourceId); } }));
  await x.round(1000);
  assert.equal(x.over.length, 0);
  x.source.add(mail('b', 2000));
  await x.round(3000);
  assert.deepEqual([x.got, x.over.map((r) => r.reason)], [['b'], ['done']]);
});

test('onRetire that fails is reported and called again, also after a restart', () => withFile(async (store) => {
  const source = memorySource([mail('a', 1)]);
  const one = setup({ source, store });
  let calls = 0;
  one.room.subscribe(one.sub({ onRetire: () => { calls++; throw new Error('offline'); } }));
  await one.round(1000);
  assert.ok(calls >= 1);
  assert.ok(one.errors.some((e) => e.stage === 'onRetire' && e.msg === 'offline'));
  assert.throws(() => one.room.retry('main:a', 'export', { force: true }), /has retired/);
  await assert.rejects(one.room.replay('export', { since: at(0) }), /has retired/);
  await one.room.close();

  source.add(mail('b', 2000));
  const two = setup({ source, store });
  two.room.subscribe(two.sub());
  await two.round(3000);
  assert.deepEqual([two.got, two.over.map((r) => r.reason)], [[], ['done']]);
  await two.round(4000);
  assert.equal(two.over.length, 1);
  await two.room.close();
}));

test('one that retires while the triage runs gets nothing from it', async () => {
  let release;
  const gate = new Promise((ok) => { release = ok; });
  let entered;
  const asked = new Promise((ok) => { entered = ok; });
  let n = 0;
  const triage = async (mails) => { if (++n === 2) { entered(); await gate; } return new Map(mails.map((m) => [m.id, ['export']])); };
  const x = setup({ source: memorySource([mail('a', 1)]), triage });
  let finish;
  const held = new Promise((ok) => { finish = ok; });
  x.room.subscribe(x.sub({ match: undefined, interest: 'photo exports', handle: async (m) => { await held; x.got.push(m.sourceId); } }));
  await x.room.tick();
  x.source.add(mail('b', 2000));
  x.clock.t = T0 + 3000;
  const second = x.room.tick();
  await asked;
  finish();
  while (!x.over.length) await new Promise((ok) => { setImmediate(ok); });
  release();
  await second;
  await x.room.drain();
  assert.deepEqual(x.got, ['a']);
  assert.deepEqual(x.room.catalog().map((m) => m.sourceId), ['a']);
  assert.deepEqual(x.room.status().orphans, []);
});

test('until, once and onRetire are checked when it subscribes', () => {
  const { room, sub } = setup();
  assert.throws(() => room.subscribe(sub({ until: 'soon' })), /until: "soon" is not a date/);
  assert.throws(() => room.subscribe(sub({ until: undefined })), /give it until/);
  assert.throws(() => room.subscribe(sub({ once: 1 })), /once must be true or false/);
  assert.throws(() => room.subscribe(sub({ onRetire: 'x' })), /onRetire must be a function/);
});
