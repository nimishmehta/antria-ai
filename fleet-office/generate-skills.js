#!/usr/bin/env node
'use strict';
/*
 * Emit one engine-neutral SKILL per Founders Office staff role, so each specialist
 * is invokable as /<role> anywhere (including inside launched office sessions).
 * Source of truth: founders.js.
 *
 * ENGINE-NEUTRAL BY CONSTRUCTION: office skills may only carry the frontmatter keys
 * in the allowlist (name, description). Generation FAILS LOUDLY if any skill uses an
 * engine-specific key — this is the "all existing + future skills work on both
 * engines" guarantee.
 *
 * Skills are DUAL-WRITTEN to every engine's skills home (~/.claude/skills and
 * ~/.codex/skills) so switching engines never requires a reinstall.
 *
 *   node generate-skills.js
 */
// Consume the MERGED roster (bundled founders.js + the user sidecar, user-wins),
// NOT founders.js alone — so user-added / user-edited roles get a /<role> skill too.
// See lib/roles.js.
const { loadMergedRoles } = require('./lib/roles');
const FOUNDER_ROLES = loadMergedRoles();
const { installSkillAllEngines, parseFrontmatterKeys, SKILL_FRONTMATTER_ALLOW, skillsHomes } = require('./lib/engine');
const { installMandatorySkills, bootstrapEngineRuntime } = require('./lib/install-skills');

let n = 0;
for (const [key, r] of Object.entries(FOUNDER_ROLES)) {
  const skills = (r.skills || []).join(', ');
  const description = `${r.role} — ${r.blurb} Founders Office staff role; draws on ${skills}. ` +
    `Use when acting as the ${r.role} for a non-technical founder (reports in plain, jargon-free language).`;
  const body = `# ${r.role}\n\n${r.instruction}\n\n## Skills you draw on\n` +
    (r.skills || []).map((s) => `- ${s}`).join('\n') + '\n';
  const md = `---\nname: ${key}\ndescription: ${description.replace(/\s+/g, ' ').trim()}\n---\n\n${body}`;

  // Validation pass: refuse to generate if any frontmatter key is engine-specific.
  const bad = parseFrontmatterKeys(md).filter((k) => !SKILL_FRONTMATTER_ALLOW.includes(k));
  if (bad.length) {
    console.error(`Skill ${key} uses engine-specific frontmatter key ${bad[0]}; office skills must be engine-neutral.`);
    process.exit(1);
  }

  installSkillAllEngines(key, md);
  n++;
}
console.log(`Wrote ${n} engine-neutral staff skills to: ${skillsHomes().join(', ')}`);

// Lay down EVERY mandatory skill each role draws on (not just the 18 role files),
// copying the bundled skill folders into both engine homes. Idempotent + never
// clobbers a skill the user already has.
const rep = installMandatorySkills();
console.log(`Mandatory skills: ${rep.copied.length} copied, ${rep.skipped.length} already present`
  + (rep.missingSource.length ? `, ${rep.missingSource.length} missing from bundle (${rep.missingSource.join(', ')})` : ''));

// First-run engine runtime (gstack browser/QA/deploy). Hook only — see install-skills.js.
const boot = bootstrapEngineRuntime();
if (!boot.engineRuntimePresent) console.log('[engine] ' + boot.note);
