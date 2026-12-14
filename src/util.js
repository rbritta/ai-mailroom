'use strict';

/** Small helpers the mailroom's parts share. */

const noop = () => {};
const isMs = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const msg = (e) => String((e && e.message) || e);
const span = (ms) => (ms < 1000 ? `${ms} ms` : ms < 120e3 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60e3)} min`);
const iso = (ms) => new Date(ms).toISOString();

/**
 * A signal of its own that also aborts when `parent` does. Unlike
 * AbortSignal.any, it lets go of the parent on `dispose()`, so a long-lived
 * parent (the mailroom's shutdown) does not hold on to every call made under it.
 */
function linked(parent) {
  const ac = new AbortController();
  const follow = () => ac.abort(parent.reason);
  if (parent) {
    if (parent.aborted) follow();
    else parent.addEventListener('abort', follow, { once: true });
  }
  return {
    signal: ac.signal,
    abort: (reason) => ac.abort(reason),
    dispose: () => { if (parent) parent.removeEventListener('abort', follow); },
  };
}

/**
 * Runs `start(signal)` with a time limit. Past `ms` (0: none) its signal is
 * aborted and the run fails with `onTimeout()`; when `shutdown` aborts, the
 * signal is aborted and the run fails with the shutdown's reason. The timer is
 * referenced, so a hung call still ends, and close() with it. With `graceMs`,
 * a run whose signal the time limit aborted has that long to return what it
 * has (a triage gives the batches it finished) before it fails.
 */
async function withLimit(start, { ms, shutdown, onTimeout, graceMs = 0 }) {
  const own = linked(shutdown);
  const run = Promise.resolve().then(() => start(own.signal));
  run.catch(noop);   // settled after the race is decided: not an unhandled rejection
  let t = null;
  let off = noop;
  const ended = new Promise((_, no) => {
    if (ms) {
      t = setTimeout(() => {
        const e = onTimeout();
        own.abort(e);
        if (graceMs) t = setTimeout(() => no(e), graceMs);
        else no(e);
      }, ms);
    }
    const stop = () => no(shutdown.reason);
    if (shutdown.aborted) stop();
    else { shutdown.addEventListener('abort', stop, { once: true }); off = () => shutdown.removeEventListener('abort', stop); }
  });
  try {
    return await Promise.race([run, ended]);
  } finally {
    clearTimeout(t);
    off();
    own.dispose();
  }
}

module.exports = { noop, isMs, msg, span, iso, linked, withLimit };
