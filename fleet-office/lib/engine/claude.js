'use strict';
/*
 * Claude Code engine — the extraction of the app's current Claude behavior, with
 * ZERO behavior change. Everything Claude-specific lives here: the `claude` binary,
 * ~/.claude home paths, model-id literals, the stream-json worker protocol, the
 * control_request live-steering channel, limit-detection sentences, auth/usage/mcp
 * CLI shapes, role/skill materialization, remote-control and DesignSync helpers.
 *
 * Nothing here changes what the app does on Claude — it is a lift-and-shift of the
 * code that used to live inline in server.js / liveworker.js / agent-files.js.
 */
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const readline = require('readline');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const execFileP = promisify(execFile);

// The single spawn target. CLAUDE_BIN (set by the desktop wrapper to an app-managed
// install) wins; otherwise bare 'claude' on PATH. This is the ONE place the binary
// name lives now — it fixes the old "honored at only 4 of ~20 sites" inconsistency.
function bin() { return process.env.CLAUDE_BIN || 'claude'; }

// ---- Windows shim-safe spawning --------------------------------------------
// Since Node 20.12 (Electron ≥30 / this app is on Electron 31 → Node 20.18), the
// CVE-2024-27980 fix makes child_process refuse to spawn a Windows `.cmd`/`.bat`
// shim directly — it throws EINVAL. When `claude` resolves to such a shim (npm
// global installs create `claude.cmd`), EVERY claude call — including the very
// first `auth status` — throws, so the app can't see the signed-in account and
// the login button does nothing. The desktop wrapper now prefers the native
// `claude.exe` (which spawns directly), but as a belt-and-suspenders we also
// route a `.cmd`/`.bat` shim through the shell and a `.ps1` through PowerShell,
// so login keeps working even on a shim-only machine. A native `.exe` or a bare
// binary (mac/linux) always takes the fast, direct path — no behavior change there.
const IS_WIN = process.platform === 'win32';
function binKind() {
  if (!IS_WIN) return 'direct';
  const b = bin().toLowerCase();
  if (b.endsWith('.cmd') || b.endsWith('.bat')) return 'shell';
  if (b.endsWith('.ps1')) return 'ps1';
  return 'direct';
}
// Quote ONE argument for cmd.exe. Node's child_process does NOT quote args when you
// pass an array WITH shell:true — it just space-joins them, so any arg containing a
// space or a shell metacharacter (and, critically, a BINARY PATH with a space like
// C:\Users\Jane Doe\AppData\...\claude.cmd) is split apart before the shim ever runs.
// That silently mangled `-p /usage --output-format json` and every `mcp login …` call
// on a .cmd-shim Windows box → empty/garbage stdout → the "broken" Usage screen and
// dead connector links. Wrapping each arg in double quotes (doubling embedded quotes,
// which is how cmd.exe un-escapes) makes the whole command line pass through intact.
function winQuoteArg(a) {
  const s = String(a == null ? '' : a);
  if (s === '') return '""';
  if (!/[\s"^&|<>()%!,;=]/.test(s)) return s; // plain token — no quoting needed
  return '"' + s.replace(/"/g, '""') + '"';
}
// Build a single, correctly-quoted command line (binary + args) for the shell path.
function winCommandLine(args) {
  return [winQuoteArg(bin()), ...(Array.isArray(args) ? args : []).map(winQuoteArg)].join(' ');
}
function spawnBin(args, opts = {}) {
  const kind = binKind();
  if (kind === 'ps1') return spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', bin(), ...args], { windowsHide: true, ...opts });
  // .cmd/.bat shim → run through cmd.exe with a SINGLE quoted command-line string (no
  // args array), so quoting is ours and correct. Passing an args array with shell:true
  // is the Node pitfall that mangled everything.
  if (kind === 'shell') return spawn(winCommandLine(args), { windowsHide: true, ...opts, shell: true });
  return spawn(bin(), args, opts);
}
function execBin(args, opts = {}) {
  const kind = binKind();
  if (kind === 'ps1') return execFileP('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', bin(), ...args], { windowsHide: true, ...opts });
  if (kind === 'shell') return execFileP(winCommandLine(args), { windowsHide: true, ...opts, shell: true });
  return execFileP(bin(), args, opts);
}

// ---- Keep remote connector (MCP) transports warm for the whole session ------
// The `claude` CLI idle-closes an MCP tool connection after a period of no calls.
// With dynamic tool loading ("tool search") on — which it is, given the many
// claude.ai connectors — the next turn then re-evaluates deferred-tool
// availability, finds the idle-closed connector's transport gone, and injects a
// system-reminder into the agent's context: "N deferred tools are no longer
// available (MCP server disconnected): mcp__claude_ai_Atlassian__* …", shortly
// followed by "… available again (MCP server reconnected)" once the very next
// tool call transparently reopens the transport. That flap made the agent
// believe JIRA was down and HALT to ask the founder to reconnect a connector
// that was, in the same session, listing and calling tools fine.
//
// This text is emitted ENTIRELY inside the CLI (proven: the strings live in the
// `claude` binary, not in this repo) and never crosses the process boundary as a
// parent-visible event, so it cannot be filtered/relayed away here. The one lever
// the app owns is the spawn env: CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT (ms; 0
// disables the idle-close). Setting it to 0 keeps a LISTED, WORKING connector's
// transport open for the session, so it is never reported disconnected on an idle
// gap. A genuinely dead connector still drops its transport for real and still
// surfaces as a true disconnect — so real-outage detection is unaffected. An
// explicit operator override (env already set) always wins.
if (process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT === undefined) {
  process.env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT = '0';
}
// ---- Make connectors present on turn 1 of a NEW conversation ----------------
// Antria spawns a FRESH `claude` process per new conversation (new --session-id).
// claude.ai remote connectors (Slack, Gmail, Drive, Vercel, …) are INHERITED from
// the founder's global login — Antria deliberately does NOT pass `--mcp-config`
// (that would strip them). But inherited connectors connect ASYNCHRONOUSLY in the
// background and are NOT in the CLI's forced first-turn wait set (that set only
// covers servers passed via `--mcp-config`). Their tool schemas are also DEFERRED
// (tool search), so on turn 1 the model sees NO connector tools and wrongly reports
// "not connected." By turn 2 the handshake has finished (and the idle-timeout=0 fix
// above keeps the live process warm), so it works — which is exactly the "says not
// connected until I re-prompt" bug. Two spawn-env knobs close the turn-1 gap:
//
//   CLAUDE_CODE_MCP_STARTUP_WAIT_MS — force the first turn to wait up to N ms for
//     background-connecting connectors (claude.ai ones INCLUDED), not just
//     --mcp-config servers. Requires claude CLI v2.1.274+ (older CLIs ignore it,
//     harmless). Bundled CLI here is v2.1.289 → supported.
//   MCP_DISCOVERY_CACHE — persist the discovered connector TOOL LIST across
//     sessions, so the tools are already listed on turn 1 (the server still opens
//     its transport on first real use; this only caches the schema catalog).
//
// Same "only set if undefined — an explicit operator override always wins" pattern
// as the idle-timeout above; both are additive and safe when unsupported.
if (process.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS === undefined) {
  process.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS = '15000';
}
if (process.env.MCP_DISCOVERY_CACHE === undefined) {
  process.env.MCP_DISCOVERY_CACHE = '1';
}

const HOME = os.homedir();
const CLAUDE_HOME = path.join(HOME, '.claude');

// ---- Model tiers -----------------------------------------------------------
// tier -> engine-native model id. office.json stores TIER names; callers resolve
// through here so no model-id literal lives outside this file.
const modelMap = { worker: 'claude-opus-4-8', chat: 'claude-sonnet-5', deep: 'claude-opus-4-8', fast: 'claude-haiku-4-5-20251001' };
// Reverse map for the one-time in-place upgrade of existing office.json values that
// still hold raw model ids. Unknown ids default to 'worker' (caller logs it).
const _idToTier = { 'claude-opus-4-8': 'worker', 'claude-sonnet-5': 'chat', 'claude-haiku-4-5-20251001': 'fast' };
function modelIdToTier(id) { return _idToTier[String(id || '')] || null; }
// Friendly names used only for display in the model picker.
const modelDisplayNames = { 'claude-opus-4-8': 'Opus', 'claude-sonnet-5': 'Sonnet', 'claude-haiku-4-5-20251001': 'Haiku', 'claude-fable-5': 'Fable' };
// The ordered set of user-selectable models the UI renders in every model picker
// (desk launcher, worker deck, wizard, Settings). This is the ONE source of the raw
// model ids the frontend uses — the UI carries NO model-id literal of its own (WP-8).
// `key` is the engine-neutral picker slot; `id` is this engine's native model id.
const pickerModels = [
  { key: 'fast', id: 'claude-haiku-4-5-20251001', label: 'Quick (Haiku)', hint: 'Fastest, lightest' },
  { key: 'balanced', id: 'claude-sonnet-5', label: 'Balanced (Sonnet)', hint: 'A solid default' },
  { key: 'deep', id: 'claude-opus-4-8', label: 'Deep (Opus)', hint: 'Deep reasoning for hard problems' },
  { key: 'ultra', id: 'claude-fable-5', label: 'Ultra (Fable)', hint: 'Maximum capability' },
];
// The office's Default Model (Settings/wizard) — the raw id the picker pre-selects.
const defaultModelId = 'claude-opus-4-8';
const MODEL_RE = /^[a-zA-Z0-9._-]{1,64}$/;
// Matches a raw engine model id embedded in free text (used to strip it out).
const modelMentionRegex = /\bclaude-[a-z0-9.-]+/gi;
// Parse a model mention from free founder text ("use opus"/"switch to sonnet"/a raw id).
function parseModelMention(text) {
  const t = String(text || ''); const low = t.toLowerCase();
  if (/\bopus\b/.test(low)) return modelMap.deep;
  if (/\bsonnet\b/.test(low)) return modelMap.chat;
  if (/\bhaiku\b/.test(low)) return modelMap.fast;
  const mm = t.match(/\bclaude-[a-z0-9.-]+/i);
  if (mm && MODEL_RE.test(mm[0])) return mm[0];
  return null;
}

// ---- Limit / context detection --------------------------------------------
const limitDetection = {
  // errTail is OUR OWN worker's stderr — a real exhaustion notice, safe to match broadly.
  usageLimitRegex: /Claude(?:\s+AI)?\s+usage\s+limit\s+reached|usage\s+limit\s+reached|reached\s+your\s+(?:usage|weekly|5-?hour|daily|plan)\s+limit|out\s+of\s+(?:usage|credits?)|rate.?limit(?:ed|ing)?|\b429\b|too\s+many\s+requests|insufficient\s+(?:quota|credit|usage)|upgrade\s+to\s+increase\s+your\s+usage/i,
  // Transcript CONTENT is the founder's TASK text — match ONLY the CLI's literal
  // exhaustion sentences so a task ABOUT rate-limits isn't mistaken for exhaustion.
  usageLimitTranscriptRegex: /usage\s+limit\s+reached|reached\s+your\s+(?:usage|weekly|5-?hour|daily|plan)\s+limit|upgrade\s+to\s+increase\s+your\s+usage/i,
  contextLimitRegex: /context|token limit|too long|max.?tokens/i,
  classifyError(evt) {
    const s = String((evt && (evt.message || evt.text || evt.stderr)) || '');
    if (this.usageLimitRegex.test(s)) return 'limit';
    if (this.contextLimitRegex.test(s)) return 'context';
    return null;
  },
};

// ---- Filesystem contracts --------------------------------------------------
const paths = {
  homeDir: CLAUDE_HOME,
  sessionsDir: path.join(CLAUDE_HOME, 'sessions'),
  projectsDir: path.join(CLAUDE_HOME, 'projects'),
  tasksDir: path.join(CLAUDE_HOME, 'tasks'),
  skillsHome: path.join(CLAUDE_HOME, 'skills'),
  // Absolute path to the JSONL transcript the tailer should watch. Claude derives the
  // project slug from the cwd: every non-alphanumeric char -> '-'.
  transcriptFor(cwd, sessionId) {
    const slug = String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-');
    return path.join(this.projectsDir, slug, sessionId + '.jsonl');
  },
  transcriptSlug(cwd) { return String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-'); },
};

// ---- Founder-facing read sandbox (bypassPermissions + hard-deny all mutations) ----
const FOUNDER_READ_DENY_TOOLS = [
  'Task', 'Agent', 'Write', 'Edit', 'NotebookEdit', 'Bash',
  'mcp__claude_ai_Microsoft_365__outlook_send_mail', 'mcp__claude_ai_Microsoft_365__outlook_send_draft',
  'mcp__claude_ai_Microsoft_365__outlook_forward_mail', 'mcp__claude_ai_Microsoft_365__outlook_create_draft',
  'mcp__claude_ai_Microsoft_365__outlook_create_reply_draft', 'mcp__claude_ai_Microsoft_365__outlook_create_reply_all_draft',
  'mcp__claude_ai_Microsoft_365__outlook_update_draft', 'mcp__claude_ai_Microsoft_365__outlook_delete_draft',
  'mcp__claude_ai_Microsoft_365__outlook_create_event', 'mcp__claude_ai_Microsoft_365__outlook_update_event',
  'mcp__claude_ai_Microsoft_365__outlook_delete_event', 'mcp__claude_ai_Microsoft_365__outlook_respond_to_event',
  'mcp__claude_ai_Microsoft_365__outlook_create_filter', 'mcp__claude_ai_Microsoft_365__outlook_delete_filter',
  'mcp__claude_ai_Microsoft_365__outlook_create_label', 'mcp__claude_ai_Microsoft_365__outlook_update_label',
  'mcp__claude_ai_Microsoft_365__outlook_delete_label', 'mcp__claude_ai_Microsoft_365__outlook_modify_labels',
  'mcp__claude_ai_Microsoft_365__outlook_modify_thread_labels', 'mcp__claude_ai_Microsoft_365__outlook_batch_modify_labels',
  'mcp__claude_ai_Microsoft_365__outlook_batch_delete_messages', 'mcp__claude_ai_Microsoft_365__outlook_trash_thread',
  'mcp__claude_ai_Microsoft_365__outlook_untrash_thread', 'mcp__claude_ai_Microsoft_365__outlook_set_vacation',
  'mcp__claude_ai_Microsoft_365__sharepoint_upload_file', 'mcp__claude_ai_Microsoft_365__sharepoint_update_file',
  'mcp__claude_ai_Microsoft_365__sharepoint_delete_item', 'mcp__claude_ai_Microsoft_365__sharepoint_move_item',
  'mcp__claude_ai_Microsoft_365__sharepoint_rename_item', 'mcp__claude_ai_Microsoft_365__sharepoint_copy_item',
  'mcp__claude_ai_Microsoft_365__sharepoint_create_folder',
  'mcp__claude_ai_Slack__slack_send_message', 'mcp__claude_ai_Slack__slack_send_message_draft',
  'mcp__claude_ai_Slack__slack_schedule_message', 'mcp__claude_ai_Slack__slack_create_canvas',
  'mcp__claude_ai_Slack__slack_update_canvas',
  'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_create_invoice', 'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_send_invoice',
  'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_update_invoice', 'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_delete_invoice',
  'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_send_invoice_reminder', 'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_create_payment_link',
  'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_send_payment_link', 'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_update_payment_link',
  'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_create_estimate', 'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_update_estimate',
  'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_delete_estimate', 'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_send_estimate',
  'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_create_recurring_invoice', 'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_update_recurring_invoice',
  'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_delete_recurring_invoice', 'mcp__claude_ai_Intuit_QuickBooks__qbo_sales_operate_recurring_invoice',
  'mcp__claude_ai_Intuit_QuickBooks__qbo_contact_create_customer', 'mcp__claude_ai_Intuit_QuickBooks__qbo_catalog_create_product',
  'mcp__claude_ai_Intuit_QuickBooks__qbo_payroll_create_employee', 'mcp__claude_ai_Intuit_QuickBooks__qbo_payroll_update_employee',
  'mcp__claude_ai_Intuit_QuickBooks__quickbooks_profile_info_update', 'mcp__claude_ai_Intuit_QuickBooks__quickbooks_transaction_import',
];
function founderReadArgs() {
  return ['--permission-mode', 'bypassPermissions', '--disallowedTools', FOUNDER_READ_DENY_TOOLS.join(',')];
}

// ---- Low-level process helpers (single home for the binary target) ---------
function spawnProc(args, opts) { return spawnBin(args, opts); }
function execFileProc(args, opts) { return execBin(args, opts); }

async function version() {
  const { stdout } = await execFileProc(['--version'], { timeout: 8000 });
  return String(stdout || '').trim();
}

// IMAGE-GEN TOOLS — the built-in ChatGPT/Codex photographic generator was removed, but the office
// does NOT blanket-block connected image tools. If a user asks for an image and a connected tool
// (Canva, Figma, Webflow, …) can generate it, a worker is allowed to use it — refusing when a
// capable tool is available was the bug. So there is NO image-generation tool deny here anymore:
// the founder's connectors stay fully available (create/edit/export/read AND generate). Simple
// flat graphics are still built in code (inline SVG/CSS/charts) per founders.js IMAGE_DEFAULT, but
// that is a default, not an enforced prohibition. This list is intentionally empty.
const IMAGE_GEN_DENY_TOOLS = [];
// Previously folded an image-gen deny list into --disallowedTools; with no tools to deny it is now
// a no-op pass-through that leaves image-generation connectors available. Kept as a stable seam so
// call sites (launch / live / resume / add-to-session) and unit tests need no churn; if a future
// deny is ever needed, repopulate IMAGE_GEN_DENY_TOOLS and the merge below re-engages automatically.
function withImageGenDeny(args) {
  const a = Array.isArray(args) ? args.slice() : [];
  if (!IMAGE_GEN_DENY_TOOLS.length) return a; // nothing denied — do not touch --disallowedTools
  const i = a.indexOf('--disallowedTools');
  if (i >= 0 && i + 1 < a.length) {
    const have = new Set(String(a[i + 1]).split(',').map((s) => s.trim()).filter(Boolean));
    for (const t of IMAGE_GEN_DENY_TOOLS) have.add(t);
    a[i + 1] = [...have].join(',');
  } else {
    a.push('--disallowedTools', IMAGE_GEN_DENY_TOOLS.join(','));
  }
  return a;
}
// Worker spawn env: inherit the full parent env. (The old FO_IMAGEGEN_BIN image-bridge re-assert was
// removed along with the ChatGPT/Codex image path.) TERM is normalized like cleanClaudeEnv.
function workerEnv() {
  const env = { ...process.env };
  if (!env.TERM || env.TERM === 'dumb') env.TERM = 'xterm-256color';
  return env;
}

// Detached, fire-and-forget worker spawn (launch / resume / add-to-session). The
// caller owns the returned child; this just assembles the claude args + binary.
function spawnTask({ cwd, prompt, sessionId, resume, permissionMode, model, effort, addDirs, extraArgs, stdio }) {
  const args = ['-p', prompt];
  if (resume) args.push('--resume', resume);
  else if (sessionId) args.push('--session-id', sessionId);
  if (permissionMode) args.push('--permission-mode', permissionMode);
  for (const d of (Array.isArray(addDirs) ? addDirs : [])) args.push('--add-dir', d);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (Array.isArray(extraArgs)) args.push(...extraArgs);
  return spawnBin(withImageGenDeny(args), { cwd, detached: true, env: workerEnv(), stdio: stdio || ['ignore', 'ignore', 'pipe'] });
}

// ---- The live, server-owned worker (stream-json + control_request channel) --
// effort -> thinking-token budget (rough parity with /effort levels)
const EFFORT_TOKENS = { low: 4000, medium: 10000, high: 24000, xhigh: 48000, max: 64000 };

class ClaudeWorker extends EventEmitter {
  constructor({ cwd, dir, model, permissionMode, sessionId, extraArgs }) {
    super();
    const workDir = cwd || dir;
    this.sessionId = sessionId || null;
    this.model = model || null;
    this.exitCode = null; this.exitSignal = null;
    this._seq = 0;
    this._pending = new Map();
    this._stderr = '';

    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
    if (sessionId) args.push('--session-id', sessionId);
    if (model) args.push('--model', model);
    if (permissionMode) args.push('--permission-mode', permissionMode);
    // Agents are delivered as <cwd>/.claude/agents/*.md (materializeRole writes them
    // before this worker is constructed) and auto-discovered by the CLI from `dir`.
    // We deliberately do NOT pass `--agents <JSON>` (that ~50KB arg overflows Windows'
    // 32767-char command-line cap → spawn ENAMETOOLONG).
    if (Array.isArray(extraArgs)) args.push(...extraArgs);
    this.child = spawnBin(withImageGenDeny(args), { cwd: workDir, env: workerEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    this.pid = this.child.pid;
    this.child.on('exit', (code, signal) => {
      this.exitCode = (typeof code === 'number' ? code : null);
      this.exitSignal = signal || null;
      this.emit('event', { type: 'exit', code: this.exitCode, signal: this.exitSignal, stderr: this._stderr.slice(-500) });
    });
    this.child.on('error', (e) => this.emit('event', { type: 'error', kind: 'crash', message: e.message }));
    this.child.stderr.on('data', (d) => { this._stderr = (this._stderr + d).slice(-2000); });
    readline.createInterface({ input: this.child.stdout }).on('line', (l) => this._onLine(l));
  }

  _onLine(line) {
    line = line.trim(); if (!line) return;
    let o; try { o = JSON.parse(line); } catch { return; }
    if (o.type === 'system' && o.subtype === 'init') {
      this.sessionId = o.session_id || this.sessionId;
      if (o.model) this.model = o.model;
      this.emit('event', { type: 'init', sessionId: this.sessionId, model: this.model });
    } else if (o.type === 'assistant') {
      const blocks = (o.message && o.message.content) || [];
      const t = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
      const model = (o.message && o.message.model) || null;
      if (model) this.model = model;
      // Emit text first (so a founder-visible reply is captured), then any tool use —
      // preserving the old single-message badge precedence (tool wins over "thinking").
      this.emit('event', { type: 'text', full: t, model });
      const toolUse = blocks.find((b) => b.type === 'tool_use');
      if (toolUse) this.emit('event', { type: 'toolUse', badge: toolUse.name, name: toolUse.name });
    } else if (o.type === 'result') {
      const u = (o.usage || (o.message && o.message.usage)) || null;
      const usage = u ? { inputTokens: u.input_tokens || 0, outputTokens: u.output_tokens || 0, cacheReadTokens: u.cache_read_input_tokens || 0 } : null;
      this.emit('event', { type: 'result', subtype: o.subtype || 'success', usage });
    } else if (o.type === 'control_response') {
      const id = o.response && o.response.request_id;
      const done = this._pending.get(id);
      if (done) { this._pending.delete(id); done(o.response); }
    }
  }

  _control(subtype, extra) {
    return new Promise((resolve) => {
      if (this.exitCode !== null || this.exitSignal !== null) return resolve({ subtype: 'error', error: 'worker exited' });
      const id = 'r' + (++this._seq);
      this._pending.set(id, resolve);
      try { this.child.stdin.write(JSON.stringify({ type: 'control_request', request_id: id, request: { subtype, ...extra } }) + '\n'); }
      catch (e) { this._pending.delete(id); return resolve({ subtype: 'error', error: e.message }); }
      setTimeout(() => { if (this._pending.has(id)) { this._pending.delete(id); resolve({ subtype: 'timeout' }); } }, 8000);
    });
  }

  send(text) {
    try { this.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: String(text) } }) + '\n'); return true; }
    catch { return false; }
  }
  setModel(model) { return this._control('set_model', { model: model || 'default' }); }
  setPermissionMode(mode) { return this._control('set_permission_mode', { mode }); }
  setEffort(effort) { return this._control('set_max_thinking_tokens', { max_thinking_tokens: EFFORT_TOKENS[effort] || 10000 }); }
  interrupt() { return this._control('interrupt', {}); }
  kill() {
    // A stream-json CLI keeps running while its stdin is open, so SIGTERM alone
    // isn't enough — close stdin (EOF), then SIGTERM, then SIGKILL as a backstop.
    try { this.child.stdin.end(); } catch { /* */ }
    try { this.child.kill('SIGTERM'); } catch { /* */ }
    const pid = this.pid;
    setTimeout(() => { try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }, 3000);
  }
}
function spawnWorker(opts) { return new ClaudeWorker(opts); }

// ---- Detached task process (launch / resume / add-to-session) --------------
// Semantic replacement for the old inline `engine.spawn([...claude flags])` at the
// three detached-worker sites in server.js. Byte-identical Claude args; the engine
// now owns the flag shapes so codex.js can build its own. Returns a real ChildProcess
// (server reads .pid / .stderr / .on('exit') / .unref()).
function spawnTaskProcess({ cwd, prompt, resume, sessionId, permissionMode, addDirs, model, effort, extraArgs, stdio }) {
  const args = ['-p', prompt];
  if (resume) args.push('--resume', resume);
  else if (sessionId) args.push('--session-id', sessionId);
  if (permissionMode) args.push('--permission-mode', permissionMode);
  for (const d of (Array.isArray(addDirs) ? addDirs : [])) if (d) args.push('--add-dir', d);
  if (Array.isArray(extraArgs)) args.push(...extraArgs);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  return spawnBin(withImageGenDeny(args), { cwd, detached: true, env: workerEnv(), stdio: stdio || ['ignore', 'ignore', 'pipe'] });
}

// ---- One-shot headless call (concierge / task-derive / side-chat / staffing) ---
// Semantic replacement for the inline `engine.execFile(['-p', prompt, ...])` sites.
// `mcpInherit`: 'all'|undefined → inherit the founder's real MCP config (no flags);
//   'none' → strict empty config; { servers } → strict config with just those servers.
// `founderRead:true` → the read-only sandbox (bypassPermissions + hard-deny mutations).
async function oneShot(prompt, opts = {}) {
  const args = ['-p', prompt];
  if (opts.resume) args.push('--resume', opts.resume);
  else if (opts.sessionId) args.push('--session-id', opts.sessionId);
  for (const d of (Array.isArray(opts.addDirs) ? opts.addDirs : [])) if (d) args.push('--add-dir', d);
  const mi = opts.mcpInherit;
  if (mi === 'none') args.push('--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}');
  else if (mi && typeof mi === 'object' && mi.servers && Object.keys(mi.servers).length) args.push('--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: mi.servers }));
  // 'all' / undefined → no flags → inherit the founder's real connectors.
  if (opts.founderRead) args.push(...founderReadArgs());
  if (opts.model) args.push('--model', opts.model);
  if (opts.effort) args.push('--effort', opts.effort);
  const timeout = opts.timeoutMs || opts.timeout || 90000;
  const maxBuffer = opts.maxBuffer || (1 << 20);
  const { stdout } = await execFileProc(args, { cwd: opts.cwd || undefined, timeout, maxBuffer });
  return { text: String(stdout || ''), sessionId: opts.resume || opts.sessionId || null, usage: null };
}

// ---- Usage (provider — the real logic stays in server's computeUsage, which is
// gated by capabilities.providerUsageApi). This stub exists for interface parity. ---
async function usage() { return { source: 'provider', available: false, windows: [], raw: {} }; }

// ---- MCP list parsing (moved out of server.js so codex.js can own its own shape) ---
// Claude `mcp list` prints one line per server: `NAME: ENDPOINT (TRANSPORT) - <marker> <status>`.
// The six live markers (Claude Code v2.x, research B.5): `✔ Connected`,
// `! Needs authentication`, `✘ Failed to connect — <reason>`, `⏸ Pending approval`,
// `⊘ Disabled`, `- Not configured`. We classify keyword-first (robust to glyph drift
// across CLI versions — the CEO-flagged risk) and capture the failure reason so the
// card can show it. Normalized status vocabulary (adapter contract; the UI maps these
// to the six card states): connected | needs-auth | pending | disabled | error |
// not-configured | unknown. `reason` carries the failure text when status === 'error'.
function parseMcpList(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || /Checking MCP server health/i.test(line)) continue;
    const m = line.match(/^(.+?):\s+(.+)$/); // NAME: <endpoint + status>
    if (!m) continue;
    const name = m[1].trim();
    const rest = m[2].trim();
    // Split endpoint from the status tail on the marker separator (" - ", " – ", " — ").
    // Endpoints are URLs/commands and don't contain a spaced dash, so the FIRST such
    // separator delimits the endpoint from the status marker cleanly.
    const sepIdx = rest.search(/\s[-–—]\s(?=[✔✓✘✗!⏸⊘]|Connected|Needs|Failed|Pending|Disabled|Not configured|-)/i);
    let endpoint = rest, statusRaw = '';
    if (sepIdx >= 0) { endpoint = rest.slice(0, sepIdx).trim(); statusRaw = rest.slice(sepIdx).replace(/^\s[-–—]\s/, '').trim(); }
    else { const mm = rest.match(/^(.*?)\s-\s(.+)$/); if (mm) { endpoint = mm[1].trim(); statusRaw = mm[2].trim(); } }
    endpoint = endpoint.replace(/\s*\((?:HTTP|SSE|STDIO)\)\s*$/i, '').trim();
    const s = statusRaw.toLowerCase();
    let status = 'unknown', reason = '';
    if (/needs?\s*auth|not.?logged.?in|authenticate/.test(s)) status = 'needs-auth';
    else if (/pending/.test(s)) status = 'pending';
    else if (/disabled/.test(s)) status = 'disabled';
    else if (/fail|error|disconnect|unreachable|timed?\s*out/.test(s)) { status = 'error'; const rm = statusRaw.match(/(?:failed to connect|error)\s*[-–—:]?\s*(.+)$/i); reason = rm ? rm[1].trim() : statusRaw.replace(/^[✘✗]\s*/, '').trim(); }
    else if (/not configured/.test(s)) status = 'not-configured';
    else if (/connected|✔|✓/.test(statusRaw)) status = 'connected';
    out.push({ name, endpoint, status, statusRaw, reason, claudeAi: /^claude\.ai\s/i.test(name), transport: /^https?:\/\//.test(endpoint) ? 'http' : 'stdio' });
  }
  return out;
}
// Extract an OAuth authorization URL from a `claude mcp login --no-browser` transcript.
// Handles OSC-8 hyperlinks (full URL survives line-wrap truncation) AND plain-text
// output; prefers a genuine consent URL (oauth/authorize / scope=) and skips the
// interactive banner link. Mirrors the proven /design-login extractor (server.js).
function extractMcpAuthUrl(raw) {
  const s = String(raw || '');
  const cands = [];
  // eslint-disable-next-line no-control-regex
  const osc = /\x1b\]8;[^;]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
  let m; while ((m = osc.exec(s)) !== null) { if (m[1]) cands.push(m[1]); }
  const plain = s
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ' ')
    .replace(/\x1b[\[\]][0-9;?]*[ -\/]*[@-~]/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ');
  (plain.match(/https?:\/\/[^\s'"()\]<>]+/gi) || []).forEach((u) => cands.push(u));
  const seen = new Set();
  const cleaned = cands.map((u) => String(u).replace(/[).,\]]+$/, '').trim()).filter((u) => u && !seen.has(u) && seen.add(u));
  const isBanner = (u) => /claude\.(ai|com)\/(code|referral)(\b|\/|$)/i.test(u) || /remote-control/i.test(u);
  const consent = cleaned.find((u) => !isBanner(u) && /(oauth\/authorize|\/authorize\b|scope=|response_type=|client_id=)/i.test(u));
  if (consent) return consent;
  return cleaned.find((u) => !isBanner(u) && /^https?:\/\//i.test(u)) || null;
}
// Live login flows keyed by connector name — a spawned `mcp login` child kept alive
// through the browser callback. server.js orchestrates (serializer/timeouts); the
// spawn target (child) stays here, inside the engine boundary.
const loginFlows = new Map();
// Strip the nested-Claude-SDK env markers so a spawned `claude` boots as a fresh
// top-level session (same root-cause fix as /design-login, server.js:1924-1934).
function cleanClaudeEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) { if (/^CLAUDE_CODE_|^CLAUDECODE$|^CLAUDE_PID$/.test(k)) continue; env[k] = v; }
  if (!env.TERM || env.TERM === 'dumb') env.TERM = 'xterm-256color';
  return env;
}
const mcp = {
  async list() {
    try { const { stdout } = await execFileProc(['mcp', 'list'], { timeout: 30000, maxBuffer: 8 * 1024 * 1024 }); return parseMcpList(stdout); }
    catch (e) { if (e && e.stdout) return parseMcpList(e.stdout); throw e; }
  },
  // Cheap single-server re-check (research B.5) — used by the burst poll after an
  // action so a status flip doesn't trigger a full ~10s `mcp list`.
  async get(name) {
    try { const { stdout } = await execFileProc(['mcp', 'get', name], { timeout: 15000, maxBuffer: 1 << 20 }); const arr = parseMcpList(stdout); return arr.find((x) => x.name === name) || arr[0] || null; }
    catch (e) { if (e && e.stdout) { const arr = parseMcpList(e.stdout); return arr.find((x) => x.name === name) || arr[0] || null; } return null; }
  },
  // def: { name, transport, endpoint, args, env, headers, scope } — already validated by caller.
  async add(def) {
    const argv = ['mcp', 'add', '-s', def.scope || 'user'];
    if (def.transport && def.transport !== 'stdio') argv.push('-t', def.transport);
    argv.push(def.name);
    if (!def.transport || def.transport === 'stdio') {
      for (const e of (Array.isArray(def.env) ? def.env : [])) if (typeof e === 'string' && /^[^=\s]+=.*/.test(e)) argv.push('-e', e);
      let a = Array.isArray(def.args) ? def.args : String(def.args || '').split(/\s+/).filter(Boolean);
      let cmd = def.endpoint;
      if (!a.length && /\s/.test(def.endpoint)) { const p = def.endpoint.split(/\s+/); cmd = p[0]; a = p.slice(1); }
      argv.push('--', cmd, ...a);
    } else {
      argv.push(def.endpoint);
      for (const h of (Array.isArray(def.headers) ? def.headers : [])) if (typeof h === 'string' && /^[^:]+:.+/.test(h)) argv.push('-H', h);
      // Asana-class connectors without dynamic client registration need a pre-registered client.
      if (def.clientId) argv.push('--client-id', String(def.clientId));
      if (def.clientSecret) argv.push('--client-secret', String(def.clientSecret));
      // Pin the OAuth callback port when the connect-serializer assigned one (avoids collisions).
      if (def.callbackPort) argv.push('--callback-port', String(def.callbackPort));
    }
    const { stdout, stderr } = await execFileProc(argv, { timeout: 30000 });
    return { ok: true, output: String(stdout || stderr || '').trim() };
  },
  async remove(name, scope) {
    const argv = ['mcp', 'remove', name];
    if (scope) argv.push('-s', scope);
    const { stdout, stderr } = await execFileProc(argv, { timeout: 20000 });
    return { ok: true, output: String(stdout || stderr || '').trim() };
  },
  // Clean disconnect: `mcp logout` (drops the Keychain token) — awaitable so the
  // server can sequence logout→remove. Best-effort: a server with no token still
  // "succeeds" for the caller's purposes.
  async logout(name) {
    try { const { stdout, stderr } = await execFileProc(['mcp', 'logout', name], { timeout: 20000 }); return { ok: true, output: String(stdout || stderr || '').trim() }; }
    catch (e) { return { ok: false, error: (e && e.message) || 'logout failed', output: (e && (e.stdout || e.stderr)) || '' }; }
  },
  // NEW connector connect: register the remote MCP (`mcp add`, no OAuth), THEN run the
  // headless login to capture the consent URL. Mirrors the engine-agnostic adapter contract
  // (codex.connect does add+OAuth in one CLI call). Returns the login() result shape.
  async connect(def, opts = {}) {
    try { await this.add({ name: def.name, transport: def.transport || 'http', endpoint: def.endpoint, scope: 'user' }); }
    catch (e) { return { ok: false, mode: 'exited', error: (e && e.message) || 'could not register connector' }; }
    return this.login(def.name, opts);
  },
  // In-app OAuth connect/reauth. Spawns `mcp login <name> --no-browser`, captures the
  // authorization URL from stdout, and KEEPS THE CHILD ALIVE through the browser
  // callback (the CLI self-exits on success; the server detects that via re-list).
  // Returns { ok, authUrl, mode:'url' } once the URL is captured, or { ok, mode:'detached' }
  // if capture failed within the grace window (caller degrades to "finish in browser").
  // NEVER passes bypassPermissions; runs from the pre-trusted dir; clean top-level env.
  login(name, opts = {}) {
    const o = opts || {};
    // Kill any stale flow for the same connector first (re-Connect after a timeout).
    this.cancelLogin(name);
    const args = ['mcp', 'login', name, '--no-browser'];
    if (o.callbackPort) args.push('--callback-port', String(o.callbackPort));
    const dir = design.ensureLoginDir(); // pre-trusted dir (never bypassPermissions)
    let child;
    try { child = spawnBin(args, { cwd: dir, env: cleanClaudeEnv(), stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { return Promise.resolve({ ok: false, error: (e && e.message) || 'could not start sign-in' }); }
    const flow = { child, name, buf: '', authUrl: null, done: false, exitCode: null };
    loginFlows.set(name, flow);
    const onData = (d) => {
      flow.buf += String(d || '');
      if (!flow.authUrl) { const u = extractMcpAuthUrl(flow.buf); if (u) { flow.authUrl = u; if (typeof o.onUrl === 'function') try { o.onUrl(u); } catch { /* */ } } }
    };
    if (child.stdout) child.stdout.on('data', onData);
    if (child.stderr) child.stderr.on('data', onData);
    child.on('error', (e) => { flow.error = (e && e.message) || 'sign-in process error'; });
    child.on('exit', (code) => { flow.done = true; flow.exitCode = code; if (typeof o.onExit === 'function') try { o.onExit(code, flow.buf); } catch { /* */ } });
    // Resolve as soon as the URL is captured, or after the grace window (detached mode).
    const graceMs = o.graceMs || 12000;
    return new Promise((resolve) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        if (flow.authUrl) { clearInterval(iv); resolve({ ok: true, authUrl: flow.authUrl, mode: 'url' }); }
        else if (flow.done) { clearInterval(iv); resolve({ ok: false, mode: 'exited', error: flow.error || 'sign-in ended before a link appeared', transcript: flow.buf }); }
        else if (Date.now() - t0 >= graceMs) { clearInterval(iv); resolve({ ok: true, mode: 'detached' }); }
      }, 250);
    });
  },
  // Pipe a pasted redirect URL back into a live login child (CLIs that require paste-back).
  pasteRedirect(name, url) {
    const flow = loginFlows.get(name);
    if (!flow || !flow.child || !flow.child.stdin || flow.done) return { ok: false, error: 'no active sign-in for ' + name };
    try { flow.child.stdin.write(String(url).trim() + '\n'); return { ok: true }; }
    catch (e) { return { ok: false, error: (e && e.message) || 'could not deliver redirect URL' }; }
  },
  // Cancel/kill a live login flow (user hit Cancel, or the serializer timed out) —
  // leaves no zombie child.
  cancelLogin(name) {
    const flow = loginFlows.get(name);
    if (flow && flow.child && !flow.done) { try { flow.child.kill('SIGTERM'); } catch { /* */ } setTimeout(() => { try { if (!flow.done) flow.child.kill('SIGKILL'); } catch { /* */ } }, 1500); }
    loginFlows.delete(name);
    return { ok: true };
  },
  // Enable/Disable a Claude connector is DEFERRED to WP-10 (writes per-project
  // disabledMcpServers). Declared here so the server/UI degrade gracefully.
  enable() { return { ok: false, supported: false }; },
  disable() { return { ok: false, supported: false }; },
  // Back-compat detached auth (used by the legacy raw #mcp-list rows). Prefer login()/logout().
  authAction(action, name) {
    const act = action === 'logout' ? 'logout' : 'login';
    const child = spawnBin(['mcp', act, name], { detached: true, stdio: 'ignore' });
    child.on('error', (e) => console.error('mcp', act, 'error:', e.message));
    child.unref();
    return { ok: true, action: act };
  },
};

// ---- Auth (account sign-in) ------------------------------------------------
// Module-level flight state for the account login: a spawned `auth login` child kept ALIVE
// through the browser OAuth callback, plus the URL captured from its stream. Exposed via
// auth.loginStatus() so the login wall can show a copyable fallback link with no placeholder lag.
let authLoginFlow = null;                                                    // { child, buf, done }
let authLoginState = { inProgress: false, url: null, at: 0, done: false, error: null };
const auth = {
  // Runs `claude auth status --json`. Returns raw stdout for the caller to parse
  // (the caller keeps the office-specific auth-state cache + JSON extraction).
  async statusRaw() {
    try { const { stdout } = await execFileProc(['auth', 'status', '--json'], { timeout: 12000 }); return { stdout }; }
    catch (e) { return { stdout: (e && e.stdout) || '', error: e }; }
  },
  // Normalized status the app consumes: { loggedIn, email, plan }. loggedIn:null =
  // unknown (CLI missing / unparseable) — the caller must never nag on unknown.
  async status() {
    const { stdout } = await this.statusRaw();
    const m = String(stdout || '').match(/\{[\s\S]*\}/);
    let j = null; if (m) { try { j = JSON.parse(m[0]); } catch { /* */ } }
    if (j && typeof j.loggedIn === 'boolean') return { loggedIn: j.loggedIn, email: j.email || null, plan: j.subscriptionType || null };
    return { loggedIn: null, email: null, plan: null };
  },
  // Snapshot of the in-flight login (server exposes this via /api/claude/login/status so the
  // wall can render a copyable/clickable fallback link the instant the URL is captured).
  loginStatus() {
    return { inProgress: !!authLoginState.inProgress, url: authLoginState.url || null, done: !!authLoginState.done, error: authLoginState.error || null, at: authLoginState.at || 0 };
  },
  // Spawn `claude auth login` with stdout+stderr PIPED and KEEP THE CHILD ALIVE through the
  // browser OAuth callback (the old detached + stdio:'ignore' fire-and-forget threw the URL
  // away, so a Windows box where the CLI can't open a browser got NOTHING — no browser, no
  // link). `claude auth login` has NO --no-browser flag (verified: only --claudeai/--console/
  // --email/--sso exist), so the CLI still tries to open a browser itself; we ADDITIONALLY
  // capture the printed OAuth URL from the stream and surface it. Reuses extractMcpAuthUrl and
  // the keep-alive pattern proven by mcp.login/design-login. Clean top-level env, pre-trusted
  // dir, never bypassPermissions.
  _startLogin(args, opts = {}) {
    const o = opts || {};
    // SINGLE-FLIGHT (BUG-1): if a sign-in is already LIVE (child alive, not exited), REUSE it
    // instead of spawning a second `claude auth login`. A second spawn opens ANOTHER browser
    // window AND discards the pending auth state — including a code prompt the user may be
    // halfway through pasting. Return the existing in-flight state (its captured URL stays
    // available via loginStatus()) so a re-click just focuses the same flow. Only a genuinely
    // finished/absent flow — or an explicit force (e.g. "use a different account") — starts fresh.
    if (!o.force && authLoginFlow && authLoginFlow.child && !authLoginFlow.done && authLoginState.inProgress) {
      return { ok: true, started: true, reused: true };
    }
    // Kill any stale/previous flow (already exited, or an explicit forced restart) before a fresh spawn.
    if (authLoginFlow && authLoginFlow.child && !authLoginFlow.done) { try { authLoginFlow.child.kill('SIGTERM'); } catch { /* */ } }
    authLoginState = { inProgress: true, url: null, at: Date.now(), done: false, error: null };
    let child;
    try { child = spawnBin(args, { cwd: design.ensureLoginDir(), env: cleanClaudeEnv(), stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { authLoginState = { inProgress: false, url: null, at: Date.now(), done: true, error: (e && e.message) || 'could not start sign-in' }; return { ok: false, error: authLoginState.error }; }
    const flow = { child, buf: '', done: false };
    authLoginFlow = flow;
    const onData = (d) => {
      flow.buf += String(d || '');
      if (!authLoginState.url) {
        const u = extractMcpAuthUrl(flow.buf); // same OSC-8 + plain-text OAuth-URL extractor as mcp/design login
        if (u) { authLoginState.url = u; authLoginState.at = Date.now(); if (typeof o.onUrl === 'function') try { o.onUrl(u); } catch { /* */ } }
      }
    };
    if (child.stdout) child.stdout.on('data', onData);
    if (child.stderr) child.stderr.on('data', onData);
    child.on('error', (e) => { authLoginState.error = (e && e.message) || 'sign-in process error'; });
    child.on('exit', (code) => {
      flow.done = true; authLoginState.inProgress = false; authLoginState.done = true;
      if (code && !authLoginState.url && !authLoginState.error) authLoginState.error = 'sign-in ended before a link appeared';
    });
    return { ok: true, started: true };
  },
  // Open Claude's OAuth. email pre-fills the account. Best-effort browser open is the CLI's
  // own; the captured URL (loginStatus().url) is the guarantee.
  login({ email } = {}, opts = {}) {
    const args = ['auth', 'login', '--claudeai'];
    if (email && /^[^@\s]+@[^@\s]+$/.test(email)) args.push('--email', email);
    return this._startLogin(args, opts);
  },
  // "Use a different account" — login WITHOUT pre-filling the current email. Same capture path.
  switchAccount(opts = {}) {
    // Explicit account switch must ALWAYS start a fresh sign-in (force past the single-flight reuse).
    return this._startLogin(['auth', 'login', '--claudeai'], { ...(opts || {}), force: true });
  },
  // OPTIONAL code-paste fallback. `claude auth login` SOMETIMES returns an authorization CODE the
  // user must paste back (when the localhost browser callback can't auto-complete — common on
  // Windows). The login child is kept ALIVE with stdin piped (see _startLogin), so we forward the
  // pasted code to its stdin as a newline-terminated plain line — the SAME mechanism design-login
  // and `mcp login` use (server.submitDesignCode / this.mcp.submitUrl). The CLI reads it, finishes
  // the OAuth exchange, writes tokens, and exits; auth.status()/loginStatus() then latch success.
  submitLoginCode(code) {
    const c = String(code == null ? '' : code).trim();
    if (!c) return { ok: false, error: 'empty code' };
    const flow = authLoginFlow;
    if (!flow || !flow.child || flow.done || !flow.child.stdin || !flow.child.stdin.writable) {
      return { ok: false, error: 'no active sign-in' };
    }
    try { flow.child.stdin.write(c + '\n'); return { ok: true, submitted: true }; }
    catch (e) { return { ok: false, error: (e && e.message) || 'could not submit code' }; }
  },
};

// ---- Roles: materialize the team as <cwd>/.claude/agents/<key>.md ----------
function yamlLine(s) {
  return '"' + String(s == null ? '' : s).replace(/\s+/g, ' ').trim().replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}
// Writes the office's roles as Claude Code agent files the CLI auto-discovers from
// the worker's cwd. `agents` is { key: { description, prompt } } (unchanged shape).
function materializeRoles(dir, agents) {
  if (!dir || !agents || typeof agents !== 'object') return false;
  const outDir = path.join(dir, '.claude', 'agents');
  try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) { console.warn('materializeRoles: mkdir failed', e.message); return false; }
  // Antria self-learning: append role-relevant learned preferences to the role body
  // (<=100 tok, drawn only from records not already in the core profile). Lazy-require so
  // this module has no hard dependency on the learning store; any failure is inert.
  let rolePrefs = () => '';
  try { rolePrefs = require('../prefstore').rolePrefsClause; } catch { /* */ }
  let wrote = 0;
  for (const [key, def] of Object.entries(agents)) {
    if (!key || !/^[A-Za-z0-9._-]+$/.test(key)) continue;
    const description = (def && def.description) || key;
    let body = (def && def.prompt) || ('You are the ' + key + ' specialist.');
    try { const rp = rolePrefs(key); if (rp) body += rp; } catch { /* */ }
    // Optional `model:` frontmatter — emitted ONLY when the caller supplies one (e.g.
    // 'inherit' to match the lead's model, or an explicit alias/id). Omitted cleanly
    // otherwise so agents without a model keep the old name+description-only shape.
    const modelLine = (def && def.model) ? ('model: ' + yamlLine(def.model) + '\n') : '';
    const md = '---\nname: ' + key + '\ndescription: ' + yamlLine(description) + '\n' + modelLine + '---\n\n' + body + '\n';
    try { fs.writeFileSync(path.join(outDir, key + '.md'), md); wrote++; } catch (e) { console.warn('materializeRoles: write failed for', key, e.message); }
  }
  return wrote > 0;
}

// ---- Skills: write a SKILL.md into the engine's skills home -----------------
// Engine-neutral frontmatter only (name, description). markdown is the full file.
function installSkill(name, markdown) {
  const dir = path.join(paths.skillsHome, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), markdown);
  return path.join(dir, 'SKILL.md');
}

// ---- Remote control (Claude-only capability; kept working in Phase 1) ------
async function remoteControlStart({ cwd, permissionMode, name }) {
  const args = ['remote-control', '--permission-mode', permissionMode || 'plan', '--name', String(name || 'Founders Office').slice(0, 40)];
  const child = spawnBin(args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (!child.pid) return { error: 'spawn' };
  const url = await new Promise((resolve) => {
    let buf = '';
    const done = (v) => { try { child.stdout.removeAllListeners(); child.stderr.removeAllListeners(); } catch { /* */ } resolve(v); };
    const scan = (d) => {
      buf += d.toString();
      if (/not trusted/i.test(buf)) return done({ error: 'trust' });
      const m = buf.match(/https:\/\/claude\.ai\/code\/[A-Za-z0-9_?=&.-]+/);
      if (m) return done({ url: m[0] });
    };
    child.stdout.on('data', scan); child.stderr.on('data', scan);
    child.on('error', () => done({ error: 'spawn' }));
    child.on('exit', () => done({ error: 'exit' }));
    setTimeout(() => done({ error: 'timeout' }), 18000);
  });
  if (!url.url) { try { process.kill(child.pid, 'SIGTERM'); } catch { /* */ } return { error: url.error || 'exit', child: null }; }
  child.unref();
  return { url: url.url, pid: child.pid, child };
}

// ---- URL allowlist for openExternalUrl -------------------------------------
// The design-consent URL is served from claude.com (…/cai/oauth/authorize…),
// NOT claude.ai — the old claude.ai-only allowlist silently rejected it, so the
// auto-open was blocked even once the URL was captured. Allow both hosts.
const urlAllowRegex = /^https:\/\/([a-z0-9-]+\.)*claude\.(ai|com)\//i;

// ---- DesignSync (Claude-only capability; kept working in Phase 1) ----------
const DESIGN_EXPECT = '/usr/bin/expect';
let designAuthState = { authorized: null, at: 0, loginUrl: null };
const DESIGN_TTL = 60 * 1000;
const design = {
  state() { return designAuthState; },
  // ---- Headless Claude Design sign-in (Claude Code ≥ 2.1.x) -----------------
  // `claude design-login --json` is the FIRST-PARTY, structured sign-in the VS Code
  // extension drives — it emits JSON lines and is the drift-resistant replacement for
  // scraping the interactive `/design-login` TUI with expect+fixed sleeps (the brittle
  // path that kept losing the real sign-in URL and falling back to the generic
  // connectors page). We parse its events here; server.js owns the child lifecycle.
  //
  // Pure line parser (exported for tests). Returns the fields present on the line:
  //   {"event":"pages","url":"…localhost/callback…","manual_url":"…platform.claude.com/oauth/code/callback…"}
  //   {"event":"done","ok":true|false,"message":"…"}
  // url        = seamless localhost-callback URL (auto-completes in the local desktop app)
  // manualUrl  = code-paste URL (works when localhost is unreachable)
  parseLoginLine(line) {
    const s = String(line || '').trim();
    if (!s || s[0] !== '{') return null;
    let j; try { j = JSON.parse(s); } catch { return null; }
    if (!j || typeof j !== 'object') return null;
    const out = { event: j.event || null };
    if (j.event === 'pages') {
      out.url = typeof j.url === 'string' ? j.url : null;
      out.manualUrl = typeof j.manual_url === 'string' ? j.manual_url : null;
    } else if (j.event === 'done') {
      out.done = true; out.ok = !!j.ok; out.message = j.message || '';
    }
    return out;
  },
  // Pure parser for `design-login --status --json` output:
  //   {"available":true,"signed_in":false,"can_sign_in_here":true}
  // Returns { authorized: true|false|null, available, canSignInHere }. authorized=null
  // when the CLI could not be read (missing/old binary, or a non-JSON refusal line) so
  // the caller never nags on an unknown.
  parseStatusJson(text) {
    const m = String(text || '').match(/\{[\s\S]*?\}/);
    if (!m) return { authorized: null, available: null, canSignInHere: null };
    let j; try { j = JSON.parse(m[0]); } catch { return { authorized: null, available: null, canSignInHere: null }; }
    const authorized = typeof j.signed_in === 'boolean' ? j.signed_in : null;
    return { authorized, available: !!j.available, canSignInHere: j.can_sign_in_here !== false };
  },
  // Env for the headless design-login child: the status/sign-in subcommand REFUSES to run
  // inside a nested Claude Code session ("cannot be signed in from inside a Claude Code
  // session"), so the CLAUDE_CODE_*/CLAUDECODE/CLAUDE_PID markers MUST be stripped. Keep
  // the app-set idle-timeout var (harmless, intentional).
  loginEnv() {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (k === 'CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT') { env[k] = v; continue; }
      if (/^CLAUDE_CODE_|^CLAUDECODE$|^CLAUDE_PID$/.test(k)) continue;
      env[k] = v;
    }
    if (!env.TERM || env.TERM === 'dumb') env.TERM = 'xterm-256color';
    return env;
  },
  // Fast, structured authorization probe. Returns authorized true|false|null (null =
  // couldn't determine → caller must not nag). Replaces the slow ~60s `claude -p
  // DesignSync` turn as the PRIMARY check; that probe stays as a fallback in status().
  async statusHeadless() {
    try {
      const { stdout } = await execFileProc(['design-login', '--status', '--json'],
        { timeout: 15000, maxBuffer: 1 << 20, env: this.loginEnv(), cwd: this.ensureLoginDir() });
      return this.parseStatusJson(stdout);
    } catch (e) {
      const out = (e && (e.stdout || '')) + (e && (e.stderr || ''));
      if (/\bdesign-login\b|unknown command|not a valid/i.test(String(out))) return { authorized: null, available: false, canSignInHere: null, unsupported: true };
      return this.parseStatusJson(out);
    }
  },
  async status(force) {
    // Fast path: a captured (or fallback) consent link is pending and we're not yet
    // authorized — serve it IMMEDIATELY with no heavy re-probe so the card shows a
    // clickable link and never hangs on "Preparing…". The interactive login stream
    // latches authorized out-of-band (setAuthorized), and the client forces a real
    // refresh (?refresh=1) every ~24s as a backstop. Without this, a login-in-flight
    // status read fell through to a fresh 60s `claude -p` probe on EVERY 2s poll,
    // stacking requests so the link was never delivered.
    if (!force && designAuthState.authorized !== true && designAuthState.loginUrl &&
        Date.now() - designAuthState.at < DESIGN_TTL) {
      return { authorized: designAuthState.authorized, at: designAuthState.at, loginUrl: designAuthState.loginUrl };
    }
    if (!force && designAuthState.authorized !== null && Date.now() - designAuthState.at < DESIGN_TTL) {
      return { authorized: designAuthState.authorized, at: designAuthState.at, loginUrl: designAuthState.loginUrl || null };
    }
    // PRIMARY: fast, structured `design-login --status --json` probe. Only fall through to
    // the slow (~60s) DesignSync turn below if the subcommand is unavailable/unparseable
    // (older CLI) — i.e. authorized came back null/unknown.
    try {
      const hs = await this.statusHeadless();
      if (hs && typeof hs.authorized === 'boolean') {
        const loginUrl = hs.authorized === true ? null : (designAuthState.loginUrl || null);
        designAuthState = { authorized: hs.authorized, at: Date.now(), loginUrl };
        return { authorized: hs.authorized, at: designAuthState.at, loginUrl };
      }
    } catch { /* fall through to the legacy DesignSync probe */ }
    let authorized;
    try {
      // Same nested-session scrub as the /design-login spawn (server.js): the
      // fleet-office server runs inside a Claude SDK session, so process.env carries
      // CLAUDE_CODE_* / CLAUDECODE / CLAUDE_PID markers that make this probe boot as an
      // unattended nested child and can poison the DesignSync auth check. Strip them,
      // but KEEP CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT (an intentional app-set var) and
      // everything else.
      const cleanEnv = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (k === 'CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT') { cleanEnv[k] = v; continue; }
        if (/^CLAUDE_CODE_|^CLAUDECODE$|^CLAUDE_PID$/.test(k)) continue;
        cleanEnv[k] = v;
      }
      const { stdout } = await execFileProc(['-p',
        "Call the DesignSync tool with method list_files and projectId '00000000-0000-0000-0000-000000000000'. Output ONLY the raw tool result or raw error, verbatim.",
        '--model', modelMap.fast],
        { timeout: 60000, maxBuffer: 1 << 20, env: cleanEnv });
      authorized = /needs design-system authorization/i.test(String(stdout || '')) ? false : true;
    } catch (e) {
      const out = (e && (e.stdout || '')) + (e && (e.stderr || ''));
      if (/needs design-system authorization/i.test(String(out))) authorized = false;
      else authorized = null;
    }
    const loginUrl = authorized === true ? null : (designAuthState.loginUrl || null);
    designAuthState = { authorized, at: Date.now(), loginUrl };
    return { authorized, at: designAuthState.at, loginUrl };
  },
  // A stable, pre-trusted dir to run the interactive /design-login from. Marks the
  // dir trusted in ~/.claude.json so interactive claude skips the folder-trust prompt.
  ensureLoginDir() {
    const dir = path.join(HOME, '.founders-office', 'design-auth');
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* */ }
    try {
      const cfgPath = path.join(HOME, '.claude.json');
      let cfg = {};
      try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) || {}; } catch { cfg = {}; }
      cfg.projects = cfg.projects || {};
      const rec = cfg.projects[dir] || {};
      if (rec.hasTrustDialogAccepted !== true) {
        rec.hasTrustDialogAccepted = true;
        cfg.projects[dir] = rec;
        const tmp = cfgPath + '.fo-tmp';
        fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
        fs.renameSync(tmp, cfgPath);
      }
    } catch { /* if config is locked, fall through — expect still handles trust */ }
    return dir;
  },
  expectPath: DESIGN_EXPECT,
  expectAvailable() { return fs.existsSync(DESIGN_EXPECT); },
  // Filter out the interactive-claude BANNER link (claude.ai/code / remote-control) —
  // it prints first and is NOT the design-consent URL.
  isBannerUrl(u) { return /claude\.(ai|com)\/(code|referral)(\b|\/|$)/i.test(u) || /remote-control/i.test(u); },
  // Stamp `at` so the status fast-path serves this link straight away (no re-probe).
  setLoginUrl(u) { designAuthState.loginUrl = u; designAuthState.at = Date.now(); },
  // Latch the authorized state directly (used when the interactive /design-login
  // transcript prints its success line — a deterministic signal that beats waiting
  // on the slow DesignSync re-probe). Fresh timestamp so /api/design/status serves it
  // immediately (and clears any stale consent link).
  setAuthorized(v) { designAuthState = { authorized: v, at: Date.now(), loginUrl: v === true ? null : designAuthState.loginUrl }; },
};

module.exports = {
  name: 'claude',
  displayName: 'Claude',
  binaryName: 'claude',
  bin,
  version,
  spawn: spawnProc,
  execFile: execFileProc,
  parseMcpList,        // exported for unit tests (six-marker fixtures)
  extractMcpAuthUrl,   // exported for unit tests (URL-capture fixtures — CEO-flagged risk)
  __withImageGenDeny: withImageGenDeny, // exported for unit tests (image-tool deny merge)
  __IMAGE_GEN_DENY_TOOLS: IMAGE_GEN_DENY_TOOLS,
  spawnWorker,
  spawnTask,
  spawnTaskProcess,
  oneShot,
  usage,
  mcp,
  auth,
  paths,
  materializeRoles,
  installSkill,
  founderReadArgs,
  modelMap,
  modelIdToTier,
  modelDisplayNames,
  pickerModels,
  defaultModelId,
  parseModelMention,
  modelMentionRegex,
  MODEL_RE,
  limitDetection,
  remoteControlStart,
  urlAllowRegex,
  design,
  EFFORT_TOKENS,
  capabilities: { remoteControl: true, designSync: true, liveControlChannel: true, providerUsageApi: true, nativeSubagents: true },
};
