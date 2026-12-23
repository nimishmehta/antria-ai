'use strict';
/*
 * ACTIVITY STAGE 4 (read-only half) — @@STEP@@ parse / strip / record + tool-synth backstop.
 *
 * Proves, at the lib/channelstore.lineToChannelMsgs level (the single worker-output mapper the
 * tailer + backfill both call):
 *   A) LEAK SAFETY: @@STEP@@ — clean, malformed, multiline, nested-JSON, unterminated, mid-prose —
 *      NEVER appears in any produced message text (no bubble carries the marker or its JSON).
 *   B) DEDUP RULE: a @@STEP@@ line records an activity STEP and produces NO message bubble; a
 *      @@STATUS@@ line still produces its heartbeat bubble and records NO step.
 *   C) BYTE-IDENTICAL message log: the onActivity hook is a pure SIDE EFFECT — `out` is identical
 *      whether onActivity is a no-op, a recording spy, or a spy that THROWS.
 *   D) SYNTH BACKSTOP: a Write/Edit with NO @@STEP@@ records a sensible synth step; a message that
 *      DID emit @@STEP@@ does NOT also synth (no double-surface).
 *
 * Run:  bun test/activity-stage4.test.js
 */
const assert = require('assert');
let passed = 0;
const ok = (c, m) => { assert.ok(c, m); console.log('  ✓ ' + m); passed++; };
const eq = (a, b, m) => { assert.strictEqual(a, b, m + ' (got ' + JSON.stringify(a) + ')'); console.log('  ✓ ' + m); passed++; };

const fs = require('fs');
const path = require('path');
const cs = require('../lib/channelstore');
const SID = 'test-stage4-' + Date.now(); // real sid so deps.onActivity fires (guarded by `if (sid)`)
const asst = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const withTools = (blocks) => ({ type: 'assistant', message: { content: blocks } });
const run = (o, onActivity) => { cs.init({ onActivity: onActivity || (() => {}) }); return cs.lineToChannelMsgs(o, { sessionId: SID, skipUser: true }); };
const noLeak = (out, label) => {
  const blob = JSON.stringify(out);
  ok(blob.indexOf('@@STEP@@') < 0 && blob.indexOf('"label"') < 0 && blob.indexOf('__LEAK__') < 0, label);
};

(() => {
  // ---- A) LEAK SAFETY across every shape --------------------------------------------------
  const cases = {
    'clean step-only':  '@@STEP@@ {"label":"__LEAK__ editing the P&L","detail":"__LEAK__ folding acquisitions"}',
    'malformed JSON':   '@@STEP@@ {"label": __LEAK__ not valid json,,}',
    'multiline JSON':   '@@STEP@@ {\n  "label": "__LEAK__ a",\n  "detail": "__LEAK__ b"\n}',
    'nested JSON':      '@@STEP@@ {"label":"__LEAK__ x","meta":{"k":{"deep":1}}}',
    'unterminated':     '@@STEP@@ {"label":"__LEAK__ oops" and the brace never closes',
    'mid-prose':        'Updated the model. @@STEP@@ {"label":"__LEAK__ y"} Done for now.',
    'bare marker':      'Progressing @@STEP@@ nicely',
    'two markers':      '@@STEP@@ {"label":"__LEAK__ one"}\n@@STEP@@ {"label":"__LEAK__ two"}',
  };
  for (const [name, text] of Object.entries(cases)) noLeak(run(asst(text)), 'no leak: ' + name);

  // ---- B) DEDUP RULE: @@STEP@@ -> step + NO bubble; @@STATUS@@ -> heartbeat + NO step --------
  let steps = [];
  const spy = (sid, ev) => steps.push(ev);

  steps = [];
  let out = run(asst('@@STEP@@ {"label":"Editing the P&L to fold in acquisitions","status":"running"}'), spy);
  eq(out.length, 0, 'STEP-only block produces NO message bubble');
  eq(steps.length, 1, 'STEP-only block records exactly one activity step');
  eq(steps[0].type, 'step', 'recorded event is type step');
  eq(steps[0].label, 'Editing the P&L to fold in acquisitions', 'step label carried verbatim');
  eq(steps[0].meta.source, 'step-marker', 'step tagged source=step-marker');

  steps = [];
  out = run(asst('@@STATUS@@ Still working through the deploy'), spy);
  eq(out.length, 1, '@@STATUS@@ still produces one message');
  eq(out[0].kind, 'heartbeat', '@@STATUS@@ stays a heartbeat bubble');
  eq(steps.length, 0, '@@STATUS@@ records NO activity step (no double-surface)');

  steps = [];
  out = run(asst('Updated the model. @@STEP@@ {"label":"folded acquisitions"} Done for now.'), spy);
  ok(out.length === 1 && out[0].kind === 'update', 'mid-prose: the prose still renders as one update');
  ok(out[0].text.indexOf('Updated the model') >= 0 && out[0].text.indexOf('Done for now') >= 0, 'mid-prose: both prose fragments survive');
  eq(steps.length, 1, 'mid-prose: the embedded @@STEP@@ is recorded as a step');

  // ---- C) BYTE-IDENTICAL message log (hook = pure side effect) ------------------------------
  const fixtures = [
    asst('Just a normal reply with no markers at all.'),
    asst('@@STATUS@@ chugging along'),
    asst('Updated the model. @@STEP@@ {"label":"z"} wrapped up.'),
    asst('@@STEP@@ {"label":"only a step"}'),
    withTools([{ type: 'text', text: 'Writing the file now.' }, { type: 'tool_use', name: 'Write', input: { file_path: '/tmp/report.xlsx' } }]),
    withTools([{ type: 'tool_use', name: 'Agent', id: 'ag1', input: { subagent_type: 'finance', description: 'do the P&L' } }]),
  ];
  const throwSpy = () => { throw new Error('boom'); };
  const outNoop = fixtures.map((f) => run(f, () => {}));
  const outSpy = fixtures.map((f) => run(f, spy));
  const outThrow = fixtures.map((f) => run(f, throwSpy));
  eq(JSON.stringify(outSpy), JSON.stringify(outNoop), 'message log BYTE-IDENTICAL: recording spy vs no-op hook');
  eq(JSON.stringify(outThrow), JSON.stringify(outNoop), 'message log BYTE-IDENTICAL even when the hook THROWS (fire-and-forget)');

  // ---- D) SYNTH BACKSTOP --------------------------------------------------------------------
  steps = [];
  run(withTools([{ type: 'text', text: 'Writing it now.' }, { type: 'tool_use', name: 'Write', input: { file_path: '/tmp/Acme_PL.xlsx' } }]), spy);
  const synth = steps.find((s) => s.meta && s.meta.source === 'tool-synth');
  ok(synth, 'write with NO @@STEP@@ records a synth step');
  eq(synth.label, 'Created Acme_PL.xlsx', 'synth label = Created <basename>');

  steps = [];
  run(withTools([{ type: 'text', text: '@@STEP@@ {"label":"folding acquisitions into the P&L"}' }, { type: 'tool_use', name: 'Edit', input: { file_path: '/tmp/Acme_PL.xlsx' } }]), spy);
  ok(steps.some((s) => s.meta.source === 'step-marker'), 'explicit @@STEP@@ recorded');
  ok(!steps.some((s) => s.meta.source === 'tool-synth'), 'NO synth when an explicit @@STEP@@ was emitted (no double)');

  cs.init({ onActivity: () => {} }); // restore default
  try { fs.unlinkSync(path.join(cs.CHANNELS_DIR, SID + '.files.json')); } catch { /* */ } // recordFile side effect from write fixtures
  console.log('\nactivity-stage4: ' + passed + ' assertions passed');
})();
