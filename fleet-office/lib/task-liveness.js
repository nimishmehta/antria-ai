'use strict';
/*
 * Durable task-liveness: CONCRETE, disk-backed signals so long-running workers never get
 * lost — the foundation for crash-proof completion that survives an app/supervisor restart.
 *
 * WHY: the old watchdog INFERRED liveness/done-ness from output chatter and process death,
 * which is fragile (false-done, false-dead, lost-on-restart, and the image watchdog killing a
 * silent-but-working job). This module replaces inference with three POSITIVE facts written to
 * disk, so a FRESH supervisor after a restart reconstructs the truth purely by reading files:
 *
 *   1. HEARTBEAT  — a worker bumps <dir>/.heartbeat mtime every few seconds while alive.
 *                   Fresh heartbeat PROTECTS a silent worker from any premature kill/resume.
 *   2. TERMINAL   — on finish the worker ATOMICALLY writes <dir>/.terminal.json
 *                   { status:'done'|'failed', exitCode, at }. "Done" is a WRITTEN FACT we READ,
 *                   never sniffed from output.
 *   3. PID        — real OS liveness (kill -0, + best-effort zombie detection).
 *
 * ADDITIVE BY DESIGN: this module is pure and imports nothing of the app. It is advisory — the
 * supervisor LAYERS it onto its existing safeguards and, on any ambiguity, defers to the old
 * behavior. When a worker emits NO heartbeat (legacy path), assess() never invents a "wedged"
 * verdict — it returns 'running'/'unknown' so existing logic stays in charge. It can only make
 * the supervisor MORE sure, never less safe.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const HEARTBEAT_FILE = '.heartbeat';
const TERMINAL_FILE = '.terminal.json';
// A worker's heartbeat older than this (and pid dead, or pid alive) is treated as stale. Aligns
// with the supervisor's own 20-min "don't murder a silent worker" stall philosophy — generous on
// purpose: a legitimate notarization/build/image job can be silent for many minutes.
const DEFAULT_STALE_MS = 20 * 60 * 1000;

function hbPath(dir) { return path.join(dir, HEARTBEAT_FILE); }
function termPath(dir) { return path.join(dir, TERMINAL_FILE); }

// ---- Heartbeat --------------------------------------------------------------
// Bump the heartbeat mtime. Cheap, atomic enough (a single truncating write). Call every ~5–10s
// from a live worker. Never throws — a heartbeat failure must not crash the worker.
function writeHeartbeat(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const p = hbPath(dir);
    const now = new Date();
    try { fs.utimesSync(p, now, now); }
    catch { fs.writeFileSync(p, String(now.getTime())); } // first beat: create it
    return true;
  } catch { return false; }
}
// Heartbeat age in ms (now - mtime), or null if there is no heartbeat file (legacy / not emitting).
function heartbeatAgeMs(dir, now = Date.now()) {
  try { return now - fs.statSync(hbPath(dir)).mtimeMs; } catch { return null; }
}

// ---- Terminal record (explicit, atomic "done/failed") -----------------------
// Write the terminal record atomically (temp + rename) so a half-written file is never read as
// a verdict. status must be 'done' or 'failed'. Never throws.
function writeTerminal(dir, { status, exitCode = null, detail = null, at = Date.now() } = {}) {
  const st = status === 'done' ? 'done' : 'failed';
  try {
    fs.mkdirSync(dir, { recursive: true });
    const rec = { status: st, exitCode, detail, at };
    const tmp = termPath(dir) + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(rec));
    fs.renameSync(tmp, termPath(dir)); // atomic on the same filesystem
    return true;
  } catch { return false; }
}
// Read the terminal record → { status, exitCode, ... } or null if absent / unreadable / partial.
function readTerminal(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(termPath(dir), 'utf8'));
    if (j && (j.status === 'done' || j.status === 'failed')) return j;
    return null;
  } catch { return null; }
}

// ---- PID liveness -----------------------------------------------------------
// Is this pid a live, non-zombie process? kill(pid,0): ESRCH → gone; EPERM → exists (not ours).
// Zombies answer kill(0) truthfully as "exists", so we additionally check ps STAT for a Z/defunct
// state (best-effort; if ps is unavailable we treat a kill(0)-positive pid as alive).
function pidAlive(pid) {
  const n = Number(pid);
  if (!n || n <= 0) return false;
  try { process.kill(n, 0); } catch (e) { if (e && e.code === 'ESRCH') return false; /* EPERM = alive */ }
  try {
    const stat = String(execFileSync('ps', ['-o', 'stat=', '-p', String(n)], { encoding: 'utf8', timeout: 4000 })).trim();
    if (!stat) return false;          // ps knows nothing → gone
    if (/^[ZX]/i.test(stat)) return false; // zombie/defunct → not really alive
  } catch { /* ps missing/failed → fall back to the kill(0) result (alive) */ }
  return true;
}

// ---- The decision matrix (advisory) -----------------------------------------
// assess({ pid, dir, now?, staleMs? }) → { state, reason, terminal?, alive, heartbeatAgeMs }
// state ∈
//   'done'     — terminal record says done            (authoritative finish; collect it)
//   'failed'   — terminal record says failed          (authoritative finish; surface failure)
//   'running'  — pid alive, heartbeat fresh OR absent  (LEAVE IT ALONE — silence ≠ death)
//   'wedged'   — pid alive but heartbeat EXISTS and is stale  (truly frozen → existing stall path)
//   'crashed'  — pid dead, no terminal record          (died mid-work → resume via existing backoff)
//   'unknown'  — nothing conclusive (no pid, no signals) → defer entirely to existing logic
// A present terminal record ALWAYS wins (a finished worker is finished even if its pid lingers).
function assess({ pid, dir, now = Date.now(), staleMs = DEFAULT_STALE_MS } = {}) {
  const terminal = dir ? readTerminal(dir) : null;
  const age = dir ? heartbeatAgeMs(dir, now) : null;
  const alive = pidAlive(pid);
  if (terminal) return { state: terminal.status, reason: 'terminal-record', terminal, alive, heartbeatAgeMs: age };
  if (alive) {
    // No heartbeat support (legacy worker) → never invent 'wedged'; stay 'running' so the
    // existing supervisor safeguards remain fully in charge.
    if (age == null) return { state: 'running', reason: 'pid-alive-no-heartbeat', alive, heartbeatAgeMs: null };
    if (age < staleMs) return { state: 'running', reason: 'heartbeat-fresh', alive, heartbeatAgeMs: age };
    return { state: 'wedged', reason: 'heartbeat-stale', alive, heartbeatAgeMs: age };
  }
  // pid dead, no terminal record.
  if (pid) return { state: 'crashed', reason: 'pid-dead-no-terminal', alive: false, heartbeatAgeMs: age };
  return { state: 'unknown', reason: 'no-pid-no-signals', alive: false, heartbeatAgeMs: age };
}

module.exports = {
  writeHeartbeat, heartbeatAgeMs, writeTerminal, readTerminal, pidAlive, assess,
  HEARTBEAT_FILE, TERMINAL_FILE, DEFAULT_STALE_MS,
};
