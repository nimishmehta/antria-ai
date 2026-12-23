'use strict';
/*
 * @-MENTION RESOLUTION (lib/roles.resolveMentions) — the backend half of "bring a teammate
 * into a session by @-mention". Resolve by NAME or TITLE, dedup, keep mention order, leave an
 * unmatched @word as plain text, and clean matched tokens from what the teammate sees.
 *
 * Run:  bun test/mention.test.js   (also runs under node)
 */
const assert = require('assert');
const roles = require('../lib/roles');

let pass = 0, fail = 0;
function t(name, fn) { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + (e && e.stack || e)); } }

// A roster shaped like the merged ROLE_REGISTRY: friendly name + role title. Includes a
// renamed built-in ("Finn" over Engineer) and a custom multi-word-title role.
const ROSTER = {
  founder: { name: 'Alex', role: 'Founder / CEO' },
  engineer: { name: 'Finn', role: 'Engineer / Builder' },
  'marketing-lead': { name: 'Maya', role: 'Marketing Lead' },
  designer: { name: 'Lena', role: 'Designer' },
  'payroll-ops-nonprofit-expert': { name: 'Vera', role: 'Payroll Ops Nonprofit Expert', custom: true },
};

t('resolves by NAME', () => {
  const r = roles.resolveMentions('hey @Maya can you look at this', ROSTER);
  assert.deepStrictEqual(r.keys, ['marketing-lead']);
});

t('resolves by TITLE (incl. multi-word custom title)', () => {
  const r = roles.resolveMentions('@Payroll Ops Nonprofit Expert what should we watch?', ROSTER);
  assert.deepStrictEqual(r.keys, ['payroll-ops-nonprofit-expert']);
});

t('multi-mention → multiple keys IN ORDER', () => {
  const r = roles.resolveMentions('@Finn and @Maya please tag-team this', ROSTER);
  assert.deepStrictEqual(r.keys, ['engineer', 'marketing-lead']);
});

t('dedup — same teammate mentioned twice yields one key', () => {
  const r = roles.resolveMentions('@Finn @Finn @Finn', ROSTER);
  assert.deepStrictEqual(r.keys, ['engineer']);
});

t('unmatched @word is left as plain text (no phantom member)', () => {
  const r = roles.resolveMentions('email @nobody and @someone-random about it', ROSTER);
  assert.deepStrictEqual(r.keys, []);
  assert.ok(r.cleanText.includes('@nobody'), 'unmatched token stays in the text');
});

t('renamed built-in resolves by its NEW name, not the old default', () => {
  // "Finn" is the rename of the Engineer; "Ravi" (the shipped default) is NOT in this roster.
  assert.deepStrictEqual(roles.resolveMentions('@Finn ship it', ROSTER).keys, ['engineer']);
  assert.deepStrictEqual(roles.resolveMentions('@Ravi ship it', ROSTER).keys, []);
});

t('case-insensitive name + title', () => {
  assert.deepStrictEqual(roles.resolveMentions('@maya hi', ROSTER).keys, ['marketing-lead']);
  assert.deepStrictEqual(roles.resolveMentions('@DESIGNER hi', ROSTER).keys, ['designer']);
});

t('cleanText strips the matched @token the teammate sees', () => {
  const r = roles.resolveMentions('@Finn please review the payroll doc', ROSTER);
  assert.ok(!/@Finn/i.test(r.cleanText), 'matched mention removed');
  assert.strictEqual(r.cleanText, 'please review the payroll doc');
});

t('preferKeys breaks a name/title tie toward the already-on-session member', () => {
  // Two roles where one role\'s TITLE equals another role\'s NAME would be ambiguous; here we
  // assert the prefer bias: ask for "Designer" with designer already on-session → designer.
  const r = roles.resolveMentions('@Designer take a look', ROSTER, { preferKeys: new Set(['designer']) });
  assert.deepStrictEqual(r.keys, ['designer']);
});

t('founder/self is still resolvable but callers exclude it from add (keys returned as-is)', () => {
  // resolveMentions does NOT special-case founder; the SERVER filters it out of added members.
  const r = roles.resolveMentions('@Alex thoughts?', ROSTER);
  assert.deepStrictEqual(r.keys, ['founder']);
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
