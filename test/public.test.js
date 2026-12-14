'use strict';
// The publication guard (scripts/check-public.mjs): it must catch what may not be published, pass what
// may, and pass on this repository as it stands.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const guard = () => import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'check-public.mjs')).href);

test('public guard: flags non-English words, accents, paths, real-looking contacts and private words', async () => {
  const { scanText, wordHash } = await guard();
  const words = new Set([wordHash('zebra')]); // a stand-in list, so this file holds no Portuguese
  const flagged = (text, opts = {}) => scanText('t', text, { words, ...opts });
  assert.equal(flagged('A zebra crossed.').length, 1);
  assert.equal(flagged('Zebras crossed.').length, 0, 'whole words only');
  assert.equal(flagged(`acc${String.fromCharCode(0xe7)}ent`).length, 1);
  assert.equal(flagged('saved to C:\\Users\\someone\\notes.txt').length, 1);
  assert.equal(flagged('see https://example.com and src/a.js').length, 0);
  assert.equal(flagged('mail ' + 'someone@' + 'mail-provider.net').length, 1);
  assert.equal(flagged('mail billing@power.example or bot@users.noreply.github.com').length, 0);
  assert.equal(flagged('call +1 415 555 0142, card 4111 1111 1111 1111').length, 0);
  // values the guard must catch are assembled at run time, so this file itself passes the guard
  assert.equal(flagged('call +1 415 ' + '867 5309').length, 1);
  assert.equal(flagged('card ' + ['5555', '5555', '5555', '4444'].join(' ')).length, 1);
  assert.equal(flagged('Hello Zanzibar team', { privates: ['zanzibar'] }).length, 1);
  assert.equal(flagged('Hello Zanzibarian team', { privates: ['zanzibar'] }).length, 0);
});

test('public guard: scans file contents, file paths and commit messages, never the author line', async () => {
  const { checkRepository } = await guard();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailroom-guard-'));
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=someone@' + 'mail-provider.net', ...args], { cwd: dir, stdio: 'pipe' });
    git('init', '-q');
    fs.writeFileSync(path.join(dir, 'ok.md'), 'All in English.\n');
    git('add', '.');
    git('commit', '-q', '-m', 'First commit');
    assert.deepEqual(checkRepository(dir, { privates: [] }).problems, [], 'the author email is not a problem');

    fs.writeFileSync(path.join(dir, 'zanzibar.md'), 'Written for Zanzibar.\n');
    const problems = checkRepository(dir, { privates: ['zanzibar'] }).problems;
    assert.ok(problems.some((p) => p.startsWith('path zanzibar.md')), 'an untracked file that would be added counts too');
    assert.ok(problems.some((p) => p.startsWith('zanzibar.md:1')));

    fs.rmSync(path.join(dir, 'zanzibar.md'));
    git('commit', '-q', '--allow-empty', '-m', 'Tell Zanzibar');
    assert.ok(checkRepository(dir, { privates: ['zanzibar'] }).problems.some((p) => p.startsWith('commit messages')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('public guard: this repository passes', async () => {
  const { checkRepository } = await guard();
  const { problems } = checkRepository(undefined, { privates: [] });
  assert.deepEqual(problems, []);
});
