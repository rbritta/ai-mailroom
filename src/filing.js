'use strict';

/**
 * Filing: once every delivery of an email is done or dismissed, and the email
 * is sorted, it is moved, tagged or marked read in the mailbox it came from,
 * as the first subscriber that names a filing says. It runs beside the tick
 * and the deliveries, never awaited by them.
 */

const { mailboxesOf, norm } = require('./match');
const { fileFor } = require('./options');
const { msg } = require('./util');

const FILE_DELAYS = [60e3, 10 * 60e3];   // filing is tried at once, after a minute and after ten
const FILE_ATTEMPTS = FILE_DELAYS.length + 1;

function createFiling({ st, boxes, subscribers, locate, report, now, shutdown, isClosed }) {
  /**
   * Checks once that the folders (and, where the source can tell, the
   * categories) the subscribers file into exist, in each mailbox the
   * subscriber can get email from.
   */
  async function checkFolders() {
    for (const s of subscribers.values()) {
      const only = s.mailboxes ? new Set(s.mailboxes.map(norm)) : (s.interest ? null : mailboxesOf(s.match));
      for (const box of boxes.values()) {
        if (only && !only.has(norm(box.name))) continue;
        const f = fileFor(s.file, box.name);
        if (!f) continue;
        const checks = [];
        if (f.folder && typeof box.source.resolveFolder === 'function') checks.push(['folder', f.folder, (x) => box.source.resolveFolder(x)]);
        if (typeof box.source.resolveCategory === 'function') for (const c of f.categories || []) checks.push(['category', c, (x) => box.source.resolveCategory(x)]);
        for (const [kind, name, resolve] of checks) {
          if (box.checked.has(`${kind}:${name}`)) continue;
          box.checked.add(`${kind}:${name}`);
          try { await resolve(name); } catch (e) { report(e, { stage: 'file-check', mailbox: box.name, subscriber: s.name, folder: name }); }
        }
      }
    }
  }

  /** Which filing applies: the first subscriber, in subscription order, that said one. `false` keeps it in place. */
  function filingOf(mailId) {
    const byName = new Map(st.deliveriesOf(mailId).map((d) => [d.subscriber, d]));
    const order = [...subscribers.keys(), ...[...byName.keys()].filter((n) => !subscribers.has(n))];
    for (const name of order) {
      const d = byName.get(name);
      if (!d || d.file_json == null) continue;
      const f = JSON.parse(d.file_json);
      if (f === false) return false;
      if (f && typeof f === 'object') return f;
    }
    return null;
  }

  /** Moves first, then sets categories and read on what was moved: a folder that fails leaves the email as it was. */
  async function apply(mailId, f) {
    const { box, raw } = locate(mailId);
    const src = box.source;
    let id = raw;
    if (f.folder) {
      if (typeof src.move !== 'function') throw new Error(`the ${box.name} source cannot move email`);
      const moved = await src.move(raw, f.folder, { signal: shutdown.signal });
      if (typeof moved === 'string' && moved) id = moved;
    }
    if ((f.categories && f.categories.length) || f.read !== undefined) {
      if (typeof src.update !== 'function') throw new Error(`the ${box.name} source cannot set categories or read`);
      await src.update(id, { categories: f.categories, read: f.read }, { signal: shutdown.signal });
    }
  }

  let running = null;
  let again = false;
  /** Files what is ready; a call while it runs makes it look again when it ends. */
  function fileReady() {
    if (isClosed()) return Promise.resolve();
    if (running) { again = true; return running; }
    running = (async () => {
      do {
        again = false;
        for (const row of st.readyToFile(now(), FILE_ATTEMPTS)) {
          if (isClosed() || shutdown.signal.aborted) return;
          const f = filingOf(row.id);
          if (!f || (!f.folder && !(f.categories && f.categories.length) && f.read === undefined)) { st.filed(row.id, null, now()); continue; }
          try {
            await apply(row.id, f);
            if (isClosed()) return;
            st.filed(row.id, f.folder || null, now());
          } catch (e) {
            if (isClosed()) return;
            const attempts = Number(row.file_attempts) + 1;
            const last = attempts >= FILE_ATTEMPTS;
            st.fileFailed(row.id, msg(e), last ? null : now() + FILE_DELAYS[attempts - 1]);
            report(last ? new Error(`${msg(e)}; filing gave up after ${attempts} tries (retryFiling(mailId) to try again)`) : e,
              { stage: 'file', mailbox: row.mailbox, mailId: row.id, folder: f.folder, attempts });
          }
        }
      } while (again && !isClosed() && !shutdown.signal.aborted);
    })().finally(() => { running = null; });
    return running;
  }

  return {
    checkFolders,
    apply,
    /** Starts filing what is ready, without waiting for it. */
    kick() { if (!isClosed()) fileReady().catch((e) => { if (!isClosed()) report(e, { stage: 'file' }); }); },
    /** The filing run in progress, or null. */
    running: () => running,
  };
}

module.exports = { createFiling };
