'use strict';
/*
 * FALSE-DONE CARD — offline regression tests (Oct-17 regression fix).
 *
 * The bug: a mid-job YIELD turn — one that ends while an external job is still running
 * ("pushed… now watching the build, I'll confirm once it's live"), with a substantive recap
 * but NO deliverable sentinel and NO founder-openable file — was rendering a green ✅ "Done"
 * completion card. Done must mean the worker SAID done, not merely that the turn stopped.
 *
 * Founder's chosen rule (the right way, not a phrase-scan hack): a 'done'/completion card may
 * render ONLY when the turn carries an EXPLICIT terminal-finish declaration —
 *   • a founder-openable file/link (hasDeliverable),            OR
 *   • a deliverable sentinel of either kind (declaresTerminalFinish: @@DELIVERABLES@@ / @@NO_DELIVERABLE@@), OR
 *   • a @@HANDBACK@@ handoff (handed).
 * Absent all of those, a substantive do-turn recap is a mid-job yield → 'open-yield'
 * (stays a plain update bubble; the channel badge stays Working). Chat/aside → 'aside'.
 *
 * These assert the PURE decision helpers that server.js's announceDelivery now calls as its
 * single source of truth (so test and production share one code path, never duplicated logic).
 *
 * Run:  bun test/false-done-card.test.js   (also runs under node)
 */
const assert = require('assert');
const {
  parseDeliverableSentinels,
  declaresTerminalFinish,
  deliveryCardKind,
  extractBlocked,
} = require('../server.js');

let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); console.log('  ✓ ' + msg); passed++; };

// Verbatim shapes of the worker's trailing recap text for each turn type.
const YIELD_RECAP =
  'Pushed the change and kicked off the Vercel deploy. Now watching the build — ' +
  "I'll confirm here the moment it's live.\n@@STATUS@@ Deploy still building; I'll report once it's live.";
const NO_DELIV_ANSWER =
  'Checked the three plans — Option B is the cheapest at scale. Recommend B.\n@@NO_DELIVERABLE@@';
const FILE_FINISH =
  "Built the one-pager. It's attached.\n@@DELIVERABLES: pricing.html@@";
const FILE_FINISH_WHILE_WATCHING =
  'Saved the report and kicked a background sync — still watching it.\n@@DELIVERABLES: report.docx@@';
const HANDBACK_RECAP =
  'Drafted the outline for your review.\n@@HANDBACK@@';

// ── 1) declaresTerminalFinish: the explicit "worker said done" signal ─────────
ok(declaresTerminalFinish(parseDeliverableSentinels(YIELD_RECAP)) === false,
  'mid-job yield (only @@STATUS@@, no deliverable sentinel) → NOT a terminal finish');
ok(declaresTerminalFinish(parseDeliverableSentinels(NO_DELIV_ANSWER)) === true,
  '@@NO_DELIVERABLE@@ answer → IS a terminal finish');
ok(declaresTerminalFinish(parseDeliverableSentinels(FILE_FINISH)) === true,
  '@@DELIVERABLES: pricing.html@@ → IS a terminal finish');
ok(declaresTerminalFinish(parseDeliverableSentinels('plain recap, no markers at all')) === false,
  'bare recap with no sentinel → NOT a terminal finish');
ok(declaresTerminalFinish(null) === false, 'null sentinel → NOT a terminal finish (crash-safe)');

// ── 2) deliveryCardKind: the single done-card-vs-non-terminal decision ────────
// THE REGRESSION: a mid-job yield must NOT box as done — it stays a plain update bubble.
ok(deliveryCardKind({
  handed: false, hasDeliverable: false,
  declaredFinish: declaresTerminalFinish(parseDeliverableSentinels(YIELD_RECAP)),
  hasRecap: true, isChat: false,
}) === 'open-yield',
  "mid-job yield → 'open-yield' (plain update bubble, NOT a green ✅)");

// A genuine answer-only finish (@@NO_DELIVERABLE@@) STILL boxes as a note-only done.
ok(deliveryCardKind({
  handed: false, hasDeliverable: false,
  declaredFinish: declaresTerminalFinish(parseDeliverableSentinels(NO_DELIV_ANSWER)),
  hasRecap: true, isChat: false,
}) === 'done-note',
  "@@NO_DELIVERABLE@@ answer → 'done-note' (still boxes as a genuine finish)");

// A file delivery STILL boxes — even if the recap text mentions "watching".
ok(deliveryCardKind({
  handed: false, hasDeliverable: true,
  declaredFinish: declaresTerminalFinish(parseDeliverableSentinels(FILE_FINISH_WHILE_WATCHING)),
  hasRecap: true, isChat: false,
}) === 'done-files',
  "file delivery (even recap says 'still watching') → 'done-files' (boxes)");

// File delivery boxes even when NO sentinel was emitted at all (under-claim guard inverse).
ok(deliveryCardKind({
  handed: false, hasDeliverable: true, declaredFinish: false, hasRecap: true, isChat: false,
}) === 'done-files',
  'file delivery with no sentinel → still boxes (do NOT reintroduce "live turns never box")');

// Handback → handback card (unchanged).
ok(deliveryCardKind({
  handed: true, hasDeliverable: false,
  declaredFinish: declaresTerminalFinish(parseDeliverableSentinels(HANDBACK_RECAP)),
  hasRecap: true, isChat: false,
}) === 'handback',
  "@@HANDBACK@@ → 'handback' card (unchanged)");

// Read-only chat/aside never boxes.
ok(deliveryCardKind({
  handed: false, hasDeliverable: false, declaredFinish: false, hasRecap: true, isChat: true,
}) === 'aside',
  "read-only chat/aside → 'aside' (never a green box)");

// Husk finish (no recap, no sentinel, not chat) → aside (does NOT fabricate a green ✅).
ok(deliveryCardKind({
  handed: false, hasDeliverable: false, declaredFinish: false, hasRecap: false, isChat: false,
}) === 'aside',
  'husk turn with no finish declaration → aside (no fabricated completion)');

// Explicit finish with a husk recap still boxes (generic note-only done).
ok(deliveryCardKind({
  handed: false, hasDeliverable: false, declaredFinish: true, hasRecap: false, isChat: false,
}) === 'done-note',
  'explicit @@NO_DELIVERABLE@@ finish with thin recap → still boxes (done-note)');

// ── 3) BLOCKED turn must NOT become an open-yield (open-yield auto-continue hole) ─────
// A worker that emits @@BLOCKED@@ + a prose recap is WAITING on the founder (a missing setup),
// NOT finished and NOT a mid-job yield. Before the fix it fell through deliveryCardKind →
// 'open-yield' → markOpenYield, and the supervisor auto-resumed it ~2 min later only to re-block
// (looping to maxResumes). announceDelivery now bails on extractBlocked(lastA) BEFORE markOpenYield,
// exactly like the @@ASK@@ guard — so the open-yield marker is never set and the blocked card
// (surfaced by assembleCubicle's live extractBlocked) still reaches the founder.
const BLOCKED_RECAP =
  'I need the Vercel token to deploy — it is not connected yet, so I can’t continue.\n' +
  '@@BLOCKED@@ {"need":"Vercel token","how":"Connect Vercel in settings"}';
// (a) The bail fires: extractBlocked is truthy on the blocked turn → announceDelivery returns
//     BEFORE markOpenYield, so the record is never marked openYield (→ never auto-resumed).
ok(!!extractBlocked(BLOCKED_RECAP) === true,
  '@@BLOCKED@@ turn → extractBlocked truthy → announceDelivery bails before markOpenYield (never auto-resumed)');
// (b) Proof the hole was real & the marker is what closes it: strip @@BLOCKED@@ and the SAME
//     substantive recap WOULD classify as open-yield. The marker is the sole thing diverting it.
ok(extractBlocked('I need the Vercel token to deploy — it is not connected yet.') === null,
  'same recap WITHOUT @@BLOCKED@@ → extractBlocked null (so bail is marker-driven, no false positives)');
ok(deliveryCardKind({
  handed: false, hasDeliverable: false, declaredFinish: false, hasRecap: true, isChat: false,
}) === 'open-yield',
  'proof of hole: a substantive non-finish recap WOULD be open-yield absent the blocked bail');
// (c) The blocked card still renders: extractBlocked returns the founder-facing need/how payload.
const b = extractBlocked(BLOCKED_RECAP);
ok(b && b.need === 'Vercel token' && b.how === 'Connect Vercel in settings',
  'blocked card payload preserved (need/how) → founder still sees the blocked/connect card, nothing swallowed');

console.log('\nfalse-done-card: ' + passed + ' assertions passed.');
