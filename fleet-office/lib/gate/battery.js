'use strict';
/* ----------------------------------------------------------------------------
 * Results Gate — deterministic battery (WP2).
 *
 * Pure code, ZERO tokens. Given the declared deliverable file set, it actually
 * opens each file and tests it, producing a per-check pass/fail plus a rollup.
 *
 * Checks (keyed by extension):
 *   - exists & non-zero            (all)            fs.stat, size > 0
 *   - OOXML container opens        (docx/xlsx/pptx) jszip + [Content_Types].xml + main part XML
 *   - docx text / placeholders     (docx)           mammoth raw text + placeholder scan
 *   - xlsx recompute               (xlsx)           SheetJS read + HyperFormula recalc vs cached
 *   - pptx structure               (pptx)           container + ppt/presentation.xml + slide count
 *   - HTML renders clean           (html)           injected renderer: console errors = 0
 *   - links resolve                (html/text)      fetch HEAD < 400
 *   - images load                  (html/img files) render report / image-size magic bytes
 *
 * DEPENDENCY INJECTION: heavy deps (jszip, mammoth, xlsx, hyperformula, image-size)
 * are require()d lazily so a dev box without them degrades a check to AMBER rather
 * than crashing. `htmlRender` and `fetchImpl` are injectable so the module is unit-
 * testable with no Electron and no network. A check that CANNOT be run sets
 * amber:true for that item — NEVER a silent pass (the spec's no-false-green rule).
 *
 * Output (spec §3.2):
 *   { files:[{name, path, checks:[{id, pass, detail?, amber?}]}], hardFail, amber, ranAt }
 * ------------------------------------------------------------------------- */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

// ---- lazy optional deps (degrade to amber if absent) -----------------------
function tryRequire(name) { try { return require(name); } catch { return null; } }
const _cache = {};
function dep(name) { if (!(name in _cache)) _cache[name] = tryRequire(name); return _cache[name]; }

const EXT = (p) => String(path.extname(p || '')).toLowerCase().replace('.', '');
const EPS = 1e-6;

// ---- individual checks -----------------------------------------------------

async function checkExists(file) {
  try {
    const st = await fsp.stat(file.path);
    if (!st.isFile()) return { id: 'exists', pass: false, detail: 'not a file' };
    if (st.size === 0) return { id: 'exists', pass: false, detail: 'file is empty (0 bytes)' };
    return { id: 'exists', pass: true, detail: st.size + ' bytes' };
  } catch (e) { return { id: 'exists', pass: false, detail: 'missing: ' + (e && e.message || e) }; }
}

// OOXML (docx/xlsx/pptx) are ZIP containers. Assert the zip opens, [Content_Types].xml
// is present, and the format's main part parses as XML.
const MAIN_PART = { docx: 'word/document.xml', xlsx: 'xl/workbook.xml', pptx: 'ppt/presentation.xml' };
async function checkOoxmlOpens(file) {
  const JSZip = dep('jszip');
  if (!JSZip) return { id: 'opens', amber: true, detail: 'jszip unavailable — cannot verify container' };
  try {
    const buf = await fsp.readFile(file.path);
    const zip = await JSZip.loadAsync(buf);
    if (!zip.file('[Content_Types].xml')) return { id: 'opens', pass: false, detail: 'missing [Content_Types].xml — not a valid OOXML file' };
    const main = MAIN_PART[EXT(file.path)];
    const part = main && zip.file(main);
    if (!part) return { id: 'opens', pass: false, detail: 'missing main part ' + main };
    const xml = await part.async('string');
    if (!/<\?xml|<\w/.test(xml)) return { id: 'opens', pass: false, detail: 'main part is not XML' };
    return { id: 'opens', pass: true, detail: 'container + ' + main + ' parse' };
  } catch (e) { return { id: 'opens', pass: false, detail: 'container will not open: ' + (e && e.message || e) }; }
}

// docx: extract raw text, flag common placeholder/boilerplate left in the doc.
const PLACEHOLDER_RE = /\b(lorem ipsum|company name|client name|\[?\bTBD\b\]?|xxxx+|placeholder|insert .{0,20} here|your company|<[^>]*your[^>]*>)\b/i;
async function checkDocxText(file) {
  const mammoth = dep('mammoth');
  if (!mammoth) return { id: 'text', amber: true, detail: 'mammoth unavailable — cannot scan text' };
  try {
    const { value } = await mammoth.extractRawText({ path: file.path });
    const text = String(value || '');
    if (text.trim().length === 0) return { id: 'text', pass: false, detail: 'document has no readable text' };
    const m = text.match(PLACEHOLDER_RE);
    if (m) return { id: 'text', pass: false, detail: 'placeholder text present: “' + m[0] + '”' };
    return { id: 'text', pass: true, detail: text.length + ' chars, no placeholders' };
  } catch (e) { return { id: 'text', pass: false, detail: 'cannot read docx text: ' + (e && e.message || e) }; }
}

// xlsx: read with SheetJS (formulas + cached values), recompute formula cells with
// HyperFormula, compare. A formula whose cached value disagrees with the recompute →
// FAIL (stale/tampered total). A formula HyperFormula cannot evaluate → AMBER for that
// cell (never a false green). No formulas at all → pass (nothing to verify).
async function checkXlsxRecompute(file) {
  const XLSX = dep('xlsx');
  const HF = dep('hyperformula');
  if (!XLSX || !HF) return { id: 'totals', amber: true, detail: 'xlsx/hyperformula unavailable — cannot recompute' };
  try {
    const wb = XLSX.readFile(file.path, { cellFormula: true, cellNF: false });
    const HyperFormula = HF.HyperFormula || HF;
    let formulaCells = 0, mism = [], uneval = 0;
    for (const sheetName of wb.SheetNames) {
      const ws = wb.Sheets[sheetName];
      if (!ws || !ws['!ref']) continue;
      const range = XLSX.utils.decode_range(ws['!ref']);
      // Build a 2-D array of raw inputs: formula string for formula cells, value otherwise.
      const data = [];
      const formulaAt = [];
      for (let r = range.s.r; r <= range.e.r; r++) {
        const row = [], frow = [];
        for (let c = range.s.c; c <= range.e.c; c++) {
          const addr = XLSX.utils.encode_cell({ r, c });
          const cell = ws[addr];
          if (cell && cell.f) { row.push('=' + cell.f); frow.push(cell.v); formulaCells++; }
          else if (cell && cell.v !== undefined) { row.push(cell.v); frow.push(null); }
          else { row.push(null); frow.push(null); }
        }
        data.push(row); formulaAt.push(frow);
      }
      let hf;
      try { hf = HyperFormula.buildFromArray(data, { licenseKey: 'gpl-v3' }); }
      catch { uneval++; continue; }
      try {
        for (let r = 0; r < data.length; r++) {
          for (let c = 0; c < data[r].length; c++) {
            if (formulaAt[r][c] === null) continue; // not a formula cell
            const cached = formulaAt[r][c];
            let recomputed;
            try { recomputed = hf.getCellValue({ sheet: 0, row: r, col: c }); } catch { uneval++; continue; }
            if (recomputed && typeof recomputed === 'object' && recomputed.type === 'ERROR') { uneval++; continue; }
            if (typeof cached === 'number' && typeof recomputed === 'number') {
              if (Math.abs(cached - recomputed) > EPS + Math.abs(recomputed) * 1e-9) {
                mism.push(sheetName + '!' + XLSX.utils.encode_cell({ r: r + range.s.r, c: c + range.s.c }) + ' cached=' + cached + ' recomputed=' + recomputed);
              }
            }
          }
        }
      } finally { try { hf.destroy(); } catch { /* */ } }
    }
    if (mism.length) return { id: 'totals', pass: false, detail: 'formula value mismatch: ' + mism.slice(0, 3).join('; ') + (mism.length > 3 ? ` (+${mism.length - 3} more)` : '') };
    if (formulaCells === 0) return { id: 'totals', pass: true, detail: 'no formulas to verify' };
    if (uneval > 0) return { id: 'totals', amber: true, detail: uneval + ' formula cell(s) could not be recomputed (exotic/unsupported) — needs your eye' };
    return { id: 'totals', pass: true, detail: formulaCells + ' formula cell(s) recompute correctly' };
  } catch (e) { return { id: 'totals', amber: true, detail: 'xlsx recompute failed: ' + (e && e.message || e) }; }
}

// pptx: container opens + presentation.xml parses + at least one slide part.
async function checkPptxStructure(file) {
  const JSZip = dep('jszip');
  if (!JSZip) return { id: 'slides', amber: true, detail: 'jszip unavailable' };
  try {
    const buf = await fsp.readFile(file.path);
    const zip = await JSZip.loadAsync(buf);
    const pres = zip.file('ppt/presentation.xml');
    if (!pres) return { id: 'slides', pass: false, detail: 'missing ppt/presentation.xml' };
    const slides = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
    if (slides.length === 0) return { id: 'slides', pass: false, detail: 'deck has 0 slides' };
    return { id: 'slides', pass: true, detail: slides.length + ' slide(s)' };
  } catch (e) { return { id: 'slides', pass: false, detail: 'pptx will not open: ' + (e && e.message || e) }; }
}

// HTML render via the injected renderer (hidden Electron window in prod). The renderer
// returns { consoleErrors:[], brokenImages:[] }. No renderer → AMBER (never false green).
async function checkHtmlRender(file, opts) {
  const render = opts && opts.htmlRender;
  if (typeof render !== 'function') return { id: 'render', amber: true, detail: 'no HTML renderer available — needs your eye' };
  try {
    const res = await render(file.path);
    const errs = (res && res.consoleErrors) || [];
    const broken = (res && res.brokenImages) || [];
    const checks = [];
    if (errs.length) checks.push({ id: 'render', pass: false, detail: errs.length + ' console error(s): ' + errs.slice(0, 2).join(' | ') });
    else checks.push({ id: 'render', pass: true, detail: 'renders with no console errors' });
    if (broken.length) checks.push({ id: 'images', pass: false, detail: broken.length + ' image(s) failed to load: ' + broken.slice(0, 2).join(', ') });
    else checks.push({ id: 'images', pass: true, detail: 'all images load' });
    return checks;
  } catch (e) { return { id: 'render', amber: true, detail: 'render failed: ' + (e && e.message || e) }; }
}

// Links: extract http(s) URLs from an HTML or text file, HEAD-fetch each, expect < 400.
// `fetchImpl` is injectable for tests; defaults to global fetch when present.
function extractUrls(text) {
  const out = new Set();
  const re = /(?:href|src)\s*=\s*["']([^"']+)["']|(https?:\/\/[^\s"'<>)]+)/gi;
  let m;
  while ((m = re.exec(text))) { const u = m[1] || m[2]; if (u && /^https?:\/\//i.test(u)) out.add(u.replace(/[.,;)]+$/, '')); }
  return [...out];
}
async function checkLinks(file, opts) {
  const fetchImpl = (opts && opts.fetchImpl) || (typeof fetch === 'function' ? fetch : null);
  if (!fetchImpl) return { id: 'links', amber: true, detail: 'no fetch available — cannot check links' };
  let text = '';
  try { text = await fsp.readFile(file.path, 'utf8'); } catch { return { id: 'links', amber: true, detail: 'cannot read file for links' }; }
  const urls = extractUrls(text);
  if (urls.length === 0) return { id: 'links', pass: true, detail: 'no external links' };
  const bad = [];
  await Promise.all(urls.slice(0, 40).map(async (u) => {
    try {
      const r = await fetchImpl(u, { method: 'HEAD', redirect: 'follow' });
      const status = r && typeof r.status === 'number' ? r.status : 0;
      if (status >= 400 || status === 0) bad.push(u + ' (' + status + ')');
    } catch (e) { bad.push(u + ' (' + (e && e.message || 'error') + ')'); }
  }));
  if (bad.length) return { id: 'links', pass: false, detail: bad.length + '/' + urls.length + ' link(s) dead: ' + bad.slice(0, 3).join(', ') };
  return { id: 'links', pass: true, detail: urls.length + '/' + urls.length + ' link(s) resolve' };
}

// Standalone image files: valid magic bytes / decodable dimensions.
async function checkImageFile(file) {
  const sizeOf = dep('image-size');
  try {
    const buf = await fsp.readFile(file.path);
    if (sizeOf) {
      try {
        const fn = sizeOf.default || sizeOf.imageSize || sizeOf;
        const dim = fn(buf);
        if (dim && dim.width > 0 && dim.height > 0) return { id: 'image', pass: true, detail: dim.width + '×' + dim.height };
        return { id: 'image', pass: false, detail: 'image has no decodable dimensions' };
      } catch (e) { return { id: 'image', pass: false, detail: 'not a valid image: ' + (e && e.message || e) }; }
    }
    // fallback: magic bytes
    const sig = buf.slice(0, 8);
    const isPng = sig[0] === 0x89 && sig[1] === 0x50; const isJpg = sig[0] === 0xff && sig[1] === 0xd8;
    const isGif = sig[0] === 0x47 && sig[1] === 0x49; const isSvg = /<svg[\s>]/i.test(buf.slice(0, 256).toString('utf8'));
    if (isPng || isJpg || isGif || isSvg) return { id: 'image', pass: true, detail: 'valid image signature' };
    return { id: 'image', pass: false, detail: 'unrecognized image format' };
  } catch (e) { return { id: 'image', pass: false, detail: 'cannot read image: ' + (e && e.message || e) }; }
}

// ---- orchestration ---------------------------------------------------------

async function checksForFile(file, opts) {
  const ext = EXT(file.path);
  const checks = [await checkExists(file)];
  // If the file does not even exist, skip the format-specific checks.
  if (!checks[0].pass) return checks;
  if (ext === 'docx') { checks.push(await checkOoxmlOpens(file)); checks.push(await checkDocxText(file)); }
  else if (ext === 'xlsx') { checks.push(await checkOoxmlOpens(file)); checks.push(await checkXlsxRecompute(file)); }
  else if (ext === 'pptx') { checks.push(await checkOoxmlOpens(file)); checks.push(await checkPptxStructure(file)); }
  else if (ext === 'html' || ext === 'htm') {
    const rendered = await checkHtmlRender(file, opts);
    if (Array.isArray(rendered)) checks.push(...rendered); else checks.push(rendered);
    checks.push(await checkLinks(file, opts));
  } else if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp'].includes(ext)) {
    checks.push(await checkImageFile(file));
  }
  return checks;
}

/**
 * runBattery(files, opts)
 *   files: [{ name, path }]
 *   opts:  { htmlRender?(path)->{consoleErrors,brokenImages}, fetchImpl?, }
 * returns { files:[{name,path,checks}], hardFail, amber, ranAt }
 */
async function runBattery(files, opts = {}) {
  const out = { files: [], hardFail: false, amber: false, ranAt: Date.now() };
  for (const f of (files || [])) {
    const file = (typeof f === 'string') ? { name: path.basename(f), path: f } : f;
    const checks = await checksForFile(file, opts);
    for (const c of checks) {
      if (c.pass === false) out.hardFail = true;
      if (c.amber) out.amber = true;
    }
    out.files.push({ name: file.name, path: file.path, checks });
  }
  return out;
}

module.exports = { runBattery, extractUrls, _checks: { checkExists, checkOoxmlOpens, checkDocxText, checkXlsxRecompute, checkPptxStructure, checkHtmlRender, checkLinks, checkImageFile } };
