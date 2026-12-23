'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
// Tiny matcher so the suite runs on plain Node.
const expect = (v) => ({
  toBe: (x) => assert.equal(v, x), toBeNull: () => assert.equal(v, null),
  toBeLessThan: (x) => assert.ok(v < x, `${v} < ${x}`),
  not: { toBeNull: () => assert.notEqual(v, null) },
});
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../lib/task-liveness');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'liveness-')); }
const DEAD_PID = 999999999; // above any real mac/linux pid → kill(0) ESRCH → not alive

test('heartbeat: fresh beat gives a small age; absent gives null', () => {
  const d = tmpDir();
  expect(L.heartbeatAgeMs(d)).toBeNull();            // no file yet
  expect(L.writeHeartbeat(d)).toBe(true);
  const age = L.heartbeatAgeMs(d);
  expect(age).not.toBeNull();
  expect(age).toBeLessThan(2000);
});

test('terminal record: done/failed round-trip; corrupt → null', () => {
  const d = tmpDir();
  expect(L.readTerminal(d)).toBeNull();              // absent
  expect(L.writeTerminal(d, { status: 'done', exitCode: 0 })).toBe(true);
  expect(L.readTerminal(d).status).toBe('done');
  expect(L.writeTerminal(d, { status: 'failed', exitCode: 7 })).toBe(true);
  expect(L.readTerminal(d).status).toBe('failed');
  expect(L.readTerminal(d).exitCode).toBe(7);
  fs.writeFileSync(path.join(d, L.TERMINAL_FILE), '{ not json');
  expect(L.readTerminal(d)).toBeNull();              // partial/corrupt never read as a verdict
});

test('pidAlive: self is alive, a bogus pid is dead', () => {
  expect(L.pidAlive(process.pid)).toBe(true);
  expect(L.pidAlive(DEAD_PID)).toBe(false);
  expect(L.pidAlive(0)).toBe(false);
  expect(L.pidAlive(null)).toBe(false);
});

test('assess: terminal record ALWAYS wins, even if the pid still lingers', () => {
  const d = tmpDir();
  L.writeHeartbeat(d);
  L.writeTerminal(d, { status: 'done', exitCode: 0 });
  const r = L.assess({ pid: process.pid, dir: d }); // pid alive but record says done
  expect(r.state).toBe('done');
  expect(r.reason).toBe('terminal-record');
});

test('assess: pid alive + fresh heartbeat → running (silence never kills)', () => {
  const d = tmpDir();
  L.writeHeartbeat(d);
  const r = L.assess({ pid: process.pid, dir: d, staleMs: 60000 });
  expect(r.state).toBe('running');
  expect(r.reason).toBe('heartbeat-fresh');
});

test('assess: pid alive + NO heartbeat → running (legacy-safe, never invents wedged)', () => {
  const d = tmpDir();
  const r = L.assess({ pid: process.pid, dir: d });
  expect(r.state).toBe('running');
  expect(r.reason).toBe('pid-alive-no-heartbeat');
});

test('assess: pid alive + STALE heartbeat → wedged (truly frozen)', () => {
  const d = tmpDir();
  L.writeHeartbeat(d);
  const old = new Date(Date.now() - 5000);
  fs.utimesSync(path.join(d, L.HEARTBEAT_FILE), old, old);
  const r = L.assess({ pid: process.pid, dir: d, staleMs: 1000 });
  expect(r.state).toBe('wedged');
  expect(r.reason).toBe('heartbeat-stale');
});

test('assess: pid dead + no terminal → crashed (resume)', () => {
  const d = tmpDir();
  L.writeHeartbeat(d);
  const r = L.assess({ pid: DEAD_PID, dir: d });
  expect(r.state).toBe('crashed');
});

test('assess: no pid, no signals → unknown (defer to existing logic)', () => {
  const d = tmpDir();
  const r = L.assess({ pid: null, dir: d });
  expect(r.state).toBe('unknown');
});

test('RESTART RECONSTRUCTION: a fresh assess() rebuilds truth purely from disk', () => {
  // Simulate: worker ran in dir d, wrote a heartbeat, then finished (terminal). The old
  // supervisor "died". A brand-new supervisor process calls assess() with only (pid, dir)
  // from the persisted task record — it must recover the finished state from disk alone.
  const d = tmpDir();
  L.writeHeartbeat(d);
  L.writeTerminal(d, { status: 'done', exitCode: 0, at: Date.now() });
  const fresh = L.assess({ pid: DEAD_PID, dir: d }); // pid long gone after "restart"
  expect(fresh.state).toBe('done'); // collected, not re-run, not lost

  // And a worker that CRASHED mid-run (heartbeat but no terminal, pid gone) is recovered as crashed.
  const d2 = tmpDir();
  L.writeHeartbeat(d2);
  const fresh2 = L.assess({ pid: DEAD_PID, dir: d2 });
  expect(fresh2.state).toBe('crashed'); // → existing resume path picks it up
});
