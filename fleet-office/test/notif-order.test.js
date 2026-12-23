'use strict';
/*
 * NOTIFICATION / DONE-STATUS ORDERING — offline regression tests (Oct-21 fix).
 *
 * The two bugs (from the review / "founder checking" verify-gate):
 *   (1) a "delivered" notification fired BEFORE the review gate ran — the founder got pinged
 *       as if the task were done when it was actually about to be reviewed.
 *   (2) the channel badge flashed green DONE and THEN flipped to 'reviewing' (magnifying glass).
 *       The FIRST status a reviewed turn shows must be 'reviewing', never 'done'.
 *
 * Root cause was ORDER OF OPERATIONS: worker turn ended → the done/delivery path (done card +
 * the client's delivered notification, which triggers off a founder-facing 'done') fired →
 * only THEN did runDeliveryGate flip to 'reviewing'. The fix pre-arms a 'settling' hold THE
 * INSTANT the turn concludes (atomically with the finish stamp, before announceDelivery and
 * before any poll), holds a clean 'done' as working while the hand-over is decided, then hands
 * off to 'verifying' (reviewing) for the gate — so the FIRST founder-facing 'done' the client
 * ever sees for a reviewed turn is AFTER the gate passes. The client fires the delivered
 * notification purely off that founder-facing 'done' transition, so gating the status gates the
 * notification with no client-side change.
 *
 * These assert the REAL exported server sequencing helpers (deriveGateStatus / settlingActive /
 * verifyingActive / founderStatus) driven across the true turn→settling→verifying→done lifecycle,
 * plus a faithful re-implementation of the client's notify-on-transition-into-'done' rule
 * (app.js notifyFinishes). No mock of the sequencing logic itself — production and test share
 * deriveGateStatus.
 *
 * Run:  bun test/notif-order.test.js   (also runs under node)
 */
const assert = require('assert');
const {
  founderStatus,
  deriveGateStatus,
  settlingActive,
  verifyingActive,
  GATE_SETTLE_TTL_MS,
  GATE_VERIFY_TTL_MS,
} = require('../server.js');

let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); console.log('  ✓ ' + msg); passed++; };

// The founder-facing status assembleCubicle computes for a record, using the SAME helpers as
// production: gate flags (settling/verifying) resolve the hand-over window, then founderStatus
// maps the raw state onto the four/five founder-facing states.
function founderFacing(baseRaw, gate, t) {
  return founderStatus(deriveGateStatus(baseRaw, gate, t));
}

// Faithful re-implementation of the client's delivered-notification rule (app.js notifyFinishes):
// a notification fires ONLY on a channel transitioning INTO founder-facing 'done' (and never on
// the first sample). We walk a lifecycle timeline and count how many notifications it would fire
// and at which phase indices, so we can assert none fire before the gate completes.
function simulateDeliveredNotifications(timeline) {
  let prev;
  const firedAt = [];
  timeline.forEach((status, i) => {
    if (status === 'done' && prev !== undefined && prev !== 'done') firedAt.push(i);
    prev = status;
  });
  return firedAt;
}

const t0 = 1_000_000_000_000;

// ── 1) The REVIEWED-turn lifecycle: turn-end(settling) → gate(verifying) → gate done ──────────
// Base raw status is 'done' the whole time (the worker's turn has ended); the gate flags are
// what must hold the founder-facing status back until the review actually completes.
const reviewed = [
  // phase 0: turn just concluded; settling pre-armed atomically with the finish stamp, BEFORE
  //          announceDelivery decides review-vs-done. A clean 'done' must read as working here.
  founderFacing('done', { settling: true, settlingAt: t0 }, t0 + 5),
  // phase 1: runDeliveryGate opened — hands off settling→verifying in one step.
  founderFacing('done', { verifying: true, verifyingAt: t0 + 10, settling: false }, t0 + 20),
  // phase 2: still verifying (gate mid-run).
  founderFacing('done', { verifying: true, verifyingAt: t0 + 10, settling: false }, t0 + 1500),
  // phase 3: gate finished, verifying cleared → the FIRST true 'done' the founder ever sees.
  founderFacing('done', { verifying: false, settling: false }, t0 + 3000),
];
ok(reviewed[0] === 'on-it', 'phase0 turn-end+settling → founder-facing on-it (held working, NOT done)');
ok(reviewed[1] === 'reviewing', 'phase1 gate opened → founder-facing reviewing');
ok(reviewed[2] === 'reviewing', 'phase2 gate mid-run → still reviewing');
ok(reviewed[3] === 'done', 'phase3 gate finished → done (the first true done)');

// (a) BUG #2 — the badge sequence is reviewing → done, NEVER done → reviewing, and never flashes
//     'done' before 'reviewing'.
const firstDone = reviewed.indexOf('done');
const firstReviewing = reviewed.indexOf('reviewing');
ok(firstReviewing !== -1 && firstDone !== -1 && firstReviewing < firstDone,
  "status sequence is reviewing → done (reviewing appears BEFORE any done), never done → reviewing");
ok(!reviewed.slice(0, firstReviewing).includes('done'),
  "no 'done' is shown BEFORE 'reviewing' for a reviewed turn (no green-DONE flash)");

// (b) BUG #1 — the delivered notification fires exactly ONCE, and only at the terminal post-gate
//     phase — never during settling or verifying (i.e. never before the gate finishes).
const firedReviewed = simulateDeliveredNotifications(reviewed);
ok(firedReviewed.length === 1, 'exactly one delivered notification fires for a reviewed turn');
ok(firedReviewed[0] === 3, 'the notification fires ONLY at phase3 (after the gate), never before review');

// ── 2) deriveGateStatus precedence & the non-'done' passthrough ───────────────────────────────
ok(deriveGateStatus('done', { verifying: true, verifyingAt: t0, settling: true, settlingAt: t0 }, t0 + 5) === 'verifying',
  'verifying OUTRANKS settling (gate running now wins the window)');
ok(deriveGateStatus('done', { settling: true, settlingAt: t0 }, t0 + 5) === 'busy',
  "settling + clean 'done' base → held as busy (working)");
// settling must ONLY ever suppress a clean 'done' — a real attention state surfaces immediately.
ok(deriveGateStatus('waiting', { settling: true, settlingAt: t0 }, t0 + 5) === 'waiting',
  "settling does NOT mask a 'waiting' (needs-you) base — attention surfaces immediately");
ok(deriveGateStatus('failed', { settling: true, settlingAt: t0 }, t0 + 5) === 'failed',
  "settling does NOT mask a 'failed' (snag) base");
ok(deriveGateStatus('blocked', { settling: true, settlingAt: t0 }, t0 + 5) === 'blocked',
  "settling does NOT mask a 'blocked' base");

// ── 3) Crash-safety: neither transient flag can PIN the channel past its TTL ───────────────────
ok(settlingActive({ settling: true, settlingAt: t0 }, t0 + 5) === true, 'fresh settling flag → active');
ok(settlingActive({ settling: true, settlingAt: t0 - (GATE_SETTLE_TTL_MS + 1) }, t0) === false,
  'STALE settling flag past TTL → inactive (a crash can never pin a finish as working)');
ok(deriveGateStatus('done', { settling: true, settlingAt: t0 - (GATE_SETTLE_TTL_MS + 1) }, t0) === 'done',
  'stale settling → base done surfaces (self-heals to a real done, never stuck working)');
ok(deriveGateStatus('done', { verifying: true, verifyingAt: t0 - (GATE_VERIFY_TTL_MS + 1) }, t0) === 'done',
  'stale verifying → base done surfaces (never pinned in reviewing)');

// ── 4) The NON-reviewed finish still notifies — but still never 'done' before settling clears ──
// A note-only / no-gate finish: settling held briefly at turn-end, then cleared by announceDelivery
// (no verifying). It SHOULD still deliver a notification (work is genuinely done), just never a
// premature one, and never a done→reviewing flip.
const nonReviewed = [
  founderFacing('done', { settling: true, settlingAt: t0 }, t0 + 5),   // held working during settling
  founderFacing('done', { settling: false }, t0 + 50),                 // settling cleared → real done
];
ok(nonReviewed[0] === 'on-it', 'non-reviewed finish: held working during the settling decision window');
ok(nonReviewed[1] === 'done', 'non-reviewed finish: resolves to done once settling clears');
const firedNon = simulateDeliveredNotifications(nonReviewed);
ok(firedNon.length === 1 && firedNon[0] === 1,
  'non-reviewed finish still fires exactly one delivered notification, at the real done (not during settling)');
ok(!nonReviewed.includes('reviewing'), 'non-reviewed finish never shows reviewing (no gate ran)');

console.log('\nnotif-order: ' + passed + ' assertions passed.');
