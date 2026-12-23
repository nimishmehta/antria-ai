'use strict';
/*
 * MEMBER IDENTITY + CLASSIFIER ROSTER (two founder-reported bugs).
 *
 * BUG A — a member's displayed NAME + ROLE must come from the merged roster (friendly names,
 *   user renames, custom role titles), not an auto pickName / generic "lead".
 * BUG B — the task→team classifier roster must include CUSTOM roles (with blurbs) so they can
 *   be picked, and a built-in role must carry its real title.
 *
 * Tests the SHARED resolver (lib/roles.personaFor) + the merged-roster data the classifier
 * builds its candidate list from. Throwaway sidecar; real state untouched.
 *
 * Run:  bun test/member-identity.test.js   (also runs under node)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
function t(name, fn) { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + (e && e.stack || e)); } }

const roles = require('../lib/roles');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'antria-ident-'));
const SIDECAR = path.join(TMP, 'role-overrides.json');
const OPTS = { userOverridesFile: SIDECAR };
const writeSidecar = (o) => fs.writeFileSync(SIDECAR, JSON.stringify(o, null, 2));

// The founder's exact scenario: a CUSTOM role, titled "Payroll Ops Nonprofit Expert",
// with the teammate NAMED "Finn".
writeSidecar({
  'payroll-ops-nonprofit-expert': {
    custom: true, name: 'Finn', role: 'Payroll Ops Nonprofit Expert',
    blurb: 'Runs end-to-end payroll operations for US nonprofits.',
    instruction: 'You are the Payroll Ops Nonprofit Expert.',
    skills: ['/xlsx'],
  },
});
const merged = roles.loadMergedRoles(OPTS);

// (A1) Custom role surfaces as its DEFINED name "Finn" + its real title — not an auto name.
t('custom role resolves to its defined name "Finn" + real title (not an auto name)', () => {
  const p = roles.personaFor('payroll-ops-nonprofit-expert', merged);
  assert.ok(p, 'persona resolved');
  assert.strictEqual(p.name, 'Finn', 'name is what the founder set');
  assert.strictEqual(p.role, 'Payroll Ops Nonprofit Expert', 'real role title');
  assert.notStrictEqual(p.name, 'Priya', 'NOT an auto/default name');
});

// (A2) The lead ('lead') resolves to the Founder seat with a real name + title, never "lead".
t('lead resolves to the Founder seat (real name + title), never generic "lead"', () => {
  const p = roles.personaFor('lead', merged);
  assert.ok(p, 'lead persona resolved to founder');
  assert.strictEqual(p.name, 'Alex', 'founder friendly name');
  assert.strictEqual(p.role, 'Founder / CEO', 'real founder title, not "lead"');
  assert.notStrictEqual(p.role.toLowerCase(), 'lead');
});

// (A3) A user RENAME wins (e.g. founder renamed the Engineer to "Ravindra").
t('a user rename is the displayed name', () => {
  writeSidecar({ engineer: { name: 'Ravindra' } });
  const m = roles.loadMergedRoles(OPTS);
  assert.strictEqual(roles.personaFor('engineer', m).name, 'Ravindra');
  assert.strictEqual(roles.personaFor('engineer', m).role, 'Engineer / Builder', 'role title intact');
  // built-in default when not renamed
  assert.strictEqual(roles.personaFor('marketing-lead', m).name, 'Maya');
});

// (A4) personaFor returns null for an unknown key (caller falls back to pickName/heuristic).
t('unknown key → null (fallback path preserved)', () => {
  assert.strictEqual(roles.personaFor('totally-unknown-type', merged), null);
});

// (B) The classifier candidate roster (built from the merged roster, minus the founder) MUST
//     include custom roles WITH their blurbs so they can be picked.
t('classifier roster includes the custom role + its blurb; excludes founder', () => {
  const m = roles.loadMergedRoles(OPTS2());
  const roster = Object.entries(m).filter(([k]) => k !== 'founder')
    .map(([k, r]) => `- ${k} — ${r.role}: ${r.blurb}`).join('\n');
  assert.ok(roster.includes('payroll-ops-nonprofit-expert — Payroll Ops Nonprofit Expert:'), 'custom role listed with title');
  assert.ok(/payroll operations for US nonprofits/i.test(roster), 'custom role blurb present for the picker');
  assert.ok(!/^- founder —/m.test(roster), 'founder excluded from the candidate roster');
  assert.ok(roster.includes('engineer — Engineer / Builder:'), 'built-in roles carry their real title');
});
function OPTS2() { writeSidecar({ 'payroll-ops-nonprofit-expert': { custom: true, name: 'Finn', role: 'Payroll Ops Nonprofit Expert', blurb: 'Runs end-to-end payroll operations for US nonprofits.', instruction: 'x', skills: [] } }); return OPTS; }

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
