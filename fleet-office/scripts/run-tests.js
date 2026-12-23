#!/usr/bin/env node
'use strict';
/*
 * Runs every test/*.test.js in its own process, in parallel, each with a throwaway HOME
 * and FO_APP_DIR — so a test can never read or write your real ~/.claude, ~/.codex or
 * ~/.founders-office.
 *
 *   npm test              all suites
 *   npm test -- gate      only suites whose filename contains "gate"
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = path.join(__dirname, '..', 'test');
const TIMEOUT_MS = 90 * 1000;
const filter = process.argv[2] || '';
const queue = fs.readdirSync(DIR).filter((f) => f.endsWith('.test.js') && f.includes(filter)).sort();
const total = queue.length;
if (!total) { console.error(`No test files match "${filter}".`); process.exit(1); }
const failed = [];

function runOne(file) {
  return new Promise((resolve) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'antria-test-'));
    const env = { ...process.env, HOME: home, USERPROFILE: home, FO_APP_DIR: path.join(home, 'app'), FO_SKIP_TOOL_SEED: '1' };
    const child = spawn(process.execPath, [path.join(DIR, file)], { env, timeout: TIMEOUT_MS });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      console.log(`${code === 0 ? 'ok  ' : 'FAIL'} ${file}`);
      if (code !== 0) failed.push({ file, out });
      fs.rmSync(home, { recursive: true, force: true });
      resolve();
    });
  });
}

async function lane() { while (queue.length) await runOne(queue.shift()); }

(async () => {
  await Promise.all(Array.from({ length: Math.min(8, os.cpus().length) }, lane));
  for (const f of failed) console.log(`\n--- ${f.file}\n${f.out.slice(-3000)}`);
  console.log(`\n${total - failed.length}/${total} suites passed`);
  process.exit(failed.length ? 1 : 0);
})();
