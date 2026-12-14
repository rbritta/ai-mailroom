#!/usr/bin/env node
'use strict';

/**
 * The catalog and the queue from the command line. Reads and changes only the
 * store: no mailbox, no subscriber code. The read commands open it read-only
 * and never create one. `login` is apart: it needs no store, logs in to one
 * mailbox once and saves the token file that tokenFile() reads.
 */

// node:sqlite still prints an ExperimentalWarning on every run; a command-line
// tool should not, so that one warning (and only that one) is dropped.
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0] && rest[0].type;
  if (type === 'ExperimentalWarning' && /SQLite/i.test(String(warning && warning.message || warning))) return;
  return emitWarning.call(process, warning, ...rest);
};

const fs = require('fs');
const { openStore, isoDate, lockState, STATUSES } = require('../src/store');
const { gmailLogin, outlookLogin, saveToken } = require('../src/login');

const LOGIN_USAGE = `ai-mailroom login gmail --client <client.json> --out <token.json> [--readonly]
       ai-mailroom login outlook --client-id <id> --out <token.json> [--readonly] [--tenant consumers|common|organizations]`;

const HELP = `ai-mailroom - the catalog and the queue of a mailroom store, and a login for a mailbox

Usage: ai-mailroom <command> --db <file> [options]
       ${LOGIN_USAGE}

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
  login gmail --client <client.json> --out <token.json> [--readonly]
                                 logs in to Gmail once in the browser (the client is the JSON of a
                                 "Desktop app" OAuth client) and saves a refresh token to --out
  login outlook --client-id <id> --out <token.json> [--readonly] [--tenant t]
                                 logs in to Outlook.com or Hotmail once with a device code (tenant:
                                 consumers by default, common or organizations) and saves a refresh token
                                 to --out

Mail ids are "<mailbox>:<id>", as list shows them. The database path can also come from
AI_MAILROOM_DB. Options take --name value or --name=value. login needs no --db; --readonly asks
gmail.readonly or Mail.Read, enough when nothing is filed. tokenFile('<token.json>') turns the saved
file into the getToken of gmailSource or graphSource; whoever has the file reads the mailbox.`;

const FLAGS = new Set(['json', 'force', 'filing', 'help', 'readonly']);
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
  login: ['client', 'client-id', 'out', 'readonly', 'tenant'],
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
  const bad = Object.keys(a).filter((k) => k !== '_' && (k !== 'db' || cmd === 'login') && !ALLOWED[cmd].includes(k));
  if (bad.length) { console.error(`ai-mailroom ${cmd}: unknown option(s) ${bad.map((k) => `--${k}`).join(', ')}; see ai-mailroom --help`); return 2; }
  if (cmd === 'login') return login(a);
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

const GMAIL_SCOPES = { modify: 'https://www.googleapis.com/auth/gmail.modify', readonly: 'https://www.googleapis.com/auth/gmail.readonly' };
const OUTLOOK_SCOPES = { modify: ['Mail.ReadWrite', 'offline_access'], readonly: ['Mail.Read', 'offline_access'] };
const TENANT = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;

/** `login gmail|outlook`: one login, its token file, and the line of code that uses it. */
async function login(a) {
  const [, provider, extra] = a._;
  const usage = (why) => { console.error(`ai-mailroom login: ${why}\n\nUsage: ${LOGIN_USAGE}`); return 2; };
  if (!provider) return usage('which mailbox: gmail or outlook');
  if (provider !== 'gmail' && provider !== 'outlook') return usage(`"${provider}" is not gmail or outlook`);
  if (extra) return usage(`"${extra}" is not an option`);
  if (!a.out) return usage('--out <token.json> is required: the file the refresh token is saved to');
  const wrong = (provider === 'gmail' ? ['client-id', 'tenant'] : ['client']).filter((k) => a[k] !== undefined);
  if (wrong.length) return usage(`${wrong.map((k) => `--${k}`).join(', ')} is for login ${provider === 'gmail' ? 'outlook' : 'gmail'}`);
  const mode = a.readonly ? 'readonly' : 'modify';
  let got;
  if (provider === 'gmail') {
    if (!a.client) return usage('--client <client.json> is required: the JSON downloaded for a "Desktop app" OAuth client');
    let client;
    try {
      client = JSON.parse(fs.readFileSync(a.client, 'utf8'));
    } catch (e) {
      // never the parser's message: it would quote the file, which holds the client secret
      throw new Error(e.code === 'ENOENT' ? `--client: no file at ${a.client}` : e.code ? `--client: cannot read ${a.client} (${e.code})` : `--client: ${a.client} is not JSON`);
    }
    got = await gmailLogin({
      client,
      scope: GMAIL_SCOPES[mode],
      onUrl: (url) => console.log('Open this link in a browser logged in to the mailbox (it waits 10 minutes).\n'
        + 'Google may say it has not verified the app: choose Advanced, then go on.\n\n'
        + `${url}\n`),
    });
  } else {
    if (!a['client-id']) return usage('--client-id <id> is required: the Application (client) ID of the app registration');
    const tenant = a.tenant || 'consumers';
    if (!TENANT.test(tenant)) return usage('--tenant is consumers, common, organizations or a tenant id');
    got = await outlookLogin({
      clientId: a['client-id'],
      scopes: OUTLOOK_SCOPES[mode],
      tenant,
      onCode: ({ message }) => console.log(`${message}\nWaiting for the sign-in...`),
    });
  }
  await saveToken(a.out, got);
  const literal = /['\\]/.test(a.out) ? JSON.stringify(a.out) : `'${a.out}'`;
  console.log(`${got.account ? `Logged in as ${got.account}` : 'Logged in'}; saved ${a.out}`);
  console.log(`Use it: ${provider === 'gmail' ? 'gmailSource' : 'graphSource'}({ getToken: tokenFile(${literal}) })`);
  return 0;
}

function main(argv) {
  const fail = (e) => { console.error(`ai-mailroom: ${e.message}`); return 1; };
  try {
    const code = run(args(argv));
    return typeof code === 'number' ? code : code.catch(fail);
  } catch (e) {
    return fail(e);
  }
}

if (require.main === module) Promise.resolve(main(process.argv.slice(2))).then((code) => { process.exitCode = code; });

module.exports = { main };
