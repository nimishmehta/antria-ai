'use strict';
/*
 * CREATE-ROLE AUTHORING (spec §3) — end-to-end on the shared lib/roles.js helpers that
 * the runtime endpoints (/api/roles/add, /api/roles/delete, draft) call. We exercise the
 * SAME code the server runs, but against a THROWAWAY sidecar + throwaway agents dir so the
 * real app-state home and ~/.claude are never touched.
 *
 * Proves:
 *  1. create a user role -> appears in the merged roster (first-class custom member)
 *  2. its agent def is written to the USER area, NEVER the app bundle (design call #1)
 *  3. attach a skill -> reflected in the merged roster after re-merge (no restart)
 *  4. delete: a custom role is removed; a bundled role becomes a tombstone (hidden)
 *  5. ANTI-DRIFT: server.js has NO second merge implementation — it delegates to lib/roles.js
 *
 * Run:  bun test/create-role.test.js     (also runs under node)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
function t(name, fn) { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + (e && e.stack || e)); } }

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'antria-create-role-'));
const SIDECAR = path.join(TMP, 'role-overrides.json');
const AGENTS_DIR = path.join(TMP, 'agents');   // stands in for ~/.claude/agents
const OPTS = { userOverridesFile: SIDECAR };
function readSidecar() { try { return JSON.parse(fs.readFileSync(SIDECAR, 'utf8')); } catch { return {}; } }
function writeSidecar(ov) { fs.writeFileSync(SIDECAR, JSON.stringify(ov, null, 2)); }

const roles = require('../lib/roles');
const { FOUNDER_ROLES } = require('../founders');
const BUNDLE_ROOT = path.resolve(__dirname, '..');

// (1) CREATE: validate id + write the custom entry -> merged roster shows a first-class member.
t('create a user role -> appears in merged roster as a first-class member', () => {
  let ov = readSidecar();
  const v = roles.validateNewRoleId('Growth Hacker', ov);
  assert.ok(v.ok, 'id validates'); assert.strictEqual(v.id, 'growth-hacker');
  ov[v.id] = roles.buildCustomRoleEntry({
    role: 'Growth Hacker',
    blurb: 'Finds and tests growth channels.',
    instruction: 'You are the Growth Hacker. You find and test new growth channels.',
    skills: ['/cold-email'],
  });
  writeSidecar(ov);
  const merged = roles.loadMergedRoles(OPTS);
  assert.ok(merged['growth-hacker'], 'custom role present in roster');
  assert.strictEqual(merged['growth-hacker'].custom, true);
  assert.strictEqual(merged['growth-hacker'].role, 'Growth Hacker');
  assert.deepStrictEqual(merged['growth-hacker'].skills, ['/cold-email']);
  assert.ok(merged['growth-hacker'].instruction.includes('MANDATED SOURCES'), 'MANDATE contract appended');
  assert.ok(merged['growth-hacker'].agentPrompt.includes('AUTO MODE') || merged['growth-hacker'].agentPrompt.length > 0, 'agentPrompt built');
});

// (2) AGENT DEF -> USER AREA, never the bundle (design call #1).
t('agent def is written to the user area, NEVER the app bundle', () => {
  const merged = roles.loadMergedRoles(OPTS);
  const fp = roles.writeUserAgentDef('growth-hacker', merged['growth-hacker'], AGENTS_DIR);
  assert.ok(fs.existsSync(fp), 'agent def file written');
  assert.ok(fp.startsWith(AGENTS_DIR + path.sep), 'written INTO the user agents dir');
  assert.ok(!fp.startsWith(BUNDLE_ROOT + path.sep), 'NEVER inside the app bundle (' + fp + ')');
  const md = fs.readFileSync(fp, 'utf8');
  assert.ok(md.startsWith('---\nname: growth-hacker\n'), 'valid agent frontmatter');
  assert.ok(md.includes('## Skills you draw on'), 'renders the skills section');
  // The real userAgentsHome (no override) resolves OUTSIDE the bundle, under ~/.claude.
  const realHome = roles.userAgentsHome();
  assert.ok(!realHome.startsWith(BUNDLE_ROOT + path.sep), 'default agents home is outside the bundle');
});

// (3) ATTACH A SKILL -> reflected after re-merge (the "regenerate, live, no restart" path).
t('attach a skill -> reflected in the merged roster', () => {
  const ov = readSidecar();
  ov['growth-hacker'].skills = ['/cold-email', '/xlsx'];   // full-replace, as the UI sends
  writeSidecar(ov);
  const merged = roles.loadMergedRoles(OPTS);
  assert.deepStrictEqual(merged['growth-hacker'].skills, ['/cold-email', '/xlsx']);
  // the regenerated agent def carries the new skill too
  const fp = roles.writeUserAgentDef('growth-hacker', merged['growth-hacker'], AGENTS_DIR);
  assert.ok(fs.readFileSync(fp, 'utf8').includes('- /xlsx'), 'agent def reflects attached skill');
});

// (4) DELETE: custom -> removed; bundled -> tombstone (hidden, bundle untouched).
t('delete custom role -> removed; delete bundled role -> tombstone', () => {
  let ov = readSidecar();
  const d1 = roles.applyDelete(ov, 'growth-hacker');
  assert.strictEqual(d1.removed, true); assert.strictEqual(d1.tombstoned, false);
  writeSidecar(ov);
  assert.ok(!roles.loadMergedRoles(OPTS)['growth-hacker'], 'custom role gone after delete');

  ov = readSidecar();
  const d2 = roles.applyDelete(ov, 'seo-specialist');   // a bundled role
  assert.strictEqual(d2.tombstoned, true); assert.strictEqual(d2.removed, false);
  writeSidecar(ov);
  const merged = roles.loadMergedRoles(OPTS);
  assert.ok(!merged['seo-specialist'], 'tombstoned bundled role hidden from roster');
  assert.ok(FOUNDER_ROLES['seo-specialist'], 'the bundle itself is NOT mutated');
});

// (4b) VALIDATION: collisions + bad ids are rejected with a plain message.
t('validation rejects built-in collision, live custom collision, and bad ids', () => {
  const ov = { 'my-helper': { custom: true, role: 'My Helper' } };
  assert.ok(!roles.validateNewRoleId('engineer', ov).ok, 'built-in id rejected');
  assert.ok(!roles.validateNewRoleId('My Helper', ov).ok, 'existing custom id rejected');
  assert.ok(!roles.validateNewRoleId('9bad', ov).ok, 'must start with a letter');
  assert.ok(roles.validateNewRoleId('brand-new-role', ov).ok, 'a fresh id passes');
  // a tombstoned id is reusable (and the id rule requires >= 2 chars, starting with a letter)
  assert.ok(roles.validateNewRoleId('xy', { xy: { deleted: true } }).ok, 'tombstoned id is reusable');
});

// (5) ANTI-DRIFT: server.js must NOT carry its own merge implementation — it delegates to
//     lib/roles.js, so the build-time generators and the runtime can never disagree.
t('anti-drift: server.js has no second merge implementation (delegates to lib/roles.js)', () => {
  const src = fs.readFileSync(path.join(BUNDLE_ROOT, 'server.js'), 'utf8');
  assert.ok(/require\('\.\/lib\/roles'\)/.test(src), 'server.js requires lib/roles');
  assert.ok(/roleLib\.loadMergedRoles\(\)/.test(src), 'reloadRoles delegates to loadMergedRoles');
  assert.ok(!/function\s+mergeRole\s*\(/.test(src), 'server.js defines NO inline mergeRole');
  assert.ok(!/function\s+customRoleBase\s*\(/.test(src), 'server.js defines NO inline customRoleBase');
  assert.ok(!/function\s+loadMergedRoles\s*\(/.test(src), 'server.js defines NO inline loadMergedRoles');
});

// (5b) ANTI-DRIFT behavioural: the ONE renderer is shared by generate-agents.js.
t('anti-drift: generate-agents.js uses the shared renderAgentMarkdown', () => {
  const src = fs.readFileSync(path.join(BUNDLE_ROOT, 'generate-agents.js'), 'utf8');
  assert.ok(/renderAgentMarkdown/.test(src), 'generate-agents.js imports the shared renderer');
  assert.ok(!/const SUPERPOWERS\s*=/.test(src), 'no private duplicate of the agent-body boilerplate');
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
