'use strict';
// The triage eval (eval/): the labels hold together, the scorer is right, and a recording replays to the
// same answers it recorded. No model is called: the "model" here is a function.

const test = require('node:test');
const assert = require('node:assert/strict');
const { subscribers, emails } = require('../eval/cases');
const { score, baseline, replay } = require('../eval/run');
const { record } = require('../eval/record');

test('the cases: unique ids, labels name real subscribers, most email is wanted by nobody', () => {
  const names = new Set(subscribers.map((s) => s.name));
  assert.equal(new Set(emails.map((e) => e.id)).size, emails.length);
  for (const e of emails) for (const n of e.want) assert.ok(names.has(n), `${e.id} wants ${n}`);
  assert.ok(emails.length >= 50);
  assert.ok(emails.filter((e) => !e.want.length).length >= emails.length / 3);
  for (const e of emails) assert.match(e.from.address, /@[a-z.]+\.example$/, 'only reserved example domains');
});

test('the scorer: the labels score 100%, nothing scores 0 recall, errors are counted', () => {
  const perfect = score(new Map(emails.map((e) => [e.id, e.want])));
  for (const s of Object.values(perfect.subscribers)) assert.deepEqual([s.precision, s.recall], [1, 1]);
  assert.equal(perfect.nobody, 1);
  assert.equal(perfect.exact, 1);
  const none = score(new Map());
  for (const s of Object.values(none.subscribers)) assert.equal(s.recall, 0);
  assert.equal(none.nobody, 1, 'a triage that wants nothing is right about the unwanted email');
  const broken = score(new Map(emails.map((e) => [e.id, new Error('down')])));
  assert.equal(broken.errors, emails.length);
  assert.equal(broken.nobody, 0, 'an error is not "nobody"');
});

test('the rules-only baseline gets most email right, not all', () => {
  const b = score(baseline());
  assert.ok(b.exact > 0.5 && b.exact < 1, 'plain rules get most, not all');
});

test('a recording replays to the answers it recorded, through the real aiTriage', async () => {
  // a stand-in model: gives every email to "ledger" when its preview mentions "due"
  const ask = async (system, prompt) => {
    const items = prompt.split('<emails>')[1].split('</emails>')[0].trim().split('\n').map((l) => JSON.parse(l));
    return JSON.stringify({ emails: items.map((m) => ({ id: m.id, subscribers: /due/i.test(m.preview) ? ['ledger'] : [] })) });
  };
  const rec = await record({ ask, model: 'stand-in', date: '2026-12-14' });
  assert.equal(rec.calls.length, Math.ceil(emails.length / 25));
  const answers = await replay(rec);
  const expected = emails.filter((e) => /due/i.test(e.preview)).map((e) => e.id);
  assert.deepEqual([...answers.keys()].sort(), expected.sort());
  await assert.rejects(replay({ ...rec, calls: rec.calls.slice(1) }).then((m) => { const e = [...m.values()].find((v) => v instanceof Error); if (e) throw e; }), /no recorded answer/);
});
