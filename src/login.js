'use strict';

/**
 * Optional logins for a person's own mailbox, with no dependencies: Gmail in
 * the browser (a redirect to 127.0.0.1 with PKCE), Outlook.com and Hotmail with
 * a device code, a token file that keeps the refresh token, and
 * `tokenFile(file)`, the `getToken` the sources take. The mailroom itself still
 * logs in nowhere: these only spare a person a login script of their own.
 *
 * A token file opens the mailbox: it is written only by its owner's account
 * (mode 0o600 where the system has file modes), and no error here ever carries
 * a token or a secret.
 */

const http = require('http');
const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const { linked, span } = require('./util');
const { pause } = require('./sources/http');

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GMAIL_PROFILE = 'https://gmail.googleapis.com/gmail/v1/users/me/profile';
const GMAIL_MODIFY = 'https://www.googleapis.com/auth/gmail.modify';
const MS_LOGIN = 'https://login.microsoftonline.com';
const GRAPH = 'https://graph.microsoft.com';
const GRAPH_ME = `${GRAPH}/v1.0/me?$select=mail,userPrincipalName`;
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
// these go to Microsoft as they are; every other bare name is a Graph permission
const BARE_SCOPES = new Set(['offline_access', 'openid', 'profile', 'email']);
// consumers, common, organizations, a tenant id or a domain: never a path
const TENANT = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const PROVIDERS = new Set(['gmail', 'outlook']);
// an access token is renewed this long before it ends, so a request never leaves with one about to expire
const EARLY_MS = 5 * 60e3;

const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isFn = (f) => typeof f === 'function';
const oneLine = (s) => String(s).split(/\r?\n/)[0].trim().slice(0, 200);

function checkTimeout(where, ms, min) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < min) throw new Error(`${where}: timeoutMs must be a number of ms${min ? '' : ' (0: no limit)'}`);
}

/** `p`, or a rejection with the signal's reason when it aborts first. */
function abortable(p, signal) {
  if (!signal) return p;
  return new Promise((ok, no) => {
    if (signal.aborted) { no(signal.reason); return; }
    const stop = () => no(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    p.then(ok, no).finally(() => signal.removeEventListener('abort', stop));
  });
}

function parse(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** A form POST to a token endpoint: its status and its JSON ({} when it has none). */
async function postForm(doFetch, url, form, signal) {
  const res = await doFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    signal,
  });
  return { status: res.status, ok: res.ok, body: parse(await res.text()) };
}

/** A token endpoint's refusal in one line: its error code and the first line of the description. */
function describe({ status, body }) {
  const code = typeof body.error === 'string' ? body.error : `HTTP ${status}`;
  return isText(body.error_description) ? `${code}: ${oneLine(body.error_description)}` : code;
}

/** The address the new token belongs to, or null: a login does not fail for want of it. */
async function whoAmI(doFetch, url, token, pick, signal) {
  try {
    const res = await doFetch(url, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal });
    if (!res.ok) return null;
    const v = pick(parse(await res.text()));
    return isText(v) ? v : null;
  } catch {
    return null;
  }
}

/** The id and secret of a Google "Desktop app" OAuth client, from its downloaded JSON or given plainly. */
function googleClient(client) {
  const expected = 'the JSON downloaded for a "Desktop app" OAuth client, or { clientId, clientSecret }';
  if (!client || typeof client !== 'object') throw new Error(`gmailLogin: client is required: ${expected}`);
  if (client.web && !client.installed) {
    throw new Error('gmailLogin: client is a "Web application" OAuth client; create a "Desktop app" one, whose login comes back to 127.0.0.1');
  }
  const c = client.installed || client;
  const clientId = c.client_id || c.clientId;
  const clientSecret = c.client_secret || c.clientSecret;
  const missing = [!isText(clientId) && 'client_id', !isText(clientSecret) && 'client_secret'].filter(Boolean);
  if (missing.length) throw new Error(`gmailLogin: client has no ${missing.join(' and ')} (expected ${expected})`);
  return { clientId, clientSecret };
}

/** Answers the browser in plain text; resolves once the page is sent, or the browser is gone. */
function answer(res, status, text) {
  return new Promise((ok) => {
    if (res.writableEnded || res.destroyed) { ok(); return; }
    const t = setTimeout(ok, 2000);
    const done = () => { clearTimeout(t); ok(); };
    res.once('finish', done);
    res.once('close', done);
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
    res.end(`${text}\n`);
  });
}

function listen(server, host) {
  return new Promise((ok, no) => {
    server.once('error', no);
    server.listen(0, host, () => { server.off('error', no); ok(); });
  });
}

/** Closes the server and every connection a browser left open, so nothing keeps the process alive. */
function shut(server) {
  return new Promise((ok) => {
    server.close(() => ok());
    server.closeAllConnections();
  });
}

/**
 * One Gmail login in the browser. A server on `host`, on a free port, takes
 * Google's redirect: the authorization code, checked against a random `state`,
 * and exchanged with the PKCE verifier only this process knows. Asks for
 * offline access with the consent screen every time, so Google always sends a
 * refresh token. The server is closed however the login ends.
 */
async function gmailLogin({
  client,
  scope = GMAIL_MODIFY,
  onUrl = (url) => console.log(`Open this link in a browser logged in to the mailbox:\n${url}`),
  signal = null,
  fetch: doFetch = globalThis.fetch,
  host = '127.0.0.1',
  timeoutMs = 10 * 60e3,
} = {}) {
  const { clientId, clientSecret } = googleClient(client);
  if (!isText(scope)) throw new Error('gmailLogin: scope must be a string, such as the gmail.modify scope');
  if (!isFn(onUrl)) throw new Error('gmailLogin: onUrl must be a function');
  if (!isFn(doFetch)) throw new Error('gmailLogin: no fetch (Node 22+ has one; or pass fetch)');
  if (!isText(host)) throw new Error('gmailLogin: host must be an address, such as 127.0.0.1');
  checkTimeout('gmailLogin', timeoutMs, 0);
  if (signal && signal.aborted) throw signal.reason;

  const verifier = crypto.randomBytes(32).toString('base64url');
  const state = crypto.randomBytes(16).toString('hex');
  const own = linked(signal);
  const timer = timeoutMs ? setTimeout(() => own.abort(new Error(`gmailLogin: no login within ${span(timeoutMs)}; run it again`)), timeoutMs) : null;
  const server = http.createServer();
  let browser = null;   // the redirect that brought the code, answered once the login is done
  try {
    const redirect = new Promise((ok, no) => {
      server.on('request', (req, res) => {
        let url = null;
        try { url = new URL(req.url, 'http://loopback.invalid'); } catch { /* a request line that is no URL */ }
        // anything but Google's redirect for this login (a favicon, a guess, a second visit) changes nothing
        if (browser || !url || req.method !== 'GET' || url.pathname !== '/' || url.searchParams.get('state') !== state) {
          answer(res, 404, 'Not found.');
          return;
        }
        browser = res;
        const code = url.searchParams.get('code');
        const error = url.searchParams.get('error');
        if (code) ok(code);
        else if (error === 'access_denied') no(new Error('gmailLogin: the consent was declined in the browser (access_denied)'));
        else no(new Error(`gmailLogin: Google sent no code (${oneLine(error || 'and no error').slice(0, 80).replace(/[^\x20-\x7e]/g, '?')})`));
      });
      own.signal.addEventListener('abort', () => no(own.signal.reason), { once: true });
    });
    redirect.catch(() => {});   // awaited below; this only keeps an abort before then from going unhandled
    await listen(server, host);
    const redirectUri = `http://${host.includes(':') ? `[${host}]` : host}:${server.address().port}`;
    const auth = new URL(GOOGLE_AUTH);
    auth.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope,
      state,
      access_type: 'offline',
      prompt: 'consent',
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    await abortable(Promise.resolve().then(() => onUrl(auth.toString())), own.signal);
    const code = await redirect;

    const got = await postForm(doFetch, GOOGLE_TOKEN, {
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
    }, own.signal);
    if (!got.ok || !isText(got.body.access_token)) throw new Error(`gmailLogin: Google refused the code: ${describe(got)}`);
    if (!isText(got.body.refresh_token)) {
      throw new Error('gmailLogin: Google sent no refresh token. Check that the app is "In production" '
        + '(Google Auth Platform, Audience), then run the login again so the consent is asked again.');
    }
    const account = await whoAmI(doFetch, GMAIL_PROFILE, got.body.access_token, (p) => p.emailAddress, own.signal);
    if (own.signal.aborted) throw own.signal.reason;
    await answer(browser, 200, `Logged in${account ? ` as ${account}` : ''}. You can close this tab.`);
    return { provider: 'gmail', clientId, clientSecret, refreshToken: got.body.refresh_token, scope: got.body.scope || scope, account };
  } catch (e) {
    if (browser) await answer(browser, 400, `Not logged in: ${oneLine((e && e.message) || e).replace(/^gmailLogin: /, '')}\nSee the terminal.`);
    throw e;
  } finally {
    clearTimeout(timer);
    own.dispose();
    await shut(server);
  }
}

/** Microsoft's names for Graph permissions: `Mail.Read` is `https://graph.microsoft.com/Mail.Read`. */
const graphScope = (s) => (BARE_SCOPES.has(s) || s.includes('://') ? s : `${GRAPH}/${s}`);

/**
 * One Outlook.com (or Microsoft 365) login with a device code: Microsoft gives
 * a short code to enter at microsoft.com/link, in any browser, and this asks
 * every `interval` seconds whether it was entered. Needs an app registration
 * with "Allow public client flows" on, and no secret.
 */
async function outlookLogin({
  clientId,
  scopes = ['Mail.ReadWrite', 'offline_access'],
  tenant = 'consumers',
  onCode = ({ message }) => console.log(message),
  signal = null,
  fetch: doFetch = globalThis.fetch,
  sleep = pause,
} = {}) {
  if (!isText(clientId)) throw new Error('outlookLogin: clientId is required: the Application (client) ID of the app registration');
  if (!Array.isArray(scopes) || !scopes.length || !scopes.every(isText)) throw new Error("outlookLogin: scopes must be a list of names, such as ['Mail.ReadWrite', 'offline_access']");
  if (!scopes.includes('offline_access')) throw new Error('outlookLogin: scopes need offline_access, or Microsoft sends no refresh token');
  if (!isText(tenant) || !TENANT.test(tenant)) throw new Error('outlookLogin: tenant is consumers, common, organizations or a tenant id');
  if (!isFn(onCode)) throw new Error('outlookLogin: onCode must be a function');
  if (!isFn(doFetch)) throw new Error('outlookLogin: no fetch (Node 22+ has one; or pass fetch)');
  if (!isFn(sleep)) throw new Error('outlookLogin: sleep must be a function');
  if (signal && signal.aborted) throw signal.reason;

  const scope = scopes.map(graphScope).join(' ');
  const base = `${MS_LOGIN}/${tenant}/oauth2/v2.0`;
  const dc = await postForm(doFetch, `${base}/devicecode`, { client_id: clientId, scope }, signal);
  if (!dc.ok || !isText(dc.body.device_code)) {
    throw new Error(`outlookLogin: Microsoft gave no device code: ${describe(dc)}. Check the Application (client) ID, `
      + 'that "Allow public client flows" is Yes, and that the tenant fits the app\'s supported account types');
  }
  const { device_code: deviceCode, user_code: userCode, verification_uri: verificationUri } = dc.body;
  const expiresIn = Number(dc.body.expires_in) > 0 ? Number(dc.body.expires_in) : 900;
  const message = isText(dc.body.message) ? dc.body.message : `To sign in, open ${verificationUri} and enter the code ${userCode}.`;
  await abortable(Promise.resolve().then(() => onCode({ message, userCode, verificationUri, expiresIn })), signal);

  let interval = (Number(dc.body.interval) >= 1 ? Number(dc.body.interval) : 5) * 1000;
  let waited = 0;
  for (;;) {
    await sleep(interval, signal);
    if (signal && signal.aborted) throw signal.reason;
    waited += interval;
    const got = await postForm(doFetch, `${base}/token`, { grant_type: DEVICE_GRANT, client_id: clientId, device_code: deviceCode }, signal);
    if (got.ok && isText(got.body.access_token)) {
      if (!isText(got.body.refresh_token)) throw new Error('outlookLogin: Microsoft sent no refresh token; the scopes need offline_access');
      const account = await whoAmI(doFetch, GRAPH_ME, got.body.access_token, (me) => me.mail || me.userPrincipalName, signal);
      if (signal && signal.aborted) throw signal.reason;
      // the scope asked for, not the one granted: a refresh must ask again for offline_access, which Microsoft leaves out of its answer
      return { provider: 'outlook', clientId, tenant, refreshToken: got.body.refresh_token, scope, account };
    }
    const error = got.body.error;
    if (error === 'slow_down') interval += 5000;
    if ((error === 'authorization_pending' || error === 'slow_down') && waited < expiresIn * 1000) continue;
    if (error === 'authorization_pending' || error === 'slow_down' || error === 'expired_token' || error === 'code_expired') {
      throw new Error('outlookLogin: the code expired before the sign-in was finished; run the login again');
    }
    if (error === 'access_denied' || error === 'authorization_declined') throw new Error('outlookLogin: the sign-in was declined');
    throw new Error(`outlookLogin: Microsoft refused the sign-in: ${describe(got)}`);
  }
}

/** What a token file must hold; names the field that is missing, never a value. */
function checkLogin(login, where) {
  if (!login || typeof login !== 'object' || Array.isArray(login)) throw new Error(`${where}: not a login (expected what gmailLogin or outlookLogin resolve with)`);
  if (!PROVIDERS.has(login.provider)) throw new Error(`${where}: provider must be gmail or outlook`);
  const need = ['clientId', 'refreshToken', ...(login.provider === 'gmail' ? ['clientSecret'] : [])];
  const missing = need.filter((k) => !isText(login[k]));
  if (missing.length) throw new Error(`${where}: no ${missing.join(', ')}`);
  if (login.provider === 'outlook' && login.tenant !== undefined && !(isText(login.tenant) && TENANT.test(login.tenant))) {
    throw new Error(`${where}: tenant is consumers, common, organizations or a tenant id`);
  }
}

/** A rename that waits out Windows briefly holding the old file (an antivirus, an indexer). */
async function replace(from, to) {
  for (let i = 0; ; i++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (e) {
      if (process.platform !== 'win32' || i >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      await pause(20 * 2 ** i);
    }
  }
}

/**
 * Saves a login to `file`, with `savedAt`: written to a file beside it, flushed
 * and renamed over it, so a crash never leaves half a token file. Only the
 * owner may read it (0o600; a new folder 0o700) where the system has modes.
 */
async function saveToken(file, login) {
  if (!isText(file)) throw new Error('saveToken: file is required');
  checkLogin(login, 'saveToken');
  const target = path.resolve(file);
  await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const saved = { ...login, savedAt: new Date().toISOString() };
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const fh = await fsp.open(tmp, 'wx', 0o600);
    try {
      await fh.writeFile(`${JSON.stringify(saved, null, 2)}\n`);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await replace(tmp, target);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  return saved;
}

/** The command that makes a token file again, for an error that says to. */
function loginAgain(login, file) {
  const out = /\s/.test(file) ? `"${file}"` : file;
  if (!login) return `npx ai-mailroom login gmail|outlook ... --out ${out}`;
  if (login.provider === 'gmail') {
    return `npx ai-mailroom login gmail --client <client.json> --out ${out}${/gmail\.readonly/.test(login.scope || '') ? ' --readonly' : ''}`;
  }
  const tenant = login.tenant && login.tenant !== 'consumers' ? ` --tenant ${login.tenant}` : '';
  const readonly = /(^|[\s/])Mail\.Read(\s|$)/.test(login.scope || '') ? ' --readonly' : '';
  return `npx ai-mailroom login outlook --client-id ${login.clientId} --out ${out}${tenant}${readonly}`;
}

/** `text` with the login's secrets taken out, in case an endpoint ever echoes one. */
function redact(text, login) {
  let s = String(text);
  for (const v of [login.refreshToken, login.clientSecret]) if (isText(v) && v.length > 3) s = s.split(v).join('[redacted]');
  return s;
}

/**
 * The `getToken({ refresh, signal })` the sources take, from a file saved by
 * `ai-mailroom login` or saveToken. The file is read on first use, and again
 * after a refresh fails (a new login may have replaced it). The access token is
 * kept until five minutes before it ends; `refresh: true` (the sources ask so
 * after a 401) gets a new one. Callers at the same time share one refresh, and
 * a caller's signal stops only its own wait. Microsoft may send a new refresh
 * token with each refresh: it is saved to the file before the access token is
 * returned. A refused refresh token says to log in again.
 */
function tokenFile(file, { fetch: doFetch = globalThis.fetch, now = Date.now, timeoutMs = 60e3 } = {}) {
  if (!isText(file)) throw new Error('tokenFile: the path of a file saved by `ai-mailroom login` is required');
  if (!isFn(doFetch)) throw new Error('tokenFile: no fetch (Node 22+ has one; or pass fetch)');
  if (!isFn(now)) throw new Error('tokenFile: now must be a function');
  checkTimeout('tokenFile', timeoutMs, 1);
  const target = path.resolve(file);
  let login = null;     // the file's login, read on first use and again after a refresh fails
  let cached = null;    // { token, until }
  let running = null;   // the refresh in flight, which every caller shares

  async function read() {
    let text;
    try {
      text = await fsp.readFile(target, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') throw new Error(`tokenFile: no token file at ${file}; log in first: ${loginAgain(null, file)}`);
      throw new Error(`tokenFile: could not read ${file} (${e.code || e.message})`);
    }
    let v;
    try {
      v = JSON.parse(text);
    } catch {
      // never the parser's message: it quotes the file, and the file holds the refresh token
      throw new Error(`tokenFile: ${file} is not JSON; log in again: ${loginAgain(null, file)}`);
    }
    checkLogin(v, `tokenFile: ${file}`);
    return v;
  }

  async function renew() {
    if (!login) login = await read();
    const current = login;
    const google = current.provider === 'gmail';
    const who = google ? 'Google' : 'Microsoft';
    const url = google ? GOOGLE_TOKEN : `${MS_LOGIN}/${current.tenant || 'consumers'}/oauth2/v2.0/token`;
    const form = google
      ? { grant_type: 'refresh_token', client_id: current.clientId, client_secret: current.clientSecret, refresh_token: current.refreshToken }
      : { grant_type: 'refresh_token', client_id: current.clientId, refresh_token: current.refreshToken, scope: current.scope || `${GRAPH}/Mail.ReadWrite offline_access` };
    const at = now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('timeout')), timeoutMs);
    let got;
    try {
      got = await postForm(doFetch, url, form, ac.signal);
    } catch (e) {
      login = null;
      throw new Error(ac.signal.aborted ? `tokenFile: ${who} did not answer in ${span(timeoutMs)}` : `tokenFile: could not reach ${who}: ${redact((e && e.message) || e, current)}`);
    } finally {
      clearTimeout(timer);
    }
    if (!got.ok || !isText(got.body.access_token)) {
      login = null;
      const why = redact(describe(got), current);
      if (got.status >= 400 && got.status < 500 && got.status !== 429) {
        throw new Error(`tokenFile: ${who} refused the refresh token in ${file} (${why}). Log in again: ${loginAgain(current, file)}`);
      }
      throw new Error(`tokenFile: ${who}'s token endpoint answered ${got.status} (${why}); the next request tries again`);
    }
    if (!google && isText(got.body.refresh_token) && got.body.refresh_token !== current.refreshToken) {
      // the newest refresh token is the one to use from now on, even if the file cannot be written
      login = { ...current, refreshToken: got.body.refresh_token };
      try {
        login = await saveToken(target, login);
      } catch (e) {
        throw new Error(`tokenFile: Microsoft sent a new refresh token, but ${file} could not be written (${e.code || 'error'})`);
      }
    }
    const life = Number(got.body.expires_in) > 0 ? Number(got.body.expires_in) * 1000 : 3600e3;
    cached = { token: got.body.access_token, until: at + Math.max(life - EARLY_MS, life / 2) };
    return cached.token;
  }

  return function getToken({ refresh = false, signal = null } = {}) {
    if (signal && signal.aborted) return Promise.reject(signal.reason);
    if (refresh) cached = null;
    if (cached && now() < cached.until) return Promise.resolve(cached.token);
    if (!running) running = renew().finally(() => { running = null; });
    return abortable(running, signal);
  };
}

module.exports = { gmailLogin, outlookLogin, saveToken, tokenFile };
