'use strict';

/**
 * The HTTP part the mailbox sources share: a bearer token from `getToken({
 * refresh, signal })` (asked again once on a 401, and cut by the time limit too), a few requests at a time, retries
 * on 429 and 5xx that honor Retry-After, a time limit per request (counted
 * from when the request leaves, not while it waits its turn), and links
 * followed only on the API's own origin. The caller's signal stops a request,
 * its wait for a turn and its wait before a retry.
 */

const { span, linked } = require('../util');

/** Waits `ms`, or rejects with the signal's reason when it aborts. */
function pause(ms, signal) {
  return new Promise((ok, no) => {
    if (signal && signal.aborted) { no(signal.reason); return; }
    const t = setTimeout(() => { if (signal) signal.removeEventListener('abort', stop); ok(); }, ms);
    const stop = () => { clearTimeout(t); no(signal.reason); };
    if (signal) signal.addEventListener('abort', stop, { once: true });
  });
}

/** `p`, or a rejection with the signal's reason when it aborts first. */
function abortable(p, signal) {
  if (!signal) return p;
  return new Promise((ok, no) => {
    if (signal.aborted) { no(signal.reason); return; }
    const stop = () => no(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    p.then(ok, no).finally(() => signal.removeEventListener('abort', stop));
  });
}

function httpClient({
  name,
  base,
  getToken,
  fetch: doFetch,
  maxConcurrent = 4,
  maxRetryWaitMs = 10 * 60e3,
  timeoutMs = 60e3,
  sleep = pause,
  headers = {},
  retryable = () => false,
}) {
  if (typeof getToken !== 'function') throw new Error(`${name}: getToken({ refresh }) => Promise<string> is required`);
  if (typeof doFetch !== 'function') throw new Error(`${name}: no fetch (Node 22+ has one; or pass fetch)`);
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) throw new Error(`${name}: maxConcurrent must be a whole number, 1 or more`);
  if (typeof timeoutMs !== 'number' || !(timeoutMs >= 0) || !Number.isFinite(timeoutMs)) throw new Error(`${name}: timeoutMs must be a number of ms (0: no limit)`);
  const root = String(base).replace(/\/+$/, '');
  const origin = new URL(root).origin;

  // a mailbox takes a few requests at a time; more come back as 429
  let active = 0;
  const waiting = [];
  async function slot(fn, signal) {
    if (active >= maxConcurrent) {
      await new Promise((ok, no) => {
        const turn = () => { if (signal) signal.removeEventListener('abort', leave); ok(); };
        const leave = () => { const i = waiting.indexOf(turn); if (i >= 0) waiting.splice(i, 1); no(signal.reason); };
        if (signal && signal.aborted) { no(signal.reason); return; }
        waiting.push(turn);
        if (signal) signal.addEventListener('abort', leave, { once: true });
      });
    }
    active++;
    try { return await fn(); } finally {
      active--;
      const next = waiting.shift();
      if (next) next();
    }
  }

  /** The token, or a clear error when getToken gave none (an expired refresh token often gives null). */
  async function token(refresh, signal) {
    // a getToken that hangs (a token endpoint that does not answer) is cut by the same time limit
    const t = await abortable(Promise.resolve().then(() => getToken({ refresh, signal })), signal);
    if (typeof t !== 'string' || !t) throw new Error(`${name}: getToken returned ${t === '' ? 'an empty string' : String(t)}, not an access token (is the login or refresh token still valid?)`);
    return t;
  }

  async function call(method, url, body, { signal = null, refreshed = false, attempt = 0 } = {}) {
    const full = url.startsWith('http') ? url : root + url;
    if (new URL(full).origin !== origin) throw new Error(`${name}: a link to ${new URL(full).origin}, not ${origin}; not followed`);
    const where = `${name} ${method} ${full.replace(root, '').split('?')[0]}`;
    let res;
    let text;
    let timedOut = false;
    await slot(async () => {
      // the time limit starts once the request has its turn; a timer of our own, which keeps the process alive
      const own = linked(signal);
      const timer = timeoutMs ? setTimeout(() => { timedOut = true; own.abort(new Error('timeout')); }, timeoutMs) : null;
      try {
        res = await doFetch(full, {
          method,
          headers: { Authorization: `Bearer ${await token(refreshed, own.signal)}`, ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: own.signal,
        });
        text = res.status === 204 ? '' : await res.text();
      } catch (e) {
        if (timedOut && !(signal && signal.aborted)) throw new Error(`${where}: no answer in ${span(timeoutMs)}`);
        throw e;
      } finally {
        clearTimeout(timer);
        own.dispose();
      }
    }, signal);
    if (res.status === 401 && !refreshed) return call(method, url, body, { signal, refreshed: true, attempt });
    if (([429, 500, 502, 503, 504].includes(res.status) || retryable(res.status, text)) && attempt < 3) {
      const header = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
      const wait = header > 0 ? header * 1000 : 2 ** attempt * 1000;
      if (wait <= maxRetryWaitMs) {
        await sleep(wait, signal);
        return call(method, url, body, { signal, refreshed, attempt: attempt + 1 });
      }
    }
    if (!res.ok) {
      let detail = text.slice(0, 300);
      try { detail = JSON.parse(text).error.message || detail; } catch { /* keep the text */ }
      const e = new Error(`${where}: ${res.status} ${detail}`);
      e.status = res.status;
      throw e;
    }
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${where}: ${res.status}, but the answer is not JSON: ${text.slice(0, 120)}`);
    }
  }
  return call;
}

/** Throws on an option a source does not know, or a number that is not one. */
function checkSourceOptions(name, options, known, numbers) {
  const bad = Object.keys(options || {}).filter((k) => !known.includes(k));
  if (bad.length) throw new Error(`${name}: unknown option(s) ${bad.join(', ')}; use ${known.join(', ')}`);
  for (const [k, min] of Object.entries(numbers)) {
    const v = options[k];
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < min)) throw new Error(`${name}: ${k} must be a number, ${min} or more`);
  }
}

module.exports = { httpClient, pause, checkSourceOptions };
