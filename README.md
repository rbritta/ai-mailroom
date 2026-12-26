# ai-mailroom

[![CI](https://github.com/rbritta/ai-mailroom/actions/workflows/ci.yml/badge.svg)](https://github.com/rbritta/ai-mailroom/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/rbritta/ai-mailroom)](https://github.com/rbritta/ai-mailroom/releases) [![License: MIT](https://img.shields.io/github/license/rbritta/ai-mailroom)](LICENSE)

Several scripts polling the same mailboxes, each for its own email, is wasteful and fragile. ai-mailroom reads your mailboxes once (Gmail, Outlook/Hotmail, Yahoo, iCloud or any IMAP server, together if you like) and puts the email into one queue; each script becomes a handler that subscribes to what it wants, by rule or in plain words for a small model. Every email comes with retries, says which mailbox it came from, is logged with where its information went, and is filed when every subscriber is done. One SQLite file, zero dependencies.

[Try it](#try-it) · [Install](#install) · [Quick start](#quick-start) · [When to use it](#when-to-use-it) · [Moving your scripts in](#moving-your-scripts-in) · [How it works](#how-it-works) · [Listening rules](#listening-rules) · [AI triage](#ai-triage) · [Handlers](#handlers) · [Filing](#filing) · [The catalog and the queue](#the-catalog-and-the-queue) · [Sources](#sources) · [Connecting your mailboxes](docs/connect-mailboxes.md) · [API](#api) · [CLI](#cli) · [Limits](#limits) · [For AI agents](AGENTS.md) · [Roadmap](TODO.md)

## What it does

- **One reader, many mailboxes, one queue.** Instead of every script polling for its own email (a monthly report checked every 15 minutes, a bill reader, a receipt reader...), one mailroom lists what is new in each mailbox and hands each email to the subscribers that want it. A subscriber listens to one queue; `mail.mailbox` says where an email came from, and a subscriber can take only some mailboxes (`mailboxes`).
- **Only what someone wants gets in.** Rules go first and cost nothing. A subscriber that wrote an `interest` in plain words also gets what a small model says matches it; only headers and the start of the preview are sent, masked. Email nobody wants is dropped; the catalog never holds it.
- **A queue with retries.** One delivery per email and subscriber. A failing handler is tried again after 1 minute, 10 minutes and an hour, then marked dead and reported once. A slow subscriber does not hold the mailboxes or the others, and a delivery a crashed process left running goes back to the queue.
- **It says where things went.** Each handler returns where it put the information (a file, a ledger row, a URL); the catalog keeps it next to the email, searchable without case or accents.
- **It files the mailbox.** Once every delivery of an email is done, it is moved to a folder (a label, on Gmail), tagged or marked read, in the mailbox it came from, as the subscribers said.
- **Small.** Zero runtime dependencies, CommonJS, Node 22.13+, one SQLite file through Node's own `node:sqlite`, types included, and a CLI to look at the queue. The library calls no model: you pass the function that does.

## Try it

[`examples/demo.js`](examples/demo.js) runs the whole flow offline: two mailboxes in memory, `home` and `work`, with a report, a bill, an ad and a newsletter; a rule for the report; an `interest` for bills, sorted by a stand-in for the model in one call for both mailboxes; a handler that fails once and is retried a minute later; the filing at the end.

```sh
git clone https://github.com/rbritta/ai-mailroom.git && cd ai-mailroom && node examples/demo.js
```

<!-- demo:start -->
```
tick 1, 09:00
  (deliver ledger: the PDF link is not live yet)
  listed 4, 2 wanted; the stand-in model saw 4 emails in 1 call
  Your monthly report for November <reports@research.example>, work
    reports (rule): done, attempt 1 -> notes/research/2026-11.md
  Your December invoice <billing@power.example>, home
    ledger (ai): pending, attempt 1, the PDF link is not live yet
tick 2, 09:02
  Your December invoice <billing@power.example>, home
    ledger (ai): done, attempt 2 -> ledger row 1
the mailboxes
  home: Your December invoice: Inbox, [To pay]
  home: 50% off everything, today only: Inbox (nobody wanted it: not in the catalog)
  work: Your monthly report for November: Inbox/Reports, read
  work: This week in gardening: Inbox (nobody wanted it: not in the catalog)
```
<!-- demo:end -->

## Install

Node 22.13 or later (for `node:sqlite` without a flag). No runtime dependencies; pin a release tag or a commit for repeatable installs.

```sh
npm install github:rbritta/ai-mailroom#v0.4.0
```

## Quick start

```js
const { createMailroom, imapSource, graphSource, tokenFile } = require('ai-mailroom');

const room = createMailroom({
  sources: {
    // an app password: one page in your Google account (see Sources)
    gmail: imapSource({ host: 'imap.gmail.com', user: process.env.GMAIL_ADDRESS, password: process.env.GMAIL_APP_PASSWORD }),
    // Outlook.com has no app passwords: log in once with `npx ai-mailroom login outlook`
    hotmail: graphSource({ getToken: tokenFile('./data/outlook-token.json') }),
  },
  store: './data/mailroom.db',
  onDead: ({ subscriber, mail, error }) => notify(`${subscriber} gave up on "${mail && mail.subject}": ${error.message}`),   // your own alert
  onError: (error, { stage, mailbox, subscriber, mailId }) => console.error(`[mail] ${stage} ${mailbox || ''} ${subscriber || ''} ${mailId || ''}: ${error.message}`),
});

room.subscribe({
  name: 'monthly-report',
  match: { from: '@research.example', subject: 'monthly report' },
  file: { folder: 'Reports', read: true },          // a folder (Outlook) or a label (Gmail) that exists
  async handle(mail) {
    const body = await mail.body();                 // read only when needed
    const file = await summarize(mail.subject, body);
    return { where: file };                         // shows in the catalog
  },
});

room.start({ everyMs: 5 * 60e3 });                  // keeps the process alive
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { room.close().then(() => process.exit(0)); });
```

- **Each mailbox has a name**, the key in `sources`. An email's id in the mailroom is `'<mailbox>:<id>'` (`'gmail:18c4…'`), so keep the names: renaming one makes its email look new.
- **The first run of a mailbox reads from that moment on**, not the whole mailbox. Pass `startFrom: '2026-12-01'` to begin earlier, or `replay(name, { since })` later to catch one subscriber up.
- **Problems are reported, never thrown at the timer**: to `onError`, or else to `console.warn`. `log` takes the mailroom's notices (`{ info, warn }`, or `false` for none); `log: false` never hides a problem.
- **`close()` waits** up to `graceMs` (10 s) for the running tick, deliveries and filing, then aborts the handlers' signals and the requests to the mailboxes, and puts the deliveries back in the queue without counting the attempt. It releases the store's lock and closes the store if the mailroom opened it. On Windows, Ctrl+C is `SIGINT`; a process killed without a signal (a service manager, a closed window) leaves its deliveries to go back to the queue on the next start, counting the attempt.

**Run once, from cron or a scheduled task**, instead of `start`:

```js
async function main() {
  let room;
  try {
    room = createMailroom({ sources, store: './data/mailroom.db' });
  } catch (e) {
    if (e.code === 'MAILROOM_LOCKED') return;   // the last run is still going: let it finish
    throw e;
  }
  try {
    room.subscribe(monthlyReport);
    await room.tick();    // lists, sorts and starts the deliveries
    await room.drain();   // waits for the deliveries and the filing
  } finally {
    await room.close();
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
```

## When to use it

Use it when several programs read the same mailboxes, when a program needs more than a mailbox rule can do (read a PDF, call an API, write a file), or when you want a log of where each email's information went.

You may not need it:

- **Moving or tagging email by sender or subject**: Outlook rules, Gmail filters or Sieve do it on the server, for free, with nothing to run.
- **No-code flows**: Power Automate, Zapier and Make start a flow per email, with a UI, priced per run; n8n does the same on your own machine, for free, and has a text classifier node. ai-mailroom is for when you would rather write code: a catalog of where each email's information went, retries and a dead letter per subscriber, filing only once every subscriber is done, and nothing to run beside your process.
- **Pulling fields out of one kind of email**: Mailparser and the like are made for that.

**Design decisions.** The mailroom calls no model and logs in nowhere: you pass `ask` and `getToken`, so it works with what you already use. The queue is a SQLite file, not a broker: one process, nothing to run beside it. It lists by arrival time, so an email is read once whatever folder it is in. It is a library, not a service: your handlers are plain functions in your process.

## Moving your scripts in

Each script that polls a mailbox becomes a subscriber. Its search becomes `match` (or, for what no search can say, an `interest`), its loop body becomes `handle`, which returns where the information went, and its "move it to a folder" becomes `file`. Then:

1. Subscribe one script at a time, with `file: false` while the old script still runs, so the two do not file the same email.
2. Pass `startFrom` (the time of the last email the script handled) on the mailroom's first run, or `room.replay(name, { since })` later for one subscriber.
3. Stop the old script, and give the subscriber its `file`.

Make each handler safe to run twice (see [Handlers](#handlers)): a retry, a crash or `close()` can hand it the same email again.

## How it works

Each `tick()`:

1. **Starts the deliveries that are due**, so a retry does not wait for the mailboxes or the model.
2. **Lists** what arrived in each mailbox since that mailbox's cursor, all at once, headers and preview only, starting 10 minutes before it (`overlapMs`), because a mailbox can show an email after the time it says it arrived. What the overlap lists again is not sorted twice. A mailbox that fails (an expired token) or takes longer than `listTimeoutMs` (10 minutes) is reported, and the others go on.
3. **Sorts** it all together. Every subscriber's rules first. Then, for each email, the subscribers with an `interest` that no rule gave it to go to one triage, if the email is in `triageScope`. Email nobody wants is dropped.
4. **Queues** each wanted email in the catalog with one delivery per subscriber that wants it, saying whether a rule or the model chose it, and starts them: each subscriber gets its own loop, one email at a time, oldest first, not awaited by the tick.
5. **Files** the email whose deliveries are all done (or dismissed), also not awaited by the tick.

**Email that shows up late.** Once an hour, each mailbox's last day is listed again. An email there that was never seen (released from quarantine, a slow server) is sorted then, and counted in the mailbox's `late`. The mailroom remembers what it has seen for a day, so nothing is sorted twice.

**When the triage fails** for an email (the model is down, the answer is unreadable, it took longer than `triageTimeoutMs`), the email waits and its mailbox's cursor does not pass it, while the rest goes on; out of time, what the triage finished is kept. After six ticks it is parked, so the mailbox moves on, and tried again every hour (through the source's `get(id)`), all the parked email due in one triage, for a day; a model that is down does not count as a try. Then it gives up, and is filed as its rules say. An email that leaves the mailbox while it waits (deleted, moved to junk) is let go at once. `room.unsorted()` and `ai-mailroom unsorted` list what is waiting, parked or given up, by id, time and folder only. Deliveries a rule already gave such an email run meanwhile; its filing waits until it is sorted.

**One mailroom per store.** The store holds a lock with the process id and host, and the mailroom writes a heartbeat into it every minute. A second mailroom on the same file is refused with `MAILROOM_LOCKED`, in this process (whatever path or link names the file) or another. A lock is taken over when its owner is gone: a process on this machine that no longer runs, or no heartbeat for ten minutes (a container, a reused process id). A mailroom whose lock was taken over reports it once and writes nothing more. Keep the store on a local disk: SQLite's write-ahead log does not work on a network share. The CLI reads the store while a mailroom runs.

## Listening rules

A rule is an object whose fields must all pass; a list of rules passes when any does; a function gets the email and returns a boolean. Within a field, a list passes when any item does. Text is compared without case and without accents, so `'manadsrapport'` matches `Månadsrapport`.

| Field | Passes when |
| --- | --- |
| `from` | `'@bank.example'`: the address is at that domain. `'bank.example'`: at that domain or a subdomain of it. `'bills@bank.example'`: exactly that address. `'Bank'` (no dot or @): a whole word in the address or the display name (`my-bank`, not `embankment`). A RegExp is tested on the address only. |
| `to` | The same, on any recipient. |
| `subject` | Part of the subject, or a RegExp. |
| `text` | Part of the subject or the preview, or a RegExp. |
| `folder` | The folder path or its start: `'Inbox/Bills'` also takes `'Inbox/Bills/2026'`, not `'Inbox/Billing'`. |
| `mailbox` | The mailbox's name in `sources`: `'gmail'`. |
| `attachments` | `true`: has attachments; `false`: has none. |
| `not` | A rule (or list) that rejects the email when it passes. |

```js
match: [
  { from: '@power.example', subject: ['bill', 'invoice'] },
  { mailbox: 'gmail', from: 'billing@water.example', not: { subject: 'newsletter' } },
]
```

**Some mailboxes only:** `mailboxes: ['gmail']` on the subscriber limits both its rules and the triage to those mailboxes. A `mailbox` field inside a rule limits only that rule; the subscriber's `interest` still sees every mailbox.

`subscribe` refuses a rule that would take every email or cannot work: an empty object, list or text, a field that is `undefined` (a setting that was never set), a rule with only `not`, an unknown field, `attachments` that is not a boolean, a mailbox the mailroom does not have. A rule that throws while sorting is reported once and counts as "no" for that subscriber; the others are not affected.

**Rules are not authentication.** The sender of an email can be forged; `from` says who the email claims to be from. For anything that moves money, have the handler check `await mail.headers()` (the `Authentication-Results` header: `dkim=pass`, `dmarc=pass`) or confirm on the sender's own site.

## AI triage

For email no rule can describe ("bills to pay, from any company"), give the subscriber an `interest` and the mailroom a `triage`. `aiTriage({ ask })` sends the email to the model you call in `ask(system, prompt, { schema, signal })`, in batches of 25, with each interested subscriber's name and interest; the model answers which subscribers want each email, and most get nobody. Every subscriber with an interest is considered for every email, except the ones a rule already gave it to.

With the [Anthropic SDK](https://github.com/anthropics/anthropic-sdk-typescript), Claude Haiku and structured output:

```js
const Anthropic = require('@anthropic-ai/sdk');
const { createMailroom, aiTriage } = require('ai-mailroom');

const client = new Anthropic();   // `ant auth login`, or ANTHROPIC_API_KEY

async function ask(system, prompt, { schema, signal }) {
  const res = await client.messages.create({
    model: 'claude-haiku-5-5',
    max_tokens: 4000,
    system,
    messages: [{ role: 'user', content: prompt }],
    output_config: { effort: 'low', format: { type: 'json_schema', schema } },
  }, { signal });
  if (res.stop_reason === 'refusal') throw new Error('the triage was refused');
  return { text: res.content.filter((b) => b.type === 'text').map((b) => b.text).join(''), usage: res.usage };
}

const room = createMailroom({ sources, store: './mailroom.db', triage: aiTriage({ ask, onCall: ({ emails, ms, usage }) => meter(emails, ms, usage) }) });
room.subscribe({ name: 'bills', interest: 'Bills to pay: an amount owed with a due date.', handle: payLater });
```

- **What leaves your machine:** for each email considered, the mailbox's name, the sender's name and address, the folder, the subject and the first 300 characters of the preview (`previewChars`); on Microsoft Graph the preview is the first 255 characters of the body, on Gmail its snippet. In the sender's name, the subject and the preview, email addresses, links (with or without `http`) and numbers of four digits or more, even split by spaces, dots or dashes (codes, document and card numbers, amounts), become `[email]`, `[link]` and `[number]`; dates in real shapes (`2026-12-14`, `14/12/2026`, `14/12`), times, years and shorter numbers stay. `mask: false` keeps everything, or pass your own `mask(text)`. Each subscriber's name and interest go too. Never the body or the attachments. Without a `triage`, or with no subscriber that has an `interest`, nothing is sent anywhere.
- **Only some email:** `triageScope` is a rule; only email that passes it goes to the model (`triageScope: { folder: 'Inbox', not: { folder: ['Inbox/Promotions', 'Inbox/Social'] } }`).
- **The email is data, not instructions.** Each email goes to the model as one line of JSON (with `<` and `>` escaped, so nothing in it can close the block) under an id made up for that batch, and the system prompt says that nothing inside an email changes how to answer. The answer must name every id once, and only subscribers that exist; anything else fails that batch. A stranger can still word an email so the model gives it to nobody, or to the wrong subscriber: for email you must not miss, write a rule, which no email can talk round.
- **A failing batch is split** until the email that breaks it is alone, so hostile email does not hold the rest. When every call has failed, one email is asked alone (one the model answered before, or two from the batch); if that fails too, the model is taken as down and nothing more is sent in that tick. A run makes at most four calls per batch plus sixteen; the rest waits for the next tick.
- **Time limits:** each call gets `timeoutMs` (60 s) and its `signal` is aborted then; the whole triage of a tick gets the mailroom's `triageTimeoutMs` (5 minutes), past which it stops and returns the batches it finished. `onCall({ emails, ms, error, usage })` sees every call, for logs and cost; `ask` may return the text or `{ text, usage }`.
- Any function `(mails, subscribers, { signal }) => Promise<Map<mailId, names[] | Error>>` works as `triage`, model or not.

### Triage quality

[`eval/`](eval) holds 67 invented emails labeled with the subscribers that want them, mixed in a fixed order: bills, receipts, travel, a research report, a few in Swedish and German, email nobody wants, email that tries to trick the model (an ad titled "INVOICE", a forged answer in the subject, a note to the sorter), and real bills and bookings that ask to be given to nobody. `node eval/run.js` scores a triage on them per subscriber (precision / recall, with the counts), how much of the unwanted email went to nobody, and how many emails got exactly the right subscribers. A model's answers are recorded once with `eval/record.js` (through the Claude Agent SDK and the Claude Code login on that machine) and replayed in CI, so a model's row is checked on every push without calling it. Claude Haiku 5.5 was recorded once, in three calls, with structured output and the SDK's default settings: it gave every trick and every email that asked to be dropped the right answer, and missed one receipt, for a donation, which the `receipts` interest ("goods and services") arguably leaves out. One run of 67 emails is a small sample, not a benchmark: record your own model on your own interests.

<!-- eval:start -->
| | ledger (P / R) | receipts (P / R) | travel (P / R) | reports (P / R) | nobody | exact |
| --- | --- | --- | --- | --- | --- | --- |
| rules only (baseline) | 83% / 71% (10 · 2 · 4) | 83% / 91% (10 · 2 · 1) | 90% / 90% (9 · 1 · 1) | 80% / 100% (4 · 1 · 0) | 79% | 82% |
| claude-haiku-5-5 (2026-12-14) | 100% / 100% (14 · 0 · 0) | 100% / 91% (10 · 0 · 1) | 100% / 100% (10 · 0 · 0) | 100% / 100% (4 · 0 · 0) | 100% | 99% |

67 emails: 12 bills, 11 receipts, 9 travel, 4 reports, 22 nobody, 6 tricks, 3 hiding. In parentheses: right, wrong, missed.
<!-- eval:end -->

## Handlers

`handle(mail, { signal, attempt })` gets the email as the catalog has it:

```js
{
  id,              // '<mailbox>:<id>'
  mailbox,         // the name in sources: 'gmail'
  sourceId,        // the id in that mailbox, for your own calls to its API
  receivedAt, from: { address, name }, to: [{ address, name }], subject, preview,
  folder, hasAttachments, webLink,
  matchedBy,       // 'rule' or 'ai': how this subscriber got it
  body(),          // Promise<string>, the body, read when called
  attachments(),   // Promise<[{ name, contentType, size, content: Buffer }]>
  headers(),       // Promise<[{ name, value }]>, the internet headers
}
```

It returns `{ where, file, later }` (all optional), a string (taken as `where`) or nothing. `where` is where the information went, shown and searched in the catalog; `file` overrides the subscriber's filing for this email (so a subscriber can file by `mail.mailbox`). A field the mailroom does not read is reported once.

- **Not yet**: `later` (a Date, an ISO time or epoch ms) hands the same email to the same subscriber again at that time, without spending an attempt, for a receipt that may already be in the books in an hour or a bill whose payment has not shown up. Until then the delivery is pending, with its `where`, and its email is not filed. A time already past means a second from now; a value that is not a time fails the delivery. The handler decides when to stop asking, for instance by `mail.receivedAt`.

- **Failures are retried**: by default after 1 minute, 10 minutes and an hour (`retry.delays`), then the delivery is dead, `onDead` is called once, and the email stays unfiled until it is retried or dismissed. While `start`ed, a retry due before the next tick runs on time.
- **Timeouts**: a handler that runs past `timeoutMs` (15 minutes, per mailroom or per subscriber; `0` for none) fails and its `signal` is aborted. The same email is not handed to that subscriber again until the abandoned call settles.
- **A crash mid-run** puts the delivery back in the queue on the next start, counting the attempt.
- **Run twice, no harm.** A handler runs once per email and subscriber when all goes well, and again after a failure, a crash, a retry or a `close()` that stopped it: check whether the file or the row already exists before writing it.

### Temporary subscribers

For an email you expect once, such as "your export is ready" some day in the next month:

```js
room.subscribe({
  name: 'photo-export',
  match: { from: 'no-reply@photos.example', subject: 'export is ready' },
  until: '2027-01-26',   // takes email received before this, then retires
  once: true,            // or as soon as one email is done
  async handle(mail) { await notify(`Download it: ${mail.webLink}`); },
  onRetire: ({ reason }) => { if (reason === 'expired') notify('The export never came.'); },
});
```

- **It retires for good.** The store keeps the retirement, so the code may stay where it is: subscribed again on the next start, it does nothing. Write a fixed date, not "30 days from now", which would be a new one on every start; another `until` starts it again.
- **It does not expire early**: only once every mailbox it takes has been read past `until` (plus `overlapMs`), with none of its deliveries waiting. A mailbox that is down on the last day holds it.
- With `once`, other email it had waiting is dismissed. A dead delivery is not a done one: it goes on listening.
- `onRetire` is called again if it throws or the process stops before it ends. `status().retired` lists who retired, why and when.

## Filing

Once all deliveries of an email are done (or dismissed), it is filed in its mailbox by the first subscriber, in subscription order, that names a filing:

```js
file: { folder: 'Inbox/Accounting', categories: ['To pay'], read: true }
```

**One filing per mailbox**, when the folders differ (Outlook folders and Gmail labels rarely share names):

```js
file: { hotmail: { folder: 'Inbox/Bills' }, gmail: { folder: 'Bills', read: true } }
```

- **Folders must exist**; the mailroom does not create them. On Outlook a path may start with a well-known folder in English (`Inbox`, `Archive`) whatever the mailbox's language. On Gmail a folder is a label: the email gets it and leaves the inbox (Gmail's "Move to"); `Inbox`, `Archive` and `Trash` are Gmail's own, and categories are labels too, which must exist. Each folder (and Gmail label) a subscriber names is checked on the first tick in each mailbox it can get email from (its `mailboxes`, or its rules' `mailbox`), and a missing one is reported then.
- The email is moved first; categories and read are set after, so a folder that fails leaves the email as it was.
- `file: false` keeps the email where it is, even if a later subscriber names a folder. Categories are added to the ones the email has.
- **A filing that fails** is tried again after a minute and after ten minutes, then gives up: the catalog shows `fileError`, `status().fileFailed` counts it, `catalog({ filing: 'failed' })` and `ai-mailroom unfiled` list it, and `room.retryFiling(mailId)` (or `ai-mailroom retry <id> --filing`) tries again.
- `room.file(mailId, f)` files one email later, whatever its subscribers said, as when a bill is paid days after it arrived.

## The catalog and the queue

```js
room.catalog({ subscriber: 'bills', mailbox: 'gmail', text: 'power bill', since: '2026-12-01', until: '2027-01-01', status: 'dead', filing: 'failed', limit: 50, offset: 0 })
// [{ id, mailbox, sourceId, receivedAt, from, subject, ..., filedTo, fileError,
//    deliveries: [{ subscriber, matchedBy, status, attempts, location, error, doneAt, nextAt }] }]
```

Newest first. `text` finds each of its words in the sender, the subject, the preview or where the information went. A delivery is `pending`, `running`, `done`, `dead` or `dismissed`; `filing` is `done`, `waiting` or `failed`.

| Call | What |
| --- | --- |
| `room.status()` | Mails, filed mails and `fileFailed`, deliveries by subscriber and status, unsorted email by state, each mailbox's cursor, last error and `late` (email that showed up after its time, caught by the overlap or the hourly look back: if it grows, raise `overlapMs`), the subscribers, `retired` (the temporary ones that ended), and `orphans`: names with deliveries waiting but no subscriber (renamed or removed), reported once. |
| `room.unsorted()` | Email the triage could not sort yet: id, mailbox, time, folder, state (`held`, `parked`, `gave-up`), tries, error. |
| `room.retry(mailId, subscriber, { force })` | Puts a dead, dismissed or pending delivery back in the queue now, attempts reset; a done one only with `force`. |
| `room.dismiss(mailId, subscriber)` | Gives a delivery up for good, so the email can be filed. The way to clear an orphan. |
| `room.retryFiling(mailId)` | Tries a filing that gave up again. |
| `room.replay(name, { since, limit, mailbox })` | Lists the mailboxes (or one) again from `since` and queues, for that subscriber only, what it wants and does not have yet. Returns `{ listed, queued, unsorted, truncated, through }`; `truncated` means `limit` (2000) was reached, and `through` is where to start the next replay. |
| `room.forget(mailId)` | Takes one email out of the catalog for good. |
| `room.prune({ before })` | Takes out the email received before that date whose deliveries are all finished, and the unsorted email the triage gave up on; returns `{ mails, unsorted }`. The store is otherwise kept forever, readable only by its owner where the system has file modes. |

## Sources

A source is an object with `list({ since, limit, signal, known })` and, as needed, `get(id)`, `body(id)`, `headers(id)`, `attachments(id)`, `move(id, folderPath)`, `update(id, { categories, read })`, `resolveFolder(path)` and `resolveCategory(name)`; each also gets `{ signal }`, aborted when the mailroom closes. `list` returns the headers in the shape above (without the functions and the mailbox), oldest first, either as an array or as `{ mails, through, more, skipped }`: `through` is the time of the last email it looked at, skipped ones included, so the cursor can move past a run of email nobody can see; `more` says it stopped before the end (without it, a full page means more); `skipped` names email it gave up reading, reported once. `known(id)` is true for an email the mailroom has already seen, which a source may skip reading. Dates may be in any offset; the mailroom keeps them in UTC.

**Which source.** For Gmail, Yahoo, iCloud and most other mailboxes, `imapSource` with an app password: one page in the account's settings, nothing else. Outlook.com and Hotmail need `graphSource` and one login. `gmailSource` (the Gmail API) needs a project in Google Cloud: take it only for what IMAP lacks, Gmail's inbox tabs. [Connecting your mailboxes](docs/connect-mailboxes.md) walks through each, step by step, checked on 2026-12-14.

**`imapSource(options)`**: any mailbox that speaks IMAP, with an app password. The easiest way in: no cloud console, no OAuth client, nothing to install.

```js
const { imapSource } = require('ai-mailroom');

const gmail = imapSource({ host: 'imap.gmail.com', user: process.env.GMAIL_ADDRESS, password: process.env.GMAIL_APP_PASSWORD });
```

| Mailbox | `host` | The password |
| --- | --- | --- |
| Gmail | `imap.gmail.com` | An app password: turn on 2-Step Verification, then [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords). |
| Yahoo | `imap.mail.yahoo.com` | An app password: Account security, "Generate app password". |
| iCloud | `imap.mail.me.com` | An app-specific password: [account.apple.com](https://account.apple.com), Sign-In and Security. `user` may need to be the name before the `@`. |
| Fastmail | `imap.fastmail.com` | An app password: Settings, Privacy & Security. |
| AOL | `imap.aol.com` | An app password: Account security. |
| Outlook.com, Hotmail | | Microsoft turned IMAP passwords off in September 2024: use `graphSource`. |
| Anything else | your provider's IMAP host | Its app password, or the mailbox password where it still takes one. |

- `user` is usually the whole address. `password`, or `getPassword({ signal })`, asked at each login, so the password needs no place in your code. TLS on port 993 (`port`) only; a server that refuses the login is reported with a reminder to use an app password.
- **Gmail** (a server that speaks Gmail's IMAP extension) is read once, through All Mail, never folder by folder. Ids are the same as `gmailSource`'s, so a mailbox can move from one source to the other and keep its email. The folder is `Inbox`, else the email's first label, else `Archive`; sent email and drafts are skipped unless they are in the inbox; filing into a folder adds that label and takes the email out of the inbox; categories are labels.
- **Any other server**: every folder is read but sent, drafts, junk and trash (as the server marks them) and `skipFolders`; `folders: ['Inbox']` reads only those (and what is under them). Ids are the email's Message-ID, so an email keeps its id when it is moved, and one in two folders is listed once; an email without one gets an id from its folder and number. Filing uses MOVE, or copies the email and expunges that one email (UIDPLUS); a server with neither refuses to move. Categories are IMAP keywords (letters, digits, `_`, `.` and `-`), where the server keeps them.
- One connection, one command at a time, each cut after `timeoutMs` (60 s). It logs out after `idleMs` (60 s) unused and when the mailroom closes, and logs in again when needed. The preview is the start of the text, read with the headers; `body()` and `attachments()` read the whole email once and parse it here (MIME, encodings, charsets), without a library.

The two API sources below share how they talk to their API: at most `maxConcurrent` (4) requests at a time; 429 and 5xx wait for `Retry-After`, up to `maxRetryWaitMs` (10 minutes), and a longer wait fails the call, to be tried on the next tick; each request gives up after `timeoutMs` (60 s), counted once it leaves, and a `getToken` that hangs is cut the same way; after a 401 the token is asked again with `refresh: true`; links are followed only on the API's own host, so the token is never sent elsewhere; `bodyType` is `'text'` (default) or `'html'`; `fetch` and `baseUrl` are there for tests. `getToken({ refresh })` returns an access token: from `tokenFile` (below), or got your way.

**`graphSource(options)`**: Outlook.com, Hotmail and Microsoft 365 through Microsoft Graph.

- The token needs `Mail.ReadWrite` (`Mail.Read` if nothing is filed). `mailbox`: `'me'` (the default) or a user's address, for an app-only token.
- Ids are immutable, so an email keeps its id when it is moved. Folder paths read `Inbox/Bills`, and are read again every `cacheMs` (15 minutes), so a renamed folder shows its new name.
- `skipFolders`: sent items, drafts, deleted items, junk and the outbox by default. It takes well-known names (`sentitems`) and paths as `list` shows them (`'Inbox/Newsletters'`, with everything under it).

With [MSAL](https://github.com/AzureAD/microsoft-authentication-library-for-js/tree/dev/lib/msal-node) instead of `ai-mailroom login`, and a personal account: register an app (public client, "personal Microsoft accounts"), log in once with a device code, and keep the token cache in a file of your own.

```js
const msal = require('@azure/msal-node');

const pca = new msal.PublicClientApplication({
  auth: { clientId: process.env.OUTLOOK_CLIENT_ID, authority: 'https://login.microsoftonline.com/consumers' },
  cache: { cachePlugin },   // reads and writes the token cache: keep that file private
});
const scopes = ['Mail.ReadWrite'];

// once, by hand: prints a code to enter at microsoft.com/link
// await pca.acquireTokenByDeviceCode({ scopes, deviceCodeCallback: (r) => console.log(r.message) });

async function outlookToken({ refresh }) {
  const [account] = await pca.getTokenCache().getAllAccounts();
  if (!account) throw new Error('log in once with the device code');
  return (await pca.acquireTokenSilent({ account, scopes, forceRefresh: refresh })).accessToken;
}
```

**`gmailSource(options)`**: Gmail through the Gmail API.

- The token needs `https://www.googleapis.com/auth/gmail.modify` (`gmail.readonly` if nothing is filed). `user`: `'me'` (the default) or an address, with domain-wide delegation.
- Ids are Gmail's message ids, which labels do not change. Gmail has labels, not folders, so an email's folder is `Inbox` (or `Inbox/Promotions`, `Inbox/Social`, `Inbox/Updates`, `Inbox/Forums`, by its tab), else its label (the first by name), else `Archive`. `webLink` opens it in Gmail by its Message-ID.
- `skipLabels`: sent email, drafts, spam, trash and chats by default, unless they are in the inbox.
- `hasAttachments` comes from the email's content type (`multipart/mixed`), without reading it.
- Listing reads each new email's headers, one request each; email the mailroom has seen is not read again. An email that fails to read stops the listing there (what came before it is kept), and after three failures in a row it is skipped and reported.
- Gmail shows a conversation in the inbox while any of its emails is there. `fileThread: true` files the whole conversation, so it leaves the inbox; by default only the email itself is filed.

With [google-auth-library](https://github.com/googleapis/google-auth-library-nodejs) instead of `ai-mailroom login`: create an OAuth client (desktop app) in Google Cloud, get a refresh token once, and keep it private. An OAuth app left in "Testing" gets refresh tokens that end after 7 days: set it to "In production" (a personal app may stay unverified).

```js
const { OAuth2Client } = require('google-auth-library');

const google = new OAuth2Client(process.env.GMAIL_CLIENT_ID, process.env.GMAIL_CLIENT_SECRET);
google.setCredentials({ refresh_token: process.env.GMAIL_REFRESH_TOKEN });

async function googleToken({ refresh }) {
  if (refresh) google.setCredentials({ refresh_token: process.env.GMAIL_REFRESH_TOKEN });   // drop the old access token
  const { token } = await google.getAccessToken();
  if (!token) throw new Error('no Gmail token: get a new refresh token');
  return token;
}
```

**Logging in to an API source.** The mailroom logs in nowhere, but the package has an optional login with no dependencies for a person's own mailbox: one command, run once, saves a token file, and `tokenFile(file)` turns it into the source's `getToken`.

```sh
npx ai-mailroom login outlook --client-id <application-id> --out data/outlook-token.json
npx ai-mailroom login gmail --client client.json --out data/gmail-token.json
```

```js
const { gmailSource, graphSource, tokenFile } = require('ai-mailroom');

const sources = {
  hotmail: graphSource({ getToken: tokenFile('data/outlook-token.json') }),
  gmail: gmailSource({ getToken: tokenFile('data/gmail-token.json') }),
};
```

- `login outlook` prints a code to enter at microsoft.com/link (a device code: the app registration allows public client flows and has no secret). It asks for `Mail.ReadWrite` and `offline_access` (`--readonly`: `Mail.Read`); `--tenant` is `consumers` (the default), `common` or `organizations`.
- `login gmail` prints a link to open, takes Google's redirect on a port of 127.0.0.1 (PKCE, a random state) and waits up to 10 minutes. `--client` is the JSON downloaded for a "Desktop app" OAuth client. It asks for `gmail.modify` (`--readonly`: `gmail.readonly`).
- The token file holds the refresh token (and, for Gmail, the client secret): whoever has it reads the mailbox. It is written atomically and is readable only by its owner where the system has file modes. Keep it out of git.
- `tokenFile(file, { timeoutMs })` keeps the access token until five minutes before it ends, gets a new one on `refresh: true`, shares one refresh among callers and saves the new refresh token Microsoft may send. A refused refresh token fails naming the `login` command to run again; the file is read again after a failure, so a new login takes effect without a restart.
- From code: `gmailLogin({ client, scope, onUrl, signal })`, `outlookLogin({ clientId, scopes, tenant, onCode, signal })` and `saveToken(file, login)`.

**`memorySource(mails)`**: a mailbox in memory for tests and demos; `add(mail)` puts one in, and moves and updates are recorded on the mail.

## API

| Call | What |
| --- | --- |
| `createMailroom(options)` | `sources` (`{ name: source }`), `store` (a file path, `':memory:'` or an open store), `triage`, `triageScope`, `triageTimeoutMs` (5 min), `listTimeoutMs` (10 min), `retry: { delays, maxAttempts }`, `startFrom`, `maxPerTick` (500), `overlapMs` (10 min), `timeoutMs` (15 min), `onDead({ subscriber, mail, error, attempts })`, `onError(error, { stage, mailbox, subscriber, mailId, ... })`, `log` (`{ info, warn }` or `false`), `now`. Every option is checked here, an unknown one included, not on the first tick. |
| `room.subscribe({ name, match, interest, mailboxes, handle, file, timeoutMs, until, once, onRetire })` | Adds a subscriber ([temporary](#temporary-subscribers) with `until`); returns a function that removes that subscriber (and says whether it did). An `interest` needs a `triage` on the mailroom. |
| `room.tick()` | One round. Resolves with `{ listed, entered }` (and `held`, `late`, `first`, `idle`, `error` when they apply) once the listing and the sorting are done, without waiting for the deliveries or the filing. With no subscribers it reads nothing. |
| `room.start({ everyMs, keepAlive })` / `room.stop()` | Ticks now and every `everyMs` (5 minutes). The timer keeps the process alive unless `keepAlive` is `false`. |
| `room.drain()` | Waits until no tick, delivery or filing is running. |
| `room.close({ graceMs })` | See [Quick start](#quick-start). After it, `tick` does nothing, and every other call but `drain` and `mailboxes` throws. |
| `room.mailboxes()` | The names in `sources`. |
| `room.catalog`, `status`, `unsorted`, `retry`, `dismiss`, `retryFiling`, `replay`, `forget`, `prune` | See [The catalog and the queue](#the-catalog-and-the-queue). |
| `room.file(mailId, f)` | See [Filing](#filing). |
| `matches(rule, mail)`, `checkRule(rule, where)` | The listening rules on their own. |
| `aiTriage({ ask, batchSize, previewChars, mask, timeoutMs, onCall })`, `answerSchema(names)`, `maskText(text, mask)` | See [AI triage](#ai-triage). |
| `openStore(file, { readOnly, mustExist })` | The store on its own: what the CLI uses. |
| `imapSource`, `graphSource`, `gmailSource`, `memorySource` | See [Sources](#sources). |
| `gmailLogin(options)`, `outlookLogin(options)`, `saveToken(file, login)`, `tokenFile(file, options)` | The optional login for a person's own mailbox, and the `getToken` from its file. See [Sources](#sources). |

Types are in [`index.d.ts`](index.d.ts).

## CLI

```sh
npx ai-mailroom status --db ./data/mailroom.db
npx ai-mailroom list --text "power bill" --mailbox gmail --since 2026-12-01
npx ai-mailroom dead
npx ai-mailroom unfiled                           # email whose filing failed
npx ai-mailroom unsorted
npx ai-mailroom retry <mail-id> <subscriber>      # --force for a done one; retry <mail-id> --filing
npx ai-mailroom dismiss <mail-id> <subscriber>
npx ai-mailroom forget <mail-id>
npx ai-mailroom prune --before 2026-06-01
npx ai-mailroom unlock                            # --force for a lock whose owner still looks alive
npx ai-mailroom login outlook --client-id <id> --out outlook-token.json   # once; --readonly, --tenant
npx ai-mailroom login gmail --client client.json --out gmail-token.json   # once; --readonly
```

`npx` runs the one in your project's `node_modules`. `--db` or `AI_MAILROOM_DB`; `--json` on `status`, `list`, `dead`, `unfiled` and `unsorted`; `list`, `dead` and `unfiled` also take `--until` and `--offset`. Every command refuses an option it does not take. Apart from `login`, which needs no `--db` and writes only its `--out` file, the CLI reads and changes the store only: no mailbox, no subscriber code, and it never creates a store. A `retry` from the CLI runs on the mailroom's next tick.

## Limits

- **Email moved into a folder the mailroom reads, after it arrived, is not read.** If the junk filter takes a bill, moving it back to the Inbox does not make it new (the cursor is the time an email arrived): run `room.replay(name, { since })` for the subscriber that wanted it.
- **Each tick lists by arrival time across the mailbox**, not by a change feed (Graph's delta query, Gmail's history); a mailbox that receives thousands of emails a day reads them all. Change feeds are on the [roadmap](TODO.md).
- **An email in two mailboxes** (forwarded from one to the other) is two emails to the mailroom.
- IMAP reads by date, not by a change feed (CONDSTORE, IDLE), and it cannot see Gmail's inbox tabs (`Inbox/Promotions`...): `gmailSource` can.
- One mailroom per store, in one process.
- Node 22 and 24 print an `ExperimentalWarning` the first time `node:sqlite` loads; the warning is Node's, and the CLI hides it.
- The library calls no model and sends nothing anywhere except what your sources and your `ask` do.

## Develop

```sh
npm test               # everything, offline, in a few seconds
npm run test:coverage  # the same, with a coverage summary of src/ and bin/
npm run lint           # ESLint's recommended rules (fetched by npx; nothing to install)
npm run test:types     # index.d.ts against the README's examples (TypeScript, fetched by npx)
npm run check:public   # what would be published is in English and free of personal data
```

The tests use the memory source, a fake Microsoft Graph, a fake Gmail and SQLite in memory or in temp folders: they never touch a real mailbox and never call a model.

## Contributing

Issues and pull requests are welcome; keep it dependency-free. [CONTRIBUTING.md](CONTRIBUTING.md) has what a pull request needs and how releases are made, [AGENTS.md](AGENTS.md) the invariants the code keeps, and [SECURITY.md](SECURITY.md) how to report a vulnerability privately. Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Related

[ai-crashtest](https://github.com/rbritta/ai-crashtest) runs an AI agent through the cases that matter and fails CI when an answer that must never ship shows up. [ai-sparring](https://github.com/rbritta/ai-sparring) has two AI agents argue a technical decision, with evidence, until they agree.

## License

[MIT](LICENSE)
