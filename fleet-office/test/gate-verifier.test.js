'use strict';
/*
 * RESULTS GATE — verifier parse-hardening + retry + merge-guard tests.
 *
 * Proves the CONTENT verdict no longer collapses all-or-nothing on a flaky JSON
 * response: fenced / prose-wrapped / trailing-comma JSON now parses into real
 * per-criterion verdicts, a first-call parse failure retries once, and a count
 * mismatch never mis-assigns a verdict. Battery hard-fail invariant preserved.
 *
 * The model call (callOneShot) is INJECTED — nothing hits the network or a live model.
 *
 * Run:  bun test/gate-verifier.test.js   (also runs under node)
 */
const assert = require('assert');
const verifier = require('../lib/gate/verifier');

let pass = 0, fail = 0;
async function t(name, fn) { try { await fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + (e && e.stack || e)); } }

const cleanBat = { hardFail: false, amber: false, files: [] };
// a shot that always returns the same text
const shot = (text) => async () => ({ text });
// a shot that returns text[0] on first call, text[1] on second (retry)
function seqShot(texts) {
  let i = 0;
  return async () => ({ text: texts[Math.min(i++, texts.length - 1)] });
}

(async () => {
  // 1) clean JSON → criteria mapped correctly, NOT uniformly nuked.
  await t('clean JSON → per-criterion verdicts mapped (true/false/null mix)', async () => {
    const payload = { criteria: [
      { text: 'a', pass: true, why: 'ok' },
      { text: 'b', pass: false, why: 'missing section' },
      { text: 'c', pass: null, why: 'uncheckable' },
    ], fixes: ['add section b'], confidence: 'high' };
    const v = await verifier.runVerifier({ criteria: ['a', 'b', 'c'], battery: cleanBat }, { callOneShot: shot(JSON.stringify(payload)) });
    assert.strictEqual(v.criteria[0].pass, true);
    assert.strictEqual(v.criteria[1].pass, false);
    assert.strictEqual(v.criteria[2].pass, null);
    assert.strictEqual(v.overall, 'fail'); // a false present → fail
    assert.ok(v.fixes.includes('add section b'));
  });

  // 2) JSON wrapped in ```json fences → parses (previously: all-amber).
  await t('```json fenced → parses to real verdicts', async () => {
    const inner = JSON.stringify({ criteria: [{ text: 'a', pass: true, why: '' }, { text: 'b', pass: true, why: '' }], fixes: [], confidence: 'high' });
    const text = '```json\n' + inner + '\n```';
    const v = await verifier.runVerifier({ criteria: ['a', 'b'], battery: cleanBat }, { callOneShot: shot(text) });
    assert.strictEqual(v.overall, 'verified', JSON.stringify(v.criteria));
    assert.strictEqual(v.criteria[0].pass, true);
    assert.strictEqual(v.criteria[1].pass, true);
  });

  // 3) JSON with leading prose → parses.
  await t('leading prose before JSON → parses', async () => {
    const inner = JSON.stringify({ criteria: [{ text: 'a', pass: false, why: 'nope' }, { text: 'b', pass: true, why: '' }], fixes: ['fix a'], confidence: 'medium' });
    const text = 'Here is the result: ' + inner + '\nHope that helps!';
    const v = await verifier.runVerifier({ criteria: ['a', 'b'], battery: cleanBat }, { callOneShot: shot(text) });
    assert.strictEqual(v.criteria[0].pass, false);
    assert.strictEqual(v.criteria[1].pass, true);
    assert.strictEqual(v.overall, 'fail');
  });

  // 4) JSON with trailing commas → parses.
  await t('trailing commas → tolerant parse', async () => {
    const text = '{"criteria":[{"text":"a","pass":true,"why":"",},{"text":"b","pass":true,"why":"",},],"fixes":[],"confidence":"high",}';
    const v = await verifier.runVerifier({ criteria: ['a', 'b'], battery: cleanBat }, { callOneShot: shot(text) });
    assert.strictEqual(v.overall, 'verified', JSON.stringify(v));
    assert.strictEqual(v.criteria[0].pass, true);
  });

  // 5) first call unparseable, retry returns clean JSON → uses retry.
  await t('first call garbage, retry clean → uses retry', async () => {
    const clean = JSON.stringify({ criteria: [{ text: 'a', pass: true, why: '' }, { text: 'b', pass: false, why: 'x' }], fixes: ['fix b'], confidence: 'high' });
    let calls = 0;
    const callOneShot = async () => { calls++; return { text: calls === 1 ? 'sorry, I cannot comply — here is nothing parseable' : clean }; };
    const v = await verifier.runVerifier({ criteria: ['a', 'b'], battery: cleanBat }, { callOneShot });
    assert.strictEqual(calls, 2, 'should retry exactly once');
    assert.strictEqual(v.criteria[0].pass, true);
    assert.strictEqual(v.criteria[1].pass, false);
    assert.strictEqual(v.overall, 'fail');
  });

  // 6) both calls unparseable → honest all-amber, never a false verified.
  await t('both calls unparseable → honest amber', async () => {
    let calls = 0;
    const callOneShot = async () => { calls++; return { text: 'no json here at all' }; };
    const v = await verifier.runVerifier({ criteria: ['a', 'b'], battery: cleanBat }, { callOneShot });
    assert.strictEqual(calls, 2, 'bounded to 2 calls');
    assert.strictEqual(v.overall, 'amber');
    assert.ok(v.criteria.every((c) => c.pass === null), 'all criteria null when unproven');
    assert.notStrictEqual(v.overall, 'verified');
  });

  // 7) battery.hardFail=true → overall 'fail' regardless of model.
  await t('battery hardFail → overall fail regardless of model', async () => {
    const bat = { hardFail: true, amber: false, files: [{ name: 'x.xlsx', checks: [{ id: 'totals', pass: false, detail: 'stale' }] }] };
    const text = JSON.stringify({ criteria: [{ text: 'totals add up', pass: true, why: 'fine' }], fixes: [], confidence: 'high' });
    const v = await verifier.runVerifier({ criteria: ['totals add up'], battery: bat }, { callOneShot: shot(text) });
    assert.strictEqual(v.overall, 'fail');
    assert.ok(v.fixes.length > 0);
  });

  // 8) count mismatch (model returns 3 of 7) → no misaligned verdicts, missing ones null.
  await t('count mismatch (3 of 7) → overlap mapped, rest null, retry triggered', async () => {
    const criteria = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'];
    // first call covers only 2/7 (<50%) → should retry; retry covers 4/7 (>=50%, ceil(3.5)=4).
    const first = JSON.stringify({ criteria: [{ text: 'c1', pass: true, why: '' }, { text: 'c2', pass: true, why: '' }], fixes: [], confidence: 'low' });
    const second = JSON.stringify({ criteria: [
      { text: 'c1', pass: true, why: '' }, { text: 'c2', pass: false, why: 'x' },
      { text: 'c3', pass: true, why: '' }, { text: 'c4', pass: null, why: '' },
    ], fixes: ['fix c2'], confidence: 'medium' });
    let calls = 0;
    const callOneShot = async () => { calls++; return { text: calls === 1 ? first : second }; };
    const v = await verifier.runVerifier({ criteria, battery: cleanBat }, { callOneShot });
    assert.strictEqual(calls, 2, 'low coverage should trigger the one retry');
    assert.strictEqual(v.criteria.length, 7, 'always returns a full set');
    assert.strictEqual(v.criteria[0].pass, true);
    assert.strictEqual(v.criteria[1].pass, false);
    assert.strictEqual(v.criteria[2].pass, true);
    assert.strictEqual(v.criteria[3].pass, null);
    // unmatched tail stays null — never a mis-assigned verdict
    assert.strictEqual(v.criteria[4].pass, null);
    assert.strictEqual(v.criteria[5].pass, null);
    assert.strictEqual(v.criteria[6].pass, null);
    assert.strictEqual(v.overall, 'fail'); // c2 false
  });

  // CORE regression: a fenced response that USED to all-amber now yields real verdicts.
  await t('CORE: previously-all-ambered fenced response now yields per-criterion verdicts', async () => {
    const inner = JSON.stringify({ criteria: [
      { text: 'covers intro', pass: true, why: '' },
      { text: 'covers pricing', pass: true, why: '' },
      { text: 'covers timeline', pass: false, why: 'no timeline section' },
    ], fixes: ['add a timeline section'], confidence: 'high' });
    const text = 'Sure! Here is the verification:\n```json\n' + inner + '\n```\n';
    // prove the OLD greedy parse would have choked: it includes prose + fences.
    const v = await verifier.runVerifier({ criteria: ['covers intro', 'covers pricing', 'covers timeline'], battery: cleanBat }, { callOneShot: shot(text) });
    const nulls = v.criteria.filter((c) => c.pass === null).length;
    assert.ok(nulls < v.criteria.length, 'not uniformly nuked to amber');
    assert.strictEqual(v.criteria[0].pass, true);
    assert.strictEqual(v.criteria[2].pass, false);
    assert.strictEqual(v.overall, 'fail');
  });

  // parseVerifierJson unit coverage of each strategy.
  await t('parseVerifierJson: all strategies', async () => {
    const base = '{"criteria":[{"text":"a","pass":true,"why":""}],"fixes":[],"confidence":"high"}';
    assert.ok(verifier.parseVerifierJson(base), 'raw');
    assert.ok(verifier.parseVerifierJson('```json\n' + base + '\n```'), 'fenced');
    assert.ok(verifier.parseVerifierJson('prose before ' + base + ' prose after'), 'prose');
    assert.ok(verifier.parseVerifierJson('{"criteria":[{"text":"a","pass":true,"why":"",},],}'), 'trailing comma');
    // brace-match must skip a leading non-criteria object and find the real one
    assert.ok(verifier.parseVerifierJson('{"note":"hi"} then ' + base), 'skip non-criteria object');
    assert.strictEqual(verifier.parseVerifierJson('totally not json'), null, 'garbage → null');
    assert.strictEqual(verifier.parseVerifierJson(''), null, 'empty → null');
  });

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
