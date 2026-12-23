'use strict';
/*
 * OpenAI Codex engine — Phase 2 (WP-12..WP-17, WP-23).
 *
 * The Codex-native mirror of claude.js. Everything Codex-specific lives here: the
 * `codex` binary, ~/.codex home paths + config.toml, gpt-* model ids, the
 * `codex exec --json` JSONL event stream, sandbox/approval permission flags,
 * app-written normalized transcripts (Claude-shaped JSONL so the tailer pipeline is
 * unchanged), a local token ledger for usage (Codex exposes no quota API), and the
 * cwd-scoped thread resume model. Nothing here leaks outside lib/engine/.
 *
 * IMPORTANT (version contract): this file is written to the SPEC's pinned-Codex
 * contract (DUAL-ENGINE-TECH-SPEC WP-12..17): `codex exec --json` JSONL event names
 * (thread.started / item.completed / turn.completed / turn.failed), the
 * --sandbox/--ask-for-approval permission flags, and the gpt-6-astra / gpt-5.6-terra
 * / gpt-5.6-luna model ids. The wrapper (WP-18) installs the matching pinned Codex
 * version. A DIFFERENT locally-installed codex CLI may present a different surface;
 * that skew is expected and handled by pinning, not by this file guessing versions.
 */
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const readline = require('readline');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
let TOML = null; try { TOML = require('@iarna/toml'); } catch { /* optional; add(def) will throw a clear error if truly needed */ }

const execFileP = promisify(execFile);

// The single spawn target. CODEX_BIN (set by the desktop wrapper to the pinned,
// app-managed install) wins; otherwise bare 'codex' on PATH.
function bin() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN;
  // Keyless standalone install — found even when the desktop wrapper
  // didn't set CODEX_BIN (e.g. the server provisioned it on demand for image generation).
  try {
    const m = path.join(os.homedir(), '.claude', 'local', 'office-codex', 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
    if (fs.existsSync(m)) return m;
  } catch { /* */ }
  return 'codex';
}

const HOME = os.homedir();
const CODEX_HOME = process.env.CODEX_HOME || path.join(HOME, '.codex');
// FO_APP_DIR isolates app-owned Codex state (session map, usage ledger, mcp registry) alongside
// the rest of app state; inert when unset. HOME/CODEX_HOME stay real so auth is untouched.
const APP_DIR = process.env.FO_APP_DIR ? path.resolve(process.env.FO_APP_DIR) : path.join(HOME, '.founders-office');
const SESSION_MAP_FILE = path.join(APP_DIR, 'codex-session-map.json');
const USAGE_LEDGER_FILE = path.join(APP_DIR, 'usage-codex.jsonl');
const MCP_REGISTRY_FILE = path.join(APP_DIR, 'mcp-registry.json');
const CONFIG_TOML = path.join(CODEX_HOME, 'config.toml');
const AUTH_JSON = path.join(CODEX_HOME, 'auth.json');

function ensureDir(d) { try { fs.mkdirSync(d, { recursive: true }); } catch { /* */ } }

// ---- Model tiers -----------------------------------------------------------
// Per parity map: worker/deep → the top model, chat → mid, fast → small.
// NOTE: gpt-6-astra (the SPEC's pinned top model) is NOT available to a ChatGPT
// consumer account — `codex exec -m gpt-6-astra` returns a 400 "model is not
// supported when using Codex with a ChatGPT account" and the turn fails. The models
// that DO work on a ChatGPT-authed codex v0.153.x are gpt-5.6-terra (top available)
// and gpt-5.6-luna (fast). So worker/deep fall back to terra until a plan that
// carries astra is present. (Verified live 2026-09-08 against codex-cli 0.153.4.)
const modelMap = { worker: 'gpt-5.6-terra', chat: 'gpt-5.6-terra', deep: 'gpt-5.6-terra', fast: 'gpt-5.6-luna' };
const _idToTier = { 'gpt-6-astra': 'worker', 'gpt-5.6-terra': 'chat', 'gpt-5.6-luna': 'fast' };
function modelIdToTier(id) { return _idToTier[String(id || '')] || null; }
// Founder-facing names only — the raw OpenAI codenames (luna/terra) are meaningless to a
// non-technical founder, so they never appear as a picker label. A ChatGPT-plan account
// exposes exactly TWO usable models (terra + luna) and codex `exec` has NO reasoning-effort
// control we can drive (the office's --effort flag is Claude-only and is stripped for codex),
// so there are only TWO honest, behaviourally-distinct choices — not four look-alike tiers.
const modelDisplayNames = { 'gpt-6-astra': 'Deep', 'gpt-5.6-terra': 'Standard', 'gpt-5.6-luna': 'Quick' };
const pickerModels = [
  { key: 'fast', id: 'gpt-5.6-luna', label: 'Quick', hint: 'Faster, for simple jobs' },
  { key: 'balanced', id: 'gpt-5.6-terra', label: 'Standard', hint: 'Best for most work' },
];
const defaultModelId = 'gpt-5.6-terra';
const MODEL_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const modelMentionRegex = /\bgpt-[a-z0-9.-]+/gi;
function parseModelMention(text) {
  const t = String(text || ''); const low = t.toLowerCase();
  if (/\bastra\b/.test(low)) return modelMap.deep;
  if (/\bterra\b/.test(low)) return modelMap.chat;
  if (/\bluna\b/.test(low)) return modelMap.fast;
  const mm = t.match(/\bgpt-[a-z0-9.-]+/i);
  if (mm && MODEL_RE.test(mm[0])) return mm[0];
  return null;
}

// ---- Permission mapping ----------------------------------------------------
// The app speaks Claude-neutral permission strings ('plan'|'acceptEdits'|
// 'bypassPermissions'|'default'); Codex speaks safe|default|power → sandbox flags.
// Decision (spec WP-12): approval is `never` outside safe, because `codex exec` has
// no interactive approval callback — a blocked approval would hang the office forever.
// `codex exec` is already headless and NEVER prompts for approval, and v0.153.x does
// NOT accept `--ask-for-approval` (it errors: "unexpected argument '--ask-for-approval'"
// → the process exits on arg-parse before any work, which is the SILENT HANG: no JSONL
// events → no transcript result → finish-detection reads the lone leading user line as
// "ended mid-turn" and resume-loops forever). The sandbox flag alone governs autonomy.
const permissionModeMap = {
  safe: ['--sandbox', 'read-only'],
  default: ['--sandbox', 'workspace-write'],
  power: ['--sandbox', 'danger-full-access'],
};
function mapPermissionMode(mode) {
  switch (String(mode || '')) {
    case 'plan': return 'safe';
    case 'default': return 'default';
    case 'acceptEdits': return 'default';
    case 'bypassPermissions': return 'power';
    case 'safe': case 'power': return mode; // already engine-neutral
    default: return 'default';
  }
}
function sandboxArgs(mode) { return permissionModeMap[mapPermissionMode(mode)].slice(); }

// ---- Limit / error classification ------------------------------------------
// Codex has no fixed limit sentence — classification is event-driven off
// `turn.failed`; the regexes are a backstop for stderr/text tails.
const limitDetection = {
  usageLimitRegex: /rate.?limit(?:ed|ing)?|usage\s+limit|\b429\b|too\s+many\s+requests|quota\s+exceeded|insufficient\s+quota|you'?ve\s+hit\s+your\s+(?:usage|plan)\s+limit/i,
  usageLimitTranscriptRegex: /usage\s+limit\s+reached|you'?ve\s+hit\s+your\s+(?:usage|plan)\s+limit|quota\s+exceeded/i,
  contextLimitRegex: /context\s+window|context\s+length|token\s+limit|maximum\s+context|too\s+long/i,
  // classifyError accepts either a normalized event OR a raw turn.failed object.
  classifyError(evt) {
    if (!evt) return null;
    // Structured turn.failed: prefer its error.type/code if present.
    const err = evt.error || (evt.turn && evt.turn.error) || null;
    const code = err && (err.code || err.type || err.kind);
    if (code) {
      const cs = String(code).toLowerCase();
      if (/rate.?limit|usage.?limit|quota|too_many_requests|429/.test(cs)) return 'limit';
      if (/context|token/.test(cs)) return 'context';
      if (/auth|unauthor|forbidden|401|403|login|credential/.test(cs)) return 'auth';
    }
    const s = String((err && (err.message || err.msg)) || evt.message || evt.text || evt.stderr || '');
    if (/unauthor|not\s+logged\s+in|invalid.*(token|credential)|please\s+log\s+in|401\b|403\b/i.test(s)) return 'auth';
    if (this.usageLimitRegex.test(s)) return 'limit';
    if (this.contextLimitRegex.test(s)) return 'context';
    if (s) return 'crash';
    return null;
  },
};

// ---- Filesystem contracts --------------------------------------------------
// Codex keeps no ~/.claude/projects-style transcript the tailer can watch, so the
// app WRITES its own under APP_DIR/transcripts, in the SAME Claude-shaped JSONL the
// tailer/parseTranscript/endedMidTurn already consume — so the pipeline is unchanged.
const paths = {
  homeDir: CODEX_HOME,
  sessionsDir: path.join(APP_DIR, 'sessions'),
  projectsDir: path.join(APP_DIR, 'transcripts'),
  tasksDir: path.join(APP_DIR, 'tasks'),
  skillsHome: path.join(CODEX_HOME, 'skills'),
  transcriptFor(cwd, sessionId) {
    const slug = String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-');
    return path.join(this.projectsDir, slug, sessionId + '.jsonl');
  },
  transcriptSlug(cwd) { return String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-'); },
};

// ---- Session map (app-session-ref ↔ codex thread_id, + cwd) -----------------
// Codex assigns its own thread ids; resume is cwd-scoped, so we store cwd too.
function readSessionMap() { try { return JSON.parse(fs.readFileSync(SESSION_MAP_FILE, 'utf8')) || {}; } catch { return {}; } }
function writeSessionMap(map) {
  ensureDir(APP_DIR);
  const tmp = SESSION_MAP_FILE + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(map, null, 2)); fs.renameSync(tmp, SESSION_MAP_FILE); } catch { /* */ }
}
function setThreadFor(ref, threadId, cwd) {
  if (!ref) return;
  const map = readSessionMap();
  map[ref] = { threadId: threadId || (map[ref] && map[ref].threadId) || null, cwd: cwd || (map[ref] && map[ref].cwd) || null, at: Date.now() };
  writeSessionMap(map);
}
function threadFor(ref) { const r = readSessionMap()[ref]; return r ? r.threadId : null; }
function cwdFor(ref) { const r = readSessionMap()[ref]; return r ? r.cwd : null; }
// Mirror the minimal session-registry keys the app reads from sessionsDir (sessionId, pid).
function writeSessionRegistry(ref, pid, cwd) {
  ensureDir(paths.sessionsDir);
  try { fs.writeFileSync(path.join(paths.sessionsDir, ref + '.json'), JSON.stringify({ sessionId: ref, pid: pid || null, dir: cwd || null, cwd: cwd || null, engine: 'codex', at: Date.now() })); } catch { /* */ }
}

// ---- Usage ledger (Codex has no quota API — sum tokens locally) -------------
function appendUsageLedger(usage) {
  if (!usage) return;
  ensureDir(APP_DIR);
  try {
    const line = JSON.stringify({ at: Date.now(), inputTokens: usage.inputTokens || 0, outputTokens: usage.outputTokens || 0, cacheReadTokens: usage.cacheReadTokens || 0 }) + '\n';
    fs.appendFileSync(USAGE_LEDGER_FILE, line);
  } catch { /* */ }
}

// ---- Transcript writer (Claude-shaped JSONL) -------------------------------
function appendTranscriptLine(file, obj) {
  try { ensureDir(path.dirname(file)); fs.appendFileSync(file, JSON.stringify(obj) + '\n'); } catch { /* */ }
}
function nowIso() { return new Date().toISOString(); }
// Translate ONE normalized worker event → the Claude-shaped transcript line(s) the
// office pipeline consumes. Exported for tests. Returns an array of line objects.
function normalizedEventToTranscriptLines(e) {
  const ts = nowIso();
  if (!e || !e.type) return [];
  if (e.type === 'text') {
    const text = e.full || e.delta || '';
    if (!text) return [];
    return [{ type: 'assistant', message: { role: 'assistant', model: e.model || null, content: [{ type: 'text', text }] }, timestamp: ts }];
  }
  if (e.type === 'toolUse') {
    // Map a file change to a Write tool_use so file-evidence attribution works.
    if (e.name === 'file change' || e.badge === 'file change') {
      if (e.detail) return [{ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: e.detail } }] }, timestamp: ts }];
    }
    return [{ type: 'assistant', message: { content: [{ type: 'tool_use', name: e.name || e.badge || 'tool', input: {} }] }, timestamp: ts }];
  }
  if (e.type === 'error') {
    // Surface WHY the turn ended as a plain transcript sentence so the engine-neutral
    // worker-death / limit-detection path (detectUsageLimit → announceLimitHit) fires on
    // Codex exactly like Claude, instead of a silent/generic stop. The sentences match
    // this engine's usageLimitTranscriptRegex / classifyError expectations.
    const sentence = e.kind === 'limit' ? 'Usage limit reached — your plan usage is used up for now.'
      : e.kind === 'auth' ? 'Authentication error — please log in again.'
        : e.kind === 'context' ? 'Context window token limit exceeded.'
          : ('The turn ended with an error: ' + (e.message || 'unknown'));
    return [{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: sentence }] }, timestamp: ts }];
  }
  if (e.type === 'result') {
    const u = e.usage || null;
    const msgUsage = u ? { input_tokens: u.inputTokens || 0, output_tokens: u.outputTokens || 0, cache_read_input_tokens: u.cacheReadTokens || 0 } : undefined;
    // A usage-carrying assistant line (parseTranscript sums message.usage) + a result line.
    const lines = [];
    if (msgUsage) lines.push({ type: 'assistant', message: { role: 'assistant', content: [], usage: msgUsage }, timestamp: ts });
    lines.push({ type: 'result', subtype: e.subtype || 'success', timestamp: ts });
    return lines;
  }
  return [];
}

// ---- Codex --json JSONL event parser → normalized events -------------------
// Pure + stateful-via-`state`: caller passes a mutable {} and reads state.threadId
// after. Exported for unit tests. Returns an array of normalized events.
function parseCodexEvent(obj, state) {
  state = state || {};
  const out = [];
  if (!obj || typeof obj !== 'object') return out;
  const t = obj.type || (obj.event && obj.event.type) || '';
  switch (t) {
    case 'thread.started': {
      const threadId = obj.thread_id || (obj.thread && obj.thread.id) || obj.session_id || null;
      if (threadId) state.threadId = threadId;
      out.push({ type: 'init', sessionId: threadId, model: obj.model || state.model || null });
      break;
    }
    case 'turn.started':
      break;
    case 'item.started':
    case 'item.updated':
    case 'item.completed': {
      const item = obj.item || obj;
      const itype = item.type || item.item_type;
      if (itype === 'agent_message') {
        // Full blocks only (no deltas) — emit on completed to avoid double-posting.
        if (t === 'item.completed') {
          const text = item.text || (item.message && item.message.text) || item.content || '';
          if (text) out.push({ type: 'text', full: String(text), model: state.model || null });
        }
      } else if (itype === 'command_execution') {
        if (t === 'item.started' || t === 'item.completed') {
          out.push({ type: 'toolUse', badge: 'command', name: 'command', detail: item.command || item.cmd || '' });
        }
      } else if (itype === 'file_change') {
        if (t === 'item.completed' || t === 'item.started') {
          const fp = item.path || item.file_path || (Array.isArray(item.changes) && item.changes[0] && (item.changes[0].path || item.changes[0].file_path)) || '';
          out.push({ type: 'toolUse', badge: 'file change', name: 'file change', detail: fp });
        }
      } else if (itype === 'mcp_tool_call') {
        if (t === 'item.started' || t === 'item.completed') {
          const server = item.server || item.mcp_server || (item.tool && String(item.tool).split(/[._]/)[0]) || 'mcp';
          out.push({ type: 'toolUse', badge: 'mcp:' + server, name: 'mcp:' + server, detail: item.tool || '' });
        }
      }
      // reasoning / todo_list → intentionally ignored (parity with Claude thinking).
      break;
    }
    case 'turn.completed': {
      const u = obj.usage || (obj.turn && obj.turn.usage) || null;
      const usage = u ? {
        inputTokens: u.input_tokens || u.inputTokens || u.prompt_tokens || 0,
        outputTokens: u.output_tokens || u.outputTokens || u.completion_tokens || 0,
        cacheReadTokens: u.cache_read_input_tokens || u.cached_input_tokens || u.cacheReadTokens || 0,
      } : null;
      out.push({ type: 'result', subtype: 'success', usage });
      break;
    }
    case 'turn.failed': {
      const kind = limitDetection.classifyError(obj) || 'crash';
      const err = obj.error || (obj.turn && obj.turn.error) || {};
      out.push({ type: 'error', kind, message: String(err.message || err.msg || 'Codex turn failed') });
      // A failed turn also closes the turn — emit an error result so finish-detection fires.
      out.push({ type: 'result', subtype: 'error', usage: null });
      break;
    }
    default:
      break;
  }
  return out;
}

// ---- Argument assembly -----------------------------------------------------
// `codex exec` and `codex exec resume` have DIFFERENT accepted-flag sets (verified
// live against codex-cli 0.153.4 `--help`):
//   exec   : -m, -s/--sandbox, -C/--cd, --add-dir, --skip-git-repo-check, --json, -c …
//   resume : -m, -c/--config, --skip-git-repo-check, --json … but NOT -s/--sandbox,
//            NOT -C/--cd, NOT --add-dir. Feeding an exec-only flag (e.g. --sandbox) to
//            `exec resume` makes codex exit 2 on arg-parse before any work → the office
//            reads the empty turn as "ended mid-turn" and resume-loops forever. So the
//            two subcommands MUST build separate arg lists.
// Map a Claude-neutral permission mode → a codex sandbox_mode config value (resume has
// no --sandbox flag; the mode is applied via a `-c sandbox_mode=…` config override).
function sandboxModeValue(mode) {
  const m = mapPermissionMode(mode); // safe | default | power
  return m === 'safe' ? 'read-only' : m === 'power' ? 'danger-full-access' : 'workspace-write';
}
// resume takes only its narrow flag set. cwd is honored by spawning with { cwd } (no -C
// flag on resume); sandbox via a config override. extraArgs (Claude-vocab shared worker
// flags — e.g. --effort, --add-dir) are dropped: none are valid on `exec resume` and a
// leaked one would arg-parse-crash the resume exactly like the --sandbox blocker did.
function buildResumeArgs({ threadId, prompt, model, permissionMode, json }) {
  const args = ['exec', 'resume', threadId];
  if (prompt != null) args.push(String(prompt));
  if (model) args.push('-m', model);
  args.push('-c', 'sandbox_mode="' + sandboxModeValue(permissionMode) + '"');
  args.push('--skip-git-repo-check');
  if (json) args.push('--json');
  return args;
}
// Build `codex exec` args for a fresh turn or a resume, with sandbox + model + cwd.
function buildExecArgs({ prompt, resume, model, permissionMode, cwd, addDirs, json, extraArgs }) {
  const threadId = resume ? threadFor(resume) : null;
  // RESUME: separate, resume-only arg list (see buildResumeArgs). cwd is applied by the
  // caller's spawn({ cwd }) / execFile({ cwd }) — resume rejects the -C flag.
  if (threadId) return buildResumeArgs({ threadId, prompt, model, permissionMode, json });
  // FRESH TURN: full `codex exec` surface.
  const args = ['exec'];
  if (prompt != null) args.push(String(prompt));
  if (model) args.push('-m', model);
  args.push(...sandboxArgs(permissionMode));
  if (cwd) args.push('-C', cwd);
  for (const d of (Array.isArray(addDirs) ? addDirs : [])) if (d) args.push('--add-dir', d);
  args.push('--skip-git-repo-check');
  if (json) args.push('--json');
  // The office builds shared worker flags in Claude's vocabulary and passes them here
  // as extraArgs. `--add-dir` happens to be valid on codex exec too, but `--effort`
  // (a Claude-only flag) is NOT and would abort the whole `codex exec` on arg-parse.
  // Strip Claude-only flags + their values so a leaked flag can't kill the turn.
  if (Array.isArray(extraArgs)) {
    const CLAUDE_ONLY_WITH_VALUE = new Set(['--effort']);
    for (let i = 0; i < extraArgs.length; i++) {
      const a = extraArgs[i];
      if (CLAUDE_ONLY_WITH_VALUE.has(a)) { i++; continue; } // skip flag + its value
      args.push(a);
    }
  }
  return args;
}

async function version() {
  const { stdout } = await execFileP(bin(), ['--version'], { timeout: 8000 });
  return String(stdout || '').trim();
}

// Raw binary passthroughs (parity with claude.js exports; NOT given Claude flag shapes).
function spawnProc(args, opts) { return spawn(bin(), args, opts); }
function execFileProc(args, opts) { return execFileP(bin(), args, opts); }

// ---- One-shot headless calls ----------------------------------------------
// Runs a single `codex exec --json`, collecting the final agent_message text.
async function oneShot(prompt, opts = {}) {
  const ref = opts.resume || opts.sessionId || null;
  const model = opts.model || null;
  const permissionMode = opts.founderRead ? 'plan' /* read-only */ : (opts.permissionMode || 'default');
  const args = buildExecArgs({
    prompt, resume: opts.resume || null, model, permissionMode,
    cwd: opts.cwd || null, addDirs: opts.addDirs || null, json: true, extraArgs: opts.extraArgs || null,
  });
  const timeout = opts.timeoutMs || opts.timeout || 90000;
  const maxBuffer = opts.maxBuffer || (16 * 1024 * 1024);
  let stdout = '';
  try { ({ stdout } = await execFileP(bin(), args, { cwd: opts.cwd || undefined, timeout, maxBuffer })); }
  catch (e) { stdout = (e && e.stdout) || ''; if (!stdout) throw e; }
  // Parse the JSONL, keep the last agent_message + capture thread + usage.
  const state = {}; let text = ''; let usage = null;
  for (const line of String(stdout).split('\n')) {
    const s = line.trim(); if (!s) continue;
    let o; try { o = JSON.parse(s); } catch { continue; }
    for (const ev of parseCodexEvent(o, state)) {
      if (ev.type === 'text' && ev.full) text = ev.full;
      else if (ev.type === 'result' && ev.usage) usage = ev.usage;
    }
  }
  if (ref && state.threadId) setThreadFor(ref, state.threadId, opts.cwd || cwdFor(ref));
  if (usage) appendUsageLedger(usage);
  return { text: text || '', sessionId: state.threadId || ref, usage };
}

// ---- Detached task process (launch / resume / add-to-session) --------------
// Returns a real ChildProcess (server reads .pid/.stderr/.on('exit')/.unref()), while
// this engine internally taps stdout → the app-written normalized transcript + ledger
// + session map. `sessionRef` is the app-side session id used to name the transcript.
function spawnTaskProcess(opts = {}) {
  const ref = opts.sessionRef || opts.resume || opts.sessionId || null;
  const cwd = opts.cwd || (ref && cwdFor(ref)) || process.cwd();
  const model = opts.model || null;
  const args = buildExecArgs({
    prompt: opts.prompt, resume: opts.resume || null, model, permissionMode: opts.permissionMode,
    cwd, addDirs: opts.addDirs || null, json: true, extraArgs: opts.extraArgs || null,
  });
  // stdout MUST be piped so we can write the transcript; stderr piped for errTail.
  const child = spawn(bin(), args, { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (!child.pid) return child;
  const file = ref ? paths.transcriptFor(cwd, ref) : null;
  if (ref) {
    setThreadFor(ref, threadFor(ref), cwd);
    writeSessionRegistry(ref, child.pid, cwd);
    // Record the user turn (for last-prompt / endedMidTurn) — mirrors a Claude user line.
    if (file && opts.prompt != null) {
      appendTranscriptLine(file, { type: 'user', message: { role: 'user', content: String(opts.prompt) }, timestamp: nowIso() });
      appendTranscriptLine(file, { type: 'last-prompt', lastPrompt: String(opts.prompt).slice(0, 4000), timestamp: nowIso() });
    }
  }
  const state = {};
  // Drain stderr ourselves so an unread pipe can never block the child (some callers
  // pass stdio:'ignore' and never read stderr).
  if (child.stderr) child.stderr.on('data', () => {});
  if (child.stdout) {
    readline.createInterface({ input: child.stdout }).on('line', (l) => {
      const s = String(l || '').trim(); if (!s) return;
      let o; try { o = JSON.parse(s); } catch { return; }
      for (const ev of parseCodexEvent(o, state)) {
        if (ev.type === 'init' && state.threadId && ref) setThreadFor(ref, state.threadId, cwd);
        if (ev.type === 'result' && ev.usage) appendUsageLedger(ev.usage);
        if (file) for (const line of normalizedEventToTranscriptLines(ev)) appendTranscriptLine(file, line);
      }
    });
  }
  return child;
}

// ---- The live, server-owned worker (sequence-of-processes emitter) ---------
// Codex is one-turn-per-process, so a "live worker" is a sequence of `codex exec`
// processes under one emitter (WP-12/16). Codex has NO stdin control channel, so
// setModel/setPermissionMode defer to next spawn and emit a `notice`; interrupt is a
// signal. Note: capabilities.liveControlChannel is false, so the app routes Codex
// tasks through the DETACHED path (spawnTaskProcess) — this class is the honest
// fallback for any consumer that still constructs a worker.
class CodexWorker extends EventEmitter {
  constructor({ cwd, dir, model, permissionMode, sessionId, extraArgs }) {
    super();
    this.cwd = cwd || dir || process.cwd();
    this.ref = sessionId || null;              // app session ref
    this.sessionId = sessionId || null;
    this.model = model || null;
    this.permissionMode = permissionMode || 'default';
    this.extraArgs = Array.isArray(extraArgs) ? extraArgs : [];
    this._pendingModel = null; this._pendingMode = null;
    this.exitCode = null; this.exitSignal = null;
    this._stderr = '';
    this.child = null; this.pid = null;        // lazy — set on first send()
    this._state = {};
    this._threadId = this.ref ? threadFor(this.ref) : null;
    this._file = this.ref ? paths.transcriptFor(this.cwd, this.ref) : null;
  }

  _runProcess(prompt, { resume }) {
    const model = this._pendingModel || this.model;
    const mode = this._pendingMode || this.permissionMode;
    this._pendingModel = null; this._pendingMode = null;
    const args = buildExecArgs({ prompt, resume: resume ? this.ref : null, model, permissionMode: mode, cwd: this.cwd, json: true, extraArgs: this.extraArgs });
    const child = spawn(bin(), args, { cwd: this.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child; this.pid = child.pid;
    if (this.ref) writeSessionRegistry(this.ref, child.pid, this.cwd);
    if (this._file && prompt != null) {
      appendTranscriptLine(this._file, { type: 'user', message: { role: 'user', content: String(prompt) }, timestamp: nowIso() });
    }
    child.on('exit', (code, signal) => {
      this.exitCode = (typeof code === 'number' ? code : null);
      this.exitSignal = signal || null;
      this.emit('event', { type: 'exit', code: this.exitCode, signal: this.exitSignal, stderr: this._stderr.slice(-500) });
    });
    child.on('error', (e) => this.emit('event', { type: 'error', kind: 'crash', message: e.message }));
    if (child.stderr) child.stderr.on('data', (d) => { this._stderr = (this._stderr + d).slice(-2000); });
    if (child.stdout) readline.createInterface({ input: child.stdout }).on('line', (l) => this._onLine(l));
    return child;
  }

  _onLine(line) {
    const s = String(line || '').trim(); if (!s) return;
    let o; try { o = JSON.parse(s); } catch { return; }
    for (const ev of parseCodexEvent(o, this._state)) {
      if (ev.type === 'init') {
        if (this._state.threadId) { this._threadId = this._state.threadId; if (this.ref) setThreadFor(this.ref, this._threadId, this.cwd); this.sessionId = this.ref || this._threadId; }
        this.emit('event', { type: 'init', sessionId: this.sessionId, model: ev.model || this.model });
      } else {
        if (ev.type === 'result' && ev.usage) appendUsageLedger(ev.usage);
        if (this._file) for (const tl of normalizedEventToTranscriptLines(ev)) appendTranscriptLine(this._file, tl);
        this.emit('event', ev);
      }
    }
  }

  send(text) {
    const first = !this._threadId && !this.child;
    try { this._runProcess(String(text), { resume: !first }); return true; }
    catch { return false; }
  }
  setModel(model) { this._pendingModel = model || null; this.emit('event', { type: 'notice', message: 'Model change takes effect on the next turn (Codex has no live control channel).' }); return Promise.resolve({ subtype: 'deferred' }); }
  setPermissionMode(mode) { this._pendingMode = mode || null; this.emit('event', { type: 'notice', message: 'Autonomy change takes effect on the next turn (Codex has no live control channel).' }); return Promise.resolve({ subtype: 'deferred' }); }
  setEffort() { this.emit('event', { type: 'notice', message: 'Thinking-budget control is not available on Codex.' }); return Promise.resolve({ subtype: 'deferred' }); }
  interrupt() { try { if (this.pid) process.kill(this.pid, 'SIGTERM'); } catch { /* */ } this.emit('event', { type: 'notice', message: 'Interrupted — the current turn is dropped; resume continues the thread.' }); return Promise.resolve({ subtype: 'interrupted' }); }
  kill() {
    const pid = this.pid; if (!pid) return;
    try { process.kill(pid, 'SIGTERM'); } catch { /* */ }
    setTimeout(() => { try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }, 3000);
  }
}
function spawnWorker(opts) { return new CodexWorker(opts); }

// ---- Auth ------------------------------------------------------------------
// The live `codex login` child. Plain login runs a localhost OAuth callback server that
// MUST stay alive until the founder approves in the browser, so we keep a handle (to avoid
// GC and to kill a stale attempt before starting a new one — the port would otherwise clash).
let _loginChild = null;
const ANSI_RE = /\x1b\[[0-9;]*m/g; // strip terminal color codes before matching
function killLoginChild() {
  const c = _loginChild; _loginChild = null;
  if (!c || !c.pid) return;
  try { process.kill(c.pid, 'SIGTERM'); } catch { /* already gone */ }
  setTimeout(() => { try { process.kill(c.pid, 0); process.kill(c.pid, 'SIGKILL'); } catch { /* gone */ } }, 2000);
}
// Pull the REAL sign-in URL out of `codex login` output. The CLI prints two URLs — the
// local callback server line (http://localhost:1455.) and the real auth URL — so we PREFER
// the auth host and strip trailing punctuation/ANSI. Returns null until a usable URL shows.
function extractLoginUrl(raw) {
  const clean = String(raw || '').replace(ANSI_RE, '');
  const all = clean.match(/https?:\/\/[^\s"'<>]+/g) || [];
  const strip = (u) => u.replace(/[).,\]]+$/, '');
  const pref = all.find((u) => /auth\.openai\.com|chatgpt\.com|openai\.com\/(?:codex\/)?device/i.test(u));
  return pref ? strip(pref) : (all.length ? strip(all[0]) : null);
}
const auth = {
  async statusRaw() {
    try { const { stdout } = await execFileP(bin(), ['login', 'status'], { timeout: 12000 }); return { stdout }; }
    catch (e) { return { stdout: (e && e.stdout) || '', error: e }; }
  },
  // Normalized status the app consumes: { loggedIn, email, plan }.
  async status() {
    let loggedIn = null, email = null, plan = null;
    try {
      const { stdout } = await execFileP(bin(), ['login', 'status'], { timeout: 12000 });
      loggedIn = !/not\s+logged\s+in/i.test(String(stdout || ''));
    } catch (e) {
      const out = String((e && (e.stdout || '')) + (e && (e.stderr || '')));
      // `codex login status` exits non-zero when signed out.
      if (/not\s+logged\s+in|no\s+credentials|please\s+log\s+in/i.test(out)) loggedIn = false;
      else if (e && e.code === 'ENOENT') loggedIn = null; // CLI missing → unknown
      else loggedIn = false;
    }
    // Enrich from ~/.codex/auth.json when present.
    try {
      const j = JSON.parse(fs.readFileSync(AUTH_JSON, 'utf8'));
      email = j.email || (j.tokens && j.tokens.account && j.tokens.account.email) || (j.account && j.account.email) || null;
      plan = j.plan || (j.tokens && j.tokens.plan) || (j.account && j.account.plan) || null;
      if (loggedIn === null && email) loggedIn = true;
    } catch { /* no auth.json */ }
    return { loggedIn, email, plan };
  },
  // ChatGPT sign-in — ONE path: plain `codex login` runs a localhost OAuth callback and
  // prints a clean https://auth.openai.com/... sign-in URL (no code to type). We keep the
  // child ALIVE (it owns the localhost callback that completes the login + writes auth.json
  // with auth_mode=chatgpt) and capture its URL. ALWAYS resolves — never hangs:
  //   { launched:true,  url }            — URL captured, child waiting for the browser callback
  //   { launched:false, reason, error }  — reason ∈ codex-missing | no-url | error
  // The `headless` arg is accepted (legacy callers) but ignored; localhost OAuth is used on
  // desktop where a browser is always present. Robust to output drift: ANSI-stripped, regex
  // URL pick, exit-before-URL detection, and a hard 25s cap (the old silent-hang backstop).
  login() {
    killLoginChild(); // never stack two login servers → port 1455 clash
    let child;
    try {
      child = spawn(bin(), ['login'], { detached: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      const enoent = /ENOENT/i.test((e && e.message) || '');
      return Promise.resolve({ launched: false, reason: enoent ? 'codex-missing' : 'error', error: (e && e.message) || 'spawn failed' });
    }
    _loginChild = child;
    return new Promise((resolve) => {
      let buf = ''; let done = false;
      const finish = (v) => { if (done) return; done = true; clearTimeout(t); resolve(v); };
      const scan = (d) => {
        buf = (buf + String(d)).slice(-8000);
        const url = extractLoginUrl(buf);
        if (url) finish({ launched: true, url });
      };
      if (child.stdout) child.stdout.on('data', scan);
      if (child.stderr) child.stderr.on('data', scan);
      child.on('error', (e) => {
        _loginChild = null;
        const enoent = /ENOENT/i.test((e && e.message) || '');
        finish({ launched: false, reason: enoent ? 'codex-missing' : 'error', error: (e && e.message) || 'login error' });
      });
      child.on('exit', (code) => {
        // Exited before any URL → arg-parse-exit / failure. Report honestly, don't pretend.
        if (!done) {
          _loginChild = null;
          finish({ launched: false, reason: 'no-url', error: 'Codex login exited (' + code + ') before a sign-in link appeared' + (buf ? ': ' + buf.replace(ANSI_RE, '').trim().slice(-200) : '') });
        }
      });
      const t = setTimeout(() => finish({ launched: false, reason: 'no-url', error: 'Timed out waiting for the ChatGPT sign-in link.' }), 25000);
    });
  },
  switchAccount() {
    // Codex: logout then login (same external behavior as Claude's "use a different account").
    try { require('child_process').execFileSync(bin(), ['logout'], { timeout: 12000, stdio: 'ignore' }); } catch { /* */ }
    const child = spawn(bin(), ['login'], { detached: true, stdio: 'ignore' });
    child.on('error', (e) => console.error('codex switch error:', e.message));
    child.unref();
    return { ok: true, started: true };
  },
};

// ---- Usage (local ledger; Codex exposes no quota API) ----------------------
function sumLedger(sinceMs) {
  let inTok = 0, outTok = 0, cacheTok = 0, count = 0;
  try {
    const raw = fs.readFileSync(USAGE_LEDGER_FILE, 'utf8');
    for (const line of raw.split('\n')) {
      const s = line.trim(); if (!s) continue;
      let o; try { o = JSON.parse(s); } catch { continue; }
      if (o.at && o.at >= sinceMs) { inTok += o.inputTokens || 0; outTok += o.outputTokens || 0; cacheTok += o.cacheReadTokens || 0; count++; }
    }
  } catch { /* no ledger yet */ }
  return { inputTokens: inTok, outputTokens: outTok, cacheReadTokens: cacheTok, totalTokens: inTok + outTok + cacheTok, turns: count };
}
async function usage() {
  const now = Date.now();
  const w5 = sumLedger(now - 5 * 60 * 60 * 1000);
  const wWeek = sumLedger(now - 7 * 24 * 60 * 60 * 1000);
  return {
    source: 'local',
    available: true,
    loggedIn: (await auth.status()).loggedIn,
    caption: 'Estimated locally from your sessions — OpenAI does not expose quota to apps.',
    windows: [
      { label: '5-hour (local estimate)', usedPct: null, resetsAt: null, totalTokens: w5.totalTokens, turns: w5.turns },
      { label: 'Weekly (local estimate)', usedPct: null, resetsAt: null, totalTokens: wWeek.totalTokens, turns: wWeek.turns },
    ],
    raw: { fiveHour: w5, weekly: wWeek },
    updatedAt: now,
  };
}

// ---- MCP (internal registry → ~/.codex/config.toml) ------------------------
function readRegistry() { try { return JSON.parse(fs.readFileSync(MCP_REGISTRY_FILE, 'utf8')) || { servers: [] }; } catch { return { servers: [] }; } }
function writeRegistry(reg) { ensureDir(APP_DIR); const tmp = MCP_REGISTRY_FILE + '.tmp'; try { fs.writeFileSync(tmp, JSON.stringify(reg, null, 2)); fs.renameSync(tmp, MCP_REGISTRY_FILE); } catch { /* */ } }
function readConfigToml() { try { return TOML ? TOML.parse(fs.readFileSync(CONFIG_TOML, 'utf8')) : {}; } catch { return {}; } }
function writeConfigToml(obj) {
  if (!TOML) throw new Error('TOML library (@iarna/toml) is required to write ~/.codex/config.toml');
  ensureDir(CODEX_HOME);
  const tmp = CONFIG_TOML + '.tmp';
  fs.writeFileSync(tmp, TOML.stringify(obj));
  fs.renameSync(tmp, CONFIG_TOML);
}
// Rebuild the [mcp_servers.*] table in config.toml from the internal registry (source
// of truth). Preserves every other key in config.toml.
function syncConfigTomlFromRegistry() {
  const reg = readRegistry();
  const cfg = readConfigToml();
  const servers = {};
  for (const s of (reg.servers || [])) {
    if (!s || !s.name) continue;
    if (s.transport === 'http') servers[s.name] = { url: s.url || s.endpoint || '', ...(s.bearerEnv ? { bearer_token_env_var: s.bearerEnv } : {}) };
    else {
      const entry = { command: s.command || '', args: s.args || [] };
      if (s.env && Object.keys(s.env).length) entry.env = s.env;
      servers[s.name] = entry;
    }
    // Enable/Disable (WP-8) — persisted per registry entry, mirrored into config.toml.
    if (s.enabled === false) servers[s.name].enabled = false;
  }
  cfg.mcp_servers = servers;
  writeConfigToml(cfg);
  return servers;
}
// Map a raw `codex mcp list --json` entry → normalized status (research B.10). Exported for
// unit tests (auth_status drift risk, same as the Claude marker parse).
function mapCodexAuthStatus(e) {
  if (!e) return { status: 'unknown', statusRaw: 'registered', reason: '' };
  if (e.enabled === false) return { status: 'disabled', statusRaw: e.disabled_reason || 'disabled', reason: e.disabled_reason || '' };
  const a = String(e.auth_status || '').toLowerCase();
  if (/unauth|needs?.?auth|login.?required|logged.?out|not.?logged.?in/.test(a)) return { status: 'needs-auth', statusRaw: 'needs auth', reason: '' };
  return { status: 'connected', statusRaw: 'enabled', reason: '' }; // configured + enabled ('unsupported'/'unknown' auth = no login needed / not probed)
}
// Extract an OAuth authorization URL from a `codex mcp add --url` / `codex mcp login`
// transcript (OSC-8 hyperlink OR plain text). Prefers a genuine consent URL and skips a
// banner link. Same drift risk as the Claude side (research B.11) → fixture-tested.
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
  const consent = cleaned.find((u) => /(oauth|authorize|\/auth\b|scope=|response_type=|client_id=)/i.test(u));
  if (consent) return consent;
  return cleaned.find((u) => /^https?:\/\//i.test(u)) || null;
}
// Live Codex login/connect flows keyed by connector name (spawned child kept alive
// through the localhost callback). The spawn target stays inside the engine boundary.
const loginFlows = new Map();
function cleanCodexEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) { if (/^CODEX_/.test(k) && k !== 'CODEX_BIN' && k !== 'CODEX_HOME') continue; env[k] = v; }
  if (!env.TERM || env.TERM === 'dumb') env.TERM = 'xterm-256color';
  return env;
}
// Pin/unpin the OAuth localhost callback port (research B.11) so serialized flows never collide.
function setCallbackPort(port) { try { const cfg = readConfigToml(); if (port) cfg.mcp_oauth_callback_port = Number(port); else delete cfg.mcp_oauth_callback_port; writeConfigToml(cfg); } catch { /* */ } }
// Spawn a Codex OAuth child (`mcp add --url` for a new server, or `mcp login` for reauth),
// capture the authorize URL from stdout, and keep the child alive through the callback.
// Returns { mode:'url', authUrl } | { mode:'exited', error } | { mode:'detached' }.
function spawnOAuthChild(name, args, opts) {
  const o = opts || {};
  try { mcp.cancelLogin(name); } catch { /* */ }
  if (o.callbackPort) setCallbackPort(o.callbackPort);
  let child;
  try { child = spawn(bin(), args, { env: cleanCodexEnv(), stdio: ['pipe', 'pipe', 'pipe'] }); }
  catch (e) { return Promise.resolve({ ok: false, error: (e && e.message) || 'could not start sign-in' }); }
  const flow = { child, name, buf: '', authUrl: null, done: false, exitCode: null };
  loginFlows.set(name, flow);
  const onData = (d) => { flow.buf += String(d || ''); if (!flow.authUrl) { const u = extractMcpAuthUrl(flow.buf); if (u) { flow.authUrl = u; if (typeof o.onUrl === 'function') try { o.onUrl(u); } catch { /* */ } } } };
  if (child.stdout) child.stdout.on('data', onData);
  if (child.stderr) child.stderr.on('data', onData);
  child.on('error', (e) => { flow.error = (e && e.message) || 'sign-in process error'; });
  child.on('exit', (code) => { flow.done = true; flow.exitCode = code; if (typeof o.onExit === 'function') try { o.onExit(code, flow.buf); } catch { /* */ } });
  const graceMs = o.graceMs || 12000;
  return new Promise((resolve) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (flow.authUrl) { clearInterval(iv); resolve({ ok: true, authUrl: flow.authUrl, mode: 'url' }); }
      else if (flow.done) { clearInterval(iv); resolve({ ok: flow.exitCode === 0, mode: 'exited', error: flow.error || 'sign-in ended before a link appeared', transcript: flow.buf }); }
      else if (Date.now() - t0 >= graceMs) { clearInterval(iv); resolve({ ok: true, mode: 'detached' }); }
    }, 250);
  });
}

const mcp = {
  // Normalized list the app renders (same shape claude.mcp.list returns). UNION of the
  // internal registry (authoritative for endpoint/transport of office-added servers) and
  // whatever `codex mcp list` actually knows — the CLI adds servers added via `codex mcp
  // add`/config.toml directly, and supplies live enabled/auth status.
  async list() {
    const reg = readRegistry();
    // Parse `codex mcp list --json` → map by name. Registry stays authoritative for
    // endpoint/transport; the CLI only adds extras + supplies status.
    const cli = new Map();
    try {
      const { stdout } = await execFileP(bin(), ['mcp', 'list', '--json'], { timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
      for (const e of (JSON.parse(String(stdout || '').trim() || '[]') || [])) { if (e && e.name) cli.set(e.name, e); }
    } catch (e) { /* CLI missing / not logged in → fall back to registry-only */ }
    // Derive normalized status/endpoint/transport from a CLI JSON entry.
    const cliStatus = mapCodexAuthStatus;
    const cliTransport = (e) => (e && e.transport && e.transport.type === 'stdio') ? 'stdio' : 'http';
    const cliEndpoint = (e) => { const t = (e && e.transport) || {}; return t.type === 'stdio' ? [t.command].concat(t.args || []).filter(Boolean).join(' ') : (t.url || ''); };
    const out = [];
    const seen = new Set();
    // 1) Registry servers first (authoritative endpoint/transport), status from the CLI.
    for (const s of (reg.servers || [])) {
      if (!s || !s.name) continue;
      seen.add(s.name);
      const st = cliStatus(cli.get(s.name));
      out.push({ name: s.name, endpoint: s.transport === 'http' ? (s.url || '') : ([s.command].concat(s.args || []).join(' ')), status: st.status, statusRaw: st.statusRaw, reason: st.reason || '', claudeAi: false, transport: s.transport || 'stdio' });
    }
    // 2) Servers Codex knows but the office registry doesn't — surface them so the panel
    //    isn't missing connectors added straight through the CLI / config.toml.
    for (const [name, e] of cli) {
      if (seen.has(name)) continue;
      const st = cliStatus(e);
      out.push({ name, endpoint: cliEndpoint(e), status: st.status, statusRaw: st.statusRaw, reason: st.reason || '', claudeAi: false, transport: cliTransport(e) });
    }
    return out;
  },
  async add(def) {
    const reg = readRegistry();
    reg.servers = (reg.servers || []).filter((s) => s.name !== def.name);
    const entry = { name: def.name, transport: def.transport || 'stdio' };
    if (entry.transport === 'http') { entry.url = def.endpoint || def.url || ''; if (def.bearerEnv) entry.bearerEnv = def.bearerEnv; }
    else {
      let a = Array.isArray(def.args) ? def.args : String(def.args || '').split(/\s+/).filter(Boolean);
      let cmd = def.endpoint || def.command || '';
      if (!a.length && /\s/.test(cmd)) { const p = cmd.split(/\s+/); cmd = p[0]; a = p.slice(1); }
      entry.command = cmd; entry.args = a;
      const env = {};
      for (const e of (Array.isArray(def.env) ? def.env : [])) { const m = String(e).match(/^([^=\s]+)=(.*)$/); if (m) env[m[1]] = m[2]; }
      if (Object.keys(env).length) entry.env = env;
    }
    reg.servers.push(entry);
    writeRegistry(reg);
    syncConfigTomlFromRegistry();
    return { ok: true, output: 'Added ' + def.name + ' to Codex config.toml' };
  },
  async remove(name) {
    const reg = readRegistry();
    reg.servers = (reg.servers || []).filter((s) => s.name !== name);
    writeRegistry(reg);
    syncConfigTomlFromRegistry();
    return { ok: true, output: 'Removed ' + name };
  },
  authAction(action, name) {
    const act = action === 'logout' ? 'logout' : 'login';
    const child = spawn(bin(), ['mcp', act, name], { detached: true, stdio: 'ignore' });
    child.on('error', (e) => console.error('codex mcp', act, 'error:', e.message));
    child.unref();
    return { ok: true, action: act };
  },
  // Cheap single-server re-check — one entry out of `codex mcp list --json`.
  async get(name) { try { const all = await this.list(); return all.find((s) => s.name === name) || null; } catch { return null; } },
  // NEW connector connect (WP-7): `codex mcp add <name> --url <endpoint>` auto-detects OAuth
  // and prints the authorize URL to stdout (research B.11); we capture it and babysit the
  // child through the localhost callback. On success mirror into our registry so a later
  // config.toml rewrite (enable/disable/remove) preserves it.
  connect(def, opts = {}) {
    const name = def.name;
    const url = def.endpoint || def.url || '';
    if (!url) return Promise.resolve({ ok: false, error: 'a URL is required for a Codex connector' });
    const onExit = (code) => {
      try { setCallbackPort(null); } catch { /* */ }
      if (code === 0) { try { const reg = readRegistry(); reg.servers = (reg.servers || []).filter((s) => s.name !== name); reg.servers.push({ name, transport: 'http', url }); writeRegistry(reg); syncConfigTomlFromRegistry(); } catch { /* */ } }
    };
    return spawnOAuthChild(name, ['mcp', 'add', name, '--url', url], { ...opts, onExit });
  },
  // Reauth an existing Codex connector (WP-8): `codex mcp login <name>` (no --no-browser paste-back
  // exists on Codex — research B.12 — so we rely on the localhost callback + babysitter).
  login(name, opts = {}) {
    const onExit = () => { try { setCallbackPort(null); } catch { /* */ } };
    return spawnOAuthChild(name, ['mcp', 'login', name], { ...opts, onExit });
  },
  // Codex has no paste-back flow (research B.12) — declared for adapter parity.
  pasteRedirect() { return { ok: false, error: 'not supported on OpenAI' }; },
  cancelLogin(name) {
    const flow = loginFlows.get(name);
    if (flow && flow.child && !flow.done) { try { flow.child.kill('SIGTERM'); } catch { /* */ } setTimeout(() => { try { if (!flow.done) flow.child.kill('SIGKILL'); } catch { /* */ } }, 1500); }
    loginFlows.delete(name);
    return { ok: true };
  },
  // Clean disconnect (WP-8): `codex mcp logout` (drop token) — awaitable so the server can
  // sequence logout→remove. remove() then clears the registry + rewrites config.toml.
  async logout(name) {
    try { const { stdout, stderr } = await execFileP(bin(), ['mcp', 'logout', name], { timeout: 20000 }); return { ok: true, output: String(stdout || stderr || '').trim() }; }
    catch (e) { return { ok: false, error: (e && e.message) || 'logout failed' }; }
  },
  // Enable/Disable (WP-8) — near-free via the registry→config.toml rewrite (enabled=false).
  enable(name) { try { const reg = readRegistry(); const s = (reg.servers || []).find((x) => x.name === name); if (s) { delete s.enabled; writeRegistry(reg); } syncConfigTomlFromRegistry(); return { ok: true, supported: true }; } catch (e) { return { ok: false, error: e.message }; } },
  disable(name) { try { const reg = readRegistry(); let s = (reg.servers || []).find((x) => x.name === name); if (!s) { s = { name, transport: 'http' }; reg.servers = (reg.servers || []).concat(s); } s.enabled = false; writeRegistry(reg); syncConfigTomlFromRegistry(); return { ok: true, supported: true }; } catch (e) { return { ok: false, error: e.message }; } },
};

// ---- Roles: AGENTS.md + [profiles.*] (NO experimental_instructions_file) ----
function materializeRoles(dir, agents) {
  if (!dir || !agents || typeof agents !== 'object') return false;
  // WP0.7: Codex parity with the Claude engine — append role-relevant learned
  // preferences (<=100 tok, only records not already in the core profile) to each
  // role body. Lazy-require so this module has no hard dependency on the learning
  // store; any failure is inert.
  let rolePrefs = () => '';
  try { rolePrefs = require('../prefstore').rolePrefsClause; } catch { /* */ }
  // 1) Workspace AGENTS.md — Codex appends it to the system prompt.
  const sections = [];
  for (const [key, def] of Object.entries(agents)) {
    if (!key || !/^[A-Za-z0-9._-]+$/.test(key)) continue;
    const description = (def && def.description) || key;
    let body = (def && def.prompt) || ('You are the ' + key + ' specialist.');
    try { const rp = rolePrefs(key); if (rp) body += rp; } catch { /* */ }
    sections.push('## Role: ' + key + '\n\n' + description + '\n\n' + body + '\n');
  }
  if (!sections.length) return false;
  const md = '# Team Roles\n\n' + sections.join('\n---\n\n');
  try { fs.writeFileSync(path.join(dir, 'AGENTS.md'), md); } catch (e) { console.warn('codex materializeRoles AGENTS.md failed:', e.message); return false; }
  // 2) [profiles.<key>] entries carrying model + permission — best-effort (needs TOML).
  if (TOML) {
    try {
      const cfg = readConfigToml();
      cfg.profiles = cfg.profiles || {};
      for (const [key, def] of Object.entries(agents)) {
        if (!/^[A-Za-z0-9._-]+$/.test(key)) continue;
        cfg.profiles[key] = { model: (def && def.model) || modelMap.worker };
      }
      writeConfigToml(cfg);
    } catch (e) { console.warn('codex profiles write skipped:', e.message); }
  }
  return true;
}

// ---- Skills ----------------------------------------------------------------
function installSkill(name, markdown) {
  const dir = path.join(paths.skillsHome, name);
  ensureDir(dir);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), markdown);
  return path.join(dir, 'SKILL.md');
}

// ---- Founder-read args (read-only sandbox) ---------------------------------
function founderReadArgs() { return permissionModeMap.safe.slice(); }

// ---- URL allowlist: Codex OAuth needs chatgpt.com + auth.openai.com --------
const urlAllowRegex = /^https:\/\/([a-z0-9-]+\.)*(chatgpt\.com|openai\.com)\//i;

// ---- Capability-gated Claude-only features: honest disabled surface --------
const remoteControlDisabledMessage = 'Available with the Claude Code engine only.';
const designDisabledMessage = 'Claude Design connects through the Claude Code engine only.';
async function remoteControlStart() { return { error: 'engine-unsupported', message: remoteControlDisabledMessage }; }
const design = {
  state() { return { authorized: false, at: Date.now(), loginUrl: null, unsupported: true }; },
  async status() { return { authorized: false, at: Date.now(), loginUrl: null, unsupported: true, message: designDisabledMessage }; },
  ensureLoginDir() { const dir = path.join(APP_DIR, 'design-auth'); ensureDir(dir); return dir; },
  expectPath: '/usr/bin/expect',
  expectAvailable() { return false; },
  isBannerUrl() { return false; },
  setLoginUrl() { /* no-op on codex */ },
};

const EFFORT_TOKENS = { low: 4000, medium: 10000, high: 24000, xhigh: 48000, max: 64000 };

module.exports = {
  name: 'codex',
  displayName: 'OpenAI',
  binaryName: 'codex',
  bin,
  version,
  spawn: spawnProc,
  execFile: execFileProc,
  mapCodexAuthStatus,   // exported for unit tests (list --json auth_status mapping)
  extractMcpAuthUrl,    // exported for unit tests (codex mcp add --url URL capture)
  spawnWorker,
  spawnTaskProcess,
  oneShot,
  auth,
  usage,
  mcp,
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
  permissionModeMap,
  mapPermissionMode,
  sandboxArgs,
  sandboxModeValue,
  buildExecArgs,
  parseCodexEvent,
  normalizedEventToTranscriptLines,
  // session-map + ledger + registry helpers (exported for tests + WP-21 switch sync)
  readSessionMap, writeSessionMap, setThreadFor, threadFor, cwdFor,
  readRegistry, writeRegistry, syncConfigTomlFromRegistry, readConfigToml,
  appendUsageLedger, sumLedger,
  remoteControlStart,
  urlAllowRegex,
  design,
  EFFORT_TOKENS,
  APP_DIR,
  capabilities: { remoteControl: false, designSync: false, liveControlChannel: false, providerUsageApi: false, nativeSubagents: false },
};
