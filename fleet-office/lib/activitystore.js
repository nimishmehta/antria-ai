'use strict';
/* ----------------------------------------------------------------------------
 * ActivityStore — STAGE 1 foundation for the "Live Activity" experience.
 *
 * WHAT: a durable, append-only, per-cabin stream of STRUCTURED, TYPED activity
 * events (one per line), separate from the founder-facing message log that
 * lib/channelstore.js owns. This is the data the new role-tab / collapsible-step
 * UI will key off in later stages:
 *   ~/.claude/fleetview/channels/<sessionId>.activity.jsonl   — one event per line
 *
 * WHY A SEPARATE FILE (not a new channelstore `kind`): the existing .jsonl log is
 * read by EVERY channel render path (channelStore.list). Mixing a new event kind
 * in there risks the exact failure the founder is complaining about — mid-state
 * events leaking into the Done card / message run. Keeping activity in its OWN
 * sidecar means nothing the current UI reads changes: the channel renders byte-for-
 * byte as before until a later stage explicitly fetches this stream behind a flag.
 *
 * FEATURE FLAG (zero behavior change by default): record() is a NO-OP unless
 * process.env.FO_ACTIVITY === '1'. So in production today nothing is written, no
 * new disk I/O, no new broadcasts. Read paths always work (return [] with no file).
 * The flag is read LIVE on every call so a test / a later stage can toggle it
 * without reloading the module.
 *
 * NO require('../server.js') here (mirrors channelstore's cycle discipline). Any
 * server helper arrives via init({ ... }).
 *
 * EVENT MODEL (normalized by record):
 *   { id, seq, ts, taskId, role, who:{name,role,icon,initials,agentId},
 *     type, label, detail, status, meta,
 *     // handoff-only:   from, fromRole, to, toRole, note, thread:[{who,initial,msg}]
 *     // review-only:    stage ('reviewing'|'sentback'|'rework'|'pass'|'amber') }
 *   type ∈ 'step' | 'insight' | 'handoff' | 'review' | 'role-open' | 'role-done'
 * ------------------------------------------------------------------------- */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { FLEET_DIR } = require('./appdir'); // same engine-neutral app-state home channelstore uses

const CHANNELS_DIR = path.join(FLEET_DIR, 'channels');
try { fs.mkdirSync(CHANNELS_DIR, { recursive: true }); } catch { /* */ }

const activityPath = (sid) => path.join(CHANNELS_DIR, sid + '.activity.jsonl');

// Injected from server.js (optional). broadcast is NOT used in Stage 1 (dormant) but is
// wired so a later stage can push an 'activity' SSE event without another refactor.
let deps = { broadcast: () => {} };
function init(injected) { deps = { ...deps, ...injected }; }

// Live flag read — never cached at module load, so a test or a later stage can flip it.
function isEnabled() { return process.env.FO_ACTIVITY === '1'; }

const VALID_TYPES = new Set(['step', 'insight', 'handoff', 'review', 'role-open', 'role-done']);
const VALID_STATUS = new Set(['ok', 'fail', 'running', 'blocked']);
// Review stages: the founder-facing 'reviewing' + the gate's own phase terms ('verifying'/
// 'reworking') + outcomes. Kept inclusive so a faithfully-mapped gate signal is never nulled.
const VALID_STAGE = new Set(['reviewing', 'verifying', 'sentback', 'rework', 'reworking', 'pass', 'amber']);

/* ---- in-memory cache (LRU over channels), mirrors channelstore ---- */
const CACHE_CAP = 40;
const cache = new Map(); // sid -> { events: [...], seq }
function touch(sid, entry) { cache.delete(sid); cache.set(sid, entry); if (cache.size > CACHE_CAP) cache.delete(cache.keys().next().value); }

async function load(sid) {
  const hit = cache.get(sid);
  if (hit) { cache.delete(sid); cache.set(sid, hit); return hit; }
  const events = [];
  let seq = 0;
  try {
    const raw = await fsp.readFile(activityPath(sid), 'utf8');
    for (const line of raw.split('\n')) {
      const s = line.trim(); if (!s) continue;
      let e; try { e = JSON.parse(s); } catch { continue; }
      events.push(e);
      if (typeof e.seq === 'number' && e.seq > seq) seq = e.seq;
    }
  } catch { /* no file yet */ }
  const entry = { events, seq };
  touch(sid, entry);
  return entry;
}

/* ---- per-session write mutex (copy of channelstore withChain) ---- */
const chains = new Map();
function withChain(sid, fn) {
  const prev = chains.get(sid) || Promise.resolve();
  const run = prev.then(fn);
  chains.set(sid, run.then(() => {}, () => {}));
  return run;
}

// Normalize a caller-supplied event into the durable shape. Unknown types pass through as
// 'step' so a future caller can't silently drop data; invalid status/stage are nulled.
function normalize(ev) {
  const e = ev || {};
  const type = VALID_TYPES.has(e.type) ? e.type : 'step';
  const w = e.who || {};
  const who = (w && (w.name || w.role || w.icon || w.agentId)) ? {
    name: w.name || null,
    role: w.role || null,
    icon: w.icon || null,
    initials: w.initials || null,
    agentId: w.agentId || null,
  } : null;
  const out = {
    taskId: e.taskId != null ? String(e.taskId) : null,
    // role = the TAB identity this event belongs under (role key, e.g. 'engineer'/'finance'/'lead').
    role: e.role != null ? String(e.role) : null,
    who,
    type,
    label: typeof e.label === 'string' ? e.label : '',
    detail: typeof e.detail === 'string' ? e.detail : '',
    status: VALID_STATUS.has(e.status) ? e.status : null,
    meta: (e.meta && typeof e.meta === 'object') ? e.meta : {},
  };
  if (type === 'handoff') {
    out.from = e.from != null ? String(e.from) : null;
    out.fromRole = e.fromRole != null ? String(e.fromRole) : null;
    out.to = e.to != null ? String(e.to) : null;
    out.toRole = e.toRole != null ? String(e.toRole) : null;
    out.note = typeof e.note === 'string' ? e.note : '';
    out.thread = Array.isArray(e.thread) ? e.thread.map((c) => ({
      who: c && c.who != null ? String(c.who) : '',
      initial: c && c.initial != null ? String(c.initial) : (c && c.who ? String(c.who).charAt(0) : ''),
      msg: c && c.msg != null ? String(c.msg) : '',
    })) : [];
  }
  if (type === 'review') {
    out.stage = VALID_STAGE.has(e.stage) ? e.stage : null;
  }
  return out;
}

/* Record one activity event. Assigns id/seq/ts, persists append-only, updates cache.
 * NO-OP (returns null) unless the feature flag is on, so production behavior is unchanged.
 * opts.silent suppresses the (currently dormant) broadcast. */
async function record(sessionId, ev, opts) {
  if (!isEnabled()) return null; // feature-flagged OFF by default — zero behavior change
  const sid = String(sessionId || '').trim();
  if (!sid) throw new Error('sessionId required');
  const silent = !!(opts && opts.silent);
  return withChain(sid, async () => {
    const entry = await load(sid);
    const norm = normalize(ev);
    // DEDUP / ROLL-UP (Stage-7 fix): collapse a consecutive IDENTICAL step in the same lane — same
    // type 'step', same role, same (trimmed) label — into the previous one. Kills the "Edited X ×5"
    // tool-synth spam and any repeated narration; purpose-rich @@STEP@@ lines differ, so real steps
    // are never merged. Only adjacent duplicates within a task are collapsed.
    if (norm.type === 'step') {
      for (let i = entry.events.length - 1; i >= 0; i--) {
        const p = entry.events[i];
        if (p.taskId !== norm.taskId) break;              // only within the same task's run
        if (p.type !== 'step') break;                     // a non-step (review/handoff/role-*) broke the run
        if ((p.role || null) === (norm.role || null) && String(p.label || '').trim() === String(norm.label || '').trim()) return p; // identical consecutive → skip
        break;                                            // a different step broke the identical run
      }
    }
    const seq = entry.seq + 1;
    const full = Object.assign({
      id: 'a_' + crypto.randomBytes(6).toString('hex'),
      seq,
      ts: (ev && ev.ts) || Date.now(),
    }, norm);
    entry.events.push(full);
    entry.seq = seq;
    await fsp.appendFile(activityPath(sid), JSON.stringify(full) + '\n');
    if (!silent) { try { deps.broadcast('activity', { sessionId: sid, seq }); } catch { /* */ } }
    return full;
  });
}

/* Ordered slice of a channel's activity. Mirrors channelstore.list cursor semantics:
 * after=N → seq>N (oldest `limit` of the delta, drained in order); before=N → older page.
 * opts.taskId → only events for that task (the per-turn activity the UI groups into tabs). */
async function list(sessionId, options) {
  const sid = String(sessionId || '').trim();
  const { after, before, limit = 200, taskId } = options || {};
  const entry = await load(sid);
  let evs = entry.events;
  if (taskId != null) { const t = String(taskId); evs = evs.filter((e) => e.taskId === t); }
  if (typeof after === 'number') { const d = evs.filter((e) => e.seq > after); return d.slice(0, limit); }
  if (typeof before === 'number') { const older = evs.filter((e) => e.seq < before); return older.slice(Math.max(0, older.length - limit)); }
  return evs.slice(Math.max(0, evs.length - limit));
}

// Convenience: every event for one task, grouped by role (tab) in first-seen order.
// Returns [{ role, who, events:[...] }]. Pure read — safe even with the flag off.
async function byRole(sessionId, taskId) {
  const evs = await list(sessionId, { taskId, limit: 5000 });
  const order = [];
  const map = new Map();
  for (const e of evs) {
    const key = e.role || '_';
    if (!map.has(key)) { const g = { role: e.role || null, who: e.who || null, events: [] }; map.set(key, g); order.push(g); }
    const g = map.get(key);
    if (!g.who && e.who) g.who = e.who;
    g.events.push(e);
  }
  return order;
}

async function latestSeq(sessionId) { return (await load(String(sessionId || '').trim())).seq; }
async function count(sessionId) { return (await load(String(sessionId || '').trim())).events.length; }
function has(sessionId) { try { fs.accessSync(activityPath(String(sessionId || '').trim())); return true; } catch { return false; } }

// Hard-delete a channel's activity stream (called alongside channelStore.remove at channel delete).
async function remove(sessionId) {
  const sid = String(sessionId || '').trim(); if (!sid) return;
  cache.delete(sid);
  try { await fsp.unlink(activityPath(sid)); } catch { /* */ }
}

module.exports = {
  init, record, list, byRole, latestSeq, count, has, remove, normalize, isEnabled,
  CHANNELS_DIR, VALID_TYPES, VALID_STAGE, VALID_STATUS,
};
