'use strict';

/**
 * The checks on what createMailroom and subscribe are given: every option is
 * checked when the mailroom is made, not on the first tick, and an unknown one
 * is refused, so a typo does not pass for a default.
 */

const { checkRule, mailboxNames, norm } = require('./match');
const { isoDate } = require('./store');
const { isMs, noop } = require('./util');

const DEFAULT_DELAYS = [60e3, 10 * 60e3, 60 * 60e3];
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const RESERVED = new Set(['folder', 'categories', 'read']);   // a filing's own fields: not mailbox names, so `file` can be keyed by mailbox
const OPTIONS = new Set(['sources', 'store', 'triage', 'triageScope', 'triageTimeoutMs', 'listTimeoutMs', 'retry', 'startFrom',
  'maxPerTick', 'overlapMs', 'timeoutMs', 'onDead', 'onError', 'log', 'now']);
const SUB_KEYS = new Set(['name', 'handle', 'match', 'interest', 'mailboxes', 'file', 'timeoutMs', 'until', 'once', 'onRetire']);
const FILE_KEYS = new Set(['folder', 'categories', 'read']);

/** Throws unless `f` is a filing: false, or { folder, categories, read }. */
function checkFiling(f, where) {
  if (f === undefined || f === false) return;
  if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error(`${where}: a filing is false or { folder, categories, read }`);
  const unknown = Object.keys(f).filter((k) => !FILE_KEYS.has(k));
  if (unknown.length) throw new Error(`${where}: unknown field(s) ${unknown.join(', ')}; use folder, categories, read`);
  if (f.folder !== undefined && (typeof f.folder !== 'string' || !f.folder.trim())) throw new Error(`${where}.folder must be a folder path such as "Inbox/Bills"`);
  if (f.categories !== undefined && (!Array.isArray(f.categories) || f.categories.some((c) => typeof c !== 'string' || !c.trim()))) {
    throw new Error(`${where}.categories must be a list of names`);
  }
  if (f.read !== undefined && typeof f.read !== 'boolean') throw new Error(`${where}.read must be true or false`);
}

/** True when `file` is keyed by mailbox ({ hotmail: {...}, gmail: {...} }) rather than a filing. */
function byMailbox(file) {
  return !!file && typeof file === 'object' && !Array.isArray(file) && Object.keys(file).length > 0
    && Object.keys(file).every((k) => !FILE_KEYS.has(k));
}

/** The filing a subscriber's `file` gives for an email of this mailbox (undefined: none). */
function fileFor(file, mailbox) {
  return byMailbox(file) ? file[mailbox] : file;
}

/** createMailroom's options, checked, with their defaults; `boxes` is Map(name -> mailbox state). */
function readOptions(options = {}) {
  const need = (ok, text) => { if (!ok) throw new Error(`createMailroom: ${text}`); };
  need(options && typeof options === 'object', 'pass { sources, store, ... }');
  const unknownOptions = Object.keys(options).filter((k) => !OPTIONS.has(k));
  need(!unknownOptions.length, `unknown option(s) ${unknownOptions.join(', ')}; use ${[...OPTIONS].join(', ')}`);
  const {
    sources, store, triage = null, triageScope = null, triageTimeoutMs = 5 * 60e3, listTimeoutMs = 10 * 60e3, retry = {}, maxPerTick = 500,
    overlapMs = 10 * 60e3, timeoutMs = 15 * 60e3, onDead = null, onError = null, log, now = () => Date.now(),
  } = options;
  let { startFrom = null } = options;

  need(sources && typeof sources === 'object' && !Array.isArray(sources) && Object.keys(sources).length,
    'sources is required: { name: source }, a name for each mailbox, such as { hotmail: graphSource({ getToken }) }');
  const boxes = new Map();   // name -> { name, source, error, late, checked }
  for (const [name, source] of Object.entries(sources)) {
    need(NAME_RE.test(name), `the mailbox name "${name}" may have letters, digits, - and _ (up to 32, starting with a letter or digit)`);
    need(!RESERVED.has(name.toLowerCase()), `"${name}" cannot name a mailbox (folder, categories and read are a filing's fields)`);
    need([...boxes.keys()].every((b) => b.toLowerCase() !== name.toLowerCase()), `two mailboxes named "${name}" (names ignore case)`);
    need(source && typeof source.list === 'function', `sources.${name} needs list({ since, limit })`);
    boxes.set(name, { name, source, error: null, late: 0, checked: new Set() });
  }
  need(store, 'store (a file path, ":memory:" or an open store) is required');
  need(triage === null || typeof triage === 'function', 'triage must be a function, such as aiTriage({ ask })');
  if (triageScope) checkRule(triageScope, 'createMailroom.triageScope');
  need(isMs(triageTimeoutMs), 'triageTimeoutMs must be a number of ms (0: no limit)');
  need(isMs(listTimeoutMs), 'listTimeoutMs must be a number of ms (0: no limit)');
  need(Number.isInteger(maxPerTick) && maxPerTick >= 1, 'maxPerTick must be a whole number, 1 or more');
  need(isMs(overlapMs), 'overlapMs must be a number of ms, 0 or more');
  need(isMs(timeoutMs), 'timeoutMs must be a number of ms (0: no limit)');
  need(retry && typeof retry === 'object' && !Array.isArray(retry), 'retry must be { delays, maxAttempts }');
  const badRetry = Object.keys(retry).filter((k) => k !== 'delays' && k !== 'maxAttempts');
  need(!badRetry.length, `unknown retry option(s) ${badRetry.join(', ')}; use delays, maxAttempts`);
  const delays = retry.delays === undefined ? DEFAULT_DELAYS : retry.delays;
  need(Array.isArray(delays) && delays.every(isMs), 'retry.delays must be a list of waits in ms');
  const maxAttempts = retry.maxAttempts === undefined ? delays.length + 1 : retry.maxAttempts;
  need(Number.isInteger(maxAttempts) && maxAttempts >= 1, 'retry.maxAttempts must be a whole number, 1 or more');
  need(onDead === null || typeof onDead === 'function', 'onDead must be a function');
  need(onError === null || typeof onError === 'function', 'onError must be a function (error, context)');
  need(typeof now === 'function', 'now must be a function that returns ms');
  need(log === undefined || log === false || log === null || typeof log === 'object', 'log must be an object with info and warn (console works), or false');
  if (startFrom !== null && startFrom !== undefined) startFrom = isoDate(startFrom, 'createMailroom startFrom');

  return { boxes, store, triage, triageScope, triageTimeoutMs, listTimeoutMs, delays, maxAttempts, maxPerTick, overlapMs, timeoutMs, onDead, onError, log, now, startFrom };
}

/**
 * Where the mailroom's words go: notices (info, warn) to `log`; problems to
 * `log.error`, else `log.warn`, else console.warn, so that `log: false` never
 * hides one.
 */
function logSinks(log) {
  const sink = log === undefined ? { warn: console.warn.bind(console) } : (log || {});
  const say = {
    info: typeof sink.info === 'function' ? sink.info.bind(sink) : noop,
    warn: typeof sink.warn === 'function' ? sink.warn.bind(sink) : noop,
  };
  const problem = typeof sink.error === 'function' ? sink.error.bind(sink)
    : typeof sink.warn === 'function' ? sink.warn.bind(sink) : (m) => console.warn(m);
  return { say, problem };
}

/** Throws unless `sub` can be subscribed to a mailroom with these mailboxes and this triage. */
function checkSubscriber(sub, { boxes, triage, subscribers }) {
  if (!sub || typeof sub !== 'object') throw new Error('subscribe: pass { name, handle, match or interest }');
  if (!sub.name || typeof sub.name !== 'string') throw new Error('subscribe: name is required');
  const where = `subscribe "${sub.name}"`;
  const unknown = Object.keys(sub).filter((k) => !SUB_KEYS.has(k));
  if (unknown.length) throw new Error(`${where}: unknown field(s) ${unknown.join(', ')}; use ${[...SUB_KEYS].join(', ')}`);
  if (subscribers.has(sub.name)) throw new Error(`subscribe: "${sub.name}" is already subscribed`);
  if (typeof sub.handle !== 'function') throw new Error(`${where}: handle(mail) is required`);
  if (!sub.match && !sub.interest) throw new Error(`${where}: give match rules, an interest for the AI triage, or both`);
  if (sub.match) {
    checkRule(sub.match, `${where}.match`);
    const names = new Set([...boxes.keys()].map(norm));
    for (const n of mailboxNames(sub.match)) {
      if (!names.has(n)) throw new Error(`${where}.match: no mailbox "${n}" in this mailroom (${[...boxes.keys()].join(', ')})`);
    }
  }
  if (sub.interest !== undefined) {
    if (typeof sub.interest !== 'string' || !sub.interest.trim()) throw new Error(`${where}: interest must be a sentence saying what it wants`);
    if (!triage) throw new Error(`${where}: an interest needs a triage on the mailroom: createMailroom({ triage: aiTriage({ ask }) })`);
  }
  if (sub.mailboxes !== undefined) {
    if (!Array.isArray(sub.mailboxes) || !sub.mailboxes.length) throw new Error(`${where}: mailboxes must be a list of mailbox names, such as ['gmail']`);
    for (const n of sub.mailboxes) {
      if (!boxes.has(n)) throw new Error(`${where}.mailboxes: no mailbox "${n}" in this mailroom (${[...boxes.keys()].join(', ')})`);
    }
  }
  if (byMailbox(sub.file)) {
    for (const [n, f] of Object.entries(sub.file)) {
      if (!boxes.has(n)) throw new Error(`${where}.file: no mailbox "${n}" in this mailroom (${[...boxes.keys()].join(', ')}); a filing has folder, categories, read`);
      checkFiling(f, `${where}.file.${n}`);
    }
  } else checkFiling(sub.file, `${where}.file`);
  if (sub.timeoutMs !== undefined && !isMs(sub.timeoutMs)) throw new Error(`${where}: timeoutMs must be 0 (no limit) or more ms`);
  if (sub.until !== undefined) isoDate(sub.until, `${where}.until`);
  if (sub.once !== undefined && typeof sub.once !== 'boolean') throw new Error(`${where}: once must be true or false`);
  if (sub.onRetire !== undefined && typeof sub.onRetire !== 'function') throw new Error(`${where}: onRetire must be a function`);
  if (sub.until === undefined && (sub.once || sub.onRetire)) throw new Error(`${where}: once and onRetire are for a temporary subscriber: give it until, a date`);
}

/** The mailboxes a subscriber takes email from: its `mailboxes`, or null for all. */
const mailboxesFor = (sub) => (sub.mailboxes ? new Set(sub.mailboxes) : null);

module.exports = { readOptions, logSinks, checkSubscriber, checkFiling, fileFor, mailboxesFor, DEFAULT_DELAYS };
