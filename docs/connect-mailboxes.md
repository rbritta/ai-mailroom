# Connecting your mailboxes

**Checked on 2026-12-14, with ai-mailroom 0.3.0.** Google, Microsoft, Yahoo and Apple change their settings pages often. If a screen looks different, look for the names in **bold**: those change less than the menus.

Each mailbox is yours to connect: nobody else's account or app is involved. Start with the easiest way that works for your mailbox:

| Mailbox | Easiest way | What you do once |
| --- | --- | --- |
| Gmail, Yahoo, iCloud, Fastmail, AOL, most others | [An app password (IMAP)](#an-app-password-imap) | Create an app password in the account's settings. |
| Outlook.com, Hotmail | [Microsoft Graph](#outlookcom-and-hotmail-microsoft-graph) | Register an app (no secret), then `npx ai-mailroom login outlook`. |
| Gmail, with the inbox tabs (Promotions, Social...) | [The Gmail API](#gmail-gmail-api) | A project in Google Cloud, then `npx ai-mailroom login gmail`. |

- [An app password (IMAP)](#an-app-password-imap)
- [Outlook.com and Hotmail](#outlookcom-and-hotmail-microsoft-graph)
- [Gmail through the Gmail API](#gmail-gmail-api)
- [When a login stops working](#when-a-login-stops-working)

## An app password (IMAP)

An app password is a second password, made for one program, that you can revoke on its own. Your real password never goes into your code, and no cloud console is needed.

1. **Two-step verification.** Turn it on for the account, if it is not on yet: providers give app passwords only to accounts that have it.
2. **The app password.**
   - **Gmail**: [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords). Name it `mailroom` and copy the 16 letters. Google does not offer it to accounts with Advanced Protection, and a work or school account may have it turned off by its admin.
   - **Yahoo** and **AOL**: **Account security**, then **Generate app password** (or **App passwords**).
   - **iCloud**: [account.apple.com](https://account.apple.com), **Sign-In and Security**, then **App-Specific Passwords**.
   - **Fastmail**: **Settings**, **Privacy & Security**, then **App passwords**, with IMAP access.
3. **The source.** Keep the password out of your code (an environment variable, a file only you can read, your system's credential store):

   ```js
   const { imapSource } = require('ai-mailroom');

   const gmail = imapSource({ host: 'imap.gmail.com', user: process.env.GMAIL_ADDRESS, password: process.env.GMAIL_APP_PASSWORD });
   ```

   The hosts: `imap.gmail.com`, `imap.mail.yahoo.com`, `imap.mail.me.com` (iCloud: `user` may need to be the name before the `@`), `imap.fastmail.com`, `imap.aol.com`; any other provider lists its IMAP host in its help pages. `getPassword({ signal })` instead of `password` reads it at each login.

The app password reads and changes the whole mailbox, as your password would: whoever has it can too. Revoke it on the same page when you stop using it.

## Outlook.com and Hotmail (Microsoft Graph)

You end up with an **Application (client) ID** and no secret. You log in once with a device code, and a token file keeps you logged in.

1. **A directory.** Microsoft no longer lets a personal account register an app without a directory (tenant). Create a free Azure account with the same personal account at [portal.azure.com](https://portal.azure.com). It comes with a **Default Directory**. A subscription with a card is not needed for app registrations.
2. **Register the app.** Go to the [Microsoft Entra admin center](https://entra.microsoft.com), then **App registrations**, then **New registration**.
   - Name: anything, for example `mailroom`.
   - **Supported account types**: **Personal Microsoft accounts only**.
   - Redirect URI: none.
   - Register, then copy the **Application (client) ID**.
3. **No secret, device code.** Under **Authentication**, set **Allow public client flows** to **Yes** and save.
4. **Permissions.** Under **API permissions**, choose **Add a permission**, then **Microsoft Graph**, then **Delegated permissions**:
   - **Mail.ReadWrite**, or **Mail.Read** if the mailroom files nothing;
   - **offline_access**, so the login lasts.

   A personal account consents for itself at the first login: no admin consent.
5. **Log in once.**

   ```sh
   npx ai-mailroom login outlook --client-id <Application (client) ID> --out outlook-token.json
   ```

   It prints a short code to enter at microsoft.com/link, in a browser logged in to the mailbox, and saves the refresh token to `outlook-token.json`, readable only by you. `--readonly` asks for `Mail.Read`.
6. **getToken.** `graphSource({ getToken: tokenFile('outlook-token.json') })`. Microsoft sends a new refresh token with refreshes and `tokenFile` saves it back, so the file must stay writable. With MSAL instead, see [Sources](../README.md#sources) in the README.

## Gmail (Gmail API)

For Gmail, [an app password](#an-app-password-imap) is enough unless you need the inbox tabs (`Inbox/Promotions`, `Inbox/Social`...), which IMAP does not show. The Gmail API needs a project of your own in Google Cloud, because an unverified app is limited to 100 users: nobody can share one with you.

You end up with a **client ID** and a **client secret** for a desktop app, and a **refresh token** from one login in the browser. For a desktop app the client secret is not a real secret, but keep both files private: whoever has the refresh token reads the mailbox.

1. **A project.** In [Google Cloud](https://console.cloud.google.com/projectcreate), create a project, for example `mailroom`. Use the Google account whose mailbox the mailroom will read.
2. **The API.** Open the [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com) with that project selected and choose **Enable**.
3. **The consent screen.** Open [Google Auth Platform](https://console.cloud.google.com/auth/overview) and choose **Get started**:
   - an app name;
   - your address as the support email;
   - **Audience**: **External**;
   - your address as the contact;
   - accept the terms.
4. **Publish it.** Under [Audience](https://console.cloud.google.com/auth/audience), choose **Publish app**, so the status reads **In production**.
   - In **Testing**, refresh tokens end after 7 days.
   - A personal app may stay unverified. Gmail scopes are restricted, so the login shows a "Google hasn't verified this app" warning (choose **Advanced**, then go on), and the app is limited to 100 users.
   - A token got while the app was in Testing keeps its 7 days: log in again after publishing. People report that the change can take a few hours to reach the consent screen.
5. **The client.** Under [Clients](https://console.cloud.google.com/auth/clients), choose **Create client**, set **Application type** to **Desktop app**, create it and **Download JSON**. Save it where only you can read it.
6. **Log in once.**

   ```sh
   npx ai-mailroom login gmail --client client.json --out gmail-token.json
   ```

   It prints a link to open in a browser logged in to the mailbox, takes Google's answer on a port of 127.0.0.1 (PKCE) and saves the refresh token with the client ID and secret, readable only by you. `--readonly` asks for `gmail.readonly`.
7. **getToken.** `gmailSource({ getToken: tokenFile('gmail-token.json') })`. With google-auth-library instead, see [Sources](../README.md#sources) in the README.

## When a login stops working

The source's error says `getToken` failed, or Graph or Gmail answers 401 even after a fresh token, or the IMAP server refuses the login.

- **An app password**: it stops when it is revoked, and on most providers when the account's password changes. Create a new one.

- **Outlook.com**: the refresh token ends after 90 days without use, when the password changes, or when the app's access is removed at account.live.com/consent/Manage. Run `npx ai-mailroom login outlook` again with the same `--out`.
- **Gmail**: the refresh token ends after 7 days while the app is in Testing; after 6 months without use; when the password changes (with the Gmail scopes); when the access is removed at myaccount.google.com/connections; or once an account has more than 100 refresh tokens for the same client (the oldest goes). Run `npx ai-mailroom login gmail` again with the same `--out`.

A running mailroom picks up a new token file without a restart. A mailbox that fails is reported on each tick (`onError`, stage `list`), and the other mailboxes go on.
