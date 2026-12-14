'use strict';
// The mailroom end to end, offline: two mailboxes in memory, a stand-in for the model, a store in memory and
// a clock the script moves. `node examples/demo.js` prints what the README shows (a test keeps the two
// the same). In your code, require('ai-mailroom') instead of '..'.

// node:sqlite prints an ExperimentalWarning on Node 22 and 24; the demo drops that one warning, as the CLI does
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0] && rest[0].type;
  if (type === 'ExperimentalWarning' && /SQLite/i.test(String((warning && warning.message) || warning))) return;
  return emitWarning.call(process, warning, ...rest);
};

const { createMailroom, memorySource, aiTriage } = require('..');

let clock = Date.parse('2026-12-14T09:00:00Z');
const minutes = (n) => { clock += n * 60e3; };

// two mailboxes, one queue: the subscribers do not care where an email came from (each email says)
const home = memorySource();
const work = memorySource();

// The model's stand-in: it reads the emails the prompt holds and gives "ledger" the ones about money owed.
// A real `ask` sends system and prompt to a small model and returns its text (see the README).
let calls = 0;
let seen = 0;
const ask = async (system, prompt) => {
  calls++;
  const emails = prompt.split('<emails>')[1].split('</emails>')[0].trim().split('\n').map((line) => JSON.parse(line));
  seen += emails.length;
  const owed = (e) => /invoice|amount due/i.test(`${e.subject} ${e.preview}`);
  return JSON.stringify({ emails: emails.map((e) => ({ id: e.id, subscribers: owed(e) ? ['ledger'] : [] })) });
};

const room = createMailroom({
  sources: { home, work },
  store: ':memory:',
  triage: aiTriage({ ask }),
  startFrom: '2026-12-14T08:00:00Z',
  retry: { delays: [60e3] },
  log: false,
  onError: (error, { stage, subscriber }) => console.log(`  (${stage}${subscriber ? ` ${subscriber}` : ''}: ${error.message})`),
  now: () => clock,
});

room.subscribe({
  name: 'reports',
  match: { from: '@research.example', subject: 'monthly report' },
  file: { folder: 'Inbox/Reports', read: true },
  handle: async () => ({ where: 'notes/research/2026-11.md' }),
});

let ledgerRows = 0;
let pdfReady = false;
room.subscribe({
  name: 'ledger',
  interest: 'Bills to pay: an amount owed and a due date.',
  file: { categories: ['To pay'] },
  async handle() {
    if (!pdfReady) { pdfReady = true; throw new Error('the PDF link is not live yet'); }
    return `ledger row ${++ledgerRows}`;
  },
});

work.add({ id: 'm1', receivedAt: '2026-12-14T08:10:00Z', from: 'reports@research.example', subject: 'Your monthly report for November' });
home.add({ id: 'm2', receivedAt: '2026-12-14T08:20:00Z', from: 'billing@power.example', subject: 'Your December invoice', preview: 'Amount due 42.10 by 2026-12-28' });
home.add({ id: 'm3', receivedAt: '2026-12-14T08:30:00Z', from: 'deals@store.example', subject: '50% off everything, today only' });
work.add({ id: 'm4', receivedAt: '2026-12-14T08:40:00Z', from: 'news@weekly.example', subject: 'This week in gardening' });

function show(subscriber) {
  for (const m of room.catalog({ subscriber }).reverse()) {
    console.log(`  ${m.subject} <${m.from.address}>, ${m.mailbox}`);
    for (const d of m.deliveries) {
      console.log(`    ${d.subscriber} (${d.matchedBy}): ${d.status}, attempt ${d.attempts}${d.location ? ` -> ${d.location}` : ''}${d.error && d.status !== 'done' ? `, ${d.error}` : ''}`);
    }
  }
}

(async () => {
  console.log('tick 1, 09:00');
  const first = await room.tick();
  await room.drain();
  console.log(`  listed ${first.listed}, ${first.entered} wanted; the stand-in model saw ${seen} emails in ${calls} call`);
  show();

  minutes(2);
  console.log('tick 2, 09:02');
  await room.tick();
  await room.drain();
  show('ledger');

  console.log('the mailboxes');
  for (const [name, box] of Object.entries({ home, work })) {
    for (const m of box.mails.values()) {
      const entered = room.catalog({ text: m.subject }).length > 0;
      console.log(`  ${name}: ${m.subject}: ${m.folder}${m.read ? ', read' : ''}${m.categories.length ? `, [${m.categories.join(', ')}]` : ''}${entered ? '' : ' (nobody wanted it: not in the catalog)'}`);
    }
  }
  await room.close();
})();
