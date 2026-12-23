'use strict';
/*
 * Task supervisor — the DURABLE recovery brain for long-running tasks.
 *
 * Background (v0.2.1 "task hangs" bug, confirmed root cause):
 *   Tasks run as detached single-turn `claude -p` workers. The server only inferred
 *   liveness from ps-poll + transcript tail. Three failure modes made a task hang forever:
 *     (A) DOMINANT — an interrupted task only posted "reply below"; NOTHING re-launched it.
 *         Recovery required a human. If the founder didn't reply, it hung forever.
 *     (B) A worker that was ALIVE but frozen (wedged mid-turn) was never caught — reconcile
 *         only reacted to pid DEATH.
 *     (C) A worker that yielded on a "still running" heartbeat was HELD as on-it for 30 min
 *         of dead air, then failed — no auto-continue.
 *
 * This module is the PURE, side-effect-free DECISION function. It looks at one task record
 * plus observed runtime facts (alive? how long silent? how long held?) and returns the ONE
 * recovery action to take. The effectful loop (kill / relaunchRec / withTasks) lives in
 * server.js and calls this. Keeping the decision pure makes every branch unit-testable with
 * fixtures — no globals, no engine, no disk — which is exactly how the 5 hang scenarios are
 * covered in test/supervisor.test.js.
 *
 * Design note (why silence thresholds are LONG): a healthy worker running a single long tool
 * call — a notarization, an upload, a big build — writes NOTHING to its transcript for many
 * minutes yet is perfectly alive. A short "silence" watchdog would MURDER a legitimate
 * notarization, which is worse than the hang it tries to fix. So the stall threshold sits
 * well ABOVE the longest legitimate single-tool op. Reliability over cleverness.
 */

// Defaults (ms). Prod passes these via ctx.thresholds; tests inject tiny values.
const DEFAULTS = {
  // pid-ALIVE but transcript silent this long → treat as frozen. Must exceed the longest
  // legitimate single tool op (notarization ~15 min) with margin. NOT a UX latency knob.
  stallMs: 20 * 60 * 1000,
  // A worker whose process ended on a "still running" heartbeat (HELD): auto-continue after
  // this short hold instead of the old 30-min dead-air wait, so the deliverable never stalls.
  heldContinueMs: 2 * 60 * 1000,
  // A worker that CLEANLY ended its turn with a substantive recap but did NOT declare done,
  // hand back, ask, or block (deliveryCardKind === 'open-yield'): auto-continue after this
  // short hold. SAME beat as heldContinueMs — give a just-ended turn a moment before re-pumping.
  openYieldContinueMs: 2 * 60 * 1000,
  // Exponential-ish backoff between auto-resume attempts, indexed by resumeAttempts so far.
  resumeBackoff: [5 * 1000, 30 * 1000, 2 * 60 * 1000, 5 * 60 * 1000],
  // Hard ceiling on auto-resumes. The real gate is needsRestart (reconcile flips it at >=2
  // failed resumes → manual). This is just a backstop so a pathological task can't loop forever.
  maxResumes: 5,
};

function backoffFor(attempts, schedule) {
  const s = schedule && schedule.length ? schedule : DEFAULTS.resumeBackoff;
  return s[Math.min(attempts, s.length - 1)];
}

/*
 * planRecovery(rec, ctx) -> { action, reason, message }
 *
 * rec  : a task record from tasks.json
 * ctx  : {
 *   now:        Date.now()
 *   alive:      boolean — is the worker (live worker OR detached pid) currently alive?
 *   silentMs:   ms since the transcript last changed, or null if unknown
 *   turnAgeMs:  ms since turnStartedAt (guards against killing a just-launched worker)
 *   held:       boolean — pid dead but last word was an in-progress @@STATUS@@ heartbeat
 *   heldWatchMs:ms since the HELD watch began (now - watchSince), or null
 *   openYield:  boolean — pid dead but the concluding do-turn was a MID-JOB YIELD: a
 *               substantive recap with NO terminal-finish declaration (no deliverable sentinel,
 *               no founder-openable file), NO @@HANDBACK@@, NO @@ASK@@/@@BLOCKED@@, not a chat
 *               aside. A provable "stopped-but-unfinished and not waiting on the founder" state.
 *   openYieldWatchMs: ms since the open-yield was marked (now - openYieldAt), or null
 *   thresholds: partial override of DEFAULTS
 * }
 *
 * action ∈ 'none' | 'resume' | 'held-continue' | 'open-yield-continue' | 'stall-kill-resume'
 */
function planRecovery(rec, ctx) {
  const t = Object.assign({}, DEFAULTS, (ctx && ctx.thresholds) || {});
  const now = ctx.now;
  const attempts = rec.resumeAttempts || 0;

  // ---- Hard skips: records the supervisor must never touch. ----
  if (!rec || rec.archived || rec.infra || rec.launchedBy !== 'fleetview') return { action: 'none', reason: 'not-a-cabin' };
  if (rec.stoppedAt) return { action: 'none', reason: 'founder-stopped' };
  if (rec.chat) return { action: 'none', reason: 'read-only-side-chat' };
  if (rec.chatFirst && !rec.pid) return { action: 'none', reason: 'chat-first-no-worker' };
  if (rec.needsApproval && rec.stage !== 'approved') return { action: 'none', reason: 'awaiting-review' };
  // finishedAt means the worker's PROCESS ended — but an OPEN-YIELD is a process that ended
  // on a MID-JOB yield (concluded the turn, never declared done). reconcile ALWAYS stamps
  // finishedAt on a clean exit (server.js ~7237) BEFORE announceDelivery marks the record
  // open-yield (markOpenYield, server.js ~6878), so EVERY real open-yield record carries
  // finishedAt. A blanket finishedAt skip here therefore swallowed the entire open-yield
  // watchdog (path D) in production — it could only ever fire on the synthetic no-finishedAt
  // fixture used in the unit test, never on a live drop (see live record task_a90: openYield
  // true + finishedAt set, never resumed). Exempt open-yield so the dead-only + hold-gated +
  // maxResumes-bounded re-pump below can actually run; a TRUE finish clears openYield
  // (clearOpenYield) so a genuinely-done record still short-circuits here.
  // ctx.openYield (= !alive && rec.openYield, computed by superviseTasks) is the authoritative
  // "re-pump this yield" signal the path-D check below also keys on — exempt it here.
  if (rec.finishedAt && !ctx.openYield) return { action: 'none', reason: 'already-finished' };
  // DURABLE TERMINAL RECORD (additive, default-off): the worker ATOMICALLY wrote an explicit
  // done/failed record to disk (lib/task-liveness). That is a WRITTEN FACT, authoritative over
  // any inference — a finished worker is finished even if its pid lingers or it looked like an
  // open-yield. ctx.terminalDone is computed by superviseTasks from task-liveness.assess(); when
  // absent (legacy / no record yet) this is falsy and behavior is unchanged.
  if (ctx.terminalDone) return { action: 'none', reason: 'terminal-record-finished' };
  if (rec.limitHit) return { action: 'none', reason: 'usage-limit-parked' }; // never hammer a used-up account
  if (rec.needsRestart) return { action: 'none', reason: 'manual-restart-gate' }; // cap reached → founder decides
  if (attempts >= t.maxResumes) return { action: 'none', reason: 'max-resumes' };

  // ---- (B) STALL WATCHDOG: alive but frozen. Kill + route into auto-resume. ----
  // Only when we actually have a silence reading, the worker has been running long enough to
  // have written something, AND both silence and turn-age clear the (long) threshold.
  // A FRESH durable heartbeat (ctx.heartbeatFresh, from task-liveness.assess) PROVES the worker
  // is alive and progressing — so it shields a transcript-silent worker from the stall-kill even
  // past the threshold (generalizes the image-watchdog fix: silence ≠ death). Default-off: when
  // the worker emits no heartbeat, this is falsy and the existing stall logic is unchanged.
  if (ctx.alive && typeof ctx.silentMs === 'number'
      && ctx.silentMs >= t.stallMs && (ctx.turnAgeMs || 0) >= t.stallMs
      && !ctx.heartbeatFresh) {
    return { action: 'stall-kill-resume', reason: 'frozen-worker' };
  }

  // ---- (C) HELD auto-continue: worker yielded on a heartbeat; nudge it to finish the bg job. ----
  if (!ctx.alive && ctx.held && typeof ctx.heldWatchMs === 'number' && ctx.heldWatchMs >= t.heldContinueMs) {
    return {
      action: 'held-continue', reason: 'held-heartbeat',
      message: 'Check whether the background job you kicked off (build / notarization / upload / deploy) has finished. If it has, verify the result and post the deliverable. If not, wait for it and carry the task through to completion.',
    };
  }

  // ---- (D) OPEN-YIELD auto-continue: cleanly ended, unfinished, not waiting on the founder. ----
  // The worker's pid exited 0 and the transcript parsed, but its concluding do-turn was a MID-JOB
  // YIELD — a real recap with NO terminal-finish declaration, NO @@HANDBACK@@, NO @@ASK@@/@@BLOCKED@@,
  // not a chat aside (announceDelivery proved this and set rec.openYield). Nothing resumed it before;
  // it just sat until the founder manually prompted. Re-pump it after the same short hold as HELD so
  // a just-ended turn gets a beat first. DEAD-ONLY (never while alive). The maxResumes ceiling +
  // needsRestart gate above bound this exactly like the interrupted path, and the marker is cleared
  // on every relaunch so a fresh yield + full hold is required before it can fire again (no rapid loop).
  if (!ctx.alive && ctx.openYield && typeof ctx.openYieldWatchMs === 'number' && ctx.openYieldWatchMs >= t.openYieldContinueMs) {
    return {
      action: 'open-yield-continue', reason: 'open-yield-unfinished',
      message: 'You stopped mid-task without finishing and without handing back or asking anything. Pick up exactly where you left off and carry the task through to completion — if you were waiting on a background job (build / deploy / upload / notarization), check whether it finished; if not, wait for it and finish the task.',
    };
  }

  // ---- (A) AUTO-RESUME: interrupted mid-turn and dead → relaunch after backoff. DOMINANT FIX. ----
  if (rec.interrupted && !ctx.alive) {
    const since = now - (rec.interruptedAt || rec.finishedAt || rec.turnStartedAt || 0);
    if (since >= backoffFor(attempts, t.resumeBackoff)) {
      return { action: 'resume', reason: 'interrupted-auto-resume' };
    }
    return { action: 'none', reason: 'interrupted-backoff-wait' };
  }

  return { action: 'none', reason: 'healthy' };
}

module.exports = { planRecovery, backoffFor, DEFAULTS };
