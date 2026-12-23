'use strict';
/*
 * ACTIVITY STAGE 5b — specialist sub-agent step recording (per-role lanes).
 *
 * Proves the SHARED recordAgentActivity machinery (used by both the lead path and the sub-agent
 * drain path) records a specialist's @@STEP@@ steps + write-tool synth into THAT specialist's role
 * lane, with the SAME leak discipline + dedup as Stage 4:
 *   A) ROLE KEYING: a specialist's @@STEP@@ events are stamped with its role + who (verbatim).
 *   B) LEAK SAFETY: @@STEP@@ (clean/malformed/multiline/mid-prose/nested/unterminated) is never
 *      returned as text and is stripped from the specialist recap path (cleanRecap-style, via
 *      parseStepMarkers) — recordAgentActivity emits NO bubble at all.
 *   C) BYTE-IDENTICAL message log: recordAgentActivity returns undefined and never pushes/returns a
 *      message — running it (spy / throwing spy / no hook) leaves the drained recap text identical.
 *   D) DEDUP: @@STEP@@ → activity step only; a write with no @@STEP@@ → one synth step; a message
 *      that emitted @@STEP@@ does NOT also synth.
 *   E) SYNTH keyed to the specialist role too.
 *
 * Run:  bun test/activity-stage5b.test.js
 */
const assert = require('assert');
let passed = 0;
const ok = (c, m) => { assert.ok(c, m); console.log('  ✓ ' + m); passed++; };
const eq = (a, b, m) => { assert.strictEqual(a, b, m + ' (got ' + JSON.stringify(a) + ')'); console.log('  ✓ ' + m); passed++; };

const cs = require('../lib/channelstore');
const SID = 'test-stage5b-' + Date.now();
const content = (blocks) => blocks;
const whoFin = { name: 'Priya', role: 'Finance', icon: '📊', roleKey: 'finance' };

// capture recorded events via the injected onActivity dep
let rec = [];
const spy = (sid, ev) => rec.push({ sid, ev });
cs.init({ onActivity: spy });

// ---- A) ROLE KEYING ----
rec = [];
cs.recordAgentActivity(SID, content([
  { type: 'text', text: '@@STEP@@ {"label":"Editing your latest Acme P&L","detail":"folding in acquisitions","status":"running"}' },
]), { role: 'finance', who: whoFin });
eq(rec.length, 1, 'one specialist step recorded');
eq(rec[0].ev.role, 'finance', 'step stamped with the specialist role');
eq(rec[0].ev.who.name, 'Priya', 'step carries the specialist identity verbatim');
eq(rec[0].ev.label, 'Editing your latest Acme P&L', 'label parsed from the specialist @@STEP@@');
eq(rec[0].ev.status, 'running', 'status carried');

// an explicit @@STEP@@ that already names a role is NOT overwritten by ctx
rec = [];
cs.recordAgentActivity(SID, content([{ type: 'text', text: '@@STEP@@ {"label":"x","role":"analyst"}' }]), { role: 'finance', who: whoFin });
eq(rec[0].ev.role, 'analyst', 'an explicit role in the @@STEP@@ wins over the ctx role');

// ---- B) LEAK SAFETY across shapes (no event text ever carries the marker/JSON) ----
const leakCases = {
  'clean': '@@STEP@@ {"label":"__L__ a"}',
  'malformed': '@@STEP@@ {not json,,}',
  'multiline': '@@STEP@@ {\n "label":"__L__ b"\n}',
  'nested': '@@STEP@@ {"label":"__L__ c","meta":{"k":{"d":1}}}',
  'unterminated': '@@STEP@@ {"label":"__L__ d" oops',
  'mid-prose': 'Working on it. @@STEP@@ {"label":"__L__ e"} nearly done.',
};
for (const [name, text] of Object.entries(leakCases)) {
  rec = [];
  cs.recordAgentActivity(SID, content([{ type: 'text', text }]), { role: 'finance', who: whoFin });
  const blob = JSON.stringify(rec);
  ok(blob.indexOf('@@STEP@@') < 0, 'no @@STEP@@ marker in recorded events: ' + name);
  // the leak-stripped recap text (what the tailer would post) must not carry the marker either
  const rest = cs.parseStepMarkers(text).rest;
  ok(rest.indexOf('@@STEP@@') < 0, 'specialist recap text is marker-free: ' + name);
}
// mid-prose: the surrounding prose survives in the recap, the step is recorded
rec = [];
const midRest = cs.parseStepMarkers('Working on it. @@STEP@@ {"label":"folded it"} nearly done.').rest;
cs.recordAgentActivity(SID, content([{ type: 'text', text: 'Working on it. @@STEP@@ {"label":"folded it"} nearly done.' }]), { role: 'finance', who: whoFin });
ok(midRest.indexOf('Working on it') >= 0 && midRest.indexOf('nearly done') >= 0, 'mid-prose recap keeps the prose');
eq(rec.length, 1, 'mid-prose: the embedded specialist @@STEP@@ is recorded');

// ---- C) recordAgentActivity has NO message output (byte-identical by construction) ----
const ret = cs.recordAgentActivity(SID, content([{ type: 'text', text: '@@STEP@@ {"label":"q"}' }]), { role: 'finance' });
eq(ret, undefined, 'recordAgentActivity returns nothing (pure side effect; message log untouched)');
// a throwing hook must not throw out of the drain path
cs.init({ onActivity: () => { throw new Error('boom'); } });
let threw = false; try { cs.recordAgentActivity(SID, content([{ type: 'text', text: '@@STEP@@ {"label":"q"}' }]), { role: 'finance' }); } catch { threw = true; }
eq(threw, false, 'a throwing onActivity hook is swallowed (fire-and-forget)');
cs.init({ onActivity: spy });

// ---- D) DEDUP + E) SYNTH keyed to role ----
rec = [];
cs.recordAgentActivity(SID, content([
  { type: 'text', text: 'wrote the file' },
  { type: 'tool_use', name: 'Write', input: { file_path: '/tmp/Acme_PL.xlsx' } },
]), { role: 'finance', who: whoFin });
const synth = rec.find((r) => r.ev.meta && r.ev.meta.source === 'tool-synth');
ok(synth, 'specialist write with no @@STEP@@ records a synth step');
eq(synth.ev.label, 'Created Acme_PL.xlsx', 'synth label = Created <basename>');
eq(synth.ev.role, 'finance', 'synth step keyed to the specialist role');

rec = [];
cs.recordAgentActivity(SID, content([
  { type: 'text', text: '@@STEP@@ {"label":"folding acquisitions"}' },
  { type: 'tool_use', name: 'Edit', input: { file_path: '/tmp/Acme_PL.xlsx' } },
]), { role: 'finance', who: whoFin });
ok(rec.some((r) => r.ev.meta.source === 'step-marker'), 'explicit specialist @@STEP@@ recorded');
ok(!rec.some((r) => r.ev.meta.source === 'tool-synth'), 'NO synth when an explicit @@STEP@@ was emitted (no double)');

// ---- BYTE-IDENTICAL drain-path message log (hook on vs off vs throwing) ----------------
// The tailer builds the specialist recap bubble from the joined text blocks, leak-stripped via
// store.parseStepMarkers(...).rest — the SAME path the drain loop uses — while recordAgentActivity
// is a separate side-effect call. Produce that recap text with each hook variant and assert it is
// byte-identical (recording changes NOTHING the founder sees).
const subBlocks = content([
  { type: 'text', text: 'Pulled the Q3 figures. @@STEP@@ {"label":"cross-checking term sheets"} All ties out.' },
  { type: 'tool_use', name: 'Write', input: { file_path: '/tmp/figs.xlsx' } },
]);
function drainRecapText(blocks, hook) {
  cs.init({ onActivity: hook });
  const sm = { agentType: 'finance' };
  if (sm.agentType) { try { cs.recordAgentActivity(SID, blocks, { role: sm.agentType, who: whoFin }); } catch { /* */ } }
  let msgText = '';
  for (const b of blocks) { if (b && b.type === 'text' && b.text && b.text.trim()) msgText += (msgText ? '\n\n' : '') + b.text; }
  return cs.parseStepMarkers(msgText).rest; // the leak-stripped recap base the drain posts
}
const rNoop = drainRecapText(subBlocks, () => {});
const rSpy = drainRecapText(subBlocks, spy);
const rThrow = drainRecapText(subBlocks, () => { throw new Error('boom'); });
eq(rSpy, rNoop, 'drain recap text BYTE-IDENTICAL: recording spy vs no-op hook');
eq(rThrow, rNoop, 'drain recap text BYTE-IDENTICAL even when the hook THROWS');
ok(rNoop.indexOf('@@STEP@@') < 0, 'drain recap text is marker-free (no leak)');
ok(rNoop.indexOf('Pulled the Q3 figures') >= 0 && rNoop.indexOf('All ties out') >= 0, 'drain recap keeps the specialist prose');

cs.init({ onActivity: () => {} }); // restore default
console.log('\nactivity-stage5b: ' + passed + ' assertions passed');
