# Roadmap

## Next

- **Change feeds.** Each tick lists by arrival time across each mailbox today; Graph's delta query per
  folder and Gmail's history would read only what changed, and would also see email moved into a folder
  later.
- **An opaque cursor.** The cursor is a time; IMAP UIDs and Gmail history ids are not. The source should
  hand back a cursor of its own, and the mailroom keep it as it is.
- **The same email in two mailboxes.** An email forwarded from one mailbox to another is two emails today;
  an option could take the second as the first by its Message-ID.
- **IMAP: changes, not dates.** `imapSource` searches each folder by date; CONDSTORE (`CHANGEDSINCE`) and
  IDLE would read only what changed, and IDLE could wake the tick as push does.
- **Push instead of polling.** Graph change notifications and Gmail watch as an optional trigger for
  `tick()`, with the timer kept as the safety net.

## Later

- A digest subscriber: one message a day with what came in, who took it and where it went.
- Per-subscriber concurrency above one, for handlers that are slow but independent.
- A small read-only web page over the catalog.
