'use strict';
/*
 * Skill ledger + fetch-and-pin (spec §4.1/§4.2/§5).
 *
 * The LEDGER is the source of truth for what a user ADDED and from where: id, source
 * (upload | { repo, subdir, commit }), sha256 of the installed tree, addedAt, vet tier.
 * It lives in the engine-neutral app-state home (~/.founders-office/fleetview/
 * skills-ledger.json) — NEVER the app bundle, same Phase 0 user-data model as the role
 * sidecar. (The spec's literal name was ~/.claude/office-store.json; we keep the ledger
 * engine-neutral in FLEET_DIR for the same reason the role sidecar deviates — a Codex-only
 * install has no ~/.claude. Same intent, engine-neutral location.)
 *
 * fetch-and-pin (§4.2): resolve a GitHub ref to a CONCRETE commit SHA, download that exact
 * subtree AT that SHA, and write the snapshot to disk. The pinned snapshot is the artifact —
 * we never execute from a live URL and never re-fetch implicitly; an update is a new explicit
 * fetch-and-pin (new SHA). Everything is usable OFFLINE once written. `fetchImpl` is injectable
 * so tests pin deterministically without touching the network.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const CP = require('child_process');
const { FLEET_DIR } = require('./appdir');

function ledgerPath(opts = {}) { return opts.ledgerFile || path.join(FLEET_DIR, 'skills-ledger.json'); }
function readLedger(opts = {}) {
  try { const o = JSON.parse(fs.readFileSync(ledgerPath(opts), 'utf8')); return (o && o.skills) ? o : { schema: 1, skills: {} }; }
  catch { return { schema: 1, skills: {} }; }
}
function writeLedger(led, opts = {}) {
  const fp = ledgerPath(opts);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(led, null, 2));
}
function recordSkill(id, entry, opts = {}) {
  const led = readLedger(opts);
  led.skills[id] = { id, addedAt: new Date().toISOString(), ...entry };
  writeLedger(led, opts);
  return led.skills[id];
}
function getSkill(id, opts = {}) { return readLedger(opts).skills[id] || null; }
function removeSkill(id, opts = {}) {
  const led = readLedger(opts);
  if (!led.skills[id]) return false;
  delete led.skills[id]; writeLedger(led, opts); return true;
}

// Deterministic sha256 over a directory tree: hash each file's relative POSIX path + its
// bytes, in sorted path order. Stable across machines → drift detection (spec §5).
function sha256OfTree(dir) {
  const files = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
      if (e.name === '.git') continue;
      const fp = path.join(d, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(fp, r);
      else if (e.isFile()) files.push([r, fp]);
    }
  };
  walk(dir, '');
  files.sort((a, b) => a[0] < b[0] ? -1 : 1);
  const h = crypto.createHash('sha256');
  for (const [r, fp] of files) { h.update(r, 'utf8'); h.update('\0'); h.update(fs.readFileSync(fp)); h.update('\0'); }
  return h.digest('hex');
}

// Copy a skill tree into each engine skills home as <home>/<id>/… (overwrites, keeps tree).
// Returns { files }. Used by tests with temp homes; the RUNTIME uses engine.installSkillTree-
// AllEngines (which additionally enforces engine-neutral frontmatter). Both are plain copies.
function copyTreeToHomes(id, srcDir, homes) {
  let files = 0;
  for (const home of homes) {
    const dst = path.join(home, id);
    try { fs.rmSync(dst, { recursive: true, force: true }); } catch { /* */ }
    fs.mkdirSync(dst, { recursive: true });
    fs.cpSync(srcDir, dst, { recursive: true });
  }
  const count = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) count(path.join(d, e.name)); else files++; } };
  try { count(srcDir); } catch { /* */ }
  return { files };
}

// ---- GitHub fetch-and-pin -------------------------------------------------------------
// Parse a github.com web URL → { owner, repo, ref, subdir }. Accepts repo-root and
// /tree/<ref>/<subdir>. (blob links are single files — handled by the caller's raw path.)
function parseGithub(u) {
  const m = String(u).match(/^https:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.+?))?)?\/?$/i);
  if (!m) return null;
  return { owner: m[1], repo: m[2], ref: m[3] || null, subdir: m[4] ? m[4].replace(/\/+$/, '') : null };
}

async function _fetch(fetchImpl, url, opts) { return (fetchImpl || globalThis.fetch)(url, opts); }

// Resolve a ref (branch/tag/sha, or null→default branches) to a CONCRETE commit sha.
// Uses the GitHub commits API; parses DEFENSIVELY (never trusts an exact shape).
async function resolvePinnedCommit(gh, { fetchImpl } = {}) {
  const refs = gh.ref ? [gh.ref] : ['HEAD'];
  let lastErr = null;
  for (const ref of refs) {
    const api = 'https://api.github.com/repos/' + gh.owner + '/' + gh.repo + '/commits/' + encodeURIComponent(ref);
    try {
      const r = await _fetch(fetchImpl, api, { headers: { 'user-agent': 'founders-office', accept: 'application/vnd.github+json' } });
      if (!r || !r.ok) { lastErr = new Error('Could not resolve that repository (' + (r && r.status) + ').'); continue; }
      let body; try { body = await r.json(); } catch { body = null; }
      const sha = body && typeof body.sha === 'string' ? body.sha : (body && body.commit && body.commit.sha);
      if (sha && /^[0-9a-f]{7,40}$/i.test(sha)) return sha;
      lastErr = new Error('That repository link did not resolve to a commit.');
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('Could not resolve that repository.');
}

// Download the repo tarball AT a concrete sha and extract → a temp dir. Returns the extracted
// top dir. codeload serves any ref (incl. a full sha) at /tar.gz/<ref>.
async function downloadTarballAtSha(gh, sha, { fetchImpl, workdir } = {}) {
  const url = 'https://codeload.github.com/' + gh.owner + '/' + gh.repo + '/tar.gz/' + sha;
  const r = await _fetch(fetchImpl, url, { headers: { 'user-agent': 'founders-office' } });
  if (!r || !r.ok) throw new Error('Could not download the skill (' + (r && r.status) + ').');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 30 * 1024 * 1024) throw new Error('That repository is too large (max 30 MB).');
  const tmp = fs.mkdtempSync(path.join(workdir || os.tmpdir(), 'skill-pin-'));
  const tp = path.join(tmp, 'repo.tar.gz'); fs.writeFileSync(tp, buf);
  try { CP.execFileSync('tar', ['-xzf', tp, '-C', tmp], { timeout: 30000 }); }
  catch { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ } throw new Error('Could not unpack that repository.'); }
  try { fs.rmSync(tp, { force: true }); } catch { /* */ }
  const kids = fs.readdirSync(tmp, { withFileTypes: true }).filter((e) => e.isDirectory());
  return { tmp, top: kids.length === 1 ? path.join(tmp, kids[0].name) : tmp };
}

// Find the shallowest SKILL.md under root → its folder (the actual skill dir).
function findSkillDir(root) {
  let found = null, depth = Infinity;
  const walk = (d, dep) => { let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) { if (e.name === '.git') continue; const fp = path.join(d, e.name);
      if (e.isDirectory()) walk(fp, dep + 1); else if (e.name === 'SKILL.md' && dep < depth) { found = path.dirname(fp); depth = dep; } } };
  walk(root, 0);
  return found;
}

// Full fetch-and-pin for a github URL → { dir (holds SKILL.md), commit, base, tmp, source }.
// `dir`/`tmp` is a staged snapshot; the caller places it + records { source, sha256 } in the
// ledger. OFFLINE after this returns (the bytes are on local disk). `tmp` must be rm'd by caller.
async function fetchAndPinGithub(url, { fetchImpl, workdir } = {}) {
  const gh = parseGithub(url);
  if (!gh) throw new Error('That is not a GitHub repository link.');
  const commit = await resolvePinnedCommit(gh, { fetchImpl });
  const { tmp, top } = await downloadTarballAtSha(gh, commit, { fetchImpl, workdir });
  const searchRoot = gh.subdir ? path.join(top, gh.subdir) : top;
  let dir = null;
  try { if (fs.statSync(searchRoot).isDirectory()) dir = findSkillDir(searchRoot); } catch { /* */ }
  if (!dir) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ } throw new Error(gh.subdir ? 'No SKILL.md in that folder of the repo.' : 'That repository has no SKILL.md — it is not a skill.'); }
  const base = gh.subdir ? (gh.subdir.split('/').filter(Boolean).pop() || gh.repo) : path.basename(dir);
  return { dir, commit, base, tmp, source: { repo: gh.owner + '/' + gh.repo, subdir: gh.subdir || null, commit } };
}

module.exports = {
  ledgerPath, readLedger, recordSkill, getSkill, removeSkill,
  sha256OfTree, copyTreeToHomes,
  parseGithub, resolvePinnedCommit, downloadTarballAtSha, fetchAndPinGithub, findSkillDir,
};
