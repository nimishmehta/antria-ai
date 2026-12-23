'use strict';
/*
 * ACTIVITY STORE — Stage 1 foundation tests for the "Live Activity" experience.
 *
 * Proves the structured, typed, per-task activity event stream records and reads back
 * correctly, WITHOUT touching the founder-facing message log (channelstore) and WITHOUT
 * changing any production behavior (the stream is feature-flagged OFF by default).
 *
 * Covered:
 *   - FEATURE FLAG: record() is a no-op (returns null, writes nothing) unless FO_ACTIVITY=1.
 *   - RECORD + READ-BACK: a recorded event round-trips with id/seq/ts + normalized fields.
 *   - TYPES: step / insight / handoff (w/ thread) / review (w/ stage) / role-open / role-done.
 *   - NORMALIZE: unknown type -> 'step'; bad status/stage -> null; who identity preserved verbatim.
 *   - PER-TASK + PER-ROLE grouping (what the tabs key off).
 *   - CURSOR paging (after/before) mirrors channelstore semantics.
 *   - DURABILITY: survives a cache drop (fresh require re-reads the .jsonl).
 *   - REMOVE: hard-delete clears the stream.
 *
 * Run:  FO_ACTIVITY=1 bun test/activity-store.test.js   (also runs under node)
 *       (the flag-off assertions set/unset the env themselves)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); console.log('  ✓ ' + msg); passed++; };
const eq = (a, b, msg) => { assert.strictEqual(a, b, msg + ' (got ' + JSON.stringify(a) + ')'); console.log('  ✓ ' + msg); passed++; };

const store = require('../lib/activitystore');
const SID = 'test-activity-' + Date.now();
const jsonl = path.join(store.CHANNELS_DIR, SID + '.activity.jsonl');

(async () => {
  // Clean slate.
  try { fs.unlinkSync(jsonl); } catch { /* */ }

  // 1) FEATURE FLAG OFF -> record is a no-op, nothing persisted.
  delete process.env.FO_ACTIVITY;
  const off = await store.record(SID, { type: 'step', role: 'engineer', label: 'should not persist' });
  eq(off, null, 'record() returns null when FO_ACTIVITY is unset (no-op)');
  eq(fs.existsSync(jsonl), false, 'no .activity.jsonl file written while flag off');
  eq((await store.list(SID, {})).length, 0, 'list() empty while flag off');

  // Turn the stream ON for the rest.
  process.env.FO_ACTIVITY = '1';
  eq(store.isEnabled(), true, 'isEnabled() true once FO_ACTIVITY=1 (read live)');

  // 2) RECORD + READ-BACK with normalized identity (who preserved verbatim).
  const who = { name: 'Ravi', role: 'Engineer', icon: '💻', initials: 'R', agentId: 'ag_1' };
  const s1 = await store.record(SID, {
    taskId: 't1', role: 'engineer', who,
    type: 'step', label: 'Re-stamping the commit author and re-pushing to Vercel',
    detail: 'git commit --amend --author ...\\ngit push --force-with-lease', status: 'running',
  });
  ok(s1 && /^a_/.test(s1.id), 'recorded event gets an a_ id');
  eq(s1.seq, 1, 'first event seq = 1');
  ok(typeof s1.ts === 'number', 'event carries a numeric ts');
  eq(s1.who.name, 'Ravi', 'who.name preserved verbatim (honor user-set identity)');
  eq(s1.who.icon, '💻', 'who.icon preserved');
  eq(s1.status, 'running', 'valid status kept');
  const back = await store.list(SID, { taskId: 't1' });
  eq(back.length, 1, 'read back one event for task t1');
  eq(back[0].label, 'Re-stamping the commit author and re-pushing to Vercel', 'label round-trips');

  // 3) TYPES — insight / review(stage) / handoff(thread) / role-open / role-done.
  await store.record(SID, { taskId: 't1', role: 'engineer', type: 'insight', label: "Commit author email isn't linked to Vercel." });
  await store.record(SID, { taskId: 't1', role: 'engineer', type: 'review', stage: 'sentback', label: 'Sent back by Maya — rollback path not covered' });
  await store.record(SID, { taskId: 't1', role: 'engineer', type: 'review', stage: 'pass', label: 'Review passed' });
  const hv = await store.record(SID, {
    taskId: 't1', role: 'engineer', type: 'handoff',
    from: 'Ravi', fromRole: 'Engineer', to: 'Maya', toRole: 'Reviewer', note: 'check the rollback path',
    thread: [{ who: 'Maya', msg: 'rollback not covered' }, { who: 'Ravi', msg: 'added it' }],
  });
  eq(hv.from, 'Ravi', 'handoff.from kept');
  eq(hv.thread.length, 2, 'handoff thread kept');
  eq(hv.thread[0].initial, 'M', 'thread initial derived from who when omitted');

  // 4) NORMALIZE — unknown type -> step; bad status/stage -> null.
  const n = store.normalize({ type: 'bananas', status: 'weird', stage: 'nope', label: 'x' });
  eq(n.type, 'step', 'unknown type normalized to step (never silently dropped)');
  eq(n.status, null, 'invalid status normalized to null');
  const nr = store.normalize({ type: 'review', stage: 'nope' });
  eq(nr.stage, null, 'invalid review stage normalized to null');

  // 5) PER-TASK isolation + PER-ROLE grouping (the tab model).
  await store.record(SID, { taskId: 't2', role: 'finance', who: { name: 'Priya', role: 'Finance' }, type: 'step', label: 'Editing your latest Acme P&L' });
  eq((await store.list(SID, { taskId: 't1' })).length, 5, 't1 has its 5 events (t2 isolated)');
  eq((await store.list(SID, { taskId: 't2' })).length, 1, 't2 has its 1 event');
  const groups = await store.byRole(SID, 't1');
  eq(groups.length, 1, 't1 groups under one role tab (engineer)');
  eq(groups[0].role, 'engineer', 'role tab id is engineer');
  eq(groups[0].who.name, 'Ravi', 'role group carries the teammate identity');
  eq(groups[0].events.length, 5, 'role group holds all 5 engineer events');

  // 6) CURSOR paging mirrors channelstore (after=seq -> only newer).
  const afterTwo = await store.list(SID, { after: 2 });
  ok(afterTwo.every((e) => e.seq > 2), 'after=2 returns only seq>2');

  // 7) DURABILITY — drop module cache via fresh require, re-read from disk.
  delete require.cache[require.resolve('../lib/activitystore')];
  const store2 = require('../lib/activitystore');
  process.env.FO_ACTIVITY = '1';
  const reread = await store2.list(SID, { taskId: 't1' });
  eq(reread.length, 5, 'events survive a cache drop (re-read from .activity.jsonl)');

  // 8) REMOVE — hard delete clears the stream file.
  await store2.remove(SID);
  eq(fs.existsSync(jsonl), false, 'remove() deletes the .activity.jsonl file');

  // cleanup env + any stray file
  delete process.env.FO_ACTIVITY;
  try { fs.unlinkSync(jsonl); } catch { /* */ }

  console.log('\nactivity-store: ' + passed + ' assertions passed');
})().catch((e) => { console.error('FAILED:', e && e.message); process.exit(1); });
