'use strict';
// No credentials in anything we ship, including vendored bundles.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PATTERNS = {
  'Google API key': /AIza[0-9A-Za-z_-]{35}/,
  'GitHub token': /gh[pousr]_[A-Za-z0-9]{36}/,
  'Anthropic key': /sk-ant-[A-Za-z0-9_-]{20,}/,
  'private key': /-----BEGIN [A-Z ]*PRIVATE KEY-----\s*[A-Za-z0-9+/]{40}/,
};
const found = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { walk(p); continue; }
    if (!e.isFile() || /\.(woff2?|ttf|png|jpe?g|gif|ico|icns)$/i.test(e.name)) continue;
    const text = fs.readFileSync(p, 'utf8');
    for (const [name, re] of Object.entries(PATTERNS)) if (re.test(text)) found.push(`${name}: ${path.relative(ROOT, p)}`);
  }
})(ROOT);
assert.deepStrictEqual(found, [], 'credentials found in shipped files');
console.log('no-secrets: ok');
