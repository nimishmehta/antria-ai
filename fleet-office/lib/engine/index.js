'use strict';
/*
 * Engine selector — the ONE place the app learns which AI engine it runs on.
 *
 * Reads the chosen engine ONCE at startup from <APP_DIR>/config.json ("engine" key).
 * Default when absent: "claude" (existing installs must keep working with zero
 * migration). setEngine(name) writes the config file and requires an app restart to
 * take effect (engine choice is an install-time decision; live hot-swap would mean
 * tearing down every worker/tailer/watcher mid-flight for no user benefit).
 *
 * Everything engine-specific lives behind here. Nothing outside lib/engine/ may
 * reference an engine binary, an engine home directory, a model-id literal, or an
 * engine's native event schema (enforced by scripts/engine-purity-check.sh).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

// FO_APP_DIR repoints app state (incl. config.json's engine key) to an isolated dir without
// touching HOME, so a test session can pick its own engine while engine auth (bound to the real
// HOME) still works and the founder's real ~/.founders-office is never read/written. Inert when unset.
const APP_DIR = process.env.FO_APP_DIR ? path.resolve(process.env.FO_APP_DIR) : path.join(os.homedir(), '.founders-office');
const CONFIG_FILE = path.join(APP_DIR, 'config.json');

const VALID = ['claude', 'codex'];

function readConfig() {
  try { const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); return (c && typeof c === 'object') ? c : {}; }
  catch { return {}; }
}
function writeConfig(patch) {
  try { fs.mkdirSync(APP_DIR, { recursive: true }); } catch { /* */ }
  const cur = readConfig();
  const next = { ...cur, ...patch };
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, CONFIG_FILE);
  return next;
}

// Which engine name is configured. `chosen:false` means config has no engine key
// yet (fresh install → the wrapper/chooser shows the picker). Default 'claude'.
function engineChoice() {
  const c = readConfig();
  const name = VALID.includes(c.engine) ? c.engine : 'claude';
  return { name, chosen: VALID.includes(c.engine) };
}

let _cached = null;
function getEngine() {
  if (_cached) return _cached;
  const { name } = engineChoice();
  // Both are full implementations (Phase 2 built codex.js). codex stays behind the
  // hidden config flag (engine:"codex") — no chooser UI until Phase 3.
  _cached = require('./' + (name === 'codex' ? 'codex' : 'claude'));
  return _cached;
}

function setEngine(name) {
  if (!VALID.includes(name)) throw new Error('unknown engine: ' + name);
  writeConfig({ engine: name });
  _cached = null; // takes effect on next process (restart required)
  return { ok: true, engine: name, restartRequired: true };
}

// Load a SPECIFIC engine's module WITHOUT touching the active-engine cache. The
// chooser/handshake (WP-18/21) must be able to probe the *chosen* engine's install
// + auth state after a choice is written but before the app restarts onto it.
function moduleFor(name) {
  return require('./' + (name === 'codex' ? 'codex' : 'claude'));
}

// ---- Skills: dual-write to BOTH engine homes -------------------------------
// Writing a few markdown files into a dot-directory for a CLI that may not be
// installed is harmless, and it makes an engine switch instant (no reinstall).
// Both homes live here (inside lib/engine/) so no engine-home literal leaks out.
const CLAUDE_SKILLS_HOME = path.join(os.homedir(), '.claude', 'skills');
const CODEX_SKILLS_HOME = path.join(os.homedir(), '.codex', 'skills');
function skillsHomes() { return [CLAUDE_SKILLS_HOME, CODEX_SKILLS_HOME]; }
// Engine-neutral frontmatter allowlist: office skills may only carry these keys.
const SKILL_FRONTMATTER_ALLOW = ['name', 'description'];
function parseFrontmatterKeys(markdown) {
  const m = String(markdown || '').match(/^---\s*[\r\n]([\s\S]*?)[\r\n]---/);
  if (!m) return [];
  return m[1].split(/\r?\n/)
    .map((l) => (l.match(/^([A-Za-z0-9_-]+)\s*:/) || [])[1])
    .filter(Boolean);
}
// Strip any frontmatter key not in the allowlist; returns { markdown, stripped:[] }.
function stripNonNeutralFrontmatter(markdown) {
  const m = String(markdown || '').match(/^(---\s*[\r\n])([\s\S]*?)([\r\n]---)/);
  if (!m) return { markdown, stripped: [] };
  const stripped = [];
  const kept = m[2].split(/\r?\n/).filter((l) => {
    const k = (l.match(/^([A-Za-z0-9_-]+)\s*:/) || [])[1];
    if (k && !SKILL_FRONTMATTER_ALLOW.includes(k)) { stripped.push(k); return false; }
    return true;
  });
  if (!stripped.length) return { markdown, stripped };
  return { markdown: m[1] + kept.join('\n') + m[3] + String(markdown).slice(m[0].length), stripped };
}
// Install one skill into every engine's skills home, stripping non-neutral keys.
// Single-file form: a skill that is just a SKILL.md (paste / lone .md / raw URL).
function installSkillAllEngines(name, markdown) {
  const { markdown: clean, stripped } = stripNonNeutralFrontmatter(markdown);
  if (stripped.length) console.warn('[skills] stripped engine-specific frontmatter from "' + name + '": ' + stripped.join(', '));
  for (const home of skillsHomes()) {
    const dir = path.join(home, name);
    try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'SKILL.md'), clean); }
    catch (e) { console.warn('[skills] write failed for ' + name + ' in ' + home + ': ' + e.message); }
  }
  return { ok: true, stripped };
}
// Install a WHOLE skill package (folder: SKILL.md + references/ + assets/ + scripts/ …)
// into every engine's skills home. Copies the entire tree so multi-file skills work,
// then rewrites the top-level SKILL.md with non-neutral frontmatter stripped. srcDir must
// contain SKILL.md at its root. Backs up an existing SKILL.md and replaces the dir contents.
function installSkillTreeAllEngines(name, srcDir) {
  const skillMdPath = path.join(srcDir, 'SKILL.md');
  let cleanMd = null, stripped = [];
  try {
    const c = stripNonNeutralFrontmatter(fs.readFileSync(skillMdPath, 'utf8'));
    cleanMd = c.markdown; stripped = c.stripped;
  } catch (e) { throw new Error('The skill folder has no readable SKILL.md.'); }
  if (stripped.length) console.warn('[skills] stripped engine-specific frontmatter from "' + name + '": ' + stripped.join(', '));
  // File inventory (relative paths) for install evidence / UI note.
  const files = [];
  (function walk(d, rel) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r); else files.push(r);
    }
  })(srcDir, '');
  let overwritten = false;
  for (const home of skillsHomes()) {
    const dir = path.join(home, name);
    try {
      fs.mkdirSync(home, { recursive: true });
      // Overwrite: move the ENTIRE existing skill dir aside to a sibling backup (never
      // a .bak inside dir — the rm below would nuke it), so a customized skill stays
      // fully recoverable. Then copy the fresh tree in clean (no stale files linger).
      if (fs.existsSync(path.join(dir, 'SKILL.md'))) {
        overwritten = true;
        const bak = dir + '.bak-' + Date.now();
        try { fs.rmSync(dir + '.bak', { recursive: true, force: true }); } catch { /* */ }
        try { fs.renameSync(dir, bak); } catch { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ } }
      } else { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ } }
      fs.cpSync(srcDir, dir, { recursive: true, force: true, filter: (s) => path.basename(s) !== '.git' });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), cleanMd);
    } catch (e) { console.warn('[skills] tree write failed for ' + name + ' in ' + home + ': ' + e.message); }
  }
  return { ok: true, stripped, files, overwritten };
}

module.exports = {
  getEngine, setEngine, moduleFor, engineChoice, readConfig, writeConfig, APP_DIR, CONFIG_FILE,
  skillsHomes, installSkillAllEngines, installSkillTreeAllEngines, parseFrontmatterKeys, stripNonNeutralFrontmatter, SKILL_FRONTMATTER_ALLOW,
};
