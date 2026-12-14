'use strict';
// The README shows what the code does: the demo's output and the eval's table are the real ones.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
const between = (start, end) => {
  const a = readme.indexOf(start);
  const b = readme.indexOf(end);
  assert.ok(a >= 0 && b > a, `README.md has ${start} ... ${end}`);
  return readme.slice(a + start.length, b).trim();
};

test('the README shows what examples/demo.js prints', () => {
  const r = spawnSync(process.execPath, [path.join(root, 'examples', 'demo.js')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(between('<!-- demo:start -->', '<!-- demo:end -->'), `\`\`\`\n${r.stdout.trim()}\n\`\`\``);
});

test("the README shows the eval's table", () => {
  const r = spawnSync(process.execPath, [path.join(root, 'eval', 'run.js'), '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('every relative link in the README points to a file that exists', () => {
  for (const [, target] of readme.matchAll(/\]\(([^)#:\s]+)(?:#[^)]*)?\)/g)) {
    assert.ok(fs.existsSync(path.join(root, target)), `README links to ${target}`);
  }
});
