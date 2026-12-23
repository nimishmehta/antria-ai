'use strict';
/*
 * RESULTS GATE — offline unit tests.
 *
 * Proves the deterministic battery catches seeded defects (corrupt file, wrong-total
 * xlsx, dead link, broken HTML, placeholder docx, empty deck) and that the gate state
 * machine resolves pass / 1-loop-fix / 2-loop-cap→amber / answer-only-skip correctly,
 * plus the code-enforced rule that the verifier can never override a deterministic fail.
 *
 * All fixtures are built on a throwaway temp dir with the real libs; the verifier model
 * call and the HTML renderer / fetch are INJECTED, so nothing hits the network, a live
 * model, or Electron.
 *
 * Run:  bun test/gate.test.js   (also runs under node)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const battery = require('../lib/gate/battery');
const verifier = require('../lib/gate/verifier');
// Point gate metrics at the temp app dir BEFORE requiring the gate (metrics reads APP_DIR at load).
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'antria-gate-'));
process.env.FO_APP_DIR = path.join(TMP, 'appdir');
const gate = require('../lib/gate');

const JSZip = require('jszip');
const XLSX = require('xlsx');

let pass = 0, fail = 0;
async function t(name, fn) { try { await fn(); pass++; console.log('  ok  ' + name); } catch (e) { fail++; console.log('FAIL  ' + name + '\n      ' + (e && e.stack || e)); } }

// ---- fixture builders ------------------------------------------------------
function w(name, buf) { const p = path.join(TMP, name); fs.writeFileSync(p, buf); return { name, path: p }; }

async function buildDocx(name, bodyText) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml',
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.folder('_rels').file('.rels',
    '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.folder('word').file('document.xml',
    '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:body><w:p><w:r><w:t>' + bodyText + '</w:t></w:r></w:p></w:body></w:document>');
  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  return w(name, buf);
}

async function buildPptx(name, slideCount) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>');
  zip.folder('ppt').file('presentation.xml', '<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>');
  for (let i = 1; i <= slideCount; i++) zip.folder('ppt').folder('slides').file('slide' + i + '.xml', '<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>');
  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  return w(name, buf);
}

// xlsx with a SUM formula whose CACHED value we control (to seed a stale/wrong total).
function buildXlsx(name, rows, totalCached) {
  const ws = {};
  // A1:A3 = rows ; A4 = SUM(A1:A3) with cached value = totalCached
  rows.forEach((v, i) => { ws['A' + (i + 1)] = { t: 'n', v }; });
  const last = rows.length + 1;
  ws['A' + last] = { t: 'n', f: 'SUM(A1:A' + rows.length + ')', v: totalCached };
  ws['!ref'] = 'A1:A' + last;
  const wb = { SheetNames: ['Sheet1'], Sheets: { Sheet1: ws } };
  const p = path.join(TMP, name);
  XLSX.writeFile(wb, p, { bookType: 'xlsx' });
  return { name, path: p };
}

// A tiny valid 1x1 PNG.
const PNG_1x1 = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da6360000002000154a24f9f0000000049454e44ae426082', 'hex');

// ---- tests -----------------------------------------------------------------
(async () => {
  // ===== BATTERY: seeded defects must be caught =====

  await t('battery: corrupt docx → opens FAIL', async () => {
    const f = w('corrupt.docx', Buffer.from('this is not a zip at all'));
    const r = await battery.runBattery([f]);
    assert.strictEqual(r.hardFail, true);
    const opens = r.files[0].checks.find((c) => c.id === 'opens');
    assert.strictEqual(opens.pass, false, 'opens should fail on a non-zip');
  });

  await t('battery: empty file → exists FAIL', async () => {
    const f = w('empty.docx', Buffer.alloc(0));
    const r = await battery.runBattery([f]);
    assert.strictEqual(r.hardFail, true);
    assert.strictEqual(r.files[0].checks.find((c) => c.id === 'exists').pass, false);
  });

  await t('battery: clean docx → all pass', async () => {
    const f = await buildDocx('clean.docx', 'Northwind proposal. Pricing and timeline included.');
    const r = await battery.runBattery([f]);
    assert.strictEqual(r.hardFail, false, JSON.stringify(r.files[0].checks));
    assert.strictEqual(r.files[0].checks.find((c) => c.id === 'opens').pass, true);
    assert.strictEqual(r.files[0].checks.find((c) => c.id === 'text').pass, true);
  });

  await t('battery: docx with placeholder text → text FAIL', async () => {
    const f = await buildDocx('ph.docx', 'Dear Company Name, here is your proposal.');
    const r = await battery.runBattery([f]);
    assert.strictEqual(r.hardFail, true);
    assert.strictEqual(r.files[0].checks.find((c) => c.id === 'text').pass, false);
  });

  await t('battery: xlsx wrong total (1.42M vs 1.47M) → totals FAIL', async () => {
    const f = buildXlsx('wrong.xlsx', [500000, 470000, 500000], 1420000); // real sum 1,470,000
    const r = await battery.runBattery([f]);
    const totals = r.files[0].checks.find((c) => c.id === 'totals');
    assert.strictEqual(totals.pass, false, 'stale total must be caught: ' + JSON.stringify(totals));
    assert.strictEqual(r.hardFail, true);
  });

  await t('battery: xlsx correct total → totals PASS', async () => {
    const f = buildXlsx('right.xlsx', [500000, 470000, 500000], 1470000);
    const r = await battery.runBattery([f]);
    const totals = r.files[0].checks.find((c) => c.id === 'totals');
    assert.strictEqual(totals.pass, true, JSON.stringify(totals));
    assert.strictEqual(r.hardFail, false);
  });

  await t('battery: pptx with slides → PASS; empty deck → FAIL', async () => {
    const good = await buildPptx('deck.pptx', 3);
    const bad = await buildPptx('empty.pptx', 0);
    const rg = await battery.runBattery([good]);
    const rb = await battery.runBattery([bad]);
    assert.strictEqual(rg.files[0].checks.find((c) => c.id === 'slides').pass, true);
    assert.strictEqual(rb.files[0].checks.find((c) => c.id === 'slides').pass, false);
  });

  await t('battery: HTML dead link → links FAIL (injected fetch)', async () => {
    const f = w('page.html', Buffer.from('<html><body><a href="https://example.com/dead">x</a><a href="https://example.com/ok">y</a></body></html>'));
    const fetchImpl = async (url) => ({ status: /dead/.test(url) ? 404 : 200 });
    const r = await battery.runBattery([f], { fetchImpl });
    const links = r.files[0].checks.find((c) => c.id === 'links');
    assert.strictEqual(links.pass, false, JSON.stringify(links));
    assert.strictEqual(r.hardFail, true);
  });

  await t('battery: HTML console errors → render FAIL (injected renderer)', async () => {
    const f = w('broken.html', Buffer.from('<html><body><script>console.error("boom")</script></body></html>'));
    const htmlRender = async () => ({ consoleErrors: ['boom'], brokenImages: [] });
    const r = await battery.runBattery([f], { htmlRender, fetchImpl: async () => ({ status: 200 }) });
    assert.strictEqual(r.files[0].checks.find((c) => c.id === 'render').pass, false);
    assert.strictEqual(r.hardFail, true);
  });

  await t('battery: HTML with no renderer → render AMBER (never false green)', async () => {
    const f = w('norender.html', Buffer.from('<html><body>ok</body></html>'));
    const r = await battery.runBattery([f], { fetchImpl: async () => ({ status: 200 }) });
    const render = r.files[0].checks.find((c) => c.id === 'render');
    assert.strictEqual(render.amber, true);
    assert.strictEqual(r.hardFail, false);
    assert.strictEqual(r.amber, true);
  });

  await t('battery: valid PNG → image PASS; junk PNG → image FAIL', async () => {
    const good = w('good.png', PNG_1x1);
    const bad = w('bad.png', Buffer.from('not a png'));
    const rg = await battery.runBattery([good]);
    const rb = await battery.runBattery([bad]);
    assert.strictEqual(rg.files[0].checks.find((c) => c.id === 'image').pass, true);
    assert.strictEqual(rb.files[0].checks.find((c) => c.id === 'image').pass, false);
  });

  // ===== VERIFIER: hard-rule (cannot override a deterministic fail) =====

  await t('verifier: hard fail forces overall=fail even if model says all pass', async () => {
    const bat = { hardFail: true, amber: false, files: [{ name: 'x.xlsx', checks: [{ id: 'totals', pass: false, detail: 'stale' }] }] };
    const callOneShot = async () => ({ text: JSON.stringify({ criteria: [{ text: 'totals add up', pass: true, why: 'looks fine' }], fixes: [], confidence: 'high' }) });
    const v = await verifier.runVerifier({ criteria: ['totals add up'], battery: bat }, { callOneShot });
    assert.strictEqual(v.overall, 'fail', 'model pass must not override a deterministic fail');
    assert.ok(v.fixes.length > 0, 'a hard fail must yield at least one fix');
  });

  await t('verifier: timeout/unparseable with no hard fail → amber', async () => {
    const bat = { hardFail: false, amber: false, files: [] };
    const callOneShot = async () => ({ text: 'not json at all' });
    const v = await verifier.runVerifier({ criteria: ['x'], battery: bat }, { callOneShot });
    assert.strictEqual(v.overall, 'amber');
  });

  await t('verifier: all pass + clean battery → verified', async () => {
    const bat = { hardFail: false, amber: false, files: [] };
    const callOneShot = async () => ({ text: JSON.stringify({ criteria: [{ text: 'a', pass: true, why: '' }, { text: 'b', pass: true, why: '' }], fixes: [], confidence: 'high' }) });
    const v = await verifier.runVerifier({ criteria: ['a', 'b'], battery: bat }, { callOneShot });
    assert.strictEqual(v.overall, 'verified');
  });

  // ===== STATE MACHINE: runGate decisions =====

  const allPassShot = async () => ({ text: JSON.stringify({ criteria: [{ text: 'c', pass: true, why: '' }], fixes: [], confidence: 'high' }) });
  const CFG_ON = { resultsGate: { enabled: true } };

  await t('gate: clean deliverable → decision verified', async () => {
    const f = await buildDocx('ok.docx', 'Northwind proposal complete.');
    const rec = { id: 'tk1', sessionId: 's1', dir: TMP, gate: { criteria: ['doc opens and has content'], loops: 0 } };
    const d = await gate.runGate(rec, [f], { cfg: CFG_ON, callOneShot: allPassShot });
    assert.strictEqual(d.decision, 'verified', JSON.stringify(d.battery && d.battery.files));
  });

  await t('gate: wrong-total → decision rework (loop 0)', async () => {
    const f = buildXlsx('bad.xlsx', [500000, 470000, 500000], 1420000);
    const rec = { id: 'tk2', sessionId: 's2', dir: TMP, gate: { criteria: ['3-year total equals sum of rows'], loops: 0 } };
    const d = await gate.runGate(rec, [f], { cfg: CFG_ON, callOneShot: allPassShot });
    assert.strictEqual(d.decision, 'rework');
    assert.ok(d.fixes.length > 0);
  });

  await t('gate: still failing at loop cap (2) → decision amber', async () => {
    const f = buildXlsx('bad2.xlsx', [1, 2, 3], 999); // stale total
    const rec = { id: 'tk3', sessionId: 's3', dir: TMP, gate: { criteria: ['total correct'], loops: 2 } };
    const d = await gate.runGate(rec, [f], { cfg: CFG_ON, callOneShot: allPassShot });
    assert.strictEqual(d.decision, 'amber');
    assert.strictEqual(d.capHit, true);
  });

  await t('gate: fix after one loop → verified at loop 1', async () => {
    const f = buildXlsx('fixed.xlsx', [1, 2, 3], 6); // now correct
    const rec = { id: 'tk4', sessionId: 's4', dir: TMP, gate: { criteria: ['total correct'], loops: 1 } };
    const d = await gate.runGate(rec, [f], { cfg: CFG_ON, callOneShot: allPassShot });
    assert.strictEqual(d.decision, 'verified');
  });

  await t('gate: answer-only (no criteria) → skip', async () => {
    const rec = { id: 'tk5', sessionId: 's5', dir: TMP, gate: {} };
    const d = await gate.runGate(rec, [], { cfg: CFG_ON, callOneShot: allPassShot });
    assert.strictEqual(d.decision, 'skip');
  });

  await t('gate: deliverable but no contract → skip (fail-open)', async () => {
    const f = await buildDocx('nc.docx', 'content');
    const rec = { id: 'tk6', sessionId: 's6', dir: TMP, gate: {} };
    const d = await gate.runGate(rec, [f], { cfg: CFG_ON, callOneShot: allPassShot });
    assert.strictEqual(d.decision, 'skip');
  });

  await t('gate: disabled via office config → skip (real off-toggle)', async () => {
    const f = await buildDocx('off.docx', 'content');
    const rec = { id: 'tk7', sessionId: 's7', dir: TMP, gate: { criteria: ['x'], loops: 0 } };
    const d = await gate.runGate(rec, [f], { cfg: { resultsGate: { enabled: false } }, callOneShot: allPassShot });
    assert.strictEqual(d.decision, 'skip');
  });

  await t('gate: metrics event is written (free byproduct)', async () => {
    const metrics = require('../lib/gate/metrics');
    const evs = await metrics.tail(50);
    assert.ok(evs.length > 0, 'expected gate_result events on disk');
    assert.ok(evs.some((e) => e.event === 'gate_result' && e.verdict), 'events carry a verdict');
  });

  // ---- summary ----
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* */ }
  process.exit(fail ? 1 : 0);
})();
