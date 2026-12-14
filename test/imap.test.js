'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const { imapSource, decodeMailboxName, encodeMailboxName, uidSet, internalDate, leavesOf } = require('../src/sources/imap');
const { parseValues, quote } = require('../src/sources/imap-client');

// ── a fake IMAP server: the commands the source sends, over plain TCP ───────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');
const imapDate = (iso) => { const d = new Date(iso); return `${pad(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`; };
const qp = (s) => [...Buffer.from(s, 'utf8')].map((b) => (b > 126 || b === 61 ? `=${b.toString(16).toUpperCase().padStart(2, '0')}` : String.fromCharCode(b))).join('');

let gmCounter = 1000n;
/** An email as the fake server keeps it: the raw bytes, the BODYSTRUCTURE and each part's bytes as sent. */
function mail({ uid, at, from = 'Ana Example <ana@bank.example>', subject = 'Your bill', messageId, text = 'Hello there', html = null, pdf = null, flags = [], labels = ['\\Inbox'], internal = null }) {
  const head = [`From: ${from}`, 'To: me@home.example', `Subject: ${subject}`, ...(messageId === null ? [] : [`Message-ID: <${messageId || `m${uid}@bank.example`}>`]), 'MIME-Version: 1.0'];
  let raw;
  let bodystructure;
  let parts;
  if (pdf) {
    const b64 = pdf.toString('base64');
    raw = [...head, 'Content-Type: multipart/mixed; boundary="b1"', '', '--b1', 'Content-Type: text/plain; charset=utf-8', '', text, '--b1',
      'Content-Type: application/pdf; name="bill.pdf"', 'Content-Transfer-Encoding: base64', 'Content-Disposition: attachment; filename="bill.pdf"', '', b64, '--b1--', ''].join('\r\n');
    bodystructure = `(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" ${text.length} 1 NIL NIL NIL NIL)("APPLICATION" "PDF" ("NAME" "bill.pdf") NIL NIL "BASE64" ${b64.length} NIL ("ATTACHMENT" ("FILENAME" "bill.pdf")) NIL NIL) "MIXED" ("BOUNDARY" "b1") NIL NIL NIL)`;
    parts = { 1: Buffer.from(text), 2: Buffer.from(b64) };
  } else if (html) {
    raw = [...head, 'Content-Type: text/html; charset=utf-8', '', html, ''].join('\r\n');
    bodystructure = `("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "7BIT" ${html.length} 1 NIL NIL NIL NIL)`;
    parts = { 1: Buffer.from(html) };
  } else {
    raw = [...head, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '', qp(text), ''].join('\r\n');
    bodystructure = `("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "QUOTED-PRINTABLE" ${text.length} 1 NIL NIL NIL NIL)`;
    parts = { 1: Buffer.from(qp(text)) };
  }
  return { uid, internal: internal || imapDate(at), t: internal ? internalDate(internal) : Date.parse(at), raw: Buffer.from(raw), bodystructure, parts, flags: [...flags], labels: [...labels], gm: ++gmCounter };
}

function folder(name, { delim = '/', uses = [], uidValidity = 7, messages = [] } = {}) {
  return { name, delim, uses, uidValidity, messages, next: Math.max(0, ...messages.map((m) => m.uid)) + 1 };
}

function fakeImap({ caps = ['IMAP4rev1', 'MOVE', 'UIDPLUS'], user = 'me@home.example', pass = 'app-password', folders, hang = null }) {
  const log = { commands: [], logins: 0, connections: 0 };
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    log.connections++;
    let buf = Buffer.alloc(0);
    let need = 0;
    let carry = '';
    let selected = null;
    sock.write(`* OK [CAPABILITY ${caps.join(' ')}] fake ready\r\n`);
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (need) {
          if (buf.length < need) return;
          carry += `"${buf.subarray(0, need).toString('utf8').replace(/[\\"]/g, (c) => `\\${c}`)}"`;
          buf = buf.subarray(need);
          need = 0;
          continue;
        }
        const eol = buf.indexOf('\r\n');
        if (eol === -1) return;
        const line = buf.subarray(0, eol).toString('utf8');
        buf = buf.subarray(eol + 2);
        const lit = /\{(\d+)\}$/.exec(line);
        if (lit) { carry += line.slice(0, lit.index); need = Number(lit[1]); sock.write('+ go on\r\n'); continue; }
        const whole = carry + line;
        carry = '';
        handle(whole);
      }
    });

    const ok = (tag, text = 'done') => sock.write(`${tag} OK ${text}\r\n`);
    const find = (name) => folders.find((f) => f.name === name);
    const pick = (set) => {
      const want = new Set();
      for (const r of String(set).split(',')) {
        const [a, b] = r.split(':').map(Number);
        for (let u = a; u <= (b || a); u++) want.add(u);
      }
      return selected.messages.filter((m) => want.has(m.uid));
    };

    function handle(line) {
      const v = parseValues([{ isLiteral: false, bytes: Buffer.from(line) }]);
      const tag = v[0];
      const cmd = String(v[1]).toUpperCase();
      const sub = String(v[2] || '').toUpperCase();
      log.commands.push(cmd === 'LOGIN' ? 'LOGIN' : line.slice(tag.length + 1));
      if (hang && line.includes(hang)) return;
      if (cmd === 'CAPABILITY') { sock.write(`* CAPABILITY ${caps.join(' ')}\r\n`); return ok(tag); }
      if (cmd === 'LOGIN') {
        log.logins++;
        if (v[2] !== user || v[3] !== pass) return sock.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
        return ok(tag, 'logged in');
      }
      if (cmd === 'LOGOUT') { sock.write('* BYE bye\r\n'); ok(tag); sock.end(); return; }
      if (cmd === 'LIST') {
        for (const f of folders) sock.write(`* LIST (${f.uses.join(' ')}) "${f.delim}" "${f.name}"\r\n`);
        return ok(tag);
      }
      if (cmd === 'EXAMINE' || cmd === 'SELECT') {
        selected = find(v[2]);
        if (!selected) return sock.write(`${tag} NO no such folder\r\n`);
        sock.write(`* ${selected.messages.length} EXISTS\r\n* OK [UIDVALIDITY ${selected.uidValidity}] ok\r\n* OK [PERMANENTFLAGS (\\Seen \\Deleted \\*)] ok\r\n`);
        return ok(tag, cmd === 'SELECT' ? '[READ-WRITE] done' : '[READ-ONLY] done');
      }
      if (cmd !== 'UID') return sock.write(`${tag} BAD what\r\n`);
      if (sub === 'SEARCH') {
        const [kind, a, b] = v.slice(3).map(String);
        let hits = [];
        if (kind.toUpperCase() === 'SINCE') {
          const [d, mon, y] = a.split('-');
          const from = Date.UTC(Number(y), MONTHS.indexOf(mon), Number(d));
          hits = selected.messages.filter((m) => m.t >= from);
        } else if (kind.toUpperCase() === 'UID') hits = selected.messages.filter((m) => m.uid === Number(a));
        else if (kind.toUpperCase() === 'X-GM-MSGID') hits = selected.messages.filter((m) => String(m.gm) === a);
        else if (kind.toUpperCase() === 'HEADER') hits = selected.messages.filter((m) => m.raw.toString().includes(`${a}: ${b}`));
        sock.write(`* SEARCH${hits.map((m) => ` ${m.uid}`).join('')}\r\n`);
        return ok(tag);
      }
      if (sub === 'FETCH') {
        const items = v[4];
        for (const m of pick(v[3])) {
          const seq = selected.messages.indexOf(m) + 1;
          const out = items.some((it) => String(it).toUpperCase() === 'UID') ? [] : [`UID ${m.uid}`];   // as a server does
          for (const it of items) {
            const k = String(it).toUpperCase();
            if (k === 'UID') out.push(`UID ${m.uid}`);
            else if (k === 'INTERNALDATE') out.push(`INTERNALDATE "${m.internal}"`);
            else if (k === 'FLAGS') out.push(`FLAGS (${m.flags.join(' ')})`);
            else if (k === 'BODYSTRUCTURE') out.push(`BODYSTRUCTURE ${m.bodystructure}`);
            else if (k === 'X-GM-MSGID') out.push(`X-GM-MSGID ${m.gm}`);
            else if (k === 'X-GM-LABELS') out.push(`X-GM-LABELS (${m.labels.map((l) => (l.startsWith('\\') ? `"\\${l}"` : `"${l}"`)).join(' ')})`);
            else if (k.startsWith('BODY.PEEK[')) {
              const sec = /^BODY\.PEEK\[([^\]]*)\](?:<(\d+)\.(\d+)>)?$/i.exec(String(it));
              let bytes;
              if (!sec[1]) bytes = m.raw;
              else if (/^HEADER\.FIELDS/i.test(sec[1])) {
                const names = sec[1].replace(/^HEADER\.FIELDS \(|\)$/gi, '').split(' ').map((x) => x.toLowerCase());
                const head = m.raw.toString().split('\r\n\r\n')[0].split('\r\n').filter((l) => names.includes(l.split(':')[0].toLowerCase()));
                bytes = Buffer.from(`${head.join('\r\n')}\r\n\r\n`);
              } else bytes = m.parts[sec[1]] || Buffer.alloc(0);
              if (sec[2] !== undefined) bytes = bytes.subarray(Number(sec[2]), Number(sec[2]) + Number(sec[3]));
              out.push(Buffer.concat([Buffer.from(`BODY[${sec[1]}]${sec[2] !== undefined ? `<${sec[2]}>` : ''} {${bytes.length}}\r\n`), bytes]));
            }
          }
          const chunks = [Buffer.from(`* ${seq} FETCH (`)];
          out.forEach((o, i) => chunks.push(Buffer.from(i ? ' ' : ''), Buffer.isBuffer(o) ? o : Buffer.from(o)));
          chunks.push(Buffer.from(')\r\n'));
          sock.write(Buffer.concat(chunks));
        }
        return ok(tag);
      }
      if (sub === 'STORE') {
        const [set, op, list] = v.slice(3);
        for (const m of pick(set)) {
          const vals = (Array.isArray(list) ? list : [list]).map(String);
          const key = /LABELS/i.test(op) ? 'labels' : 'flags';
          if (op.startsWith('+')) m[key] = [...new Set([...m[key], ...vals])];
          else m[key] = m[key].filter((x) => !vals.includes(x));
        }
        return ok(tag);
      }
      if (sub === 'MOVE' || sub === 'COPY') {
        const dest = find(v[4]);
        for (const m of pick(v[3])) {
          dest.messages.push({ ...m, uid: dest.next++, flags: [...m.flags], labels: [...m.labels] });
          if (sub === 'MOVE') selected.messages = selected.messages.filter((x) => x !== m);
        }
        return ok(tag);
      }
      if (sub === 'EXPUNGE') {
        const gone = new Set(pick(v[3]).filter((m) => m.flags.includes('\\Deleted')));
        selected.messages = selected.messages.filter((m) => !gone.has(m));
        return ok(tag);
      }
      return sock.write(`${tag} BAD what\r\n`);
    }
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({
    log,
    connect: () => net.connect(server.address().port, '127.0.0.1'),
    close: () => new Promise((done) => { for (const s of sockets) s.destroy(); server.close(done); }),
  })));
}

const PDF = Buffer.from('%PDF-1.4 invented bill\n%%EOF');

function genericServer(extra = {}) {
  return fakeImap({
    folders: [
      folder('INBOX', { delim: '.', messages: [
        mail({ uid: 1, at: '2026-12-10T09:00:00Z', subject: 'Old one' }),
        mail({ uid: 2, at: '2026-12-14T10:00:00Z', subject: 'Your bill is ready', text: 'Hello, your December bill: \u20ac 10, na\u00efve caf\u00e9', pdf: PDF }),
        mail({ uid: 3, at: '2026-12-14T12:00:00Z', from: '"Shop, Online" <orders@shop.example>', subject: '=?utf-8?B?T3JkZXIgc2hpcHBlZCDinJM=?=', html: '<p>Your <b>order</b> &amp; more</p>' }),
      ] }),
      folder('INBOX.Bills', { delim: '.', messages: [mail({ uid: 1, at: '2026-12-14T11:00:00Z', subject: 'Power', messageId: 'power@utility.example' })] }),
      folder('Sent', { delim: '.', uses: ['\\Sent'], messages: [mail({ uid: 1, at: '2026-12-14T11:30:00Z', subject: 'my reply' })] }),
      folder('Spam', { delim: '.', uses: ['\\Junk'], messages: [mail({ uid: 1, at: '2026-12-14T11:31:00Z', subject: 'win' })] }),
      folder('Archive', { delim: '.', uses: ['\\Archive'], messages: [] }),
    ],
    ...extra,
  });
}

const source = (srv, extra = {}) => imapSource({ host: 'imap.mail.example', user: 'me@home.example', password: 'app-password', connect: srv.connect, idleMs: 0, ...extra });

test('lists every folder but sent, junk and trash, oldest first, with the preview and the attachments flag', async () => {
  const srv = await genericServer();
  const src = source(srv);
  try {
    const r = await src.list({ since: '2026-12-14T00:00:00Z' });
    assert.deepEqual(r.mails.map((m) => m.subject), ['Your bill is ready', 'Power', 'Order shipped \u2713']);
    const [bill, power, shop] = r.mails;
    assert.equal(bill.id, 'm2@bank.example');
    assert.equal(bill.folder, 'Inbox');
    assert.equal(power.folder, 'Inbox/Bills');
    assert.equal(bill.receivedAt, '2026-12-14T10:00:00.000Z');
    assert.deepEqual(bill.from, { name: 'Ana Example', address: 'ana@bank.example' });
    assert.equal(bill.preview, 'Hello, your December bill: \u20ac 10, na\u00efve caf\u00e9');
    assert.equal(bill.hasAttachments, true);
    assert.equal(power.hasAttachments, false);
    assert.deepEqual(shop.from, { name: 'Shop, Online', address: 'orders@shop.example' });
    assert.equal(shop.preview, 'Your order & more');
    assert.equal(r.through, '2026-12-14T12:00:00.000Z');
    assert.equal(r.more, false);
    assert.equal(srv.log.logins, 1, 'one login for the whole listing');
  } finally {
    await src.close();
    await srv.close();
  }
});

test('since is exact, limit gives the oldest and says more, and known email is not read again', async () => {
  const srv = await genericServer();
  const src = source(srv);
  try {
    const r = await src.list({ since: '2026-12-14T10:30:00Z' });
    assert.deepEqual(r.mails.map((m) => m.subject), ['Power', 'Order shipped \u2713']);
    const one = await src.list({ since: '2026-12-14T00:00:00Z', limit: 1 });
    assert.deepEqual(one.mails.map((m) => m.subject), ['Your bill is ready']);
    assert.equal(one.more, true);
    assert.equal(one.through, '2026-12-14T10:00:00.000Z');
    const before = srv.log.commands.filter((c) => /BODY\.PEEK\[1\]/.test(c)).length;
    const k = await src.list({ since: '2026-12-14T00:00:00Z', known: (id) => id === 'm2@bank.example' });
    assert.deepEqual(k.mails.map((m) => m.subject), ['Power', 'Order shipped \u2713']);
    assert.equal(k.through, '2026-12-14T12:00:00.000Z');
    const previews = srv.log.commands.filter((c) => /BODY\.PEEK\[1\]/.test(c)).slice(before);
    assert.ok(previews.every((c) => !/UID FETCH 2 /.test(c)), 'no preview read for the known email');
  } finally {
    await src.close();
    await srv.close();
  }
});

test('the same email in two folders is listed once', async () => {
  const srv = await fakeImap({ folders: [
    folder('INBOX', { messages: [mail({ uid: 4, at: '2026-12-14T10:00:00Z', messageId: 'same@bank.example' })] }),
    folder('Saved', { messages: [mail({ uid: 9, at: '2026-12-14T10:00:00Z', messageId: 'same@bank.example' })] }),
  ] });
  const src = source(srv);
  try {
    const r = await src.list({ since: '2026-12-14T00:00:00Z' });
    assert.equal(r.mails.length, 1);
    assert.equal(r.mails[0].folder, 'Inbox');
  } finally {
    await src.close();
    await srv.close();
  }
});

test('body, headers and attachments come from the whole email, read once', async () => {
  const srv = await genericServer();
  const src = source(srv);
  try {
    await src.list({ since: '2026-12-14T00:00:00Z' });
    assert.equal(await src.body('m2@bank.example'), 'Hello, your December bill: \u20ac 10, na\u00efve caf\u00e9');
    const att = await src.attachments('m2@bank.example');
    assert.equal(att.length, 1);
    assert.equal(att[0].name, 'bill.pdf');
    assert.equal(att[0].contentType, 'application/pdf');
    assert.ok(att[0].content.equals(PDF));
    const h = await src.headers('m2@bank.example');
    assert.ok(h.some((x) => x.name === 'Message-ID' && x.value === '<m2@bank.example>'));
    assert.equal(srv.log.commands.filter((c) => /BODY\.PEEK\[\]/.test(c)).length, 1, 'the whole email is fetched once');
    assert.equal(await src.body('<nobody>@x.example').catch((e) => e.message), 'imapSource: email <nobody>@x.example is no longer in the mailbox');
  } finally {
    await src.close();
    await srv.close();
  }
});

test('get finds an email by its Message-ID after a restart, in whatever folder it is', async () => {
  const srv = await genericServer();
  const src = source(srv);
  try {
    const m = await src.get('power@utility.example');
    assert.equal(m.folder, 'Inbox/Bills');
    assert.equal(m.subject, 'Power');
    assert.equal(await src.get('gone@nowhere.example'), null);
  } finally {
    await src.close();
    await srv.close();
  }
});

test('move keeps the id; without MOVE it copies and expunges that one email; without UIDPLUS it refuses', async () => {
  const srv = await genericServer();
  const src = source(srv);
  try {
    await src.list({ since: '2026-12-14T00:00:00Z' });
    assert.equal(await src.move('m2@bank.example', 'Inbox/Bills'), 'm2@bank.example');
    assert.ok(srv.log.commands.some((c) => /^UID MOVE 2 "INBOX\.Bills"$/.test(c)));
    const after = await src.list({ since: '2026-12-14T00:00:00Z' });
    assert.equal(after.mails.find((m) => m.id === 'm2@bank.example').folder, 'Inbox/Bills');
    assert.match(await src.move('m2@bank.example', 'Nowhere').catch((e) => e.message), /no folder "Nowhere"/);
  } finally {
    await src.close();
    await srv.close();
  }

  const old = await genericServer({ caps: ['IMAP4rev1', 'UIDPLUS'] });
  const src2 = source(old);
  try {
    await src2.move('m2@bank.example', 'Archive');
    const seq = old.log.commands.filter((c) => /^UID (COPY|STORE|EXPUNGE)/.test(c));
    assert.deepEqual(seq, ['UID COPY 2 "Archive"', 'UID STORE 2 +FLAGS.SILENT (\\Deleted)', 'UID EXPUNGE 2']);
  } finally {
    await src2.close();
    await old.close();
  }

  const bare = await genericServer({ caps: ['IMAP4rev1'] });
  const src3 = source(bare);
  try {
    assert.match(await src3.move('m2@bank.example', 'Archive').catch((e) => e.message), /neither MOVE nor UIDPLUS/);
  } finally {
    await src3.close();
    await bare.close();
  }
});

test('update marks read and adds a keyword; a keyword with spaces is refused', async () => {
  const srv = await genericServer();
  const src = source(srv);
  try {
    await src.update('m2@bank.example', { read: true, categories: ['Paid'] });
    assert.ok(srv.log.commands.includes('UID STORE 2 +FLAGS.SILENT (Paid)'));
    assert.ok(srv.log.commands.includes('UID STORE 2 +FLAGS.SILENT (\\Seen)'));
    assert.match(await src.resolveCategory('Paid bills').catch((e) => e.message), /cannot be an IMAP keyword/);
  } finally {
    await src.close();
    await srv.close();
  }
});

function gmailServer() {
  return fakeImap({
    caps: ['IMAP4rev1', 'X-GM-EXT-1', 'MOVE', 'UIDPLUS'],
    folders: [
      folder('INBOX', { messages: [] }),
      folder('Bills', { messages: [] }),
      folder('[Gmail]', { uses: ['\\Noselect', '\\HasChildren'] }),
      folder('[Gmail]/All Mail', { uses: ['\\All'], messages: [
        mail({ uid: 10, at: '2026-12-14T09:00:00Z', subject: 'In the inbox', labels: ['\\Inbox', '\\Important'] }),
        mail({ uid: 11, at: '2026-12-14T09:10:00Z', subject: 'Labelled', labels: ['Bills', 'Alpha'] }),
        mail({ uid: 12, at: '2026-12-14T09:20:00Z', subject: 'Archived', labels: [] }),
        mail({ uid: 13, at: '2026-12-14T09:30:00Z', subject: 'I sent this', labels: ['\\Sent'] }),
      ] }),
      folder('[Gmail]/Sent Mail', { uses: ['\\Sent'] }),
      folder('[Gmail]/Trash', { uses: ['\\Trash'] }),
    ],
  });
}

test('Gmail: All Mail once, ids as the Gmail API gives them, folders from labels, sent skipped', async () => {
  const srv = await gmailServer();
  const src = source(srv, { host: 'imap.gmail.example' });
  try {
    const r = await src.list({ since: '2026-12-14T00:00:00Z' });
    assert.deepEqual(r.mails.map((m) => [m.subject, m.folder]), [['In the inbox', 'Inbox'], ['Labelled', 'Alpha'], ['Archived', 'Archive']]);
    assert.match(r.mails[0].id, /^[0-9a-f]+$/);
    assert.match(r.mails[0].webLink, /^https:\/\/mail\.google\.com\/mail\/#search\/rfc822msgid%3Am10%40bank\.example$/);
    assert.ok(!srv.log.commands.some((c) => /EXAMINE "INBOX"/.test(c)), 'only All Mail is read');
  } finally {
    await src.close();
    await srv.close();
  }
});

test('Gmail: move to a label, to the archive, back to the inbox and to the trash', async () => {
  const srv = await gmailServer();
  const src = source(srv, { host: 'imap.gmail.example' });
  try {
    const [inbox] = (await src.list({ since: '2026-12-14T00:00:00Z' })).mails;
    await src.move(inbox.id, 'Bills');
    const all = () => srv.log.commands.filter((c) => /^UID (STORE|MOVE)/.test(c));
    assert.deepEqual(all(), ['UID STORE 10 +X-GM-LABELS ("Bills")', 'UID STORE 10 -X-GM-LABELS (\\Inbox)']);
    await src.move(inbox.id, 'Inbox');
    await src.move(inbox.id, 'Archive');
    assert.deepEqual(all().slice(2), ['UID STORE 10 +X-GM-LABELS (\\Inbox)', 'UID STORE 10 -X-GM-LABELS (\\Inbox)']);
    assert.match(await src.move(inbox.id, 'Inbox/Bills').catch((e) => e.message), /no folders under the inbox/);
    await src.move(inbox.id, 'Trash');
    assert.equal(all().pop(), 'UID MOVE 10 "[Gmail]/Trash"');
  } finally {
    await src.close();
    await srv.close();
  }
});

test('a wrong password says to use an app password; getPassword is asked at each login', async () => {
  const srv = await genericServer();
  let asked = 0;
  const src = source(srv, { password: undefined, getPassword: async () => { asked++; return asked === 1 ? 'wrong' : 'app-password'; } });
  try {
    await assert.rejects(src.list({ since: '2026-12-14T00:00:00Z' }), /refused the login.*app password/);
    const r = await src.list({ since: '2026-12-14T00:00:00Z' });
    assert.equal(r.mails.length, 3);
    assert.equal(asked, 2);
  } finally {
    await src.close();
    await srv.close();
  }
});

test('an idle connection logs out and the next call logs in again', async () => {
  const srv = await genericServer();
  const src = source(srv, { idleMs: 30 });
  try {
    await src.list({ since: '2026-12-14T00:00:00Z' });
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(srv.log.commands.includes('LOGOUT'));
    await src.list({ since: '2026-12-14T00:00:00Z' });
    assert.equal(srv.log.logins, 2);
  } finally {
    await src.close();
    await srv.close();
  }
});

test('a command with no answer fails after timeoutMs, and the next call opens a new connection', async () => {
  const srv = await genericServer({ hang: 'UID SEARCH' });
  const src = source(srv, { timeoutMs: 100 });
  try {
    await assert.rejects(src.list({ since: '2026-12-14T00:00:00Z' }), /no answer to UID SEARCH/);
    await assert.rejects(src.list({ since: '2026-12-14T00:00:00Z' }), /no answer/);
    assert.equal(srv.log.connections, 2);
  } finally {
    await src.close();
    await srv.close();
  }
});

test('an aborted signal ends the call', async () => {
  const srv = await genericServer({ hang: 'UID SEARCH' });
  const src = source(srv, { timeoutMs: 0 });
  try {
    const ac = new AbortController();
    const p = src.list({ since: '2026-12-14T00:00:00Z', signal: ac.signal });
    setTimeout(() => ac.abort(new Error('closing')), 50);
    await assert.rejects(p, /closing/);
  } finally {
    await src.close();
    await srv.close();
  }
});

test('options are checked', () => {
  assert.throws(() => imapSource({ user: 'a', password: 'b' }), /host is required/);
  assert.throws(() => imapSource({ host: 'h', password: 'b' }), /user is required/);
  assert.throws(() => imapSource({ host: 'h', user: 'a' }), /password or getPassword/);
  assert.throws(() => imapSource({ host: 'h', user: 'a', password: 'b', getPassword: () => 'b' }), /password or getPassword/);
  assert.throws(() => imapSource({ host: 'h', user: 'a', password: 'b', folders: [] }), /folders is a list/);
  assert.throws(() => imapSource({ host: 'h', user: 'a', password: 'b', bodyType: 'rtf' }), /bodyType/);
  assert.throws(() => imapSource({ host: 'h', user: 'a', password: 'b', tls: false }), /unknown option/);
});

test('folders and skipFolders narrow the listing', async () => {
  const srv = await genericServer();
  try {
    const onlyInbox = source(srv, { folders: ['Inbox'] });
    assert.deepEqual((await onlyInbox.list({ since: '2026-12-14T00:00:00Z' })).mails.map((m) => m.folder), ['Inbox', 'Inbox/Bills', 'Inbox']);
    await onlyInbox.close();
    const noBills = source(srv, { skipFolders: ['Inbox/Bills'] });
    assert.deepEqual((await noBills.list({ since: '2026-12-14T00:00:00Z' })).mails.map((m) => m.folder), ['Inbox', 'Inbox']);
    await noBills.close();
  } finally {
    await srv.close();
  }
});

test('the helpers: folder names, UID sets, dates, the structure and the response parser', () => {
  assert.equal(encodeMailboxName('Bills/Caf\u00e9 & tea'), 'Bills/Caf&AOk- &- tea');
  assert.equal(decodeMailboxName('Bills/Caf&AOk- &- tea'), 'Bills/Caf\u00e9 & tea');
  assert.equal(decodeMailboxName(encodeMailboxName('日本語')), '日本語');
  assert.equal(uidSet([9, 1, 2, 3, 7, 10, 3]), '1:3,7,9:10');
  assert.equal(new Date(internalDate('14-Dec-2026 07:00:00 -0300')).toISOString(), '2026-12-14T10:00:00.000Z');
  assert.ok(Number.isNaN(internalDate('yesterday')));
  const v = parseValues([
    { isLiteral: false, bytes: Buffer.from('(UID 5 BODY[HEADER.FIELDS (FROM TO)] {3}') },
    { isLiteral: true, bytes: Buffer.from('abc') },
    { isLiteral: false, bytes: Buffer.from(' FLAGS (\\Seen) X NIL "say \\"hi\\"")') },
  ]);
  assert.deepEqual(v[0].slice(0, 3), ['UID', '5', 'BODY[HEADER.FIELDS (FROM TO)]']);
  assert.ok(Buffer.isBuffer(v[0][3]) && v[0][3].toString() === 'abc');
  assert.deepEqual(v[0].slice(4), ['FLAGS', ['\\Seen'], 'X', null, 'say "hi"']);
  const leaves = leavesOf(parseValues([{ isLiteral: false, bytes: Buffer.from('(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 5 1 NIL NIL NIL NIL)("APPLICATION" "PDF" ("NAME" "a.pdf") NIL NIL "BASE64" 9 NIL ("ATTACHMENT" ("FILENAME" "a.pdf")) NIL NIL) "MIXED" ("BOUNDARY" "b") NIL NIL NIL)') }])[0]);
  assert.deepEqual(leaves.map((l) => [l.part, l.type, l.subtype, l.disposition, l.filename]), [['1', 'text', 'plain', null, null], ['2', 'application', 'pdf', 'attachment', 'a.pdf']]);
  assert.equal(quote('a"b\\c'), '"a\\"b\\\\c"');
  assert.deepEqual(quote('pass-\u00e9'), { literal: Buffer.from('pass-\u00e9') });
});

test('a password with non-ASCII characters goes as a literal', async () => {
  const srv = await fakeImap({ pass: 'p\u00e4ss', folders: [folder('INBOX', { messages: [] })] });
  const src = imapSource({ host: 'imap.mail.example', user: 'me@home.example', password: 'p\u00e4ss', connect: srv.connect, idleMs: 0 });
  try {
    const r = await src.list({ since: '2026-12-14T00:00:00Z' });
    assert.deepEqual(r.mails, []);
    assert.equal(srv.log.logins, 1);
  } finally {
    await src.close();
    await srv.close();
  }
});

test('in a mailroom: the subscriber gets the IMAP email, its body and its attachment, and the filing moves it', async () => {
  const { createMailroom } = require('../src');
  const srv = await genericServer();
  const src = source(srv);
  const room = createMailroom({ sources: { mail: src }, store: ':memory:', startFrom: '2026-12-14T00:00:00Z', log: false, now: () => Date.parse('2026-12-14T13:00:00Z') });
  const got = [];
  room.subscribe({
    name: 'bills',
    match: { from: '@bank.example', attachments: true },
    file: { folder: 'Inbox/Bills', read: true },
    handle: async (mail) => {
      const [pdf] = await mail.attachments();
      got.push({ id: mail.id, body: await mail.body(), pdf: pdf.name, preview: mail.preview });
      return { where: 'bills/2026-12.pdf' };
    },
  });
  try {
    await room.tick();
    await room.drain();
    assert.deepEqual(got, [{ id: 'mail:m2@bank.example', body: 'Hello, your December bill: \u20ac 10, na\u00efve caf\u00e9', pdf: 'bill.pdf', preview: 'Hello, your December bill: \u20ac 10, na\u00efve caf\u00e9' }]);
    const [row] = room.catalog();
    assert.equal(row.mailId || row.id, 'mail:m2@bank.example');
    assert.ok(srv.log.commands.includes('UID MOVE 2 "INBOX.Bills"'), 'filed into Inbox/Bills');
    assert.ok(srv.log.commands.some((c) => /^UID STORE \d+ \+FLAGS\.SILENT \(\\Seen\)$/.test(c)), 'and marked read');
    await room.close();
    assert.ok(srv.log.commands.includes('LOGOUT'), "the mailroom's close logs out");
  } finally {
    await room.close();
    await src.close();
    await srv.close();
  }
});
