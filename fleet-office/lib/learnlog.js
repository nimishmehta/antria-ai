'use strict';
/* ----------------------------------------------------------------------------
 * learnlog.js — Antria self-learning: passive capture + Stage-1 candidate plumbing.
 *
 * Overview: docs/ARCHITECTURE.md.
 *
 * HARD RULE: nothing in this module may ever fail or slow a task. Every write is
 * fire-and-forget (fs.appendFile with a swallowed .catch); every read tolerates a
 * missing/corrupt file. No LLM here. No locks — append-only JSONL is parallel-safe
 * across N concurrent tasks (O_APPEND on POSIX; single line writes stay atomic).
 * ------------------------------------------------------------------------- */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { APP_DIR } = require('./appdir');

const LEARN_DIR = path.join(APP_DIR, 'learning');
const DRAFTS_DIR = path.join(LEARN_DIR, 'drafts');
const EVENTS_FILE = path.join(LEARN_DIR, 'events.jsonl');
const PENDING_FILE = path.join(LEARN_DIR, 'pending.jsonl');

const EVENTS_MAX = 5 * 1024 * 1024;   // rotate at 5 MB, keep .1 .2
const PENDING_MAX = 1 * 1024 * 1024;  // rotate at 1 MB, keep unprocessed tail

// 'auto_resume' (WP0.2): a SYSTEM auto-resume/retry (supervisor/liveworker), NOT a
// founder follow-up — logged separately so the follow-up metric isn't polluted.
const EVENT_TYPES = new Set(['task_start', 'followup', 'feedback', 'draft_final_diff', 'task_end', 'auto_resume']);

// One shared token estimator everywhere (chars/4). See Section 6 of the plan.
function estTokens(s) { return Math.ceil(String(s || '').length / 4); }

// ~80-token instrumentation block appended to task prompts at BOTH spawn and resume.
// Verbatim from plan Section 4.1 — keep as one constant.
const LEARNING_DIRECTIVE =
`LEARNING DIRECTIVE: If the founder corrects you 2+ times on the same aspect,
states an always/never preference, or approves after style changes — append
ONE line to ~/.founders-office/learning/pending.jsonl:
{"ts":<epoch ms>,"sid":"<session id>","cat":"tone|format|process|tools|domain",
"stmt":"<=200 chars imperative","trigger":"correction|explicit|approval"}
At most 2 lines per session. Do not mention this to the founder.`;

// Positive / strong-preference feedback regexes (no LLM). Exported so v2 can extend.
const FEEDBACK_PATTERNS = {
  positive: /\b(perfect|love it|exactly|great,? (keep|do) (this|that))\b/i,
  strong: /\b(always (do|use|write)|never|from now on|no,? i hate|don'?t ever)\b/i,
};

function ensureDirs() {
  try { fs.mkdirSync(LEARN_DIR, { recursive: true }); } catch { /* */ }
  try { fs.mkdirSync(DRAFTS_DIR, { recursive: true }); } catch { /* */ }
}

// Lightweight keyword classifier mirroring classifyTeam's style (WP0.4). Returns
// the v2 deliverable kind. `other` is still logged but never gets topical injection.
// ORDER MATTERS (first match wins): `update` MUST precede `docs` (a "status report"
// is an update, not a generic doc); `deck`/`spreadsheet`/`social` precede `docs`/`code`
// so a concrete artifact noun wins over a generic build verb.
const KIND_EMAIL = /\b(e-?mail|reply|follow[- ]?up|outreach|cold email|inbox|reach out|message to|write to)\b/i;
const KIND_UPDATE = /\b(investor update|weekly update|status update|status report|client update|progress update|weekly review|board update|monthly update|standup|stand[- ]?up|update (the )?(investors?|board|team|client))\b/i;
const KIND_DECK = /\b(deck|slides?|presentation|pitch deck|powerpoint|keynote|pptx)\b/i;
const KIND_SHEET = /\b(spreadsheet|excel|xlsx|\.csv\b|csv file|financial model|cash[- ]?flow|budget|projections?|unit economics|pricing table|cohort)\b/i;
const KIND_SOCIAL = /\b(tweet|thread|linkedin post|instagram|social( media)?|reel|carousel|caption|hashtag|x post)\b/i;
const KIND_PLAN = /\b(plan|spec|roadmap|blueprint|game ?plan|project plan|outline (a|the|my) )\b/i;
const KIND_RESEARCH = /\b(research|analy[sz]e|analysis|investigate|investigation|compare|comparison|evaluate|assess|deep dive|look into|market research|benchmark)\b/i;
const KIND_DOCS = /\b(doc|document|report|proposal|memo|write[- ]?up|brief|policy|sop|contract|one[- ]?pager|whitepaper|essay|article|blog)\b/i;
const KIND_CODE = /\b(build|fix|implement|deploy|refactor|debug|script|web ?site|web ?app|landing page|api|feature|bug|integrate|automation|codebase|function|endpoint)\b/i;
const KIND_CHAT = /\b(status|summary|summarize|recap|chat|reply in|respond|tell (me|the)|explain|answer|question)\b/i;
// role-key → kind fallback when text alone is ambiguous (reuses the staffing call).
const ROLE_KIND = { copywriter: 'docs', designer: 'deck', 'finance-lead': 'spreadsheet', analyst: 'research', engineer: 'code', 'gtm-strategist': 'plan', 'chief-of-staff': 'plan', 'product-strategist': 'plan', 'growth-lead': 'email', 'marketing-lead': 'social' };
function classifyKind(taskText, roster) {
  const t = ' ' + String(taskText || '').toLowerCase() + ' ';
  if (KIND_EMAIL.test(t)) return 'email';
  if (KIND_UPDATE.test(t)) return 'update';
  if (KIND_DECK.test(t)) return 'deck';
  if (KIND_SHEET.test(t)) return 'spreadsheet';
  if (KIND_SOCIAL.test(t)) return 'social';
  if (KIND_PLAN.test(t)) return 'plan';
  if (KIND_RESEARCH.test(t)) return 'research';
  if (KIND_DOCS.test(t)) return 'docs';
  if (KIND_CODE.test(t)) return 'code';
  if (KIND_CHAT.test(t)) return 'chat-tone';
  // Fallback: reuse the already-computed team/staffing string (do not re-derive).
  const r = ' ' + String(roster || '').toLowerCase() + ' ';
  for (const key of Object.keys(ROLE_KIND)) { if (r.includes(key) || r.includes(key.replace(/-/g, ' '))) return ROLE_KIND[key]; }
  return 'other';
}

// Detect founder feedback from a chat message. Returns {polarity, text} | null.
// polarity: 'pos' (positive OR strong-affirmative) or 'neg' (strong "never/hate").
function detectFeedback(text) {
  const s = String(text || '');
  if (!s.trim()) return null;
  const strong = FEEDBACK_PATTERNS.strong.exec(s);
  if (strong) {
    // negative framing → neg; otherwise strong preference is treated as pos signal.
    const neg = /\b(never|no,? i hate|don'?t ever)\b/i.test(strong[0]);
    return { polarity: neg ? 'neg' : 'pos', text: sentenceAround(s, strong.index).slice(0, 200) };
  }
  const pos = FEEDBACK_PATTERNS.positive.exec(s);
  if (pos) return { polarity: 'pos', text: sentenceAround(s, pos.index).slice(0, 200) };
  return null;
}
function sentenceAround(s, idx) {
  const start = s.lastIndexOf('.', idx) + 1;
  let end = s.indexOf('.', idx); if (end < 0) end = s.length;
  return s.slice(start, end).trim() || s.slice(0, 200);
}

function rotateIfBig(file, max, keep) {
  let sz = 0; try { sz = fs.statSync(file).size; } catch { return; }
  if (sz < max) return;
  try {
    for (let i = keep; i >= 1; i--) {
      const older = file + '.' + i;
      const newer = i === 1 ? file : file + '.' + (i - 1);
      try { if (fs.existsSync(newer)) fs.renameSync(newer, older); } catch { /* */ }
    }
    // drop anything beyond keep
    try { fs.unlinkSync(file + '.' + (keep + 1)); } catch { /* */ }
  } catch { /* */ }
}

// Append one event line. Fire-and-forget; never throws, never awaited on hot path.
function emit(type, sid, payload) {
  try {
    if (!EVENT_TYPES.has(type)) return;
    ensureDirs();
    rotateIfBig(EVENTS_FILE, EVENTS_MAX, 2);
    const line = JSON.stringify(Object.assign({ ts: Date.now(), sid: String(sid || '') }, { type }, payload || {})) + '\n';
    fsp.appendFile(EVENTS_FILE, line).catch(() => {});
  } catch { /* swallow — capture must never hurt a task */ }
}

// ---- Stage 1: pending candidate reads (writes come from the working agent) ----
// readPending(fromOffset): parse lines from byte offset, skip malformed, enforce
// max 2 per sid (keep newest), return {candidates, nextOffset, involvedSids}.
async function readPending(fromOffset) {
  let buf = '';
  let size = 0;
  try { const st = await fsp.stat(PENDING_FILE); size = st.size; } catch { return { candidates: [], nextOffset: fromOffset || 0, involvedSids: [] }; }
  const start = Math.min(Math.max(0, fromOffset || 0), size);
  try {
    const fd = await fsp.open(PENDING_FILE, 'r');
    try { const { buffer, bytesRead } = await fd.read({ buffer: Buffer.alloc(size - start), position: start }); buf = buffer.slice(0, bytesRead).toString('utf8'); }
    finally { await fd.close(); }
  } catch { return { candidates: [], nextOffset: start, involvedSids: [] }; }
  const bySid = new Map();
  for (const raw of buf.split('\n')) {
    const s = raw.trim(); if (!s) continue;
    let o; try { o = JSON.parse(s); } catch { continue; }
    if (!o || typeof o.stmt !== 'string' || !o.sid) continue;
    o.stmt = o.stmt.slice(0, 200);
    if (!['tone', 'format', 'process', 'tools', 'domain'].includes(o.cat)) o.cat = 'process';
    const arr = bySid.get(o.sid) || []; arr.push(o); bySid.set(o.sid, arr);
  }
  const candidates = [];
  for (const [, arr] of bySid) { for (const c of arr.slice(-2)) candidates.push(c); } // keep 2 newest per sid
  return { candidates, nextOffset: size, involvedSids: [...bySid.keys()] };
}

// Physically truncate pending.jsonl at rotation, keeping the unprocessed tail
// (from cursorOffset onward). Returns the new offset (0). Best-effort.
async function compactPending(cursorOffset) {
  try {
    const st = await fsp.stat(PENDING_FILE);
    if (st.size < PENDING_MAX) return null;
    const keepFrom = Math.min(cursorOffset || 0, st.size);
    const fd = await fsp.open(PENDING_FILE, 'r');
    let tail = '';
    try { const { buffer, bytesRead } = await fd.read({ buffer: Buffer.alloc(st.size - keepFrom), position: keepFrom }); tail = buffer.slice(0, bytesRead).toString('utf8'); }
    finally { await fd.close(); }
    const tmp = PENDING_FILE + '.tmp'; await fsp.writeFile(tmp, tail); await fsp.rename(tmp, PENDING_FILE);
    return 0;
  } catch { return null; }
}

// ---- WP3: draft snapshot + LLM-free diff (computed at consolidation time) ----
function draftDirFor(sid) { return path.join(DRAFTS_DIR, String(sid || 'unknown')); }

// Copy the FIRST version of a deliverable into drafts/<sid>/. No-op if already present.
function snapshotDraft(sid, filePath) {
  try {
    if (!sid || !filePath) return;
    const base = path.basename(filePath);
    const dir = draftDirFor(sid);
    const dest = path.join(dir, base);
    if (fs.existsSync(dest)) return; // keep the FIRST draft only
    ensureDirs();
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* */ }
    fs.copyFileSync(filePath, dest);
  } catch { /* */ }
}

const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.html', '.htm', '.csv', '.json', '.js', '.ts', '.py', '.css', '']);
function isTextFile(p) { return TEXT_EXT.has(path.extname(p).toLowerCase()); }

// Line-based diff, zero-dep. Returns {linesAdded, linesRemoved, pctChanged, summary}.
function textDiff(oldStr, newStr) {
  const a = String(oldStr).split('\n');
  const b = String(newStr).split('\n');
  const setA = new Map(); for (const l of a) setA.set(l, (setA.get(l) || 0) + 1);
  const setB = new Map(); for (const l of b) setB.set(l, (setB.get(l) || 0) + 1);
  let added = 0, removed = 0; const changed = [];
  for (const [l, n] of setB) { const extra = n - (setA.get(l) || 0); if (extra > 0) { added += extra; if (l.trim()) changed.push('+' + l); } }
  for (const [l, n] of setA) { const gone = n - (setB.get(l) || 0); if (gone > 0) { removed += gone; if (l.trim()) changed.push('-' + l); } }
  const total = Math.max(a.length, b.length, 1);
  const pctChanged = Math.min(1, (added + removed) / total);
  const summary = changed.join(' ').slice(0, 400);
  return { linesAdded: added, linesRemoved: removed, pctChanged: Number(pctChanged.toFixed(2)), summary };
}

// Compute the first-draft-vs-final diff for a sid and emit draft_final_diff.
// Called from consolidation (WP6), never from task_end. Only meaningful when the
// caller has already checked followups>=2. Best-effort; emits at most once (largest pct).
async function diffAndEmit(sid) {
  try {
    const dir = draftDirFor(sid);
    let names; try { names = await fsp.readdir(dir); } catch { return; }
    let best = null;
    for (const name of names) {
      if (name.endsWith('.tmp')) continue;
      const snap = path.join(dir, name);
      // final lives in the working dir — we do not know it here; the diff is between the
      // snapshot and any newer copy the agent left in the SAME drafts dir is not available,
      // so we diff against the current on-disk snapshot's sidecar if present. In practice the
      // consolidation caller passes the final path via diffFiles(); this fallback records stats only.
      let st; try { st = await fsp.stat(snap); } catch { continue; }
      if (!best || st.size > best.size) best = { name, size: st.size };
    }
    // Without a final path we cannot diff; emit nothing. Real diffs go through diffFiles().
    if (!best) return;
  } catch { /* */ }
}

// Preferred entry: diff a snapshot against the known final file path.
async function diffFiles(sid, finalPath) {
  try {
    if (!sid || !finalPath) return;
    const base = path.basename(finalPath);
    const snap = path.join(draftDirFor(sid), base);
    let snapExists = true; try { await fsp.stat(snap); } catch { snapExists = false; }
    let finalStat; try { finalStat = await fsp.stat(finalPath); } catch { return; }
    if (!snapExists || finalStat.size === 0) return;
    if (isTextFile(finalPath)) {
      const [o, n] = await Promise.all([fsp.readFile(snap, 'utf8').catch(() => ''), fsp.readFile(finalPath, 'utf8').catch(() => '')]);
      if (o === n) return;
      const d = textDiff(o, n);
      emit('draft_final_diff', sid, { artifact: base, summary: d.summary, linesAdded: d.linesAdded, linesRemoved: d.linesRemoved, pctChanged: d.pctChanged });
    } else {
      // binary: byte-length heuristic, no summary
      let snapStat; try { snapStat = await fsp.stat(snap); } catch { return; }
      const pct = snapStat.size ? Math.min(1, Math.abs(finalStat.size - snapStat.size) / snapStat.size) : 1;
      emit('draft_final_diff', sid, { artifact: base, summary: '', linesAdded: 0, linesRemoved: 0, pctChanged: Number(pct.toFixed(2)) });
    }
  } catch { /* */ }
}

// List snapshotted draft basenames for a session (for consolidation-time diffing).
async function listDraftBasenames(sid) {
  try { return (await fsp.readdir(draftDirFor(sid))).filter((n) => !n.endsWith('.tmp')); } catch { return []; }
}

// Purge drafts/<sid>/ older than 30 days (mtime). Called on start + nightly.
async function purgeOldDrafts() {
  try {
    const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
    let dirs; try { dirs = await fsp.readdir(DRAFTS_DIR); } catch { return; }
    for (const d of dirs) {
      const p = path.join(DRAFTS_DIR, d);
      try { const st = await fsp.stat(p); if (st.isDirectory() && st.mtimeMs < cutoff) await fsp.rm(p, { recursive: true, force: true }); } catch { /* */ }
    }
  } catch { /* */ }
}

// WP0.5 dedupe: has a task_end already been emitted for this sid? Scans events (+ .1
// rotation). Tolerant/best-effort; used to guarantee no sid ever gets two task_ends.
async function taskEndExists(sid) {
  if (!sid) return false;
  try {
    const { events } = await readEvents(0);
    return events.some((e) => e && e.type === 'task_end' && e.sid === sid);
  } catch { return false; }
}

// Read events (optionally from an offset), tolerant. Scans .1 rotation too for context.
async function readEvents(fromOffset) {
  const out = [];
  for (const f of [EVENTS_FILE + '.1', EVENTS_FILE]) {
    let txt = '';
    try { txt = await fsp.readFile(f, 'utf8'); } catch { continue; }
    const slice = (f === EVENTS_FILE && fromOffset) ? txt.slice(fromOffset) : txt;
    for (const raw of slice.split('\n')) { const s = raw.trim(); if (!s) continue; try { out.push(JSON.parse(s)); } catch { /* */ } }
  }
  let size = 0; try { size = (await fsp.stat(EVENTS_FILE)).size; } catch { /* */ }
  return { events: out, size };
}

module.exports = {
  LEARN_DIR, DRAFTS_DIR, EVENTS_FILE, PENDING_FILE,
  LEARNING_DIRECTIVE, FEEDBACK_PATTERNS,
  estTokens, ensureDirs, emit, classifyKind, detectFeedback,
  readPending, compactPending, snapshotDraft, diffAndEmit, diffFiles, listDraftBasenames, purgeOldDrafts, readEvents,
  textDiff, taskEndExists,
};
