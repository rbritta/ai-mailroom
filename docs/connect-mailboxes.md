# Connecting Outlook.com and Gmail

**Checked on 2026-12-14, with ai-mailroom 0.1.0.** Microsoft and Google change their consoles often. If a screen looks different, look for the setting names in **bold**: those change less than the menus.

ai-mailroom logs in nowhere. Each source calls your `getToken({ refresh })` before every request, and your function returns an access token. It should keep the token until it is about to expire. This page shows how to get that token for a personal mailbox: what to set up in each console once, the first login, and the `getToken` to pass to the source.

- [Outlook.com and Hotmail](#outlookcom-and-hotmail-microsoft-graph)
- [Gmail](#gmail-gmail-api)
- [When a login stops working](#when-a-login-stops-working)

## Outlook.com and Hotmail (Microsoft Graph)

You end up with an **Application (client) ID** and no secret. You log in once with a device code, and a token cache file keeps you logged in.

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
5. **Log in once** with [MSAL](https://github.com/AzureAD/microsoft-authentication-library-for-js/tree/dev/lib/msal-node):
   - authority `https://login.microsoftonline.com/consumers`;
   - a device code;
   - a cache plugin that writes the token cache to a file only you can read.

   On Windows, `@azure/msal-node-extensions` encrypts that file for your user (DPAPI). The code is in the README, under [Sources](../README.md#sources). The device code prints a short code to enter at microsoft.com/link, in a browser logged in to the mailbox.
6. **getToken.** `acquireTokenSilent` with `forceRefresh: refresh` (also in the README). MSAL keeps the access token and renews it from the cache.

## Gmail (Gmail API)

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
6. **Log in once.** The script below has no dependencies. It opens a port on 127.0.0.1 for Google to send the login back to, with PKCE. It asks for `gmail.modify`, or `gmail.readonly` if the mailroom files nothing, and saves the refresh token.

   ```sh
   node gmail-login.js client.json gmail-token.json
   ```

   ```js
   // gmail-login.js: one login in the browser; saves the refresh token
   const http = require('http');
   const crypto = require('crypto');
   const fs = require('fs');

   const [clientFile, tokenFile] = process.argv.slice(2);
   const { installed: client } = JSON.parse(fs.readFileSync(clientFile, 'utf8'));
   const scope = 'https://www.googleapis.com/auth/gmail.modify';
   const verifier = crypto.randomBytes(32).toString('base64url');
   const state = crypto.randomBytes(16).toString('hex');
   let redirect;

   const server = http.createServer(async (req, res) => {
     const url = new URL(req.url, 'http://127.0.0.1');
     if (url.pathname !== '/' || url.searchParams.get('state') !== state) return res.writeHead(404).end();
     const code = url.searchParams.get('code');
     if (!code) { res.end(`Not logged in: ${url.searchParams.get('error')}`); return server.close(); }
     const r = await fetch('https://oauth2.googleapis.com/token', {
       method: 'POST',
       body: new URLSearchParams({
         code, code_verifier: verifier, redirect_uri: redirect, grant_type: 'authorization_code',
         client_id: client.client_id, client_secret: client.client_secret,
       }),
     });
     const got = await r.json();
     if (!got.refresh_token) { res.end('No refresh token: see the console.'); console.error(got); return server.close(); }
     fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: got.refresh_token, scope: got.scope }), { mode: 0o600 });
     res.end('Logged in: you can close this tab.');
     console.log(`saved ${tokenFile}`);
     server.close();
   });

   server.listen(0, '127.0.0.1', () => {
     redirect = `http://127.0.0.1:${server.address().port}`;
     const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
     auth.search = new URLSearchParams({
       client_id: client.client_id, redirect_uri: redirect, response_type: 'code', scope, state,
       access_type: 'offline', prompt: 'consent',
       code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
     });
     console.log(`Open this in a browser logged in to the mailbox:\n${auth}`);
   });
   ```

7. **getToken.** No library needed. An access token lasts about an hour, so keep it until a few minutes before it ends:

   ```js
   const { installed: client } = JSON.parse(fs.readFileSync('client.json', 'utf8'));
   const { refresh_token } = JSON.parse(fs.readFileSync('gmail-token.json', 'utf8'));
   let cached = null;

   async function googleToken({ refresh, signal } = {}) {
     if (!refresh && cached && cached.until > Date.now()) return cached.token;
     const r = await fetch('https://oauth2.googleapis.com/token', {
       method: 'POST',
       signal,
       body: new URLSearchParams({ client_id: client.client_id, client_secret: client.client_secret, refresh_token, grant_type: 'refresh_token' }),
     });
     const got = await r.json();
     if (!r.ok || !got.access_token) throw new Error(`Gmail token: ${got.error_description || got.error || r.status}`);
     cached = { token: got.access_token, until: Date.now() + (got.expires_in - 300) * 1000 };
     return cached.token;
   }

   const gmail = gmailSource({ getToken: googleToken });
   ```

   With [google-auth-library](https://github.com/googleapis/google-auth-library-nodejs) instead, see [Sources](../README.md#sources) in the README.

## When a login stops working

The source's error says `getToken` failed, or Graph or Gmail answers 401 even after a fresh token.

- **Outlook.com**: the refresh token ends after 90 days without use, when the password changes, or when the app's access is removed at account.live.com/consent/Manage. Log in again with the device code.
- **Gmail**: the refresh token ends after 7 days while the app is in Testing; after 6 months without use; when the password changes (with the Gmail scopes); when the access is removed at myaccount.google.com/connections; or once an account has more than 100 refresh tokens for the same client (the oldest goes). Run the login script again.

In both cases, a mailbox that fails is reported on each tick (`onError`, stage `list`), and the other mailboxes go on.
