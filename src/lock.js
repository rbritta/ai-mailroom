'use strict';

/**
 * One mailroom per store. In this process, stores are known by file identity,
 * so another spelling of the path, a link or another case is the same store.
 * Across processes, the store's lock row holds the owner's pid, host and token,
 * and a heartbeat every minute: a lock nobody beats for ten minutes, or whose
 * process on this machine is gone, is taken over (see store.js lockState).
 */

const crypto = require('crypto');
const fs = require('fs');
const { hostName } = require('./store');

const BEAT_MS = 60e3;
const openFiles = new Set();     // stores open by a mailroom in this process, by file identity
const liveTokens = new Set();    // the lock tokens this process holds

/** The identity of a store file, the same through other spellings of its path, links and case. */
function fileIdentity(file) {
  const s = fs.statSync(file, { bigint: true });
  return `${s.dev}:${s.ino}`;
}

/**
 * Throws MAILROOM_LOCKED when a mailroom in this process has the store open, under
 * any name. Checked before SQLite opens the file too: on Linux, SQLite fails on a
 * second name of an open store (a hard link) with a disk I/O error. Returns the
 * file's identity, or null for a store that is not there yet.
 */
function refuseOpen(file) {
  if (!file || file === ':memory:') return null;
  let key;
  try { key = fileIdentity(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (openFiles.has(key)) {
    const e = new Error(`createMailroom: ${file} is already open by another mailroom in this process; one mailroom per store`);
    e.code = 'MAILROOM_LOCKED';
    throw e;
  }
  return key;
}

/**
 * Takes the store's lock for one mailroom, or throws MAILROOM_LOCKED (closing
 * the store first when `ownsStore`). `warn` hears of a lock taken over;
 * `onLost` is called once, when another process took it. Returns
 * `held()` and `release()`.
 */
function holdStore(st, { ownsStore, warn, onLost }) {
  if (!st.file || st.file === ':memory:') return { release() {}, held: () => true };
  const owner = { pid: process.pid, host: hostName(), token: crypto.randomBytes(6).toString('hex') };
  let fileKey;
  try {
    fileKey = refuseOpen(st.file);
    const took = st.acquireLock(owner, liveTokens);
    if (took) warn(`[ai-mailroom] took over the lock of process ${took.pid} on ${took.host} (${took.why})`);
  } catch (e) {
    if (ownsStore) st.close();
    throw e;
  }
  openFiles.add(fileKey);
  liveTokens.add(owner.token);

  let lost = false;
  // told once: the heartbeat stops, and the mailroom stops working on a store it no longer owns
  const lose = () => { if (lost) return; lost = true; clearInterval(beat); onLost(); };
  const beat = setInterval(() => {
    try { if (!st.beat(owner)) lose(); } catch { /* the store is closing */ }
  }, BEAT_MS);
  beat.unref();

  return {
    /** Whether this mailroom still holds the lock: false once another process took it over. */
    held() {
      if (lost) return false;
      try { if (!st.holdsLock(owner)) lose(); } catch { /* the store is closing */ }
      return !lost;
    },
    release() {
      clearInterval(beat);
      try { st.releaseLock(owner); } catch { /* the store may be gone */ }
      openFiles.delete(fileKey);
      liveTokens.delete(owner.token);
    },
  };
}

module.exports = { holdStore, refuseOpen };
