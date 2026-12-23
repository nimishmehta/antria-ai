'use strict';
/*
 * LiveWorker — an office worker running over the active engine's live, server-owned
 * streaming session. The server OWNS the child's stdin/stdout (via the engine), so a
 * worker can be steered WHILE it runs: change model / autonomy / thinking budget,
 * interrupt, or hand it a new message mid-run.
 *
 * As of the dual-engine extraction, LiveWorker no longer knows what a Claude process
 * is: the spawn, the stream parsing, the live-control channel and the kill ladder all
 * live in lib/engine/<engine>.js. LiveWorker consumes the engine's NORMALIZED events
 * (init / text / toolUse / result / error / exit) and keeps the office-specific state
 * on top: the founder-friendly activity badge and the @@ marker classification (both
 * engine-neutral, so they stay here per the event-schema contract).
 */
const { getEngine } = require('./lib/engine');

// Kept for backward-compat with any importer; the engine owns the real mapping now.
const EFFORT_TOKENS = { low: 4000, medium: 10000, high: 24000, xhigh: 48000, max: 64000 };

// Founder-friendly one-liners per tool, keyed off the tool's `name` — never surface
// the raw tool name or its JSON input to a non-technical founder.
const TOOL_BADGE = {
  Read: 'Reading files…', Glob: 'Reading files…', Grep: 'Searching code…',
  Write: 'Writing files…', Edit: 'Editing files…', NotebookEdit: 'Editing files…',
  Bash: 'Running commands…', BashOutput: 'Running commands…', KillShell: 'Running commands…',
  WebFetch: 'Researching…', WebSearch: 'Researching…',
  Task: 'Delegating work…', TodoWrite: 'Planning…',
};
function labelForTool(name) { return TOOL_BADGE[name] || 'Working…'; }

// The office's own end-of-turn marker protocol (see server.js deliveryClause) — not a
// screen-scrape, just checking the same structured markers workers are told to emit.
// @@BLOCKED@@ = missing setup, @@ASK@@ = needs a decision. Engine-neutral by design.
function classifyIdleBadge(text, turns) {
  if (text && text.indexOf('@@BLOCKED@@') >= 0) return { state: 'blocked', label: 'Blocked — needs your input' };
  if (text && text.indexOf('@@ASK@@') >= 0) return { state: 'blocked', label: 'Waiting on your answer' };
  return turns >= 1 ? { state: 'done', label: 'Done' } : { state: 'idle', label: 'Idle' };
}

class LiveWorker {
  constructor({ dir, model, permissionMode, sessionId, extraArgs }) {
    this.dir = dir;
    this.state = 'starting';           // starting | idle | busy | exited
    this.sessionId = sessionId || null;
    this.model = model || null;
    this.lastText = '';
    this.turns = 0;                    // completed assistant turns (>=1 means it has done work)
    this.badge = { state: 'idle', label: 'Getting started…' };
    this.lastResultSubtype = null;
    this.exitCode = null; this.exitSignal = null;
    this._listeners = new Set();

    // The engine builds + owns the actual process and translates its native stream
    // into normalized events; we subscribe to those only.
    this._worker = getEngine().spawnWorker({ cwd: dir, model: model || undefined, permissionMode, sessionId, extraArgs });
    this.child = this._worker.child;   // server reads .child / .pid for detached bookkeeping
    this.pid = this._worker.pid;
    this._worker.on('event', (e) => this._onEvent(e));
  }

  _onEvent(e) {
    if (e.type === 'init') {
      if (e.sessionId) this.sessionId = e.sessionId;
      if (e.model) this.model = e.model;
      if (this.state === 'starting') this.state = 'idle';
      this._emit({ type: 'system', subtype: 'init', session_id: this.sessionId, model: this.model });
    } else if (e.type === 'text') {
      if (e.model) this.model = e.model;
      if (e.full) this.lastText = e.full;
      this.state = 'busy';
      this.badge = { state: 'working', label: 'Thinking…' };
    } else if (e.type === 'toolUse') {
      this.state = 'busy';
      this.badge = { state: 'working', label: labelForTool(e.name) };
    } else if (e.type === 'result') {
      this.state = 'idle';
      this.turns++;
      this.lastResultSubtype = e.subtype || 'success';
      this.badge = classifyIdleBadge(this.lastText, this.turns);
      this._emit({ type: 'result', subtype: this.lastResultSubtype });
    } else if (e.type === 'error') {
      this._emit({ type: 'error', error: e.message, kind: e.kind });
    } else if (e.type === 'notice') {
      this._emit({ type: 'notice', message: e.message });
    } else if (e.type === 'exit') {
      this.exitCode = (typeof e.code === 'number' ? e.code : null);
      this.exitSignal = e.signal || null;
      this.state = 'exited';
      this._emit({ type: 'exit', code: this.exitCode, signal: this.exitSignal, stderr: e.stderr || '' });
    }
  }

  _emit(o) { for (const l of this._listeners) { try { l(o); } catch { /* */ } } }
  onEvent(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }

  send(text) {
    if (this.state === 'exited') return false;
    this.state = 'busy';
    return this._worker.send(text);
  }
  setModel(model) { return this._worker.setModel(model); }
  setPermission(mode) { return this._worker.setPermissionMode(mode); }
  setEffort(effort) { return this._worker.setEffort(effort); }
  interrupt() { return this._worker.interrupt(); }
  kill() { return this._worker.kill(); }
}

module.exports = { LiveWorker, EFFORT_TOKENS };
