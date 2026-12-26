// Types for ai-mailroom. The README is the reference; these follow it.

/** An address as the source gives it. */
export interface Address {
  address: string;
  name: string;
}

/** An email as a source lists it: headers and the start of the body, no more. */
export interface ListedMail {
  /** The source's id: immutable on Graph, the message id on Gmail. */
  id: string;
  /** When it arrived, in UTC (ISO 8601). */
  receivedAt: string;
  from: Address;
  to: Address[];
  subject: string;
  /** The start of the body as text (Graph gives up to 255 characters; Gmail its snippet). */
  preview: string;
  /** The folder path, such as `Inbox/Bills` (on Gmail, the inbox tab or a label). */
  folder: string;
  hasAttachments: boolean;
  webLink?: string | null;
}

/** An email as the mailroom has it: the listed email, named by its mailbox. */
export interface MailroomMail extends ListedMail {
  /** `'<mailbox>:<id in that mailbox>'`. */
  id: string;
  /** The mailbox's name in `sources`. */
  mailbox: string;
  /** The id in that mailbox, for your own calls to its API. */
  sourceId: string;
}

/** An email as the catalog keeps it. */
export interface CatalogMail extends MailroomMail {
  /** How it first entered: by a rule or by the AI triage. Each delivery says it for its own subscriber. */
  matchedBy: 'rule' | 'ai';
  filedTo: string | null;
  filedAt: string | null;
  fileError: string | null;
}

export interface Attachment {
  name: string;
  contentType?: string;
  size?: number;
  /** A Buffer in Node. */
  content: Uint8Array;
}

export interface Header {
  name: string;
  value: string;
}

/** What a handler gets: the catalog email, how this subscriber got it, and lazy access to the rest. */
export interface Mail extends CatalogMail {
  matchedBy: 'rule' | 'ai';
  /** The body (text, or HTML with `bodyType: 'html'`), fetched when called. */
  body(): Promise<string>;
  attachments(): Promise<Attachment[]>;
  /** The internet headers: Authentication-Results, Reply-To, Sender... */
  headers(): Promise<Header[]>;
}

/** Where an email goes once every delivery is done, in the mailbox it came from. `false` leaves it where it is. */
export type Filing = false | {
  /** A folder path that exists in the mailbox, such as `Inbox/Bills`; on Gmail, a label, `Inbox`, `Archive` or `Trash`. */
  folder?: string;
  /** Categories added to the email (the ones it has stay); labels on Gmail. */
  categories?: string[];
  read?: boolean;
};

/** A text, a RegExp, or a list of them (any passes). */
export type Pattern = string | RegExp | Array<string | RegExp>;

/**
 * A listening rule. All fields of an object must pass; a list of rules passes when any does; a function
 * decides by itself. Text ignores case and accents.
 */
export type Rule = RuleFields | Rule[] | ((mail: MailroomMail) => boolean);

export interface RuleFields {
  /** `'@bank.example'` the domain; `'bank.example'` it or a subdomain; `'bills@bank.example'` the address; `'Bank'` a whole word of the address or name; a RegExp on the address. */
  from?: Pattern;
  to?: Pattern;
  subject?: Pattern;
  /** The subject or the preview. */
  text?: Pattern;
  /** The folder path or its start: `'Inbox/Bills'` also takes `'Inbox/Bills/2026'`. */
  folder?: Pattern;
  /** The mailbox's name in `sources`. */
  mailbox?: Pattern;
  attachments?: boolean;
  /** Rejects the email when it passes. */
  not?: Rule;
}

/**
 * What a handler returns: where the information went, and a filing for this email. A string is `where`.
 * `later` hands the same email to this subscriber again at that time, without counting an attempt.
 */
export type HandlerResult = void | null | undefined | string | { where?: string | null; file?: Filing; later?: Date | string | number | null };

/** A temporary subscriber that retired: `done` (`once`, and one email was done) or `expired` (past its `until`). */
export interface Retired { name: string; reason: 'done' | 'expired'; until: string; at: string }

export interface Subscriber {
  name: string;
  /** Rules that give the email to this subscriber without asking a model. */
  match?: Rule;
  /** In plain words, what it wants: the AI triage reads it for the email no rule gave this subscriber. */
  interest?: string;
  /** Only email from these mailboxes, by rule or by triage. Default: every mailbox. */
  mailboxes?: string[];
  /** Where its email goes once all its subscribers are done: one filing, or one per mailbox (`{ hotmail: {...}, gmail: {...} }`). */
  file?: Filing | Record<string, Filing>;
  /** How long one handler call may run, in ms (0: no limit). Default: the mailroom's. */
  timeoutMs?: number;
  /**
   * A temporary subscriber: it takes the email received before this date and then retires. Write a fixed
   * date, not "30 days from now": the same one on every start keeps it retired, another starts it again.
   */
  until?: string | Date;
  /** With `until`: retires as soon as one email is done, without waiting for the date. */
  once?: boolean;
  /** With `until`: called when it retires. If it throws, or the process stops first, it is called again. */
  onRetire?(retired: Retired, context: { signal: AbortSignal }): unknown;
  handle(mail: Mail, context: { signal: AbortSignal; attempt: number }): HandlerResult | Promise<HandlerResult>;
}

/** Who wants each email: mail id -> subscriber names, or an Error for an email it could not sort. */
export type Triage = (
  mails: MailroomMail[],
  subscribers: Array<{ name: string; interest?: string }>,
  options?: { signal?: AbortSignal | null },
) => Promise<Map<string, string[] | Error>>;

export interface ListOptions {
  since: string;
  limit?: number;
  signal?: AbortSignal;
  /** True for an id the mailroom has already seen: a source may skip reading it again. */
  known?: (id: string) => boolean;
}

export interface Listing {
  mails: ListedMail[];
  /** The time of the last email it looked at, skipped ones included. */
  through?: string | null;
  /** It stopped before the end (at `limit`, or at an email it could not read). Without it, a full page means more. */
  more?: boolean;
  /** Emails it gave up reading; the mailroom reports each once. */
  skipped?: Array<{ id: string; error: string }>;
}

/** Aborted when the mailroom closes and stops waiting. */
export interface SignalOption { signal?: AbortSignal | null }

export interface Source {
  /** Oldest first, from `since` on. */
  list(options: ListOptions): Promise<ListedMail[] | Listing>;
  /** One email by id, or null when it is gone. */
  get?(id: string, options?: SignalOption): Promise<ListedMail | null>;
  body?(id: string, options?: SignalOption): Promise<string>;
  headers?(id: string, options?: SignalOption): Promise<Header[]>;
  attachments?(id: string, options?: SignalOption): Promise<Attachment[]>;
  /** Moves the email; may return its new id. */
  move?(id: string, folder: string, options?: SignalOption): Promise<unknown>;
  update?(id: string, change: { categories?: string[]; read?: boolean }, options?: SignalOption): Promise<unknown>;
  /** Throws when the folder does not exist: the mailroom checks each subscriber's folders once. */
  resolveFolder?(path: string, options?: SignalOption): Promise<string>;
  /** Throws when the category does not exist (Gmail labels); a source where any category works leaves it out. */
  resolveCategory?(name: string, options?: SignalOption): Promise<string>;
  /** Called by the mailroom's close(), for a source with a connection of its own. */
  close?(): Promise<void>;
}

export interface ErrorContext {
  stage: 'ingest' | 'list' | 'sweep' | 'match' | 'triage' | 'triage-scope' | 'triage-park' | 'deliver' | 'deliver-loop' | 'onDead' | 'onRetire' | 'orphan' | 'file' | 'file-check' | 'replay' | 'lock' | 'close' | string;
  mailbox?: string;
  subscriber?: string;
  mailId?: string;
  attempts?: number;
  dead?: boolean;
  folder?: string;
  count?: number;
}

export interface MailroomOptions {
  /** The mailboxes, by name: letters, digits, `-` and `_`, up to 32. Keep the names: they are part of each email's id. */
  sources: Record<string, Source>;
  /** A file path, `':memory:'`, or a store from openStore (left open by close). */
  store: string | Store;
  triage?: Triage | null;
  /** Only email that passes this rule goes to the AI triage. */
  triageScope?: Rule | null;
  /** The longest the triage of one tick may take, in ms. Default 5 minutes. Past it, what the triage finished is kept. */
  triageTimeoutMs?: number;
  /** The longest one mailbox's listing may take, in ms. Default 10 minutes. The other mailboxes do not wait for it. */
  listTimeoutMs?: number;
  retry?: { delays?: number[]; maxAttempts?: number };
  /** Read from this date on the first run of a mailbox, instead of from now. */
  startFrom?: string | Date | null;
  maxPerTick?: number;
  overlapMs?: number;
  /** How long one handler call may run, in ms (0: no limit). Default 15 minutes. */
  timeoutMs?: number;
  onDead?: ((dead: { subscriber: string; mail: CatalogMail | null; error: Error; attempts: number }) => unknown) | null;
  /** Where problems go. Without it: `log.error`, else `log.warn`, else console.warn. */
  onError?: ((error: Error, context: ErrorContext) => unknown) | null;
  /** Where the mailroom's notices go. `false`: nowhere (problems still go to onError or console.warn). */
  log?: false | null | { info?: (message: string) => void; warn?: (message: string) => void; error?: (message: string) => void };
  now?: () => number;
}

export interface TickResult {
  listed: number;
  entered: number;
  held?: number;
  /** Email that showed up after its time, caught by the overlap or the hourly look back. */
  late?: number;
  first?: boolean;
  idle?: boolean;
  closed?: boolean;
  error?: string;
}

export type DeliveryStatus = 'pending' | 'running' | 'done' | 'dead' | 'dismissed';

export interface Delivery {
  subscriber: string;
  matchedBy: 'rule' | 'ai';
  status: DeliveryStatus;
  attempts: number;
  location: string | null;
  error: string | null;
  doneAt: string | null;
  nextAt: string | null;
}

export interface CatalogEntry extends CatalogMail {
  deliveries: Delivery[];
}

export interface CatalogQuery {
  subscriber?: string | null;
  mailbox?: string | null;
  /** Each word looked for in the subject, sender, preview or where the subscribers put it; no case or accents. */
  text?: string | null;
  /** Received at or after. */
  since?: string | Date | null;
  /** Received before. */
  until?: string | Date | null;
  status?: DeliveryStatus | null;
  /** `'done'`: filed; `'waiting'`: not yet; `'failed'`: the filing failed (retrying or given up). */
  filing?: 'done' | 'waiting' | 'failed' | null;
  /** Default 50. */
  limit?: number;
  offset?: number;
}

/** An email the AI triage could not sort yet. */
export interface Unsorted {
  id: string;
  mailbox: string;
  receivedAt: string;
  folder: string | null;
  state: 'held' | 'parked' | 'gave-up';
  tries: number;
  error: string | null;
  nextAt: string | null;
}

export interface Counts {
  mails: number;
  filed: number;
  /** Email whose filing failed (retrying or given up): `catalog({ filing: 'failed' })`. */
  fileFailed: number;
  deliveries: Array<{ subscriber: string; status: DeliveryStatus; n: number }>;
  unsorted: Partial<Record<Unsorted['state'], number>>;
}

export interface MailboxStatus {
  /** Where the next listing starts, or null before the first run. */
  cursor: string | null;
  /** The last listing's error, or null. */
  error: string | null;
  /** Email that showed up after its time, caught by the overlap or the hourly look back, since the mailroom started. */
  late: number;
}

export interface Status extends Counts {
  mailboxes: Record<string, MailboxStatus>;
  subscribers: string[];
  /** Temporary subscribers that retired. */
  retired: Retired[];
  /** Subscribers with deliveries waiting but no longer subscribed. */
  orphans: string[];
}

export interface Mailroom {
  /** Adds a subscriber; returns a function that removes that subscriber and says whether it did. */
  subscribe(subscriber: Subscriber): () => boolean;
  tick(): Promise<TickResult>;
  /** Waits until no tick, delivery or filing is running. */
  drain(): Promise<void>;
  replay(name: string, options: { since: string | Date; limit?: number; mailbox?: string | null }): Promise<{ listed: number; queued: number; unsorted: number; truncated: boolean; through: string | null }>;
  /** Ticks now and every `everyMs`. The timer keeps the process alive unless `keepAlive` is false. */
  start(options?: { everyMs?: number; keepAlive?: boolean }): void;
  stop(): void;
  /** Stops the timer, waits up to `graceMs` (10 s) for what runs, then aborts the handlers and requeues them; releases the lock. */
  close(options?: { graceMs?: number }): Promise<void>;
  /** The names in `sources`. */
  mailboxes(): string[];
  catalog(query?: CatalogQuery): CatalogEntry[];
  status(): Status;
  unsorted(): Unsorted[];
  /** Queues a dead, dismissed or pending delivery again; a done one only with `force`. Returns 1 or 0. */
  retry(mailId: string, subscriber: string, options?: { force?: boolean }): number;
  dismiss(mailId: string, subscriber: string): number;
  retryFiling(mailId: string): number;
  /** Files an email now, whatever its subscribers said. */
  file(mailId: string, filing: Exclude<Filing, false>): Promise<void>;
  /** Takes one email out of the catalog for good. */
  forget(mailId: string): boolean;
  /** Takes out the finished email received before `before`, and the unsorted email the triage gave up on. */
  prune(options: { before: string | Date }): { mails: number; unsorted: number };
  store: Store;
}

export function createMailroom(options: MailroomOptions): Mailroom;

/** The SQLite store. The mailroom uses all of it; these are the parts meant for scripts and the CLI. */
export interface Store {
  file: string;
  catalog(query?: CatalogQuery): CatalogEntry[];
  counts(): Counts;
  unsorted(): Unsorted[];
  /** The cursor of each mailbox the store has read: name -> ISO time. */
  cursors(): Record<string, string | null>;
  getMeta<T = unknown>(key: string, fallback?: T): T;
  setMeta(key: string, value: unknown): void;
  deleteMeta(key: string): number;
  retry(mailId: string, subscriber: string, now: number, options?: { force?: boolean }): number;
  dismiss(mailId: string, subscriber: string, now: number): number;
  retryFiling(mailId: string): number;
  forget(mailId: string): boolean;
  prune(before: string): { mails: number; unsorted: number };
  close(): void;
}

/** `mustExist`: refuse a file that is not there, instead of creating it. */
export function openStore(file: string, options?: { readOnly?: boolean; mustExist?: boolean }): Store;

export function matches(rule: Rule, mail: MailroomMail | ListedMail): boolean;
/** Throws, naming `where`, when a rule would take every email or cannot work. */
export function checkRule(rule: Rule, where?: string): void;

export interface AskOptions {
  /** The JSON schema of the answer, for structured output. */
  schema: Record<string, unknown>;
  /** Aborted when the call takes longer than `timeoutMs`, or the mailroom closes. */
  signal: AbortSignal;
}

export interface AiTriageOptions {
  /** Sends one request to a model; returns its text, or `{ text, usage }` to pass the usage to `onCall`. */
  ask(system: string, prompt: string, options: AskOptions): Promise<string | { text: string; usage?: unknown }>;
  /** Emails per call. Default 25. */
  batchSize?: number;
  /** How much of the preview goes to the model. Default 300. */
  previewChars?: number;
  /** Replace addresses, links and numbers of four digits or more with [email], [link] and [number] (default true); or your own function. */
  mask?: boolean | ((text: string) => string);
  /** The longest one call may take, in ms. Default 60 s. */
  timeoutMs?: number;
  /** Called after every call, for logs and cost. */
  onCall?: ((call: { emails: number; ms: number; error: Error | null; usage: unknown }) => void) | null;
  /** Names the emails of each call (`call` counts from 1). Default: random, new for every batch. The eval passes fixed ones. */
  ids?: (count: number, call: number) => string[];
}

export function aiTriage(options: AiTriageOptions): Triage;
/** The JSON schema of the triage answer for these subscriber names. */
export function answerSchema(names: string[]): Record<string, unknown>;
/** The masking aiTriage applies to the subject and preview. */
export function maskText(text: string, mask?: boolean | ((text: string) => string)): string;

/** What graphSource and gmailSource share. */
export interface HttpSourceOptions {
  /** An access token got your way. `refresh` is true after a 401. Cut by `timeoutMs` like a request. */
  getToken(options: { refresh: boolean; signal: AbortSignal }): Promise<string>;
  fetch?: typeof fetch;
  baseUrl?: string;
  /** `'text'` (default) or `'html'`, for `body()`. */
  bodyType?: 'text' | 'html';
  /** Requests at a time. Default 4. */
  maxConcurrent?: number;
  /** The longest Retry-After it waits; a longer one fails the call. Default 10 minutes. */
  maxRetryWaitMs?: number;
  /** One request's limit, in ms. Default 60 s. */
  timeoutMs?: number;
  /** How long folder names are kept before they are read again. Default 15 minutes. */
  cacheMs?: number;
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
}

export interface GraphSourceOptions extends HttpSourceOptions {
  /** `'me'`, or a user's address for an app-only token. */
  mailbox?: string;
  /** Well-known folder keys or paths that are never listed. Default: sent items, drafts, deleted items, junk, outbox. */
  skipFolders?: string[];
  pageSize?: number;
}

export interface FullSource extends Required<Omit<Source, 'list' | 'resolveCategory' | 'close'>> {
  list(options: ListOptions): Promise<Listing & { through: string | null; more: boolean }>;
}

export interface GraphSource extends FullSource {
  folderPathOf(folderId: string): Promise<string>;
}

export function graphSource(options: GraphSourceOptions): GraphSource;

export interface GmailSourceOptions extends HttpSourceOptions {
  /** `'me'`, or an address with domain-wide delegation. */
  user?: string;
  /** Label ids that are never listed unless the email is also in the inbox. Default: SENT, DRAFT, SPAM, TRASH, CHAT. */
  skipLabels?: string[];
  /** File the whole conversation, so it leaves the inbox; default false (only the email). */
  fileThread?: boolean;
}

export interface GmailSource extends FullSource {
  resolveCategory(name: string, options?: SignalOption): Promise<string>;
}

export function gmailSource(options: GmailSourceOptions): GmailSource;

export interface ImapSourceOptions {
  /** imap.gmail.com, imap.mail.yahoo.com, imap.mail.me.com, or your provider's. TLS only. */
  host: string;
  /** Default 993. */
  port?: number;
  /** Usually the whole address. */
  user: string;
  /** An app password (Gmail, Yahoo, iCloud) or the mailbox password. Give this or getPassword. */
  password?: string;
  /** Asked at each login, so the password needs no place in memory or code. */
  getPassword?(options: { signal: AbortSignal }): Promise<string> | string;
  /** Only these folder paths and the folders under them (`'Inbox'`, `'Inbox/Bills'`). Default: every folder. Not used on Gmail, which lists All Mail. */
  folders?: string[] | null;
  /** Folder paths never listed, besides sent, drafts, junk and trash. Not used on Gmail. */
  skipFolders?: string[];
  /** `'text'` (default) or `'html'`, for `body()`. */
  bodyType?: 'text' | 'html';
  /** One command's limit, in ms. Default 60 s. */
  timeoutMs?: number;
  /** An unused connection logs out after this, in ms. Default 60 s. */
  idleMs?: number;
  /** How long folder names are kept before they are read again. Default 15 minutes. */
  cacheMs?: number;
  /** Returns the socket (a `net.Socket` or `tls.TLSSocket`) instead of a TLS connection to host and port: for tests and proxies. */
  connect?: ((to: { host: string; port: number }) => unknown) | null;
}

export interface ImapSource extends FullSource {
  resolveCategory(name: string, options?: SignalOption): Promise<string>;
  /** Logs out now. The mailroom's close() calls it; an idle connection logs out by itself. */
  close(): Promise<void>;
}

/** Any mailbox that speaks IMAP, with an app password: no cloud console, no OAuth client. On Gmail it reads All Mail once and files with labels. */
export function imapSource(options: ImapSourceOptions): ImapSource;

/** What gmailLogin and outlookLogin resolve with; a token file holds it plus `savedAt`. */
export type MailboxLogin =
  | { provider: 'gmail'; clientId: string; clientSecret: string; refreshToken: string; scope: string; account: string | null }
  | { provider: 'outlook'; clientId: string; tenant: string; refreshToken: string; scope: string; account: string | null };

export type SavedLogin = MailboxLogin & { savedAt: string };

export interface GoogleClientJson {
  installed?: { client_id: string; client_secret: string; [key: string]: unknown };
  client_id?: string;
  client_secret?: string;
  clientId?: string;
  clientSecret?: string;
}

export interface GmailLoginOptions {
  /** The JSON downloaded for a "Desktop app" OAuth client, or { clientId, clientSecret }. */
  client: GoogleClientJson;
  /** Default `https://www.googleapis.com/auth/gmail.modify`. */
  scope?: string;
  /** Shows the consent URL; prints it by default. */
  onUrl?: (url: string) => void | Promise<void>;
  signal?: AbortSignal | null;
  fetch?: typeof fetch;
  /** The loopback address Google's redirect comes back to. Default `'127.0.0.1'`. */
  host?: string;
  /** The whole login's limit, in ms (0: none). Default 10 minutes. */
  timeoutMs?: number;
}

/** One Gmail login in the browser: a redirect to 127.0.0.1 with PKCE and a random state. */
export function gmailLogin(options: GmailLoginOptions): Promise<Extract<MailboxLogin, { provider: 'gmail' }>>;

export interface DeviceCode { message: string; userCode: string; verificationUri: string; expiresIn: number }

export interface OutlookLoginOptions {
  /** The Application (client) ID of a registration that allows public client flows. */
  clientId: string;
  /** Default `['Mail.ReadWrite', 'offline_access']`; bare Graph names get `https://graph.microsoft.com/`. Must hold offline_access. */
  scopes?: string[];
  /** `'consumers'` (default), `'common'`, `'organizations'` or a tenant id. */
  tenant?: string;
  /** Shows the code; prints `message` by default. */
  onCode?: (code: DeviceCode) => void | Promise<void>;
  signal?: AbortSignal | null;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
}

/** One Outlook.com or Microsoft 365 login with a device code. */
export function outlookLogin(options: OutlookLoginOptions): Promise<Extract<MailboxLogin, { provider: 'outlook' }>>;

/** Writes the login to `file` atomically (mode 0o600 where the system has modes), creating the folder. */
export function saveToken(file: string, login: MailboxLogin): Promise<SavedLogin>;

export interface TokenFileOptions {
  fetch?: typeof fetch;
  now?: () => number;
  /** One refresh's limit, in ms. Default 60 s. */
  timeoutMs?: number;
}

/** The getToken of gmailSource or graphSource, from a file saved by `ai-mailroom login` or saveToken. */
export function tokenFile(file: string, options?: TokenFileOptions): (options?: { refresh?: boolean; signal?: AbortSignal | null }) => Promise<string>;

export interface MemoryMailInput extends Partial<Omit<ListedMail, 'from' | 'receivedAt'>> {
  id: string;
  receivedAt: string | Date;
  from?: string | Address;
  body?: string;
  attachments?: Attachment[];
  headers?: Header[];
  categories?: string[];
  read?: boolean;
}

export interface MemorySource extends Required<Omit<Source, 'list' | 'resolveFolder' | 'resolveCategory'>> {
  list(options: { since: string; limit?: number }): Promise<ListedMail[]>;
  add(mail: MemoryMailInput): ListedMail & { categories: string[]; read: boolean };
  mails: Map<string, ListedMail & { body: string; categories: string[]; read: boolean }>;
  calls: Record<'list' | 'get' | 'body' | 'headers' | 'attachments' | 'move' | 'update', number>;
}

export function memorySource(mails?: MemoryMailInput[]): MemorySource;
