# Changelog

All notable changes to this project are documented here. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-12-26

### Added

- Temporary subscribers, for an email you expect once or for a while: `until` (a date) makes a subscriber take only the email received before it and then retire; `once` retires it as soon as one email is done; `onRetire({ name, reason, until, at })` is told which of the two it was. The retirement is kept in the store, so a restart does not bring the subscriber back, and another `until` starts it again. It does not expire while a mailbox it takes cannot be read, or while it has a delivery waiting. `status().retired` lists them.

## [0.3.1] - 2026-12-14

### Fixed

- On Node 22.13, a windows-1252 (or latin1) body read by `imapSource` came out as plain latin1 (`\x93` for a quote, `\x80` for the euro sign): it is decoded by hand now.

## [0.3.0] - 2026-12-14

Connecting a mailbox no longer needs a cloud console for most people.

### Added

- `imapSource({ host, user, password })`: any IMAP mailbox with an app password (Gmail, Yahoo, iCloud, Fastmail...), through a client and a MIME parser of its own, still with no dependencies. On Gmail it reads All Mail once, keeps `gmailSource`'s ids and files with labels.
- `npx ai-mailroom login outlook|gmail`: one login with no dependencies (Outlook.com and Hotmail with a device code, Gmail in the browser with PKCE) that saves a token file, and `tokenFile(file)`, the `getToken` the API sources take from it: the access token is kept until five minutes before it ends, callers share one refresh, and a new refresh token from Microsoft is saved back to the file. `gmailLogin`, `outlookLogin` and `saveToken` do the same from code.
- A source may have `close()`; the mailroom's `close()` calls it (IMAP logs out).

### Changed

- [Connecting your mailboxes](docs/connect-mailboxes.md) starts with the app password, and uses `ai-mailroom login` instead of a script of your own.

## [0.2.0] - 2026-12-14

### Added

- A handler can return `later` (a time) to get the same email again then, without spending an attempt: the delivery waits, pending, with its `where`.
- [Connecting Outlook.com and Gmail](docs/connect-mailboxes.md): the app registration in each console, step by step and dated, a first Gmail login and a `getToken` with no dependencies.

## [0.1.0] - 2026-12-14

The first release: one reader for your mailboxes, one queue, many subscribers.

### Added

- `createMailroom({ sources, store, ... })`: several mailboxes (`{ hotmail, gmail }`) read into one queue; each email says which mailbox it came from.
- Each mailbox keeps its own cursor and last error; one that fails, or hangs past `listTimeoutMs`, does not stop the others.
- Once an hour each mailbox's last day is listed again, and email that showed up later than the overlap is sorted and counted in `late`.
- `tick()` lists what is new, sorts it, queues one delivery per subscriber and starts them; it never waits for a handler or for the filing.
- Email nobody wants is dropped and never written down; the overlap with the previous listing is not sorted twice.
- `start({ everyMs, keepAlive })` runs on a timer, and a retry due before the next tick runs on time.
- `close({ graceMs })` waits for what runs, then aborts the handlers and the requests to the mailboxes, and requeues the deliveries without counting the attempt.
- Every option and subscriber field is checked when given; unknown ones are refused.
- Listening rules: `from`, `to`, `subject`, `text`, `folder`, `mailbox`, `attachments`, `not`, lists and functions, without case or accents.
- `checkRule` refuses a rule that would take every email or cannot work, such as one built from an unset setting.
- Subscribers take every mailbox or only their `mailboxes`, and may file differently in each (`file: { hotmail, gmail }`).
- Handlers get lazy `body()`, `attachments()` and `headers()`, an AbortSignal and the attempt, and return where the information went.
- A handler past `timeoutMs` fails, and its retry waits until the abandoned call settles.
- `aiTriage({ ask })`: subscribers with an `interest` are sorted by a model you call, in batches, with each email as one line of escaped JSON under made-up ids.
- The triage masks addresses, links and long numbers (`maskText`), checks every answer, splits a failing batch, spots a model that is down, and makes at most four calls per batch plus sixteen.
- `ask` gets a JSON schema and an AbortSignal, and may return the usage for `onCall`; the triage of a tick has its own time limit, past which what it finished is kept.
- Email the triage cannot sort holds its mailbox's cursor for six ticks, is then parked and tried every hour for a day (the due ones in one triage; a model that is down does not count as a try), and is let go if it leaves the mailbox.
- Retries after 1 min, 10 min and 1 h, then `dead` and `onDead` once; `retry` and `dismiss` from code or the CLI.
- A delivery left running by a process that died goes back to the queue, counting the attempt; deliveries of a removed subscriber are reported as orphans.
- Filing after every delivery, in the mailbox the email came from: folder, categories and read; moved first, marked after; retried twice, then `retryFiling`. Folders and Gmail labels are checked on the first tick.
- `file(mailId, f)` files one email later, such as a bill once it is paid.
- `catalog({ subscriber, mailbox, text, since, until, status, filing, limit, offset })`, with each word of `text` searched anywhere; `status().fileFailed`.
- `replay(name, { since, mailbox })`, which says where to go on when it stops at its limit; `forget(mailId)` and `prune({ before })`.
- `graphSource` for Outlook.com, Hotmail and Microsoft 365, with English folder paths in any mailbox language.
- `gmailSource` for Gmail, with labels as folders and filing as Gmail's "Move to" (`fileThread` for the whole conversation). Email already seen is not read again, and one that cannot be read stops the listing there, then is skipped after three tries.
- Both sources: 4 requests at a time, 60 s per request (a `getToken` that hangs included), one token refresh after a 401, retries after `Retry-After`, links followed only on the API's host, unknown options refused.
- The store is one SQLite file (`node:sqlite`), readable only by its owner, versioned for migrations.
- One mailroom per store: a lock refused under another path or link, taken over when its owner is gone or sends no heartbeat for ten minutes; a mailroom whose lock was taken writes nothing more.
- The `ai-mailroom` command: `status`, `list`, `dead`, `unfiled`, `unsorted`, `retry`, `dismiss`, `forget`, `prune` and `unlock`; it never creates a store, and prints a stranger's control codes as `?`.
- Types (`index.d.ts`), an offline demo with two mailboxes, and a triage eval of 67 invented emails, with Claude Haiku 5.5 recorded once and replayed in CI, whose table the README shows.
