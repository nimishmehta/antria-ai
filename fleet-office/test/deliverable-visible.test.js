'use strict';
/*
 * DELIVERABLE-VISIBLE — offline regression tests (0.2.8 fix).
 *
 * THE BUG (0.2.7, reported "constantly" by new users): the green completion box renders with
 * text like "here are your files" but shows ZERO file chips. Root cause: announceDeliveryInner's
 * @@DELIVERABLES@@ branch did `files.length = 0` to wipe the per-turn writes, then re-added ONLY
 * the declared names that resolve on disk. If EVERY declared basename failed to resolve (case/typo
 * mismatch, or a file a Bash SCRIPT wrote that never entered the Write/Edit registry and whose
 * declared name was off), `files` ended up EMPTY → a green box with files:[] while the recap text
 * ("here are your files") became the outcome. Box claims files, shows no chips.
 *
 * THE FIX (founder directive): "Ensure if deliverables are pointed to files, files are always
 * visible in those deliverable box." decideDeclaredDeliverableSet is the shared helper that both
 * production (announceDeliveryInner) and these tests call — single code path, never duplicated.
 *   • HAPPY PATH: declared names that resolve WIN outright (exactly those).
 *   • FALLBACK (declared but NONE resolve): never empty the box — keep the per-turn founder-openable
 *     writes + a turn-scoped, dir-jailed, leak-free mtime sweep.
 *
 * Also exercises findFileUnderDir's new case-insensitive fallback (Change 2).
 *
 * Run:  node test/deliverable-visible.test.js   (also runs under bun)
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  decideDeclaredDeliverableSet,
  findFileUnderDir,
  parseDeliverableSentinels,
  declaresTerminalFinish,
  deliveryCardKind,
  dropCaptureFramesWhenVideo,
  isCaptureFrame,
} = require('../server.js');

let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); console.log('  ✓ ' + msg); passed++; };

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'antria-deliv-'));
}
function writeFile(dir, name, body) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, body || '<html><body>hi</body></html>');
  return p;
}
function perTurnEntry(p) {
  const st = fs.statSync(p);
  return { path: p, name: path.basename(p), size: st.size, kind: 'web' };
}

(async () => {
  // ── 1) THE BUG: declared name does NOT match the on-disk file, but a real founder-openable
  //       file WAS produced this turn → the set must be NON-EMPTY and contain that real file.
  //       (Under the OLD behavior this returned [] → the empty "here are your files" box.)
  {
    const dir = mkTmpDir();
    const realPath = writeFile(dir, 'report.html');         // what the worker actually wrote
    const perTurn = [perTurnEntry(realPath)];               // captured per-turn Write registry
    const out = await decideDeclaredDeliverableSet({
      declaredNames: ['summary.html'],                      // declared a DIFFERENT name → resolves to nothing
      perTurnFiles: perTurn,
      dir,
      turnFloor: Date.now() - 60000,
      officeInt: [],
      excludePaths: [],
    });
    ok(out.length > 0, 'declared-but-unresolved with a real per-turn file → box is NOT empty');
    ok(out.some((f) => f.path === realPath), 'the real per-turn file (report.html) IS in the set');
  }

  // ── 1b) FALLBACK also recovers a Bash-script-built file that never hit the Write registry
  //        (perTurnFiles empty) via the turn-scoped mtime sweep.
  {
    const dir = mkTmpDir();
    const scriptBuilt = writeFile(dir, 'invoice.pdf', '%PDF-1.4 fake');
    const out = await decideDeclaredDeliverableSet({
      declaredNames: ['Invoice-Final.pdf'],                 // declared name off; not on disk as-is
      perTurnFiles: [],                                     // script output never entered the registry
      dir,
      turnFloor: Date.now() - 60000,
      officeInt: [],
      excludePaths: [],
    });
    ok(out.some((f) => f.path === scriptBuilt), 'script-built file recovered by turn-scoped sweep (not discarded)');
  }

  // ── 1c) MEDIA/ARCHIVE (the Landing-Motion.mp4 bug): a video deliverable declared and
  //        on disk must RESOLVE (non-empty set, path matches) and drive a 'done-files' card — not
  //        get stripped by the old doc-only allow-list into an empty/note box. A .zip resolves too.
  {
    const dir = mkTmpDir();
    const mp4 = writeFile(dir, 'clip.mp4', 'fake-mp4-bytes');     // a real video file on disk
    const out = await decideDeclaredDeliverableSet({
      declaredNames: ['clip.mp4'],
      perTurnFiles: [perTurnEntry(mp4)],
      dir,
      turnFloor: Date.now() - 60000,
      officeInt: [],
      excludePaths: [],
    });
    ok(out.length > 0, 'declared video (clip.mp4) resolves → set is NON-empty (not stripped by allow-list)');
    ok(out.some((f) => f.path === mp4), 'the real clip.mp4 IS in the deliverable set');
    ok(deliveryCardKind({
      handed: false, hasDeliverable: out.length > 0,
      declaredFinish: false, hasRecap: true, isChat: false,
    }) === 'done-files', 'a resolved video deliverable → done-files card (chip shows, not done-note)');

    const zipDir = mkTmpDir();
    const zip = writeFile(zipDir, 'bundle.zip', 'PK\u0003\u0004 fake-zip');
    const zout = await decideDeclaredDeliverableSet({
      declaredNames: ['bundle.zip'],
      perTurnFiles: [perTurnEntry(zip)],
      dir: zipDir,
      turnFloor: Date.now() - 60000,
      officeInt: [],
      excludePaths: [],
    });
    ok(zout.some((f) => f.path === zip), 'declared archive (bundle.zip) resolves into the deliverable set');
  }

  // ── 2) HAPPY PATH: declared names DO resolve on disk → EXACTLY those are used.
  {
    const dir = mkTmpDir();
    const a = writeFile(dir, 'pricing.html');
    writeFile(dir, 'scratch-notes.html');                   // a stray file that must NOT ride along
    const out = await decideDeclaredDeliverableSet({
      declaredNames: ['pricing.html'],
      perTurnFiles: [perTurnEntry(a), perTurnEntry(path.join(dir, 'scratch-notes.html'))],
      dir,
      turnFloor: Date.now() - 60000,
      officeInt: [],
      excludePaths: [],
    });
    ok(out.length === 1 && out[0].path === a, 'declared name resolves → exactly that one file used (precise set preserved)');
  }

  // ── 3) ANSWER-ONLY no-regression: @@NO_DELIVERABLE@@ with no real founder file on disk yields
  //       zero files, and the card is a note-only done (no file chips).
  {
    const sent = parseDeliverableSentinels('Checked it — recommend B.\n@@NO_DELIVERABLE@@');
    ok(sent.none === true && sent.list.length === 0, '@@NO_DELIVERABLE@@ parses as answer-only, empty declared list');
    // The declared-set helper is not even the code path for answer-only; prove the invariant holds
    // for the degenerate call too: no declared names + no per-turn files + empty dir → zero files.
    const dir = mkTmpDir();
    const out = await decideDeclaredDeliverableSet({
      declaredNames: [], perTurnFiles: [], dir, turnFloor: Date.now() - 60000, officeInt: [], excludePaths: [],
    });
    ok(out.length === 0, 'no declared names + no real file produced → zero files (answer-only stays chip-less)');
    ok(deliveryCardKind({
      handed: false, hasDeliverable: false,
      declaredFinish: declaresTerminalFinish(sent),
      hasRecap: true, isChat: false,
    }) === 'done-note', '@@NO_DELIVERABLE@@ → done-note card (genuine finish, no file chips)');
  }

  // ── 4) findFileUnderDir case-insensitive fallback (Change 2): exact match preferred, case
  //       mismatch still resolves. readdir preserves the stored on-disk case, so this is testable
  //       even on a case-insensitive volume.
  {
    const dir = mkTmpDir();
    const sub = path.join(dir, 'out'); fs.mkdirSync(sub);
    const real = writeFile(sub, 'Report.html');             // stored case: Report.html, one level down
    const exact = await findFileUnderDir(dir, 'Report.html');
    ok(exact === real, 'findFileUnderDir resolves exact-case basename in a subdir');
    const ci = await findFileUnderDir(dir, 'report.html');  // different case
    ok(ci === real, 'findFileUnderDir falls back to case-insensitive match when exact case absent');
    const miss = await findFileUnderDir(dir, 'nope.html');
    ok(miss === null, 'findFileUnderDir returns null for a genuinely absent basename');
  }

  // ── 5) CAPTURE-FRAME SUPPRESSION (Remotion video deliverable): a turn that renders a video from
  //       screen-capture PNG frames (the motion skill writes hundreds of `frame-NNNN.png` /
  //       `element-NN.png` captures then muxes them into one .mp4). Founder rule: when a VIDEO is
  //       present, keep ONLY the video on the Done card — the capture frames are render scratch.
  {
    const f = (name) => ({ path: '/tmp/task/' + name, name, size: 10, kind: 'file' });
    // (1) video + 6 sequence frames → ONLY the mp4 survives.
    const set1 = [
      f('explainer.mp4'),
      f('frame-0001.png'), f('frame-0002.png'), f('frame-0003.png'),
      f('frame-0004.png'), f('frame-0005.png'), f('frame-0006.png'),
    ];
    const out1 = dropCaptureFramesWhenVideo(set1, '/tmp/task');
    ok(out1.length === 1 && out1[0].name === 'explainer.mp4',
      'video + 6 frame PNGs → set keeps ONLY the mp4 (capture frames stripped)');

    // Remotion's OWN default naming (element-NN.png) is caught too.
    const out1b = dropCaptureFramesWhenVideo(
      [f('out/video.mp4'), f('element-04.png'), f('element-30.png'), f('element-45.png'), f('element-60.png')],
      '/tmp/task');
    ok(out1b.length === 1 && out1b[0].name === 'out/video.mp4',
      "Remotion's own element-NN.png capture frames are stripped, video kept");

    // (2) video + a single deliberate poster (NOT a sequence) → BOTH kept.
    const set2 = [f('teaser.mp4'), f('poster.png')];
    const out2 = dropCaptureFramesWhenVideo(set2, '/tmp/task');
    ok(out2.length === 2 && out2.some((x) => x.name === 'teaser.mp4') && out2.some((x) => x.name === 'poster.png'),
      'video + lone non-sequence poster.png → BOTH kept (poster is not a capture)');

    // (3) no video, just images → set returned unchanged (ordinary image deliverables untouched).
    const set3 = [f('chart-01.png'), f('chart-02.png'), f('logo.png')];
    const out3 = dropCaptureFramesWhenVideo(set3, '/tmp/task');
    ok(out3.length === 3, 'no video present → image deliverable set is unchanged');

    // isCaptureFrame unit checks: sequence/padded/folder true; deliberate image false.
    ok(isCaptureFrame('frame-0001.png', 'frame-0001.png') === true, 'isCaptureFrame: frame-0001.png is a capture');
    ok(isCaptureFrame('shot.png', 'frames/shot.png') === true, 'isCaptureFrame: any png under frames/ is a capture');
    ok(isCaptureFrame('scene-000123.webp', 'scene-000123.webp') === true, 'isCaptureFrame: zero-padded numeric tail is a capture');
    ok(isCaptureFrame('poster.png', 'poster.png') === false, 'isCaptureFrame: a deliberate poster.png is NOT a capture');
    ok(isCaptureFrame('diagram.svg', 'diagram.svg') === false, 'isCaptureFrame: non-raster svg is never a capture');
  }

  console.log('\nALL ' + passed + ' assertions passed.');
})().catch((e) => { console.error('\nFAILED:', e && e.stack || e); process.exit(1); });
