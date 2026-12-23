'use strict';
/* Focused unit test for the modify-in-place deliverable-detection fix.
 * Exercises channelStore.turnBaselineDiff (the ROOT tool_use-independent modification signal)
 * against a real temp dir, then applies the SAME founder-deliverable filter contract the server
 * layer applies (isFounderDeliverable + isSweepExcludedName) to prove:
 *   - a pre-existing deliverable REWRITTEN IN PLACE via a non-tool write surfaces, labelled 'edited'
 *   - a brand-new file still surfaces, labelled 'created' (no regression)
 *   - an untouched prior file does NOT surface
 *   - excluded types (.json/graphify-out, code, node_modules, desk_* scratch) do NOT surface
 * Run: node test/deliverable-detection.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cs = require('../lib/channelstore');

let pass = 0, fail = 0;
const ok = (label, cond) => { if (cond) { pass++; console.log('  ok  - ' + label); } else { fail++; console.log('  FAIL- ' + label); } };

// Mirror of the server-layer filter contract (server.js isFounderDeliverable + isSweepExcludedName).
const DELIVERABLE_EXT = new Set(['html', 'htm', 'pdf', 'doc', 'docx', 'odt', 'pages', 'rtf', 'xls', 'xlsx', 'numbers', 'ppt', 'pptx', 'key', 'csv', 'tsv', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'md', 'markdown', 'txt']);
const WORKING_EXT = new Set(['py', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'ipynb', 'sh', 'bash', 'rb', 'go', 'rs', 'java', 'php', 'pl', 'lock']);
function isFounderDeliverable(name) {
  const b = String(name || '').toLowerCase();
  if (!b || b.startsWith('.')) return false;
  if (b === 'readme' || /^readme\.(md|markdown|txt)$/.test(b)) return false;
  if (WORKING_EXT.has(b.split('.').pop() || '')) return false;
  if (['requirements.txt', 'package.json', 'package-lock.json', 'tsconfig.json', 'makefile', 'dockerfile'].includes(b)) return false;
  return DELIVERABLE_EXT.has(b.split('.').pop() || '');
}
function isSweepExcludedName(name) {
  const b = String(name || '').toLowerCase();
  if (/^desk[_-].*\.(md|markdown|txt)$/.test(b)) return true;
  return false; // APP_SOURCE / engine-scaffold names not modelled here
}
const surfaces = (name) => !isSweepExcludedName(name) && isFounderDeliverable(name);

function bumpMtimeBack(p, ms) { const t = (Date.now() - ms) / 1000; try { fs.utimesSync(p, t, t); } catch { /* */ } }

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deliv-'));
  fs.mkdirSync(path.join(dir, 'graphify-out'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });

  // Pre-existing state (before the turn).
  fs.writeFileSync(path.join(dir, 'report.docx'), 'v1 original body');       // will be MODIFIED in place
  fs.writeFileSync(path.join(dir, 'untouched.docx'), 'stays the same');       // prior file, NOT touched this turn
  fs.writeFileSync(path.join(dir, 'build.py'), 'print(1)');                   // code — excluded by filter even if edited
  fs.writeFileSync(path.join(dir, 'graphify-out', 'graph.json'), '{"a":1}');  // .json — excluded
  fs.writeFileSync(path.join(dir, 'desk_ab12.md'), 'scratch');               // scratch — excluded by name
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'x');   // dep — skipped by walk
  // age everything so an in-place rewrite is unambiguously newer
  for (const f of ['report.docx', 'untouched.docx', 'build.py']) bumpMtimeBack(path.join(dir, f), 60000);

  const sid = 'test-sess-1';
  cs.beginTurn(sid, dir); // baseline snapshot

  // ---- the turn: a NON-tool (Bash/python-style) in-place rewrite + a brand new file ----
  await new Promise((r) => setTimeout(r, 15));
  fs.writeFileSync(path.join(dir, 'report.docx'), 'v2 rewritten in place, longer body now'); // MODIFY in place
  fs.writeFileSync(path.join(dir, 'summary.xlsx'), 'brand new deliverable');                 // NEW file
  fs.writeFileSync(path.join(dir, 'build.py'), 'print(2)  # touched');                       // edited code (must not surface)
  // untouched.docx, graph.json, desk_ab12.md, node_modules/* left as-is

  const diff = cs.turnBaselineDiff(sid, dir);
  ok('turnBaselineDiff returns an array (baseline captured)', Array.isArray(diff));
  const byName = new Map((diff || []).map((d) => [path.basename(d.path), d.action]));

  // Raw diff (pre-filter) — tool_use-independent NEW ∪ CHANGED detection
  ok('report.docx detected as edited (in-place rewrite)', byName.get('report.docx') === 'edited');
  ok('summary.xlsx detected as created (new file)', byName.get('summary.xlsx') === 'created');
  ok('build.py detected as edited (raw diff, pre-filter)', byName.get('build.py') === 'edited');
  ok('untouched.docx NOT in diff (unchanged omitted)', !byName.has('untouched.docx'));
  ok('graph.json NOT in diff (unchanged omitted)', !byName.has('graph.json'));
  ok('node_modules file NOT in diff (walk skip)', !byName.has('index.js'));

  // After the server-layer founder-deliverable filter (what actually rides the Done card / overlay)
  const surfaced = (diff || []).filter((d) => surfaces(path.basename(d.path)));
  const sNames = new Set(surfaced.map((d) => path.basename(d.path)));
  ok('SURFACED: report.docx (modified-in-place surfaces, labelled edited)',
    sNames.has('report.docx') && surfaced.find((d) => path.basename(d.path) === 'report.docx').action === 'edited');
  ok('SURFACED: summary.xlsx (new still surfaces, labelled created)',
    sNames.has('summary.xlsx') && surfaced.find((d) => path.basename(d.path) === 'summary.xlsx').action === 'created');
  ok('EXCLUDED: build.py (code never surfaces)', !sNames.has('build.py'));
  ok('EXCLUDED: graph.json (.json/graphify-out never surfaces)', !sNames.has('graph.json'));
  ok('EXCLUDED: desk_ab12.md (scratch never surfaces)', !sNames.has('desk_ab12.md'));
  ok('EXCLUDED: untouched.docx (unchanged prior file never surfaces)', !sNames.has('untouched.docx'));

  // No baseline (server restart / no dir) → null so caller falls back
  ok('turnBaselineDiff(unknown sid) === null (fallback contract)', cs.turnBaselineDiff('no-such-sid', dir) === null);
  cs.beginTurn('sid-nodir'); // no dir passed
  ok('beginTurn without dir → diff null (fallback contract)', cs.turnBaselineDiff('sid-nodir', dir) === null);

  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
