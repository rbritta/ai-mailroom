'use strict';

/**
 * Listening rules: which incoming email a subscriber wants.
 *
 * A rule is an object whose fields must all pass (AND); a list of rules passes
 * when any of them does (OR); a function gets the mail and returns a boolean.
 * Within a field, a list passes when any item does. Text is compared without
 * case and without accents, so "Månadsrapport" matches "manadsrapport".
 *
 *   from     '@bank.example' (that domain), 'bank.example' (that domain or a
 *            subdomain), 'bills@bank.example' (that address), 'Bank' (a word in
 *            the address or the display name), or a RegExp tested on the address
 *   to       the same, on any recipient
 *   subject  part of the subject, or a RegExp
 *   text     part of the subject or the preview, or a RegExp
 *   folder   the folder path or its start: 'Inbox/Bills' also takes 'Inbox/Bills/2026'
 *   mailbox  the name the mailbox has in the mailroom's sources ('hotmail', 'gmail')
 *   attachments  true: has attachments; false: has none
 *   not      a rule (or list) that rejects the mail when it passes
 *
 * A sender's display name and address are what the sender wrote: a rule says
 * which email a subscriber wants, it does not prove who sent it.
 */

const norm = (s) => String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
const list = (v) => (Array.isArray(v) ? v : [v]);

/** RegExp.test without the state a /g or /y flag keeps between calls. */
function reTest(re, value) {
  re.lastIndex = 0;
  const ok = re.test(value);
  re.lastIndex = 0;
  return ok;
}

function textPasses(want, value) {
  return list(want).some((w) => {
    if (w instanceof RegExp) return reTest(w, String(value || ''));
    const n = norm(w);
    return !!n && norm(value).includes(n);
  });
}

function addressPasses(want, address, name) {
  const addr = norm(address);
  const domain = addr.includes('@') ? addr.slice(addr.lastIndexOf('@') + 1) : '';
  return list(want).some((w) => {
    if (w instanceof RegExp) return reTest(w, String(address || ''));
    const n = norm(w);
    if (!n) return false;
    if (n.startsWith('@')) return domain === n.slice(1);
    if (n.includes('@')) return addr === n;
    if (n.includes('.')) return domain === n || domain.endsWith(`.${n}`);
    return hasWords(addr, n) || hasWords(norm(name), n);
  });
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** `words` appears in `text` as whole words: 'bank' in 'my bank' or 'bank-alerts', not in 'embankment'. */
function hasWords(text, words) {
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(words)}($|[^\\p{L}\\p{N}])`, 'u').test(text);
}

function folderPasses(want, folder) {
  const f = norm(folder).replace(/\\/g, '/');
  return list(want).some((w) => {
    if (w instanceof RegExp) return reTest(w, String(folder || ''));
    const n = norm(w).replace(/\\/g, '/').replace(/\/+$/, '');
    return !!n && (f === n || f.startsWith(`${n}/`));
  });
}

function mailboxPasses(want, mailbox) {
  const b = norm(mailbox);
  return list(want).some((w) => (w instanceof RegExp ? reTest(w, String(mailbox || '')) : norm(w) === b));
}

const TEXT_FIELDS = new Set(['from', 'to', 'subject', 'text', 'folder', 'mailbox']);
const FIELDS = new Set([...TEXT_FIELDS, 'attachments', 'not']);

/** Throws on a rule that would silently take everything or nothing, or that has a field it cannot read. */
function checkRule(rule, where = 'match') {
  if (typeof rule === 'function') return;
  if (Array.isArray(rule)) {
    if (!rule.length) throw new Error(`${where}: an empty list of rules takes nothing`);
    rule.forEach((r, i) => checkRule(r, `${where}[${i}]`));
    return;
  }
  if (!rule || typeof rule !== 'object' || rule instanceof RegExp) throw new Error(`${where}: a rule is an object, a list of rules or a function`);
  const keys = Object.keys(rule);
  const unknown = keys.filter((k) => !FIELDS.has(k));
  if (unknown.length) throw new Error(`${where}: unknown field(s) ${unknown.join(', ')}; use ${[...FIELDS].join(', ')}`);
  if (!keys.some((k) => k !== 'not')) throw new Error(`${where}: a rule needs at least one condition besides "not" (it would take every mail)`);
  for (const k of keys) {
    const v = rule[k];
    if (v === undefined || v === null) throw new Error(`${where}.${k} is ${v} (a setting that is not set?); a rule with it would take every mail`);
    if (k === 'attachments') {
      if (typeof v !== 'boolean') throw new Error(`${where}.attachments must be true or false`);
    } else if (k === 'not') {
      checkRule(v, `${where}.not`);
    } else {
      const items = list(v);
      if (!items.length) throw new Error(`${where}.${k}: an empty list takes nothing`);
      items.forEach((w, i) => {
        const at = Array.isArray(v) ? `${where}.${k}[${i}]` : `${where}.${k}`;
        if (w instanceof RegExp) return;
        if (typeof w !== 'string') throw new Error(`${at} must be a string or a RegExp`);
        if (!norm(w).replace(/^@/, '')) throw new Error(`${at} is empty; a rule with it would take every mail or none`);
      });
    }
  }
}

/** Does the mail pass the rule? `mail` is the shape the source lists (see README). */
function matches(rule, mail) {
  if (!rule) return false;
  if (typeof rule === 'function') return !!rule(mail);
  if (Array.isArray(rule)) return rule.some((r) => matches(r, mail));
  const has = (k) => Object.prototype.hasOwnProperty.call(rule, k);
  // a field that is there but unset takes nothing (checkRule refuses it at subscribe)
  for (const k of FIELDS) if (has(k) && rule[k] == null) return false;
  const from = mail.from || {};
  if (has('from') && !addressPasses(rule.from, from.address, from.name)) return false;
  if (has('to') && !(mail.to || []).some((t) => addressPasses(rule.to, t.address || t, t.name))) return false;
  if (has('subject') && !textPasses(rule.subject, mail.subject)) return false;
  if (has('text') && !textPasses(rule.text, `${mail.subject || ''}\n${mail.preview || ''}`)) return false;
  if (has('folder') && !folderPasses(rule.folder, mail.folder)) return false;
  if (has('mailbox') && !mailboxPasses(rule.mailbox, mail.mailbox)) return false;
  if (has('attachments') && !!mail.hasAttachments !== !!rule.attachments) return false;
  if (has('not') && matches(rule.not, mail)) return false;
  return true;
}

/** Every mailbox name a rule writes out, in any branch: they must exist in the mailroom. */
function mailboxNames(rule, out = new Set()) {
  if (Array.isArray(rule)) rule.forEach((r) => mailboxNames(r, out));
  else if (rule && typeof rule === 'object' && !(rule instanceof RegExp)) {
    if (rule.mailbox != null) list(rule.mailbox).forEach((w) => { if (typeof w === 'string') out.add(norm(w)); });
    if (rule.not) mailboxNames(rule.not, out);
  }
  return out;
}

/**
 * The mailboxes a rule can take email from: a Set of names when every branch
 * names its mailboxes, or null when some branch takes any mailbox.
 */
function mailboxesOf(rule) {
  if (Array.isArray(rule)) {
    const out = new Set();
    for (const r of rule) { const s = mailboxesOf(r); if (!s) return null; s.forEach((n) => out.add(n)); }
    return out;
  }
  if (!rule || typeof rule !== 'object' || rule instanceof RegExp || rule.mailbox == null) return null;
  const names = list(rule.mailbox);
  if (names.some((w) => typeof w !== 'string')) return null;
  return new Set(names.map(norm));
}

module.exports = { matches, checkRule, norm, mailboxNames, mailboxesOf };
