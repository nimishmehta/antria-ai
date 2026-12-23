'use strict';
// Unit tests for the durable task-recovery decision brain (lib/supervisor.js).
// Covers the confirmed v0.2.1 hang scenarios as pure decisions — no globals, no disk.
const assert = require('assert');
const { planRecovery, backoffFor } = require('../lib/supervisor');

let pass = 0, fail = 0;
function t(name, fn) { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + e.message); } }

const BASE = { launchedBy: 'fleetview', turnStartedAt: 0 };
const TH = { thresholds: { stallMs: 1000, heldContinueMs: 500, openYieldContinueMs: 500, resumeBackoff: [100, 200], maxResumes: 5 } };
function ctx(o) { return Object.assign({ now: 1000000, alive: false, silentMs: null, turnAgeMs: 0, held: false, heldWatchMs: null, openYield: false, openYieldWatchMs: null }, TH, o); }

// (A) DOMINANT — interrupted + dead + backoff elapsed → auto-resume (no human needed).
t('interrupted dead past backoff → resume', () => {
  const rec = Object.assign({}, BASE, { interrupted: true, interruptedAt: 999000, resumeAttempts: 0 });
  assert.strictEqual(planRecovery(rec, ctx({ alive: false, now: 1000000 })).action, 'resume');
});
t('interrupted dead within backoff → wait (none)', () => {
  const rec = Object.assign({}, BASE, { interrupted: true, interruptedAt: 999950, resumeAttempts: 0 });
  const r = planRecovery(rec, ctx({ alive: false, now: 1000000 }));
  assert.strictEqual(r.action, 'none'); assert.strictEqual(r.reason, 'interrupted-backoff-wait');
});
t('interrupted but back ALIVE → none (self-healed)', () => {
  const rec = Object.assign({}, BASE, { interrupted: true, interruptedAt: 0, resumeAttempts: 0 });
  assert.strictEqual(planRecovery(rec, ctx({ alive: true, silentMs: 10 })).action, 'none');
});
t('needsRestart gate → manual only, never auto', () => {
  const rec = Object.assign({}, BASE, { interrupted: true, interruptedAt: 0, needsRestart: true, resumeAttempts: 2 });
  assert.strictEqual(planRecovery(rec, ctx()).action, 'none');
});

// (B) STALL — alive but transcript silent past the (long) stall threshold → kill+resume.
t('alive + silent past stall + old turn → stall-kill-resume', () => {
  const rec = Object.assign({}, BASE, { resumeAttempts: 0 });
  assert.strictEqual(planRecovery(rec, ctx({ alive: true, silentMs: 5000, turnAgeMs: 5000 })).action, 'stall-kill-resume');
});
t('alive + long legit tool (silent but turn young) → none (no false kill)', () => {
  const rec = Object.assign({}, BASE, { resumeAttempts: 0 });
  // silence high but below stall threshold guard via turnAge: here silence < stall → healthy
  assert.strictEqual(planRecovery(rec, ctx({ alive: true, silentMs: 500, turnAgeMs: 5000 })).action, 'none');
});
t('alive + unknown silence → none (never kill blind)', () => {
  const rec = Object.assign({}, BASE, { resumeAttempts: 0 });
  assert.strictEqual(planRecovery(rec, ctx({ alive: true, silentMs: null, turnAgeMs: 999999 })).action, 'none');
});

// (C) HELD — pid dead, last word a heartbeat → auto-continue (not 30-min dead wait).
t('held past hold window → held-continue', () => {
  const rec = Object.assign({}, BASE, { resumeAttempts: 0 });
  const r = planRecovery(rec, ctx({ alive: false, held: true, heldWatchMs: 600 }));
  assert.strictEqual(r.action, 'held-continue'); assert.ok(r.message && r.message.length > 10);
});
t('held within hold window → none', () => {
  const rec = Object.assign({}, BASE, { resumeAttempts: 0 });
  assert.strictEqual(planRecovery(rec, ctx({ alive: false, held: true, heldWatchMs: 100 })).action, 'none');
});

// (D) OPEN-YIELD — pid dead, turn ended with a recap but NO finish/handback/ask → auto-continue.
t('open-yield dead past hold → open-yield-continue', () => {
  const rec = Object.assign({}, BASE, { resumeAttempts: 0 });
  const r = planRecovery(rec, ctx({ alive: false, openYield: true, openYieldWatchMs: 600 }));
  assert.strictEqual(r.action, 'open-yield-continue');
  assert.strictEqual(r.reason, 'open-yield-unfinished');
  assert.ok(r.message && r.message.length > 10);
});
t('open-yield dead within hold → none', () => {
  const rec = Object.assign({}, BASE, { resumeAttempts: 0 });
  assert.strictEqual(planRecovery(rec, ctx({ alive: false, openYield: true, openYieldWatchMs: 100 })).action, 'none');
});
t('open-yield but ALIVE → none (never re-pump a live worker)', () => {
  const rec = Object.assign({}, BASE, { resumeAttempts: 0 });
  assert.strictEqual(planRecovery(rec, ctx({ alive: true, silentMs: 10, openYield: true, openYieldWatchMs: 600 })).action, 'none');
});
t('open-yield past maxResumes → none (manual gate, no forever-loop)', () => {
  const rec = Object.assign({}, BASE, { resumeAttempts: 5 });
  assert.strictEqual(planRecovery(rec, ctx({ alive: false, openYield: true, openYieldWatchMs: 600 })).action, 'none');
});
t('open-yield + needsRestart → none (founder decides)', () => {
  const rec = Object.assign({}, BASE, { needsRestart: true, resumeAttempts: 2 });
  assert.strictEqual(planRecovery(rec, ctx({ alive: false, openYield: true, openYieldWatchMs: 600 })).action, 'none');
});
t('open-yield + founder-stopped → none', () => {
  const rec = Object.assign({}, BASE, { stoppedAt: 1 });
  assert.strictEqual(planRecovery(rec, ctx({ alive: false, openYield: true, openYieldWatchMs: 600 })).action, 'none');
});
// REGRESSION (session-drop born-broken watchdog): a REAL open-yield record ALWAYS carries
// finishedAt — reconcile stamps it on the clean exit (server.js ~7237) before announceDelivery
// marks open-yield (server.js ~6878). The old blanket finishedAt skip swallowed this, so the
// open-yield watchdog NEVER fired in production (proven by live record task_a90). finishedAt +
// openYield + dead + past hold MUST now re-pump; only a TRUE finish (openYield cleared) skips.
t('open-yield + finished (REAL production shape) → open-yield-continue', () => {
  const rec = Object.assign({}, BASE, { finishedAt: 1, resumeAttempts: 0 });
  const r = planRecovery(rec, ctx({ alive: false, openYield: true, openYieldWatchMs: 600 }));
  assert.strictEqual(r.action, 'open-yield-continue');
  assert.strictEqual(r.reason, 'open-yield-unfinished');
});
t('finished with openYield CLEARED (genuine finish) → none', () => {
  const rec = Object.assign({}, BASE, { finishedAt: 1 });
  assert.strictEqual(planRecovery(rec, ctx({ alive: false, openYield: false, openYieldWatchMs: 600 })).action, 'none');
});
t('open-yield + usage-limit parked → none', () => {
  const rec = Object.assign({}, BASE, { limitHit: true });
  assert.strictEqual(planRecovery(rec, ctx({ alive: false, openYield: true, openYieldWatchMs: 600 })).action, 'none');
});

// Hard skips — the supervisor must never touch these.
t('founder-stopped → none', () => assert.strictEqual(planRecovery(Object.assign({}, BASE, { interrupted: true, stoppedAt: 1 }), ctx()).action, 'none'));
t('finished → none', () => assert.strictEqual(planRecovery(Object.assign({}, BASE, { finishedAt: 1 }), ctx()).action, 'none'));
t('usage-limit parked → none (never hammer account)', () => assert.strictEqual(planRecovery(Object.assign({}, BASE, { interrupted: true, limitHit: true }), ctx()).action, 'none'));
t('awaiting review → none', () => assert.strictEqual(planRecovery(Object.assign({}, BASE, { needsApproval: true, stage: 'working' }), ctx()).action, 'none'));
t('chat-first no worker → none', () => assert.strictEqual(planRecovery(Object.assign({}, BASE, { chatFirst: true }), ctx()).action, 'none'));
t('not a fleetview cabin → none', () => assert.strictEqual(planRecovery({ launchedBy: 'other', interrupted: true }, ctx()).action, 'none'));
t('max-resumes ceiling → none', () => assert.strictEqual(planRecovery(Object.assign({}, BASE, { interrupted: true, resumeAttempts: 5 }), ctx()).action, 'none'));

// Backoff schedule
t('backoff indexes + clamps', () => {
  assert.strictEqual(backoffFor(0, [10, 20, 30]), 10);
  assert.strictEqual(backoffFor(2, [10, 20, 30]), 30);
  assert.strictEqual(backoffFor(9, [10, 20, 30]), 30);
});

// ---- Durable signals (additive, default-off) --------------------------------
// A written terminal record is authoritative: it wins over an open-yield re-pump.
t('terminalDone → none (written done record wins over open-yield)', () => {
  const rec = Object.assign({}, BASE, { openYield: true, finishedAt: 500, openYieldWatchMs: 99999, resumeAttempts: 0 });
  const r = planRecovery(rec, ctx({ alive: false, openYield: true, openYieldWatchMs: 99999, terminalDone: true }));
  assert.strictEqual(r.action, 'none'); assert.strictEqual(r.reason, 'terminal-record-finished');
});
// A fresh durable heartbeat shields a transcript-silent-but-alive worker from the stall-kill.
t('heartbeatFresh → none (silent worker protected from stall-kill)', () => {
  const rec = Object.assign({}, BASE, { resumeAttempts: 0 });
  const r = planRecovery(rec, ctx({ alive: true, silentMs: 5000, turnAgeMs: 5000, heartbeatFresh: true }));
  assert.strictEqual(r.action, 'none');
});
// Without the heartbeat signal, the existing stall behavior is unchanged (default-off proof).
t('no heartbeat signal → stall-kill unchanged', () => {
  const rec = Object.assign({}, BASE, { resumeAttempts: 0 });
  assert.strictEqual(planRecovery(rec, ctx({ alive: true, silentMs: 5000, turnAgeMs: 5000 })).action, 'stall-kill-resume');
});

console.log('\nsupervisor: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
