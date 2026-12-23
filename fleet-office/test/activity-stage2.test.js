'use strict';
/*
 * ACTIVITY STAGE 2 — recording from existing signals + decision-parity proof.
 *
 * Proves:
 *   A) finishActivityEvent faithfully maps an ALREADY-DECIDED announceDelivery card kind to an
 *      activity type (terminal -> role-done, open-yield -> step, aside/unknown -> null) and is a
 *      PURE function of `kind` (so it can never alter the Done/card decision).
 *   B) DECISION PARITY: the card/status decision helpers (deliveryCardKind, declaresTerminalFinish,
 *      founderStatus, verifyingActive) return byte-identical outputs with FO_ACTIVITY on vs off —
 *      i.e. turning the activity stream on changes NO founder-visible decision.
 *   C) RECORDING FAITHFULNESS: every Stage-2 signal payload (fan-out role-open; gate review
 *      verifying / reworking / pass / amber; finish role-done / step) records with its type + stage
 *      intact (never nulled by normalize) and groups into the right role lane.
 *
 * Run:  bun test/activity-stage2.test.js   (also runs under node)
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); console.log('  ✓ ' + m); passed++; };
const eq = (a, b, m) => { assert.strictEqual(a, b, m + ' (got ' + JSON.stringify(a) + ')'); console.log('  ✓ ' + m); passed++; };

const srv = require('../server.js');
const store = require('../lib/activitystore');

(async () => {
  // ---- A) finishActivityEvent mapping + purity -----------------------------------------
  eq(srv.finishActivityEvent('handback'), 'role-done', 'handback -> role-done');
  eq(srv.finishActivityEvent('done-files'), 'role-done', 'done-files -> role-done');
  eq(srv.finishActivityEvent('done-note'), 'role-done', 'done-note -> role-done');
  eq(srv.finishActivityEvent('open-yield'), 'step', 'open-yield -> step (non-terminal progress)');
  eq(srv.finishActivityEvent('aside'), null, 'aside -> null (nothing recorded)');
  eq(srv.finishActivityEvent('whatever'), null, 'unknown kind -> null');
  // purity: same input, same output, no env dependence
  process.env.FO_ACTIVITY = '1';
  const onMap = srv.finishActivityEvent('done-files');
  delete process.env.FO_ACTIVITY;
  const offMap = srv.finishActivityEvent('done-files');
  eq(onMap, offMap, 'finishActivityEvent is independent of the flag');

  // ---- B) DECISION PARITY (flag on vs off) ---------------------------------------------
  const cardCases = [
    { handed: true,  hasDeliverable: false, declaredFinish: false, hasRecap: true,  isChat: false },
    { handed: false, hasDeliverable: true,  declaredFinish: false, hasRecap: true,  isChat: false },
    { handed: false, hasDeliverable: false, declaredFinish: true,  hasRecap: true,  isChat: false },
    { handed: false, hasDeliverable: false, declaredFinish: false, hasRecap: true,  isChat: false },
    { handed: false, hasDeliverable: false, declaredFinish: false, hasRecap: false, isChat: false },
    { handed: false, hasDeliverable: false, declaredFinish: false, hasRecap: true,  isChat: true  },
  ];
  const sentinelCases = [null, { none: true }, { list: ['a.xlsx'] }, { list: [] }, {}];
  const statusCases = ['verifying', 'busy', 'waiting', 'review', 'failed', 'done', 'idle'];
  const now = 1_700_000_000_000;
  const gateCases = [
    { verifying: true, verifyingAt: now }, { verifying: false, verifyingAt: now }, {}, null,
    { verifying: true, verifyingAt: now - (srv.GATE_VERIFY_TTL_MS + 1) },
  ];
  const snapshot = () => ({
    card: cardCases.map((c) => srv.deliveryCardKind(c)),
    fin: sentinelCases.map((s) => srv.declaresTerminalFinish(s)),
    status: statusCases.map((s) => srv.founderStatus(s)),
    gate: gateCases.map((g) => srv.verifyingActive(g, now)),
  });
  process.env.FO_ACTIVITY = '1';
  const withOn = JSON.stringify(snapshot());
  delete process.env.FO_ACTIVITY;
  const withOff = JSON.stringify(snapshot());
  eq(withOn, withOff, 'deliveryCardKind/declaresTerminalFinish/founderStatus/verifyingActive IDENTICAL flag-on vs flag-off');

  // ---- C) RECORDING FAITHFULNESS (the exact Stage-2 payload shapes) ---------------------
  process.env.FO_ACTIVITY = '1';
  const SID = 'test-stage2-' + Date.now();
  const jsonl = path.join(store.CHANNELS_DIR, SID + '.activity.jsonl');
  try { fs.unlinkSync(jsonl); } catch { /* */ }
  const lead = { name: 'Alex', role: 'Team lead', icon: '🧭', initials: 'A' };

  // fan-out join (logSpecialistJoin insertion)
  await store.record(SID, { taskId: 't1', role: 'finance', who: { name: 'Priya', role: 'Finance', icon: '📊', agentId: 'ag9' }, type: 'role-open', label: 'Priya (Finance) picked this up' });
  // gate review stages (runDeliveryGate insertions) — the new gate terms must NOT be nulled
  const v = await store.record(SID, { taskId: 't1', role: 'lead', who: lead, type: 'review', stage: 'verifying', label: 'Giving it a final look…' });
  const rw = await store.record(SID, { taskId: 't1', role: 'lead', who: lead, type: 'review', stage: 'reworking', label: 'Fixing an issue', meta: { loop: 1 } });
  const ps = await store.record(SID, { taskId: 't1', role: 'lead', who: lead, type: 'review', stage: 'pass', label: 'Review passed', meta: { verdict: 'verified', loops: 1 } });
  const am = await store.record(SID, { taskId: 't2', role: 'lead', who: lead, type: 'review', stage: 'amber', label: 'One thing to flag', meta: { verdict: 'amber' } });
  // finish (announceDelivery insertion)
  const rd = await store.record(SID, { taskId: 't1', role: 'lead', who: lead, type: 'role-done', label: 'All done — deploy fixed.' });
  const st = await store.record(SID, { taskId: 't2', role: 'lead', who: lead, type: 'step', label: 'Pushed — now watching the build.' });

  eq(v.stage, 'verifying', "gate 'verifying' stage preserved (not nulled)");
  eq(rw.stage, 'reworking', "gate 'reworking' stage preserved");
  eq(ps.stage, 'pass', "verdict 'pass' stage preserved");
  eq(am.stage, 'amber', "verdict 'amber' stage preserved");
  eq(rw.meta.loop, 1, 'rework loop number carried in meta');
  eq(rd.type, 'role-done', 'finish role-done recorded');
  eq(st.type, 'step', 'non-terminal yield recorded as step');

  const t1 = await store.byRole(SID, 't1');
  eq(t1.length, 2, 't1 has two role lanes (finance + lead)');
  const finance = t1.find((g) => g.role === 'finance');
  const leadLane = t1.find((g) => g.role === 'lead');
  eq(finance.who.name, 'Priya', 'finance lane carries Priya verbatim');
  eq(leadLane.who.name, 'Alex', 'lead lane carries lead identity verbatim');
  eq(leadLane.events.length, 4, 'lead lane holds verifying+reworking+pass+role-done');

  // cleanup
  await store.remove(SID);
  delete process.env.FO_ACTIVITY;
  try { fs.unlinkSync(jsonl); } catch { /* */ }

  console.log('\nactivity-stage2: ' + passed + ' assertions passed');
})().catch((e) => { console.error('FAILED:', e && e.stack || e); process.exit(1); });
