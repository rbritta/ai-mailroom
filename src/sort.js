'use strict';

/**
 * Who wants each email: every subscriber's rules first, then one triage for
 * the subscribers with an `interest` that no rule gave the email to.
 */

const { matches } = require('./match');
const { span, withLimit } = require('./util');
const { mailboxesFor } = require('./options');

const GRACE_MS = 5e3;

/** An error that is not about the email (the model down, out of time): a parked email does not count it as a try. */
function general(e) {
  const err = e instanceof Error ? e : new Error(String(e));
  err.general = true;
  return err;
}

function createSorter({ triage, triageScope, triageTimeoutMs, shutdown, once, report }) {
  /** Runs the triage with a time limit and a signal that close() and the limit abort. */
  function askTriage(mails, subs) {
    return withLimit((signal) => triage(mails, subs, { signal }), {
      ms: triageTimeoutMs,
      shutdown: shutdown.signal,
      // out of time, the triage is stopped and has a few seconds to give what it finished
      graceMs: Math.min(GRACE_MS, triageTimeoutMs),
      onTimeout: () => general(new Error(`the triage did not answer in ${span(triageTimeoutMs)}`)),
    });
  }

  /**
   * Rules first, per subscriber (a rule that throws is reported and counts as
   * "no"). Then, for each mail, the subscribers with an interest that no rule
   * gave it to go to the triage, if the mail is in `triageScope`. Returns
   * Map(id -> { rule: [names], ai: [names], error }).
   */
  return async function sort(mails, subs) {
    const decided = new Map();
    const takes = new Map(subs.map((s) => [s.name, mailboxesFor(s)]));
    // a temporary subscriber takes only what was received before its `until`
    const takesFrom = (s, m) => { const only = takes.get(s.name); return (!only || only.has(m.mailbox)) && !(s.until && m.receivedAt >= s.until); };
    for (const m of mails) {
      const rule = [];
      for (const s of subs) {
        if (!s.match || !takesFrom(s, m)) continue;
        try { if (matches(s.match, m)) rule.push(s.name); } catch (e) {
          once(`match:${s.name}:${e.message}`, new Error(`the rule threw: ${e.message}`), { stage: 'match', subscriber: s.name, mailId: m.id });
        }
      }
      decided.set(m.id, { rule, ai: [], error: null });
    }
    const curious = subs.filter((s) => s.interest);
    if (!triage || !curious.length) return decided;
    const inScope = (m) => {
      if (!triageScope) return true;
      try { return matches(triageScope, m); } catch (e) { once(`scope:${e.message}`, e, { stage: 'triage-scope' }); return false; }
    };
    // an email goes to the model only if a subscriber that takes its mailbox, and that no rule gave it to, may want it
    const open = (m, s) => takesFrom(s, m) && !decided.get(m.id).rule.includes(s.name);
    const toAsk = mails.filter((m) => curious.some((s) => open(m, s)) && inScope(m));
    if (!toAsk.length) return decided;

    let picked;
    try {
      picked = await askTriage(toAsk, curious);
      if (!(picked instanceof Map)) throw new Error('triage must return a Map(mailId -> [names])');
    } catch (e) {
      const err = general(e);
      picked = new Map(toAsk.map((m) => [m.id, err]));
    }
    const names = new Set(curious.map((s) => s.name));
    const asked = new Set(toAsk.map((m) => m.id));
    const byId = new Map(toAsk.map((m) => [m.id, m]));
    let failed = 0;
    let firstError = null;
    for (const [id, v] of picked) {
      if (!asked.has(id)) { once(`triage-id:${id}`, new Error(`triage answered for an email it was not asked about (${id})`), { stage: 'triage' }); continue; }
      const d = decided.get(id);
      if (v instanceof Error) { d.error = v; failed++; firstError = firstError || v; continue; }
      if (!Array.isArray(v)) { d.error = new Error('triage gave something other than a list of names'); failed++; firstError = firstError || d.error; continue; }
      const unknown = v.filter((n) => !names.has(n));
      if (unknown.length) once(`triage-names:${unknown.join(',')}`, new Error(`triage named subscriber(s) that have no interest or do not exist: ${unknown.join(', ')}`), { stage: 'triage' });
      const m = byId.get(id);
      d.ai = [...new Set(v.filter((n) => names.has(n) && open(m, subs.find((s) => s.name === n))))];
    }
    if (failed && !shutdown.signal.aborted) report(firstError, { stage: 'triage', count: failed });
    return decided;
  };
}

module.exports = { createSorter, general };
