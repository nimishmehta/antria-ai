'use strict';
/* ----------------------------------------------------------------------------
 * prefstore.js — Antria self-learning: the reconciled preference store + zero-LLM
 * injection clauses. WP4 (store) + WP5
 * (injection). JSONL + Markdown, NO SQLite. Single server process = no locks.
 * ------------------------------------------------------------------------- */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { APP_DIR } = require('./appdir');
const { estTokens } = require('./learnlog');

const LEARN_DIR = path.join(APP_DIR, 'learning');
const PREFS_FILE = path.join(LEARN_DIR, 'prefs.jsonl');
const PROFILE_FILE = path.join(LEARN_DIR, 'core-profile.md');

const CATS = ['tone', 'format', 'process', 'tools', 'domain'];
const CAT_TITLE = { tone: 'Tone', format: 'Format', process: 'Process', tools: 'Tools', domain: 'Domain' };
const MAX_PER_CAT = 30;
const MAX_TOTAL = 120;

// Budgets (hard). Section 6.
const CORE_CAP_TOK = 400;
const TOPICAL_CAP_TOK = 150;
const ROLE_CAP_TOK = 100;
const TOTAL_CAP_TOK = 550;

// task_kind → categories eligible for topical pull (4.5; widened WP0.4).
const KIND_CATS = {
  email: ['tone', 'format'], docs: ['format', 'process'], update: ['tone', 'format'],
  plan: ['format', 'process'], research: ['format', 'process'], deck: ['format', 'tone'],
  spreadsheet: ['format'], social: ['tone', 'format'], code: ['process', 'tools'],
  'chat-tone': ['tone'],
};
// role → categories for role-level injection in materializeRoles (4.5).
const ROLE_CATS = { copywriter: ['tone', 'format'], 'chief-of-staff': ['process'], engineer: ['process', 'tools'] };

// WP0.1 backstop: a NARROW regex that flags a statement as about the agent's PROCESS
// (how to think/reason/compress/how much effort) rather than the deliverable. It must
// NOT match "token-lean" inside an output-scoping rule (e.g. p_eab1c5c1 "reserve
// token-lean approaches for final recaps only" is about:'output'). Deliberately far
// narrower than the retired server-side BREVITY_PREF_RE.
const PROCESS_STMT_RE = /\b(think (harder|less)|reason(ing)?|spend (less|more) effort|compress your|be (terse|brief) in your (reasoning|thinking)|caveman)\b/i;
// A record is a PROCESS pref (never injected into work) when it is explicitly labelled
// about:'process', OR — until the one-time `about` migration has labelled it — its text
// trips PROCESS_STMT_RE. Records already labelled about:'output' are trusted and injected
// even if their text mentions "caveman"/"token-lean" (that is the whole point of the fix).
function isProcessPref(r) {
  if (!r) return false;
  if (r.about === 'process') return true;
  if (r.about === 'output') return false;
  return PROCESS_STMT_RE.test(String(r.stmt || ''));
}

function ensureDir() { try { fs.mkdirSync(LEARN_DIR, { recursive: true }); } catch { /* */ } }

function load() {
  let txt = ''; try { txt = fs.readFileSync(PREFS_FILE, 'utf8'); } catch { return []; }
  const out = [];
  for (const raw of txt.split('\n')) { const s = raw.trim(); if (!s) continue; try { const o = JSON.parse(s); if (o && o.id) out.push(o); } catch { /* skip corrupt line */ } }
  return out;
}

function save(records) {
  ensureDir();
  const body = records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
  const tmp = PREFS_FILE + '.tmp';
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, PREFS_FILE); // atomic
}

function normStmt(s) { return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.!]+$/, ''); }
function newId() { return 'p_' + crypto.randomBytes(4).toString('hex'); }

// WP0.6 near-dup: token-set Jaccard. Lowercase, strip punctuation, drop stopwords
// (articles, common prepositions/quantifiers, conjunctions, possessives) so wording
// variance like "under 120 words" vs "below 120 words" collapses to the same set.
const STOP = new Set(['the', 'a', 'an', 'in', 'on', 'of', 'to', 'for', 'and', 'or', 'your', 'my', 'our', 'is', 'are', 'be', 'it', 'this', 'that', 'with', 'as', 'at', 'by', 'than', 'under', 'below', 'over', 'above', 'about', 'no', 'not', 'so', 'all', 'any', 'into', 'from', 'per', 'up', 'out']);
function tokenSet(s) {
  const out = new Set();
  for (const w of String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ')) { if (w && !STOP.has(w)) out.add(w); }
  return out;
}
function jaccard(a, b) {
  const A = tokenSet(a), B = tokenSet(b);
  if (!A.size || !B.size) return 0;
  let inter = 0; for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}
const NEAR_DUP_THRESHOLD = 0.75;

function blocklist(records) { return (records || load()).filter((r) => r.status === 'deleted').map((r) => normStmt(r.stmt)); }

function recencyFactor(r, now) {
  const days = Math.max(0, (now - (r.lastConfirmed || r.created || now)) / 86400000);
  return Math.max(0.5, 1 - days / 180);
}
// A record is injectable when active AND (ev>=2 OR activated-immediately-via-explicit).
function isInjectable(r) { return r.status === 'active' && ((r.ev || 0) >= 2 || r.conf >= 0.7 || r.source === 'user'); }

// Apply consolidator ops with the reconcile-on-write rules (4.4). Mutates+saves.
// opts.explicitStrong = the batch carried an explicit always/never signal → new records
// activate immediately at conf 0.7.
function applyOps(ops, sids, opts) {
  const records = load();
  const now = Date.now();
  const blocked = new Set(blocklist(records));
  // A new rule activates immediately (conf 0.7) only if its evidence was explicit:
  // strong always/never feedback anywhere in the batch (explicitStrong), OR an explicit
  // candidate in the SAME category (explicitCats). Correction-only findings stay gated.
  const explicitStrong = !!(opts && opts.explicitStrong);
  const explicitCats = (opts && opts.explicitCats) || new Set();
  const sidList = Array.isArray(sids) ? sids : (sids ? [sids] : []);
  const byId = new Map(records.map((r) => [r.id, r]));

  for (const op of (Array.isArray(ops) ? ops : [])) {
    if (!op || !op.op) continue;
    if (op.op === 'confirm') {
      const r = byId.get(op.id); if (!r || r.status === 'deleted') continue;
      r.ev = (r.ev || 0) + 1; r.conf = Math.min(0.95, (r.conf || 0.5) + 0.1); r.lastConfirmed = now;
      r.status = r.status === 'decayed' && r.conf >= 0.3 ? 'active' : (r.status === 'deleted' ? 'deleted' : 'active');
      for (const s of sidList) if (!(r.sids || []).includes(s)) (r.sids = r.sids || []).push(s);
    } else if (op.op === 'contradict') {
      const r = byId.get(op.id);
      if (r && r.status !== 'deleted') { r.conf = (r.conf || 0.5) - 0.3; if (r.conf < 0.3) r.status = 'decayed'; }
      if (op.stmt) insertNew(records, byId, op, sids, blocked, explicitStrong, explicitCats, now);
    } else if (op.op === 'new') {
      insertNew(records, byId, op, sids, blocked, explicitStrong, explicitCats, now);
    }
  }
  enforceCaps(records, now);
  save(records);
  return records;
}

function insertNew(records, byId, op, sids, blocked, explicitStrong, explicitCats, now) {
  const stmt = String(op.stmt || '').slice(0, 200);
  if (!stmt) return;
  const cat = CATS.includes(op.cat) ? op.cat : 'process';
  // WP0.1 write-time backstop: reject a statement about the agent's PROCESS even if the
  // consolidator mislabelled it about:'output'. Narrow by design — must not touch
  // output-scoping rules that merely mention token-lean/concise.
  const about = op.about === 'process' ? 'process' : (op.about === 'output' ? 'output' : undefined);
  if (about === 'process' || PROCESS_STMT_RE.test(stmt)) return; // never store a process-pref as injectable
  const isExplicit = explicitStrong || (explicitCats && explicitCats.has(cat));
  const norm = normStmt(stmt);
  if (blocked.has(norm)) return; // never relearn a deleted rule
  const confirmDup = (dup) => {
    dup.ev = (dup.ev || 0) + 1; dup.conf = Math.min(0.95, (dup.conf || 0.5) + 0.1); dup.lastConfirmed = now;
    if (dup.status === 'decayed' && dup.conf >= 0.3) dup.status = 'active';
    for (const s of (Array.isArray(sids) ? sids : [])) if (!(dup.sids || []).includes(s)) (dup.sids = dup.sids || []).push(s);
  };
  // exact-norm dup → confirm
  const exact = records.find((r) => r.status !== 'deleted' && normStmt(r.stmt) === norm);
  if (exact) { confirmDup(exact); return; }
  // WP0.6 near-dup (token-set Jaccard >=0.75 within the SAME cat) → confirm, not new
  const near = records.find((r) => r.status !== 'deleted' && r.cat === cat && jaccard(r.stmt, stmt) >= NEAR_DUP_THRESHOLD);
  if (near) { confirmDup(near); return; }
  const rec = {
    id: newId(), cat, stmt, ev: 1, conf: isExplicit ? 0.7 : 0.5, about: about || 'output',
    created: now, lastConfirmed: now, status: 'active',
    sids: (Array.isArray(sids) ? sids : []).slice(0, 8),
  };
  records.push(rec); byId.set(rec.id, rec);
}

// WP0.6 startup migration: merge existing near-dup pairs pairwise within a cat
// (keep higher-ev record, sum ev, max conf, union sids — same semantics as monthly
// compaction). Returns the number of records absorbed. Loads+saves.
function mergeNearDupsOnce() {
  const records = load();
  let merged = 0;
  for (const cat of CATS) {
    const active = records.filter((r) => r.cat === cat && r.status === 'active');
    for (let i = 0; i < active.length; i++) {
      const a = active[i]; if (a.status !== 'active') continue;
      for (let j = i + 1; j < active.length; j++) {
        const b = active[j]; if (b.status !== 'active') continue;
        if (jaccard(a.stmt, b.stmt) < NEAR_DUP_THRESHOLD) continue;
        const keep = (a.ev || 0) >= (b.ev || 0) ? a : b;
        const drop = keep === a ? b : a;
        drop.status = 'decayed';
        keep.ev = (keep.ev || 0) + (drop.ev || 0);
        keep.conf = Math.max(keep.conf || 0, drop.conf || 0);
        for (const s of (drop.sids || [])) if (!(keep.sids || []).includes(s)) (keep.sids = keep.sids || []).push(s);
        merged++;
        if (keep === b) break; // a absorbed → stop comparing a
      }
    }
  }
  if (merged) { save(records); regenProfile(); }
  return merged;
}

// WP0.1 one-time migration: label each record's `about` field. seed/user records
// default to 'output' with NO model call; the rest are classified by the injected
// classifier (a Haiku call in prod, a stub in tests). classifier(items) receives
// [{id, stmt, cat}] and returns a map {id: 'output'|'process'} (best-effort; anything
// unclassified defaults to 'output' unless it trips PROCESS_STMT_RE). Idempotent:
// records that already carry `about` are skipped. Returns count labelled.
async function migrateAbout(classifier) {
  const records = load();
  const need = records.filter((r) => r.about !== 'output' && r.about !== 'process');
  if (!need.length) return 0;
  const toModel = [];
  for (const r of need) {
    if (r.source === 'seed' || r.source === 'user') { r.about = 'output'; continue; }
    if (PROCESS_STMT_RE.test(String(r.stmt || ''))) { r.about = 'process'; continue; }
    toModel.push(r);
  }
  if (toModel.length && typeof classifier === 'function') {
    let map = {};
    try { map = (await classifier(toModel.map((r) => ({ id: r.id, stmt: r.stmt, cat: r.cat })))) || {}; } catch { map = {}; }
    for (const r of toModel) { r.about = map[r.id] === 'process' ? 'process' : 'output'; }
  } else {
    for (const r of toModel) r.about = 'output'; // no classifier → trust text (already not PROCESS_STMT_RE)
  }
  save(records); regenProfile();
  return need.length;
}

function enforceCaps(records, now) {
  const score = (r) => (r.conf || 0) * recencyFactor(r, now);
  // per-category cap
  for (const cat of CATS) {
    let active = records.filter((r) => r.cat === cat && r.status === 'active');
    while (active.length > MAX_PER_CAT) {
      const victim = active.filter((r) => !r.pinned).sort((a, b) => score(a) - score(b))[0];
      if (!victim) break; victim.status = 'decayed';
      active = records.filter((r) => r.cat === cat && r.status === 'active');
    }
  }
  // total cap
  let total = records.filter((r) => r.status === 'active');
  while (total.length > MAX_TOTAL) {
    const victim = total.filter((r) => !r.pinned).sort((a, b) => score(a) - score(b))[0];
    if (!victim) break; victim.status = 'decayed';
    total = records.filter((r) => r.status === 'active');
  }
}

// Regenerate core-profile.md: injectable actives ranked by conf*recency, grouped by
// category, trimmed to <=400 est tokens. Deletes the file when nothing qualifies.
function regenProfile() {
  const records = load();
  const now = Date.now();
  // WP0.1: never surface a process-pref. WP0.9b: `domain`-cat rules are product/eng
  // rules that leaked into unrelated work through this global card — keep them OUT of
  // core; they now surface only via topicalClause(code) / rolePrefsClause(engineer).
  let pool = records.filter((r) => isInjectable(r) && !isProcessPref(r) && r.cat !== 'domain').sort((a, b) => (b.conf * recencyFactor(b, now)) - (a.conf * recencyFactor(a, now)));
  // trim lowest-ranked until under cap
  const render = (list) => {
    const byCat = {}; for (const r of list) (byCat[r.cat] = byCat[r.cat] || []).push(r);
    let md = '';
    for (const cat of CATS) { if (!byCat[cat] || !byCat[cat].length) continue; md += '## ' + CAT_TITLE[cat] + '\n'; for (const r of byCat[cat]) md += '- ' + r.stmt + '\n'; md += '\n'; }
    return md.trim();
  };
  let md = render(pool);
  while (pool.length && estTokens(md) > CORE_CAP_TOK) { pool.pop(); md = render(pool); }
  ensureDir();
  try { if (md) fs.writeFileSync(PROFILE_FILE, md + '\n'); else fs.unlinkSync(PROFILE_FILE); } catch { /* */ }
  return md;
}

// Nightly decay (4.6): unconfirmed 60+ days → conf*0.99/night; floor 0.4 for ev>=4 or pinned.
function nightlyDecay() {
  const records = load(); const now = Date.now(); let changed = false;
  for (const r of records) {
    if (r.status !== 'active') continue;
    const days = (now - (r.lastConfirmed || r.created || now)) / 86400000;
    if (days < 60) continue;
    const floor = (r.pinned || (r.ev || 0) >= 4) ? 0.4 : 0;
    const next = Math.max(floor, (r.conf || 0) * 0.99);
    if (next !== r.conf) { r.conf = Number(next.toFixed(4)); changed = true; }
    if (r.conf < 0.3 && !r.pinned && (r.ev || 0) < 4) r.status = 'decayed';
  }
  if (changed) { save(records); regenProfile(); }
  return changed;
}

// ---- WP5 injection clauses (zero LLM) ----
let _profileCache = { mtime: 0, text: '' };
function readProfile() {
  let st; try { st = fs.statSync(PROFILE_FILE); } catch { _profileCache = { mtime: 0, text: '' }; return ''; }
  if (st.mtimeMs === _profileCache.mtime) return _profileCache.text;
  let text = ''; try { text = fs.readFileSync(PROFILE_FILE, 'utf8'); } catch { text = ''; }
  // trim to cap even if hand-edited huge
  while (estTokens(text) > CORE_CAP_TOK && text.indexOf('\n') >= 0) text = text.slice(0, text.lastIndexOf('\n'));
  _profileCache = { mtime: st.mtimeMs, text };
  return text;
}

function founderProfileClause() {
  const body = readProfile().trim();
  if (!body) return '';
  return '\n\nFOUNDER WORKING STYLE (learned, on-device — follow unless task says otherwise):\n' + body;
}

// Topical bullets for a task kind: long-tail records NOT already in the core card.
function topicalClause(taskKind, budgetTok) {
  const cats = KIND_CATS[taskKind]; if (!cats) return '';
  const cap = typeof budgetTok === 'number' ? budgetTok : TOPICAL_CAP_TOK;
  const inCore = new Set(readProfile().split('\n').filter((l) => l.startsWith('- ')).map((l) => normStmt(l.slice(2))));
  // WP0.9b: domain-cat rules are eligible ONLY for code tasks (else they leak into
  // unrelated work). WP0.1: process-prefs never inject.
  const catOk = (r) => cats.includes(r.cat) || (taskKind === 'code' && r.cat === 'domain');
  const pool = load().filter((r) => r.status === 'active' && (r.conf || 0) >= 0.6 && catOk(r) && !isProcessPref(r) && !inCore.has(normStmt(r.stmt)))
    .sort((a, b) => (b.conf || 0) - (a.conf || 0)).slice(0, 5);
  const bullets = [];
  let tok = 0;
  for (const r of pool) { const line = '- ' + r.stmt; const t = estTokens(line); if (tok + t > cap) break; bullets.push(line); tok += t; }
  if (!bullets.length) return '';
  return '\n\nAlso relevant to this task:\n' + bullets.join('\n');
}

// Budget plan (testable): decide topical cap given whether role-level injection is active.
function budgetPlan(role, kind) {
  const roleActive = !!ROLE_CATS[role] && !!KIND_CATS[kind];
  return { coreCap: CORE_CAP_TOK, topicalCap: (ROLE_CATS[role] ? 50 : TOPICAL_CAP_TOK), roleCap: ROLE_CAP_TOK, totalCap: TOTAL_CAP_TOK, roleActive };
}

// Role-level bullets for materializeRoles: records NOT in core-profile, capped 100 tok.
function rolePrefsClause(role) {
  const cats = ROLE_CATS[role]; if (!cats) return '';
  const inCore = new Set(readProfile().split('\n').filter((l) => l.startsWith('- ')).map((l) => normStmt(l.slice(2))));
  // WP0.9b: domain-cat rules serve ONLY the engineer role. WP0.1: no process-prefs.
  const catOk = (r) => cats.includes(r.cat) || (role === 'engineer' && r.cat === 'domain');
  const pool = load().filter((r) => isInjectable(r) && catOk(r) && !isProcessPref(r) && !inCore.has(normStmt(r.stmt)))
    .sort((a, b) => (b.conf || 0) - (a.conf || 0));
  const bullets = []; let tok = 0;
  for (const r of pool) { const line = '- ' + r.stmt; const t = estTokens(line); if (tok + t > ROLE_CAP_TOK) break; bullets.push(line); tok += t; }
  if (!bullets.length) return '';
  return '\n\n## Founder preferences (learned)\n' + bullets.join('\n') + '\n';
}

// UI edit/delete/pin helpers.
function editRecord(id, patch) {
  const records = load(); const r = records.find((x) => x.id === id); if (!r) return null;
  const now = Date.now();
  if (typeof patch.stmt === 'string' && patch.stmt.trim()) { r.stmt = patch.stmt.slice(0, 200); r.conf = 0.95; r.source = 'user'; r.lastConfirmed = now; r.status = 'active'; }
  if (typeof patch.pinned === 'boolean') { r.pinned = patch.pinned; if (patch.pinned && r.status === 'decayed') r.status = 'active'; }
  save(records); regenProfile(); return r;
}
function deleteRecord(id) {
  const records = load(); const r = records.find((x) => x.id === id); if (!r) return null;
  r.status = 'deleted'; save(records); regenProfile(); return r;
}

module.exports = {
  PREFS_FILE, PROFILE_FILE, CATS,
  load, save, applyOps, blocklist, regenProfile, nightlyDecay,
  founderProfileClause, topicalClause, rolePrefsClause, budgetPlan,
  editRecord, deleteRecord, isInjectable, recencyFactor,
  ROLE_CATS, KIND_CATS,
  PROCESS_STMT_RE, isProcessPref, jaccard, mergeNearDupsOnce, migrateAbout,
};
