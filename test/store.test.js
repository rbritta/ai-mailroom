'use strict';
// The store's own promises: versions, how it opens, and the catalog's search over time.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { openStore, lockState, VERSION } = require('../src/store');

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailroom-store-'));
  return { dir, file: path.join(dir, 'mailroom.db') };
}

test('a store from a newer version is refused, read-only or not; one from an older version only read-only', () => {
  const { dir, file } = tmp();
  try {
    openStore(file).close();
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA user_version = ${VERSION + 1}`);
    db.close();
    assert.throws(() => openStore(file), /written by a newer ai-mailroom/);
    assert.throws(() => openStore(file, { readOnly: true }), /written by a newer ai-mailroom/);
    const older = new DatabaseSync(file);
    older.exec('PRAGMA user_version = 0');
    older.close();
    assert.throws(() => openStore(file, { readOnly: true }), /written by an older ai-mailroom; it is brought up to date the next time a mailroom opens it/);
    const st = openStore(file);
    assert.equal(Number(st.db.prepare('PRAGMA user_version').get().user_version), VERSION);
    st.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mustExist and readOnly never create a store; a new store is readable by its owner only', () => {
  const { dir, file } = tmp();
  try {
    assert.throws(() => openStore(file, { mustExist: true }), /no store at/);
    assert.throws(() => openStore(file, { readOnly: true }), /no store at/);
    assert.equal(fs.existsSync(file), false);
    openStore(file).close();
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    openStore(file, { mustExist: true }).close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock is live while its owner beats; the heartbeat belongs to its token', () => {
  const st = openStore(':memory:');
  const owner = { pid: process.pid, host: os.hostname(), token: 'aaa' };
  const live = new Set(['aaa']);
  assert.equal(st.acquireLock(owner, live), null);
  assert.equal(lockState(st.getMeta('lock'), { live }).live, true);
  assert.equal(st.beat(owner), true);
  assert.equal(st.beat({ ...owner, token: 'bbb' }), false, 'another token does not beat this lock');
  const later = Date.now() + 11 * 60e3;
  assert.match(lockState({ ...st.getMeta('lock'), host: 'elsewhere' }, { now: later }).why, /no heartbeat from elsewhere for 11 min/);
  st.releaseLock({ ...owner, token: 'bbb' });
  assert.notEqual(st.getMeta('lock'), null, 'only its owner releases it');
  st.releaseLock(owner);
  assert.equal(st.getMeta('lock'), null);
  st.close();
});
