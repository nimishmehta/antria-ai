'use strict';
/*
 * FRIENDLY ROLE NAMES (founder naming decision) — shipped defaults, rename-persists-and-wins
 * (survives-update), and custom-role names. Throwaway sidecar; real app state untouched.
 *
 * Run:  bun test/role-names.test.js   (also runs under node)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
function t(name, fn) { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + (e && e.stack || e)); } }

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'antria-names-'));
const SIDECAR = path.join(TMP, 'role-overrides.json');
const OPTS = { userOverridesFile: SIDECAR };
const writeSidecar = (o) => fs.writeFileSync(SIDECAR, JSON.stringify(o, null, 2));

let roles = require('../lib/roles');
const { FOUNDER_ROLES, DEFAULT_ROLE_NAMES } = require('../founders');
const EXPECT = {
  founder: 'Alex', 'chief-of-staff': 'Sam', 'product-strategist': 'Priya', 'gtm-strategist': 'Diego',
  engineer: 'Ravi', designer: 'Lena', 'marketing-lead': 'Maya', copywriter: 'Noah',
  'growth-lead': 'Grace', 'support-lead': 'Sofia', 'finance-lead': 'Felix', 'ops-lead': 'Omar',
  devops: 'Devin', 'security-compliance-lead': 'Simone', analyst: 'Arjun', reviewer: 'Rhea',
  'content-researcher': 'Cleo', 'seo-specialist': 'Sean', 'aeo-specialist': 'Aria', 'delivery-lead': 'Daniel',
};

// (1) Every built-in role resolves a non-empty default name, matching the founder's mapping.
t('every built-in role has its shipped default friendly name', () => {
  try { fs.unlinkSync(SIDECAR); } catch (_) {}
  const merged = roles.loadMergedRoles(OPTS);
  for (const k of Object.keys(FOUNDER_ROLES)) {
    assert.ok(merged[k].name && merged[k].name.trim(), k + ' has a name');
    assert.strictEqual(merged[k].name, EXPECT[k], k + ' default name');
    assert.strictEqual(DEFAULT_ROLE_NAMES[k], EXPECT[k], k + ' mapping in founders.js');
  }
  // the name is ADDED, not a replacement — the role title is still present.
  assert.strictEqual(merged.engineer.role, 'Engineer / Builder');
  assert.strictEqual(merged.engineer.name, 'Ravi');
});

// (2) RENAME persists to the sidecar, wins over the default, and SURVIVES an app update.
t('rename wins over default and survives a simulated app update', () => {
  writeSidecar({ engineer: { name: 'Bob' } });
  let merged = roles.loadMergedRoles(OPTS);
  assert.strictEqual(merged.engineer.name, 'Bob', 'user rename wins');
  assert.strictEqual(merged.engineer.role, 'Engineer / Builder', 'role identity unchanged');
  assert.strictEqual(merged.engineer.customized, true, 'flagged as customized');
  // simulate "program replaced wholesale": drop + re-require the role modules.
  delete require.cache[require.resolve('../lib/roles')];
  delete require.cache[require.resolve('../founders')];
  roles = require('../lib/roles');
  merged = roles.loadMergedRoles(OPTS);
  assert.strictEqual(merged.engineer.name, 'Bob', 'rename SURVIVED the update');
});

// (3) CUSTOM role: name is part of the entry, editable + saved; falls back to the title if blank.
t('custom role name is saved; falls back to the role title when blank', () => {
  const withName = roles.buildCustomRoleEntry({ name: 'Quinn', role: 'Growth Hacker', instruction: 'You are the Growth Hacker.' });
  assert.strictEqual(withName.name, 'Quinn');
  writeSidecar({ 'growth-hacker': { custom: true, ...withName } });
  assert.strictEqual(roles.loadMergedRoles(OPTS)['growth-hacker'].name, 'Quinn', 'custom name in roster');

  const noName = roles.buildCustomRoleEntry({ role: 'Data Wrangler', instruction: 'You are the Data Wrangler.' });
  assert.strictEqual(noName.name, '', 'blank name stored empty');
  writeSidecar({ 'data-wrangler': { custom: true, ...noName } });
  assert.strictEqual(roles.loadMergedRoles(OPTS)['data-wrangler'].name, 'Data Wrangler', 'falls back to role title');
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
