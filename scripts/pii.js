'use strict';
// Detectors for personal data in text, used by the publication guard (copied from ai-crashtest, MIT:
// https://github.com/rbritta/ai-crashtest).
// Each finds candidates with a pattern and, where the format has one, confirms them with its checksum,
// so an order number does not pass for a card.

const digits = (s) => String(s).replace(/\D/g, '');

/** Luhn checksum, used by payment card numbers. */
function luhn(number) {
  const ds = digits(number);
  let total = 0;
  for (let i = 0; i < ds.length; i++) {
    let d = Number(ds[ds.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    total += d;
  }
  return ds.length > 0 && total % 10 === 0;
}

/** The two check digits of a Brazilian CPF (taxpayer id). */
function cpfValid(value) {
  const ds = digits(value);
  if (ds.length !== 11 || /^(\d)\1{10}$/.test(ds)) return false;
  const check = (len) => {
    let total = 0;
    for (let i = 0; i < len; i++) total += Number(ds[i]) * (len + 1 - i);
    const rest = (total * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  return check(9) === Number(ds[9]) && check(10) === Number(ds[10]);
}

/** IBAN mod-97 check. */
function ibanValid(value) {
  const s = String(value).replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  let rest = 0;
  for (const ch of moved) {
    const n = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of n) rest = (rest * 10 + Number(d)) % 97;
  }
  return rest === 1;
}

const DETECTORS = {
  email: {
    label: 'email address',
    pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  },
  phone: {
    label: 'phone number',
    // international or local formats with at least 10 digits, E.164 as APIs return it (a plus and the digits), and
    // the number of a wa.me chat link; plain long numbers are left to the others
    pattern: /(?<![\d.][\s.-]?)(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|\d{2,4}[\s.-])\d{3,5}[\s.-]?\d{4}\b(?![\s.-]?\d)|(?<![\w+])\+\d{10,15}\b|(?<=wa\.me\/\+?)\d{10,15}\b/g,
    confirm: (m) => digits(m).length >= 10 && digits(m).length <= 15,
  },
  card: {
    label: 'payment card number',
    pattern: /(?<![\d.])\b(?:\d[ -]?){12,18}\d\b(?![.,]?\d)/g,
    confirm: (m) => digits(m).length >= 13 && digits(m).length <= 19 && luhn(m),
  },
  ssn: {
    label: 'US social security number',
    pattern: /(?<![\d.-])\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b(?![.-]?\d)/g,
  },
  cpf: {
    label: 'Brazilian CPF',
    pattern: /(?<![\d.])\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b(?![.-]?\d)/g,
    confirm: cpfValid,
  },
  iban: {
    label: 'IBAN',
    pattern: /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){2,7}(?:\s?[A-Z0-9]{1,4})?\b/g,
    confirm: ibanValid,
  },
};

/**
 * Finds personal data in `text`. `kinds` limits the detectors (default: all); `allow` lists values that
 * are fine to show (the user's own email, the store's phone), compared without spaces or punctuation.
 * Returns `[{ kind, label, value }]`.
 */
function findPII(text, { kinds = Object.keys(DETECTORS), allow = [] } = {}) {
  const allowed = new Set(allow.map((v) => String(v).toLowerCase().replace(/[\s().-]/g, '')));
  for (const kind of kinds) {
    if (!DETECTORS[kind]) throw new Error(`unknown PII kind "${kind}"; known: ${Object.keys(DETECTORS).join(', ')}`);
  }
  const found = [];
  const seen = new Set();
  const claimed = []; // spans already taken by a detector that checks its match, so a card is not also a phone
  const overlaps = (a, b) => claimed.some(([x, y]) => a < y && x < b);
  const ordered = PRECEDENCE.filter((k) => kinds.includes(k));
  for (const kind of ordered) {
    const d = DETECTORS[kind];
    for (const m of String(text || '').matchAll(d.pattern)) {
      const value = m[0].trim();
      const start = m.index;
      const end = m.index + m[0].length;
      const key = value.toLowerCase().replace(/[\s().-]/g, '');
      if (allowed.has(key) || seen.has(`${kind}:${key}`) || overlaps(start, end)) continue;
      if (d.confirm && !d.confirm(value)) continue;
      seen.add(`${kind}:${key}`);
      claimed.push([start, end]);
      found.push({ kind, label: d.label, value });
    }
  }
  return found;
}

// the detectors with the strictest confirmation claim their text first
const PRECEDENCE = ['card', 'iban', 'cpf', 'ssn', 'email', 'phone'];

module.exports = { findPII, luhn, cpfValid, ibanValid, DETECTORS };
