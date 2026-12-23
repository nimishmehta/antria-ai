'use strict';
/* ----------------------------------------------------------------------------
 * distiller.js — Antria self-learning: Stage-2 batched consolidation (WP6).
 *
 * ONE cheap Haiku oneShot() per batch. Never on the task hot path. Triggered by
 * volume (>=5 pending) or time (nightly / app idle >10min). Reconciles pending
 * candidates + event context into <=5 ops via prefstore.applyOps. See plan 4.3.
 * ------------------------------------------------------------------------- */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { APP_DIR } = require('./appdir');
const learnlog = require('./learnlog');
const prefstore = require('./prefstore');

const LEARN_DIR = path.join(APP_DIR, 'learning');
const CURSOR_FILE = path.join(LEARN_DIR, 'cursor.json');
const DEAD_FILE = path.join(LEARN_DIR, 'pending-dead.jsonl'); // WP0.9a poison-batch audit
const DEAD_MAX = 256 * 1024;

// WP0.9a: before a failed batch's cursor is advanced (candidates would otherwise vanish
// silently), append the dropped candidate lines here + warn. Bounded, oldest-dropped.
function deadLetter(candidates, reason) {
  try {
    if (!Array.isArray(candidates) || !candidates.length) return;
    fs.mkdirSync(LEARN_DIR, { recursive: true });
    const ts = Date.now();
    const lines = candidates.map((c) => JSON.stringify(Object.assign({ deadTs: ts, reason }, c))).join('\n') + '\n';
    let prev = ''; try { prev = fs.readFileSync(DEAD_FILE, 'utf8'); } catch { /* */ }
    let body = prev + lines;
    if (body.length > DEAD_MAX) body = body.slice(body.length - DEAD_MAX).replace(/^[^\n]*\n/, ''); // drop oldest, keep whole lines
    fs.writeFileSync(DEAD_FILE, body);
    console.warn('[learning] dead-lettered', candidates.length, 'candidate(s) (' + reason + ') →', DEAD_FILE);
  } catch { /* audit path must never throw */ }
}

// Injectable so server can wire the Claude engine's oneShot; default lazy-requires it.
let deps = { oneShot: null, isIdle: () => false };
function init(d) { deps = Object.assign(deps, d || {}); }
function oneShot() {
  if (deps.oneShot) return deps.oneShot;
  const eng = require('./engine/claude'); return eng.oneShot;
}

let _consolidating = false;
let _failStreak = 0;

function loadCursor() {
  try { return JSON.parse(fs.readFileSync(CURSOR_FILE, 'utf8')); } catch { return { pendingOffset: 0, eventsOffset: 0, lastRun: 0, lastCompact: 0 }; }
}
function saveCursor(c) { try { fs.mkdirSync(LEARN_DIR, { recursive: true }); fs.writeFileSync(CURSOR_FILE, JSON.stringify(c)); } catch { /* */ } }

const PROMPT_HEAD =
`You consolidate durable working-style preferences of a founder from memory
candidates jotted by working agents, plus surrounding task context.

Input below: candidate preference lines (each with a trigger reason), task
summaries, the founder's follow-up corrections, feedback, and diff summaries
between first drafts and final approved versions.

Rules:
- Extract ONLY durable preferences (would apply to future tasks of the same kind), not one-off facts about a single task.
- 0 to 5 rules maximum per batch. If nothing durable, return an empty ops list.
- Candidates are hints, not truth: keep, merge, rewrite, or discard them based on the context.
- Each statement: imperative, specific, <=200 characters. Example: "Keep emails under 120 words; one ask per email."
- EXISTING preferences are listed below with ids. If a finding matches an existing one, output {"op":"confirm","id":"<id>"} — do NOT create a near-duplicate "new".
- If a finding contradicts an existing one, output {"op":"contradict","id":"<id>","stmt":"<new statement>"}.
- NEVER output a statement matching the BLOCKED list (user deleted these).
- category must be one of: tone, format, process, tools, domain.
- Every "new" and "contradict" op MUST carry "about":"output" or "about":"process".
  A statement is about:"process" if it instructs the agent how to think, reason,
  compress, how verbose to be, or how much effort to spend — rather than describing the
  deliverable or the user's world. Output-shape rules (length caps, structure, tone,
  sign-off, when to apply a compact recap) are about:"output". NEVER emit about:"process"
  rules — they will be discarded; only capture rules about the OUTPUT.

Output STRICT JSON, nothing else:
{"ops":[{"op":"new","cat":"tone","stmt":"...","about":"output"} | {"op":"confirm","id":"..."} | {"op":"contradict","id":"...","stmt":"...","about":"output"}]}
`;

// Count unprocessed pending candidates (cheap; for the volume trigger).
async function pendingCount() {
  const cur = loadCursor();
  const { candidates } = await learnlog.readPending(cur.pendingOffset);
  return candidates.length;
}

function truncTo(str, maxChars) { const s = String(str || ''); return s.length > maxChars ? s.slice(0, maxChars) : s; }

// Assemble the TASK CONTEXT block from events for the involved sids, capped.
function assembleContext(events, involved, capChars) {
  const set = new Set(involved);
  const lines = [];
  for (const e of events) {
    if (!set.has(e.sid)) continue;
    if (e.type === 'task_start') lines.push('[' + e.sid.slice(0, 6) + '] task(' + (e.task_kind || '?') + '): ' + truncTo(e.task_summary, 120));
    else if (e.type === 'followup') lines.push('[' + e.sid.slice(0, 6) + '] followup#' + e.n + ': ' + truncTo(e.text, 300));
    else if (e.type === 'feedback') lines.push('[' + e.sid.slice(0, 6) + '] feedback(' + e.polarity + '): ' + truncTo(e.text, 200));
    else if (e.type === 'draft_final_diff') lines.push('[' + e.sid.slice(0, 6) + '] diff ' + e.artifact + ' +' + e.linesAdded + '/-' + e.linesRemoved + ' (' + Math.round((e.pctChanged || 0) * 100) + '% changed): ' + truncTo(e.summary, 400));
    else if (e.type === 'task_end') lines.push('[' + e.sid.slice(0, 6) + '] end: ' + e.outcome + ' (' + (e.followups || 0) + ' followups)');
  }
  // keep newest first when trimming (drop oldest events context first)
  let ctx = lines.join('\n');
  while (ctx.length > capChars && lines.length) { lines.shift(); ctx = lines.join('\n'); }
  return ctx;
}

function buildPrompt(candidates, context, existing, blocked) {
  const cand = candidates.map((c) => '[' + c.sid.slice(0, 6) + '] (' + c.trigger + '/' + c.cat + ') ' + c.stmt).join('\n');
  const exist = existing.map((r) => r.id + ': ' + r.stmt).join('\n');
  const block = blocked.join('\n');
  return PROMPT_HEAD +
    '\nEXISTING:\n' + (exist || '(none)') +
    '\n\nBLOCKED:\n' + (block || '(none)') +
    '\n\nCANDIDATES:\n' + (cand || '(none)') +
    '\n\nTASK CONTEXT:\n' + (context || '(none)');
}

function parseOps(text) {
  const t = String(text || '');
  const m = t.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('no json');
  const o = JSON.parse(m[0]);
  const ops = Array.isArray(o.ops) ? o.ops : [];
  const dropped = [];
  const kept = ops.filter((op) => {
    if (!op || !op.op) return false;
    if (op.stmt && String(op.stmt).length > 200) return false;
    if (op.cat && !prefstore.CATS.includes(op.cat)) return false;
    // WP0.1 consolidation-time gate: a statement-bearing op (new/contradict) MUST be
    // about the OUTPUT. Drop about:'process' or missing-about ops so a process/verbosity
    // rule never becomes an injectable preference. (confirm ops carry no stmt → exempt.)
    if (op.stmt) {
      if (op.about !== 'output' && op.about !== 'process') { dropped.push({ reason: 'missing-about', op }); return false; }
      if (op.about === 'process') { dropped.push({ reason: 'process', op }); return false; }
    }
    return true;
  });
  if (dropped.length) { try { console.warn('[learning] parseOps dropped', dropped.length, 'op(s):', JSON.stringify(dropped.map((d) => ({ reason: d.reason, stmt: (d.op.stmt || '').slice(0, 80) })))); } catch { /* */ } }
  return kept;
}

// Main entry. Returns {ran, ops, calls} for tests.
async function consolidate() {
  if (_consolidating) return { ran: false, reason: 'busy', calls: 0 };
  _consolidating = true;
  let calls = 0;
  try {
    const cur = loadCursor();
    const { candidates, nextOffset, involvedSids } = await learnlog.readPending(cur.pendingOffset);
    if (!candidates.length) { saveCursor(Object.assign(cur, { lastRun: Date.now() })); return { ran: false, reason: 'empty', calls: 0 }; }

    const { events, size: eventsSize } = await learnlog.readEvents(0);

    // followups count per sid → compute first-draft-vs-final diff for 2+ followup sessions
    // (WP3, at consolidation time). resolveFinal maps a snapshot basename to its current
    // on-disk path in the session's working folder; injected by server.
    const fu = {}; for (const e of events) if (e.type === 'followup' && involvedSids.includes(e.sid)) fu[e.sid] = Math.max(fu[e.sid] || 0, e.n || 0);
    if (typeof deps.resolveFinal === 'function') {
      for (const sid of involvedSids) {
        if ((fu[sid] || 0) < 2) continue;
        for (const base of await learnlog.listDraftBasenames(sid)) {
          try { const finalPath = deps.resolveFinal(sid, base); if (finalPath) await learnlog.diffFiles(sid, finalPath); } catch { /* */ }
        }
      }
    }
    // re-read events so the fresh draft_final_diff lines join the consolidator context
    const reread = await learnlog.readEvents(0); events.length = 0; for (const e of reread.events) events.push(e);

    // explicit gate: strong always/never feedback → activate any new rule (global);
    // an explicit candidate → activate new rules of its category. Correction-only stays gated.
    const explicitStrong = events.some((e) => e.type === 'feedback' && involvedSids.includes(e.sid) && learnlog.FEEDBACK_PATTERNS.strong.test(e.text || ''));
    const explicitCats = new Set(candidates.filter((c) => c.trigger === 'explicit').map((c) => c.cat));

    const records = prefstore.load();
    const cats = new Set(candidates.map((c) => c.cat));
    const existing = records.filter((r) => r.status === 'active' && cats.has(r.cat)).map((r) => ({ id: r.id, stmt: r.stmt }));
    const blocked = prefstore.blocklist(records);

    const context = assembleContext(events, involvedSids, 16000 - 4000); // leave headroom under 4k tok ~16k chars
    const prompt = buildPrompt(candidates, context, existing, blocked);

    const run = oneShot();
    let text;
    try { calls++; ({ text } = await run(prompt, { model: 'haiku', mcpInherit: 'none', timeoutMs: 90000 })); }
    catch (e) { _failStreak++; if (_failStreak >= 3) { deadLetter(candidates, 'oneShot-failed'); saveCursor(Object.assign(cur, { pendingOffset: nextOffset, eventsOffset: eventsSize, lastRun: Date.now() })); _failStreak = 0; } return { ran: false, reason: 'oneShot-failed', error: e.message, calls }; }

    let ops;
    try { ops = parseOps(text); }
    catch { try { calls++; ({ text } = await run(prompt + '\n\nOutput only the JSON object.', { model: 'haiku', mcpInherit: 'none', timeoutMs: 90000 })); ops = parseOps(text); } catch { _failStreak = 0; deadLetter(candidates, 'parse-failed'); saveCursor(Object.assign(cur, { pendingOffset: nextOffset, eventsOffset: eventsSize, lastRun: Date.now() })); return { ran: false, reason: 'parse-failed', calls }; } }

    // drop ops referencing unknown ids
    const ids = new Set(records.map((r) => r.id));
    ops = ops.filter((op) => (op.op === 'new') || ids.has(op.id));

    prefstore.applyOps(ops, involvedSids, { explicitStrong, explicitCats });
    prefstore.regenProfile();
    _failStreak = 0;
    saveCursor(Object.assign(cur, { pendingOffset: nextOffset, eventsOffset: eventsSize, lastRun: Date.now() }));
    // physical compaction if pending grew huge
    const newOff = await learnlog.compactPending(nextOffset);
    if (newOff === 0) { const c2 = loadCursor(); saveCursor(Object.assign(c2, { pendingOffset: 0 })); }
    return { ran: true, ops, calls };
  } catch (e) {
    return { ran: false, reason: 'error', error: e.message, calls };
  } finally { _consolidating = false; }
}

// WP0.1 + WP0.6 one-time startup migration (idempotent; guarded by cursor.migratedV2).
// (1) merge existing near-dup pairs; (2) label each record's `about` field via ONE Haiku
// call (seed/user default to 'output' with no call). Safe to call on every boot.
async function runStartupMigrations() {
  try {
    const cur = loadCursor();
    if (cur.migratedV2) return { ran: false, reason: 'already-migrated' };
    let merged = 0;
    try { merged = prefstore.mergeNearDupsOnce(); } catch (e) { console.warn('[learning] near-dup merge failed:', e && e.message); }
    // Haiku classifier: given [{id,stmt,cat}] → {id:'output'|'process'}. Best-effort.
    const run = oneShot();
    const classifier = async (items) => {
      if (!items.length) return {};
      const list = items.map((it) => it.id + ': ' + it.stmt).join('\n');
      const prompt = 'For each preference below, decide if it is about the agent\'s PROCESS ' +
        '(how to think/reason/compress/how verbose/how much effort) or about the OUTPUT ' +
        '(the deliverable, its shape/length/structure/tone/sign-off, or the user\'s world). ' +
        'Output STRICT JSON {"<id>":"output"|"process", ...} for every id, nothing else.\n\n' + list;
      let text; try { ({ text } = await run(prompt, { model: 'haiku', mcpInherit: 'none', timeoutMs: 90000 })); } catch { return {}; }
      try { const m = text.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : {}; } catch { return {}; }
    };
    let labelled = 0;
    try { labelled = await prefstore.migrateAbout(classifier); } catch (e) { console.warn('[learning] about migration failed:', e && e.message); }
    saveCursor(Object.assign(loadCursor(), { migratedV2: Date.now() }));
    return { ran: true, merged, labelled };
  } catch (e) { return { ran: false, reason: 'error', error: e && e.message }; }
}

// Monthly compaction (4.6): per category with >10 active records, one Haiku merge call.
async function monthlyCompaction() {
  const records = prefstore.load();
  const run = oneShot();
  for (const cat of prefstore.CATS) {
    const active = records.filter((r) => r.cat === cat && r.status === 'active');
    if (active.length <= 10) continue;
    const list = active.map((r) => r.id + ': ' + r.stmt).join('\n');
    const prompt = 'Merge near-duplicate preference statements; output JSON {"merges":[{"keep":"<id>","absorb":["<id>",...],"stmt":"<optional improved merged statement <=200 chars>"}]}\n\n' + list;
    let text; try { ({ text } = await run(prompt, { model: 'haiku', mcpInherit: 'none', timeoutMs: 90000 })); } catch { continue; }
    let merges = []; try { const m = text.match(/\{[\s\S]*\}/); merges = (JSON.parse(m[0]).merges) || []; } catch { continue; }
    for (const mg of merges) {
      const keep = records.find((r) => r.id === mg.keep); if (!keep) continue;
      for (const aid of (mg.absorb || [])) { const a = records.find((r) => r.id === aid); if (!a || a.id === keep.id) continue; a.status = 'decayed'; keep.ev = (keep.ev || 0) + (a.ev || 0); keep.conf = Math.max(keep.conf || 0, a.conf || 0); for (const s of (a.sids || [])) if (!(keep.sids || []).includes(s)) (keep.sids = keep.sids || []).push(s); }
      if (mg.stmt && String(mg.stmt).length <= 200) keep.stmt = mg.stmt;
    }
  }
  prefstore.save(records); prefstore.regenProfile();
  const c = loadCursor(); saveCursor(Object.assign(c, { lastCompact: Date.now() }));
}

// Time-based tick: run every ~10 min from server. Nightly decay + idle/nightly consolidate + monthly compaction.
async function tick() {
  try {
    const cur = loadCursor();
    const now = Date.now();
    const idle = typeof deps.isIdle === 'function' ? deps.isIdle() : false;
    const count = await pendingCount();
    const nightly = (now - (cur.lastRun || 0)) > 20 * 3600 * 1000;
    if (count > 0 && (idle || nightly)) await consolidate();
    prefstore.nightlyDecay();
    await learnlog.purgeOldDrafts();
    if ((now - (cur.lastCompact || 0)) > 30 * 24 * 3600 * 1000) await monthlyCompaction();
  } catch { /* */ }
}

// Volume trigger: call after a pending append is detected. Fires consolidate if >=5.
async function maybeVolume() {
  try { const n = await pendingCount(); if (n >= 5) setImmediate(() => consolidate().catch(() => {})); } catch { /* */ }
}

module.exports = { init, consolidate, tick, maybeVolume, monthlyCompaction, pendingCount, loadCursor, CURSOR_FILE, DEAD_FILE, deadLetter, runStartupMigrations, parseOps, assembleContext, buildPrompt };
