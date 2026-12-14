'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { gmailLogin, outlookLogin, saveToken, tokenFile } = require('../src/login');

// every request goes to a fake; one that reaches the real fetch is a bug in the test or the login
globalThis.fetch = async (url) => { throw new Error(`a test tried to reach the network: ${url}`); };

const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GMAIL_PROFILE = 'https://gmail.googleapis.com/gmail/v1/users/me/profile';
const MODIFY = 'https://www.googleapis.com/auth/gmail.modify';
const MS = 'https://login.microsoftonline.com';
const GRAPH_ME = 'https://graph.microsoft.com/v1.0/me';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const BIN = path.join(__dirname, '..', 'bin', 'ai-mailroom.js');

// invented values; the secrets must never show up in an error
const CLIENT = { installed: { client_id: 'desktop-client.apps.example', client_secret: 'client-secret-sauce', redirect_uris: ['http://localhost'] } };
const GMAIL_LOGIN = { provider: 'gmail', clientId: 'desktop-client.apps.example', clientSecret: 'client-secret-sauce', refreshToken: 'google-refresh-one', scope: MODIFY, account: 'reader@mail.example' };
const OUTLOOK_LOGIN = { provider: 'outlook', clientId: 'app-id', tenant: 'consumers', refreshToken: 'ms-refresh-one', scope: 'https://graph.microsoft.com/Mail.ReadWrite offline_access', account: 'reader@outlook.example' };

const answer = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: () => null },
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
});

/**
 * A fake fetch: each route (a URL prefix) answers from its script in order, an
 * answer being `{ status, body }` or a function of the request; every request
 * is recorded with its form.
 */
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const call = {
      url: String(url),
      method: init.method || 'GET',
      headers: init.headers || {},
      form: init.body ? Object.fromEntries(new URLSearchParams(init.body)) : null,
      signal: init.signal,
    };
    calls.push(call);
    const key = Object.keys(routes).find((k) => call.url.startsWith(k));
    if (!key) throw new Error(`no fake for ${call.url}`);
    const script = routes[key];
    const next = Array.isArray(script) ? script.shift() : script;
    if (!next) throw new Error(`the fake for ${key} has no answer left`);
    const out = typeof next === 'function' ? await next(call) : next;
    return answer(out.status || 200, out.body);
  };
  return { fetch, calls };
}

/** What a browser does with the redirect: a GET, the status and the page. */
function visit(url) {
  return new Promise((ok, no) => {
    http.get(url, { agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => ok({ status: res.statusCode, body }));
    }).on('error', no);
  });
}

/** Starts a Gmail login; `url` resolves with the consent URL it shows. */
function startGmail(options) {
  let shown;
  const url = new Promise((ok) => { shown = ok; });
  const done = gmailLogin({ client: CLIENT, onUrl: (u) => shown(new URL(u)), ...options });
  done.catch(() => {});
  return { url, done };
}

const back = (auth, extra) => `${auth.searchParams.get('redirect_uri')}/?${new URLSearchParams({ state: auth.searchParams.get('state'), ...extra })}`;
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mailroom-login-'));
const until = async (check) => { while (!check()) await new Promise((ok) => setImmediate(ok)); };

test('gmailLogin: PKCE and a random state; a wrong redirect gets 404 and the right one logs in', async () => {
  const g = fakeFetch({
    [GOOGLE_TOKEN]: { body: { access_token: 'google-access-one', refresh_token: 'google-refresh-one', expires_in: 3599, scope: MODIFY, token_type: 'Bearer' } },
    [GMAIL_PROFILE]: { body: { emailAddress: 'reader@mail.example', messagesTotal: 12 } },
  });
  const { url, done } = startGmail({ fetch: g.fetch });
  const auth = await url;
  const q = auth.searchParams;
  assert.equal(`${auth.origin}${auth.pathname}`, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(q.get('client_id'), 'desktop-client.apps.example');
  assert.equal(q.get('response_type'), 'code');
  assert.equal(q.get('scope'), MODIFY);
  assert.equal(q.get('access_type'), 'offline');
  assert.equal(q.get('prompt'), 'consent');
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.match(q.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  assert.match(q.get('state'), /^[0-9a-f]{32}$/);
  const redirect = q.get('redirect_uri');
  assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+$/);

  assert.equal((await visit(`${redirect}/?state=guessed&code=stolen`)).status, 404);
  assert.equal((await visit(`${redirect}/favicon.ico?state=${q.get('state')}&code=stolen`)).status, 404);
  assert.equal((await visit(`${redirect}/?code=stolen`)).status, 404);
  assert.equal(g.calls.length, 0, 'nothing was exchanged: the login goes on');

  const page = await visit(back(auth, { code: 'the-code', scope: MODIFY }));
  assert.equal(page.status, 200);
  assert.match(page.body, /^Logged in as reader@mail\.example\. You can close this tab\./);
  assert.deepEqual(await done, { provider: 'gmail', clientId: 'desktop-client.apps.example', clientSecret: 'client-secret-sauce', refreshToken: 'google-refresh-one', scope: MODIFY, account: 'reader@mail.example' });

  const [exchange, profile] = g.calls;
  assert.equal(exchange.method, 'POST');
  assert.equal(exchange.headers['Content-Type'], 'application/x-www-form-urlencoded');
  const { code_verifier: verifier, ...form } = exchange.form;
  assert.deepEqual(form, { code: 'the-code', redirect_uri: redirect, grant_type: 'authorization_code', client_id: 'desktop-client.apps.example', client_secret: 'client-secret-sauce' });
  assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), q.get('code_challenge'), 'the verifier matches the challenge');
  assert.equal(profile.url, GMAIL_PROFILE);
  assert.equal(profile.headers.Authorization, 'Bearer google-access-one');
  await assert.rejects(visit(redirect), { code: 'ECONNREFUSED' }, 'the server is closed');

  const other = startGmail({ fetch: g.fetch, timeoutMs: 0 });
  const second = await other.url;
  assert.notEqual(second.searchParams.get('state'), q.get('state'));
  assert.notEqual(second.searchParams.get('code_challenge'), q.get('code_challenge'));
  await visit(back(second, { error: 'access_denied' }));
  await assert.rejects(other.done, /declined/);
});

test('gmailLogin: no refresh token, a declined consent and a profile that fails', async () => {
  let g = fakeFetch({ [GOOGLE_TOKEN]: { body: { access_token: 'google-access-one', expires_in: 3599, scope: MODIFY } } });
  let login = startGmail({ fetch: g.fetch });
  let auth = await login.url;
  let page = await visit(back(auth, { code: 'the-code' }));
  assert.equal(page.status, 400);
  assert.match(page.body, /^Not logged in: Google sent no refresh token/);
  await assert.rejects(login.done, /no refresh token\. Check that the app is "In production".*run the login again so the consent is asked again/);
  await assert.rejects(visit(auth.searchParams.get('redirect_uri')), { code: 'ECONNREFUSED' });

  g = fakeFetch({});
  login = startGmail({ fetch: g.fetch });
  auth = await login.url;
  page = await visit(back(auth, { error: 'access_denied' }));
  assert.match(page.body, /^Not logged in: the consent was declined/);
  await assert.rejects(login.done, /^Error: gmailLogin: the consent was declined in the browser \(access_denied\)$/);
  assert.equal(g.calls.length, 0);

  g = fakeFetch({ [GOOGLE_TOKEN]: { status: 400, body: { error: 'invalid_grant', error_description: 'Bad Request' } } });
  login = startGmail({ fetch: g.fetch });
  await visit(back(await login.url, { code: 'old-code' }));
  await assert.rejects(login.done, /Google refused the code: invalid_grant: Bad Request/);

  g = fakeFetch({
    [GOOGLE_TOKEN]: { body: { access_token: 'google-access-one', refresh_token: 'google-refresh-one', expires_in: 3599 } },
    [GMAIL_PROFILE]: { status: 500, body: { error: { message: 'backend error' } } },
  });
  login = startGmail({ fetch: g.fetch, client: { clientId: 'plain-client', clientSecret: 'plain-secret' } });
  page = await visit(back(await login.url, { code: 'the-code' }));
  assert.match(page.body, /^Logged in\. You can close this tab\./);
  const got = await login.done;
  assert.equal(got.account, null, 'the profile is not worth failing the login for');
  assert.equal(got.scope, MODIFY, 'the scope asked for, when Google names none');
  assert.equal(got.clientId, 'plain-client');
});

test('gmailLogin: an abort or the time limit ends the login and closes the server', async () => {
  const ac = new AbortController();
  let login = startGmail({ fetch: fakeFetch({}).fetch, signal: ac.signal });
  let redirect = (await login.url).searchParams.get('redirect_uri');
  ac.abort(new Error('stopped by the caller'));
  await assert.rejects(login.done, /stopped by the caller/);
  await assert.rejects(visit(redirect), { code: 'ECONNREFUSED' });

  login = startGmail({ fetch: fakeFetch({}).fetch, timeoutMs: 50 });
  redirect = (await login.url).searchParams.get('redirect_uri');
  await assert.rejects(login.done, /^Error: gmailLogin: no login within 50 ms; run it again$/);
  await assert.rejects(visit(redirect), { code: 'ECONNREFUSED' });

  let shown = 0;
  const gone = AbortSignal.abort(new Error('already gone'));
  await assert.rejects(gmailLogin({ client: CLIENT, signal: gone, onUrl: () => { shown++; } }), /already gone/);
  assert.equal(shown, 0);
});

test('gmailLogin: the client is checked first, naming what is missing', async () => {
  await assert.rejects(gmailLogin({}), /client is required: the JSON downloaded for a "Desktop app" OAuth client/);
  await assert.rejects(gmailLogin({ client: { installed: { client_id: 'only-the-id' } } }), /^Error: gmailLogin: client has no client_secret \(expected/);
  await assert.rejects(gmailLogin({ client: { clientSecret: 'x' } }), /client has no client_id \(/);
  await assert.rejects(gmailLogin({ client: { other: {} } }), /client has no client_id and client_secret/);
  await assert.rejects(gmailLogin({ client: { web: { client_id: 'a', client_secret: 'b' } } }), /"Web application" OAuth client; create a "Desktop app" one/);
  await assert.rejects(gmailLogin({ client: CLIENT, timeoutMs: -1 }), /timeoutMs must be a number/);
  await assert.rejects(gmailLogin({ client: CLIENT, fetch: null }), /no fetch/);
});

const DEVICE = {
  device_code: 'device-code-xyz',
  user_code: 'ABCD-EFGH',
  verification_uri: 'https://microsoft.example/link',
  expires_in: 900,
  interval: 5,
  message: 'To sign in, open https://microsoft.example/link and enter the code ABCD-EFGH.',
};

test('outlookLogin: a device code, then pending, slow down (5 s more) and the token', async () => {
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  const m = fakeFetch({
    [`${MS}/consumers/oauth2/v2.0/devicecode`]: { body: DEVICE },
    [`${MS}/consumers/oauth2/v2.0/token`]: [
      { status: 400, body: { error: 'authorization_pending', error_description: 'AADSTS70016: pending' } },
      { status: 400, body: { error: 'slow_down' } },
      { body: { access_token: 'ms-access-one', refresh_token: 'ms-refresh-one', expires_in: 3600, scope: 'https://graph.microsoft.com/Mail.ReadWrite' } },
    ],
    [GRAPH_ME]: { body: { mail: null, userPrincipalName: 'reader@outlook.example' } },
  });
  const codes = [];
  const login = await outlookLogin({ clientId: 'app-id', onCode: (c) => { codes.push(c); }, fetch: m.fetch, sleep });
  assert.deepEqual(login, OUTLOOK_LOGIN);
  assert.deepEqual(codes, [{ message: DEVICE.message, userCode: 'ABCD-EFGH', verificationUri: 'https://microsoft.example/link', expiresIn: 900 }]);
  assert.deepEqual(waits, [5000, 5000, 10000], 'the interval, and 5 s more after slow_down');
  const [device, ...rest] = m.calls;
  assert.deepEqual(device.form, { client_id: 'app-id', scope: 'https://graph.microsoft.com/Mail.ReadWrite offline_access' });
  const polls = rest.filter((c) => c.url.endsWith('/token'));
  assert.equal(polls.length, 3);
  for (const p of polls) assert.deepEqual(p.form, { grant_type: DEVICE_GRANT, client_id: 'app-id', device_code: 'device-code-xyz' });
  const me = rest.at(-1);
  assert.equal(me.url, `${GRAPH_ME}?$select=mail,userPrincipalName`);
  assert.equal(me.headers.Authorization, 'Bearer ms-access-one');
});

test('outlookLogin: the tenant goes in the URL; bare Graph scopes get their resource, OpenID ones do not', async () => {
  const m = fakeFetch({
    [`${MS}/organizations/oauth2/v2.0/devicecode`]: { body: { ...DEVICE, interval: undefined } },
    [`${MS}/organizations/oauth2/v2.0/token`]: { body: { access_token: 'ms-access-one', refresh_token: 'ms-refresh-one', expires_in: 3600 } },
    [GRAPH_ME]: () => { throw new Error('offline'); },
  });
  const waits = [];
  const login = await outlookLogin({
    clientId: 'app-id', tenant: 'organizations', scopes: ['Mail.Read', 'offline_access', 'openid', 'https://graph.microsoft.com/User.Read'],
    onCode: () => {}, fetch: m.fetch, sleep: async (ms) => { waits.push(ms); },
  });
  const scope = 'https://graph.microsoft.com/Mail.Read offline_access openid https://graph.microsoft.com/User.Read';
  assert.equal(m.calls[0].form.scope, scope);
  assert.deepEqual(login, { provider: 'outlook', clientId: 'app-id', tenant: 'organizations', refreshToken: 'ms-refresh-one', scope, account: null });
  assert.deepEqual(waits, [5000], 'no interval given: 5 s');
});

test('outlookLogin: an expired code, a declined sign-in, a refused app, an abort and bad options', async () => {
  const run = (polls, options = {}) => outlookLogin({
    clientId: 'app-id',
    onCode: () => {},
    sleep: async () => {},
    fetch: fakeFetch({ [`${MS}/consumers/oauth2/v2.0/devicecode`]: { body: DEVICE }, [`${MS}/consumers/oauth2/v2.0/token`]: polls }).fetch,
    ...options,
  });
  const pending = { status: 400, body: { error: 'authorization_pending' } };
  await assert.rejects(run([pending, { status: 400, body: { error: 'expired_token' } }]), /^Error: outlookLogin: the code expired before the sign-in was finished; run the login again$/);
  await assert.rejects(run([{ status: 400, body: { error: 'authorization_declined' } }]), /^Error: outlookLogin: the sign-in was declined$/);
  await assert.rejects(run([{ status: 400, body: { error: 'access_denied' } }]), /the sign-in was declined/);
  await assert.rejects(run([{ status: 400, body: { error: 'bad_verification_code', error_description: 'AADSTS70019: bad\r\nTrace ID: abc' } }]), /^Error: outlookLogin: Microsoft refused the sign-in: bad_verification_code: AADSTS70019: bad$/);
  await assert.rejects(run([{ body: { access_token: 'ms-access-one', expires_in: 3600 } }]), /no refresh token; the scopes need offline_access/);

  const short = fakeFetch({ [`${MS}/consumers/oauth2/v2.0/devicecode`]: { body: { ...DEVICE, expires_in: 10 } }, [`${MS}/consumers/oauth2/v2.0/token`]: [pending, pending, pending] });
  await assert.rejects(run(null, { fetch: short.fetch }), /the code expired/, 'pending past expires_in ends the login');
  assert.equal(short.calls.length, 3, 'one device code and two polls in 10 s');

  const refused = fakeFetch({ [`${MS}/consumers/oauth2/v2.0/devicecode`]: { status: 400, body: { error: 'invalid_request', error_description: "AADSTS700016: Application with identifier 'app-id' was not found." } } });
  await assert.rejects(run(null, { fetch: refused.fetch }), /Microsoft gave no device code: invalid_request: AADSTS700016.*Check the Application \(client\) ID, that "Allow public client flows" is Yes/);

  const ac = new AbortController();
  const waits = [];
  const sleep = (ms, signal) => {
    waits.push(ms);
    if (waits.length === 2) ac.abort(new Error('stopped by the caller'));
    return signal.aborted ? Promise.reject(signal.reason) : Promise.resolve();
  };
  await assert.rejects(run([pending, pending, pending], { signal: ac.signal, sleep }), /stopped by the caller/);
  assert.equal(waits.length, 2);

  await assert.rejects(outlookLogin({}), /clientId is required: the Application \(client\) ID/);
  await assert.rejects(outlookLogin({ clientId: 'app-id', scopes: ['Mail.Read'] }), /scopes need offline_access/);
  await assert.rejects(outlookLogin({ clientId: 'app-id', tenant: '../common' }), /tenant is consumers, common, organizations or a tenant id/);
  await assert.rejects(outlookLogin({ clientId: 'app-id', scopes: 'Mail.Read' }), /scopes must be a list/);
});

test('saveToken: a private file, written whole, in a folder it creates', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'tokens', 'deep', 'gmail.json');
    const saved = await saveToken(file, GMAIL_LOGIN);
    const read = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(read, saved);
    const { savedAt, ...rest } = read;
    assert.deepEqual(rest, GMAIL_LOGIN);
    assert.ok(!Number.isNaN(Date.parse(savedAt)));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    }
    await saveToken(file, { ...GMAIL_LOGIN, refreshToken: 'google-refresh-two' });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).refreshToken, 'google-refresh-two');
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['gmail.json'], 'no temporary file is left');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    await assert.rejects(saveToken(file, { ...GMAIL_LOGIN, refreshToken: '' }), /^Error: saveToken: no refreshToken$/);
    await assert.rejects(saveToken(file, { ...GMAIL_LOGIN, clientSecret: undefined }), /saveToken: no clientSecret/);
    await assert.rejects(saveToken(file, { ...OUTLOOK_LOGIN, provider: 'yahoo' }), /provider must be gmail or outlook/);
    await assert.rejects(saveToken('', GMAIL_LOGIN), /file is required/);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).refreshToken, 'google-refresh-two', 'a refused login leaves the file as it was');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tokenFile (Google): kept until 5 minutes before it ends; refresh: true gets a new one; the file stays as it is', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'gmail.json');
    await saveToken(file, GMAIL_LOGIN);
    const before = fs.readFileSync(file, 'utf8');
    let n = 0;
    const g = fakeFetch({ [GOOGLE_TOKEN]: () => ({ body: { access_token: `google-access-${++n}`, expires_in: 3600, refresh_token: 'google-never-rotates' } }) });
    const start = Date.parse('2026-12-14T10:00:00Z');
    let t = start;
    const getToken = tokenFile(file, { fetch: g.fetch, now: () => t });

    assert.equal(await getToken(), 'google-access-1');
    assert.equal(g.calls[0].method, 'POST');
    assert.deepEqual(g.calls[0].form, { grant_type: 'refresh_token', client_id: 'desktop-client.apps.example', client_secret: 'client-secret-sauce', refresh_token: 'google-refresh-one' });
    t = start + 55 * 60e3 - 1;
    assert.equal(await getToken({ refresh: false }), 'google-access-1');
    assert.equal(g.calls.length, 1, 'kept');
    t = start + 55 * 60e3;
    assert.equal(await getToken(), 'google-access-2', 'renewed five minutes before it ends');
    assert.equal(await getToken({ refresh: true }), 'google-access-3', 'refresh: true drops the one kept');
    assert.equal(await getToken(), 'google-access-3');
    assert.equal(g.calls.length, 3);
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'Google keeps its refresh token: the file is not written');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tokenFile (Microsoft): a new refresh token is saved to the file before the access token is returned', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'outlook.json');
    await saveToken(file, { ...OUTLOOK_LOGIN, tenant: 'common' });
    let n = 1;
    const m = fakeFetch({
      [`${MS}/common/oauth2/v2.0/token`]: () => {
        n++;
        // the file already has the new refresh token when the next request goes out
        return { body: { access_token: `ms-access-${n}`, refresh_token: `ms-refresh-${n}`, expires_in: 3600 } };
      },
    });
    const getToken = tokenFile(file, { fetch: m.fetch });
    assert.equal(await getToken(), 'ms-access-2');
    assert.deepEqual(m.calls[0].form, { grant_type: 'refresh_token', client_id: 'app-id', refresh_token: 'ms-refresh-one', scope: OUTLOOK_LOGIN.scope });
    let saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.refreshToken, 'ms-refresh-2');
    const { savedAt, ...rest } = saved;
    assert.deepEqual(rest, { ...OUTLOOK_LOGIN, tenant: 'common', refreshToken: 'ms-refresh-2' }, 'everything else is kept');
    assert.ok(savedAt);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    assert.equal(await getToken({ refresh: true }), 'ms-access-3');
    assert.equal(m.calls[1].form.refresh_token, 'ms-refresh-2', 'the newest refresh token is used');
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.refreshToken, 'ms-refresh-3');
    assert.deepEqual(fs.readdirSync(dir), ['outlook.json'], 'no temporary file is left');

    // Microsoft does not always rotate: an answer without a refresh token leaves the file alone
    const before = fs.readFileSync(file, 'utf8');
    const same = fakeFetch({ [`${MS}/common/oauth2/v2.0/token`]: { body: { access_token: 'ms-access-x', expires_in: 3600 } } });
    assert.equal(await tokenFile(file, { fetch: same.fetch })(), 'ms-access-x');
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tokenFile: callers at the same time share one refresh; a caller\'s signal stops only its own wait', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'gmail.json');
    await saveToken(file, GMAIL_LOGIN);
    let release;
    const gate = new Promise((ok) => { release = ok; });
    const g = fakeFetch({ [GOOGLE_TOKEN]: async () => { await gate; return { body: { access_token: 'google-shared', expires_in: 3600 } }; } });
    const getToken = tokenFile(file, { fetch: g.fetch });
    const ac = new AbortController();
    const a = getToken();
    const b = getToken({ signal: ac.signal });
    const c = getToken({ refresh: true });
    await until(() => g.calls.length === 1);
    ac.abort(new Error('caller gone'));
    await assert.rejects(b, /caller gone/);
    release();
    assert.deepEqual(await Promise.all([a, c]), ['google-shared', 'google-shared']);
    assert.equal(g.calls.length, 1, 'one refresh for all three');
    assert.notEqual(g.calls[0].signal, ac.signal, 'the shared refresh does not use one caller\'s signal');

    await assert.rejects(getToken({ signal: AbortSignal.abort(new Error('already gone')) }), /already gone/);
    assert.equal(g.calls.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tokenFile: a refused refresh token says to log in again, without a secret; the file is read again after', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'gmail.json');
    await saveToken(file, GMAIL_LOGIN);
    const g = fakeFetch({
      [GOOGLE_TOKEN]: [
        { status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } },
        { body: { access_token: 'google-after-login', expires_in: 3600 } },
      ],
    });
    const getToken = tokenFile(file, { fetch: g.fetch });
    await assert.rejects(getToken(), (e) => {
      assert.match(e.message, /^tokenFile: Google refused the refresh token in .*gmail\.json \(invalid_grant: Token has been expired or revoked\.\)\. Log in again: npx ai-mailroom login gmail --client <client\.json> --out /);
      assert.ok(e.message.includes(file));
      for (const secret of ['google-refresh-one', 'client-secret-sauce']) assert.ok(!e.message.includes(secret), 'no secret in the error');
      return true;
    });
    // the person logs in again: the next call reads the new file
    await saveToken(file, { ...GMAIL_LOGIN, refreshToken: 'google-refresh-two' });
    assert.equal(await getToken(), 'google-after-login');
    assert.equal(g.calls[1].form.refresh_token, 'google-refresh-two');

    const outFile = path.join(dir, 'outlook.json');
    await saveToken(outFile, { ...OUTLOOK_LOGIN, tenant: 'organizations', scope: 'https://graph.microsoft.com/Mail.Read offline_access' });
    const m = fakeFetch({
      [`${MS}/organizations/oauth2/v2.0/token`]: [
        // an endpoint that echoed the token would still not get it into the error
        { status: 400, body: { error: 'invalid_grant', error_description: 'AADSTS70000: ms-refresh-one is not valid.\r\nTrace ID: 0000' } },
        { status: 503, body: { error: 'temporarily_unavailable' } },
      ],
    });
    const outlookToken = tokenFile(outFile, { fetch: m.fetch });
    await assert.rejects(outlookToken(), (e) => {
      assert.match(e.message, /Microsoft refused the refresh token in .*\(invalid_grant: AADSTS70000: \[redacted\] is not valid\.\)\. Log in again: npx ai-mailroom login outlook --client-id app-id --out .*outlook\.json --tenant organizations --readonly$/);
      assert.ok(!e.message.includes('ms-refresh-one'));
      assert.ok(!e.message.includes('Trace ID'));
      return true;
    });
    await assert.rejects(outlookToken(), (e) => {
      assert.match(e.message, /Microsoft's token endpoint answered 503 \(temporarily_unavailable\); the next request tries again/);
      assert.doesNotMatch(e.message, /Log in again/, 'an endpoint that is down is no reason to log in again');
      return true;
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tokenFile: a token endpoint that does not answer is cut; a missing or broken file says what to do', async () => {
  const dir = tmpDir();
  try {
    const file = path.join(dir, 'gmail.json');
    await saveToken(file, GMAIL_LOGIN);
    const g = fakeFetch({
      [GOOGLE_TOKEN]: [
        (call) => new Promise((ok, no) => call.signal.addEventListener('abort', () => no(call.signal.reason))),
        { body: { access_token: 'google-access-one', expires_in: 3600 } },
      ],
    });
    const getToken = tokenFile(file, { fetch: g.fetch, timeoutMs: 30 });
    await assert.rejects(getToken(), /^Error: tokenFile: Google did not answer in 30 ms$/);
    assert.equal(await getToken(), 'google-access-one', 'the next call refreshes again');

    const offline = tokenFile(file, { fetch: async () => { throw new Error('getaddrinfo ENOTFOUND'); } });
    await assert.rejects(offline(), /^Error: tokenFile: could not reach Google: getaddrinfo ENOTFOUND$/);

    const missing = path.join(dir, 'nope.json');
    await assert.rejects(tokenFile(missing)(), /^Error: tokenFile: no token file at .*nope\.json; log in first: npx ai-mailroom login gmail\|outlook \.\.\. --out /);
    const broken = path.join(dir, 'broken.json');
    fs.writeFileSync(broken, '{"refreshToken": "google-refresh-one", oops');
    await assert.rejects(tokenFile(broken)(), (e) => {
      assert.match(e.message, /broken\.json is not JSON; log in again/);
      assert.ok(!e.message.includes('google-refresh-one'), 'the parser\'s message, which quotes the file, is not passed on');
      return true;
    });
    const partial = path.join(dir, 'partial.json');
    fs.writeFileSync(partial, JSON.stringify({ provider: 'gmail', clientId: 'desktop-client.apps.example' }));
    await assert.rejects(tokenFile(partial)(), /partial\.json: no refreshToken, clientSecret$/);
    assert.throws(() => tokenFile(''), /the path of a file saved by `ai-mailroom login` is required/);
    assert.throws(() => tokenFile(file, { timeoutMs: 0 }), /timeoutMs must be a number of ms/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The CLI end to end, offline: a preloaded fake answers for Google and Microsoft in the child process.
const PRELOAD = `'use strict';
const fs = require('fs');
const answers = {
  'https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode': { device_code: 'device-code-xyz', user_code: 'ABCD-EFGH', verification_uri: 'https://microsoft.example/link', expires_in: 900, interval: 1, message: 'To sign in, open https://microsoft.example/link and enter the code ABCD-EFGH.' },
  'https://login.microsoftonline.com/consumers/oauth2/v2.0/token': { access_token: 'ms-access-one', refresh_token: 'ms-refresh-one', expires_in: 3600 },
  'https://graph.microsoft.com/v1.0/me': { mail: 'reader@outlook.example' },
  'https://oauth2.googleapis.com/token': { access_token: 'google-access-one', refresh_token: 'google-refresh-one', expires_in: 3599, scope: 'https://www.googleapis.com/auth/gmail.readonly' },
  'https://gmail.googleapis.com/gmail/v1/users/me/profile': { emailAddress: 'reader@mail.example' },
};
globalThis.fetch = async (url, init = {}) => {
  const key = Object.keys(answers).find((k) => String(url).startsWith(k));
  if (!key) throw new Error('offline: ' + url);
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ url: String(url), body: init.body || null }) + '\\n');
  const body = JSON.stringify(answers[key]);
  return { status: 200, ok: true, headers: { get: () => null }, text: async () => body };
};
`;

/** Runs the CLI with the fake preloaded; `onOut` sees stdout as it comes. */
function cli(dir, args, onOut = () => {}) {
  const preload = path.join(dir, 'fake-fetch.js');
  fs.writeFileSync(preload, PRELOAD);
  const child = spawn(process.execPath, ['--require', preload, BIN, ...args], { cwd: dir, env: { ...process.env, FAKE_LOG: path.join(dir, 'requests.log') } });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (s) => { stdout += s; onOut(stdout); });
  child.stderr.setEncoding('utf8').on('data', (s) => { stderr += s; });
  const done = new Promise((ok) => child.on('close', (status) => ok({ status, stdout, stderr })));
  return { child, done };
}
const logged = (dir) => fs.readFileSync(path.join(dir, 'requests.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('ai-mailroom login outlook: shows the code, saves the token file and says how to use it', { timeout: 30e3 }, async () => {
  const dir = tmpDir();
  const run = cli(dir, ['login', 'outlook', '--client-id', 'app-id', '--out', path.join(dir, 'tokens', 'outlook.json'), '--readonly']);
  try {
    const r = await run.done;
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^To sign in, open https:\/\/microsoft\.example\/link and enter the code ABCD-EFGH\.\nWaiting for the sign-in\.\.\.\n/);
    assert.match(r.stdout, /Logged in as reader@outlook\.example; saved .*outlook\.json\n/);
    assert.match(r.stdout, /Use it: graphSource\(\{ getToken: tokenFile\((['"]).*outlook\.json\1\) \}\)\n$/);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'tokens', 'outlook.json'), 'utf8'));
    assert.equal(saved.provider, 'outlook');
    assert.equal(saved.refreshToken, 'ms-refresh-one');
    assert.equal(saved.scope, 'https://graph.microsoft.com/Mail.Read offline_access', '--readonly asks Mail.Read');
    assert.equal(new URLSearchParams(logged(dir)[0].body).get('scope'), saved.scope);
    assert.ok(!r.stdout.includes('ms-refresh-one') && !r.stdout.includes('ms-access-one'), 'no token is printed');
  } finally {
    run.child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ai-mailroom login gmail: the browser comes back to the CLI, which saves the token file', { timeout: 30e3 }, async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'client.json'), JSON.stringify(CLIENT));
  let opened = null;
  const run = cli(dir, ['login', 'gmail', '--client', 'client.json', '--out', 'gmail.json', '--readonly'], (out) => {
    const m = !opened && out.match(/https:\/\/accounts\.google\.com\/\S+(?=\r?\n)/);
    if (!m) return;
    opened = new URL(m[0]);
    visit(back(opened, { code: 'the-code' })).catch(() => {});
  });
  try {
    const r = await run.done;
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^Open this link in a browser logged in to the mailbox/);
    assert.equal(opened.searchParams.get('scope'), 'https://www.googleapis.com/auth/gmail.readonly', '--readonly asks gmail.readonly');
    assert.equal(opened.searchParams.get('code_challenge_method'), 'S256');
    assert.match(r.stdout, /Logged in as reader@mail\.example; saved gmail\.json\nUse it: gmailSource\(\{ getToken: tokenFile\('gmail\.json'\) \}\)\n$/);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'gmail.json'), 'utf8'));
    assert.equal(saved.provider, 'gmail');
    assert.equal(saved.refreshToken, 'google-refresh-one');
    assert.equal(saved.clientSecret, 'client-secret-sauce');
    assert.equal(new URLSearchParams(logged(dir)[0].body).get('code'), 'the-code');
  } finally {
    run.child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
