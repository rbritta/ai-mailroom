'use strict';
// Scores the triage on eval/cases.js, without calling a model: each recording in eval/recordings/ (made
// by record.js) is replayed through the real aiTriage, and a rules-only baseline is scored next to them.
//
//   node eval/run.js           prints the table
//   node eval/run.js --check   fails when the table in README.md is not this one, or a recording was made
//                              with another prompt than the one aiTriage sends today
//
// Per subscriber, precision is the share of what it got that it wanted, and recall the share of what it
// wanted that it got, with the counts behind them (right, wrong, missed): with four reports, one miss is
// 25%. "Nobody" is the share of unwanted email that went to nobody.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { aiTriage, SYSTEM } = require('../src/triage');
const { matches } = require('../src/match');
const { subscribers, emails, groups } = require('./cases');

const DIR = path.join(__dirname, 'recordings');
const README = path.join(__dirname, '..', 'README.md');
const promptHash = () => crypto.createHash('sha256').update(SYSTEM).digest('hex').slice(0, 12);

/** Scores answers (Map id -> names[] | Error) against the labels. */
function score(answers, cases = emails, subs = subscribers) {
  const per = Object.fromEntries(subs.map((s) => [s.name, { tp: 0, fp: 0, fn: 0 }]));
  let nobodyRight = 0;
  let nobodyAll = 0;
  let exact = 0;
  let errors = 0;
  for (const c of cases) {
    const got = answers.has(c.id) ? answers.get(c.id) : [];   // aiTriage leaves out what nobody wants
    if (got instanceof Error) errors++;
    const names = new Set(Array.isArray(got) ? got : []);
    for (const s of subs) {
      const want = c.want.includes(s.name);
      const has = names.has(s.name);
      if (want && has) per[s.name].tp++;
      else if (has) per[s.name].fp++;
      else if (want) per[s.name].fn++;
    }
    if (!c.want.length) { nobodyAll++; if (!names.size && Array.isArray(got)) nobodyRight++; }
    if (Array.isArray(got) && names.size === c.want.length && c.want.every((n) => names.has(n))) exact++;
  }
  const ratio = (a, b) => (b ? a / b : 1);
  return {
    subscribers: Object.fromEntries(Object.entries(per).map(([n, { tp, fp, fn }]) => [n, { precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn), tp, fp, fn }])),
    nobody: ratio(nobodyRight, nobodyAll),
    exact: ratio(exact, cases.length),
    errors,
    total: cases.length,
  };
}

/** What rules alone would do: one plain rule per subscriber, the kind a person writes first. */
const BASELINE_RULES = {
  ledger: { text: ['amount due', 'is due', 'due by', 'due on', 'invoice', 'bill'] },
  receipts: { text: ['receipt', 'order', 'total', 'you paid', 'charged'] },
  travel: { text: ['flight', 'booking', 'reservation', 'check-in', 'itinerary', 'train', 'rental'] },
  reports: { from: 'research.example', subject: 'report' },
};
function baseline(cases = emails) {
  return new Map(cases.map((c) => [c.id, Object.keys(BASELINE_RULES).filter((n) => matches(BASELINE_RULES[n], c))]));
}

/** Replays a recording through aiTriage: the same prompts, answered from the file. */
async function replay(rec, cases = emails) {
  const byPrompt = new Map(rec.calls.map((c) => [c.prompt, c]));
  const ask = async (system, prompt) => {
    const hit = byPrompt.get(normalize(prompt));
    if (!hit) throw new Error('no recorded answer for this prompt (the cases or the prompt changed: record again)');
    if (hit.error) throw new Error(hit.error);
    return hit.text;
  };
  return aiTriage({ ask, batchSize: rec.batchSize, ids: fixedIds })(cases, subscribers);
}

// aiTriage names each email with a random id per batch; record.js and replay use these instead, so a
// recording can be matched to its prompt
function fixedIds(n, batchNo) { return Array.from({ length: n }, (_, i) => `b${batchNo}m${i + 1}`); }
const normalize = (prompt) => prompt.replace(/\r\n/g, '\n');

function recordings() {
  if (!fs.existsSync(DIR)) return [];
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort().map((f) => ({ file: f, ...JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')) }));
}

const pct = (x) => `${Math.round(x * 100)}%`;
function row(label, s) {
  const cells = subscribers.map((sub) => { const v = s.subscribers[sub.name]; return `${pct(v.precision)} / ${pct(v.recall)} (${v.tp} · ${v.fp} · ${v.fn})`; });
  return `| ${label} | ${cells.join(' | ')} | ${pct(s.nobody)} | ${pct(s.exact)} |`;
}

async function table() {
  const lines = [
    `| | ${subscribers.map((s) => `${s.name} (P / R)`).join(' | ')} | nobody | exact |`,
    `| --- | ${subscribers.map(() => '---').join(' | ')} | --- | --- |`,
    row('rules only (baseline)', score(baseline())),
  ];
  const stale = [];
  for (const rec of recordings()) {
    if (rec.promptHash !== promptHash()) stale.push(rec.file);
    lines.push(row(`${rec.model}${rec.settings && rec.settings.effort ? `, effort ${rec.settings.effort}` : ''} (${rec.date})`, score(await replay(rec))));
  }
  const counts = emails.reduce((acc, c) => { acc[c.group] = (acc[c.group] || 0) + 1; return acc; }, {});
  const note = `${emails.length} emails: ${groups.map((g) => `${counts[g]} ${g}`).join(', ')}. In parentheses: right, wrong, missed.`;
  return { text: `${lines.join('\n')}\n\n${note}`, stale };
}

const START = '<!-- eval:start -->';
const END = '<!-- eval:end -->';

async function main(argv) {
  const { text, stale } = await table();
  if (!argv.includes('--check')) { console.log(text); return 0; }
  const readme = fs.readFileSync(README, 'utf8').replace(/\r\n/g, '\n');
  const a = readme.indexOf(START);
  const b = readme.indexOf(END);
  const shown = a >= 0 && b > a ? readme.slice(a + START.length, b).trim() : null;
  let ok = true;
  if (shown !== text) { console.error(`eval: the table in README.md is not the eval's; put this between ${START} and ${END}:\n\n${text}`); ok = false; }
  if (stale.length) { console.error(`eval: recorded with another prompt than aiTriage sends now: ${stale.join(', ')} (node eval/record.js again)`); ok = false; }
  if (ok) console.log(`eval: the README shows the eval's table (${recordings().length} recording(s) replayed)`);
  return ok ? 0 : 1;
}

module.exports = { score, baseline, replay, fixedIds, normalize, promptHash, table, BASELINE_RULES };

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(e); process.exitCode = 1; });
