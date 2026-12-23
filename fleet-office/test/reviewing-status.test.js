'use strict';
/*
 * REVIEWING STATUS — offline unit tests.
 *
 * Proves the pre-handover "reviewing" gate status:
 *   - founderStatus maps raw 'verifying' -> founder-facing 'reviewing' (the 4 existing
 *     states stay intact).
 *   - verifyingActive (flag + TTL) is the single source of truth for the gate window:
 *     a fresh flag reads active, a cleared flag reads inactive, and a STALE flag (older
 *     than the TTL — e.g. a crash mid-gate) reads inactive so a channel is never pinned.
 *   - End-to-end derivation: a record IN the verifying window derives 'reviewing' (NOT
 *     'done'), and the instant the flag clears it falls back to 'done'.
 *
 * Run:  bun test/reviewing-status.test.js   (also runs under node)
 */
const assert = require('assert');
const { founderStatus, verifyingActive, GATE_VERIFY_TTL_MS } = require('../server.js');

let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); console.log('  ✓ ' + msg); passed++; };

// 1) founderStatus mapping — new state added, four existing states untouched.
ok(founderStatus('verifying') === 'reviewing', "raw 'verifying' -> founder 'reviewing'");
ok(founderStatus('busy') === 'on-it', "raw 'busy' -> 'on-it' (unchanged)");
ok(founderStatus('waiting') === 'needs-you', "raw 'waiting' -> 'needs-you' (unchanged)");
ok(founderStatus('review') === 'needs-you', "raw 'review' still 'needs-you' (NOT overloaded)");
ok(founderStatus('failed') === 'snag', "raw 'failed' -> 'snag' (unchanged)");
ok(founderStatus('done') === 'done', "raw 'done' -> 'done' (unchanged)");

// 2) verifyingActive — flag + TTL.
const now = 1_000_000_000_000;
ok(verifyingActive({ verifying: true, verifyingAt: now }, now) === true, 'fresh flag -> active');
ok(verifyingActive({ verifying: true, verifyingAt: now - 1000 }, now) === true, 'flag 1s old -> active');
ok(verifyingActive({ verifying: false, verifyingAt: now }, now) === false, 'cleared flag -> inactive');
ok(verifyingActive({}, now) === false, 'no flag -> inactive');
ok(verifyingActive(null, now) === false, 'no gate object -> inactive');
ok(verifyingActive({ verifying: true, verifyingAt: now - (GATE_VERIFY_TTL_MS + 1) }, now) === false,
  'STALE flag past TTL -> inactive (crash-safe; never pinned)');

// 3) End-to-end: the badge derivation assembleCubicle performs (flag -> raw -> founder).
function deriveFounderStatus(baseRawStatus, gate, t) {
  const raw = verifyingActive(gate, t) ? 'verifying' : baseRawStatus;
  return founderStatus(raw);
}
const doneRec = 'done'; // worker turn ended; src.status is already 'done'
ok(deriveFounderStatus(doneRec, { verifying: true, verifyingAt: now }, now) === 'reviewing',
  "record in verifying window derives 'reviewing' — badge no longer lies 'done'");
ok(deriveFounderStatus(doneRec, { verifying: false, verifyingAt: now }, now) === 'done',
  "flag cleared after gate -> falls back to 'done'");
ok(deriveFounderStatus(doneRec, { verifying: true, verifyingAt: now - (GATE_VERIFY_TTL_MS + 1) }, now) === 'done',
  "stale flag -> 'done' (TTL frees a stranded channel)");

console.log('\nreviewing-status: ' + passed + ' assertions passed.');
