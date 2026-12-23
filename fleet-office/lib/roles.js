'use strict';
/*
 * CANONICAL MERGED ROSTER LOADER  —  app/data separation, load-time merge.
 * (bundled roles + the user's own sidecar.)
 *
 * THE RULE: an app update replaces the
 * PROGRAM only, never the user's data. Bundled role definitions ship INSIDE the
 * app (founders.js + the in-bundle .role-overrides.json defaults, both read-only,
 * replaced wholesale on every update). User-created / user-edited roles live in a
 * sidecar OUTSIDE the bundle, in the engine-neutral app-state home that
 * lib/appdir.js already establishes (~/.founders-office/fleetview/) — so a
 * reinstall / auto-update can never clobber them.
 *
 * This module is the SINGLE source of the merge. Build-time generators
 * (generate-agents.js, generate-skills.js) and the runtime server consume the
 * SAME merged roster, so an added / edited role shows up everywhere — not just in
 * the running app.
 *
 * WHERE USER DATA LIVES (the sidecar):
 *   ~/.founders-office/fleetview/role-overrides.json   (FLEET_DIR, the WRITE target)
 * This is the store server.js already writes via addRole / saveRoleOverride — we
 * reuse it rather than invent a parallel founders.local.json (the spec's literal
 * name) so there is exactly ONE user-role store and zero double-source-of-truth
 * risk. The bundled read-only defaults are the package's own .role-overrides.json.
 *
 * MERGE (user-wins, by role id):
 *   1. bundled roster  = FOUNDER_ROLES (founders.js)                     [base]
 *   2. overrides       = {...bundled .role-overrides.json, ...user sidecar}  (user wins per key)
 *   3. for each bundled role  -> field-merge its override on top (user wins)
 *   4. tombstone       -> an override entry with { "deleted": true } HIDES a
 *                         bundled role without mutating the bundle
 *   5. custom members  -> an override entry with { "custom": true } that does NOT
 *                         shadow a bundled role becomes a first-class roster role
 *
 * Result shape per role matches FOUNDER_ROLES exactly:
 *   { role, cat, icon, blurb, skills[], instruction, agentPrompt, customized?, custom? }
 */
const fs = require('fs');
const path = require('path');
const { FOUNDER_ROLES, PLAIN, AUTO, MANDATE } = require('../founders');
const { FLEET_DIR } = require('./appdir');

// Idempotently append the MANDATE contract (never double-append).
function withMandate(s) { return (s && s.includes(MANDATE)) ? s : (s + '\n\n' + MANDATE); }

// A user-set PERSONALITY is ADDITIVE FLAVOR layered on top of the role — it shapes TONE/voice,
// never the job, skills, or quality bar. Returns '' when unset (built-ins then stand unchanged).
// Appended to instruction + agentPrompt so it reaches the teammate's actual replies everywhere.
function personalityClause(p) {
  const v = p && String(p).trim();
  return v ? ('\n\nYOUR PERSONALITY — how you come across: ' + v + '\nThis is ADDITIVE FLAVOR only: let it shape your TONE and phrasing. It must NEVER override, weaken, or excuse you from your actual responsibilities, your skills, or your quality bar — do the same job to the same standard, just in this voice.') : '';
}

// Read-only bundled override defaults: the package's own .role-overrides.json.
function bundledOverridesPath() { return path.join(__dirname, '..', '.role-overrides.json'); }
// The ONE user-data write target (engine-neutral app-state home, survives updates).
function userOverridesPath() { return path.join(FLEET_DIR, 'role-overrides.json'); }

function readOverridesFile(fp) {
  try { const o = JSON.parse(fs.readFileSync(fp, 'utf8')); return (o && typeof o === 'object') ? o : {}; }
  catch { return {}; }
}

// Bundle defaults UNDER the user overlay (a user entry for a key fully replaces the
// bundled-default entry for that key). Mirrors server.js loadRoleOverrides().
function loadRoleOverrides(opts = {}) {
  const base = readOverridesFile(opts.bundledOverridesFile || bundledOverridesPath());
  const user = readOverridesFile(opts.userOverridesFile || userOverridesPath());
  return { ...base, ...user };
}

// Field-merge one role's override over its bundled default (user wins). Mirrors
// server.js mergeRole() so the generators and the runtime can never disagree.
function mergeRole(key, base, o) {
  o = o || {};
  let skills = Array.isArray(base.skills) ? base.skills.slice() : [];
  if (Array.isArray(o.skills)) skills = o.skills.slice();                 // full replace (what the UI sends)
  else {
    if (Array.isArray(o.skillsAdd)) for (const s of o.skillsAdd) if (s && !skills.includes(s)) skills.push(s);
    if (Array.isArray(o.skillsRemove)) skills = skills.filter((s) => !o.skillsRemove.includes(s));
  }
  const hasInstr = o.instruction && String(o.instruction).trim();
  // Personality: a user override wins; otherwise the base's (custom roles may carry one).
  const personality = (o.personality && String(o.personality).trim()) ? String(o.personality).trim() : (base.personality || '');
  const pc = personalityClause(personality);
  const instruction = withMandate(hasInstr ? String(o.instruction) : base.instruction) + pc;
  const agentPrompt = withMandate(hasInstr ? (String(o.instruction) + '\n\n' + AUTO) : base.agentPrompt) + pc;
  return {
    ...base, skills, instruction, agentPrompt, personality,
    // Friendly first name: a user rename (o.name) wins over the shipped default (base.name).
    name: (o.name && String(o.name).trim()) ? String(o.name).trim() : (base.name || base.role),
    blurb: (o.blurb && String(o.blurb).trim()) ? String(o.blurb) : base.blurb,
    customized: !!(o.instruction || o.skills || o.skillsAdd || o.skillsRemove || o.blurb || o.name || o.personality),
  };
}

// Build a FOUNDER_ROLES-shaped base for a NEW founder-added member whose whole
// persona lives in its override entry (custom:true). Mirrors server.js customRoleBase().
function customRoleBase(key, o) {
  const role = (o.role && String(o.role).trim()) || String(key).replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  const name = (o.name && String(o.name).trim()) || role;   // friendly first name (falls back to role title)
  const blurb = (o.blurb && String(o.blurb).trim()) || (role + ' — a custom team member.');
  const cat = (o.cat && String(o.cat).trim()) || 'engineering';
  const icon = (o.icon && String(o.icon).trim()) || '🧩';
  const skills = Array.isArray(o.skills) ? o.skills.slice() : [];
  const body = (o.instruction && String(o.instruction).trim()) ? String(o.instruction) : ('You are the ' + role + '. ' + blurb);
  // personality carried on the base; the clause is appended ONCE by mergeRole (avoids double-append).
  const personality = (o.personality && String(o.personality).trim()) ? String(o.personality).trim() : '';
  return { name, role, cat, icon, blurb, skills, personality, instruction: withMandate(body + '\n\n' + PLAIN), agentPrompt: withMandate(body + '\n\n' + AUTO) };
}

/*
 * THE MERGE. Returns a fresh { key -> role } object (never mutates FOUNDER_ROLES).
 * opts: { userOverridesFile, bundledOverridesFile } let a test point the sidecar at
 * a throwaway file without touching the real app-state home.
 */
function loadMergedRoles(opts = {}) {
  const ov = loadRoleOverrides(opts);
  const next = {};
  // 1. Every bundled role, with its override field-merged on top — UNLESS tombstoned.
  for (const [k, base] of Object.entries(FOUNDER_ROLES)) {
    if (ov[k] && ov[k].deleted === true) continue;   // tombstone hides a bundled role
    next[k] = mergeRole(k, base, ov[k]);
  }
  // 2. Founder-added custom members (own persona, don't shadow a bundled role).
  for (const [k, o] of Object.entries(ov)) {
    if (FOUNDER_ROLES[k] || next[k] || !o || !o.custom || o.deleted === true) continue;
    const merged = mergeRole(k, customRoleBase(k, o), {});
    merged.custom = true; merged.customized = true;
    next[k] = merged;
  }
  return next;
}

/* ===========================================================================
 * AUTHORING (create-role feature, spec §3) — all PURE + dir-injectable so the
 * runtime (server.js) and the tests share ONE implementation. Nothing here
 * touches the app bundle; every write lands in the user sidecar or the user
 * agents home (~/.claude/agents). (SEPARATION-NOTES §4, design call #1 + #2.)
 * ------------------------------------------------------------------------- */
const os = require('os');

// Role id rule (mirrors server.js ROLE_KEY_RE): start with a letter, 2–40 chars,
// lower-case letters/digits/dashes. kebab-ify a free-typed name first.
const ROLE_KEY_RE = /^[a-z][a-z0-9-]{1,39}$/;
function slugRoleId(s) {
  return String(s || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
}

// Validate a desired id against the bundled roster + the current overrides object.
// Returns { ok, id, error }. A live (non-tombstone) override for the id is a collision;
// a tombstoned id is reusable. The caller decides create-vs-edit.
function validateNewRoleId(wantId, ov) {
  const id = slugRoleId(wantId);
  if (!ROLE_KEY_RE.test(id)) return { ok: false, id, error: 'Give the new member a simple id (letters, numbers, dashes; start with a letter).' };
  if (FOUNDER_ROLES[id]) return { ok: false, id, error: 'That is a built-in member already — edit it instead of adding it.' };
  if (ov && ov[id] && ov[id].custom && ov[id].deleted !== true) return { ok: false, id, error: 'A member with that id already exists — edit it instead.' };
  return { ok: true, id };
}

// Build the custom-member sidecar entry (what create-role writes). PURE: returns a
// plain object; the caller persists it. `skills` is the full attach list (ids as the
// UI sends them, e.g. "/xlsx"). Strings are length-capped exactly like server.addRole.
function buildCustomRoleEntry({ name, role, blurb, instruction, skills, cat, icon, personality }) {
  return {
    custom: true,
    name: (name && String(name).trim()) ? String(name).trim().slice(0, 40) : '',
    personality: (personality && String(personality).trim()) ? String(personality).trim().slice(0, 400) : '',
    role: String(role || '').trim().slice(0, 60),
    blurb: (blurb && String(blurb).trim()) ? String(blurb).trim().slice(0, 200) : '',
    cat: (cat && String(cat).trim()) ? String(cat).trim().slice(0, 24) : 'engineering',
    icon: (icon && String(icon).trim()) ? String(icon).trim().slice(0, 4) : '🧩',
    skills: Array.isArray(skills) ? skills.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()) : [],
    instruction: (instruction && String(instruction).trim()) ? String(instruction) : '',
  };
}

// Delete semantics (spec §3.2): a bundled role becomes a tombstone (hidden, bundle
// untouched); a custom member is removed outright. PURE: mutates + returns `ov`.
function applyDelete(ov, key) {
  const isBundled = !!FOUNDER_ROLES[key];
  const isCustom = !!(ov[key] && ov[key].custom);
  if (!isBundled && !isCustom) throw new Error('Unknown role.');
  if (isBundled) ov[key] = { deleted: true };   // tombstone — hide, never mutate the bundle
  else delete ov[key];                            // custom — remove entirely
  return { ov, tombstoned: isBundled, removed: !isBundled };
}

// The shared agent-definition renderer. generate-agents.js (build/export) AND the
// runtime user-area writer BOTH call this — one format, can never drift.
const AGENT_SUPERPOWERS =
  'Throughout, embody the Superpowers methodology: test-driven development ' +
  '(red → green → refactor), systematic debugging to root cause, Socratic ' +
  'brainstorming, bite-sized verifiable plans, and evidence over claims — ' +
  'verify before you call anything done.';
function renderAgentMarkdown(key, r) {
  const skills = Array.isArray(r.skills) ? r.skills : [];
  const description = `${r.role} — ${r.blurb} Draws on ${skills.join(', ')}. Use for ${String(key).replace(/-/g, ' ')} work.`;
  const body = [
    r.agentPrompt,
    '',
    '## Skills you draw on',
    ...skills.map((s) => `- ${s}`),
    '',
    AGENT_SUPERPOWERS,
  ].join('\n');
  return `---\nname: ${key}\ndescription: ${description.replace(/\s+/g, ' ').trim()}\n---\n\n${body}\n`;
}

// The USER agents home. NEVER the app bundle (design call #1). FO_AGENTS_HOME lets an
// isolated test point this at a throwaway dir (same pattern as appdir's FO_APP_DIR).
function userAgentsHome() {
  return process.env.FO_AGENTS_HOME ? path.resolve(process.env.FO_AGENTS_HOME) : path.join(os.homedir(), '.claude', 'agents'); // purity-allow: skill/agent install target
}
// Write one merged role's agent def into the user agents home. Returns the path written.
function writeUserAgentDef(key, r, dir) {
  const outDir = dir || userAgentsHome();
  fs.mkdirSync(outDir, { recursive: true });
  const fp = path.join(outDir, key + '.md');
  fs.writeFileSync(fp, renderAgentMarkdown(key, r));
  return fp;
}
// Remove a role's user-area agent def (on delete/tombstone). Never throws.
function removeUserAgentDef(key, dir) {
  try { fs.unlinkSync(path.join(dir || userAgentsHome(), key + '.md')); return true; } catch { return false; }
}

// CANONICAL DISPLAY PERSONA for a role key, resolved against a merged roster (the result of
// loadMergedRoles(), or the server's live ROLE_REGISTRY). Returns the friendly NAME (shipped
// default OR a user sidecar rename) + the REAL role title/cat/icon — for BOTH built-in and
// CUSTOM roles. 'lead' resolves to the Founder seat. Returns null when the key isn't in the
// roster (caller then falls back to an auto name / heuristic). This is the single source the
// UI identity (member chips, message author, "picked this up") must read from.
function personaFor(roleKey, roster) {
  const k = String(roleKey || '').toLowerCase();
  const reg = (roster && (roster[k] || (k === 'lead' ? roster.founder : null))) || null;
  if (!reg) return null;
  return { name: (reg.name && String(reg.name).trim()) || null, role: reg.role, cat: reg.cat, icon: reg.icon || null };
}

// Resolve @mentions in a message against the merged roster. Matches a mention fragment to a
// teammate by NAME first (friendly name incl. user renames), then by role TITLE — case-
// insensitive, longest-word-prefix wins so multi-word titles ("@Payroll Ops Nonprofit Expert")
// and single names ("@Finn") both resolve. Ambiguity is deterministic: exact name beats title;
// among equals, a key in opts.preferKeys (e.g. already on the session) wins, else first by the
// roster's stable order. Returns { keys:[roleKey…] (dedup, in mention order), cleanText } — the
// cleanText has the matched "@token"s removed so the teammate sees plain words. An unmatched
// @word is left untouched (plain text, never a phantom member).
function resolveMentions(text, roster, opts = {}) {
  const s = String(text || '');
  const prefer = opts.preferKeys instanceof Set ? opts.preferKeys : new Set(opts.preferKeys || []);
  const names = [], titles = [];
  for (const [k, r] of Object.entries(roster || {})) {
    const nm = (r && r.name ? String(r.name) : '').trim().toLowerCase();
    const tt = (r && r.role ? String(r.role) : '').trim().toLowerCase();
    if (nm) names.push({ k, label: nm });
    if (tt) titles.push({ k, label: tt });
  }
  const pick = (hits) => (hits.find((h) => prefer.has(h.k)) || hits[0]).k;
  const keys = [], matched = [];
  const re = /@([^@\n]{1,80})/g;
  let m;
  while ((m = re.exec(s))) {
    const words = m[1].split(/\s+/).filter(Boolean);
    let chosen = null, chosenLabel = null;
    for (let n = Math.min(words.length, 8); n >= 1 && !chosen; n--) {
      const cand = words.slice(0, n).join(' ').toLowerCase().replace(/[.,;:!?)"'’]+$/, '').trim();
      if (!cand) continue;
      let hits = names.filter((x) => x.label === cand);         // NAME first
      if (!hits.length) hits = titles.filter((x) => x.label === cand);  // then TITLE
      if (hits.length) { chosen = pick(hits); chosenLabel = cand; }
    }
    if (chosen) { if (!keys.includes(chosen)) keys.push(chosen); matched.push(chosenLabel); }
  }
  let clean = s;
  for (const lbl of matched) {
    const parts = lbl.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    clean = clean.replace(new RegExp('@' + parts.join('\\s+'), 'ig'), '');
  }
  clean = clean.replace(/[ \t]{2,}/g, ' ').replace(/ +\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { keys, cleanText: clean };
}

module.exports = {
  loadMergedRoles, loadRoleOverrides, mergeRole, customRoleBase, withMandate,
  bundledOverridesPath, userOverridesPath,
  // authoring
  ROLE_KEY_RE, slugRoleId, validateNewRoleId, buildCustomRoleEntry, applyDelete,
  renderAgentMarkdown, userAgentsHome, writeUserAgentDef, removeUserAgentDef,
  // display identity + mentions
  personaFor, resolveMentions,
};
