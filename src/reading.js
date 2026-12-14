'use strict';

/**
 * Reading the mailboxes: each one's first run or what is new since its cursor,
 * all at once, each under listTimeoutMs; the hourly look back for email that
 * showed up late; and, once the email is sorted, moving each cursor and
 * letting go of what `seen` no longer needs.
 */

const { createLister } = require('./listing');
const { msg, span, iso, withLimit } = require('./util');

const SWEEP_EVERY_MS = 60 * 60e3;      // every hour, each mailbox's last day is listed again,
const SWEEP_MS = 24 * 60 * 60e3;       // for email that showed up later than the overlap allows

function createReader({ st, boxes, shutdown, once, report, say, overlapMs, maxPerTick, startFrom, listTimeoutMs }) {
  const { listFrom, listNew } = createLister({ shutdown, once, overlapMs, maxPerTick });

  /**
   * One mailbox: its first run, or what is new since its cursor. `signal` is
   * aborted when the mailbox takes longer than listTimeoutMs; nothing is
   * written after that.
   */
  async function readBox(box, t, signal) {
    const key = `cursor:${box.name}`;
    const gone = () => { if (signal.aborted) throw signal.reason; };
    let cursor = st.getMeta(key);
    if (!cursor) {
      if (startFrom) {
        cursor = { at: startFrom, from: startFrom };
        st.setMeta(key, cursor);
        st.setMeta(`sweep:${box.name}`, t);
      } else {
        // first run: what is in the mailbox is the past. The overlap window is listed
        // once (which also checks that the source works) and marked seen, so only
        // email that arrives from now on is sorted.
        const at = iso(t);
        const { mails } = await listFrom(box, iso(t - overlapMs), maxPerTick, { signal });
        gone();
        st.markSeen(mails.filter((m) => m.receivedAt <= at));
        st.setMeta(key, { at, from: at });
        st.setMeta(`sweep:${box.name}`, t);
        say.info(`[ai-mailroom] ${box.name}: first run, reading email from ${at} on`);
        return { box, first: true };
      }
    }
    const got = await listNew(box, cursor, { known: known(box), signal });
    gone();
    const fresh = got.mails.filter((m) => !st.isSeen(m.id));
    const late = fresh.filter((m) => m.receivedAt < cursor.at).length + await sweep(box, cursor, t, fresh, signal);
    gone();
    box.late += late;
    return { box, cursor, ...got, fresh, late };
  }

  /** readBox with the mailbox's time limit: one mailbox that hangs does not hold the others. */
  const readLimited = (box, t) => withLimit((signal) => readBox(box, t, signal), {
    ms: listTimeoutMs,
    shutdown: shutdown.signal,
    onTimeout: () => new Error(`the mailbox did not answer in ${span(listTimeoutMs)} (listTimeoutMs)`),
  });

  /** What the store has already seen of a mailbox, by the source's own id: a source may skip reading it again. */
  const known = (box) => (rawId) => st.isSeen(`${box.name}:${rawId}`);

  /**
   * Once an hour, the mailbox's last day is listed again. Email that is
   * neither seen nor held there arrived later than the overlap allows (a
   * quarantine released, a slow server): it is sorted now, with the rest, and
   * counted as late. Adds it to `fresh`; returns how many.
   */
  async function sweep(box, cursor, t, fresh, signal) {
    const key = `sweep:${box.name}`;
    const last = st.getMeta(key);
    if (last === null) { st.setMeta(key, t); return 0; }
    if (t - last < SWEEP_EVERY_MS) return 0;
    st.setMeta(key, t);
    const edge = iso(Date.parse(cursor.at) - overlapMs);
    const from = iso(Math.max(t - SWEEP_MS, Date.parse(cursor.from || cursor.at)));
    if (from >= edge) return 0;
    let swept;
    try { swept = await listFrom(box, from, maxPerTick, { known: known(box), signal }); } catch (e) { if (!signal.aborted) report(e, { stage: 'sweep', mailbox: box.name }); return 0; }
    const have = new Set(fresh.map((m) => m.id));
    const late = swept.mails.filter((m) => m.receivedAt < edge && !have.has(m.id) && !st.isSeen(m.id) && !st.getHeld(m.id) && !st.hasMail(m.id));
    if (late.length) {
      fresh.push(...late);
      say.warn(`[ai-mailroom] ${box.name}: ${late.length} email(s) showed up more than ${span(overlapMs)} after their time; sorted now (raise overlapMs if this repeats)`);
    }
    if (swept.more) once(`sweep-full:${box.name}`, new Error(`the hourly look back over the last day listed only ${maxPerTick} emails; email that shows up very late may be missed (raise maxPerTick)`), { stage: 'sweep', mailbox: box.name });
    return late.length;
  }

  /**
   * Held email of a mailbox that the listing should have shown and did not
   * (deleted, or moved where the mailroom does not read) is parked now: it no
   * longer holds the cursor, and it is fetched by id at once to settle it.
   */
  function parkVanished(r, t) {
    if (!r.through) return;
    const listed = new Set(r.mails.map((m) => m.id));
    for (const h of st.heldIn(r.box.name)) {
      if (listed.has(h.id) || h.received_at > r.through) continue;   // listed, or past where the listing stopped
      st.park(h.id, t);
    }
  }

  /** Every mailbox at once; one that fails or hangs is reported and comes back as `{ box, failed }`. */
  function readAll(t) {
    return Promise.all([...boxes.values()].map((box) => readLimited(box, t).then(
      (r) => { box.error = null; return r; },
      (e) => {
        box.error = msg(e);
        if (!shutdown.signal.aborted) report(e, { stage: 'list', mailbox: box.name });
        return { box, failed: e };
      })));
  }

  /**
   * Each cursor moves past what was read, but not past an email the triage
   * still holds. `seen` is kept for a day, so the hourly look back knows what
   * it has seen; a mailbox that failed this tick keeps its own, for when it is
   * read again.
   */
  function moveCursors(reads, t) {
    for (const r of reads) {
      if (!r.cursor) continue;
      parkVanished(r, t);
      let target = r.through;
      const heldAt = st.oldestHeld(r.box.name);
      if (heldAt && (!target || heldAt < target)) target = heldAt;
      const at = target && target > r.cursor.at ? target : r.cursor.at;
      if (at !== r.cursor.at) st.setMeta(`cursor:${r.box.name}`, { ...r.cursor, at });
    }
    let oldest = null;
    for (const [name, at] of Object.entries(st.cursors())) if (boxes.has(name) && at && (!oldest || at < oldest)) oldest = at;
    if (oldest) st.pruneSeen(iso(Math.min(Date.parse(oldest) - 2 * overlapMs - 60e3, t - SWEEP_MS - 2 * overlapMs)));
  }

  return { readAll, moveCursors, listFrom };
}

module.exports = { createReader };
