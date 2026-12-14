'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { matches, checkRule } = require('../src/match');

const mail = {
  id: 'm1',
  from: { address: 'reports@research.example', name: 'Acme Research' },
  to: [{ address: 'me@mail.example', name: 'Me' }],
  // Swedish, so the accent folding is tested: "Monthly report for November is ready"
  subject: 'Månadsrapport för november är klar',
  preview: 'Räntor, inflation och växelkurser',
  folder: 'Inbox/Reports',
  hasAttachments: false,
};

test('from: @domain, domain or subdomain, address, a word of the address or name, RegExp on the address', () => {
  assert.ok(matches({ from: '@research.example' }, mail));
  assert.ok(!matches({ from: '@search.example' }, mail), 'the domain is the end of the address, not any part');
  assert.ok(matches({ from: 'research.example' }, mail), 'a value with a dot is a domain');
  assert.ok(matches({ from: 'research.example' }, { ...mail, from: { address: 'x@mail.research.example' } }), 'or one of its subdomains');
  assert.ok(!matches({ from: 'research.example' }, { ...mail, from: { address: 'x@research.example.attacker.test' } }), 'not a domain that only starts with it');
  assert.ok(matches({ from: 'REPORTS@research.example' }, mail));
  assert.ok(!matches({ from: 'other@research.example' }, mail));
  assert.ok(matches({ from: 'acme' }, mail), 'a word is looked for in the address and the display name');
  assert.ok(matches({ from: /^reports@research\.example$/ }, mail));
  assert.ok(!matches({ from: /Acme/ }, mail), 'a RegExp sees the address only, not the name the sender chose');
});

test('subject and text ignore case and accents', () => {
  assert.ok(matches({ subject: 'manadsrapport for' }, mail));
  assert.ok(matches({ text: 'RANTOR' }, mail), 'text looks at the preview too');
  assert.ok(!matches({ subject: 'räntor' }, mail), 'subject looks only at the subject');
  assert.ok(matches({ subject: /M.nadsrapport f.r \w+/ }, mail));
});

test('a RegExp with the g or y flag gives the same answer every time', () => {
  const rule = { subject: /rapport/gi };
  assert.deepEqual([1, 2, 3, 4].map(() => matches(rule, mail)), [true, true, true, true]);
  assert.deepEqual([1, 2].map(() => matches({ from: /research/y }, { ...mail, from: { address: 'research@x.example' } })), [true, true]);
});

test('a list in a field is OR; fields are AND; a list of rules is OR', () => {
  assert.ok(matches({ subject: ['invoice', 'månadsrapport'] }, mail));
  assert.ok(!matches({ from: '@research.example', subject: 'invoice' }, mail));
  assert.ok(matches([{ subject: 'invoice' }, { from: '@research.example' }], mail));
});

test('folder takes the path or its start; to; attachments; not', () => {
  assert.ok(matches({ folder: 'inbox' }, mail));
  assert.ok(matches({ folder: 'Inbox/Reports/' }, mail));
  assert.ok(!matches({ folder: 'Inbox/Rep' }, mail), 'a folder name is not cut in the middle');
  assert.ok(matches({ to: 'me@mail.example' }, mail));
  assert.ok(matches({ attachments: false, from: '@research.example' }, mail));
  assert.ok(!matches({ attachments: true }, mail));
  assert.ok(!matches({ from: '@research.example', not: { subject: 'november' } }, mail));
  assert.ok(matches({ from: '@research.example', not: { subject: 'reminder' } }, mail));
});

test('a function is a rule', () => {
  assert.ok(matches((m) => m.subject.length > 10, mail));
});

test('an empty or unset value takes nothing, even without checkRule', () => {
  for (const rule of [{ subject: '' }, { subject: ' ' }, { text: undefined }, { from: null }, { folder: '' }]) {
    assert.ok(!matches(rule, mail), JSON.stringify(rule));
  }
});

test('checkRule refuses rules that take everything or nothing, unset values, wrong types and unknown fields', () => {
  assert.throws(() => checkRule({}), /at least one condition/);
  assert.throws(() => checkRule({ not: { subject: 'x' } }), /at least one condition/);
  assert.throws(() => checkRule([]), /empty list/);
  assert.throws(() => checkRule({ sender: 'x' }), /unknown field/);
  assert.throws(() => checkRule({ from: process.env.AI_MAILROOM_SURELY_NOT_SET }), /from is undefined \(a setting that is not set\?\)/);
  assert.throws(() => checkRule({ subject: null }), /subject is null/);
  assert.throws(() => checkRule({ subject: '' }), /subject is empty/);
  assert.throws(() => checkRule({ from: '@' }), /from is empty/);
  assert.throws(() => checkRule({ text: [] }), /empty list takes nothing/);
  assert.throws(() => checkRule({ subject: ['bill', ' '] }), /subject\[1\] is empty/);
  assert.throws(() => checkRule({ attachments: 'yes' }), /true or false/);
  assert.throws(() => checkRule({ from: 42 }), /a string or a RegExp/);
  assert.throws(() => checkRule({ from: '@a.com', not: { subject: undefined } }), /not\.subject is undefined/);
  assert.doesNotThrow(() => checkRule([{ from: '@a.com' }, (m) => !!m, { subject: /x/g, attachments: false }]));
});
