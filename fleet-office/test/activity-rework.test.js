'use strict';
/*
 * ACTIVITY REWORK — inline-per-task model: grouping, noise-replacement decision, synth dedup.
 *
 *   A) groupByTask — events → one group per task (ordered), delivered flag on role-done.
 *   B) noise-replacement — isProgressNoise + suppressMsg: the inline box REPLACES a task's
 *      progress bubbles (non-founder update/heartbeat/step) while KEEPING founder msgs, the
 *      deliverable/Done card, and questions/blocked in chat; fail-safe when no box.
 *   C) synth dedup/rollup (server activitystore) — 5× identical "Edited X" collapse to ONE;
 *      purpose-rich distinct steps are all kept; a different step breaks the run.
 *
 * Run:  FO_ACTIVITY=1 bun test/activity-rework.test.js
 */
const assert = require('assert');
let passed = 0;
const ok = (c, m) => { assert.ok(c, m); console.log('  ✓ ' + m); passed++; };
const eq = (a, b, m) => { assert.strictEqual(a, b, m + ' (got ' + JSON.stringify(a) + ')'); console.log('  ✓ ' + m); passed++; };
const L = require('../public/activity-logic.js');
const E = (id, seq, taskId, extra) => Object.assign({ id, seq, taskId }, extra || {});

// ---- A) groupByTask ----
const g = L.groupByTask([
  E('a', 1, 't1', { role: 'engineer', type: 'role-open' }),
  E('b', 2, 't1', { role: 'engineer', type: 'step', label: 'x' }),
  E('c', 3, 't2', { role: 'finance', type: 'role-open' }),
  E('d', 4, 't1', { role: 'lead', type: 'role-done' }),
]);
eq(g.length, 2, 'groupByTask: one group per task');
eq(g[0].taskId, 't1', 'first-seen task order preserved');
eq(g[0].events.length, 3, 't1 collects its 3 events');
ok(g[0].delivered === true, 't1 delivered flag set by its role-done');
ok(g[1].delivered === false, 't2 not delivered (no role-done)');

// ---- B) noise-replacement ----
ok(L.isProgressNoise({ from: 'lead', kind: 'update' }), 'update from team is progress noise');
ok(L.isProgressNoise({ from: 'office', kind: 'heartbeat' }), 'heartbeat is progress noise');
ok(L.isProgressNoise({ from: 'lead', kind: 'step' }), 'step is progress noise');
ok(!L.isProgressNoise({ from: 'founder', kind: 'update' }), 'a FOUNDER update is NOT noise (stays in chat)');
ok(!L.isProgressNoise({ from: 'lead', kind: 'done' }), 'a Done card is NOT noise');
ok(!L.isProgressNoise({ from: 'lead', kind: 'question' }), 'a question is NOT noise (must stay visible)');
ok(!L.isProgressNoise({ from: 'lead', kind: 'blocked' }), 'a blocked card is NOT noise');
ok(!L.isProgressNoise({ from: 'lead', kind: 'chat' }), 'a chat answer is NOT noise');

const box = new Set(['t1']);
ok(L.suppressMsg({ taskId: 't1', from: 'lead', kind: 'update' }, box), 'suppress: boxed task progress bubble');
ok(L.suppressMsg({ taskId: 't1', from: 'lead', kind: 'heartbeat' }, box), 'suppress: boxed task heartbeat');
ok(!L.suppressMsg({ taskId: 't1', from: 'founder', kind: 'update' }, box), 'KEEP: founder msg even in a boxed task');
ok(!L.suppressMsg({ taskId: 't1', from: 'lead', kind: 'done' }, box), 'KEEP: Done card in a boxed task');
ok(!L.suppressMsg({ taskId: 't1', from: 'lead', kind: 'question' }, box), 'KEEP: question in a boxed task');
ok(!L.suppressMsg({ taskId: 't2', from: 'lead', kind: 'update' }, box), 'KEEP: progress for a NON-boxed task');
ok(!L.suppressMsg({ taskId: 't1', from: 'lead', kind: 'update' }, new Set()), 'fail-safe: empty box set suppresses nothing');
ok(!L.suppressMsg({ taskId: 't1', from: 'lead', kind: 'update' }, null), 'fail-safe: null box set suppresses nothing');

// ---- C) server synth dedup / rollup ----
process.env.FO_ACTIVITY = '1';
const store = require('../lib/activitystore');
const fs = require('fs'); const path = require('path');
const SID = 'rework-' + Date.now();
(async () => {
  // 5x identical tool-synth → 1
  for (let i = 0; i < 5; i++) await store.record(SID, { taskId: 't1', role: 'engineer', type: 'step', label: 'Edited Pranahuti-Website.html', meta: { source: 'tool-synth' } });
  let all = await store.list(SID, { taskId: 't1', limit: 50 });
  eq(all.length, 1, 'dedup: 5x identical synth collapse to ONE');
  // purpose-rich distinct steps all kept
  await store.record(SID, { taskId: 't1', role: 'engineer', type: 'step', label: 'Adding the Abhyasi Login button to the top bar' });
  await store.record(SID, { taskId: 't1', role: 'engineer', type: 'step', label: 'Fixing the sticky menu so it stays pinned' });
  all = await store.list(SID, { taskId: 't1', limit: 50 });
  eq(all.length, 3, 'distinct purpose-rich steps are all kept');
  // a repeat of the SAME label again right after → deduped
  await store.record(SID, { taskId: 't1', role: 'engineer', type: 'step', label: 'Fixing the sticky menu so it stays pinned' });
  all = await store.list(SID, { taskId: 't1', limit: 50 });
  eq(all.length, 3, 'immediate repeat of the last step is deduped');
  // same label but DIFFERENT role is a different lane → kept
  await store.record(SID, { taskId: 't1', role: 'finance', type: 'step', label: 'Fixing the sticky menu so it stays pinned' });
  all = await store.list(SID, { taskId: 't1', limit: 50 });
  eq(all.length, 4, 'same label in a different role lane is kept');
  // a non-step event breaks the run; the same label after it is kept again
  await store.record(SID, { taskId: 't1', role: 'engineer', type: 'review', stage: 'pass', label: 'passed' });
  await store.record(SID, { taskId: 't1', role: 'finance', type: 'step', label: 'Fixing the sticky menu so it stays pinned' });
  all = await store.list(SID, { taskId: 't1', limit: 50 });
  eq(all.length, 6, 'a non-step between duplicates breaks the dedup run');
  await store.remove(SID);
  try { fs.unlinkSync(path.join(store.CHANNELS_DIR, SID + '.activity.jsonl')); } catch (e) { /* */ }
  delete process.env.FO_ACTIVITY;
  console.log('\nactivity-rework: ' + passed + ' assertions passed');
})().catch((e) => { console.error('FAILED:', (e && e.stack) || e); process.exit(1); });
