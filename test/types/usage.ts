// The README's examples and the public API, written against index.d.ts. `npm run test:types` checks that
// it compiles; it never runs. When the README changes an example, change it here too.
import {
  aiTriage,
  answerSchema,
  checkRule,
  createMailroom,
  gmailSource,
  graphSource,
  imapSource,
  gmailLogin,
  outlookLogin,
  saveToken,
  tokenFile,
  maskText,
  matches,
  memorySource,
  openStore,
} from '../../index';
import type { CatalogEntry, Filing, Listing, Mail, MailboxStatus, Rule, Source, Status, Subscriber, TickResult, Unsorted } from '../../index';

declare const process: { once(event: string, fn: () => void): void; exit(code: number): never; exitCode?: number };
declare function notify(text: string): void;
declare function summarize(subject: string, body: string): Promise<string>;
declare function saveToLedger(mail: Mail, pdf: Uint8Array): Promise<number>;
declare function meter(emails: number, ms: number, usage: unknown): void;

// README: quick start, two mailboxes
async function quickStart(): Promise<void> {
  const room = createMailroom({
    sources: {
      gmail: imapSource({ host: 'imap.gmail.com', user: env.GMAIL_ADDRESS || '', password: env.GMAIL_APP_PASSWORD }),
      hotmail: graphSource({ getToken: tokenFile('./data/outlook-token.json') }),
    },
    store: './data/mailroom.db',
    onDead: ({ subscriber, mail, error }) => notify(`${subscriber} gave up on "${mail && mail.subject}": ${error.message}`),
    onError: (error, { stage, mailbox, subscriber, mailId }) => console.error(`[mail] ${stage} ${mailbox || ''} ${subscriber || ''} ${mailId || ''}: ${error.message}`),
  });
  room.subscribe({
    name: 'monthly-report',
    match: { from: '@research.example', subject: 'monthly report' },
    file: { folder: 'Reports', read: true },
    async handle(mail) {
      const body = await mail.body();
      const file = await summarize(mail.subject, body);
      return { where: file };
    },
  });
  room.start({ everyMs: 5 * 60e3 });
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { room.close().then(() => process.exit(0)); });
}
void quickStart;

// README: temporary subscribers
const photoExport: Subscriber = {
  name: 'photo-export',
  match: { from: 'no-reply@photos.example', subject: 'export is ready' },
  until: '2027-01-26',
  once: true,
  async handle(mail) { await notify(`Download it: ${mail.webLink}`); },
  onRetire: ({ reason }) => { if (reason === 'expired') notify('The export never came.'); },
};
void photoExport;

// README: run once, from cron
declare const monthlyReport: Subscriber;
async function main(): Promise<void> {
  let room;
  try {
    room = createMailroom({ sources: { main: memorySource() }, store: './data/mailroom.db', listTimeoutMs: 120e3 });
  } catch (e) {
    if ((e as { code?: string }).code === 'MAILROOM_LOCKED') return;
    throw e;
  }
  try {
    room.subscribe(monthlyReport);
    await room.tick();
    await room.drain();
  } finally {
    await room.close({ graceMs: 5000 });
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });

// README: listening rules
const rules: Rule = [
  { from: '@power.example', subject: ['bill', 'invoice'] },
  { mailbox: 'gmail', from: 'billing@water.example', not: { subject: 'newsletter' } },
  { subject: /invoice \d+/i, folder: 'Inbox', attachments: true },
];
const custom: Rule = (mail) => mail.mailbox === 'gmail' && mail.from.address.endsWith('.example') && mail.subject.length > 3;
checkRule(rules, 'my rules');
const taken: boolean = matches(custom, { id: 'gmail:x', mailbox: 'gmail', sourceId: 'x', receivedAt: '2026-12-14T10:00:00.000Z', from: { address: 'a@b.example', name: '' }, to: [], subject: 'Hello', preview: '', folder: 'Inbox', hasAttachments: false });
void taken;

// README: AI triage, with the Anthropic SDK's shape
declare const client: {
  messages: {
    create(req: object, opts?: { signal?: AbortSignal }): Promise<{ stop_reason: string | null; content: Array<{ type: string; text?: string }>; usage: { input_tokens: number; output_tokens: number } }>;
  };
};
const triage = aiTriage({
  async ask(system, prompt, { schema, signal }) {
    const res = await client.messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 4000,
      system,
      messages: [{ role: 'user', content: prompt }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema } },
    }, { signal });
    if (res.stop_reason === 'refusal') throw new Error('the triage was refused');
    return { text: res.content.filter((b) => b.type === 'text').map((b) => b.text).join(''), usage: res.usage };
  },
  onCall: ({ emails, ms, usage }) => meter(emails, ms, usage),
  mask: (text) => maskText(text).replace(/secret/gi, '[secret]'),
  timeoutMs: 30e3,
});
const schema: Record<string, unknown> = answerSchema(['ledger', 'receipts']);
void schema;

// README: handlers, filing, the catalog, the queue
const ledger: Subscriber = {
  name: 'ledger',
  match: { from: '@power.example', attachments: true },
  interest: 'Bills to pay: an amount and a due date, with or without a PDF.',
  timeoutMs: 2 * 60e3,
  mailboxes: ['home', 'work'],
  file: { home: { folder: 'Inbox/Bills', categories: ['To pay'] }, work: false },
  async handle(mail, { signal, attempt }) {
    if (signal.aborted || attempt > 3) return null;
    const pdf = (await mail.attachments()).find((a) => a.name.endsWith('.pdf'));
    if (!pdf) return { where: 'nothing to read', file: false };
    if (pdf.size === 0) return { where: 'the PDF is not ready', later: new Date(Date.parse(mail.receivedAt) + 3600e3) };
    const row = await saveToLedger(mail, pdf.content);
    const filing: Filing = mail.mailbox === 'gmail' ? { folder: 'Bills', read: true } : { categories: ['Paid'], read: true };
    return mail.matchedBy === 'ai' ? `ledger row ${row} (${mail.sourceId})` : { where: `ledger row ${row}`, file: filing };
  },
};

async function useTheQueue(): Promise<void> {
  const room = createMailroom({
    sources: { home: memorySource(), work: memorySource() },
    store: ':memory:',
    triage,
    triageScope: { folder: 'Inbox' },
    triageTimeoutMs: 60e3,
    retry: { delays: [60e3, 600e3], maxAttempts: 3 },
    log: false,
    startFrom: '2026-12-01',
  });
  const unsubscribe = room.subscribe(ledger);
  const r: TickResult = await room.tick();
  await room.drain();
  const found: CatalogEntry[] = room.catalog({ subscriber: 'ledger', mailbox: 'home', text: 'power bill', since: '2026-12-01', until: '2027-01-01', filing: 'failed', limit: 10, offset: 10 });
  const where = found.map((m) => m.deliveries.map((d) => `${m.mailbox}:${d.subscriber}:${d.status} -> ${d.location}`));
  const status: Status = room.status();
  const home: MailboxStatus | undefined = status.mailboxes.home;
  const unsorted: Unsorted[] = room.unsorted();
  const back: number = room.retry('home:m1', 'ledger', { force: true }) + room.dismiss('home:m1', 'ledger') + room.retryFiling('home:m1');
  await room.file('home:m1', { folder: 'Inbox/Bills/Paid' });
  const replayed = await room.replay('ledger', { since: new Date('2026-11-01'), mailbox: 'work' });
  const next: string | null = replayed.through;
  const failedFiling: number = status.fileFailed;
  const late: number | undefined = r.late;
  console.log(next, failedFiling, late);
  const gone: boolean = room.forget('home:m2');
  const pruned = room.prune({ before: '2026-06-01' });
  console.log(r.entered, where, home && home.cursor, status.orphans, unsorted.map((u) => `${u.mailbox} ${u.state} ${u.folder}`), back, replayed.truncated, gone, pruned.mails, room.mailboxes(), unsubscribe());
  await room.close();
}
void useTheQueue;

// README: sources and the store
const mailbox = memorySource([{ id: 'm1', receivedAt: new Date(), from: 'billing@power.example', subject: 'Your invoice', body: 'Total 10' }]);
mailbox.add({ id: 'm2', receivedAt: '2026-12-14T10:00:00-03:00', subject: 'Hello' });
const shared = graphSource({ getToken: async () => 'token', mailbox: 'shared@contoso.example', maxConcurrent: 2, skipFolders: ['sentitems', 'Inbox/Newsletters'], bodyType: 'html', timeoutMs: 30e3, cacheMs: 60e3 });
void shared.resolveFolder('Inbox/Bills');
// README: the Gmail token, with google-auth-library's shape
declare const google: { setCredentials(c: { refresh_token?: string }): void; getAccessToken(): Promise<{ token?: string | null }> };
declare const env: Record<string, string | undefined>;
async function googleToken({ refresh }: { refresh: boolean }): Promise<string> {
  if (refresh) google.setCredentials({ refresh_token: env.GMAIL_REFRESH_TOKEN });
  const { token } = await google.getAccessToken();
  if (!token) throw new Error('no Gmail token: get a new refresh token');
  return token;
}
const gmail = gmailSource({ getToken: googleToken, user: 'me', skipLabels: ['SENT', 'DRAFT'], bodyType: 'text', fileThread: true });
void gmail.move('18c4', 'Bills', { signal: new AbortController().signal });
void gmail.resolveCategory('To pay');
// README: IMAP with an app password
const yahoo = imapSource({ host: 'imap.mail.yahoo.com', user: 'ana@yahoo.example', password: env.YAHOO_APP_PASSWORD || '', skipFolders: ['Archive'] });
const icloud = imapSource({ host: 'imap.mail.me.com', user: 'ana@icloud.example', getPassword: async ({ signal }) => { void signal; return 'app-password'; }, folders: ['Inbox'], bodyType: 'html', timeoutMs: 30e3, idleMs: 30e3, cacheMs: 60e3, port: 993 });
void yahoo.resolveCategory('Paid');
void icloud.close();
// README: logging in from code
async function logIn(): Promise<void> {
  const g = await gmailLogin({ client: { installed: { client_id: 'id', client_secret: 'secret' } }, onUrl: (url) => console.log(url), timeoutMs: 60e3 });
  const o = await outlookLogin({ clientId: 'id', scopes: ['Mail.Read', 'offline_access'], tenant: 'consumers', onCode: ({ message }) => console.log(message) });
  const saved = await saveToken('./data/gmail-token.json', g);
  console.log(saved.savedAt, o.account, g.account);
  const viaApi = gmailSource({ getToken: tokenFile('./data/gmail-token.json', { timeoutMs: 30e3 }) });
  void viaApi;
}
void logIn;

// README: a source of your own
const own: Source = {
  async list({ since, limit, signal, known }): Promise<Listing> {
    const ids = ['a', 'b'].filter((id) => !(known && known(id)));
    void signal;
    return { mails: [], through: since, more: ids.length > (limit || 500), skipped: [{ id: 'c', error: 'unreadable' }] };
  },
  async body(id, { signal } = {}) { void signal; return id; },
};
void own;
const store = openStore('./data/mailroom.db', { readOnly: true, mustExist: true });
const lastWeek: CatalogEntry[] = store.catalog({ since: '2026-12-07', status: 'dead' });
console.log(lastWeek.length, store.counts().unsorted.parked, store.cursors().gmail, store.getMeta<{ at: string } | null>('cursor:gmail', null));
store.close();
