# Security policy

## Supported versions

Fixes go into the latest minor release only.

| Version | Supported |
| --- | --- |
| 0.1.x | Yes |

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately through GitHub instead: on the repository's **Security** tab, choose **Report a vulnerability** ([direct link](https://github.com/rbritta/ai-mailroom/security/advisories/new)).

Say which version or commit you used, what an attacker can do, and the smallest example that shows it. You will get an answer as soon as possible; once a fix is released, the advisory is published with credit to you, unless you would rather stay anonymous.

## What counts

ai-mailroom reads mailboxes and hands their email to code that acts on it, so the email itself is untrusted input. These are in scope:

- email whose sender, subject or preview steers the AI triage into delivering it to a subscriber that did not ask for it in a way rules would not have allowed, beyond what the model's own judgment explains, or that breaks the reading of the answer for other email in the batch;
- email that makes the library send more than the documented fields (mailbox name, sender, folder, subject, the start of the preview, masked) to the model `ask` calls, or anything to anyone else, the access token included;
- a folder path, a label, an id or a category from a mailbox that escapes into a different Graph or Gmail request than the one intended, or into another mailbox;
- the store keeping the sender or the subject of email nobody subscribed to;
- a crafted email that stops the mailroom for everyone (a tick that throws every time, a cursor that never moves).

What a subscriber's own handler does with the email it gets is that handler's responsibility: treat the body and the attachments as untrusted data, never as instructions. ai-mailroom trusts the tokens you give it and whoever can write to its store file.
