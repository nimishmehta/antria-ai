'use strict';
/* ----------------------------------------------------------------------------
 * ChannelStore — a durable, append-only per-cabin message log.
 *
 * WHY: before this, a channel was re-derived from the last ~220KB of the raw
 * Claude Code transcript on every request — so history was lost, message ids
 * changed every rebuild (no client merge possible), and deliverables were
 * recomputed from a time-window that a new task would slide past (making them
 * vanish). The store makes messages first-class and permanent:
 *   ~/.claude/fleetview/channels/<sessionId>.jsonl        — one message per line
 *   ~/.claude/fleetview/channels/<sessionId>.files.json   — deliverable registry
 *
 * SINGLE-WRITER DISCIPLINE: worker output enters ONLY via the tailer (transcript
 * = truth); founder messages enter ONLY via the API at send time. So the tailer
 * skips user-role transcript lines — otherwise founder messages would duplicate.
 *
 * NO require('../server.js') here — server.js requires this module, so importing
 * it back would create a cycle and hand us a half-initialised `broadcast`. All
 * server helpers arrive via init({ ... }).
 * ------------------------------------------------------------------------- */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { FLEET_DIR } = require('./appdir'); // engine-neutral app-state home (+ one-time migration)

const CHANNELS_DIR = path.join(FLEET_DIR, 'channels');
try { fs.mkdirSync(CHANNELS_DIR, { recursive: true }); } catch { /* */ }

// Injected from server.js (see init). Kept in one place so parsing logic has a
// single source of truth and this module stays cycle-free.
let deps = {
  broadcast: () => {},
  extractAsk: () => null,
  extractBlocked: () => null,
  unwrapFounderMessage: (t) => String(t || ''),
  extractAttachClause: (t) => ({ text: String(t || ''), files: [] }),
  fileKind: () => 'file',
  transcriptPathFor: async () => null,
  resolvePerson: null,
  // WP-22: the active AI engine name, injected by server.js. Stamped on every stored
  // message so a channel that spanned an engine switch can show an honest per-era
  // "Claude"/"GPT" stamp. Returns null when unknown (never guess).
  activeEngine: () => null,
  // STAGE 4: record ONE structured activity event (a worker @@STEP@@, or a tool-synth backstop
  // step). Injected by server.js; default no-op so this module stays standalone + cycle-free.
  // Fire-and-forget — recording must NEVER alter the message array lineToChannelMsgs returns.
  onActivity: () => {},
};
function init(injected) { deps = { ...deps, ...injected }; }

const jsonlPath = (sid) => path.join(CHANNELS_DIR, sid + '.jsonl');
const filesPath = (sid) => path.join(CHANNELS_DIR, sid + '.files.json');

/* ---- in-memory cache (LRU over channels) ---- */
const CACHE_CAP = 40;
const cache = new Map(); // sid -> { messages: [...], seq }
function touch(sid, entry) { cache.delete(sid); cache.set(sid, entry); if (cache.size > CACHE_CAP) cache.delete(cache.keys().next().value); }

async function load(sid) {
  const hit = cache.get(sid);
  if (hit) { cache.delete(sid); cache.set(sid, hit); return hit; }
  const messages = [];
  let seq = 0;
  try {
    const raw = await fsp.readFile(jsonlPath(sid), 'utf8');
    for (const line of raw.split('\n')) {
      const s = line.trim(); if (!s) continue;
      let m; try { m = JSON.parse(s); } catch { continue; }
      messages.push(m);
      if (typeof m.seq === 'number' && m.seq > seq) seq = m.seq;
    }
  } catch { /* no file yet */ }
  const entry = { messages, seq };
  touch(sid, entry);
  return entry;
}

/* ---- per-session write mutex (copy of server.js withTasks chaining) ---- */
const chains = new Map(); // sid -> tail promise
function withChain(sid, fn) {
  const prev = chains.get(sid) || Promise.resolve();
  const run = prev.then(fn);
  chains.set(sid, run.then(() => {}, () => {}));
  return run;
}

/* Append one message. Assigns id/seq/ts, persists, updates cache, then signals
 * clients (unless opts.silent — used during backfill to avoid a broadcast storm). */
async function append(sessionId, msg, opts) {
  const sid = String(sessionId || '').trim();
  if (!sid) throw new Error('sessionId required');
  const silent = !!(opts && opts.silent);
  return withChain(sid, async () => {
    const entry = await load(sid);
    const seq = entry.seq + 1;
    const full = {
      id: 'm_' + crypto.randomBytes(6).toString('hex'),
      seq,
      ts: (msg && msg.ts) || Date.now(),
      kind: (msg && msg.kind) || 'update',
      from: (msg && msg.from) || 'system',
      text: (msg && typeof msg.text === 'string') ? msg.text : '',
      taskId: (msg && msg.taskId) || null,
      files: (msg && Array.isArray(msg.files)) ? msg.files : [],
      links: (msg && Array.isArray(msg.links)) ? msg.links : [],
      meta: (msg && msg.meta) || {},
      // WP-22: which engine produced/received this message. Explicit value on the msg
      // wins; else the active engine at write time; else null (old data → unstamped).
      engine: (msg && msg.engine) || (function () { try { return deps.activeEngine() || null; } catch { return null; } })(),
    };
    // STREAM-DROP MERGE (root fix, symptom 1): a cut-off stream writes a PARTIAL assistant
    // text bubble (the tokens received before the drop) and THEN this separate stream-error
    // line. Left alone the partial dangles as a naked, truncated 'update' above the failure
    // notice. So when THIS message is the stream-error card, roll up the immediately-preceding
    // lead partial (mark it superseded + interrupted) — the founder then sees only the single
    // "previous reply was cut off" line, never a fragment. Scans back over transient rows,
    // stops at the first genuine line, never crosses the founder's turn. Fires only on the rare
    // error line, and covers BOTH the live tailer and the backfill import (single source).
    let rewrote = false;
    if (full.meta && full.meta.streamError) {
      for (let i = entry.messages.length - 1; i >= 0; i--) {
        const m = entry.messages[i];
        if (m.from === 'founder') break;
        if (['done', 'delivery', 'heartbeat', 'step', 'system', 'failed'].includes(m.kind)) continue;
        if ((m.kind === 'update' || m.kind === 'chat') && m.from === 'lead' && !(m.meta && m.meta.superseded)) {
          m.meta = Object.assign({}, m.meta, { superseded: true, interrupted: true });
          rewrote = true;
        }
        break; // a genuine line — stop; never hide anything older
      }
    }
    entry.messages.push(full);
    entry.seq = seq;
    if (rewrote) { try { await fsp.writeFile(jsonlPath(sid), entry.messages.map((x) => JSON.stringify(x)).join('\n') + '\n'); } catch { /* */ } }
    else { await fsp.appendFile(jsonlPath(sid), JSON.stringify(full) + '\n'); }
    if (!silent) { try { deps.broadcast('msg', { sessionId: sid, seq }); } catch { /* */ } }
    return full;
  });
}

/* Roll up (hide from render) the most recent lead message of one of `kinds` — used when a
 * terminal green box becomes the single carrier of the final recap, so the worker's own recap
 * is not shown twice (once as a streamed bubble, once inside the box). Sets meta.superseded on
 * that message and rewrites the log. Transient rows (heartbeat/step) and the box itself
 * (done/delivery) are skipped over; the scan stops at the first genuine chat/founder line so
 * older conversation is never hidden. Returns the superseded message (or null). */
async function supersedeLast(sessionId, kinds) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const set = new Set(Array.isArray(kinds) ? kinds : [kinds]);
  return withChain(sid, async () => {
    const entry = await load(sid);
    for (let i = entry.messages.length - 1; i >= 0; i--) {
      const m = entry.messages[i];
      if (m.from === 'founder') break;                                  // don't cross into the founder's turn
      if (['done', 'delivery', 'heartbeat', 'step', 'system'].includes(m.kind)) continue; // the box + transient rows — skip over
      if (set.has(m.kind)) {
        if (m.meta && m.meta.superseded) return null;
        m.meta = Object.assign({}, m.meta, { superseded: true });
        try { await fsp.writeFile(jsonlPath(sid), entry.messages.map((x) => JSON.stringify(x)).join('\n') + '\n'); } catch { /* */ }
        try { deps.broadcast('msg', { sessionId: sid, seq: entry.seq }); } catch { /* */ }
        return m;
      }
      break;                                                            // a genuine chat/other line — stop, never hide it
    }
    return null;
  });
}

/* Ordered slice of a channel. after=N → seq>N; before=N → seq<N (older page). */
async function list(sessionId, options) {
  const sid = String(sessionId || '').trim();
  const { after, before, limit = 80 } = options || {};
  const entry = await load(sid);
  let msgs = entry.messages;
  // Cap the delta too — after a long offline gap `after` could return thousands of
  // messages in one unbounded response. Return the OLDEST `limit` (not the newest): the
  // client advances its cursor by exactly what it receives and re-requests for the rest,
  // so a >limit gap is drained IN ORDER with nothing skipped. (Returning the newest slice
  // silently dropped the messages just past the cursor — history came out with holes.)
  if (typeof after === 'number') { const d = msgs.filter((m) => m.seq > after); return d.slice(0, limit); }
  if (typeof before === 'number') { const older = msgs.filter((m) => m.seq < before); return older.slice(Math.max(0, older.length - limit)); }
  return msgs.slice(Math.max(0, msgs.length - limit));
}

async function latestSeq(sessionId) { return (await load(String(sessionId || '').trim())).seq; }
async function oldestSeq(sessionId) { const e = await load(String(sessionId || '').trim()); return e.messages.length ? e.messages[0].seq : 0; }
async function count(sessionId) { return (await load(String(sessionId || '').trim())).messages.length; }
function has(sessionId) { try { fs.accessSync(jsonlPath(String(sessionId || '').trim())); return true; } catch { return false; } }
// Hard-delete a channel's durable state (used by "Delete forever" from the archive).
async function remove(sessionId) {
  const sid = String(sessionId || '').trim(); if (!sid) return;
  cache.delete(sid); fileSets.delete(sid); deliveredSets.delete(sid);
  for (const f of [jsonlPath(sid), filesPath(sid), deliveredPath(sid), path.join(CHANNELS_DIR, sid + '.offset.json')]) { try { await fsp.unlink(f); } catch { /* */ } }
}

/* ---- deliverable-attribution registry (per session, by evidence not mtime) ----
 * Each file remembers WHEN it was last written (ms epoch). A delivery attaches only
 * the files touched during that turn (filesSince), so a follow-up response never
 * re-lists files the founder already saw. Legacy string entries load as at=0. */
const fileSets = new Map(); // sid -> Map<absPath, lastWrittenMs>
// EXPLICIT per-turn write set: the exact files the worker WROTE/EDITED during the CURRENT
// turn, captured from Write/Edit/MultiEdit/NotebookEdit tool_use events (via recordFile) —
// NOT inferred from mtime or a folder scan. beginTurn(sid) clears it at each turn/resume
// start; every recordFile during the turn adds to it; announceDelivery reads turnWrites(sid)
// as the primary deliverable list. In-memory only (a server restart mid-turn drops it →
// turnWrites returns null → announceDelivery falls back to the bounded sweep backstop).
const turnWriteSets = new Map(); // sid -> Set<absPath> written since last beginTurn
// ROOT modification signal — a start-of-turn baseline snapshot {absPath -> "mtimeMs:size"} of the
// working folder. Diffed at finish (turnBaselineDiff) into NEW ∪ CHANGED, so a deliverable rewritten
// IN PLACE by a NON-tool write (Bash/python — the dominant way this office builds docx/xlsx/pdf, none
// of which emit a Write/Edit tool_use) is detected without any tool_use. In-memory only: no baseline
// (server restart mid-turn, or beginTurn called without a dir) → turnBaselineDiff returns null and the
// caller falls back to its other signals, exactly like turnWrites. Bounded walk (depth ≤ 2, ≤ 4000
// files) that mirrors the sweep's structural skips (dot-prefixed names + node_modules); founder-
// deliverable filtering stays in the server caller so excludes live in one place.
const turnBaselines = new Map(); // sid -> Map<absPath, "mtimeMs:size"> | null
function snapshotTree(dir) {
  const map = new Map();
  const walk = (d, depth) => {
    if (depth > 2 || map.size >= 4000) return;
    let entries; try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p, depth + 1); continue; }
      if (!e.isFile()) continue;
      try { const st = fs.statSync(p); map.set(p, st.mtimeMs + ':' + st.size); } catch { /* */ }
    }
  };
  try { walk(dir, 0); } catch { /* */ }
  return map;
}
function beginTurn(sessionId, dir) {
  const sid = String(sessionId || '').trim(); if (!sid) return;
  turnWriteSets.set(sid, new Set());
  const d = String(dir || '').trim();
  turnBaselines.set(sid, d ? snapshotTree(d) : null);
}
// NEW ∪ CHANGED vs the start-of-turn baseline. Returns [{ path, action:'created'|'edited' }] or null
// when no baseline was captured for this sid (caller must fall back). Unchanged files are omitted.
function turnBaselineDiff(sessionId, dir) {
  const sid = String(sessionId || '').trim();
  const base = turnBaselines.get(sid);
  if (!base) return null; // no baseline (restart / no dir) → let the caller fall back
  const now = snapshotTree(String(dir || '').trim());
  const out = [];
  for (const [p, sig] of now) {
    if (!base.has(p)) out.push({ path: p, action: 'created' });
    else if (base.get(p) !== sig) out.push({ path: p, action: 'edited' });
  }
  return out;
}
// The exact per-turn write set, or null if no turn is being tracked for this sid (restart /
// legacy rec) so the caller can fall back. Re-editing the SAME file across turns works: the
// set is cleared each turn, so a file only appears in the turn it was actually touched.
function turnWrites(sessionId) { const s = turnWriteSets.get(String(sessionId || '').trim()); return s ? [...s] : null; }
function loadFileSet(sid) {
  if (fileSets.has(sid)) return fileSets.get(sid);
  const map = new Map();
  try {
    const j = JSON.parse(fs.readFileSync(filesPath(sid), 'utf8'));
    if (Array.isArray(j.files)) for (const e of j.files) {
      if (typeof e === 'string') map.set(e, 0);                       // legacy format
      else if (e && e.p) map.set(String(e.p), Number(e.at) || 0);
    }
  } catch { /* */ }
  fileSets.set(sid, map);
  return map;
}
function saveFileSet(sid, map) {
  try { fs.writeFileSync(filesPath(sid), JSON.stringify({ files: [...map].map(([p, at]) => ({ p, at })) })); } catch { /* */ }
}
function recordFile(sessionId, absPath) {
  const sid = String(sessionId || '').trim();
  const p = String(absPath || '').trim();
  if (!sid || !p) return;
  // The office's OWN source (its app code + team working notes) is implementation, not a
  // founder deliverable — never record it, so self-improve turns don't "deliver" app.js etc.
  if (Array.isArray(deps.officeInternalDirs) && deps.officeInternalDirs.some((d) => p === d || p.startsWith(d + path.sep))) return;
  const map = loadFileSet(sid);
  map.set(p, Date.now()); // stamp/refresh — a re-edit in a later turn re-surfaces the file
  saveFileSet(sid, map);
  const ts = turnWriteSets.get(sid); if (ts) ts.add(p); // explicit per-turn write set (primary deliverable signal)
}
function filesFor(sessionId) { return [...loadFileSet(String(sessionId || '').trim()).keys()]; }
// Only files written AFTER sinceMs — used to attach just this turn's work to a delivery.
function filesSince(sessionId, sinceMs) {
  const since = Number(sinceMs) || 0;
  return [...loadFileSet(String(sessionId || '').trim())].filter(([, at]) => at > since).map(([p]) => p);
}

/* ---- delivered-file registry (per session) --------------------------------
 * A recorded file is either a DELIVERABLE (it was attached to a delivery the
 * founder saw → keep) or SCRATCH (recorded but never delivered → temp). markDelivered
 * is called wherever a delivery card is posted, so the two sets stay in sync. Kept in
 * its own <sid>.delivered.json so it survives restarts and can't be confused with the
 * mtime-stamped recordFile registry. */
const deliveredSets = new Map(); // sid -> Set<absPath>
const deliveredPath = (sid) => path.join(CHANNELS_DIR, sid + '.delivered.json');
function loadDeliveredSet(sid) {
  if (deliveredSets.has(sid)) return deliveredSets.get(sid);
  const set = new Set();
  try { const j = JSON.parse(fs.readFileSync(deliveredPath(sid), 'utf8')); if (Array.isArray(j.files)) for (const p of j.files) set.add(String(p)); } catch { /* */ }
  deliveredSets.set(sid, set);
  return set;
}
function saveDeliveredSet(sid, set) { try { fs.writeFileSync(deliveredPath(sid), JSON.stringify({ files: [...set] })); } catch { /* */ } }
function markDelivered(sessionId, paths) {
  const sid = String(sessionId || '').trim(); if (!sid) return;
  const arr = Array.isArray(paths) ? paths : [paths];
  const set = loadDeliveredSet(sid); let changed = false;
  for (const p of arr) { const s = String(p || '').trim(); if (s && !set.has(s)) { set.add(s); changed = true; } }
  if (changed) saveDeliveredSet(sid, set);
}
function deliveredFor(sessionId) { return [...loadDeliveredSet(String(sessionId || '').trim())]; }

/* ---- channel-close file cleanup -------------------------------------------
 * A closing cabin's SCRATCH files pile up in the work root. Keep deliverables; move
 * scratch to a grace-period trash (archive) or hard-remove it (delete). Deliverables on a
 * hard delete also go to trash (grace), never instant loss. RESTORE: nothing is destroyed
 * on archive — anything under <workRoot>/.trash/<sid>-<ts>/ can simply be moved back to
 * where you want it; the GC only purges trash entries older than 30 days.
 * SAFETY — a recorded path is left UNTOUCHED when it is: (b) outside workRoot, (c) also
 * recorded by a still-live channel, (d) office-internal, or already inside .trash. Only
 * files THIS channel recorded are ever considered. Every fs op is guarded. */
const inside = (p, dir) => !!dir && (p === dir || p.startsWith(dir + path.sep));
async function uniqueDest(dir, base) {
  let dest = path.join(dir, base);
  try { await fsp.access(dest); } catch { return dest; } // free
  const ext = path.extname(base), stem = base.slice(0, base.length - ext.length);
  for (let i = 1; i < 1000; i++) { const d = path.join(dir, `${stem}-${i}${ext}`); try { await fsp.access(d); } catch { return d; } }
  return path.join(dir, `${stem}-${Date.now()}${ext}`);
}
async function moveToTrash(absPath, graveDir) {
  if (!graveDir) return;
  try { await fsp.mkdir(graveDir, { recursive: true }); } catch { /* */ }
  const dest = await uniqueDest(graveDir, path.basename(absPath));
  try { await fsp.rename(absPath, dest); }
  catch { try { await fsp.copyFile(absPath, dest); await fsp.unlink(absPath); } catch { /* cross-device or gone */ } }
}
async function writeRestoreNote(trashRoot) {
  const note = path.join(trashRoot, 'README-RESTORE.txt');
  try { await fsp.access(note); return; } catch { /* not there yet */ }
  try { await fsp.mkdir(trashRoot, { recursive: true }); await fsp.writeFile(note,
    'These are scratch files from closed office channels, kept for 30 days before auto-purge.\n' +
    'To restore one, move it out of its <session>-<timestamp> folder back into your work folder.\n', { flag: 'wx' }); } catch { /* */ }
}
async function sweepChannelFiles(sessionId, opts) {
  const sid = String(sessionId || '').trim();
  const o = opts || {};
  const mode = o.mode === 'delete' ? 'delete' : 'archive';
  const workRoot = String(o.workRoot || '');
  const trashRoot = String(o.trashRoot || (workRoot ? path.join(workRoot, '.trash') : ''));
  const live = o.liveWrittenPaths instanceof Set ? o.liveWrittenPaths : new Set();
  const internal = Array.isArray(deps.officeInternalDirs) ? deps.officeInternalDirs : [];
  const result = { kept: [], trashed: [], removed: [], skipped: [] };
  if (!sid || !workRoot) return result;
  const delivered = new Set(deliveredFor(sid));
  const graveDir = trashRoot ? path.join(trashRoot, sid + '-' + Date.now()) : '';
  if (trashRoot) await writeRestoreNote(trashRoot);
  for (const p of filesFor(sid)) {
    try {
      if (!inside(p, workRoot)) { result.skipped.push(p); continue; }              // (b) outside the work root
      if (trashRoot && inside(p, trashRoot)) { result.skipped.push(p); continue; } // already in trash
      if (internal.some((d) => inside(p, d))) { result.skipped.push(p); continue; } // (d) office internal
      if (live.has(p)) { result.skipped.push(p); continue; }                        // (c) a still-live channel wrote it
      if (delivered.has(p)) {                                                       // (a) a deliverable — never scratch it
        if (mode === 'delete') { await moveToTrash(p, graveDir); result.trashed.push(p); } // hard-delete → grace trash
        else result.kept.push(p);                                                  // archive → leave in place
        continue;
      }
      if (mode === 'delete') { try { await fsp.unlink(p); result.removed.push(p); } catch { result.skipped.push(p); } }
      else { await moveToTrash(p, graveDir); result.trashed.push(p); }             // scratch on archive → grace trash
    } catch { result.skipped.push(p); }
  }
  return result;
}
// Purge grace-trash entries (top-level <sid>-<ts> folders) older than maxAgeMs. Safe to
// call on boot + periodically; only ever touches the trash dir.
async function gcTrash(trashRoot, maxAgeMs) {
  const root = String(trashRoot || ''); if (!root) return { purged: 0 };
  const max = Number(maxAgeMs) || 30 * 24 * 60 * 60 * 1000;
  let entries = [];
  try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch { return { purged: 0 }; }
  const now = Date.now(); let purged = 0;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const full = path.join(root, e.name);
    try { const st = await fsp.stat(full); if (now - st.mtimeMs > max) { await fsp.rm(full, { recursive: true, force: true }); purged++; } } catch { /* */ }
  }
  return { purged };
}

/* ----------------------------------------------------------------------------
 * lineToChannelMsgs — the ONE mapping from a parsed transcript entry to channel
 * messages. Shared by the tailer (skipUser:true) and backfill (skipUser:false).
 * `o` is a parsed JSONL entry; content blocks are `b` (mirrors server.js).
 * Returns an array of { kind, from, text, meta? } (no id/seq/ts — append adds those),
 * plus SIDE EFFECT: records Write/Edit file paths into the deliverable registry.
 * ------------------------------------------------------------------------- */
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// The worker's plain one-line progress marker (mirrors server.js STATUS_MARK). A line
// starting with it becomes a channel message of kind 'heartbeat'; the marker itself is
// never shown to the founder.
const STATUS_MARK = '@@STATUS@@';
// STAGE 4: the worker's structured activity marker — `@@STEP@@ {"label":..,"detail":..,"status":..}`.
// Twin of @@STATUS@@/@@CONTRACT@@. DEDUP RULE (documented): @@STEP@@ records an ACTIVITY STEP ONLY
// and is STRIPPED from founder-facing text (NO bubble); @@STATUS@@ stays the heartbeat bubble and
// records NO step. parseStepMarkers is leak-proof: it finds each @@STEP@@, consumes the following
// balanced { } JSON (string-aware, so nested/multiline bodies are fully removed), and returns the
// text with EVERY marker gone — even malformed/unterminated ones (dropped, never leaked).
const STEP_MARK = '@@STEP@@';
function parseStepMarkers(raw) {
  const text = String(raw || '');
  if (text.indexOf(STEP_MARK) < 0) return { steps: [], rest: text }; // fast path — byte-identical when absent
  const steps = [];
  let out = '';
  let i = 0;
  while (i < text.length) {
    const idx = text.indexOf(STEP_MARK, i);
    if (idx < 0) { out += text.slice(i); break; }
    out += text.slice(i, idx); // keep prose before the marker
    let j = idx + STEP_MARK.length;
    while (j < text.length && /\s/.test(text[j])) j++; // skip to an optional JSON object
    if (text[j] === '{') {
      let depth = 0, inStr = false, esc = false, end = -1;
      for (let k = j; k < text.length; k++) {
        const ch = text[k];
        if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; }
        else if (ch === '"') inStr = true;
        else if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) { end = k; break; } }
      }
      if (end >= 0) {
        try { const o = JSON.parse(text.slice(j, end + 1)); if (o && typeof o === 'object' && !Array.isArray(o)) steps.push(o); } catch { /* malformed → dropped, never leaked */ }
        i = end + 1;
        while (i < text.length && (text[i] === '\r' || text[i] === '\n')) i++; // swallow a trailing EOL left by a marker-on-its-own-line
        continue;
      }
      // Unterminated brace (truncated/malformed) → drop the remainder of THIS LINE so no JSON
      // fragment can leak; keep anything on later lines.
      const nl = text.indexOf('\n', j);
      i = (nl < 0) ? text.length : nl + 1;
      continue;
    }
    // Bare @@STEP@@ with no JSON body → drop just the token, keep scanning the rest.
    i = j;
  }
  return { steps, rest: out };
}
// Map a worker @@STEP@@ JSON object to the activitystore event shape. Defensive: only known
// string fields are carried; status is passed through for activitystore.normalize to validate.
function stepToActivity(s) {
  const o = s || {};
  return {
    type: 'step',
    label: typeof o.label === 'string' ? o.label : '',
    detail: typeof o.detail === 'string' ? o.detail : '',
    status: o.status,
    role: o.role != null ? String(o.role) : null,
    who: (o.who && typeof o.who === 'object') ? o.who : null,
    meta: { source: 'step-marker' },
  };
}
// SHARED activity-recording machinery (Stage 4 lead path + Stage 5b specialist path — ONE impl,
// never forked). Parses @@STEP@@ sentinels from an assistant content array + synthesizes a step
// from write-tool calls, funnelling each as an activity event via deps.onActivity. ctx.role/ctx.who
// stamp the lane identity: null for the LEAD's own transcript; the specialist's role key + resolved
// `who` (honouring renames) for a sub-agent, so its steps land in the right tab. DEDUP RULE (same as
// Stage 4): synth fires ONLY when no explicit @@STEP@@ was emitted this message (no double-surface).
// PURE SIDE EFFECT — records only; it never posts a bubble and never mutates any message array, so
// the founder-facing message log is byte-identical whether or not this runs.
function recordAgentActivity(sessionId, content, ctx) {
  ctx = ctx || {};
  const sid = String(sessionId || '').trim();
  if (!sid || !Array.isArray(content) || typeof deps.onActivity !== 'function') return;
  const isInternal = (p) => Array.isArray(deps.officeInternalDirs) && deps.officeInternalDirs.some((d) => p === d || p.startsWith(d + path.sep));
  let stepMarkers = 0; const synth = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string' && b.text) {
      const parsed = parseStepMarkers(b.text);
      for (const stp of parsed.steps) {
        stepMarkers++;
        const ev = stepToActivity(stp);
        if (ctx.role && !ev.role) ev.role = String(ctx.role);
        if (ctx.who && !ev.who) ev.who = ctx.who;
        try { deps.onActivity(sid, ev); } catch { /* fire-and-forget */ }
      }
    } else if (b.type === 'tool_use' && WRITE_TOOLS.has(b.name) && b.input && b.input.file_path && !isInternal(b.input.file_path)) {
      synth.push({ file: path.basename(String(b.input.file_path)), tool: b.name });
    }
  }
  if (stepMarkers === 0 && synth.length) {
    for (const s of synth) {
      try { deps.onActivity(sid, { type: 'step', label: (s.tool === 'Write' ? 'Created ' : 'Edited ') + s.file, role: ctx.role ? String(ctx.role) : null, who: ctx.who || null, meta: { source: 'tool-synth', file: s.file } }); } catch { /* */ }
    }
  }
}
// A dropped-connection / truncated-stream artifact the CLI writes as its (often
// newline-less) FINAL transcript line when a response is cut off. Left as-is it renders as a
// normal reply ("Mark: API Error: Connection closed mid-response…") and — because the tailer
// only flushes it once the CLI resumes on the founder's NEXT query — pops in as a mystery
// instant answer to that new query. We detect it and surface a quiet failure notice instead.
// Tightened to the CLI's actual artifact so a normal reply that merely MENTIONS these
// phrases (e.g. "the earlier draft response above may be incomplete, I'll redo it") is NOT
// misread as a drop. We trust the CLI's own `isApiErrorMessage` flag; otherwise the text
// must BE the standalone artifact — it starts with "API Error:", or IS just the short
// interrupted/incomplete notice — not merely contain the words mid-sentence.
function isStreamErrorText(body) {
  const b = String(body || '').trim();
  if (!b) return false;
  if (/^API Error:\s*(?:Connection closed|.*\b(?:interrupted|incomplete|stream)\b)/i.test(b)) return true;
  if (/^Connection closed mid-response/i.test(b)) return true;
  if (/^The response (?:above|so far) may be incomplete\.?$/i.test(b)) return true;
  if (/^(?:The )?stream (?:disconnected|closed unexpectedly)/i.test(b)) return true;
  if (/^The response was interrupted\b/i.test(b)) return true;
  return false;
}
function cleanBody(text) {
  return stripControlMarkers(String(text || ''))
    .replace(/\r/g, '')
    .trim();
}
// Strip EVERY internal control marker from founder-visible text: @@ASK@@/@@BLOCKED@@ (+ JSON
// payload), @@STATUS@@ (line form), @@HANDBACK@@, and any other @@WORD@@ token — a marker on
// its own line drops the whole line, a marker with a trailing JSON/object drops both, and an
// inline marker drops just the token. Uppercase-only so ordinary prose ("a@@b") is never hit.
function stripControlMarkers(text) {
  return String(text || '')
    .replace(/@@[A-Z][A-Z0-9_]*@@\s*\{[\s\S]*?\}/g, '')   // marker + JSON/object payload (ASK/BLOCKED)
    .replace(/@@[A-Z][A-Z0-9_]*:[^@\n]*@@/g, '')          // marker + inline list payload (DELIVERABLES: a, b)
    .replace(/^[ \t]*@@[A-Z][A-Z0-9_]*@@[^\n]*$/gm, '')   // a whole line that is a marker (+ trailing text, e.g. STATUS)
    .replace(/@@[A-Z][A-Z0-9_]*@@/g, '');                 // any remaining inline marker token (HANDBACK etc.)
}
// A code-dense line the founder must never see: function signatures, declarations,
// bare calls, returns, symbol-heavy fragments, JSON object literals.
function isCodeDense(t) {
  if (/=>|\bfunction\b\s*\w*\s*\(|\}\s*;?\s*$/.test(t) && /[(){};=]/.test(t)) return true;
  if (/\b(?:var|let|const)\s+[\w$]+\s*=/.test(t) && /[;{}()]/.test(t)) return true;
  if (/^[\w.$]+\s*\([^)]*\)\s*[;{]?\s*$/.test(t)) return true;      // bare call/def line
  if (/\breturn\b[^.]*[;{}]/.test(t)) return true;
  if (/\{[^}]*\d+\s*:\s*[^}]+\}/.test(t)) return true;             // {1:522, ...} object literal
  const syms = (t.match(/[{}\[\];=<>|&]/g) || []).length;
  if (syms >= 4 && syms / t.length > 0.12) return true;           // symbol density
  return false;
}
// ---- INLINE technical-token detectors (anywhere in a line, not just start) ----
// Code-file extensions we treat as a technical reference when attached to a name/path.
const FILE_EXT = 'js|ts|jsx|tsx|mjs|cjs|json|jsonl|sh|bash|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|css|scss|less|html|htm|xml|yml|yaml|toml|ini|env|sql|php|lua';
const FILE_EXT_RE = new RegExp('\\b[\\w-]+\\.(?:' + FILE_EXT + ')\\b');
// "server.js:1737", "fleet-office/server.js:1737", "liveworker.js:55-60", "file.ext:12-34"
const FILE_LINE_RE = /[\w./~-]*[\w-]\.[a-zA-Z]{1,6}:\d+(?:\s*[-–]\s*\d+)?/;
function stripUrls(t) { return String(t || '').replace(/https?:\/\/\S+/g, ' '); }
function hasFileLineRef(t) { return FILE_LINE_RE.test(t); }
function hasBarePath(t) {
  if (/~\/|\.claude\/|\.codex\//.test(t)) return true; // purity-allow: junk-line heuristic — hides engine-home paths a worker might emit from the founder's view (not engine coupling)
  if (new RegExp('(?:[\\w.-]+\\/)+[\\w.-]+\\.(?:' + FILE_EXT + ')\\b').test(t)) return true; // dir/dir/file.ext
  if (/(?:[\w.-]+\/){2,}[\w.-]+/.test(t)) return true;                         // a/b/c multi-segment path
  return false;
}
function inlineCodeSpans(t) { return (String(t).match(/`[^`]+`/g) || []).length; }
// A LINE is junk if it's code-dense OR carries a file:line ref OR a bare code path OR ≥2
// inline `code` spans OR a single inline-code span that itself holds a ref/call/flag.
function isJunkLine(t) {
  if (!t) return false;
  const u = stripUrls(t);
  if (hasFileLineRef(u)) return true;
  if (isCodeDense(u)) return true;
  if (hasBarePath(u)) return true;
  const spans = inlineCodeSpans(t);
  if (spans >= 2) return true;
  if (spans >= 1 && /`[^`]*(?:\([^`]*\)|--\w|:\d|\/\w|\.[a-z]{1,5}\b|\[|\{)[^`]*`/.test(t)) return true;
  if (FILE_EXT_RE.test(u) && /[(){}\[\]:]|--\w|\bspawn\b|\bexecFile\b/.test(u)) return true;
  return false;
}
// Remove inline technical tokens from a line we're KEEPING (call syntax, arg arrays,
// object literals, --flags, ENV_VARS, bare file & file:line refs). URLs are protected.
function stripInlineTech(s) {
  const urls = [];
  let x = String(s).replace(/https?:\/\/\S+/g, (m) => { urls.push(m); return ' ' + (urls.length - 1) + ' '; });
  x = x
    .replace(/`([^`]*)`/g, (m, inner) => (/[(){}\[\];:]|--\w|\.[a-z]{1,6}\b|\/\w|@@/.test(inner) ? '' : inner)) // techy inline code → drop, plain → unwrap
    .replace(new RegExp(FILE_LINE_RE.source, 'g'), '')                          // file:line refs
    .replace(new RegExp('(?:[\\w.-]+\\/)+[\\w.-]+\\.(?:' + FILE_EXT + ')\\b', 'g'), '') // dir/dir/file.ext paths
    // NOTE: a BARE filename (home.html) is NOT stripped — a founder naming a page/file in
    // prose is legitimate; only true code paths/refs/tokens are removed. (Review fix #2.)
    .replace(/\b[A-Za-z_]\w*\((?:[^()]{0,80})\)/g, '')                          // call syntax spawn(...), foo(bar)
    .replace(/\[[^\]]*['"][^\]]*\]/g, '')                                        // arg arrays ['-p', …]
    .replace(/\{[^{}]*:[^{}]*\}/g, '')                                           // object literals {type:'user'}
    .replace(/(^|\s)--[a-zA-Z][\w-]*/g, '$1')                                    // --flags
    .replace(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g, '')                              // ENV_VARS (must contain _)
    .replace(/\s+([,.;:])/g, '$1').replace(/[ \t]{2,}/g, ' ');
  return x.replace(/ (\d+) /g, (m, i) => urls[Number(i)] || '');
}
// Developer-jargon vocabulary (bounded) for the conceptual-wall catch. A bare word here is
// NOT enough — we require several DISTINCT terms in a long block (see isJargonWall).
const JARGON_RE = /\b(?:authentication|authorization|middleware|seriali[sz]e[drs]?|deseriali[sz]e[drs]?|cach(?:e[drs]?|ing)|hydrat(?:e[ds]?|ing|ion)|datastore|marshall?(?:ed|ing)?|pipeline|payload|schema|orm|namespace|runtime|mutex|semaphore|callback|webhook|middleware|entit(?:y|ies)|token[s]?|session[s]?|thread\s?pool|async|coroutine|kubernetes|dockeri[sz]ed|microservice[s]?|endpoint[s]?|query\s?planner)\b/gi;
// A line/bullet carries a REAL code signal — a file:LINE ref, a dir/dir PATH, call syntax,
// arg array, --flag, ENV_CONST, or code-char density. A bare filename in prose (home.html)
// is deliberately NOT a signal on its own — it's how a founder names a page.
function hasCodeSignal(t) {
  const u = stripUrls(t);
  if (hasFileLineRef(u)) return true;
  if (hasBarePath(u)) return true;
  if (/\b[A-Za-z_]\w*\([^)]*\)/.test(u)) return true;          // call syntax foo(...)
  if (/\[[^\]]*['"][^\]]*\]/.test(u)) return true;             // arg array ['-p', …]
  if (/(?:^|\s)--[a-zA-Z][\w-]*/.test(u)) return true;         // --flag
  if (/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/.test(u)) return true;    // ENV_CONST
  if (isCodeDense(u)) return true;
  return false;
}
// A LONG conceptual wall of developer jargon with NO code tokens — collapse conservatively.
// Requires a long, low-bullet block AND ≥4 DISTINCT jargon terms so normal business prose
// (which never stacks 4 of these) is never eaten. If unsure, we leave it alone.
function isJargonWall(text) {
  const s = String(text || '');
  if (s.length < 300) return false;
  const bullets = (s.match(/^\s*(?:[-*•]|\d+[.)])\s/gm) || []).length;
  if (bullets > 2) return false;                               // a real list — not a wall
  const hits = s.match(JARGON_RE) || [];
  const distinct = new Set(hits.map((w) => w.toLowerCase().replace(/(?:e?[ds]|ing|ion|es)$/, '')));
  return distinct.size >= 4;
}
// WHOLE-MESSAGE heuristic: is this an investigation/"findings" DUMP we should collapse to
// one human line rather than salvage bullet-by-bullet? True when ≥3 CODE-SIGNAL bullets, or
// >40% of non-empty lines are junk, or a "findings" report with several junk lines, or a long
// jargon wall. A bullet that merely NAMES a file (home.html) is NOT a code-signal bullet.
function isTechnicalDump(text) {
  const orig = String(text || '');
  if (isJargonWall(orig)) return true;
  const lines = orig.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3) return false;
  let junk = 0, refBullets = 0;
  for (const l of lines) {
    if (isJunkLine(l)) junk++;
    if (/^(?:[-*•]|\d+[.)])\s/.test(l) && hasCodeSignal(l)) refBullets++;
  }
  if (refBullets >= 3) return true;
  if (junk / lines.length > 0.4) return true;
  if (/\bfindings?\b/i.test(text) && junk >= 3) return true;
  return false;
}
// Strip everything a NON-TECHNICAL founder must never see from a worker's chat text:
// fenced code, pipe tables, line-refs, signatures, terminal/log/stack lines, AND inline
// file:line/path/code tokens. A whole technical DUMP collapses to one human line. Genuine
// prose, bullets, bold, headings, links survive. Runs AFTER cleanBody (marker stripping).
// A SHORT runnable command / snippet the founder must copy or run: a few lines at most and
// compact. These are KEPT verbatim in chat (in a fenced block) instead of being scrubbed away —
// the one code exception a non-technical founder legitimately needs in hand (e.g. a terminal fix).
function isShortCmdBlock(code) {
  const body = String(code || '').replace(/\r/g, '').trim();
  if (!body) return false;
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length > 4) return false;   // a few lines at most
  if (body.length > 240) return false;  // short
  return true;
}
function founderScrub(text, hasFile, opts) {
  // Belt-and-suspenders: never let an internal control marker (@@HANDBACK@@ etc.) survive into
  // a scrubbed, founder-facing outcome/recap even if the caller passed raw worker text.
  const orig0 = stripControlMarkers(String(text || ''));
  // Pull SHORT command/snippet blocks OUT before any scrub, park them behind a sentinel that
  // survives line-filtering and inline stripping, and restore them verbatim at the very end.
  // Long code blocks are still dropped wholesale by the fenced-block strip below.
  const cmds = [];
  const orig = orig0.replace(/```[^\n]*\n?([\s\S]*?)```/g, (m, inner) => {
    if (isShortCmdBlock(inner)) { cmds.push(String(inner).replace(/\s+$/, '').replace(/^\n+/, '')); return '\nzzcmd' + (cmds.length - 1) + 'zz\n'; }
    return '\n';
  });
  const restoreCmds = (str) => String(str).replace(/zzcmd(\d+)zz/g, (m, i) => (cmds[Number(i)] != null ? '\n```\n' + cmds[Number(i)] + '\n```\n' : ''));
  // neverCollapse: a DELIVERY/COMPLETION/final-summary message must always keep a readable
  // human outcome line — it is NEVER swallowed whole into the "technical details hidden"
  // placeholder. We still strip code/tables/inline refs inside it; if nothing readable
  // survives we return '' so the caller can fall back to a generic done line.
  const neverCollapse = !!(opts && opts.neverCollapse);
  // Whole-message collapse: a findings/technical dump is replaced ENTIRELY, not salvaged.
  if (!neverCollapse && isTechnicalDump(orig)) {
    const base = hasFile
      ? 'Mapped how this works under the hood — full technical notes are saved to a file.'
      : 'Looked into how this works — the detailed notes are in the working file.';
    return cmds.length ? base + '\n\n' + cmds.map((c) => '```\n' + c + '\n```').join('\n') : base;
  }
  const hadCode = /```/.test(orig0) || /^[ \t]*\|.*\|/m.test(orig0);
  // 1) fenced code blocks — any language incl bare ``` — removed wholesale (multi-line).
  let s = orig.replace(/```[\s\S]*?```/g, '\n').replace(/```[\s\S]*$/g, '\n');
  const kept = [];
  for (const ln of s.split('\n')) {
    const t = ln.trim();
    if (!t) { kept.push(''); continue; }
    if (/^\|.*\|/.test(t)) continue;                                // pipe-table row
    if (/^[\s|:_-]{3,}$/.test(t) && /[|:-]/.test(t)) continue;      // md separator row
    if (/^(?:at\s+)?lines?\s+~?\d+(?:\s*[-–]\s*\d+)?\b/i.test(t)) continue; // bare line-ref
    if (/^(?:at\s+line\b|line\s+\d)/i.test(t)) continue;
    if (isCodeDense(t)) continue;                                   // signatures/declarations
    if (isJunkLine(t)) continue;                                    // inline file:line / path / code-dense bullet
    if (/^\s*[$>#]\s+\S/.test(ln) && /[\/\\.]/.test(t)) continue;   // terminal/log line
    if (/^(?:Error:|Traceback\b|\s+at\s+\S+.*:\d+:\d+|@@\s.*\s@@)/.test(t)) continue; // stack/hunk
    kept.push(ln);
  }
  s = kept.join('\n');
  // strip inline tech parentheticals: "(JS, lines ~1404-1487)", "(lines 87)", "(see line 90)"
  s = s.replace(/\s*\([^()]*\b(?:lines?|line)\s+~?\d[^()]*\)/gi, '');
  s = s.replace(/\s*\((?:JS|TS|JSON|HTML|CSS|SQL|PY|Python|Node)[^()]{0,40}\)/gi, '');
  // strip INLINE bare line refs mid-sentence: "lines 1404-1487", "line 87", "at line 87:12", "at 1490"
  s = s.replace(/\bat\s+line\s+~?\d+(?::\d+)?(?:\s*[-–]\s*\d+(?::\d+)?)?/gi, '');
  s = s.replace(/\b(?:lines?|line)\s+~?\d+(?::\d+)?(?:\s*[-–]\s*\d+(?::\d+)?)?/gi, '');
  s = s.replace(/\bat\s+~?\d{3,}(?::\d+)?(?:\s*[-–]\s*\d+)?\b/gi, '');
  // tidy what the removal left behind so the sentence still reads naturally
  s = s.replace(/\b(?:at|around|near)\s+(?=[,.;])/gi, '')  // dangling "at "/"around " lead-in
       .replace(/:\s*,\s*/g, ': ').replace(/,\s*,/g, ', ') // colon/doubled dangling commas
       .replace(/\s+([,.;:])/g, '$1').replace(/([,;])\s*\./g, '.').replace(/ {2,}/g, ' ');
  // strip any INLINE technical tokens the line-filter kept (they live mid-prose)
  s = s.split('\n').map((ln) => (ln.trim() ? stripInlineTech(ln) : ln)).join('\n');
  s = s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  // Too thin (mostly WAS code) → one compact human line, never a raw husk.
  const meat = s.replace(/[\s>*#\-•.]+/g, '');
  if ((!s || (hadCode && meat.length < 16)) && !cmds.length) {
    // For a delivery/completion, never emit a husk placeholder — return '' so the caller
    // synthesizes a real "All done — <title>" line instead.
    if (neverCollapse) return '';
    return hasFile ? 'Shared the working details in a file — open it above.' : 'Details are in the working notes.';
  }
  return restoreCmds(s);
}
// Honesty guard: a "done/delivered/shipped/finished/✅" claim only stands with a REAL
// deliverable file. With nothing saved, soften the outcome line to "ready for your review".
function doneGate(text, hasFile) {
  const s = String(text || '');
  if (hasFile || !s) return s;
  if (!/(^|\W)(?:✅|done|delivered|shipped|finished|complete[d]?)(\W|$)/i.test(s)) return s;
  const lines = s.split('\n');
  const i = lines.findIndex((l) => l.trim());
  if (i < 0) return s;
  const raw = lines[i];
  // Form A: leading "✅ Done — X" / "Delivered: X" → "X — ready for your review."
  let m = raw.replace(/^\s*(?:✅|✔️?|☑️?)?\s*(?:all\s+)?(?:done|delivered|shipped|finished|complete[d]?)\b\s*[—\-:.]*\s*/i, '');
  if (m !== raw && m.trim()) {
    m = m.trim();
    lines[i] = m.charAt(0).toUpperCase() + m.slice(1).replace(/[.!\s]*$/, '') + ' — ready for your review.';
    return lines.join('\n');
  }
  // Form B: "X is/has been done/delivered/shipped" → "X is ready for your review".
  const b = raw.replace(/\b(?:is|are|has been|have been)\s+(?:now\s+)?(?:done|delivered|shipped|finished|complete[d]?)\b/i, 'is ready for your review').replace(/^\s*✅\s*/, '');
  if (b !== raw) { lines[i] = b; return lines.join('\n'); }
  return s; // couldn't safely rewrite — leave untouched
}
// Pull the founder-facing sentence out of a @@STATUS@@ progress line.
function extractStatusLine(raw) {
  const after = String(raw || '').split(STATUS_MARK).slice(1).join(STATUS_MARK);
  const line = after.split('\n').map((s) => s.trim()).find(Boolean) || '';
  return line.replace(/\r/g, '').replace(/^[-–—:\s]+/, '').trim().slice(0, 240);
}
// Leaked agent/system-prompt boilerplate + meta-thinking preamble detector. A specialist
// sub-agent's transcript sometimes carries its OWN system prompt (skills preamble, role
// framing) or an internal "let me start by understanding…" thinking preamble as assistant
// text. Neither is ever a founder-facing message. If ANY line trips a fingerprint we DROP
// the whole message — the office must never post system-prompt/meta chatter to the founder.
// Kept deliberately broad on boilerplate, but role/meta patterns are role-anchored so normal
// prose ("You are all set", "Landing page is live…") is NOT nuked.
function isSystemLeak(text) {
  const s = String(text || '');
  if (!s.trim()) return false;
  const BOILER = [
    /only skills explicitly listed/i,
    /treat any skill\s+not in this list/i,
    /skills?\s+(?:are\s+)?(?:not\s+)?available in this environment/i,
    /do not use emoji/i,
    /keep to a professional register/i,
    /trust the guidance in these skills/i,
    /you run the founder'?s office/i,
    /\byou are the lead of a small team\b/i,
    /overarching goal/i,
    /delegate to your team/i,
    /assemble your team/i,
    // "You are the/a <role>" — role-anchored so real prose starting "you are" survives.
    /\byou are (?:the|an?)\s+(?:lead|founder|ceo|chief|designer|engineer|builder|developer|copywriter|writer|analyst|researcher|reviewer|qa|marketer|marketing|strateg\w*|specialist|growth|sales|devops|operations?|ops|finance|security|compliance|seo|aeo|content|support|delivery|product)\b/i,
  ];
  const META = [
    /^(?:let me|i'?ll|i will|i should|first,?\s+i|let's|let us)\s+(?:start|begin|look|check|understand|read|explore|dig|investigate|examine|review|design)\b/i,
    /let me start by understanding/i,
    /here'?s (?:my|the) plan\b/i,
    /i need to (?:understand|look|read|check|explore|investigate)\b/i,
  ];
  for (const ln of s.split('\n')) {
    const t = ln.trim();
    if (!t) continue;
    for (const re of BOILER) if (re.test(t)) return true;
    for (const re of META) if (re.test(t)) return true;
  }
  return false;
}
function lineToChannelMsgs(o, opts) {
  const sid = opts && opts.sessionId;
  const out = [];
  if (!o || typeof o !== 'object') return out;
  const c = o.message && o.message.content;

  if (o.type === 'assistant' && Array.isArray(c)) {
    // Does a REAL (non-office-internal) deliverable exist for this channel? Count files
    // written THIS turn (text usually precedes the tool_use, so the registry may not yet
    // have them) plus any previously recorded. Feeds the scrub husk-line + the done-gate.
    const isInternal = (p) => Array.isArray(deps.officeInternalDirs) && deps.officeInternalDirs.some((d) => p === d || p.startsWith(d + path.sep));
    const filesInTurn = c.some((x) => x && x.type === 'tool_use' && WRITE_TOOLS.has(x.name) && x.input && x.input.file_path && !isInternal(x.input.file_path));
    const hasDeliverable = filesInTurn || (sid ? filesFor(sid).length > 0 : false);
    // STAGE 4/5b: record the LEAD's @@STEP@@ steps + write-tool synth into the activity stream (role
    // null → lead lane) via the SHARED recordAgentActivity machinery — the SAME impl the sub-agent
    // path uses. Pure side effect: records only, never touches `out`, so the message log stays
    // byte-identical with or without the hook. (Below we still STRIP @@STEP@@ per text block so the
    // marker can never leak into a founder bubble.)
    if (sid) recordAgentActivity(sid, c, {});
    for (const b of c) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && b.text && b.text.trim()) {
        // STRIP @@STEP@@ from the text BEFORE any founder-facing processing so the marker (incl.
        // malformed / multiline / mid-prose) can NEVER leak into a bubble. @@STEP@@ renders NO bubble
        // (recorded as activity above). No @@STEP@@ present → `rest` is byte-identical to b.text.
        const raw = parseStepMarkers(b.text).rest;
        if (!raw.trim()) continue; // block was ONLY @@STEP@@ marker(s) → no message bubble
        if (o.isApiErrorMessage || isStreamErrorText(raw)) {
          // Never show a dropped-stream artifact as a reply — map it to the failure card
          // (Bug 3c) with a plain, reassuring line. meta.streamError lets the tailer dedup it.
          out.push({ kind: 'failed', from: 'lead', text: 'The team’s previous reply was cut off — the connection dropped. Nothing on your end; ask again and they’ll pick up where they left off.', meta: { snag: true, streamError: true } });
        } else if (/@@ASK@@/.test(raw)) {
          // deps.extractAsk returns null for a merely-informational/optional @@ASK@@ (guarded
          // upstream) — in that case DON'T raise a decision; render it as a normal update,
          // keeping the wording visible even if the ask line was the whole message.
          const a = deps.extractAsk(raw);
          if (a) {
            out.push({ kind: 'question', from: 'lead', text: a.question || cleanBody(raw), meta: { options: a.options || [] } });
          } else {
            let body = cleanBody(raw);
            if (!body) { const m = raw.match(/@@ASK@@\s*(\{[\s\S]*?\})/); try { body = (m && JSON.parse(m[1]).question) || ''; } catch { body = ''; } }
            if (body && !isSystemLeak(body)) {
              body = doneGate(founderScrub(body, hasDeliverable), hasDeliverable);
              if (body && !isSystemLeak(body)) out.push({ kind: 'update', from: 'lead', text: body });
            }
          }
        } else if (/@@BLOCKED@@/.test(raw)) {
          const bl = deps.extractBlocked(raw) || { need: cleanBody(raw), how: '' };
          out.push({ kind: 'blocked', from: 'lead', text: bl.need || cleanBody(raw), meta: { how: bl.how || '', options: [] } });
        } else if (raw.indexOf(STATUS_MARK) >= 0) {
          // Worker's own periodic progress line → a plain 'heartbeat' the founder reads.
          const line = extractStatusLine(raw);
          if (line) out.push({ kind: 'heartbeat', from: 'lead', text: line, meta: { heartbeat: true } });
        } else {
          let body = cleanBody(raw);
          // Drop a leaked SYSTEM PROMPT / meta-thinking preamble entirely (isSystemLeak),
          // but keep a legit reply that merely starts "You are" ("You are all set…") — those
          // are role-anchored out of the detector. Check both raw + post-scrub.
          if (body && !isSystemLeak(body)) {
            body = doneGate(founderScrub(body, hasDeliverable), hasDeliverable);
            if (body && !isSystemLeak(body)) out.push({ kind: 'update', from: 'lead', text: body });
          }
        }
      } else if (b.type === 'tool_use' && b.name === 'Agent' && b.input && b.input.subagent_type) {
        // The lead brought a specialist in — announce it with the specialist's own name
        // and role, so the founder SEES the team assembling (not one anonymous voice).
        const who = deps.resolvePerson ? deps.resolvePerson(b.id, b.input.subagent_type) : null;
        const label = who ? `${who.icon ? who.icon + ' ' : ''}${who.name} (${who.role})` : String(b.input.subagent_type);
        const desc = cleanBody(String(b.input.description || '')).slice(0, 120);
        out.push({ kind: 'step', from: 'lead', icon: '👋', text: `${label} picked this up${desc ? ' — ' + desc : ''}`, meta: { who, agentId: b.id } });
      } else if (b.type === 'tool_use' && WRITE_TOOLS.has(b.name) && b.input && b.input.file_path) {
        if (sid) recordFile(sid, b.input.file_path); // deliverable evidence — no message (synth handled by recordAgentActivity above)
      }
    }
    return out;
  }

  if (o.type === 'user') {
    if (opts && opts.skipUser) return out; // tailer path — founder messages enter at API time
    // backfill path — import the founder's real words, stripped of office plumbing.
    let text = typeof c === 'string' ? c : (Array.isArray(c) ? c.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : '');
    if (!text || !text.trim()) return out;
    if (/^\s*<(command-|local-command|system-reminder|task-notification)/.test(text)) return out;
    if (/OVERARCHING GOAL|specialists? (are )?available|Delegate to your team/i.test(text) && text.length > 500) return out;
    const unwrapped = deps.unwrapFounderMessage(text);
    const { text: withoutAttach, files } = deps.extractAttachClause(unwrapped);
    const body = cleanBody(withoutAttach);
    if (body || (files && files.length)) out.push({ kind: 'chat', from: 'founder', text: body, files: files || [] });
    return out;
  }

  return out;
}

/* Deduped question: skip if the channel's last question already has this text. */
async function lastKindText(sid, kind) {
  const e = await load(sid);
  for (let i = e.messages.length - 1; i >= 0; i--) { const m = e.messages[i]; if (m.kind === kind) return m.text; if (m.kind === 'update' || m.kind === 'chat' || m.kind === 'delivery') break; }
  return null;
}

/* One-time import of a pre-existing transcript into the store, full history (from
 * offset 0, no truncation — deliberately NOT buildChannelMessages, which caps at
 * the last 220KB and truncates bodies). Opening message first, marker last. */
const readline = require('readline');
async function ensureBackfill(sessionId, ctx) {
  const sid = String(sessionId || '').trim();
  if (!sid || has(sid)) return; // already have a log
  const transcriptPathFor = (ctx && ctx.transcriptPathFor) || deps.transcriptPathFor;
  const file = await transcriptPathFor(sid);
  const opening = ctx && ctx.opening; // { text, ts }
  // Create the file up front so a concurrent open doesn't double-backfill.
  try { await fsp.writeFile(jsonlPath(sid), '', { flag: 'wx' }); } catch { return; } // someone else won the race
  cache.set(sid, { messages: [], seq: 0 });
  if (opening && opening.text) await append(sid, { kind: 'chat', from: 'founder', text: String(opening.text), ts: opening.ts || undefined, meta: { opening: true } }, { silent: true });
  if (file) {
    await new Promise((resolve) => {
      const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
      const queue = [];
      rl.on('line', (line) => {
        const s = line.trim(); if (!s) return;
        let o; try { o = JSON.parse(s); } catch { return; }
        const ts = o.timestamp ? Date.parse(o.timestamp) : undefined;
        for (const m of lineToChannelMsgs(o, { sessionId: sid, skipUser: false })) queue.push({ ...m, ts });
      });
      rl.on('close', async () => { for (const m of queue) await append(sid, m, { silent: true }); resolve(); });
      rl.on('error', resolve);
    });
  }
  await append(sid, { kind: 'system', from: 'system', text: '(history imported)', meta: { backfilled: true } }, { silent: true });
}

module.exports = {
  init, append, list, latestSeq, oldestSeq, count, has, remove, supersedeLast,
  recordFile, filesFor, filesSince, beginTurn, turnWrites, turnBaselineDiff, lineToChannelMsgs, lastKindText, ensureBackfill,
  markDelivered, deliveredFor, sweepChannelFiles, gcTrash,
  founderScrub, doneGate, isTechnicalDump, isJunkLine, isSystemLeak,
  parseStepMarkers, stepToActivity, recordAgentActivity,
  CHANNELS_DIR,
};
