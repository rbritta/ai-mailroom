'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { openStore } = require('../src/store');

const BIN = path.join(__dirname, '..', 'bin', 'ai-mailroom.js');
const run = (args, env = {}, cwd) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', cwd, env: { ...process.env, AI_MAILROOM_DB: '', ...env } });

function seeded() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailroom-cli-'));
  const db = path.join(dir, 'mailroom.db');
  const st = openStore(db);
  const T = Date.parse('2026-12-14T10:00:00Z');
  st.addMail({ id: 'work:AAA', receivedAt: '2026-12-14T10:00:00.000Z', from: { address: 'reports@research.example' }, subject: 'Månadsrapport för november' }, [{ name: 'reports', by: 'rule' }], {}, T);
  st.done('work:AAA', 'reports', { location: 'research/2026-11.md' }, T);
  st.addMail({ id: 'home:BBB', receivedAt: '2026-12-14T11:00:00.000Z', from: { address: 'bills@power.example' }, subject: 'Your bill' }, [{ name: 'ledger', by: 'ai' }], {}, T);
  st.failed('home:BBB', 'ledger', { error: 'no barcode', nextAt: T, dead: true });
  st.hold({ id: 'home:CCC', receivedAt: '2026-12-14T11:30:00.000Z', folder: 'Inbox' }, 'the triage was refused');
  st.setMeta('cursor:home', { at: '2026-12-14T11:00:00.000Z' });
  st.setMeta('cursor:work', { at: '2026-12-14T10:30:00.000Z' });
  st.close();
  return { dir, db };
}

test('status, list, dead, unsorted, retry and dismiss on a store', () => {
  const { dir, db } = seeded();
  try {
    let r = run(['status', '--db', db]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /mails: 2 \(filed: 0\)/);
    assert.match(r.stdout, /reports\s+done\s+1/);
    assert.match(r.stdout, /unsorted: held: 1/);
    assert.match(r.stdout, /cursor home: 2026-12-14T11:00:00\.000Z\ncursor work: 2026-12-14T10:30:00\.000Z/);

    r = run(['list', '--text=manadsrapport'], { AI_MAILROOM_DB: db });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /reports:done -> research\/2026-11\.md/);
    assert.doesNotMatch(r.stdout, /Your bill/);
    const since = run(['list', '--since', '2026-12-14T07:30:00-03:00', `--db=${db}`]).stdout;
    assert.match(since, /Your bill/);
    assert.doesNotMatch(since, /Månadsrapport/, '07:30 at -03:00 is 10:30Z, after the report');
    assert.match(run(['list', '--db', db, '--mailbox', 'work']).stdout, /^[^\n]*Månadsrapport[^\n]*\n\s+id: work:AAA\n$/);
    assert.match(run(['list', '--db', db, '--until', '2026-12-14T10:30:00Z']).stdout, /Månadsrapport/);
    assert.match(run(['list', '--db', db, '--limit', '1', '--offset', '1']).stdout, /id: work:AAA/);

    r = run(['dead', '--db', db, '--json']);
    const dead = JSON.parse(r.stdout);
    assert.equal(dead.length, 1);
    assert.equal(dead[0].deliveries[0].error, 'no barcode');

    r = run(['unsorted', '--db', db]);
    assert.match(r.stdout, /held\s+tries: 1\s+Inbox\s+the triage was refused\n\s+id: home:CCC/);

    r = run(['retry', 'home:BBB', 'ledger', '--db', db]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /queued again/);
    assert.equal(JSON.parse(run(['dead', '--db', db, '--json']).stdout).length, 0);
    assert.equal(run(['retry', 'home:BBB', 'nobody', '--db', db]).status, 1);

    r = run(['retry', 'work:AAA', 'reports', '--db', db]);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /that delivery is done; --force runs it again/);
    assert.equal(run(['retry', 'work:AAA', 'reports', '--force', '--db', db]).status, 0);

    r = run(['dismiss', 'home:BBB', 'ledger', '--db', db]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /dismissed: ledger for home:BBB/);

    r = run(['prune', '--before', '2026-12-14T10:30:00Z', '--db', db]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /took out 0 email/, 'the report is waiting again (retry --force): it stays');
    r = run(['forget', 'work:AAA', '--db', db]);
    assert.match(r.stdout, /forgot work:AAA/);
    assert.equal(run(['forget', 'work:AAA', '--db', db]).status, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the read commands never create a store; a file that is not one says so in one line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailroom-cli-'));
  try {
    const typo = path.join(dir, 'typo', 'mailrom.db');
    let r = run(['status', '--db', typo]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^ai-mailroom: no store at .*mailrom\.db\n$/);
    assert.equal(fs.existsSync(path.dirname(typo)), false, 'nothing was created');
    const notDb = path.join(dir, 'notes.txt');
    fs.writeFileSync(notDb, 'just text, not SQLite '.repeat(50));
    r = run(['list', '--db', notDb]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^ai-mailroom: .*is not an ai-mailroom store/);
    assert.doesNotMatch(r.stderr, /\n\s+at /, 'no stack trace');
    r = run(['list', '--db', notDb, '--since', 'yesterday']);
    assert.match(r.stderr, /--since: "yesterday" is not a date/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unlock removes the lock of a gone mailroom; a live one needs --force', () => {
  const { dir, db } = seeded();
  try {
    const st = openStore(db);
    st.setMeta('lock', { pid: 4242, host: 'old-box', at: '2026-12-14T09:00:00.000Z', beat: '2026-12-14T09:00:00.000Z' });
    st.close();
    assert.match(run(['status', '--db', db]).stdout, /open by: process 4242 on old-box since .* \(gone: no heartbeat from old-box/);
    let r = run(['unlock', '--db', db]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /removed the lock of process 4242 on old-box/);
    assert.match(run(['unlock', '--db', db]).stdout, /has no lock/);

    const live = openStore(db);
    live.setMeta('lock', { pid: process.pid, host: os.hostname(), token: 't', at: new Date().toISOString(), beat: new Date().toISOString() });
    live.close();
    r = run(['unlock', '--db', db]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /the lock is live: process \d+ on .* pass --force if you know it is gone/);
    r = run(['unlock', '--force', '--db', db]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /removed the lock/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the write commands never create a store either; unknown options and statuses are refused', () => {
  const { dir, db } = seeded();
  try {
    const typo = path.join(dir, 'mailrom.db');
    for (const args of [['dismiss', 'home:BBB', 'ledger'], ['unlock'], ['retry', 'home:BBB', 'ledger'], ['prune', '--before', '2026-01-01']]) {
      const r = run([...args, '--db', typo]);
      assert.equal(r.status, 1, args.join(' '));
      assert.match(r.stderr, /no store at .*mailrom\.db/);
    }
    assert.equal(fs.existsSync(typo), false);
    let r = run(['list', '--db', db, '--subscribers', 'x']);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /unknown option\(s\) --subscribers/);
    r = run(['dismiss', 'home:BBB', 'ledger', '--force', '--db', db]);
    assert.equal(r.status, 2, '--force means nothing to dismiss');
    r = run(['list', '--db', db, '--status', 'failed']);
    assert.match(r.stderr, /--status is one of pending, running, done, dead, dismissed/);
    r = run(['list', '--db', db, '--limit', '10x']);
    assert.match(r.stderr, /--limit must be a whole number/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('help, a missing --db and an unknown command (checked before any file is touched)', () => {
  assert.match(run([]).stdout, /Usage: ai-mailroom/);
  const r = run(['status']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--db <file> is required/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailroom-cli-'));
  try {
    const u = run(['frob', '--db', path.join(dir, 'x.db')]);
    assert.equal(u.status, 2);
    assert.match(u.stderr, /unknown command "frob"/);
    assert.equal(fs.existsSync(path.join(dir, 'x.db')), false);
    assert.match(run(['list', '--db']).stderr, /--db needs a value/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unfiled lists email whose filing failed; a stranger\'s control codes print as ?', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailroom-cli-'));
  const db = path.join(dir, 'mailroom.db');
  try {
    const st = openStore(db);
    const T = Date.parse('2026-12-14T10:00:00Z');
    st.addMail({ id: 'home:EVIL', receivedAt: '2026-12-14T10:00:00.000Z', from: { address: 'x@evil.example' }, subject: 'Invoice \u001b]0;pwned\u0007\u001b[2J' }, [{ name: 'bills', by: 'rule' }], {}, T);
    st.done('home:EVIL', 'bills', {}, T);
    st.fileFailed('home:EVIL', 'folder "Bills" is gone', T + 60e3);
    st.addMail({ id: 'home:OK', receivedAt: '2026-12-14T11:00:00.000Z', from: { address: 'b@bank.example' }, subject: 'Paid' }, [{ name: 'bills', by: 'rule' }], {}, T);
    st.close();
    const status = run(['status', '--db', db]);
    assert.match(status.stdout, /mails: 2 \(filed: 0, filing failed: 1 \(see unfiled\)\)/);
    const r = run(['unfiled', '--db', db]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /id: home:EVIL/);
    assert.doesNotMatch(r.stdout, /home:OK/);
    assert.match(r.stdout, /\[filing: folder "Bills" is gone\]/);
    assert.ok(!r.stdout.includes('\u001b') && !r.stdout.includes('\u0007'), 'no control code reaches the terminal');
    assert.match(r.stdout, /Invoice \?\]0;pwned\?\?\[2J/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('login: needs no --db; its argument errors are caught before any login starts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailroom-cli-'));
  try {
    const out = path.join(dir, 'token.json');
    assert.match(run(['--help']).stdout, /login gmail --client <client\.json> --out <token\.json> \[--readonly\]/);
    assert.match(run(['--help']).stdout, /login outlook --client-id <id> --out <token\.json> \[--readonly\] \[--tenant t\]/);
    const usage = (args, why) => {
      const r = run(args, {}, dir);
      assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, why, args.join(' '));
      assert.match(r.stderr, /Usage: ai-mailroom login gmail --client <client\.json>/, args.join(' '));
      assert.doesNotMatch(r.stderr, /--db <file> is required/, args.join(' '));
    };
    usage(['login'], /which mailbox: gmail or outlook/);
    usage(['login', 'yahoo', '--out', out], /"yahoo" is not gmail or outlook/);
    usage(['login', 'gmail', 'extra', '--out', out], /"extra" is not an option/);
    usage(['login', 'gmail', '--client', 'client.json'], /--out <token\.json> is required/);
    usage(['login', 'gmail', '--out', out], /--client <client\.json> is required/);
    usage(['login', 'gmail', '--client', 'client.json', '--client-id', 'app-id', '--out', out], /--client-id is for login outlook/);
    usage(['login', 'outlook', '--out', out], /--client-id <id> is required/);
    usage(['login', 'outlook', '--client-id', 'app-id', '--client', 'client.json', '--out', out], /--client is for login gmail/);
    usage(['login', 'outlook', '--client-id', 'app-id', '--out', out, '--tenant', '../common'], /--tenant is consumers, common, organizations or a tenant id/);

    let r = run(['login', 'gmail', '--client', 'client.json', '--out', out, '--db', 'x.db'], {}, dir);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /ai-mailroom login: unknown option\(s\) --db/);
    r = run(['login', 'gmail', '--client', 'client.json', '--out', out, '--json'], {}, dir);
    assert.match(r.stderr, /unknown option\(s\) --json/);

    r = run(['login', 'gmail', '--client', 'missing.json', '--out', out], {}, dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^ai-mailroom: --client: no file at missing\.json\n$/);
    fs.writeFileSync(path.join(dir, 'broken.json'), '{"installed": {"client_secret": "client-secret-sauce", ');
    r = run(['login', 'gmail', '--client', 'broken.json', '--out', out], {}, dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^ai-mailroom: --client: broken\.json is not JSON\n$/);
    fs.writeFileSync(path.join(dir, 'half.json'), JSON.stringify({ installed: { client_id: 'desktop-client.apps.example' } }));
    r = run(['login', 'gmail', '--client', 'half.json', '--out', out], {}, dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /client has no client_secret/);
    assert.equal(fs.existsSync(out), false, 'nothing was saved');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
