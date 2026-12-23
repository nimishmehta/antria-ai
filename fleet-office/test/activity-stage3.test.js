'use strict';
/*
 * ACTIVITY STAGE 3 — read path: GET /api/activity + SSE 'activity' seq.
 *
 * Proves:
 *   A) SSE PAYLOAD carries seq + is FLAG-GATED: activityStore.record (via injected broadcast)
 *      fires broadcast('activity', { sessionId, seq }) when FO_ACTIVITY=1, and fires NOTHING
 *      when the flag is off (no partial SSE before Stage 5).
 *   B) GET /api/activity, flag OFF  -> { enabled:false, events:[], latestSeq:0 }.
 *   C) GET /api/activity, flag ON   -> correct recorded events + latestSeq.
 *   D) DELTA: ?after=<seq> returns only events newer than the cursor.
 *   E) TASK ISOLATION: ?taskId=t1 returns only t1's events; latestSeq stays GLOBAL.
 *
 * B–E boot a real child server (require.main guard means `require` alone never listens), seed a
 * fixture <sid>.activity.jsonl (the store reads it), and curl the endpoint.
 *
 * Run:  bun test/activity-stage3.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

let passed = 0;
const ok = (c, m) => { assert.ok(c, m); console.log('  ✓ ' + m); passed++; };
const eq = (a, b, m) => { assert.strictEqual(a, b, m + ' (got ' + JSON.stringify(a) + ')'); console.log('  ✓ ' + m); passed++; };

const store = require('../lib/activitystore');
const SID = 'test-stage3-' + Date.now();
const jsonl = path.join(store.CHANNELS_DIR, SID + '.activity.jsonl');
const SRV = path.join(__dirname, '..', 'server.js');

function freePort() { return 4600 + Math.floor(Math.random() * 300); }
async function waitHealth(port, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch('http://127.0.0.1:' + port + '/api/health'); if (r.ok) return true; } catch { /* */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}
function bootServer(port, flagOn) {
  const env = Object.assign({}, process.env, { PORT: String(port) });
  if (flagOn) env.FO_ACTIVITY = '1'; else delete env.FO_ACTIVITY;
  return spawn(process.execPath, [SRV], { env, stdio: 'ignore' });
}

(async () => {
  // ---- A) SSE payload carries seq + flag-gated (unit, broadcast spy) -------------------
  const spy = [];
  store.init({ broadcast: (type, extra) => spy.push({ type, extra }) });
  try { fs.unlinkSync(jsonl); } catch { /* */ }

  delete process.env.FO_ACTIVITY;
  await store.record(SID, { type: 'step', role: 'engineer', label: 'nope' });
  eq(spy.length, 0, 'flag OFF: record fires NO broadcast (no partial SSE)');

  process.env.FO_ACTIVITY = '1';
  const r1 = await store.record(SID, { taskId: 't1', role: 'engineer', type: 'step', label: 'first' });
  ok(spy.length === 1 && spy[0].type === 'activity', "flag ON: record fires broadcast('activity', …)");
  eq(spy[0].extra.sessionId, SID, 'SSE payload carries sessionId');
  eq(spy[0].extra.seq, r1.seq, 'SSE payload carries the event seq (delta cursor)');

  // seed more fixture events for the HTTP phase (t1 x3, t2 x1)
  await store.record(SID, { taskId: 't1', role: 'engineer', type: 'insight', label: 'second' });
  await store.record(SID, { taskId: 't1', role: 'lead', type: 'review', stage: 'pass', label: 'third' });
  await store.record(SID, { taskId: 't2', role: 'finance', type: 'step', label: 'fourth' });
  const total = await store.count(SID);
  eq(total, 4, 'fixture has 4 events persisted on disk');
  const globalLatest = await store.latestSeq(SID);
  delete process.env.FO_ACTIVITY; // leave process clean; child servers carry their own env

  // ---- B) HTTP, flag OFF -> [] ---------------------------------------------------------
  const pOff = freePort();
  const sOff = bootServer(pOff, false);
  try {
    ok(await waitHealth(pOff, 15000), 'flag-off server booted');
    const j = await (await fetch('http://127.0.0.1:' + pOff + '/api/activity?sessionId=' + SID)).json();
    eq(j.enabled, false, 'flag OFF: enabled=false');
    eq(j.events.length, 0, 'flag OFF: events=[] (nothing partial reaches UI)');
    eq(j.latestSeq, 0, 'flag OFF: latestSeq=0');
  } finally { sOff.kill(); }

  // ---- C/D/E) HTTP, flag ON ------------------------------------------------------------
  const pOn = freePort() + 1;
  const sOn = bootServer(pOn, true);
  try {
    ok(await waitHealth(pOn, 15000), 'flag-on server booted');
    const base = 'http://127.0.0.1:' + pOn + '/api/activity?sessionId=' + SID;

    const all = await (await fetch(base)).json();
    eq(all.enabled, true, 'flag ON: enabled=true');
    eq(all.events.length, 4, 'flag ON: returns all 4 recorded events');
    eq(all.latestSeq, globalLatest, 'flag ON: latestSeq = global latest');
    eq(all.events[0].label, 'first', 'events in seq order (oldest first)');

    const delta = await (await fetch(base + '&after=2')).json();
    ok(delta.events.every((e) => e.seq > 2), 'DELTA: after=2 returns only seq>2');
    eq(delta.events.length, 2, 'DELTA: exactly the 2 newer events');

    const t1 = await (await fetch(base + '&taskId=t1')).json();
    eq(t1.events.length, 3, 'TASK ISOLATION: taskId=t1 -> 3 events');
    ok(t1.events.every((e) => e.taskId === 't1'), 'TASK ISOLATION: only t1 events');
    eq(t1.latestSeq, globalLatest, 'latestSeq stays GLOBAL even when filtered by task');

    const t1delta = await (await fetch(base + '&taskId=t1&after=1')).json();
    ok(t1delta.events.every((e) => e.taskId === 't1' && e.seq > 1), 'DELTA+TASK: t1 events newer than cursor only');
  } finally { sOn.kill(); }

  // cleanup
  try { fs.unlinkSync(jsonl); } catch { /* */ }
  delete process.env.FO_ACTIVITY;
  console.log('\nactivity-stage3: ' + passed + ' assertions passed');
})().catch((e) => { console.error('FAILED:', (e && e.stack) || e); try { fs.unlinkSync(jsonl); } catch {} process.exit(1); });
