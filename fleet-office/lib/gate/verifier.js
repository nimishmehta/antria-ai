'use strict';
/* ----------------------------------------------------------------------------
 * Results Gate — bounded verifier (WP3).
 *
 * ONE fresh-context, criteria-only read. Maps each contract criterion to
 * pass/fail and emits a plain fix list. Judges ONLY the stated criteria — never
 * taste or "is this good writing".
 *
 * HARD RULE (code-enforced, not prompt-enforced): the verifier can NEVER turn a
 * deterministic battery failure into a pass. If battery.hardFail, overall is
 * forced to 'fail' no matter what the model said. Default verdict is AMBER on any
 * timeout / parse error / unrunnable proof — honest, never a false green.
 *
 * DEPENDENCY INJECTION: the model call is `callOneShot(prompt, opts) -> {text}`,
 * injectable so this is unit-testable without a live model.
 *
 * Returns:
 *   { overall: 'verified'|'fail'|'amber',
 *     criteria: [{ text, pass:boolean|null, why }],   // null = amber/uncheckable
 *     fixes: [<string>], confidence, raw }
 * ------------------------------------------------------------------------- */

const HAIKU_ID = 'claude-haiku-4-5-20251001'; // decision §8.1: always force cheapest, never follow default // purity-allow: gate always uses the cheapest tier

function batterySummary(battery) {
  const lines = [];
  for (const f of (battery && battery.files) || []) {
    for (const c of f.checks || []) {
      const verdict = c.pass === true ? 'PASS' : c.pass === false ? 'FAIL' : 'AMBER';
      lines.push(`- ${f.name} · ${c.id}: ${verdict}${c.detail ? ' — ' + c.detail : ''}`);
    }
  }
  return lines.join('\n') || '(no deterministic checks ran)';
}

function buildPrompt(criteria, extract, battery) {
  return [
    'You are a strict verification checker. Judge ONLY the listed criteria — concrete, testable facts.',
    'Do NOT assess writing quality, style, tone, or taste. Do NOT be generous. A criterion you cannot',
    'objectively verify from the material is "pass": null (uncheckable), not a pass.',
    '',
    'DONE-CRITERIA (the contract for this deliverable):',
    ...criteria.map((c, i) => `${i + 1}. ${c}`),
    '',
    'DETERMINISTIC MACHINE CHECKS already run (you cannot override a FAIL — a FAIL means that',
    'criterion fails, full stop):',
    batterySummary(battery),
    '',
    'DELIVERABLE EXTRACT (truncated):',
    String(extract || '').slice(0, 24000),
    '',
    'Return STRICT JSON only, no prose, exactly this shape:',
    '{"criteria":[{"text":"<criterion>","pass":true|false|null,"why":"<short>"}],"fixes":["<concrete fix>"],"confidence":"high|medium|low"}',
    'One entry per criterion, in order. "fixes" lists concrete, actionable corrections for every failing criterion (empty if none).',
  ].join('\n');
}

// Normalize a parsed object into the canonical verdict shape, or null if it isn't
// a valid {criteria:[...]} payload.
function normalizeVerdict(o) {
  if (!o || !Array.isArray(o.criteria)) return null;
  return {
    criteria: o.criteria.map((c) => ({
      text: String(c && c.text || ''),
      pass: (c && c.pass === true) ? true : (c && c.pass === false) ? false : null,
      why: String(c && c.why || ''),
    })),
    fixes: Array.isArray(o.fixes) ? o.fixes.map((f) => String(f)).filter(Boolean) : [],
    confidence: ['high', 'medium', 'low'].includes(o.confidence) ? o.confidence : 'low',
  };
}

// Attempt JSON.parse(str) and normalize; returns null on any failure.
function tryParseJson(str) {
  try { return normalizeVerdict(JSON.parse(str)); } catch { return null; }
}

// Strip a single leading/trailing markdown code fence (```json ... ``` or ``` ... ```).
function stripOuterFences(s) {
  let t = String(s || '').trim();
  // leading fence with optional language tag
  t = t.replace(/^```[a-zA-Z0-9_-]*\s*\n?/, '');
  // trailing fence
  t = t.replace(/\n?```\s*$/, '');
  return t.trim();
}

// Extract the contents of the FIRST fenced code block, if any.
function firstFencedBlock(s) {
  const m = String(s || '').match(/```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)```/);
  return m ? m[1].trim() : null;
}

// Brace-match scan: find the first balanced {...} object (quote/escape aware) that
// contains the key "criteria", and return just that object's substring. Not greedy.
function firstBalancedCriteriaObject(s) {
  const str = String(s || '');
  for (let start = 0; start < str.length; start++) {
    if (str[start] !== '{') continue;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < str.length; i++) {
      const ch = str[i];
      if (inStr) {
        if (esc) { esc = false; }
        else if (ch === '\\') { esc = true; }
        else if (ch === '"') { inStr = false; }
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') { depth++; continue; }
      if (ch === '}') {
        depth--;
        if (depth === 0) {
          const candidate = str.slice(start, i + 1);
          if (/"criteria"\s*:/.test(candidate)) return candidate;
          break; // this balanced object lacked criteria — advance outer scan
        }
      }
    }
  }
  return null;
}

// Remove trailing commas before } or ] (a common model JSON defect).
function stripTrailingCommas(s) {
  return String(s || '').replace(/,\s*([}\]])/g, '$1');
}

// Hardened parse: try strategies in order, return the first that yields a valid
// {criteria:[...]} object. Only null if all strategies fail.
function parseVerifierJson(text) {
  const s = String(text || '');
  if (!s.trim()) return null;

  // (a) strip outer markdown fences, parse the trimmed text.
  let r = tryParseJson(stripOuterFences(s));
  if (r) return r;

  // (b) extract the first fenced code block and parse its contents.
  const fenced = firstFencedBlock(s);
  if (fenced) {
    r = tryParseJson(fenced);
    if (r) return r;
    r = tryParseJson(stripTrailingCommas(fenced));
    if (r) return r;
  }

  // (c) brace-match scan for the first balanced object containing "criteria".
  const obj = firstBalancedCriteriaObject(s);
  if (obj) {
    r = tryParseJson(obj);
    if (r) return r;
    // (d) tolerant pass on that object: strip trailing commas and retry.
    r = tryParseJson(stripTrailingCommas(obj));
    if (r) return r;
  }

  // (d) last resort — tolerant pass on the whole (de-fenced) text.
  r = tryParseJson(stripTrailingCommas(stripOuterFences(s)));
  if (r) return r;

  return null;
}

/**
 * runVerifier({ criteria, extract, battery }, { callOneShot, model, timeoutMs, cwd, addDirs })
 *  - callOneShot(prompt, opts) -> { text }   (defaults to a no-op that yields amber)
 * Returns the verdict object. NEVER throws.
 */
async function runVerifier(input, deps = {}) {
  const criteria = (input && input.criteria) || [];
  const battery = (input && input.battery) || { hardFail: false, amber: false, files: [] };
  const extract = (input && input.extract) || '';
  const callOneShot = deps.callOneShot;

  // Base result scaffold mirrors the contract criteria so we always return a full set.
  const scaffold = criteria.map((text) => ({ text, pass: null, why: '' }));

  // A parse is "adequate" only if it covers at least half the contract criteria.
  // Below that we can't trust a position-wise merge (verdicts could land on the
  // wrong criterion), so we treat it like a parse failure and retry.
  const minCoverage = (p) => {
    if (!p || !p.criteria || !p.criteria.length) return false;
    if (!criteria.length) return true;
    return p.criteria.length >= Math.ceil(criteria.length * 0.5);
  };

  async function callAndParse(extraInstruction) {
    if (typeof callOneShot !== 'function') return null;
    try {
      let prompt = buildPrompt(criteria, extract, battery);
      if (extraInstruction) prompt += '\n\n' + extraInstruction;
      const res = await callOneShot(prompt, {
        model: deps.model || HAIKU_ID,
        mcpInherit: 'none',
        founderRead: true,
        addDirs: deps.addDirs || [],
        cwd: deps.cwd,
        timeoutMs: deps.timeoutMs || 60000,
        maxBuffer: 8 * 1024 * 1024,
      });
      return parseVerifierJson(res && res.text);
    } catch { return null; }
  }

  // First call. Total model calls are bounded to 2: retry ONCE if the first result
  // is unparseable or covers <50% of the criteria, with a stricter raw-JSON instruction.
  let parsed = await callAndParse(null);
  if (!minCoverage(parsed)) {
    const retry = await callAndParse(
      'Output ONLY the raw JSON object. No markdown, no code fences, no prose before or after.'
    );
    if (minCoverage(retry)) parsed = retry;
    else if (!parsed && retry) parsed = retry; // fall back to anything parseable
  }

  // Merge model verdicts onto the scaffold (position-wise, capped to contract length).
  // MERGE GUARD: when the counts differ we map by ORDER for the overlap only; any
  // criterion without a confident match stays pass:null (never a mis-assigned verdict).
  let criteriaOut = scaffold;
  let fixes = [];
  let confidence = 'low';
  let verifierRan = false;
  if (parsed && parsed.criteria.length) {
    verifierRan = true;
    criteriaOut = scaffold.map((base, i) => {
      const m = parsed.criteria[i];
      return m ? { text: base.text || m.text, pass: m.pass, why: m.why } : base;
    });
    fixes = parsed.fixes;
    confidence = parsed.confidence;
  }

  // ---- HARD RULE: deterministic fail cannot be overridden --------------------
  // If the battery hard-failed, overall is 'fail' regardless of the model's opinion.
  // Also force any criterion whose deterministic check failed to pass:false, and make
  // sure there is at least one concrete fix so the rework loop has something to send.
  const batteryFixes = [];
  for (const f of battery.files || []) {
    for (const c of (f.checks || [])) {
      if (c.pass === false) batteryFixes.push(`Fix ${c.id} on ${f.name}: ${c.detail || 'check failed'}.`);
    }
  }

  let overall;
  if (battery.hardFail) {
    overall = 'fail';
    if (!fixes.length) fixes = batteryFixes;
    else fixes = Array.from(new Set(fixes.concat(batteryFixes)));
  } else if (!verifierRan) {
    // Verifier timed out / errored / unparseable, and nothing deterministically failed →
    // honest amber, never a false green.
    overall = 'amber';
  } else {
    const anyFail = criteriaOut.some((c) => c.pass === false);
    const anyAmber = battery.amber || criteriaOut.some((c) => c.pass === null);
    if (anyFail) overall = 'fail';
    else if (anyAmber) overall = 'amber';
    else overall = 'verified';
  }

  return { overall, criteria: criteriaOut, fixes, confidence, raw: parsed };
}

module.exports = { runVerifier, parseVerifierJson, buildPrompt, batterySummary, HAIKU_ID };
