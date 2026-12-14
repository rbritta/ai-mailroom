#!/usr/bin/env node
'use strict';

/**
 * The catalog and the queue from the command line. Reads and changes only the
 * store: no mailbox, no subscriber code. The read commands open it read-only
 * and never create one.
 */

// node:sqlite still prints an ExperimentalWarning on every run; a command-line
// tool should not, so that one warning (and only that one) is dropped.
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0] && rest[0].type;
  if (type === 'ExperimentalWarning' && /SQLite/i.test(String(warning && warning.message || warning))) return;
  return emitWarning.call(process, warning, ...rest);
};

const { openStore, isoDate, lockState, STATUSES } = require('../src/store');

const HELP = `ai-mailroom - the catalog and the queue of a mailroom store

Usage: ai-mailroom <command> --db <file> [options]

Commands:
  status [--json]                mails, deliveries by subscriber and status, unsorted email, the cursor of
                                 each mailbox, the lock
  list [--subscriber s] [--mailbox m] [--text t] [--status s] [--since date] [--until date]
       [--limit n] [--offset n] [--json]
                                 the catalog, newest first: what came in, who took it, where it went
  dead [--mailbox m] [--since date] [--until date] [--limit n] [--offset n] [--json]
                                 deliveries that gave up, with the error
  unfiled [--mailbox m] [--since date] [--until date] [--limit n] [--offset n] [--json]
                                 email whose filing failed (retrying or given up), with the error
  unsorted [--json]              email the AI triage could not sort yet (id, time, folder, error)
  retry <mail-id> <subscriber> [--force]
                                 puts a dead, dismissed or waiting delivery back in the queue, attempts
                                 reset (--force: a done one too); it runs on the mailroom's next tick
  retry <mail-id> --filing       tries the filing of an email again
  dismiss <mail-id> <subscriber> gives a dead or waiting delivery up, so the email can be filed
  forget <mail-id>               takes one email out of the catalog for good
  prune --before <date>          takes out the email received before that date whose deliveries are all
                                 finished, and the unsorted email the triage gave up on
  unlock [--force]               removes the lock of a mailroom that is gone; a live one needs --force

Mail ids are "<mailbox>:<id>", as list shows them. The database path can also come from
AI_MAILROOM_DB. Options take --name value or --name=value.`;

const FLAGS = new Set(['json', 'force', 'filing', 'help']);
const ALLOWED = {
  status: ['json'],
  list: ['subscriber', 'mailbox', 'text', 'status', 'since', 'until', 'limit', 'offset', 'json'],
  dead: ['mailbox', 'since', 'until', 'limit', 'offset', 'json'],
  unfiled: ['mailbox', 'since', 'until', 'limit', 'offset', 'json'],
  unsorted: ['json'],
  retry: ['force', 'filing'],
  dismiss: [],
  forget: [],
  prune: ['before'],
  unlock: ['force'],
};
const READ_ONLY = new Set(['status', 'list', 'dead', 'unfiled', 'unsorted']);

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { out.help = true; continue; }
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const eq = a.indexOf('=');
    const k = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (eq > 0) out[k] = a.slice(eq + 1);
    else if (FLAGS.has(k)) out[k] = true;
    else {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`--${k} needs a value`);
      out[k] = v;
      i++;
    }
  }
  return out;
}

// a stranger's subject or sender may carry terminal control codes (ESC sequences): they print as '?'
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const short = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').replace(CONTROL, '?').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const count = (v, what) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${what} must be a whole number`);
  return n;
};

function line(m) {
  const d = m.deliveries.map((x) => `${x.subscriber}:${x.status}${x.location ? ` -> ${x.location}` : ''}${x.error && x.status !== 'done' ? ` (${short(x.error, 60)})` : ''}`).join('; ');
  const filed = m.filedTo ? ` [filed: ${m.filedTo}]` : (m.fileError ? ` [filing: ${short(m.fileError, 50)}]` : '');
  return `${m.receivedAt.slice(0, 16).replace('T', ' ')}  ${short(m.from.address, 32).padEnd(32)}  ${short(m.subject, 50).padEnd(50)}  ${d}${filed}\n    id: ${m.id}`;
}

function run(a) {
  const cmd = a._[0];
  if (!cmd || a.help || cmd === 'help') { console.log(HELP); return 0; }
  if (!ALLOWED[cmd]) { console.error(`ai-mailroom: unknown command "${cmd}"\n\n${HELP}`); return 2; }
  const bad = Object.keys(a).filter((k) => k !== '_' && k !== 'db' && !ALLOWED[cmd].includes(k));
  if (bad.length) { console.error(`ai-mailroom ${cmd}: unknown option(s) ${bad.map((k) => `--${k}`).join(', ')}; see ai-mailroom --help`); return 2; }
  const file = a.db || process.env.AI_MAILROOM_DB;
  if (!file) { console.error('ai-mailroom: --db <file> is required (or AI_MAILROOM_DB)'); return 2; }
  const since = a.since ? isoDate(a.since, '--since') : null;
  const until = a.until ? isoDate(a.until, '--until') : null;
  const limit = a.limit === undefined ? 50 : count(a.limit, '--limit');
  if (limit < 1) throw new Error('--limit must be a number above 0');
  const offset = a.offset === undefined ? 0 : count(a.offset, '--offset');
  if (a.status && !STATUSES.has(a.status)) throw new Error(`--status is one of ${[...STATUSES].join(', ')}`);
  const st = openStore(file, READ_ONLY.has(cmd) ? { readOnly: true } : { mustExist: true });
  try {
    if (cmd === 'status') {
      const c = st.counts();
      const cursors = st.cursors();
      const lock = st.getMeta('lock');
      const state = lock ? lockState(lock) : null;
      if (a.json) { console.log(JSON.stringify({ ...c, cursors, lock: lock && { ...lock, live: state.live, why: state.why } }, null, 2)); return 0; }
      console.log(`mails: ${c.mails} (filed: ${c.filed}${c.fileFailed ? `, filing failed: ${c.fileFailed} (see unfiled)` : ''})`);
      for (const d of c.deliveries) console.log(`  ${d.subscriber.padEnd(24)} ${d.status.padEnd(9)} ${d.n}`);
      const un = Object.entries(c.unsorted).map(([k, v]) => `${k}: ${v}`).join(', ');
      if (un) console.log(`unsorted: ${un}`);
      const names = Object.keys(cursors);
      if (!names.length) console.log('cursor: (not started)');
      for (const n of names) console.log(`cursor ${n}: ${cursors[n]}`);
      if (lock) console.log(`open by: process ${lock.pid} on ${lock.host} since ${lock.at} (${state.live ? 'live' : 'gone'}: ${state.why})`);
      return 0;
    }
    if (cmd === 'list' || cmd === 'dead' || cmd === 'unfiled') {
      const rows = st.catalog({
        subscriber: a.subscriber || null, mailbox: a.mailbox || null, text: a.text || null, since, until,
        status: cmd === 'dead' ? 'dead' : (a.status || null), filing: cmd === 'unfiled' ? 'failed' : null, limit, offset,
      });
      if (a.json) { console.log(JSON.stringify(rows, null, 2)); return 0; }
      if (!rows.length) { console.log('nothing'); return 0; }
      for (const m of rows) console.log(line(m));
      return 0;
    }
    if (cmd === 'unsorted') {
      const rows = st.unsorted();
      if (a.json) { console.log(JSON.stringify(rows, null, 2)); return 0; }
      if (!rows.length) { console.log('nothing'); return 0; }
      for (const h of rows) console.log(`${h.receivedAt.slice(0, 16).replace('T', ' ')}  ${h.state.padEnd(8)} tries: ${h.tries}  ${short(h.folder, 24).padEnd(24)}  ${short(h.error, 60)}\n    id: ${h.id}`);
      return 0;
    }
    if (cmd === 'retry') {
      const [, mailId, subscriber] = a._;
      if (mailId && a.filing && !subscriber) {
        const n = st.retryFiling(mailId);
        console.log(n ? `filing of ${mailId} will be tried on the next tick` : 'no such email waiting to be filed');
        return n ? 0 : 1;
      }
      if (!mailId || !subscriber || a.filing) { console.error('ai-mailroom retry <mail-id> <subscriber> [--force]  |  retry <mail-id> --filing'); return 2; }
      const n = st.retry(mailId, subscriber, Date.now(), { force: !!a.force });
      if (n) { console.log(`queued again: ${subscriber} for ${mailId}`); return 0; }
      const d = st.getDelivery(mailId, subscriber);
      console.log(!d ? 'no such delivery' : d.status === 'done' ? 'that delivery is done; --force runs it again' : `that delivery is ${d.status}`);
      return 1;
    }
    if (cmd === 'dismiss') {
      const [, mailId, subscriber] = a._;
      if (!mailId || !subscriber) { console.error('ai-mailroom dismiss <mail-id> <subscriber>'); return 2; }
      const n = st.dismiss(mailId, subscriber, Date.now());
      console.log(n ? `dismissed: ${subscriber} for ${mailId}` : 'no dead or waiting delivery like that');
      return n ? 0 : 1;
    }
    if (cmd === 'forget') {
      const [, mailId] = a._;
      if (!mailId) { console.error('ai-mailroom forget <mail-id>'); return 2; }
      const done = st.forget(mailId);
      console.log(done ? `forgot ${mailId}` : 'no such email');
      return done ? 0 : 1;
    }
    if (cmd === 'prune') {
      if (!a.before) { console.error('ai-mailroom prune --before <date>'); return 2; }
      const r = st.prune(isoDate(a.before, '--before'));
      console.log(`took out ${r.mails} email(s) and ${r.unsorted} unsorted one(s) received before ${a.before}`);
      return 0;
    }
    if (cmd === 'unlock') {
      const lock = st.getMeta('lock');
      if (!lock) { console.log('the store has no lock'); return 0; }
      const state = lockState(lock);
      if (state.live && !a.force) {
        console.error(`the lock is live: process ${lock.pid} on ${lock.host} since ${lock.at} (${state.why}). `
          + 'Stop that mailroom, or pass --force if you know it is gone; two mailrooms on one store run handlers twice.');
        return 1;
      }
      st.deleteMeta('lock');
      console.log(`removed the lock of process ${lock.pid} on ${lock.host} (since ${lock.at}; ${state.why})`);
      return 0;
    }
    return 2;
  } finally {
    st.close();
  }
}

function main(argv) {
  try {
    return run(args(argv));
  } catch (e) {
    console.error(`ai-mailroom: ${e.message}`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { main };
