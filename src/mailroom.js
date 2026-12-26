'use strict';

/**
 * The mailroom: one reader for one or more mailboxes, one queue, many subscribers.
 *
 * Each tick:
 *   1. starts the deliveries that are due, so a retry does not wait for the
 *      mailboxes or the triage;
 *   2. lists, in every mailbox at once, what arrived since that mailbox's
 *      cursor (headers and preview only). A mailbox that fails is reported and
 *      the others go on;
 *   3. sorts it all together: each subscriber's rules, then one AI triage for
 *      the subscribers with an `interest` that no rule gave the email to. Email
 *      nobody wants is dropped and never written down;
 *   4. writes the wanted email to the catalog with one delivery per subscriber
 *      and starts them, without waiting: a slow subscriber does not hold the
 *      mailboxes or the other subscribers;
 *   5. files the email whose deliveries are all finished (folder, categories,
 *      read), in the mailbox it came from, also without the tick waiting.
 *
 * An email's id in the mailroom is '<mailbox>:<the id its source gave>'.
 */

const { rowToMail, isoDate, openStore } = require('./store');
const { readOptions, logSinks, checkSubscriber, checkFiling, fileFor, DEFAULT_DELAYS } = require('./options');
const { holdStore, refuseOpen } = require('./lock');
const { createSorter } = require('./sort');
const { createReader } = require('./reading');
const { createFiling } = require('./filing');
const { createTemporary } = require('./temporary');
const { isMs, msg, span, iso, withLimit } = require('./util');

const HOLD_TICKS = 6;                  // ticks an email the triage cannot sort holds its mailbox's cursor
const PARK_EVERY_MS = 60 * 60e3;       // then it is tried on its own, every hour,
const PARK_TRIES = 24;                 // for a day

function createMailroom(options = {}) {
  const {
    boxes, store, triage, triageScope, triageTimeoutMs, listTimeoutMs, delays, maxAttempts, maxPerTick, overlapMs, timeoutMs,
    onDead, onError, log, now, startFrom,
  } = readOptions(options);
  const { say, problem } = logSinks(log);

  const ownsStore = typeof store === 'string';
  if (ownsStore) refuseOpen(store);
  const st = openStore(store);
  const lock = holdStore(st, {
    ownsStore,
    warn: (m) => say.warn(m),
    onLost: () => lost(),
  });
  /** Another process took the lock (unlock --force, or it took this one for dead): the store is theirs now. */
  function lost() {
    once('lock-lost', new Error('another process took this store\'s lock (unlock --force?); this mailroom starts and writes nothing more: close it'), { stage: 'lock' });
    closing = true;
    stop();
  }
  /** False once another process took the lock: then nothing more is written. */
  const owns = () => lock.held() || (lost(), false);

  const subscribers = new Map();
  const busy = new Map();       // subscriber -> promise of its running loop
  const inFlight = new Set();   // "mailId\0subscriber" of handlers still running (one that timed out may still be)
  const reported = new Set();   // one-time warnings already given
  const shutdown = new AbortController();   // aborted when close() stops waiting
  let ticking = null;
  let timer = null;
  let wakeTimer = null;
  let every = null;             // start()'s options, while started
  let closing = false;          // close() was called: nothing new is started
  let closed = false;
  let closingDone = null;

  const report = (error, context) => {
    if (onError) { try { onError(error, context); } catch { /* the reporter must not break the mailroom */ } return; }
    const who = `${context.mailbox ? ` ${context.mailbox}` : ''}${context.subscriber ? ` (${context.subscriber})` : ''}`;
    problem(`[ai-mailroom] ${context.stage}${who}: ${msg(error)}`);
  };
  const once = (key, error, context) => { if (!reported.has(key)) { reported.add(key); report(error, context); } };
  const waitFor = (attempt) => delays[Math.min(Math.max(attempt, 1) - 1, delays.length - 1)] || 0;
  const usable = (what) => { if (closing) throw new Error(`${what}: the mailroom is closed`); };
  const readable = (what) => { if (closed) throw new Error(`${what}: the mailroom is closed`); };

  // deliveries a stopped process left running: back to the queue, or dead if that was the last attempt
  {
    const { requeued, dead } = st.releaseRunning({ maxAttempts, now: now(), waitFor });
    if (requeued.length) say.warn(`[ai-mailroom] ${requeued.length} delivery(ies) left running by a stopped process go back to the queue`);
    for (const d of dead) {
      const error = new Error(`${d.error} (attempt ${d.attempts} of ${maxAttempts})`);
      report(error, { stage: 'deliver', subscriber: d.subscriber, mailId: d.mail_id, attempts: Number(d.attempts), dead: true });
      if (onDead) {
        const mail = st.getMail(d.mail_id);
        Promise.resolve().then(() => onDead({ subscriber: d.subscriber, mail: mail && rowToMail(mail), error, attempts: Number(d.attempts) }))
          .catch((e2) => report(e2, { stage: 'onDead', subscriber: d.subscriber, mailId: d.mail_id }));
      }
    }
    const gone = Object.keys(st.cursors()).filter((n) => !boxes.has(n));
    if (gone.length) say.warn(`[ai-mailroom] the store has read mailbox(es) ${gone.join(', ')}, which are not in sources (renamed?); their email can be listed but not read or filed`);
  }

  /** '<mailbox>:<id>' -> the mailbox and the source's own id. */
  function locate(mailId) {
    const s = String(mailId);
    const i = s.indexOf(':');
    const box = i > 0 ? boxes.get(s.slice(0, i)) : null;
    if (!box) throw new Error(`"${s}" is not an email of this mailroom's mailboxes (${[...boxes.keys()].join(', ')}); ids are "<mailbox>:<id>"`);
    return { box, raw: s.slice(i + 1) };
  }

  function subscribe(sub) {
    usable('subscribe');
    checkSubscriber(sub, { boxes, triage, subscribers });
    const entry = { ...sub };
    if (sub.until !== undefined) entry.until = isoDate(sub.until, `subscribe "${sub.name}".until`);
    if (temporary.alreadyOver(entry)) return () => false;
    temporary.begin(entry);
    subscribers.set(sub.name, entry);
    return () => {
      if (subscribers.get(entry.name) !== entry) return false;
      subscribers.delete(entry.name);
      return true;
    };
  }

  /** The mail a handler gets: the catalog row plus lazy access to the body, attachments and headers. */
  function mailFor(row, delivery, signal) {
    const mail = rowToMail(row);
    if (delivery) mail.matchedBy = delivery.matched_by;
    const from = (fn, empty) => async () => {
      const { box, raw } = locate(mail.id);
      return typeof box.source[fn] === 'function' ? box.source[fn](raw, { signal }) : empty;
    };
    mail.body = from('body', '');
    mail.attachments = from('attachments', []);
    mail.headers = from('headers', []);
    return mail;
  }

  // ── 2-4. ingest ─────────────────────────────────────────────────────────────

  const sort = createSorter({ triage, triageScope, triageTimeoutMs, shutdown, once, report });
  const reader = createReader({ st, boxes, shutdown, once, report, say, overlapMs, maxPerTick, startFrom, listTimeoutMs });

  const temporary = createTemporary({ st, subscribers, now, report, say, overlapMs, timeoutMs, shutdown, busy, stopped: () => closed || !owns() });

  /** The subscribers email is sorted for: not the retired ones whose onRetire is still to be called. */
  const active = () => [...subscribers.values()].filter((s) => !s.over);
  // one may have retired while the triage ran
  const deliveriesOf = (d) => [...d.rule.map((name) => ({ name, by: 'rule' })), ...d.ai.map((name) => ({ name, by: 'ai' }))]
    .filter(({ name }) => !temporary.isRetired(name));

  /** Writes what was decided for one mail; returns true when it entered the catalog. */
  function record(m, d, t, { sorted }) {
    const deliveries = deliveriesOf(d);
    if (deliveries.length) { st.addMail(m, deliveries, { sorted }, t); return true; }
    if (sorted && st.hasMail(m.id)) st.markSorted(m.id);
    return false;
  }

  async function ingest() {
    if (!active().length) {
      once('no-subscribers', new Error('no subscribers yet: the mailboxes are not read until one subscribes'), { stage: 'ingest' });
      return { listed: 0, entered: 0, idle: true };
    }
    const t = now();
    const reads = await reader.readAll(t);
    const fresh = reads.flatMap((r) => r.fresh || []);
    const decided = fresh.length ? await sort(fresh, active()) : new Map();
    // closing stopped the triage: nothing is recorded, and the next run lists this email again
    if (closed || shutdown.signal.aborted || !owns()) return { listed: 0, entered: 0, closed: true };

    let entered = 0;
    let held = 0;
    const done = [];
    for (const m of fresh) {
      const d = decided.get(m.id);
      if (d.error) {
        const h = st.hold(m, msg(d.error));
        if (record(m, d, t, { sorted: false })) entered++;
        if (Number(h.tries) >= HOLD_TICKS) {
          // it has held the cursor long enough: park it, so the mailbox moves on, and try it alone later.
          // It stays unsorted, so it is not filed until the triage has decided.
          st.park(m.id, t + PARK_EVERY_MS);
          done.push(m);
          report(new Error(`an email could not be sorted in ${HOLD_TICKS} ticks (${h.error}); it is parked and tried again every hour`),
            { stage: 'triage-park', mailbox: m.mailbox, mailId: m.id });
        } else held++;
      } else {
        if (record(m, d, t, { sorted: true })) entered++;
        st.unhold(m.id);
        done.push(m);
      }
    }
    st.markSeen(done);

    reader.moveCursors(reads, t);
    temporary.expire(reads, t);

    const out = { listed: reads.reduce((n, r) => n + (r.mails ? r.mails.length : 0), 0), entered };
    if (held) out.held = held;
    const late = reads.reduce((n, r) => n + (r.late || 0), 0);
    if (late) out.late = late;
    if (reads.some((r) => r.first)) out.first = true;
    const failed = reads.filter((r) => r.failed);
    if (failed.length) out.error = failed.map((r) => `${r.box.name}: ${msg(r.failed)}`).join('; ');
    return out;
  }

  /**
   * Parked email, tried again: the source gives its headers again by id, and
   * the due ones go to the triage together, so a model that is down costs a
   * few calls, not one per email. A failure that is not the email's own (the
   * model down, the triage out of time or calls) does not count as a try.
   */
  async function retryParked() {
    const due = st.parkedDue(now());
    if (!due.length) return;
    const batch = [];
    for (const h of due) {
      if (closing) return;
      const t = now();
      let box;
      let raw;
      try { ({ box, raw } = locate(h.id)); } catch (e) { once(`parked-box:${h.mailbox}`, e, { stage: 'triage-park', mailbox: h.mailbox }); continue; }
      if (typeof box.source.get !== 'function') {
        once(`parked-no-get:${box.name}`, new Error('email is parked and this source cannot fetch one by id; use replay(name, { since }) to sort it again'), { stage: 'triage-park', mailbox: box.name });
        continue;
      }
      let m;
      try { m = await box.source.get(raw, { signal: shutdown.signal }); } catch (e) { if (!closing) report(e, { stage: 'triage-park', mailbox: box.name, mailId: h.id }); continue; }
      if (closed || !owns()) return;
      if (!m) {
        // deleted, or moved where the mailroom does not read: nothing left to sort or to file
        st.unhold(h.id);
        if (st.hasMail(h.id)) { st.markSorted(h.id); st.filed(h.id, null, t, 'gone from the mailbox before it was sorted'); }
        continue;
      }
      // sorted as it was first listed: the folder is the one it arrived in
      batch.push({ h, mail: { ...m, id: h.id, sourceId: raw, mailbox: box.name, folder: h.folder || m.folder, receivedAt: iso(Date.parse(m.receivedAt)) } });
    }
    if (!batch.length) return;
    const decided = await sort(batch.map((b) => b.mail), active());
    if (closed || shutdown.signal.aborted || !owns()) return;
    const t = now();
    for (const { h, mail } of batch) {
      const d = decided.get(mail.id);
      if (!d.error) { record(mail, d, t, { sorted: true }); st.unhold(h.id); continue; }
      const tries = d.error.general ? Number(h.tries) : Number(h.tries) + 1;
      const gaveUp = tries >= HOLD_TICKS + PARK_TRIES;
      st.park(h.id, t + PARK_EVERY_MS, { tries, error: msg(d.error), gaveUp });
      if (gaveUp) {
        // the rules' deliveries stand; the email is filed as they say
        if (st.hasMail(h.id)) st.markSorted(h.id);
        report(new Error(`gave up sorting an email after ${tries} tries (${msg(d.error)}); see unsorted()`), { stage: 'triage-park', mailbox: mail.mailbox, mailId: h.id });
      }
    }
  }

  // ── deliveries ──────────────────────────────────────────────────────────────

  /**
   * When a handler asked to see the email again (`later`: a Date, an ISO time or
   * epoch ms), in ms; null when it did not. A time that is not one throws: the
   * delivery fails, so the mistake is seen and retried instead of lost.
   */
  function laterOf(out, sub) {
    if (!out || typeof out !== 'object' || out.later === undefined || out.later === null) return null;
    const v = out.later;
    const t = v instanceof Date ? v.getTime() : typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
    if (!Number.isFinite(t)) throw new Error(`${sub.name}: the handler returned later: ${JSON.stringify(v)}, which is not a time (a Date, an ISO time or epoch ms)`);
    return t;
  }

  /** What a handler returned: { where, file, later }, a string (where), or nothing. */
  function readResult(out, sub, mailbox) {
    let where = null;
    let file = fileFor(sub.file, mailbox);
    if (typeof out === 'string') where = out;
    else if (out && typeof out === 'object') {
      const unknown = Object.keys(out).filter((k) => k !== 'where' && k !== 'file' && k !== 'later');
      if (unknown.length) once(`result:${sub.name}:${unknown.join(',')}`, new Error(`the handler returned ${unknown.join(', ')}, which the mailroom does not read; return { where, file, later }`), { stage: 'deliver', subscriber: sub.name });
      if (out.where !== undefined && out.where !== null) where = String(out.where);
      if (out.file !== undefined) {
        try { checkFiling(out.file, `${sub.name}: the handler's file`); file = out.file; } catch (e) { report(e, { stage: 'deliver', subscriber: sub.name }); }
      }
    } else if (out !== undefined && out !== null) {
      report(new Error(`the handler returned ${typeof out}; return { where, file, later }, a string or nothing`), { stage: 'deliver', subscriber: sub.name });
    }
    return { where, file };
  }

  /**
   * Runs the handler with an AbortSignal. Past the subscriber's timeout it
   * counts as a failure; when close() stops waiting, the signal is aborted too.
   */
  function runHandler(sub, row, d, attempt) {
    const limit = sub.timeoutMs !== undefined ? sub.timeoutMs : timeoutMs;
    const key = `${row.id}\u0000${sub.name}`;
    return withLimit((signal) => {
      const mail = mailFor(row, d, signal);
      const run = Promise.resolve().then(() => sub.handle(mail, { signal, attempt }));
      inFlight.add(key);
      // a handler that timed out may still run: its retry waits for it, and starts when it ends
      const ended = () => { inFlight.delete(key); wake(); };
      run.then(ended, ended);
      return run;
    }, { ms: limit, shutdown: shutdown.signal, onTimeout: () => new Error(`timed out after ${span(limit)}`) });
  }

  async function deliverOne(sub, d) {
    const row = st.getMail(d.mail_id);
    const attempt = Number(d.attempts);   // counted by claim
    try {
      const out = await runHandler(sub, row, d, attempt);
      if (closed || !owns()) return;
      const later = laterOf(out, sub);
      const { where, file } = readResult(out, sub, row.mailbox);
      if (later !== null) {
        // the same email again then, the attempt not counted; a time already past is a second from now
        const at = Math.max(later, now() + 1000);
        st.later(d.mail_id, sub.name, { nextAt: at, location: where });
        say.info(`[ai-mailroom] ${sub.name} later (${new Date(at).toISOString()}): ${row.subject}${where ? ` -> ${where}` : ''}`);
        return;
      }
      if (sub.once) temporary.finish(sub, d.mail_id, { location: where, file });
      else st.done(d.mail_id, sub.name, { location: where, file }, now());
      say.info(`[ai-mailroom] ${sub.name} done: ${row.subject}${where ? ` -> ${where}` : ''}`);
    } catch (e) {
      if (closed || !owns()) return;
      if (shutdown.signal.aborted && e === shutdown.signal.reason) { st.requeue(d.mail_id, sub.name, now()); return; }
      const dead = attempt >= maxAttempts;
      st.failed(d.mail_id, sub.name, { error: msg(e), nextAt: now() + waitFor(attempt), dead });
      report(e, { stage: 'deliver', subscriber: sub.name, mailId: d.mail_id, attempts: attempt, dead });
      if (dead && onDead) {
        try { await onDead({ subscriber: sub.name, mail: rowToMail(row), error: e, attempts: attempt }); } catch (e2) { report(e2, { stage: 'onDead', subscriber: sub.name, mailId: d.mail_id }); }
      }
    }
  }

  function skipFor(name) {
    const out = [];
    for (const k of inFlight) { const [id, s] = k.split('\u0000'); if (s === name) out.push(id); }
    return out;
  }

  function startDeliveries() {
    if (closing) return;
    for (const name of st.dueSubscribers(now())) {
      const sub = subscribers.get(name);
      if (!sub || sub.over || busy.has(name)) continue;
      const loop = (async () => {
        // stops when the mailroom closes, or this subscriber is removed (or replaced under its name)
        const next = () => (closing || sub.over || subscribers.get(name) !== sub ? null : st.claim(name, now(), skipFor(name)));
        for (let d = next(); d; d = next()) {
          await deliverOne(sub, d);
          kickFiling();
        }
      })().catch((e) => { if (!closed) report(e, { stage: 'deliver-loop', subscriber: name }); })
        .finally(() => {
          busy.delete(name);
          if (sub.over && !closing) temporary.tell();
          // replaced under its name while it ran: the new one takes over now, not on the next tick
          if (!closing && subscribers.has(name) && subscribers.get(name) !== sub) startDeliveries();
          wake();
        });
      busy.set(name, loop);
    }
  }

  /** While started, a retry due before the next tick is started on time. */
  function wake() {
    if (!every || closing) return;
    clearTimeout(wakeTimer);
    wakeTimer = null;
    let next;
    try { next = st.nextDue([...inFlight]); } catch { return; }
    if (next === null) return;
    const wait = Math.max(0, next - now());
    if (wait >= every.everyMs) return;   // the next tick comes first
    wakeTimer = setTimeout(() => { wakeTimer = null; try { startDeliveries(); } catch (e) { if (!closing) report(e, { stage: 'deliver' }); } }, wait + 5);
    if (!every.keepAlive && wakeTimer.unref) wakeTimer.unref();
  }

  /** Deliveries waiting for a subscriber that is not subscribed (renamed or removed): reported once per name. */
  function orphans() { return st.waitingSubscribers().filter((n) => !subscribers.has(n)); }
  function checkOrphans() {
    for (const n of orphans()) {
      once(`orphan:${n}`, new Error(`deliveries for "${n}" are waiting, but no subscriber has that name (renamed or removed?): subscribe it again, or dismiss(mailId, "${n}")`), { stage: 'orphan', subscriber: n });
    }
  }

  const filer = createFiling({ st, boxes, subscribers, locate, report, now, shutdown, isClosed: () => closed || !owns() });
  const kickFiling = () => filer.kick();

  // ── the tick ────────────────────────────────────────────────────────────────

  function tick() {
    if (closing) return Promise.resolve({ listed: 0, entered: 0, closed: true });
    if (ticking) return ticking;
    ticking = (async () => {
      const step = async (stage, fn) => { if (closing) return; try { await fn(); } catch (e) { if (!closing) report(e, { stage }); } };
      await step('deliver', startDeliveries);
      let r = { listed: 0, entered: 0 };
      try { r = await ingest(); } catch (e) { if (!closing) report(e, { stage: 'ingest' }); r.error = msg(e); }
      await step('triage-park', retryParked);
      await step('file-check', filer.checkFolders);
      await step('deliver', () => { checkOrphans(); startDeliveries(); });
      await step('onRetire', temporary.tell);
      kickFiling();
      wake();
      return r;
    })().finally(() => { ticking = null; });
    return ticking;
  }

  /** Waits until no tick, delivery or filing is running (tests, a run that ends, a clean shutdown). */
  async function drain() {
    while (busy.size || ticking || filer.running()) await Promise.allSettled([...busy.values(), ticking, filer.running()].filter(Boolean));
  }

  /**
   * Reads the mailboxes again from `since` (or only `mailbox`) for one
   * subscriber and queues what it wants. A mail the subscriber already has is
   * left alone.
   */
  async function replay(name, { since, limit = 2000, mailbox = null } = {}) {
    usable('replay');
    const sub = subscribers.get(name);
    if (!sub) throw new Error(`replay: "${name}" is not subscribed`);
    if (sub.over) throw new Error(`replay: "${name}" has retired`);
    if (!since) throw new Error('replay: since (a date) is required');
    const from = isoDate(since, 'replay since');
    if (!Number.isInteger(limit) || limit < 1) throw new Error('replay: limit must be a whole number, 1 or more');
    if (mailbox !== null && !boxes.has(mailbox)) throw new Error(`replay: no mailbox "${mailbox}" (${[...boxes.keys()].join(', ')})`);
    const out = { listed: 0, queued: 0, unsorted: 0, truncated: false, through: null };
    for (const box of mailbox ? [boxes.get(mailbox)] : boxes.values()) {
      const { mails, more } = await reader.listFrom(box, from, limit);
      if (closing) break;
      const decided = await sort(mails, [sub]);
      if (shutdown.signal.aborted || !owns()) break;
      const t = now();
      for (const m of mails) {
        const d = decided.get(m.id);
        if (d.error) { out.unsorted++; continue; }
        const deliveries = deliveriesOf(d);
        // an email the triage still holds for the others stays unsorted, so it is not filed before they are decided
        const h = st.getHeld(m.id);
        if (deliveries.length) out.queued += st.addMail(m, deliveries, { sorted: !h || h.state === 'gave-up' }, t);
      }
      out.listed += mails.length;
      if (more && mails.length) {
        // run it again from here: what the subscriber already has is left alone
        const last = mails[mails.length - 1].receivedAt;
        out.truncated = true;
        if (!out.through || last < out.through) out.through = last;
        report(new Error(`replay listed the first ${limit} emails from ${from}, up to ${last}; run it again with since: '${last}', or pass a larger limit`), { stage: 'replay', mailbox: box.name, subscriber: name });
      }
    }
    startDeliveries();
    return out;
  }

  function start({ everyMs = 5 * 60e3, keepAlive = true } = {}) {
    usable('start');
    if (!isMs(everyMs) || everyMs <= 0) throw new Error('start: everyMs must be more than 0');
    if (timer) return;
    every = { everyMs, keepAlive };
    tick();
    timer = setInterval(() => { tick(); }, everyMs);
    if (!keepAlive && timer.unref) timer.unref();
  }
  function stop() {
    if (timer) clearInterval(timer);
    clearTimeout(wakeTimer);
    timer = null;
    wakeTimer = null;
    every = null;
  }

  /**
   * Stops the timer and starts nothing new. Waits up to `graceMs` for what
   * runs; then aborts the handlers' signals and stops waiting for them: their
   * deliveries go back to the queue without counting the attempt (a handler
   * that ignores its signal may then run again, next time). Closes the store
   * if the mailroom opened it.
   */
  function close({ graceMs = 10e3 } = {}) {
    if (!isMs(graceMs)) return Promise.reject(new Error('close: graceMs must be a number of ms, 0 or more'));
    if (closingDone) return closingDone;
    closing = true;
    stop();
    closingDone = (async () => {
      const settled = drain();
      let t = null;
      await Promise.race([settled, new Promise((ok) => { t = setTimeout(ok, graceMs); })]);
      clearTimeout(t);
      if (busy.size || ticking || filer.running()) {
        shutdown.abort(new Error('the mailroom is closing'));
        await drain();
      }
      closed = true;
      lock.release();
      if (ownsStore) st.close();
      // A source with a connection of its own (IMAP) logs out.
      await Promise.all([...boxes.values()].map(async ({ name, source }) => {
        if (typeof source.close !== 'function') return;
        try { await source.close(); } catch (e) { report(e, { stage: 'close', mailbox: name }); }
      }));
    })();
    return closingDone;
  }

  const kick = (n) => { if (n) kickFiling(); return n; };
  return {
    subscribe,
    tick,
    drain,
    replay,
    start,
    stop,
    close,
    mailboxes: () => [...boxes.keys()],
    catalog: (opts) => { readable('catalog'); return st.catalog(opts); },
    status: () => {
      readable('status');
      const cursors = st.cursors();
      return {
        ...st.counts(),
        mailboxes: Object.fromEntries([...boxes.values()].map((b) => [b.name, { cursor: cursors[b.name] || null, error: b.error, late: b.late }])),
        subscribers: active().map((s) => s.name),
        retired: st.retired(),
        orphans: orphans(),
      };
    },
    unsorted: () => { readable('unsorted'); return st.unsorted(); },
    retry: (mailId, subscriber, { force = false } = {}) => {
      usable('retry');
      if (!subscribers.has(subscriber)) throw new Error(`retry: "${subscriber}" is not subscribed`);
      if (subscribers.get(subscriber).over) throw new Error(`retry: "${subscriber}" has retired`);
      const n = st.retry(mailId, subscriber, now(), { force });
      if (n) startDeliveries();
      return n;
    },
    dismiss: (mailId, subscriber) => { usable('dismiss'); return kick(st.dismiss(mailId, subscriber, now())); },
    retryFiling: (mailId) => { usable('retryFiling'); return kick(st.retryFiling(mailId)); },
    /** Files a mail now (e.g. a bill once it is paid), whatever its subscribers said. */
    file: async (mailId, f = {}) => {
      usable('file');
      checkFiling(f, 'file');
      if (!f || (!f.folder && !(f.categories && f.categories.length) && f.read === undefined)) throw new Error('file: say a folder, categories or read');
      await filer.apply(mailId, f);
      if (!closed && st.hasMail(mailId)) st.filed(mailId, f.folder || null, now());
    },
    /** Takes one email out of the catalog for good. */
    forget: (mailId) => { usable('forget'); return st.forget(String(mailId)); },
    /** Takes out of the catalog the finished email received before `before`. */
    prune: ({ before } = {}) => { usable('prune'); return st.prune(isoDate(before, 'prune before')); },
    store: st,
  };
}

module.exports = { createMailroom, checkFiling, DEFAULT_DELAYS };
