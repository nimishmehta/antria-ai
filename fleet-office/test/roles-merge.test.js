'use strict';
/*
 * APP/DATA SEPARATION — survives-update proof for the merged roster (lib/roles.js).
 *
 * Proves the founder's #1 guarantee: replacing the app PROGRAM never clobbers
 * user-created / user-edited roles. We write a user role to a THROWAWAY sidecar,
 * then simulate an app update (drop + re-require the program's role modules as if
 * new code shipped) and show the sidecar entry still merges in, user-wins, with
 * the sidecar physically OUTSIDE the app bundle.
 *
 * Run:  bun test/roles-merge.test.js     (also runs under node)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
function t(name, fn) { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + (e && e.stack || e)); } }

// Throwaway sidecar in a temp dir — the real app-state home is never touched.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'antria-roles-'));
const SIDECAR = path.join(TMP, 'role-overrides.json');
const OPTS = { userOverridesFile: SIDECAR };
function writeSidecar(obj) { fs.writeFileSync(SIDECAR, JSON.stringify(obj, null, 2)); }

const rolesMod = require('../lib/roles');
const { FOUNDER_ROLES } = require('../founders');
const BUNDLED_KEYS = Object.keys(FOUNDER_ROLES);

// (1) NON-BREAKING: no sidecar → merged roster == bundled roster, byte-for-byte on
//     the fields the generators read. Existing roles behave exactly as today.
t('no sidecar -> merged equals bundled roster (non-breaking)', () => {
  try { fs.unlinkSync(SIDECAR); } catch (_) {}
  const merged = rolesMod.loadMergedRoles(OPTS);
  assert.deepStrictEqual(Object.keys(merged).sort(), BUNDLED_KEYS.slice().sort());
  const eng = merged.engineer;
  assert.strictEqual(eng.instruction, FOUNDER_ROLES.engineer.instruction, 'instruction must be untouched');
  assert.strictEqual(eng.agentPrompt, FOUNDER_ROLES.engineer.agentPrompt, 'agentPrompt must be untouched');
  assert.deepStrictEqual(eng.skills, FOUNDER_ROLES.engineer.skills);
  assert.strictEqual(eng.customized, false);
});

// (2) MERGE: user-authored role appears; override of a bundled role wins; an
//     untouched bundled role survives; a tombstone hides a bundled role.
t('user role added + bundled override wins + tombstone hides', () => {
  writeSidecar({
    'growth-hacker': { custom: true, role: 'Growth Hacker', blurb: 'Finds and tests growth channels.', skills: ['/cold-email', '/xlsx'] },
    engineer: { blurb: 'MY custom engineer blurb', skills: ['/spec', '/ship'] },
    'seo-specialist': { deleted: true },
  });
  const merged = rolesMod.loadMergedRoles(OPTS);
  // user-authored custom member is first-class
  assert.ok(merged['growth-hacker'], 'custom role present');
  assert.strictEqual(merged['growth-hacker'].custom, true);
  assert.strictEqual(merged['growth-hacker'].role, 'Growth Hacker');
  assert.deepStrictEqual(merged['growth-hacker'].skills, ['/cold-email', '/xlsx']);
  assert.ok(merged['growth-hacker'].instruction.includes('MANDATED SOURCES'), 'custom role gets MANDATE contract');
  // override of a bundled role WINS
  assert.strictEqual(merged.engineer.blurb, 'MY custom engineer blurb');
  assert.deepStrictEqual(merged.engineer.skills, ['/spec', '/ship']);
  assert.strictEqual(merged.engineer.customized, true);
  // untouched bundled role still present + unchanged
  assert.strictEqual(merged.designer.blurb, FOUNDER_ROLES.designer.blurb);
  // tombstone hides a bundled role WITHOUT mutating the bundle
  assert.ok(!merged['seo-specialist'], 'tombstoned bundled role is hidden');
  assert.ok(FOUNDER_ROLES['seo-specialist'], 'bundle itself is NOT mutated');
});

// (3) SURVIVES-UPDATE: simulate an app update (new program code: drop + re-require
//     founders.js and lib/roles.js) with the sidecar left untouched → the user role
//     still merges in, user-wins. The sidecar lives OUTSIDE the app bundle.
t('app update re-run -> user role survives + still merges', () => {
  // sidecar from step (2) is still on disk, untouched
  const before = rolesMod.loadMergedRoles(OPTS);
  assert.ok(before['growth-hacker']);

  // Simulate "the program was replaced wholesale": evict the role modules and
  // re-require them as fresh code would be after an auto-update.
  delete require.cache[require.resolve('../lib/roles')];
  delete require.cache[require.resolve('../founders')];
  const rolesFresh = require('../lib/roles');

  const after = rolesFresh.loadMergedRoles(OPTS);
  assert.ok(after['growth-hacker'], 'user-authored role SURVIVED the simulated update');
  assert.strictEqual(after['growth-hacker'].role, 'Growth Hacker');
  assert.strictEqual(after.engineer.blurb, 'MY custom engineer blurb', 'user edit still wins after update');
  assert.ok(!after['seo-specialist'], 'tombstone still honored after update');
});

// (4) PHYSICAL SEPARATION: the real sidecar path is in the engine-neutral app-state
//     home, NOT inside the app bundle (so replacing the bundle can't reach it).
t('real sidecar lives outside the app bundle', () => {
  const bundleRoot = path.resolve(__dirname, '..');        // .../fleet-office (the program)
  const userFile = rolesMod.userOverridesPath();           // .../.founders-office/fleetview/role-overrides.json
  assert.ok(!userFile.startsWith(bundleRoot + path.sep),
    'user data MUST NOT live inside the app bundle (' + userFile + ')');
});

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
