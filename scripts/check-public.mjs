// The publication guard: everything this repository ships must be in English and free of personal data.
// It reads every file git would publish (tracked, plus new files that are not ignored), their paths, and
// every commit message, and fails on:
//   - Portuguese: accented letters, or common Portuguese words (kept here as hashes, so the guard itself
//     contains none);
//   - personal data: drive-letter paths, email addresses outside the reserved example domains, and
//     phone, card, SSN, CPF or IBAN numbers other than the well-known test values;
//   - words from a private list that is never committed: .local/private-words.txt (one per line, # for
//     comments), or the file named by MAILROOM_PRIVATE_WORDS.
// Usage: node scripts/check-public.mjs [--quiet]. CI runs it on every push.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const require = createRequire(import.meta.url);
const { findPII } = require('./pii.js');

export const wordHash = (w) => createHash('sha256').update(w.normalize('NFC').toLowerCase()).digest('hex').slice(0, 12);
export const PORTUGUESE_WORDS = new Set(["b6a0005c7e90","76daee1631fe","3b8efab1dfd1","9548a53a0c25","2d98c0c5592a","d898de0fb93b","8927ad0b336b","364689ee0a17","95e7c625f81e","fa1452136496","7dc4fd61a4f7","5974376c8269","0ecb91a89d8d","32e7340636aa","aea6748251ad","f1744bd60c12","ca012797c0da","e8e8f461e630","a60b85d409a0","61274b52db5b","9250e222c4c7","c4197364c8d5","1f4ade47160c","46070d4bf934","19b88ce550d7","9cc50439b3ae","f8671e672c0b","a4c18ee0ada5","b7e94be513e9","d38813dc9288","a599d808caaa","21209597f685","f496940cad05","db692143c30e","f7070d57bbe5","7d6a4e354a4d","4014b9bbdd8d","85660af205c9","f2ca158b1226","218fb45a4910","60a6c2661df4","7a4397519f29","74767fb71638","1e5fe046884a","fd1895db4fa7","0b883aa10f7a","73950d9acf67","f4dfb0c4f749","b89fcff1f01b","5d11ca9c1d7d","8e0eda3adc1e","e811eb783024","64ac7c0e5fad","df65e7b4f08b","9cbd50828265","2605e32da5a5","d025c5d94a79","645932c2ed7c","c57b7501cd84","86a59e0fdad7","6919d6353a2a","5239d9e7ada9","6dd87bda8f55","b6c8e484874b","0d8d50ece173","23f2f997f502","ea3dc747f154","7ac79109ee3e","1e07637c9705","6494187cf8cc","faec19c1278b","47d2c74a51c3","12ef06984986","4b152f7c6c1c","c7aa8d3434d0","5ffe5d61d17d","cdc46c92b4bf","054e24635c6f","39450f1e7bdf","41824414be8e","b4eeaba064fa","3cd478ed9e06","d5eef4b9e43c","3a3a9bc50ada","ae6cca693afe","fcbf4d637722","a71701aa189a","a24bcb7f8181","606aad8a7895","90639633ec13","ec5d7aacefdc","48056d9165f3","a24134c795fb","183dc326a23e","a626ea2fb205","02fe32772151","f1308241eb02","1d6f80d6ceaf","5eb59fe89054","1fbe1f218472","f509211b0d02","d3d3c2fd3596","e5515edad18f","7462b2ca03a6","343adcc2e3c8","3947511943c9","a51649286c7b","bbdca413d808","6cb7f444717c","0296c43c240a","71386f96281b","14855c3c9bc3","8bf1bd0c6a2c","cd0c5e431e28","601e4e3177c8","a6ca389130d3","62682f5eed48","c0fc3c713f09","cad17f931ae4","3d6db4f60b0b","0b896d0ff2a9","e73d55823a7e","6abb3e96a695","a1effe1d3a86"]);
// accented letters Portuguese uses; written as escapes so this file stays plain ASCII
const ACCENTS = /[\u00e0-\u00e3\u00e7\u00e9\u00ea\u00ed\u00f3-\u00f5\u00fa\u00fc\u00c0-\u00c3\u00c7\u00c9\u00ca\u00cd\u00d3-\u00d5\u00da]/u;
const DRIVE_PATH = /(?<![A-Za-z0-9])[A-Za-z]:[\\/](?![\\/])/;
const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const EMAIL_OK = /(^|\.)(example\.(com|org|net)|example|test|invalid|users\.noreply\.github\.com)$/i;
// test values that are public on purpose: fictional 555-01xx phones and the documented test card, SSN,
// CPF and IBAN
const PII_OK = [/555[\s.-]?01\d\d/, /^4111[\s-]?1111[\s-]?1111[\s-]?1111$/, /^123-45-6789$/, /^111\.?444\.?777-?35$/, /^GB82\s?WEST/i];
const BINARY = /\.(png|jpe?g|gif|ico|webp|tgz|zip|woff2?)$/i;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The problems in one text; `where` names it in the messages. */
export function scanText(where, text, { words = PORTUGUESE_WORDS, privates = [] } = {}) {
  const problems = [];
  const privateRes = privates.map((p) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(p)}(?![\\p{L}\\p{N}])`, 'iu'));
  String(text).split(/\r?\n/).forEach((line, i) => {
    const at = `${where}:${i + 1}`;
    if (ACCENTS.test(line)) problems.push(`${at}: an accented letter (Portuguese?): ${line.trim().slice(0, 80)}`);
    for (const w of line.match(/\p{L}+/gu) || []) {
      if (words.has(wordHash(w))) problems.push(`${at}: the Portuguese word "${w}"`);
    }
    if (DRIVE_PATH.test(line)) problems.push(`${at}: a drive-letter path`);
    for (const m of line.matchAll(EMAIL)) if (!EMAIL_OK.test(m[1])) problems.push(`${at}: a real-looking email address ${m[0]}`);
    for (const f of findPII(line, { kinds: ['phone', 'card', 'ssn', 'cpf', 'iban'] })) {
      if (!PII_OK.some((re) => re.test(f.value))) problems.push(`${at}: a ${f.label} ${f.value}`);
    }
    if (privateRes.some((re) => re.test(line))) problems.push(`${at}: a word from the private list`);
  });
  return problems;
}

export function privateWords(file = process.env.MAILROOM_PRIVATE_WORDS || join(root, '.local', 'private-words.txt')) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
}

function publishedFiles(dir) {
  const list = (args) => execFileSync('git', ['ls-files', '-z', ...args], { cwd: dir }).toString().split('\0');
  return [...new Set([...list([]), ...list(['--others', '--exclude-standard'])])].filter((f) => f && existsSync(join(dir, f)));
}

/** Scans the repository at `dir`: published files, their paths and the commit messages. */
export function checkRepository(dir = root, { privates = privateWords() } = {}) {
  const problems = [];
  const files = publishedFiles(dir);
  for (const f of files) {
    problems.push(...scanText(`path ${f}`, f, { privates }));
    if (BINARY.test(f) || f === 'scripts/check-public.mjs') continue;
    problems.push(...scanText(f, readFileSync(join(dir, f), 'utf8'), { privates }));
  }
  let messages = '';
  try {
    messages = execFileSync('git', ['log', '--format=%an <%ae>%n%B'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
  } catch {
    messages = ''; // no commits yet
  }
  // the author line is the publisher's own identity, which every public commit carries; the message is not
  messages = messages.split(/\r?\n/).filter((l) => !/^[^<]*<[^>]+>$/.test(l)).join('\n');
  problems.push(...scanText('commit messages', messages, { privates }));
  return { files: files.length, privates: privates.length, problems };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { files, privates, problems } = checkRepository();
  if (problems.length) {
    console.error(`check-public: ${problems.length} problem(s) in what would be published:`);
    for (const p of problems.slice(0, 200)) console.error(`  ${p}`);
    process.exit(1);
  }
  if (!process.argv.includes('--quiet')) {
    console.log(`check-public: ${files} files, their paths and the commit messages are in English and free of personal data${privates ? ` (private list: ${privates} words)` : ' (no private list on this machine)'}`);
  }
}
