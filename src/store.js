'use strict';

/**
 * The catalog and the queue, in one SQLite file (Node's built-in `node:sqlite`).
 *
 *   mail      every email some subscriber wanted, and where it was filed
 *   delivery  one row per (mail, subscriber): pending, running, done, dead or
 *             dismissed, with the attempts, the next try, the error and where
 *             the subscriber said the information went
 *   seen      the ids listed in the last minutes, wanted or not, so the overlap
 *             between two listings is not sorted twice (pruned as it ages)
 *   held      the ids the AI triage could not sort yet, with their time and
 *             the number of tries: held first, parked later
 *   meta      the cursor of each mailbox, the lock, who retired and small counters
 *
 * An email's id is '<mailbox>:<the id its source gave>'. Of email nobody
 * wanted, only the id and the time stay, and only for minutes; of email the
 * triage could not sort, only the id, the time, the folder and the error.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { norm } = require('./match');

const VERSION = 1;
const LOCK_STALE_MS = 10 * 60e3;   // a lock whose owner has not beaten for this long is free
const STATUSES = new Set(['pending', 'running', 'done', 'dead', 'dismissed']);
const FILINGS = new Set(['done', 'waiting', 'failed']);   // an email's filing: done, not yet, or failed (retrying or given up)

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS mail (
  id              TEXT PRIMARY KEY,
  mailbox         TEXT NOT NULL,
  received_at     TEXT NOT NULL,
  from_address    TEXT,
  from_name       TEXT,
  to_json         TEXT,
  subject         TEXT,
  preview         TEXT,
  folder          TEXT,
  has_attachments INTEGER NOT NULL DEFAULT 0,
  web_link        TEXT,
  matched_by      TEXT NOT NULL,
  entered_at      INTEGER NOT NULL,
  sorted          INTEGER NOT NULL DEFAULT 1,
  filed_at        INTEGER,
  filed_to        TEXT,
  file_attempts   INTEGER NOT NULL DEFAULT 0,
  file_next_at    INTEGER,
  file_error      TEXT
);
CREATE INDEX IF NOT EXISTS mail_received ON mail (received_at);
CREATE TABLE IF NOT EXISTS delivery (
  mail_id     TEXT NOT NULL REFERENCES mail (id) ON DELETE CASCADE,
  subscriber  TEXT NOT NULL,
  matched_by  TEXT NOT NULL DEFAULT 'rule',
  status      TEXT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_at     INTEGER NOT NULL,
  started_at  INTEGER,
  done_at     INTEGER,
  error       TEXT,
  location    TEXT,
  file_json   TEXT,
  PRIMARY KEY (mail_id, subscriber)
);
CREATE INDEX IF NOT EXISTS delivery_due ON delivery (status, next_at);
CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, received_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS seen_received ON seen (received_at);
CREATE TABLE IF NOT EXISTS held (
  id          TEXT PRIMARY KEY,
  mailbox     TEXT NOT NULL,
  received_at TEXT NOT NULL,
  folder      TEXT,
  tries       INTEGER NOT NULL DEFAULT 0,
  state       TEXT NOT NULL DEFAULT 'held',
  next_at     INTEGER,
  error       TEXT
);
`;

/**
 * Changes to the store are additive. A new version adds its step here, keyed by
 * the version it brings the store to, and bumps VERSION; a store written by an
 * older version is brought up to date, in one transaction, when a mailroom
 * opens it.
 */
const MIGRATIONS = {
  // 2: (db) => db.exec('ALTER TABLE mail ADD COLUMN something TEXT'),
};

/** A date the caller gave (string or Date) as an ISO string in UTC; throws on what is not a date. */
function isoDate(v, what) {
  const t = v instanceof Date ? v.getTime() : (typeof v === 'string' ? Date.parse(v) : NaN);
  if (Number.isNaN(t)) throw new Error(`${what}: "${v}" is not a date`);
  return new Date(t).toISOString();
}

/**
 * Opens (or creates) a store. `readOnly` opens it for reading and never
 * creates one; `mustExist` opens it for writing only if it is there (the
 * command line, where a mistyped path must not create a new store).
 */
function openStore(file, { readOnly = false, mustExist = false } = {}) {
  if (file && typeof file === 'object' && file.db) return file;
  if (typeof file !== 'string' || !file) throw new Error('openStore: a file path or ":memory:" is required');
  const { DatabaseSync } = require('node:sqlite');
  const memory = file === ':memory:';
  const exists = memory || fs.existsSync(file);
  if ((readOnly || mustExist) && !exists) throw new Error(`no store at ${file}`);
  if (!memory && !readOnly) fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file, readOnly ? { readOnly: true } : {});
  // the store holds email subjects and senders: readable by its owner only (where the system has modes)
  if (!memory && !exists) { try { fs.chmodSync(file, 0o600); } catch { /* not every file system has modes */ } }
  const refuse = (msg) => { db.close(); throw new Error(msg); };
  db.exec('PRAGMA busy_timeout = 5000;');
  let version;
  try { version = Number(db.prepare('PRAGMA user_version').get().user_version); } catch (e) { refuse(`${file} is not an ai-mailroom store (${e.message})`); }
  if (version > VERSION) refuse(`${file} was written by a newer ai-mailroom (store version ${version}, this one reads up to ${VERSION})`);
  if (readOnly) {
    try { db.prepare('SELECT 1 FROM mail LIMIT 1').get(); } catch (e) { refuse(`${file} is not an ai-mailroom store (${e.message})`); }
    if (version < VERSION) refuse(`${file} was written by an older ai-mailroom; it is brought up to date the next time a mailroom opens it`);
  } else {
    if (mustExist) { try { db.prepare('SELECT 1 FROM mail LIMIT 1').get(); } catch (e) { refuse(`${file} is not an ai-mailroom store (${e.message})`); } }
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    // the schema and every migration in one transaction: a process that stops halfway leaves the store as it was
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(SCHEMA);
      for (let v = Math.max(version, 1) + 1; v <= VERSION; v++) if (MIGRATIONS[v]) MIGRATIONS[v](db);
      if (version !== VERSION) db.exec(`PRAGMA user_version = ${VERSION}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      refuse(`${file}: could not bring the store up to date (${e.message})`);
    }
  }
  // the catalog search ignores case and accents, as the listening rules do
  db.function('fold', { deterministic: true }, (v) => norm(v));
  const q = (sql) => db.prepare(sql);
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  const store = {
    db,
    file,
    close: () => { try { db.close(); } catch { /* already closed */ } },

    getMeta(key, fallback = null) {
      const r = q('SELECT value FROM meta WHERE key = ?').get(key);
      if (!r) return fallback;
      try { return JSON.parse(r.value); } catch { return fallback; }
    },
    setMeta(key, value) {
      q('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
    },
    deleteMeta: (key) => Number(q('DELETE FROM meta WHERE key = ?').run(key).changes),
    /** The cursor of each mailbox the store has read: { name: ISO time }. */
    cursors() {
      const out = {};
      for (const r of q(`SELECT key, value FROM meta WHERE key LIKE 'cursor:%' ORDER BY key`).all()) {
        try { out[r.key.slice(7)] = JSON.parse(r.value).at || null; } catch { out[r.key.slice(7)] = null; }
      }
      return out;
    },

    /** The temporary subscribers that retired: [{ name, reason, until, at }]. */
    retired: () => q(`SELECT key, value FROM meta WHERE key LIKE 'retired:%' ORDER BY key`).all().map((r) => {
      const { reason, until, at } = JSON.parse(r.value);
      return { name: r.key.slice(8), reason, until, at };
    }),

    /**
     * One mailroom per store. The lock names the process that holds it, and
     * that process writes a heartbeat into it every minute. A lock is taken
     * over when its owner is gone: a process on this machine that no longer
     * runs, or no heartbeat for ten minutes (another machine, a container, a
     * process id the system gave again). `live` holds the tokens of the
     * mailrooms open in this process. Returns the lock it took over, if any.
     */
    acquireLock(owner, live = new Set()) {
      return tx(() => {
        const cur = store.getMeta('lock');
        const state = lockState(cur, { host: owner.host, live });
        if (state.live) {
          const e = new Error(`the store ${file} is in use by process ${cur.pid} on ${cur.host} since ${cur.at}; one mailroom per store. `
            + 'If that process is gone, its lock frees itself 10 minutes after its last heartbeat, or `ai-mailroom unlock --db <file>` removes it.');
          e.code = 'MAILROOM_LOCKED';
          throw e;
        }
        const at = new Date().toISOString();
        store.setMeta('lock', { pid: owner.pid, host: owner.host, token: owner.token, at, beat: at });
        return cur ? { ...cur, why: state.why } : null;
      });
    },
    /** The owner's heartbeat; false when the lock is no longer its own. */
    beat(owner) {
      return Number(q(`UPDATE meta SET value = json_set(value, '$.beat', ?) WHERE key = 'lock' AND json_extract(value, '$.token') = ?`)
        .run(new Date().toISOString(), owner.token).changes) > 0;
    },
    holdsLock: (owner) => !!q(`SELECT 1 FROM meta WHERE key = 'lock' AND json_extract(value, '$.token') = ?`).get(owner.token),
    releaseLock(owner) {
      q(`DELETE FROM meta WHERE key = 'lock' AND json_extract(value, '$.token') = ?`).run(owner.token);
    },

    hasMail: (id) => !!q('SELECT 1 FROM mail WHERE id = ?').get(id),
    isSeen: (id) => !!q('SELECT 1 FROM seen WHERE id = ?').get(id),
    markSeen(mails) {
      const ins = q('INSERT OR IGNORE INTO seen (id, received_at) VALUES (?, ?)');
      for (const m of mails) ins.run(m.id, m.receivedAt);
    },
    pruneSeen: (before) => Number(q('DELETE FROM seen WHERE received_at < ?').run(before).changes),
    getMail: (id) => q('SELECT * FROM mail WHERE id = ?').get(id) || null,

    /**
     * The mail and its deliveries, in one transaction. `deliveries` is a list of
     * { name, by }. Existing rows stay as they are; `sorted` only goes from 0 to 1.
     * Returns how many deliveries were added.
     */
    addMail(mail, deliveries, { sorted = true } = {}, now) {
      return tx(() => {
        const by = deliveries.some((d) => d.by === 'rule') ? 'rule' : 'ai';
        q(`INSERT OR IGNORE INTO mail (id, mailbox, received_at, from_address, from_name, to_json, subject, preview, folder,
             has_attachments, web_link, matched_by, entered_at, sorted)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          mail.id, mail.mailbox || mailboxOf(mail.id), mail.receivedAt, (mail.from && mail.from.address) || null, (mail.from && mail.from.name) || null,
          JSON.stringify(mail.to || []), mail.subject || '', mail.preview || '', mail.folder || '',
          mail.hasAttachments ? 1 : 0, mail.webLink || null, by, now, sorted ? 1 : 0);
        if (sorted) q('UPDATE mail SET sorted = 1 WHERE id = ?').run(mail.id);
        let added = 0;
        for (const d of deliveries) {
          added += Number(q(`INSERT OR IGNORE INTO delivery (mail_id, subscriber, matched_by, status, next_at) VALUES (?, ?, ?, 'pending', ?)`)
            .run(mail.id, d.name, d.by, now).changes);
        }
        return added;
      });
    },
    markSorted: (id) => { q('UPDATE mail SET sorted = 1 WHERE id = ?').run(id); },

    /** Subscribers with a delivery due now. */
    dueSubscribers: (now) => q(`SELECT DISTINCT subscriber FROM delivery WHERE status = 'pending' AND next_at <= ?`).all(now).map((r) => r.subscriber),
    /** Subscribers that have deliveries waiting or running, due or not. */
    waitingSubscribers: () => q(`SELECT DISTINCT subscriber FROM delivery WHERE status IN ('pending', 'running')`).all().map((r) => r.subscriber),
    /** When the next waiting delivery is due (ms), or null. */
    /** When the next pending delivery is due, leaving out `skip` (["mailId\u0000subscriber"]: handlers still running). */
    nextDue(skip = []) {
      const r = q(`SELECT min(next_at) AS at FROM delivery WHERE status = 'pending'
                   AND mail_id || char(0) || subscriber NOT IN (SELECT value FROM json_each(?))`).get(JSON.stringify(skip));
      return r && r.at != null ? Number(r.at) : null;
    },

    /**
     * Takes the next due delivery of a subscriber, oldest email first: pending →
     * running, with the attempt counted now, so a handler that brings the process
     * down still uses up its attempts. `skip` lists mail ids not to take (a run
     * that timed out and has not settled yet). Null when none.
     */
    claim(subscriber, now, skip = []) {
      const r = q(`SELECT d.mail_id FROM delivery d JOIN mail m ON m.id = d.mail_id
                   WHERE d.subscriber = ? AND d.status = 'pending' AND d.next_at <= ?
                     AND d.mail_id NOT IN (SELECT value FROM json_each(?))
                   ORDER BY d.next_at, m.received_at, d.mail_id LIMIT 1`).get(subscriber, now, JSON.stringify(skip));
      if (!r) return null;
      const taken = q(`UPDATE delivery SET status = 'running', started_at = ?, attempts = attempts + 1
                       WHERE mail_id = ? AND subscriber = ? AND status = 'pending'`).run(now, r.mail_id, subscriber).changes;
      return taken ? store.getDelivery(r.mail_id, subscriber) : null;
    },
    getDelivery: (mailId, subscriber) => q('SELECT * FROM delivery WHERE mail_id = ? AND subscriber = ?').get(mailId, subscriber) || null,
    deliveriesOf: (mailId) => q('SELECT * FROM delivery WHERE mail_id = ? ORDER BY subscriber').all(mailId),

    done(mailId, subscriber, { location = null, file = undefined }, now) {
      q(`UPDATE delivery SET status = 'done', done_at = ?, error = NULL, location = ?, file_json = ? WHERE mail_id = ? AND subscriber = ?`)
        .run(now, location, file === undefined ? null : JSON.stringify(file), mailId, subscriber);
    },
    /** The last delivery of a subscriber that retires with it: done, what else it had waiting dismissed, and the retirement written, all or nothing. */
    doneAndRetire(mailId, subscriber, result, now, { key, rec }) {
      tx(() => {
        store.done(mailId, subscriber, result, now);
        q(`UPDATE delivery SET status = 'dismissed', done_at = ? WHERE subscriber = ? AND status = 'pending'`).run(now, subscriber);
        store.setMeta(key, rec);
      });
    },
    failed(mailId, subscriber, { error, nextAt, dead }) {
      q(`UPDATE delivery SET status = ?, next_at = ?, error = ? WHERE mail_id = ? AND subscriber = ?`)
        .run(dead ? 'dead' : 'pending', nextAt, error, mailId, subscriber);
    },
    /** A handler that asked to see the email again: back to the queue at `nextAt`, the attempt not counted. */
    later(mailId, subscriber, { nextAt, location = null }) {
      q(`UPDATE delivery SET status = 'pending', next_at = ?, attempts = max(attempts - 1, 0), error = NULL, location = ?
         WHERE mail_id = ? AND subscriber = ? AND status = 'running'`).run(nextAt, location, mailId, subscriber);
    },
    /** A running delivery the mailroom stopped (it is closing): back to the queue, the attempt not counted. */
    requeue(mailId, subscriber, now) {
      return Number(q(`UPDATE delivery SET status = 'pending', next_at = ?, attempts = max(attempts - 1, 0), error = 'stopped: the mailroom closed while the handler ran'
                       WHERE mail_id = ? AND subscriber = ? AND status = 'running'`).run(now, mailId, subscriber).changes);
    },
    /**
     * Back to the queue now, attempts reset: a dead, dismissed or pending
     * delivery, or a done one with `force`. A running one is left alone.
     */
    retry(mailId, subscriber, now, { force = false } = {}) {
      const states = force ? `('dead', 'dismissed', 'pending', 'done')` : `('dead', 'dismissed', 'pending')`;
      return Number(q(`UPDATE delivery SET status = 'pending', attempts = 0, next_at = ?, error = NULL
                       WHERE mail_id = ? AND subscriber = ? AND status IN ${states}`).run(now, mailId, subscriber).changes);
    },
    /** Gives a dead or pending delivery up for good: it counts as finished, so its email can be filed. */
    dismiss(mailId, subscriber, now) {
      return Number(q(`UPDATE delivery SET status = 'dismissed', done_at = ? WHERE mail_id = ? AND subscriber = ? AND status IN ('dead', 'pending')`)
        .run(now, mailId, subscriber).changes);
    },
    /**
     * Deliveries left running by a process that stopped: back to pending after
     * a wait, or dead when that run used up the last attempt. Returns both lists.
     */
    releaseRunning({ maxAttempts, now, waitFor }) {
      return tx(() => {
        const rows = q(`SELECT * FROM delivery WHERE status = 'running'`).all();
        const requeued = [];
        const dead = [];
        for (const d of rows) {
          const attempts = Number(d.attempts);
          const error = 'the process stopped while the handler ran';
          if (attempts >= maxAttempts) {
            q(`UPDATE delivery SET status = 'dead', error = ? WHERE mail_id = ? AND subscriber = ?`).run(error, d.mail_id, d.subscriber);
            dead.push({ ...d, error });
          } else {
            q(`UPDATE delivery SET status = 'pending', next_at = ?, error = ? WHERE mail_id = ? AND subscriber = ?`)
              .run(now + waitFor(attempts), error, d.mail_id, d.subscriber);
            requeued.push(d);
          }
        }
        return { requeued, dead };
      });
    },

    /** Mails sorted, with every delivery finished (done or dismissed), not filed yet, and due for a try. */
    readyToFile: (now, maxAttempts, limit = 50) => q(`SELECT m.* FROM mail m WHERE m.filed_at IS NULL AND m.sorted = 1
        AND m.file_attempts < ? AND (m.file_next_at IS NULL OR m.file_next_at <= ?)
        AND NOT EXISTS (SELECT 1 FROM delivery d WHERE d.mail_id = m.id AND d.status NOT IN ('done', 'dismissed'))
        AND EXISTS (SELECT 1 FROM delivery d WHERE d.mail_id = m.id)
        ORDER BY m.received_at LIMIT ?`).all(maxAttempts, now, limit),
    filed(mailId, to, now, note = null) {
      q('UPDATE mail SET filed_at = ?, filed_to = ?, file_error = ?, file_next_at = NULL WHERE id = ?').run(now, to, note, mailId);
    },
    fileFailed(mailId, error, nextAt) {
      q('UPDATE mail SET file_attempts = file_attempts + 1, file_error = ?, file_next_at = ? WHERE id = ?').run(error, nextAt, mailId);
    },
    /** Lets an email whose filing gave up be tried again now. */
    retryFiling: (mailId) => Number(q('UPDATE mail SET file_attempts = 0, file_next_at = NULL WHERE id = ? AND filed_at IS NULL').run(mailId).changes),

    /** One more failed try at sorting an email; returns its row. The folder is the one it was first listed in. */
    hold(mail, error) {
      q(`INSERT INTO held (id, mailbox, received_at, folder, tries, state, error) VALUES (?, ?, ?, ?, 1, 'held', ?)
         ON CONFLICT (id) DO UPDATE SET tries = tries + 1, error = excluded.error`)
        .run(mail.id, mail.mailbox || mailboxOf(mail.id), mail.receivedAt, mail.folder || null, error);
      return q('SELECT * FROM held WHERE id = ?').get(mail.id);
    },
    park: (id, nextAt, { tries = null, error = null, gaveUp = false } = {}) => {
      q(`UPDATE held SET state = ?, next_at = ?, tries = COALESCE(?, tries), error = COALESCE(?, error) WHERE id = ?`)
        .run(gaveUp ? 'gave-up' : 'parked', gaveUp ? null : nextAt, tries, error, id);
    },
    unhold: (id) => Number(q('DELETE FROM held WHERE id = ?').run(id).changes),
    getHeld: (id) => q('SELECT * FROM held WHERE id = ?').get(id) || null,
    /** The email of one mailbox still holding its cursor. */
    heldIn: (mailbox) => q(`SELECT * FROM held WHERE state = 'held' AND mailbox = ? ORDER BY received_at`).all(mailbox),
    /** The time of the oldest email still holding a mailbox's cursor. */
    oldestHeld: (mailbox) => { const r = q(`SELECT min(received_at) AS at FROM held WHERE state = 'held' AND mailbox = ?`).get(mailbox); return (r && r.at) || null; },
    parkedDue: (now, limit = 50) => q(`SELECT * FROM held WHERE state = 'parked' AND next_at <= ? ORDER BY received_at LIMIT ?`).all(now, limit),
    unsorted: () => q('SELECT * FROM held ORDER BY received_at').all().map(rowToHeld),

    /** Takes an email out of the catalog for good (its deliveries too). Refused while a handler runs for it. */
    forget(mailId) {
      return tx(() => {
        if (q(`SELECT 1 FROM delivery WHERE mail_id = ? AND status = 'running'`).get(mailId)) {
          throw new Error(`forget: a handler is running for ${mailId}; try again when it ends`);
        }
        const n = Number(q('DELETE FROM mail WHERE id = ?').run(mailId).changes);
        q('DELETE FROM delivery WHERE mail_id = ?').run(mailId);
        const h = Number(q('DELETE FROM held WHERE id = ?').run(mailId).changes);
        return n + h > 0;
      });
    },
    /**
     * Takes out of the catalog the email received before `before` whose
     * deliveries are all finished (done, dismissed or dead), and the unsorted
     * email the triage gave up on before then. Returns how many of each.
     */
    prune(before) {
      return tx(() => {
        const mails = Number(q(`DELETE FROM mail WHERE received_at < ?
            AND NOT EXISTS (SELECT 1 FROM delivery d WHERE d.mail_id = mail.id AND d.status IN ('pending', 'running'))`).run(before).changes);
        q('DELETE FROM delivery WHERE mail_id NOT IN (SELECT id FROM mail)').run();
        const unsorted = Number(q(`DELETE FROM held WHERE state = 'gave-up' AND received_at < ?`).run(before).changes);
        return { mails, unsorted };
      });
    },

    /** The catalog: mails with their deliveries, newest first. */
    catalog(opts = {}) {
      const known = new Set(['subscriber', 'mailbox', 'text', 'since', 'until', 'status', 'filing', 'limit', 'offset']);
      const bad = Object.keys(opts || {}).filter((k) => !known.has(k));
      if (bad.length) throw new Error(`catalog: unknown option(s) ${bad.join(', ')}; use ${[...known].join(', ')}`);
      const { subscriber = null, mailbox = null, text = null, since = null, until = null, status = null, filing = null, limit = 50, offset = 0 } = opts || {};
      if (status && !STATUSES.has(status)) throw new Error(`catalog: status "${status}" is not one of ${[...STATUSES].join(', ')}`);
      if (filing && !FILINGS.has(filing)) throw new Error(`catalog: filing "${filing}" is not one of ${[...FILINGS].join(', ')}`);
      const where = [];
      const args = [];
      if (since) { where.push('m.received_at >= ?'); args.push(isoDate(since, 'catalog since')); }
      if (until) { where.push('m.received_at < ?'); args.push(isoDate(until, 'catalog until')); }
      if (mailbox) { where.push('m.mailbox = ?'); args.push(mailbox); }
      if (subscriber || status) {
        const sub = [];
        if (subscriber) { sub.push('d.subscriber = ?'); args.push(subscriber); }
        if (status) { sub.push('d.status = ?'); args.push(status); }
        where.push(`EXISTS (SELECT 1 FROM delivery d WHERE d.mail_id = m.id AND ${sub.join(' AND ')})`);
      }
      if (filing === 'done') where.push('m.filed_at IS NOT NULL');
      if (filing === 'waiting') where.push('m.filed_at IS NULL AND m.file_error IS NULL');
      if (filing === 'failed') where.push('m.filed_at IS NULL AND m.file_error IS NOT NULL');
      // each word, anywhere: "power bill" finds a bill from power.example
      for (const word of norm(text || '').split(/\s+/).filter(Boolean)) {
        const like = `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        const has = (col) => `fold(${col}) LIKE ? ESCAPE '\\'`;
        where.push(`(${has('m.subject')} OR ${has('m.from_address')} OR ${has('m.from_name')} OR ${has('m.preview')}
          OR EXISTS (SELECT 1 FROM delivery d WHERE d.mail_id = m.id AND ${has('d.location')}))`);
        args.push(like, like, like, like, like);
      }
      const n = Number(limit);
      const skip = Number(offset);
      const rows = q(`SELECT m.* FROM mail m ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY m.received_at DESC, m.id LIMIT ? OFFSET ?`).all(...args,
        Number.isFinite(n) && n > 0 ? Math.floor(n) : 50, Number.isFinite(skip) && skip > 0 ? Math.floor(skip) : 0);
      return rows.map((m) => ({ ...rowToMail(m), deliveries: store.deliveriesOf(m.id).map(rowToDelivery) }));
    },

    counts() {
      const bySub = q(`SELECT subscriber, status, count(*) AS n FROM delivery GROUP BY subscriber, status ORDER BY subscriber, status`).all();
      const mails = q(`SELECT count(*) AS n, sum(filed_at IS NOT NULL) AS filed,
        sum(filed_at IS NULL AND file_error IS NOT NULL) AS failed FROM mail`).get();
      const held = q(`SELECT state, count(*) AS n FROM held GROUP BY state`).all();
      const unsorted = Object.fromEntries(held.map((r) => [r.state, Number(r.n)]));
      return { mails: Number(mails.n || 0), filed: Number(mails.filed || 0), fileFailed: Number(mails.failed || 0), deliveries: bySub.map((r) => ({ ...r, n: Number(r.n) })), unsorted };
    },
  };
  return store;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * Is a lock still held? `{ live, why }`. Live: a mailroom of this process holds
 * it (its token is in `live`), or its owner beat less than ten minutes ago and,
 * on this machine, still runs.
 */
function lockState(cur, { host = hostName(), now = Date.now(), live = new Set() } = {}) {
  if (!cur) return { live: false, why: 'no lock' };
  if (live.has(cur.token)) return { live: true, why: 'a mailroom in this process holds it' };
  const beat = Date.parse(cur.beat || cur.at);
  const quiet = Number.isNaN(beat) ? Infinity : now - beat;
  const minutes = Number.isFinite(quiet) ? `${Math.round(quiet / 60e3)} min` : 'ever';
  if (cur.host === host) {
    if (cur.pid === process.pid) return { live: false, why: `left by an earlier process with this process id (${cur.pid})` };
    if (!alive(cur.pid)) return { live: false, why: `process ${cur.pid} is gone` };
    if (quiet >= LOCK_STALE_MS) return { live: false, why: `no heartbeat for ${minutes} (process ${cur.pid} is another program now?)` };
    return { live: true, why: `process ${cur.pid} runs and beat ${minutes} ago` };
  }
  if (quiet >= LOCK_STALE_MS) return { live: false, why: `no heartbeat from ${cur.host} for ${minutes}` };
  return { live: true, why: `${cur.host} beat ${minutes} ago` };
}

/** '<mailbox>:<id>' -> mailbox. */
function mailboxOf(id) {
  const s = String(id);
  const i = s.indexOf(':');
  return i > 0 ? s.slice(0, i) : '';
}

function rowToMail(m) {
  let to = [];
  try { to = JSON.parse(m.to_json || '[]'); } catch { to = []; }
  const mailbox = m.mailbox || mailboxOf(m.id);
  return {
    id: m.id,
    mailbox,
    sourceId: mailbox ? m.id.slice(mailbox.length + 1) : m.id,
    receivedAt: m.received_at,
    from: { address: m.from_address || '', name: m.from_name || '' },
    to,
    subject: m.subject || '',
    preview: m.preview || '',
    folder: m.folder || '',
    hasAttachments: !!m.has_attachments,
    webLink: m.web_link,
    matchedBy: m.matched_by,
    filedTo: m.filed_to || null,
    filedAt: m.filed_at ? new Date(Number(m.filed_at)).toISOString() : null,
    fileError: m.file_error || null,
  };
}

function rowToDelivery(d) {
  return {
    subscriber: d.subscriber,
    matchedBy: d.matched_by,
    status: d.status,
    attempts: Number(d.attempts),
    location: d.location || null,
    error: d.error || null,
    doneAt: d.done_at ? new Date(Number(d.done_at)).toISOString() : null,
    nextAt: d.status === 'pending' ? new Date(Number(d.next_at)).toISOString() : null,
  };
}

function rowToHeld(h) {
  return {
    id: h.id,
    mailbox: h.mailbox,
    receivedAt: h.received_at,
    folder: h.folder || null,
    state: h.state,
    tries: Number(h.tries),
    error: h.error || null,
    nextAt: h.next_at ? new Date(Number(h.next_at)).toISOString() : null,
  };
}

const hostName = () => os.hostname();

module.exports = { openStore, rowToMail, rowToDelivery, isoDate, hostName, lockState, mailboxOf, STATUSES, FILINGS, VERSION };
