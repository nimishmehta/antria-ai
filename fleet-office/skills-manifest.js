'use strict';
/*
 * AUTHORITATIVE ROLE→SKILL MANIFEST.
 *
 * Single source of truth for "which skills are MANDATORY for each role" and
 * "how does each skill ship". Derived DRY from founders.js (the per-role
 * `skills:` arrays) plus the founder's custom /graphify, then each distinct
 * skill is tagged by how it installs:
 *
 *   'ships-as-is'  — copy-only markdown (+ python for docx/xlsx/pptx, which the
 *                    app already bundles). Auto-installs and works immediately.
 *   'needs-engine' — SKILL.md copies fine, but the skill only RUNS once the
 *                    gstack runtime (compiled binary + bun + Chromium) or a CLI
 *                    (vercel) is present. Auto-install lays down the markdown so
 *                    the skill is discoverable/invokable; the heavy runtime is
 *                    handled by the first-run engine bootstrap hook (see
 *                    bootstrapEngineRuntime in install-skills.js).
 *   'methodology'  — a reference playbook named inline in the role prompt
 *                    (writing-plans, paul-graham-essays, …). NOT a standalone
 *                    installable skill folder — nothing to copy; it lives in the
 *                    role's own agent prompt. Listed for completeness only.
 */
const { FOUNDER_ROLES } = require('./founders');

// Skills whose SKILL.md installs fine but that only actually RUN with the gstack
// runtime (browser/QA/design-screenshot/deploy) or an external CLI.
const NEEDS_ENGINE = new Set([
  'browse', 'scrape', 'qa', 'benchmark',
  'design-consultation', 'design-review',
  'make-pdf',
  'vercel', 'setup-deploy', 'land-and-deploy',
]);

// Reference playbooks embedded in the role prompt — not installable skill dirs.
const METHODOLOGY = new Set([
  'paul-graham-essays', 'writing-plans', 'dispatching-parallel-agents',
  'test-driven-development', 'verification-before-completion', 'brainstorming',
]);

// Normalize a role's skill token ('/spec', 'writing-plans') → bare skill name.
function skillName(tok) { return String(tok || '').replace(/^\//, '').trim(); }

function classify(name) {
  if (METHODOLOGY.has(name)) return 'methodology';
  if (NEEDS_ENGINE.has(name)) return 'needs-engine';
  return 'ships-as-is';
}

// role key → [{ name, tag }]  (mandatory skills for that role)
const byRole = {};
for (const [key, r] of Object.entries(FOUNDER_ROLES)) {
  byRole[key] = (r.skills || []).map((t) => {
    const name = skillName(t);
    return { name, tag: classify(name) };
  });
}

// Distinct set of every installable mandatory skill (tag !== 'methodology'),
// with its tag. This is what the installer lays down.
const _seen = new Map();
for (const list of Object.values(byRole)) {
  for (const s of list) {
    if (s.tag === 'methodology') continue;
    if (!_seen.has(s.name)) _seen.set(s.name, s.tag);
  }
}
// Founder's custom /graphify is used by analyst/content-researcher/aeo and must
// ship regardless — belt-and-suspenders in case a role list ever drops it.
if (!_seen.has('graphify')) _seen.set('graphify', 'ships-as-is');

const MANDATORY_SKILLS = [...(_seen.entries())]
  .map(([name, tag]) => ({ name, tag }))
  .sort((a, b) => a.name.localeCompare(b.name));

module.exports = {
  FOUNDER_ROLES, byRole, MANDATORY_SKILLS, NEEDS_ENGINE, METHODOLOGY, classify, skillName,
};
