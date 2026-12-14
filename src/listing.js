'use strict';

/** Listing one mailbox: what its source gives, cleaned, and how to get past a crowded instant. */

const { iso } = require('./util');

const CROWDED = 16;   // a listing grows up to 16 pages when email piles up at one instant
const byTime = (a, b) => a.receivedAt.localeCompare(b.receivedAt) || a.id.localeCompare(b.id);

function createLister({ shutdown, once, overlapMs, maxPerTick }) {
  /** One mailbox's list, cleaned: ids made '<mailbox>:<id>', dates in UTC, oldest first; `through` is how far it looked. */
  async function listFrom(box, since, limit, { known = null, signal = shutdown.signal } = {}) {
    const got = await box.source.list({ since, limit, signal, ...(known ? { known } : {}) });
    const raw = Array.isArray(got) ? got : (got && Array.isArray(got.mails) ? got.mails : []);
    const mails = [];
    for (const m of raw) {
      if (!m || m.id === undefined || m.id === null || m.id === '') continue;
      const t = Date.parse(m.receivedAt);
      if (Number.isNaN(t)) {
        once(`bad-date:${box.name}:${m.id}`, new Error(`the source listed ${m.id} with receivedAt "${m.receivedAt}", not a date; skipped`), { stage: 'list', mailbox: box.name });
        continue;
      }
      mails.push({ ...m, id: `${box.name}:${m.id}`, sourceId: String(m.id), mailbox: box.name, receivedAt: iso(t) });
    }
    mails.sort(byTime);
    let through = mails.length ? mails[mails.length - 1].receivedAt : null;
    if (got && !Array.isArray(got) && got.through && !Number.isNaN(Date.parse(got.through))) {
      const t = iso(Date.parse(got.through));
      if (!through || t > through) through = t;
    }
    // `more`: the source stopped before the end; it says so, or a full page means it
    const more = got && !Array.isArray(got) && typeof got.more === 'boolean' ? got.more : raw.length >= limit;
    if (got && !Array.isArray(got) && Array.isArray(got.skipped)) {
      for (const s of got.skipped) once(`skipped:${box.name}:${s.id}`, new Error(`the source skipped ${s.id}: ${s.error}`), { stage: 'list', mailbox: box.name });
    }
    return { mails, through, more };
  }

  /**
   * Lists from a little before the cursor (`overlapMs`): a mailbox can show an
   * email minutes after the time it says it arrived. What the overlap lists
   * again is in `seen` and is not sorted twice. A full page that ends at or
   * before the cursor would be listed again forever: then the listing starts
   * at the cursor, with a longer page each time, until it gets past it.
   * Nothing before `cursor.from` (the first run, or startFrom) is listed.
   */
  async function listNew(box, cursor, opts) {
    const since = Math.max(Date.parse(cursor.at) - overlapMs, cursor.from ? Date.parse(cursor.from) : -Infinity);
    let got = await listFrom(box, iso(since), maxPerTick, opts);
    let limit = maxPerTick;
    const stuck = () => got.more && (!got.mails.length || (got.through || got.mails[got.mails.length - 1].receivedAt) <= cursor.at);
    while (stuck()) {
      if (limit >= maxPerTick * CROWDED) {
        once(`crowded:${box.name}:${cursor.at}`, new Error(`more than ${limit} emails at ${cursor.at}: the mailbox cannot be read past them; raise maxPerTick`), { stage: 'list', mailbox: box.name });
        break;
      }
      limit *= 2;
      got = await listFrom(box, cursor.at, limit, opts);
    }
    return got;
  }

  return { listFrom, listNew };
}

module.exports = { createLister };
