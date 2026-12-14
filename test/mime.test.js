'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMessage, header, decodeTransfer, decodeCharset, textOf, leaves, bodyOf, attachmentsOf } = require('../src/sources/mime');

/** A message's lines joined as they travel (CRLF), or with bare LFs as some servers store them. */
const crlf = (...lines) => lines.join('\r\n');
const lf = (...lines) => lines.join('\n');
const base64Lines = (buf) => buf.toString('base64').match(/.{1,76}/g).join('\r\n');

// bytes a text decoder would mangle: every byte value between a PDF's first and last line
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from(Array.from({ length: 256 }, (_, i) => i)), Buffer.from('\n%%EOF\n')]);

function statement() {
  return crlf(
    'From: Billing <billing@power.example>',
    'To: Ada Example <ada@home.example>',
    'Subject: Your statement',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed;',
    '\tboundary="==outer=="',
    '',
    'This is a multi-part message in MIME format.',
    '',
    '--==outer==',
    'Content-Type: multipart/alternative; boundary=inner',
    '',
    '--inner',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Your statement is attached. Total: 42,00 =E2=82=AC',
    '--inner',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>Your statement is <b>attached</b>.</p>',
    '--inner--',
    '',
    '--==outer==',
    'Content-Type: application/pdf; name="statement.pdf"',
    'Content-Disposition: attachment; filename="statement.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(PDF),
    '--==outer==--',
    'An epilogue nobody reads.',
  );
}

test('a simple message: headers in order and unfolded, found in any case; the defaults for the rest', () => {
  const root = parseMessage(crlf(
    'From: Ada Example <ada@sender.example>',
    'Subject: A subject long enough',
    '\tto be folded',
    'X-Tag: one',
    'x-tag: two',
    '',
    'Hello there.',
    'Second line.',
  ));
  assert.deepEqual(root.headers.map((h) => h.name), ['From', 'Subject', 'X-Tag', 'x-tag']);
  assert.equal(header(root, 'SUBJECT'), 'A subject long enough\tto be folded', 'the line break goes, the whitespace stays');
  assert.equal(header(root, 'x-TAG'), 'one', 'the first of two');
  assert.equal(header(root, 'Cc'), '');
  assert.equal(root.contentType, 'text/plain');
  assert.deepEqual(root.params, {});
  assert.equal(root.encoding, '7bit');
  assert.equal(root.disposition, null);
  assert.equal(root.filename, null);
  assert.deepEqual(root.parts, []);
  assert.equal(root.content.toString(), 'Hello there.\r\nSecond line.');
  assert.equal(bodyOf(root), 'Hello there.\r\nSecond line.');
  assert.deepEqual(leaves(root), [root]);
  assert.deepEqual(attachmentsOf(root), []);
});

test('Content-Type: lowercased type, parameter names lowercased and values unquoted; an invalid type reads as text/plain', () => {
  const root = parseMessage(crlf('Content-Type: Text/HTML; Charset="UTF-8"; format=flowed; title="a \\"quoted\\" one; really"', '', '<p>x</p>'));
  assert.equal(root.contentType, 'text/html');
  assert.deepEqual(root.params, { charset: 'UTF-8', format: 'flowed', title: 'a "quoted" one; really' });
  assert.equal(parseMessage(crlf('Content-Type: text', '', 'x')).contentType, 'text/plain');
});

test('bare LF line endings parse as CRLF ones do', () => {
  const lines = [
    'Subject: Same either way',
    'Content-Type: multipart/alternative; boundary="sep"',
    '',
    '--sep',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'plain',
    '--sep',
    'Content-Type: text/html',
    '',
    '<p>rich</p>',
    '--sep--',
    '',
  ];
  const a = parseMessage(crlf(...lines));
  const b = parseMessage(lf(...lines));
  for (const root of [a, b]) {
    assert.equal(root.contentType, 'multipart/alternative');
    assert.deepEqual(root.parts.map((p) => [p.contentType, p.content.toString()]), [['text/plain', 'plain'], ['text/html', '<p>rich</p>']]);
  }
  assert.deepEqual(a.headers, b.headers);
});

test('quoted-printable: escapes are UTF-8 bytes, soft breaks (CRLF and LF) join lines, trailing whitespace goes', () => {
  const root = parseMessage(crlf(
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: Quoted-Printable',
    '',
    'Caf=C3=A9 costs 3=20=E2=82=AC, on a line long enough to be bro=',
    'ken in two.   ',
    'a=3Db',
  ));
  assert.equal(root.encoding, 'quoted-printable');
  assert.equal(textOf(root), 'Caf\u00e9 costs 3 \u20ac, on a line long enough to be broken in two.\r\na=b');
  assert.equal(decodeTransfer(Buffer.from('soft=\nbreak =\r\nhere'), 'quoted-printable').toString(), 'softbreak here');
  assert.equal(decodeTransfer('a = b, =ZZ', 'quoted-printable').toString(), 'a = b, =ZZ', 'an = that is no escape stays');
});

test('base64: line breaks, stray whitespace and a missing padding are read leniently', () => {
  const text = 'The quick brown fox jumps over the lazy dog, again and again.';
  const wrapped = Buffer.from(text).toString('base64').match(/.{1,20}/g).join('\r\n \t');
  const root = parseMessage(crlf('Content-Type: text/plain', 'Content-Transfer-Encoding: BASE64', '', wrapped, ''));
  assert.equal(root.encoding, 'base64');
  assert.equal(textOf(root), text);
  // 'SGk=' is 'Hi'; a whole body that lost its padding still decodes
  assert.equal(parseMessage(crlf('Content-Transfer-Encoding: base64', '', 'SGk')).content.toString(), 'Hi');
  // two chunks pasted together, each padded
  assert.equal(decodeTransfer('SGk=\r\nIHRoZXJl', 'base64').toString(), 'Hi there');
});

test('charsets: latin1 and windows-1252 bodies, from a Buffer or a latin1 string', () => {
  const latin1 = parseMessage(Buffer.concat([Buffer.from(crlf('Content-Type: text/plain; charset=iso-8859-1', '', '')), Buffer.from([0x63, 0x61, 0x66, 0xe9])]));
  assert.equal(textOf(latin1), 'caf\u00e9');
  const cp1252 = parseMessage(crlf('Content-Type: text/plain; charset=windows-1252', '', '\x93quoted\x94 \x80 5'));
  assert.equal(textOf(cp1252), '\u201cquoted\u201d \u20ac 5');
  assert.equal(bodyOf(cp1252), '\u201cquoted\u201d \u20ac 5');
});

test('decodeCharset: known labels, an unknown one reads as UTF-8, a UTF-8 BOM is dropped', () => {
  assert.equal(decodeCharset(Buffer.from('plain'), 'US-ASCII'), 'plain');
  assert.equal(decodeCharset(Buffer.from([0xc4, 0xe3, 0xba, 0xc3]), 'gb2312'), '\u4f60\u597d');
  assert.equal(decodeCharset(Buffer.from('caf\u00e9'), 'x-made-up'), 'caf\u00e9');
  assert.equal(decodeCharset(Buffer.from([0x41, 0xff]), 'utf-8'), 'A\ufffd', 'invalid bytes do not throw');
  assert.equal(decodeCharset(Buffer.from([0xef, 0xbb, 0xbf, 0x68, 0x69]), 'utf-8'), 'hi');
  assert.equal(decodeCharset(Buffer.from([0xef, 0xbb, 0xbf, 0x68, 0x69]), 'iso-8859-1'), 'hi', 'the BOM says UTF-8');
  assert.equal(decodeCharset(Buffer.from('no label')), 'no label');
});

test('multipart/mixed: alternative bodies and a PDF whose bytes come back exactly', () => {
  const root = parseMessage(statement());
  assert.equal(root.contentType, 'multipart/mixed');
  assert.equal(root.params.boundary, '==outer==');
  assert.equal(root.content.length, 0);
  assert.equal(root.parts.length, 2, 'preamble and epilogue are not parts');
  assert.equal(root.parts[0].contentType, 'multipart/alternative');
  assert.deepEqual(leaves(root).map((p) => p.contentType), ['text/plain', 'text/html', 'application/pdf']);

  assert.equal(bodyOf(root), 'Your statement is attached. Total: 42,00 \u20ac');
  assert.equal(bodyOf(root, 'html'), '<p>Your statement is <b>attached</b>.</p>');

  const pdf = root.parts[1];
  assert.equal(pdf.disposition, 'attachment');
  assert.equal(pdf.filename, 'statement.pdf');
  assert.equal(pdf.encoding, 'base64');
  const files = attachmentsOf(root);
  assert.equal(files.length, 1);
  assert.equal(files[0].name, 'statement.pdf');
  assert.equal(files[0].contentType, 'application/pdf');
  assert.equal(files[0].size, PDF.length);
  assert.ok(files[0].content.equals(PDF));
});

test('bodyOf: an HTML-only email becomes text; bodyType html prefers HTML and falls back to plain text', () => {
  const html = parseMessage(crlf(
    'Content-Type: text/html; charset=utf-8',
    '',
    '<html><head><style>p { color: red }</style></head><body><p>Hi &amp; welcome</p><p>Line two</p></body></html>',
  ));
  assert.equal(bodyOf(html), 'Hi & welcome\nLine two');
  assert.match(bodyOf(html, 'html'), /^<html><head><style>/);
  const plain = parseMessage(crlf('Content-Type: text/plain', '', 'only plain'));
  assert.equal(bodyOf(plain, 'html'), 'only plain');
  assert.equal(bodyOf(parseMessage(crlf('Content-Type: image/png', '', 'x'))), '');
});

test('bodyOf skips attachments; attachmentsOf takes every named part, inline images too, and names the nameless', () => {
  const root = parseMessage(crlf(
    'Content-Type: multipart/mixed; boundary=b',
    '',
    '--b',
    'Content-Type: text/plain; name="notes.txt"',
    'Content-Disposition: attachment; filename="notes.txt"',
    '',
    'an attached text file',
    '--b',
    'Content-Type: text/plain; name="unsaid.txt"',
    '',
    'named, with no disposition: a file, as in the Gmail source',
    '--b',
    'Content-Type: text/html; charset=utf-8; name="body.html"',
    'Content-Disposition: inline; filename="body.html"',
    '',
    '<p>The body, inline though named.</p>',
    '--b',
    'Content-Type: image/png; name="logo.png"',
    'Content-Disposition: inline; filename="logo.png"',
    'Content-ID: <logo@mail.example>',
    'Content-Transfer-Encoding: base64',
    '',
    'iVBORw0KGgo=',
    '--b',
    'Content-Type: application/pdf',
    'Content-Disposition: attachment',
    '',
    '%PDF',
    '--b',
    'Content-Type: image/jpeg',
    'Content-Disposition: attachment',
    '',
    'jpeg',
    '--b',
    'Content-Type: application/zip',
    'Content-Disposition: attachment',
    '',
    'zip',
    '--b--',
  ));
  assert.equal(bodyOf(root), 'The body, inline though named.');
  const files = attachmentsOf(root);
  assert.deepEqual(files.map((f) => f.name), ['notes.txt', 'unsaid.txt', 'body.html', 'logo.png', 'attachment.pdf', 'attachment.jpg', 'attachment']);
  assert.deepEqual(files[3].content, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  assert.equal(files[3].size, 8);
});

test('RFC 2231 file names: charset and escapes, the extended form first, continuations in any order', () => {
  const named = (disposition) => parseMessage(crlf('Content-Type: application/pdf', `Content-Disposition: ${disposition}`, '', 'x')).filename;
  assert.equal(named("attachment; filename*=utf-8''Caf%C3%A9%20menu.pdf"), 'Caf\u00e9 menu.pdf');
  assert.equal(named("attachment; filename=\"plain.pdf\"; filename*=UTF-8'en'Caf%C3%A9%20menu.pdf"), 'Caf\u00e9 menu.pdf');
  assert.equal(named("attachment; filename*=iso-8859-1''caf%E9.pdf"), 'caf\u00e9.pdf');
  // folded over lines, out of order, a character split between two sections, and a plain section
  const root = parseMessage(crlf(
    'Content-Type: application/pdf',
    'Content-Disposition: attachment;',
    ' filename*1*=%A9%20menu;',
    " filename*0*=utf-8''Caf%C3;",
    ' filename*2=" for the week.pdf"',
    '',
    'x',
  ));
  assert.equal(root.filename, 'Caf\u00e9 menu for the week.pdf');
  // Content-Type parameters too, and name stands in for a missing filename
  const typed = parseMessage(crlf(
    "Content-Type: application/octet-stream; name*0=\"long-\"; name*1=\"name.bin\"; title*=us-ascii'en-us'This%20is%20%2A%2A%2Afun%2A%2A%2A",
    '',
    'x',
  ));
  assert.equal(typed.params.name, 'long-name.bin');
  assert.equal(typed.params.title, 'This is ***fun***');
  assert.equal(typed.filename, 'long-name.bin');
  assert.equal(typed.disposition, null);
});

test('RFC 2047 file names are decoded, in B and Q forms', () => {
  const b = `=?utf-8?B?${Buffer.from('R\u00e9sum\u00e9 final.pdf').toString('base64')}?=`;
  assert.equal(parseMessage(crlf('Content-Type: application/pdf', `Content-Disposition: attachment; filename="${b}"`, '', 'x')).filename, 'R\u00e9sum\u00e9 final.pdf');
  assert.equal(parseMessage(crlf('Content-Type: text/plain; name="=?iso-8859-1?Q?caf=E9_notes.txt?="', '', 'x')).filename, 'caf\u00e9 notes.txt');
});

test('message/rfc822: a leaf holding the message as it was, named after its subject', () => {
  const inner = crlf(
    'From: Grace <grace@other.example>',
    'Subject: =?utf-8?Q?Quarterly_numbers?=',
    'Content-Type: multipart/mixed; boundary=deep',
    '',
    '--deep',
    'Content-Type: text/plain',
    '',
    'Inner body',
    '--deep--',
    '',
  );
  const root = parseMessage(crlf(
    'Subject: Fwd',
    'Content-Type: multipart/mixed; boundary=b',
    '',
    '--b',
    'Content-Type: text/plain',
    '',
    'See the forwarded message.',
    '--b',
    'Content-Type: message/rfc822',
    '',
    inner,
    '--b',
    'Content-Type: message/rfc822',
    'Content-Disposition: attachment; filename="earlier.eml"',
    '',
    crlf('Subject: Earlier', '', 'Earlier body'),
    '--b',
    'Content-Type: message/rfc822',
    '',
    'no headers at all',
    '--b--',
  ));
  const fwd = root.parts[1];
  assert.equal(fwd.contentType, 'message/rfc822');
  assert.deepEqual(fwd.parts, [], 'not parsed into');
  assert.equal(fwd.content.toString(), inner);
  assert.equal(bodyOf(root), 'See the forwarded message.');
  assert.deepEqual(attachmentsOf(root).map((f) => [f.name, f.contentType]), [
    ['Quarterly numbers.eml', 'message/rfc822'],
    ['earlier.eml', 'message/rfc822'],
    ['message.eml', 'message/rfc822'],
  ]);
  assert.equal(bodyOf(parseMessage(fwd.content)), 'Inner body');
});

test('multipart/digest: a part with no Content-Type is a message', () => {
  const root = parseMessage(lf(
    'Content-Type: multipart/digest; boundary=d',
    '',
    '--d',
    '',
    'Subject: First',
    '',
    'one',
    '--d',
    'Content-Type: text/plain',
    '',
    'not a message',
    '--d--',
  ));
  assert.deepEqual(root.parts.map((p) => p.contentType), ['message/rfc822', 'text/plain']);
  assert.deepEqual(attachmentsOf(root).map((f) => f.name), ['First.eml']);
});

test('a missing final boundary ends the last part at the end of the message', () => {
  const root = parseMessage(lf(
    'Content-Type: multipart/mixed; boundary="cut"',
    '',
    'preamble',
    '--cut',
    'Content-Type: text/plain',
    '',
    'first',
    '--cut',
    'Content-Type: application/octet-stream',
    'Content-Disposition: attachment',
    'Content-Transfer-Encoding: base64',
    '',
    'AAEC',
    'AwQF',
  ));
  assert.equal(root.parts.length, 2);
  assert.equal(bodyOf(root), 'first');
  assert.deepEqual(attachmentsOf(root).map((f) => [f.name, f.size, [...f.content]]), [['attachment', 6, [0, 1, 2, 3, 4, 5]]]);
});

test('the boundary text inside a line, or inside base64, is not a delimiter', () => {
  // 'QUJD' is how base64 writes 'ABC', so the attachment's lines start with the boundary's text
  const data = Buffer.from('ABC'.repeat(60));
  const root = parseMessage(crlf(
    'Content-Type: multipart/mixed; boundary=QUJD',
    '',
    '--QUJD',
    'Content-Type: text/plain',
    '',
    '--QUJD-ish lines are not delimiters',
    ' --QUJD',
    'x--QUJD',
    '--QUJD--x',
    '--QUJD  ',
    'Content-Type: application/octet-stream; name="abc.bin"',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(data),
    '--QUJD--',
  ));
  assert.equal(root.parts.length, 2);
  assert.equal(root.parts[0].content.toString(), crlf('--QUJD-ish lines are not delimiters', ' --QUJD', 'x--QUJD', '--QUJD--x'));
  assert.ok(root.parts[1].content.equals(data));
});

test('headers only: no empty line means no body; lines with no colon are skipped', () => {
  const root = parseMessage(crlf('From sender@origin.example Mon Dec 14', 'Subject: Just headers', 'this line has no colon', 'X-Note: kept', ''));
  assert.deepEqual(root.headers, [{ name: 'Subject', value: 'Just headers' }, { name: 'X-Note', value: 'kept' }]);
  assert.equal(root.content.length, 0);
  assert.equal(bodyOf(root), '');
  // a part that lost its headers keeps its text
  const headless = parseMessage(crlf('Content-Type: multipart/mixed; boundary=b', '', '--b', 'no headers here', '--b--'));
  assert.equal(headless.parts[0].contentType, 'text/plain');
  assert.equal(bodyOf(headless), 'no headers here');
});

test('garbage never throws: at worst one text/plain leaf with the bytes', () => {
  let seed = 0x2545f491;
  const random = Buffer.alloc(4096);
  for (let i = 0; i < random.length; i++) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    random[i] = seed & 255;
  }
  const inputs = [
    random,
    Buffer.concat([Buffer.from('Content-Type: multipart/mixed; boundary=x\r\n\r\n--x\r\n'), random]),
    Buffer.concat([Buffer.from('Content-Transfer-Encoding: quoted-printable\r\n\r\n'), random]),
    Buffer.concat([Buffer.from('Content-Transfer-Encoding: base64\r\n\r\n'), random]),
    '', null, undefined, '\r\n\r\n', '--', ':', '\0\0\0',
    Buffer.alloc(100000, 0x2d),
    'Content-Type: multipart/mixed; boundary=""\r\n\r\n--\r\n',
    'Content-Type: multipart/mixed; boundary="x"\r\n\r\n--x',
    'Content-Type: multipart/mixed; boundary=x\r\n\r\nthe boundary never comes',
    'Content-Type: text/plain; charset="unterminated\r\n\r\nbody',
    "Content-Type: text/plain; charset*=x-bad''%ZZ%; name*0*=%C3; name*5*=%\r\n\r\nbody",
    'Content-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: message/rfc822\r\n\r\n',
  ];
  for (const input of inputs) {
    const root = parseMessage(input);
    assert.equal(typeof root.contentType, 'string');
    assert.ok(Buffer.isBuffer(root.content));
    assert.ok(leaves(root).length >= 1);
    assert.equal(typeof bodyOf(root), 'string');
    assert.equal(typeof bodyOf(root, 'html'), 'string');
    for (const f of attachmentsOf(root)) assert.ok(typeof f.name === 'string' && f.name && Buffer.isBuffer(f.content));
  }
  const root = parseMessage(random);
  assert.equal(root.contentType, 'text/plain');
  assert.ok(root.content.equals(random), 'bytes with no header are all body');
  assert.equal(bodyOf(parseMessage('Content-Type: text/plain; charset="unterminated\r\n\r\nbody')), 'body');
});

test('nesting deeper than 20 multiparts stops there: the deeper ones are leaves holding their bytes', () => {
  let message = crlf('Content-Type: text/plain', '', 'deep down');
  for (let i = 29; i >= 0; i--) message = crlf(`Content-Type: multipart/mixed; boundary="level${i}"`, '', `--level${i}`, message, `--level${i}--`);
  let part = parseMessage(message);
  let depth = 0;
  while (part.parts.length) {
    assert.equal(part.parts.length, 1);
    part = part.parts[0];
    depth++;
  }
  assert.equal(depth, 20);
  assert.equal(part.contentType, 'multipart/mixed');
  assert.equal(part.params.boundary, 'level20');
  assert.match(part.content.toString(), /deep down/);
});

test('decodeTransfer on a partial fetch: a cut base64 quartet or QP escape is dropped, not guessed', () => {
  const text = 'Hello, partial world!';   // 21 bytes: 28 base64 characters, no padding
  const encoded = Buffer.from(text).toString('base64');
  for (let cut = 0; cut <= encoded.length; cut++) {
    assert.equal(decodeTransfer(encoded.slice(0, cut), 'base64').toString(), text.slice(0, Math.floor(cut / 4) * 3), `cut at ${cut}`);
  }
  assert.equal(decodeTransfer('SGVs\r\nbG8s\r\nIHBh\r\ncn', 'base64').toString(), 'Hello, pa');
  assert.equal(decodeTransfer('SGk=', 'base64').toString(), 'Hi', 'a padded quartet is whole');

  assert.deepEqual(decodeTransfer('caf=C3=A', 'quoted-printable'), Buffer.from([0x63, 0x61, 0x66, 0xc3]));
  assert.equal(decodeTransfer('caf=', 'quoted-printable').toString(), 'caf');
  assert.equal(decodeTransfer('caf=\r', 'quoted-printable').toString(), 'caf');

  assert.ok(Buffer.isBuffer(decodeTransfer('as is', '8bit')));
  assert.equal(decodeTransfer(Buffer.from('as is'), 'binary').toString(), 'as is');
  assert.deepEqual(decodeTransfer('\xe9', undefined), Buffer.from([0xe9]), 'a string is latin1 bytes');
});
