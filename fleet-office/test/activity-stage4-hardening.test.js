'use strict';
/*
 * ACTIVITY STAGE 4 — reviewer hardening items (both folded in here).
 *
 * #1 FLAG-OFF ZERO-I/O: recordActivity must do NOTHING but the flag check when FO_ACTIVITY is off
 *    — in particular it must NOT invoke the payload thunk, so activeTaskId() -> loadTasks() ->
 *    fs.readFileSync never runs. Proven by a thunk spy (off: never called; on: called once) AND by
 *    monkeypatching fs.readFileSync to count reads during a flag-off recordActivity.
 *
 * #2 GLUE-LEVEL PARITY (real wiring, not pure cores): the recordActivity inserts live in server
 *    glue. This drives the REAL (LLM-free) logSpecialistJoin, and exercises the REAL
 *    recordActivity + channelStore.append + activityStore in the EXACT payloads/order the gate +
 *    finish inserts use, asserting (a) the channel message log is byte-identical flag-on vs off,
 *    and (b) <sid>.activity.jsonl receives the expected events only when on.
 *    (The gate's LLM-driven decision core is already covered by the gate suites; this locks the
 *    glue's record inserts as additive + zero-decision-change.)
 *
 * Isolated via FO_APP_DIR so all tasks/channels/activity live in a throwaway dir.
 *
 * Run:  FO_APP_DIR=$(mktemp -d) bun test/activity-stage4-hardening.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

if (!process.env.FO_APP_DIR) process.env.FO_APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-s4h-'));

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); console.log('  ✓ ' + m); passed++; };
const eq = (a, b, m) => { assert.strictEqual(a, b, m + ' (got ' + JSON.stringify(a) + ')'); console.log('  ✓ ' + m); passed++; };

const srv = require('../server.js');
const channelStore = require('../lib/channelstore');
const activityStore = require('../lib/activitystore');
const OFFICE = 'office';

// Normalize a message/event for structural comparison (drop the per-write-random id + wall-clock ts).
const norm = (arr) => JSON.stringify(arr.map((m) => { const c = Object.assign({}, m); delete c.id; delete c.ts; return c; }));
// recordActivity is fire-and-forget (not awaited by the glue) → let the async append flush before reading.
const flush = () => new Promise((r) => setTimeout(r, 80));

(async () => {
  // ================= #1 flag-off zero-I/O =================
  let thunkCalls = 0;
  const thunk = () => { thunkCalls++; return { type: 'step', label: 'x', taskId: 't' }; };

  delete process.env.FO_ACTIVITY;
  srv.recordActivity('sid-off', thunk);
  eq(thunkCalls, 0, 'flag OFF: recordActivity does NOT invoke the payload thunk (no activeTaskId/loadTasks/fs read)');

  // Prove no fs read at all during a flag-off recordActivity by counting readFileSync calls.
  const realRead = fs.readFileSync; let reads = 0;
  fs.readFileSync = function (...a) { reads++; return realRead.apply(fs, a); };
  try { srv.recordActivity('sid-off', () => ({ type: 'step', label: 'y', taskId: srv.__notexist })); } finally { fs.readFileSync = realRead; }
  eq(reads, 0, 'flag OFF: recordActivity triggers ZERO fs.readFileSync');

  process.env.FO_ACTIVITY = '1';
  srv.recordActivity('sid-on', thunk);
  eq(thunkCalls, 1, 'flag ON: recordActivity invokes the thunk exactly once');
  delete process.env.FO_ACTIVITY;

  // ================= #2a REAL glue: logSpecialistJoin =================
  const who = { name: 'Priya', role: 'Finance', icon: '📊' };
  // flag OFF -> join ledger line, NO activity
  const sidOff = 'join-off-' + Date.now();
  delete process.env.FO_ACTIVITY;
  await srv.logSpecialistJoin(sidOff, 'finance', who, 'agOff');
  const ledgerOff = (await channelStore.list(OFFICE, { limit: 500 })).filter((m) => m.meta && m.meta.event === 'join' && m.meta.sessionId === sidOff);
  eq(ledgerOff.length, 1, 'join (flag off): exactly one ledger join line');
  eq(activityStore.has(sidOff), false, 'join (flag off): NO <sid>.activity.jsonl created');

  // flag ON -> same ledger line shape + a role-open activity event
  const sidOn = 'join-on-' + Date.now();
  process.env.FO_ACTIVITY = '1';
  await srv.logSpecialistJoin(sidOn, 'finance', who, 'agOn');
  await flush();
  const ledgerOn = (await channelStore.list(OFFICE, { limit: 500 })).filter((m) => m.meta && m.meta.event === 'join' && m.meta.sessionId === sidOn);
  eq(ledgerOn.length, 1, 'join (flag on): exactly one ledger join line');
  // The join line can only legitimately differ by sid (seq in the shared ledger + the sid-derived
  // cabin name in the text) — both flag-INDEPENDENT. Assert the recording-invariant parts match, i.e.
  // the flag added NOTHING to the line: same kind/from/meta + identical text suffix.
  const a = ledgerOff[0], b = ledgerOn[0];
  eq(b.kind, a.kind, 'join line: same kind flag-on vs off');
  eq(b.from, a.from, 'join line: same from');
  eq(JSON.stringify({ event: b.meta.event, role: b.meta.role }), JSON.stringify({ event: a.meta.event, role: a.meta.role }), 'join line: same event/role meta');
  const suffix = (t) => String(t).replace(/^[\s\S]*?brought in/, 'brought in');
  eq(suffix(b.text), suffix(a.text), 'join line: identical "brought in …" text (recording adds nothing)');
  const act = await activityStore.list(sidOn, { limit: 50 });
  ok(act.some((e) => e.type === 'role-open' && e.who && e.who.name === 'Priya'), 'join (flag on): role-open activity recorded with Priya verbatim');
  delete process.env.FO_ACTIVITY;

  // ================= #2b gate + finish inserts: REAL record+append wiring =================
  // Replays the EXACT append+record sequence of runDeliveryGate (verifying/reworking/verdict) and
  // announceDelivery (finish) through the REAL singletons, flag off vs on.
  const lead = { name: 'Alex', role: 'Team lead', icon: '🧭' };
  async function glueSeq(sid) {
    await channelStore.append(sid, { kind: 'update', from: 'office', taskId: 't', text: '🔎 Giving it a final look before I hand it over…', meta: { gate: 'verifying' } });
    srv.recordActivity(sid, () => ({ taskId: 't', role: 'lead', who: lead, type: 'review', stage: 'verifying', label: 'final look' }));
    await channelStore.append(sid, { kind: 'update', from: 'office', taskId: 't', text: '↩ The quality check found an issue — the team is fixing it…', meta: { gate: 'reworking', loop: 1 } });
    srv.recordActivity(sid, () => ({ taskId: 't', role: 'lead', who: lead, type: 'review', stage: 'reworking', label: 'fixing', meta: { loop: 1 } }));
    await channelStore.append(sid, { kind: 'done', from: 'lead', taskId: 't', text: 'All done — deploy fixed.', files: [], links: [], meta: { completion: true } });
    srv.recordActivity(sid, function () { const type = srv.finishActivityEvent('done-note'); return type ? { taskId: 't', role: 'lead', who: lead, type, label: 'All done — deploy fixed.' } : null; });
  }

  const sidGoff = 'glue-off-' + Date.now();
  delete process.env.FO_ACTIVITY;
  await glueSeq(sidGoff);
  const msgsOff = await channelStore.list(sidGoff, { limit: 50 });
  eq(activityStore.has(sidGoff), false, 'gate/finish (flag off): NO activity.jsonl');

  const sidGon = 'glue-on-' + Date.now();
  process.env.FO_ACTIVITY = '1';
  await glueSeq(sidGon);
  await flush();
  const msgsOn = await channelStore.list(sidGon, { limit: 50 });
  delete process.env.FO_ACTIVITY;

  eq(norm(msgsOn), norm(msgsOff), 'gate/finish: channel message log BYTE-IDENTICAL flag-on vs off');
  const gact = await activityStore.list(sidGon, { limit: 50 });
  const stages = gact.filter((e) => e.type === 'review').map((e) => e.stage).sort();
  eq(JSON.stringify(stages), JSON.stringify(['reworking', 'verifying']), 'gate (flag on): review verifying + reworking recorded');
  ok(gact.some((e) => e.type === 'role-done'), 'finish (flag on): role-done recorded');

  // cleanup activity/message artifacts for the test sids (best-effort; all under FO_APP_DIR anyway)
  for (const s of [sidOn, sidGon, sidGoff]) { try { await activityStore.remove(s); } catch { /* */ } }

  console.log('\nactivity-stage4-hardening: ' + passed + ' assertions passed');
  process.exit(0); // server singletons may hold timers; exit explicitly
})().catch((e) => { console.error('FAILED:', (e && e.stack) || e); process.exit(1); });
