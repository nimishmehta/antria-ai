'use strict';
/* ----------------------------------------------------------------------------
 * Results Gate — orchestrator + state machine (WP4 glue).
 *
 * runGate() is the single entry the server calls from inside announceDelivery,
 * AFTER the deliverable file set is resolved and BEFORE the Done card is appended.
 * It runs the deterministic battery, then one bounded verifier, applies the
 * code-enforced "verifier can't override a hard fail" rule, and returns ONE of:
 *
 *   { decision: 'verified', verdict, battery }        → post green Done card
 *   { decision: 'amber',    verdict, battery, reason } → post amber Done card
 *   { decision: 'rework',   fixes, loops }             → relaunchRec, re-gate later
 *   { decision: 'skip' }                               → no contract / no files; normal card
 *
 * The server owns side effects (channel posts, relaunchRec, Done-card append). This
 * module is pure decision logic + metrics so it stays unit-testable with injected
 * battery/verifier. State lives on rec.gate = { criteria, loops, status }.
 *
 * Cap: 2 rework rounds, then amber (spec §3.4). The gate is OFF when
 * office config resultsGate.enabled === false (decision §8.2: default ON).
 * ------------------------------------------------------------------------- */
const path = require('path');
const metrics = require('./metrics');
const battery = require('./battery');
const verifier = require('./verifier');

const MAX_LOOPS = 2;

// Is the gate enabled for this office? Default ON. `readConfig()` is injected so this
// module never reaches into server.js. (spec §6: real gate-off toggle, honest-visible.)
function gateEnabled(cfg) {
  try {
    const g = cfg && cfg.resultsGate;
    if (g && g.enabled === false) return false;
    return true;
  } catch { return true; }
}

// Should this delivery be gated at all? Needs a contract (criteria) AND real files.
function shouldGate(rec, files, cfg) {
  if (!gateEnabled(cfg)) return false;
  const criteria = rec && rec.gate && Array.isArray(rec.gate.criteria) && rec.gate.criteria.length ? rec.gate.criteria : null;
  if (!criteria) return false;                 // no contract → fail-open, normal card
  if (!files || !files.length) return false;   // answer-only / nothing to check
  return true;
}

/**
 * runGate(rec, files, deps)
 *   rec:   task record (reads rec.gate.criteria, rec.gate.loops, rec.dir)
 *   files: [{name, path}] resolved deliverable set
 *   deps:  {
 *            cfg,                      // office config (for the toggle)
 *            htmlRender, fetchImpl,    // battery injectables
 *            callOneShot,             // verifier injectable (engine.oneShot)
 *            extractFor,              // async (file)->string  deliverable text extract
 *            model,                   // override (defaults to Haiku)
 *          }
 * Returns a decision object (see header). NEVER throws.
 */
async function runGate(rec, files, deps = {}) {
  const started = Date.now();
  const cfg = deps.cfg || {};
  if (!shouldGate(rec, files, cfg)) return { decision: 'skip' };

  rec.gate = rec.gate || {};
  const criteria = rec.gate.criteria;
  const loops = rec.gate.loops || 0;

  // ① deterministic battery
  let bat;
  try {
    bat = await battery.runBattery(files, { htmlRender: deps.htmlRender, fetchImpl: deps.fetchImpl });
  } catch (e) {
    bat = { files: [], hardFail: false, amber: true, ranAt: Date.now(), error: String(e && e.message || e) };
  }

  // ② deliverable extract for the verifier (bounded)
  let extract = '';
  if (typeof deps.extractFor === 'function') {
    try {
      const parts = [];
      for (const f of files) { const t = await deps.extractFor(f); if (t) parts.push('### ' + f.name + '\n' + String(t)); }
      extract = parts.join('\n\n');
    } catch { extract = ''; }
  }

  // ③ bounded verifier (criteria only; cannot override a hard fail)
  const verdict = await verifier.runVerifier(
    { criteria, extract, battery: bat },
    { callOneShot: deps.callOneShot, model: deps.model, cwd: rec.dir, addDirs: rec.dir ? [rec.dir] : [], timeoutMs: deps.timeoutMs }
  );

  // ---- decision ------------------------------------------------------------
  let decision;
  if (verdict.overall === 'verified') {
    decision = { decision: 'verified', verdict, battery: bat, loops };
  } else if (verdict.overall === 'fail') {
    if (loops >= MAX_LOOPS) {
      // Cap hit — stop reworking, deliver honest amber naming the failure.
      decision = { decision: 'amber', verdict, battery: bat, loops, reason: 'rework-cap', capHit: true };
    } else {
      decision = { decision: 'rework', verdict, battery: bat, loops, fixes: verdict.fixes.length ? verdict.fixes : ['Address the failing checks and re-declare the deliverable.'] };
    }
  } else {
    // amber: timeout / unrunnable proof / uncheckable criteria with no hard fail
    decision = { decision: 'amber', verdict, battery: bat, loops, reason: 'unproven' };
  }

  // metrics — free byproduct (never blocks)
  metrics.emit({
    sessionId: rec.sessionId, taskId: rec.id,
    verdict: decision.decision === 'rework' ? 'reworking' : decision.decision,
    criteria,
    battery: { hardFail: bat.hardFail, amber: bat.amber, files: (bat.files || []).map((f) => ({ name: f.name, checks: f.checks })) },
    verifier: verdict.raw ? { criteria: verdict.criteria, confidence: verdict.confidence } : null,
    loops,
    ms: Date.now() - started,
  });

  return decision;
}

module.exports = { runGate, shouldGate, gateEnabled, MAX_LOOPS };
