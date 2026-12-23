'use strict';
/*
 * PERSONALITY (additive voice) + NAME quick-edit — persistence, survives-update, user-wins,
 * and REAL injection into the generated persona. Throwaway sidecar; real state untouched.
 *
 * Run:  bun test/personality.test.js   (also runs under node)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
function t(name, fn) { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + (e && e.stack || e)); } }

let roles = require('../lib/roles');
const { FOUNDER_ROLES } = require('../founders');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'antria-pers-'));
const SIDECAR = path.join(TMP, 'role-overrides.json');
const OPTS = { userOverridesFile: SIDECAR };
const writeSidecar = (o) => fs.writeFileSync(SIDECAR, JSON.stringify(o, null, 2));
const PERS = 'Blunt and direct — say it straight, no hedging.';

// (1) NAME quick-edit persists + surfaces via the persona resolver (all member display paths).
t('name quick-edit persists + surfaces in the persona resolver', () => {
  writeSidecar({ engineer: { name: 'Ravindra' } });
  const m = roles.loadMergedRoles(OPTS);
  assert.strictEqual(m.engineer.name, 'Ravindra');
  assert.strictEqual(roles.personaFor('engineer', m).name, 'Ravindra', 'member display name');
  assert.strictEqual(roles.personaFor('engineer', m).role, 'Engineer / Builder', 'title intact');
});

// (2) PERSONALITY persists, is carried on the role, and is REALLY injected into the generated
//     instruction + agentPrompt (so replies reflect it) — additive, role text still present.
t('personality persists + is injected into the generated persona text', () => {
  writeSidecar({ engineer: { personality: PERS } });
  const m = roles.loadMergedRoles(OPTS);
  assert.strictEqual(m.engineer.personality, PERS, 'carried on the role');
  assert.ok(m.engineer.agentPrompt.includes(PERS), 'personality injected into agentPrompt');
  assert.ok(m.engineer.instruction.includes(PERS), 'personality injected into instruction');
  assert.ok(/YOUR PERSONALITY/.test(m.engineer.agentPrompt), 'labeled as personality flavor');
  assert.ok(/ADDITIVE FLAVOR/.test(m.engineer.agentPrompt), 'guarded as additive, not overriding');
  // the ROLE's own job text is still there (not replaced)
  assert.ok(m.engineer.agentPrompt.includes(FOUNDER_ROLES.engineer.body || 'Engineer') || m.engineer.agentPrompt.length > PERS.length + 100, 'role responsibilities remain');
  // and it reaches the generated AGENT DEFINITION the CLI reads
  assert.ok(roles.renderAgentMarkdown('engineer', m.engineer).includes(PERS), 'personality in the agent .md');
});

// (3) SURVIVES a simulated app update (user-wins), like name.
t('personality survives a simulated app update (user-wins)', () => {
  writeSidecar({ engineer: { personality: PERS } });
  assert.ok(roles.loadMergedRoles(OPTS).engineer.agentPrompt.includes(PERS));
  delete require.cache[require.resolve('../lib/roles')];
  delete require.cache[require.resolve('../founders')];
  roles = require('../lib/roles');
  assert.ok(roles.loadMergedRoles(OPTS).engineer.agentPrompt.includes(PERS), 'survived the update');
});

// (4) A built-in with NO personality set is byte-for-byte unchanged from the shipped persona.
t('built-in with no personality is unchanged', () => {
  try { fs.unlinkSync(SIDECAR); } catch (_) {}
  const m = roles.loadMergedRoles(OPTS);
  assert.strictEqual(m.designer.personality, '', 'no personality by default');
  assert.strictEqual(m.designer.agentPrompt, FOUNDER_ROLES.designer.agentPrompt, 'agentPrompt unchanged');
  assert.strictEqual(m.designer.instruction, FOUNDER_ROLES.designer.instruction, 'instruction unchanged');
});

// (5) CUSTOM role personality is stored in the entry and injected too.
t('custom role personality is saved + injected', () => {
  const entry = roles.buildCustomRoleEntry({ name: 'Finn', role: 'Payroll Ops Nonprofit Expert', instruction: 'You are the Payroll Ops Nonprofit Expert.', personality: PERS });
  assert.strictEqual(entry.personality, PERS, 'stored in the sidecar entry');
  writeSidecar({ 'payroll-ops-nonprofit-expert': { custom: true, ...entry } });
  const m = roles.loadMergedRoles(OPTS);
  assert.strictEqual(m['payroll-ops-nonprofit-expert'].personality, PERS);
  assert.ok(m['payroll-ops-nonprofit-expert'].agentPrompt.includes(PERS), 'injected for custom role');
  // not double-injected
  assert.strictEqual(m['payroll-ops-nonprofit-expert'].agentPrompt.split('YOUR PERSONALITY').length - 1, 1, 'exactly one personality clause');
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
