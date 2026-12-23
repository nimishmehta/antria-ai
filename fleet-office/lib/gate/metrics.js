'use strict';
/* ----------------------------------------------------------------------------
 * Results Gate — metrics (gate_event JSONL).
 *
 * A free byproduct of running the gate: every gate run appends ONE line to
 *   ~/.founders-office/gate/events.jsonl
 * This is the labeled-outcome record the spec (§3 UX / v2 User Memory) calls for —
 * criteria, deterministic checks, verdict, loops. Append-only, fire-and-forget,
 * swallowed errors (never block a delivery on a metrics write). No LLM here.
 *
 * Record shape (one JSON object per line):
 *   {
 *     t: <ms epoch>, sessionId, taskId,
 *     event: 'gate_result',
 *     verdict: 'verified' | 'amber' | 'reworking',
 *     criteria: [<string>...],            // the contract
 *     battery: { hardFail, amber, files:[{name,checks:[{id,pass,...}]}] },
 *     verifier: { criteria:[{text,pass,why}], confidence } | null,
 *     loops: <int>,                       // rework rounds used
 *     ms: <int>                           // wall time of the gate run
 *   }
 * ------------------------------------------------------------------------- */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { APP_DIR } = require('../appdir');

const GATE_DIR = path.join(APP_DIR, 'gate');
const EVENTS_FILE = path.join(GATE_DIR, 'events.jsonl');
const EVENTS_MAX = 5 * 1024 * 1024; // rotate at 5 MB

function ensureDir() {
  try { fs.mkdirSync(GATE_DIR, { recursive: true }); } catch { /* */ }
}

// Rotate events.jsonl -> events.jsonl.1 when it grows past EVENTS_MAX. Best-effort.
async function maybeRotate() {
  try {
    const st = await fsp.stat(EVENTS_FILE);
    if (st.size > EVENTS_MAX) {
      await fsp.rename(EVENTS_FILE, EVENTS_FILE + '.1').catch(() => {});
    }
  } catch { /* no file yet */ }
}

// Append one gate event. Fire-and-forget; never throws.
function emit(record) {
  try {
    ensureDir();
    const line = JSON.stringify(Object.assign({ t: Date.now(), event: 'gate_result' }, record || {})) + '\n';
    maybeRotate().finally(() => { fsp.appendFile(EVENTS_FILE, line).catch(() => {}); });
  } catch { /* metrics are never load-bearing */ }
}

// Read the last N events (for a future dashboard / tests). Tolerant of a missing file.
async function tail(n = 50) {
  try {
    const raw = await fsp.readFile(EVENTS_FILE, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

module.exports = { emit, tail, EVENTS_FILE, GATE_DIR };
