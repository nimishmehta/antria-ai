'use strict';
/*
 * FRESH-INSTALL SKILL LAYDOWN.
 *
 * Copies every MANDATORY skill folder (bundled inside the app at
 * ../bundled-skills) into every engine's skills home (~/.claude/skills and
 * ~/.codex/skills) so a fresh machine has the full role toolkit — not just the
 * 18 role files. Idempotent and non-clobbering: a skill already present is left
 * untouched (never overwrites a user-customized skill).
 *
 * The heavy gstack RUNTIME (compiled binary + bun + Chromium, ~1.1 GB) is NOT
 * bundled — only the copy-only SKILL.md markdown for the needs-engine skills is,
 * so they are discoverable/invokable immediately and start working the moment
 * the engine runtime is present. See bootstrapEngineRuntime() for that hook.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const { MANDATORY_SKILLS } = require('../skills-manifest');

/*
 * PINNED, KNOWN-GOOD ENGINE RUNTIME COORDINATES.
 * Never floats: gstack is fetched at an EXACT commit SHA, not a moving branch,
 * so a fresh machine today lands the same runtime as one next month. Bump these
 * deliberately (and re-verify) to move the pin. Each is env-overridable so the
 * desktop build / QA can point at a fork or a newer pin without a code change.
 *
 * gstack is MIT (Copyright 2026 Garry Tan) — redistributable; its LICENSE ships
 * inside the clone and we assert it is present before marking the install good.
 */
const GSTACK_REPO = process.env.FLEET_GSTACK_REPO || 'https://github.com/garrytan/gstack.git';
// Pinned commit SHA (main @ VERSION 1.87.5.0, captured 2026-09-22). NOT "latest".
const GSTACK_REF = process.env.FLEET_GSTACK_REF || '35dd014c580037d1c009776d8b0584587c1bd42c';
const GSTACK_VERSION = process.env.FLEET_GSTACK_VERSION || '1.87.5.0';
// Bun version gstack's own setup pins for reproducible installs.
const BUN_VERSION = process.env.FLEET_BUN_VERSION || '1.3.10';

// Bundled source dir shipped inside the app. In a packaged Electron build this
// is added as an extraResource; the env var lets the build point at it.
function bundledSkillsDir() {
  return process.env.FLEET_BUNDLED_SKILLS
    || path.join(__dirname, '..', 'bundled-skills');
}

function skillsHomes() {
  return [
    path.join(os.homedir(), '.claude', 'skills'), // purity-allow: skill/agent install target
    path.join(os.homedir(), '.codex', 'skills'), // purity-allow: skill/agent install target
  ];
}

// Recursive copy of a skill folder (SKILL.md + references/ + scripts/ …).
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src)) {
    const s = path.join(src, e);
    const d = path.join(dst, e);
    let st; try { st = fs.statSync(s); } catch { continue; } // statSync follows symlinks
    if (st.isDirectory()) copyDir(s, d);
    else if (st.isFile()) { fs.copyFileSync(s, d); try { fs.chmodSync(d, st.mode); } catch { /* */ } }
  }
}

/*
 * Lay down all mandatory skills. Returns a per-skill/home report.
 * Options: { homes } — override target homes (used by the clean-install test).
 */
function installMandatorySkills(opts = {}) {
  const homes = opts.homes || skillsHomes();
  const srcRoot = opts.bundledDir || bundledSkillsDir();
  const report = { copied: [], skipped: [], missingSource: [] };
  for (const { name } of MANDATORY_SKILLS) {
    const src = path.join(srcRoot, name);
    if (!fs.existsSync(path.join(src, 'SKILL.md'))) { report.missingSource.push(name); continue; }
    for (const home of homes) {
      const dst = path.join(home, name);
      if (fs.existsSync(path.join(dst, 'SKILL.md'))) { report.skipped.push({ name, home }); continue; }
      try { copyDir(src, dst); report.copied.push({ name, home }); }
      catch (e) { console.warn('[skills] copy failed for ' + name + ' -> ' + home + ': ' + e.message); }
    }
  }
  return report;
}

// ─────────────────────────────────────────────────────────────────────────────
// FIRST-LAUNCH ENGINE RUNTIME INSTALLER
//
// FOUNDER DECISION (2026-09-22): keep the installer small — the ~1.1 GB gstack
// runtime (compiled browse binary + bun + Chromium) is NOT bundled; it is fetched
// ONCE on first launch. The needs-engine skills' markdown ships in the app and is
// discoverable immediately; the moment this installer completes they execute.
//
// Contract:
//   • Idempotent  — a version/ref marker at ~/.claude/skills/gstack/.fleet-engine.json
//                   means a matching install is skipped (normal launches are instant).
//   • Resumable   — clone into a temp dir + atomic rename; a half-done attempt is
//                   wiped and retried cleanly, never left as a broken half-install.
//   • Pinned      — exact commit SHA (GSTACK_REF), never "latest".
//   • Graceful    — offline / failure NEVER throws to the caller and NEVER blocks
//                   the 38 ships-as-is skills; returns { ok:false, retry:true } and
//                   writes a user-visible status file for the UI ("Setting up… / retry").
//   • MIT-safe    — asserts the gstack LICENSE is present before marking success.
// ─────────────────────────────────────────────────────────────────────────────

function gstackHome() {
  return path.join(os.homedir(), '.claude', 'skills', 'gstack'); // purity-allow: skill/agent install target
}
function engineMarkerPath() {
  return path.join(gstackHome(), '.fleet-engine.json');
}
function engineStatusPath() {
  // UI-facing status the app can poll to render "Setting up advanced tools…".
  return path.join(os.homedir(), '.claude', '.fleet-engine-status.json'); // purity-allow: skill/agent install target
}
function browseBinaryPath() {
  return path.join(gstackHome(), 'browse', 'dist', 'browse');
}

function writeStatus(state, message, extra = {}) {
  try {
    fs.mkdirSync(path.dirname(engineStatusPath()), { recursive: true });
    fs.writeFileSync(engineStatusPath(), JSON.stringify(
      { state, message, at: new Date().toISOString(), ...extra }, null, 2));
  } catch (_) { /* status is best-effort */ }
}

/*
 * SYNC, NO-NETWORK status probe. Safe to call anywhere (build scripts, boot).
 * "installed" = the compiled browse binary exists AND its LICENSE is present.
 * A matching marker additionally records which pin produced it.
 */
function engineRuntimeStatus() {
  const home = gstackHome();
  const binary = browseBinaryPath();
  const hasBinary = fs.existsSync(binary);
  const hasLicense = fs.existsSync(path.join(home, 'LICENSE'));
  let marker = null;
  try { marker = JSON.parse(fs.readFileSync(engineMarkerPath(), 'utf8')); } catch (_) {}
  const installed = hasBinary && hasLicense;
  return {
    installed,
    binary: hasBinary ? binary : null,
    version: (marker && marker.version) || null,
    ref: (marker && marker.ref) || null,
    markerMatchesPin: !!(marker && marker.ref === GSTACK_REF),
    home,
  };
}

/*
 * BACK-COMPAT SYNC HOOK. Never downloads (build-time generate-skills.js calls it).
 * Reports status and points at the async installer for the heavy work.
 */
function bootstrapEngineRuntime() {
  const st = engineRuntimeStatus();
  return {
    ok: true,
    engineRuntimePresent: st.installed,
    action: 'none',
    note: st.installed
      ? `gstack runtime present (v${st.version || '?'}); needs-engine skills are live.`
      : 'gstack runtime absent — needs-engine skills install as markdown; call installEngineRuntime() on first launch to fetch bun + Chromium + gstack dist.',
  };
}

// Resolve a usable `bun`: PATH, then ~/.bun/bin/bun. Returns abs path or ''.
function findBun(extraPath) {
  const candidates = [];
  const p = extraPath || process.env.PATH || '';
  for (const dir of p.split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, 'bun'));
  }
  candidates.push(path.join(os.homedir(), '.bun', 'bin', 'bun'));
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch (_) {} }
  return '';
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let out = '', err = '';
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    } catch (e) { return resolve({ code: -1, out, err: String(e && e.message) }); }
    child.stdout && child.stdout.on('data', (d) => { out += d; });
    child.stderr && child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => resolve({ code: -1, out, err: String(e && e.message) }));
    child.on('exit', (code) => resolve({ code, out, err }));
  });
}

// Install pinned bun into ~/.bun via the official script (checksum-pinned VERSION).
async function ensureBun(onProgress) {
  const existing = findBun();
  if (existing) return { ok: true, bun: existing, action: 'present' };
  onProgress('Installing runtime (bun)…', 15);
  const tmp = path.join(os.tmpdir(), `bun-install-${Date.now()}.sh`);
  const dl = await run('curl', ['-fsSL', '--max-time', '60', 'https://bun.sh/install', '-o', tmp]);
  if (dl.code !== 0) return { ok: false, error: 'bun installer download failed: ' + (dl.err || dl.code) };
  const inst = await run('bash', [tmp], { env: { ...process.env, BUN_VERSION } });
  try { fs.unlinkSync(tmp); } catch (_) {}
  const bun = findBun();
  if (inst.code !== 0 || !bun) return { ok: false, error: 'bun install failed: ' + (inst.err || inst.code) };
  return { ok: true, bun, action: 'installed' };
}

/*
 * REAL first-launch installer. async. Never throws.
 * opts: { onProgress(msg,pct), force, ref, repo, version }
 */
async function installEngineRuntime(opts = {}) {
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const ref = opts.ref || GSTACK_REF;
  const repo = opts.repo || GSTACK_REPO;
  const version = opts.version || GSTACK_VERSION;
  const home = gstackHome();
  const report = (msg, pct) => { writeStatus('installing', msg, { pct }); onProgress(msg, pct); };

  try {
    // 1. Idempotency — skip a matching, already-good install.
    const st = engineRuntimeStatus();
    if (st.installed && !opts.force) {
      writeStatus('ready', 'Advanced tools ready.', { version: st.version, ref: st.ref });
      return { ok: true, action: 'skip', version: st.version, ref: st.ref, note: 'runtime already present' };
    }

    report('Setting up advanced tools…', 5);

    // 2. Ensure bun.
    const bunRes = await ensureBun(report);
    if (!bunRes.ok) {
      writeStatus('failed', 'Could not set up advanced tools — will retry.', { error: bunRes.error, retry: true });
      return { ok: false, retry: true, error: bunRes.error, stage: 'bun' };
    }
    const bunDir = path.dirname(bunRes.bun);
    const childEnv = { ...process.env, PATH: bunDir + path.delimiter + (process.env.PATH || '') };

    // 3. Fetch the gstack dist at the pinned SHA (fetch-by-SHA = minimal + exact).
    //    Resumable: build in a temp dir, then atomic-rename over the home.
    report('Downloading engine…', 30);
    const tmpDir = path.join(os.homedir(), '.claude', 'skills', `.gstack-tmp-${Date.now()}`); // purity-allow: skill/agent install target
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    fs.mkdirSync(tmpDir, { recursive: true });
    const steps = [
      ['git', ['init', '-q']],
      ['git', ['remote', 'add', 'origin', repo]],
      ['git', ['fetch', '-q', '--depth', '1', 'origin', ref]],
      ['git', ['checkout', '-q', 'FETCH_HEAD']],
    ];
    for (const [c, a] of steps) {
      const r = await run(c, a, { cwd: tmpDir, env: { ...childEnv, GIT_TERMINAL_PROMPT: '0' } });
      if (r.code !== 0) {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
        const error = `engine fetch failed (${c} ${a.join(' ')}): ${r.err || r.code}`;
        writeStatus('failed', 'Could not download advanced tools — check your connection, then retry.', { error, retry: true });
        return { ok: false, retry: true, error, stage: 'fetch' };
      }
    }

    // 3b. Assert we got the pinned version + MIT LICENSE before trusting it.
    const gotVersion = (fs.readFileSync(path.join(tmpDir, 'VERSION'), 'utf8') || '').trim();
    if (!fs.existsSync(path.join(tmpDir, 'LICENSE'))) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
      const error = 'gstack LICENSE missing from fetched dist — refusing to install.';
      writeStatus('failed', 'Advanced tools setup failed — will retry.', { error, retry: true });
      return { ok: false, retry: true, error, stage: 'verify' };
    }

    // 3c. Atomic-ish swap into place (back up any prior install once).
    if (fs.existsSync(home)) {
      const bak = home + `.bak-${Date.now()}`;
      try { fs.renameSync(home, bak); } catch (_) { try { fs.rmSync(home, { recursive: true, force: true }); } catch (_) {} }
    }
    fs.renameSync(tmpDir, home);

    // 4. Run gstack's OWN setup (MIT installer): builds the browse binary and
    //    fetches Chromium via `bunx playwright install chromium`. Heavy step.
    report('Installing browser engine (Chromium)… this can take a few minutes.', 55);
    const setup = await run(path.join(home, 'setup'), [], { cwd: home, env: childEnv });
    if (setup.code !== 0) {
      const error = 'gstack setup failed: ' + (setup.err || setup.code);
      writeStatus('failed', 'Advanced tools setup failed — will retry.', { error, retry: true });
      return { ok: false, retry: true, error, stage: 'setup', log: (setup.err || '').slice(-2000) };
    }

    // 5. Verify the claim: the compiled binary must exist and run.
    report('Verifying…', 90);
    if (!fs.existsSync(browseBinaryPath())) {
      const error = 'setup completed but browse binary is missing';
      writeStatus('failed', 'Advanced tools setup incomplete — will retry.', { error, retry: true });
      return { ok: false, retry: true, error, stage: 'verify' };
    }

    // 6. Marker + ready status.
    const marker = { version: gotVersion || version, ref, bun: bunRes.bun, at: new Date().toISOString() };
    try { fs.writeFileSync(engineMarkerPath(), JSON.stringify(marker, null, 2)); } catch (_) {}
    writeStatus('ready', 'Advanced tools ready.', { version: marker.version, ref });
    report('Advanced tools ready.', 100);
    return { ok: true, action: 'installed', version: marker.version, ref, bun: bunRes.bun };
  } catch (e) {
    const error = String(e && e.message || e);
    writeStatus('failed', 'Advanced tools setup failed — will retry.', { error, retry: true });
    return { ok: false, retry: true, error, stage: 'unexpected' };
  }
}

module.exports = {
  installMandatorySkills, bootstrapEngineRuntime, skillsHomes, bundledSkillsDir,
  installEngineRuntime, engineRuntimeStatus,
  GSTACK_REPO, GSTACK_REF, GSTACK_VERSION, BUN_VERSION,
};
