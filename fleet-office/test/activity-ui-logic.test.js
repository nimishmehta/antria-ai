'use strict';
/*
 * ACTIVITY UI LOGIC — Stage 5 client-logic unit tests (pure, no DOM).
 * Covers: delta-merge cursor, latest-task scoping, role grouping (null->lead, runDone),
 * tab auto-surface state machine (pin/selected/hot), and the FAIL-SAFE mount gate.
 *
 * Run:  bun test/activity-ui-logic.test.js
 */
const assert = require('assert');
const L = require('../public/activity-logic.js');
let passed = 0;
const ok = (c, m) => { assert.ok(c, m); console.log('  ✓ ' + m); passed++; };
const eq = (a, b, m) => { assert.strictEqual(a, b, m + ' (got ' + JSON.stringify(a) + ')'); console.log('  ✓ ' + m); passed++; };

const E = (id, seq, role, type, extra) => Object.assign({ id, seq, role, type, taskId: 't1' }, extra || {});

// ---- delta-merge cursor ----
let merged = L.mergeEvents([E('a', 1, 'lead', 'step'), E('b', 2, 'lead', 'step')], [E('b', 2, 'lead', 'step'), E('c', 3, 'lead', 'step')]);
eq(merged.length, 3, 'mergeEvents dedups by id (b not doubled)');
eq(merged.map((e) => e.id).join(','), 'a,b,c', 'mergeEvents keeps ascending seq order');
eq(L.maxSeq(merged), 3, 'maxSeq returns the cursor');
merged = L.mergeEvents([E('a', 1, 'lead', 'step')], [E('c', 3, 'lead', 'step'), E('b', 2, 'lead', 'step')]);
eq(merged.map((e) => e.seq).join(','), '1,2,3', 'mergeEvents re-sorts out-of-order delta');

// ---- latest task scoping ----
const multi = [E('a', 1, 'lead', 'step', { taskId: 't1' }), E('b', 2, 'finance', 'role-open', { taskId: 't2' })];
eq(L.latestTaskId(multi), 't2', 'latestTaskId = taskId of newest event');
eq(L.groupByRole(multi).length, 1, 'groupByRole scopes to the latest task only');

// ---- role grouping ----
const evs = [
  E('r1', 1, 'finance', 'role-open', { who: { name: 'Priya', role: 'Finance' } }),
  E('s1', 2, null, 'step', { label: 'worker step with null role' }),
  E('v1', 3, 'lead', 'review', { stage: 'verifying' }),
  E('e1', 4, 'engineer', 'role-open', { who: { name: 'Ravi', role: 'Engineer' } }),
];
let lanes = L.groupByRole(evs);
eq(lanes.length, 3, 'three lanes: finance, lead, engineer');
eq(lanes[0].role, 'finance', 'lanes keep first-seen order');
const leadLane = lanes.find((l) => l.role === 'lead');
ok(leadLane && leadLane.events.some((e) => e.id === 's1'), 'null-role worker step buckets into the lead lane');
eq(lanes.find((l) => l.role === 'finance').who.name, 'Priya', 'lane carries the specialist identity verbatim');
ok(lanes.every((l) => !l.done), 'no lane done before any finish');

// runDone flips all lanes done
const withDone = evs.concat([E('p1', 5, 'lead', 'review', { stage: 'pass' }), E('d1', 6, 'lead', 'role-done', { label: 'All done' })]);
lanes = L.groupByRole(withDone);
ok(lanes.every((l) => l.done), 'a lead role-done marks ALL lanes done (run complete)');

// ---- tab auto-surface state machine ----
const live = L.groupByRole(evs); // finance, lead, engineer all live; hottest = engineer (seq 4)
eq(L.pickActiveTab(live, null, null), 'engineer', 'no pin/selection -> hottest lane surfaces');
eq(L.pickActiveTab(live, 'finance', null), 'finance', 'a LIVE user pin is respected');
eq(L.pickActiveTab(live, null, 'finance'), 'finance', 'a LIVE current selection is kept (no yank mid-watch)');
const doneLanes = L.groupByRole(withDone);
eq(L.pickActiveTab(doneLanes, 'finance', null), doneLanes[doneLanes.length === 0 ? 0 : (function () { let h = doneLanes[0]; doneLanes.forEach((l) => { if (l.lastSeq > h.lastSeq) h = l; }); return doneLanes.indexOf(h); })()].role, 'a DONE pin yields to the hottest lane');

// ---- FAIL-SAFE mount gate ----
eq(L.shouldMount({ enabled: true, events: [{ id: 'x' }] }), true, 'mount when enabled + events');
eq(L.shouldMount({ enabled: false, events: [] }), false, 'no mount when flag off');
eq(L.shouldMount({ enabled: true, events: [] }), false, 'no mount when enabled but zero events');
eq(L.shouldMount({ error: 'boom' }), false, 'no mount on an error response');
eq(L.shouldMount(null), false, 'no mount on null/malformed');
eq(L.shouldMount({ enabled: true }), false, 'no mount when events missing');

// ---- markup builders (shared source of truth for app.js + the screenshot harness) ----
// STACKED-LANE design (Team Work / Team Output): one inline card, every role lane stacked and
// visible at once (NO tabs), each lane showing the teammate's real update text.
const surf = L.surfaceHTML([
  E('r1', 1, 'engineer', 'role-open', { who: { name: 'Ravi', role: 'Engineer', icon: '💻' } }),
  E('s1', 2, 'engineer', 'step', { label: 'Re-stamping the commit author', status: 'running', detail: 'git commit --amend' }),
  E('r2', 3, 'finance', 'role-open', { who: { name: 'Priya', role: 'Finance' } }),
  E('v1', 4, 'lead', 'review', { stage: 'verifying', label: 'final look' }),
], {});
ok(/class="box is-live"/.test(surf.html), 'surfaceHTML: live card while a lane is unfinished');
ok(/Team Work/.test(surf.html), 'surfaceHTML: live title is "Team Work"');
ok((surf.html.match(/class="lane"/g) || []).length === 3, 'surfaceHTML: one stacked lane per role (engineer/finance/lead), no tabs');
ok(!/data-role=|rtabs|rtab/.test(surf.html), 'surfaceHTML: the tab strip is gone');
ok(/lane-stat live/.test(surf.html), 'surfaceHTML: a live lane shows the Working pulse status');
ok(surf.html.indexOf('Re-stamping the commit author') >= 0, 'surfaceHTML: lane shows the real update TEXT, not a glyph stub');
ok(surf.html.indexOf('Ravi') >= 0 && surf.html.indexOf('💻') >= 0, 'surfaceHTML: teammate identity (name + icon) rendered verbatim');

// step drill-down: a running step is expanded (no collapsed), a done step with detail is collapsed
const stRun = L.stepHTML(E('x', 1, 'lead', 'step', { label: 'live', status: 'running', detail: 'd' }));
ok(/has-detail/.test(stRun) && !/collapsed/.test(stRun), 'stepHTML: running step with detail is auto-expanded');
const stDone = L.stepHTML(E('y', 2, 'lead', 'step', { label: 'done', status: 'ok', detail: 'd' }));
ok(/collapsed/.test(stDone), 'stepHTML: finished step with detail is collapsed (drill to open)');

// XSS-safe escaping in labels
ok(L.stepHTML(E('z', 1, 'lead', 'step', { label: '<img src=x onerror=1>' })).indexOf('<img') < 0, 'stepHTML: escapes HTML in labels (no injection)');

// Delivery transition — Team Work → Team Output. Delivered + default → COLLAPSED drawer (green,
// chevron, lanes hidden via CSS but still in the markup); user-expanded shows every ✓-Done lane.
const afterEvents = [
  E('r1', 1, 'engineer', 'role-open', { who: { name: 'Ravi' } }),
  E('s1', 2, 'engineer', 'step', { label: 'did the thing' }),
  E('v1', 3, 'lead', 'review', { stage: 'pass', label: 'passed' }),
  E('d1', 4, 'lead', 'role-done', { label: 'All done' }),
];
const foldedS = L.surfaceHTML(afterEvents, {}); // default → collapsed
eq(foldedS.anyLive, false, 'surfaceHTML: delivered run reports anyLive=false');
ok(/class="box done collapsed"/.test(foldedS.html), 'surfaceHTML: delivered defaults to COLLAPSED Team Work drawer (not green)');
ok(/box-chev/.test(foldedS.html) && /Team Work/.test(foldedS.html), 'collapsed: still "Team Work" header with a chevron');
ok(!/Team Output/.test(foldedS.html), 'no "Team Output" element anywhere (the Done card is the output)');

const openS = L.surfaceHTML(afterEvents, { folded: false }); // user expanded
ok(/class="box done"/.test(openS.html) && !/collapsed/.test(openS.html) && !/is-live/.test(openS.html), 'expanded delivered card is NOT live and NOT collapsed');
ok((openS.html.match(/lane-stat done/g) || []).length === 2 && !/lane-stat live/.test(openS.html), 'expanded: every lane shows ✓ Done (no live status)');
ok(openS.html.indexOf('did the thing') >= 0, 'expanded: the real per-role trail is shown');
ok(/Team Work/.test(openS.html) && !/Team Output/.test(openS.html), 'delivered box stays titled "Team Work", never "Team Output"');

// live run is always fully expanded regardless of folded flag
const liveS = L.surfaceHTML([E('r1', 1, 'engineer', 'role-open', { who: { name: 'Ravi' } }), E('s1', 2, 'engineer', 'step', { label: 'go' })], { folded: true });
eq(liveS.anyLive, true, 'surfaceHTML: live run reports anyLive=true');
ok(/is-live/.test(liveS.html) && !/collapsed/.test(liveS.html), 'live run ignores folded → always expanded');

// empty events -> empty html (fail-safe: nothing to mount)
eq(L.surfaceHTML([], {}).html, '', 'surfaceHTML: no events -> empty html (no mount)');

// ---- buildRuns: the box derived from REAL channel messages (client-side presentation layer) ----
const M = (id, seq, kind, from, text, extra) => Object.assign({ id: id, seq: seq, kind: kind, from: from, text: text, ts: 1000 + seq }, extra || {});
const convo = [
  M('f1', 1, 'chat', 'founder', 'Which accounts are at risk?'),
  M('u1', 2, 'update', 'lead', 'Scoped it: 11 active accounts.'),
  M('s1', 3, 'step', 'lead', 'Cleo (Content Researcher) picked this up — reading QBR notes', { meta: { who: { name: 'Cleo', role: 'Content Researcher', roleKey: 'content-researcher', icon: '📚' } } }),
  M('u2', 4, 'update', 'lead', 'Northwind and Meridian keep surfacing.', { meta: { subagent: true, who: { name: 'Cleo', role: 'Content Researcher', roleKey: 'content-researcher', icon: '📚' } } }),
  M('h1', 5, 'heartbeat', 'lead', 'Cross-checking the two.'),
  M('d1', 6, 'done', 'lead', 'Three accounts are at risk.', { meta: { completion: true } }),
];
const runs = L.buildRuns(convo, { lead: { name: 'Alex', role: 'Team lead', icon: '🧭' } });
eq(runs.length, 1, 'buildRuns: one run from the conversation');
eq(runs[0].delivered, true, 'buildRuns: run marked delivered (it ends in a Done card)');
eq(runs[0].doneId, 'd1', 'buildRuns: run anchors to the Done card id (box sits above it)');
ok(runs[0].ids.indexOf('f1') < 0 && runs[0].ids.indexOf('d1') < 0, 'buildRuns: founder msg + Done card are NOT in the box (stay in chat)');
eq(runs[0].ids.length, 4, 'buildRuns: all 4 team-progress lines go to the box (update/step/update/heartbeat)');
const rsurf = L.surfaceHTML(runs[0].events, { delivered: runs[0].delivered });
ok(rsurf.html.indexOf('Scoped it: 11 active accounts.') >= 0, 'box shows the lead\'s REAL words from the message');
ok(rsurf.html.indexOf('Northwind and Meridian keep surfacing.') >= 0 && rsurf.html.indexOf('Cleo') >= 0, 'box shows the subagent\'s REAL words under their own name');
ok(/class="box done collapsed"/.test(rsurf.html), 'delivered run → collapsed Team Work box');

// A LIVE run (no Done card) → one run, not delivered, box live/expanded.
const liveConvo = [M('f1', 1, 'chat', 'founder', 'go'), M('u1', 2, 'update', 'lead', 'on it'), M('u2', 3, 'update', 'lead', 'still going')];
const liveRuns = L.buildRuns(liveConvo, { lead: { name: 'Alex', role: 'Team lead' } });
eq(liveRuns.length, 1, 'buildRuns: live run (no Done card)');
eq(liveRuns[0].delivered, false, 'buildRuns: live run not delivered');
ok(/box is-live/.test(L.surfaceHTML(liveRuns[0].events, { delivered: false }).html), 'live run → expanded Team Work box');

// ---- PER-TURN segmentation (round-3 fix): each founder query is its own run; no merging, no float ----
const multiTurn = [
  M('q1', 1, 'chat', 'founder', 'turn 1 question'),
  M('t1a', 2, 'update', 'lead', 'turn 1 work a'),
  M('t1b', 3, 'update', 'lead', 'turn 1 work b'),
  M('d1', 4, 'done', 'lead', 'turn 1 delivered', { meta: { completion: true } }),
  M('q2', 5, 'chat', 'founder', 'turn 2 followup'),           // closes turn 1, starts turn 2
  M('t2a', 6, 'update', 'lead', 'turn 2 work (never delivered)'),
  M('q3', 7, 'chat', 'founder', 'turn 3 followup'),           // closes turn 2 (no done card), starts turn 3
  M('t3a', 8, 'update', 'lead', 'turn 3 work (live)'),
];
const mruns = L.buildRuns(multiTurn, { lead: { name: 'Alex', role: 'Team lead' } });
eq(mruns.length, 3, 'per-turn: THREE separate runs (no merging across founder queries)');
eq(mruns[0].delivered, true, 'turn 1 run is delivered (has its Done card)');
eq(mruns[0].doneId, 'd1', 'turn 1 box anchors above its own Done card');
eq(mruns[0].founderId, 'q1', 'turn 1 run remembers its founder query');
eq(mruns[0].live, false, 'turn 1 (past) is NOT live');
eq(mruns[1].delivered, false, 'turn 2 never delivered (superseded by turn 3)');
eq(mruns[1].founderId, 'q2', 'turn 2 box anchors to ITS OWN query (q2), not a later one');
eq(mruns[1].live, false, 'turn 2 (past, superseded) is collapsed — NOT live');
eq(mruns[2].founderId, 'q3', 'turn 3 box anchors to q3');
eq(mruns[2].live, true, 'ONLY the latest un-delivered turn (turn 3) is live/expanded');
eq(mruns[0].ids.indexOf('t2a'), -1, 'turn 1 run does NOT swallow turn 2 content');
eq(mruns[1].ids.join(','), 't2a', 'turn 2 run holds exactly its own progress');

// isTeamProgressMsg: founder/question/blocked/done/delivery/ask/superseded are NOT box progress.
ok(L.isTeamProgressMsg({ from: 'lead', kind: 'update', text: 'x' }), 'isTeamProgressMsg: a lead update IS progress');
ok(!L.isTeamProgressMsg({ from: 'founder', kind: 'chat', text: 'x' }), 'isTeamProgressMsg: a founder message is NOT');
ok(!L.isTeamProgressMsg({ from: 'lead', kind: 'done', text: 'x' }), 'isTeamProgressMsg: a Done card is NOT');
ok(!L.isTeamProgressMsg({ from: 'lead', kind: 'question', text: 'x' }), 'isTeamProgressMsg: a question is NOT');
ok(!L.isTeamProgressMsg({ from: 'lead', kind: 'update', text: 'x', meta: { superseded: true } }), 'isTeamProgressMsg: a superseded recap is NOT');
ok(!L.isTeamProgressMsg({ from: 'lead', kind: 'update', text: 'x', meta: { ask: true } }), 'isTeamProgressMsg: an ask aside is NOT');

console.log('\nactivity-ui-logic: ' + passed + ' assertions passed');
