'use strict';

/**
 * Temporary subscribers: one with `until` takes the email received before that
 * time and then retires; with `once` it retires as soon as one email is done.
 *
 * The retirement is written in the store under the subscriber's name with its
 * `until`, so the code that subscribes it may stay in place: subscribed again
 * with the same `until` (every restart does), it stays retired. Another
 * `until` is a new subscription.
 */

const { withLimit, span } = require('./util');

const keyOf = (name) => `retired:${name}`;

function createTemporary({ st, subscribers, now, report, say, overlapMs, timeoutMs, shutdown, stopped, busy }) {
  const retired = new Set();   // names retired in this process or before it: nothing more is queued for them

  /** Subscribing: true when this subscriber (same name, same `until`) has already retired and told so. */
  function alreadyOver(entry) {
    const rec = entry.until ? st.getMeta(keyOf(entry.name)) : null;
    if (!rec || rec.until !== entry.until) { retired.delete(entry.name); return false; }
    retired.add(entry.name);
    if (rec.told) return true;
    entry.over = rec;   // the process stopped before onRetire was done: it is called again
    return false;
  }

  /** Another `until` under the name: the old retirement no longer says anything. */
  function begin(entry) { if (!entry.over) st.deleteMeta(keyOf(entry.name)); }

  const recordOf = (entry, reason) => ({ reason, until: entry.until, at: new Date(now()).toISOString(), told: false });

  /** Writes a `once` subscriber's finished delivery and its retirement together: a crash cannot keep one without the other. */
  function finish(entry, mailId, result) {
    const rec = recordOf(entry, 'done');
    st.doneAndRetire(mailId, entry.name, result, now(), { key: keyOf(entry.name), rec });
    over(entry, rec);
  }

  function over(entry, rec) {
    entry.over = rec;
    retired.add(entry.name);
    say.info(`[ai-mailroom] ${entry.name} retired (${rec.reason === 'done' ? 'its email is done' : `nothing more to wait for after ${entry.until}`})`);
  }

  /**
   * Retires the ones whose time is over: past `until` (and the overlap, for
   * email that shows up late), with every mailbox they take read to the end,
   * nothing of theirs still to be sorted and no delivery waiting.
   */
  function expire(reads, t) {
    const due = [...subscribers.values()].filter((s) => s.until && !s.over && t >= Date.parse(s.until) + overlapMs);
    if (!due.length) return;
    const waiting = new Set(st.waitingSubscribers());
    const unread = new Set(reads.filter((r) => r.failed || r.more).map((r) => r.box.name));
    const unsorted = st.unsorted().filter((u) => u.state !== 'gave-up');
    for (const s of due) {
      const takes = (box) => !s.mailboxes || s.mailboxes.includes(box);
      if (waiting.has(s.name) || busy.has(s.name) || [...unread].some(takes)) continue;
      if (s.interest && unsorted.some((u) => takes(u.mailbox) && u.receivedAt < s.until)) continue;
      const rec = recordOf(s, 'expired');
      st.setMeta(keyOf(s.name), rec);
      over(s, rec);
    }
  }

  /** Calls onRetire of the ones that retired, beside the tick; one that fails is called again on the next tick. */
  function tell() {
    for (const s of subscribers.values()) {
      const key = `${s.name}\u0000retire`;
      if (!s.over || busy.has(key)) continue;
      const { reason, until, at } = s.over;
      const limit = s.timeoutMs !== undefined ? s.timeoutMs : timeoutMs;
      const run = withLimit(
        (signal) => Promise.resolve().then(() => s.onRetire && s.onRetire({ name: s.name, reason, until, at }, { signal })),
        { ms: limit, shutdown: shutdown.signal, onTimeout: () => new Error(`onRetire timed out after ${span(limit)}`) },
      ).then(() => {
        if (stopped()) return;
        st.setMeta(keyOf(s.name), { ...s.over, told: true });
        if (subscribers.get(s.name) === s) subscribers.delete(s.name);
      }).catch((e) => { if (!shutdown.signal.aborted) report(e, { stage: 'onRetire', subscriber: s.name }); })
        .finally(() => busy.delete(key));
      busy.set(key, run);
    }
  }

  return { alreadyOver, begin, finish, expire, tell, isRetired: (name) => retired.has(name) };
}

module.exports = { createTemporary };
