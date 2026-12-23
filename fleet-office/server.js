#!/usr/bin/env node
'use strict';

/*
 * FleetView — a live, dynamic virtual office for your Claude Code sessions.
 *
 *  - Every running session is a CUBICLE named after its repo/folder.
 *  - Every agent (the session lead, its Agent sub-agents, AND background
 *    workflow sub-agents) is a PERSON at a desk. Active agents animate; hover
 *    shows what each one is doing right now. It updates as agents spin up/down.
 *  - "New Task" launches a REAL headless Claude session staffed with a team of
 *    specialist roles, in a directory you choose. It appears as a live cubicle.
 *
 * Zero dependencies. Reads/writes only ~/.claude. Run:  node server.js
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const readline = require('readline');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const execFileP = promisify(execFile);
const { FOUNDER_ROLES, classifyTask, inferRoleKey, founderTaskPrompt, PLAIN, AUTO, MANDATE, IMAGE_DEFAULT } = require('./founders');
// Re-append the shared no-silent-fallback MANDATE to a role prompt, idempotently — so a
// founder customization (Skills manager) that replaces instruction/agentPrompt can never
// strip the mandated-source rule. No-op if it's already present (base prompts already carry it).
function withMandate(s) { return (s && s.includes(MANDATE)) ? s : (s + '\n\n' + MANDATE); }
const engineLib = require('./lib/engine');
const { getEngine, installSkillAllEngines, installSkillTreeAllEngines } = engineLib;
const engine = getEngine();               // the ONE active AI engine (claude in Phase 1)
const { APP_DIR, FLEET_DIR } = require('./lib/appdir'); // engine-neutral app-state home (runs one-time migration at load)
const roleLib = require('./lib/roles'); // SINGLE source of the roster merge + authoring (design calls #1/#2)
const antriaVet = require('./lib/antria-vet');     // local skill scanner (spec §4.3)
const skillLedger = require('./lib/skill-ledger');  // add-skill ledger + GitHub fetch-and-pin (spec §4)
const { LiveWorker } = require('./liveworker');
const { planRecovery: planTaskRecovery } = require('./lib/supervisor');
const { writeAgentDefs } = require('./agent-files');
const channelStore = require('./lib/channelstore');
const activityStore = require('./lib/activitystore'); // STAGE 1: structured live-activity event stream (feature-flagged FO_ACTIVITY=1, dormant by default)
// BUILT-IN IMAGE GENERATOR REMOVED: the ChatGPT/Codex image path (lib/imagegen*, bin/fo-imagegen,
// FO_IMAGEGEN_BIN, the codex-install sign-in flow, and the /api/image* endpoints) was ripped out
// because it hung, misrouted follow-up messages, and sometimes silently fell back to Canva. There
// is NO built-in photographic image generator now. The in-code graphics path (inline SVG/CSS/
// charts the model writes itself) stays the default for simple graphics. Image generation itself
// is NOT blanket-blocked: a worker may use a connected tool (Canva/Figma/Webflow/…) when the user
// asks for an image and that tool can produce it — the old engine-level deny was lifted (see
// lib/engine/claude.js withImageGenDeny, now a no-op). See founders.js IMAGE_DEFAULT.
const boardStore = require('./lib/boardstore');
const tailer = require('./lib/tailer');
// Antria self-learning (on-device): passive capture + reconciled preference store +
// batched consolidation. All emits fire-and-forget; injection is a plain file read.
// Overview: docs/ARCHITECTURE.md.
const learnlog = require('./lib/learnlog');
const gate = require('./lib/gate'); // Results Gate — proves a deliverable before it reaches the founder
const prefstore = require('./lib/prefstore');
const distiller = require('./lib/distiller');
try { learnlog.ensureDirs(); } catch { /* */ }
// Per-sid follow-up counter (hot cache seeded from the persisted task record — WP0.2).
// The durable count lives on the task record (survives restart); this Map is a fast
// read/write cache only. Genuine founder follow-ups increment it; system auto-resume
// never does (see relaunchRec).
const followupCounts = new Map();
// Build the learning injection (core profile + topical) for a spawn. Zero LLM. <=550 tok.
// WP0.1: the old BREVITY_PREF_RE text-strip is RETIRED. A learned pref about the agent's
// PROCESS (brevity/compression/effort) must never enter the WORK prompt, but the flagship
// output-scoping rule p_eab1c5c1 ("reserve token-lean approaches for final recaps only")
// MUST survive — the text regex could not tell them apart (it stripped p_eab1c5c1 on the
// word "token-lean"). Filtering now happens at the RECORD level on the stored `about`
// field (prefstore.isProcessPref): process-prefs are excluded from core-profile.md and
// from every clause at their source, so the injected text is already clean here.
// WP0.7: count core and topical bullets SEPARATELY so task_start.injected is accurate.
function learningInjection(taskKind) {
  try {
    const core = prefstore.founderProfileClause();
    const bp = prefstore.budgetPlan(null, taskKind);
    const topical = prefstore.topicalClause(taskKind, bp.topicalCap);
    const countBullets = (s) => (String(s || '').match(/\n- /g) || []).length;
    return {
      text: core + topical,
      hasCore: !!core,
      coreCount: countBullets(core),
      topicalCount: countBullets(topical),
    };
  } catch { return { text: '', hasCore: false, coreCount: 0, topicalCount: 0 }; }
}
// WP0.3: newest mtime across the injected profile files, so a resume can detect a
// consolidation that ran mid-session and refresh the (now-stale) profile clause once.
// user-profile.md is a WP1 file (may not exist yet) — tolerated.
function profileStamp() {
  let m = 0;
  for (const f of [prefstore.PROFILE_FILE, path.join(learnlog.LEARN_DIR, 'user-profile.md')]) {
    try { m = Math.max(m, fs.statSync(f).mtimeMs); } catch { /* absent */ }
  }
  return m;
}

// --- PATH repair for GUI (Dock/Finder) launch -------------------------------
// macOS apps launched from the Dock/Finder do NOT inherit the login-shell PATH;
// they get only /usr/bin:/bin:/usr/sbin:/sbin. Every child we spawn (`claude`,
// `vercel`, `open`, `claude mcp`) is looked up on PATH, so on a GUI launch they
// fail with ENOENT and the founder sees "the office isn't fully set up on this
// computer yet". (Launching from a terminal works only because the terminal
// already exported the full PATH.) Repair process.env.PATH ONCE, up front, by
// merging the login shell's real PATH with the usual install dirs — so every
// spawn below finds its binary no matter how the app was started. Terminal
// launches are unaffected (their PATH is already complete; we only add).
(function repairPathForGuiLaunch() {
  try {
    const home = process.env.HOME || os.homedir();
    const dirs = [];
    // 1) Ask the login shell for its real PATH. Covers nvm/asdf/volta/bun and
    //    any custom setup we can't hardcode (e.g. `vercel` under an nvm dir).
    try {
      const shell = process.env.SHELL || '/bin/zsh';
      const out = require('child_process').execFileSync(
        shell, ['-ilc', 'echo -n "$PATH"'],
        { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      if (out && out.trim()) dirs.push(...out.trim().split(':'));
    } catch { /* shell probe failed — the static dirs below still cover us */ }
    // 2) Always include the common install locations as a safety net.
    const statics = [
      '/opt/homebrew/bin', '/opt/homebrew/sbin',
      '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin',
      path.join(home, '.local', 'bin'),
      path.join(home, '.npm-global', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, '.deno', 'bin'),
      path.join(home, '.volta', 'bin'),
    ];
    dirs.push(...statics, ...(process.env.PATH || '').split(':'));
    // Dedup, drop empties, preserve first-seen order.
    const seen = new Set();
    process.env.PATH = dirs.filter((d) => d && !seen.has(d) && seen.add(d)).join(':');
  } catch { /* never let PATH repair crash server startup */ }
})();

// --- Managed Vercel CLI: auto-install on boot so deploy is zero-setup -----------
// Vercel is Antria's sole deploy path and is BUNDLED: on boot we ensure a managed Vercel
// CLI exists in ~/.claude/local/office-vercel, installing it in the BACKGROUND if absent
// (idempotent — guarded by a marker and by an existence check, so repeat boots never
// reinstall). Install is via `bun add vercel` because our users have NO npm/node. All
// Vercel EXECUTION (detection, whoami/login, deploy) runs the CLI's JS entry (vc.js)
// THROUGH bun via vercelLauncher()/VERCEL_BIN — never the `#!/usr/bin/env node` shebang,
// which would fail on a node-less machine. On success we wire a bun-backed VERCEL_BIN
// (ensureVercelBunWrapper) so inheriting deploy workers resolve the CLI through bun too.
(function ensureManagedVercelCli() {
  if (process.env.FO_SKIP_TOOL_SEED === '1') return; // tests and offline runs: never download tools
  const cp = require('child_process');
  const managedDir = path.join(engine.paths.homeDir, 'local', 'office-vercel');
  const managedEntry = path.join(managedDir, 'node_modules', 'vercel', 'dist', 'vc.js');
  const marker = path.join(engine.paths.homeDir, '.nimish-office-vercel.json');
  const probeBin = (nm) => { try { const r = cp.spawnSync(process.platform === 'win32' ? 'where' : 'command', process.platform === 'win32' ? [nm] : ['-v', nm], { encoding: 'utf8', timeout: 4000, shell: process.platform !== 'win32' }); return r && r.status === 0 ? String(r.stdout || '').trim().split('\n')[0].trim() : ''; } catch { return ''; } };
  try {
    // Already installed (the runnable JS entry exists) → just wire the bun-backed VERCEL_BIN
    // and stop. No reinstall, ever.
    if (fs.existsSync(managedEntry)) { try { ensureVercelBunWrapper(); } catch { /* */ } return; }
    // A real `vercel` already on PATH (user had one) → nothing to provision.
    try {
      const probe = process.platform === 'win32'
        ? cp.spawnSync('where', ['vercel'], { encoding: 'utf8', timeout: 4000 })
        : cp.spawnSync('command', ['-v', 'vercel'], { encoding: 'utf8', timeout: 4000, shell: true });
      if (probe && probe.status === 0 && String(probe.stdout || '').trim()) return;
    } catch { /* fall through to seed */ }
    // Idempotent background seed: install `vercel` into the user-writable managed dir with bun
    // (the only tool our users reliably have), falling back to npm only if bun is absent. bun
    // installs into the cwd's node_modules, so cwd=managedDir (a minimal package.json keeps it happy).
    const bunBin = probeBin('bun');
    fs.mkdirSync(managedDir, { recursive: true });
    let child, via;
    if (bunBin) {
      try { const pj = path.join(managedDir, 'package.json'); if (!fs.existsSync(pj)) fs.writeFileSync(pj, JSON.stringify({ name: 'office-vercel', private: true })); } catch { /* */ }
      via = 'bun';
      child = cp.spawn(bunBin, ['add', 'vercel'], { cwd: managedDir, env: process.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } else {
      via = 'npm';
      const npmName = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      child = cp.spawn(npmName, ['install', 'vercel', '--prefix', managedDir, '--no-audit', '--no-fund', '--loglevel', 'error'],
        { env: process.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], shell: process.platform === 'win32' });
    }
    child.on('error', (e) => console.warn(`[seed-vercel] background install skipped (the "Install and Connect" card still works): ${e && e.message}`));
    child.on('exit', (code) => {
      if (code === 0 && fs.existsSync(managedEntry)) {
        try { ensureVercelBunWrapper(); } catch { /* */ } // export a bun-backed VERCEL_BIN (no node shebang)
        try { fs.writeFileSync(marker, JSON.stringify({ at: Date.now(), via })); } catch { /* */ }
        try { vercelState.at = 0; } catch { /* */ } // force a fresh detection → card flips to "Connect"
        console.log('[seed-vercel] managed Vercel CLI ready (runs via bun) — deploy needs only login.');
      } else if (code !== 0) {
        console.warn(`[seed-vercel] ${via} exited ${code} (app still runs; the "Install and Connect" card still works).`);
      }
    });
  } catch (e) { console.warn(`[seed-vercel] non-fatal: ${e && e.message}`); }
})();

// Live cabins (the "Live chat" switch): a server-owned stream-json worker per
// sessionId, so it can be chatted with / handed work WHILE it runs (no respawn).
// Opt-in only — regular cabins stay on the detached fire-and-forget path.
const livePool = new Map(); // sessionId -> LiveWorker
// Sessions mid-resume: a `claude --resume` has been spawned but its new pid isn't yet
// persisted (and won't show in the 3s ps snapshot for a moment). Both dispatchQueues
// and channelSend gate on sessionIsLive() then spawn, so without this claim two nearly
// simultaneous sends could fork the SAME session into two live `--resume` processes
// (a forked transcript). sessionIsLive() treats a claimed session as live, so the
// second caller queues instead of double-spawning.
const resuming = new Set(); // sessionId currently being resumed

// Push channel (GET /api/events, SSE): tells clients "something changed, go
// refetch /api/office" instead of making them wait for the next poll tick.
// Payload is intentionally a thin signal, not a state diff (out of scope).
const sseClients = new Set(); // open res objects
// Coalesced push: collapse a burst of change-signals into at most one flush per
// 250ms so a chatty live worker (many stream-json lines/sec) can't storm clients
// into refetching the whole office per token. Keyed by type+sessionId so the last
// state for each source wins within a window.
const pendingBroadcasts = new Map();
let broadcastFlushTimer = null;
function broadcast(type, extra) {
  const key = type + ':' + ((extra && extra.sessionId) || '');
  pendingBroadcasts.set(key, { type, ...extra });
  if (broadcastFlushTimer) return;
  broadcastFlushTimer = setTimeout(() => {
    broadcastFlushTimer = null;
    if (!sseClients.size) { pendingBroadcasts.clear(); return; }
    const batch = [...pendingBroadcasts.values()];
    pendingBroadcasts.clear();
    let out = '';
    for (const ev of batch) {
      const data = JSON.stringify({ ...ev, t: Date.now() });
      out += 'event: ' + ev.type + '\ndata: ' + data + '\n\n';
    }
    for (const res of sseClients) { try { res.write(out); } catch { sseClients.delete(res); } }
  }, 250);
}

// Inject server-side helpers into the ChannelStore + tailer (they never require()
// this file — that would be a cycle). Every name passed here is a hoisted `function`
// declaration, so it's already bound even though defined lower in the file.
// Resolve a specialist's persistent display identity from its spawn id + role, so a
// channel message can be attributed to "🎨 Mark (Designer)". Seeded by the SAME id the
// floor chips use (the Agent tool_use id), so the name matches the person on the floor.
function resolvePerson(seedId, roleKey) {
  // Identity from the merged roster first (friendly name incl. user renames + real title);
  // pickName is only a last resort when the role truly has no defined name.
  const p = personaForKey(roleKey);
  const name = p.name || pickName('agent:' + seedId, new Set());
  return { roleKey: roleKey || null, role: p.role, name, initials: initialsFor(name), icon: p.icon };
}
// ---- Ask-mode ("💬 just chatting") reply de-dup -----------------------------
// A read-only ask reply is captured from the child's stdout and appended to the
// channel by channelAsk itself (so it carries the `ask` styling). If that same
// child ALSO wrote the reply into the transcript, the tailer would append a second
// (un-styled) copy — so channelAsk registers the reply text here and the tailer
// skips a matching lead message once. TTL-bounded so a stale entry can't linger.
const askEchoSuppress = new Map(); // sid -> [{ t, exp }]
// Sessions with a read-only ask reply IN FLIGHT: the transcript tailer can flush the
// worker's assistant line BEFORE we register its text (noteAskEcho runs only after the
// process returns), so a pure text match races and the reply leaks in twice — once un-
// muted. Suppressing ALL assistant echoes for the sid while an ask is running closes the
// "during" race; the text window (below) closes the trailing-poll "after" race. Cleared
// the instant we post our own muted copy, so a later DO/escalation reply is never hidden.
const askInFlight = new Set();
const normAsk = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 160);
function noteAskEcho(sid, text) {
  const t = normAsk(text); if (!t) return;
  const arr = askEchoSuppress.get(sid) || [];
  arr.push({ t, exp: Date.now() + 120000 });
  askEchoSuppress.set(sid, arr);
}
function suppressAskEcho(sid, text) {
  if (askInFlight.has(sid)) return true;
  const arr = askEchoSuppress.get(sid); if (!arr) return false;
  const now = Date.now(), n = normAsk(text); const keep = []; let hit = false;
  for (const e of arr) {
    if (e.exp < now) continue;
    if (!hit && e.t && n && (e.t === n || n.startsWith(e.t) || e.t.startsWith(n))) { hit = true; continue; }
    keep.push(e);
  }
  if (keep.length) askEchoSuppress.set(sid, keep); else askEchoSuppress.delete(sid);
  return hit;
}
// Sessions whose most recent founder turn was an ask ("just chatting") — so the very
// next DO message posts a visible "Handing this to the team →" hand-off line.
const askThreadOpen = new Set();

channelStore.init({ broadcast, extractAsk, extractBlocked, isInformationalAsk, unwrapFounderMessage, extractAttachClause, fileKind, transcriptPathFor, resolvePerson, officeInternalDirs: [__dirname, engine.paths.homeDir], activeEngine: () => engine.name,
  // STAGE 4: the store parses worker @@STEP@@ / tool-synth steps inside lineToChannelMsgs and funnels
  // them here. We stamp the sid's active taskId and hand to recordActivity (self-guarded, flag-gated,
  // fire-and-forget). A SIDE EFFECT only — never changes the message array the store returns.
  onActivity: (sid, ev) => recordActivity(sid, () => Object.assign({ taskId: activeTaskId(sid) }, ev)) });
tailer.init({ store: channelStore, transcriptPathFor, resolvePerson, suppressAssistant: suppressAskEcho, onTeamJoin: (sid, roleKey, who, agentId) => { logSpecialistJoin(sid, roleKey, who, agentId).catch(() => {}); },
  // Team Work box: the tailer is the single writer of worker messages → it stamps the active taskId
  // on each (so the box can claim/anchor it) and mirrors substantive progress prose into the activity
  // stream (recordWorkerUpdate). Both are inert noise-wise when FO_ACTIVITY is off (recordActivity
  // no-ops; a stamped taskId with no box suppresses nothing → today's exact chat render).
  activeTaskId: (sid) => activeTaskId(sid), onWorkerMsg: (sid, m) => recordWorkerUpdate(sid, m),
  // A specialist's sub-transcript went quiet → mark its Team Work lane ✓ DONE (lead keeps working).
  onSpecialistDone: (sid, roleKey, who) => recordActivity(sid, () => ({ taskId: activeTaskId(sid), role: roleKey || 'lead', who: who || null, type: 'role-done', label: '' })) });
// STAGE 1: wire the (dormant) activity stream so a later stage can push SSE without a refactor.
// broadcast only — no recording happens unless FO_ACTIVITY=1 (activityStore.record self-guards).
activityStore.init({ broadcast });
// STAGE 1 plumbing: the ONLY place the live pipeline records a structured activity event.
// Self-guarded (no-op unless FO_ACTIVITY=1) so this is inert in production today; later stages
// call it from the tailer / gate / fan-out sites. Kept here as one funnel so recording never
// gets scattered. Fire-and-forget; never throws into a caller's path.
function recordActivity(sessionId, evOrThunk) {
  // HARDENING (reviewer finding #1 — "zero disk I/O when off"): short-circuit on the flag BEFORE
  // building any payload, so when FO_ACTIVITY is off NOTHING runs — not even activeTaskId() →
  // loadTasks() → fs.readFileSync. Call-sites pass a THUNK that builds the (possibly disk-touching)
  // payload only once we know the stream is enabled. A plain object is still accepted for the
  // in-memory-only sites. Pure mappers may return null → record nothing.
  if (!activityStore.isEnabled()) return;
  let ev; try { ev = (typeof evOrThunk === 'function') ? evOrThunk() : evOrThunk; } catch { return; }
  if (!ev) return;
  try { activityStore.record(sessionId, ev).catch(() => {}); } catch { /* */ }
}
// STAGE 2 pure helpers for faithful activity mapping (defined once; called fire-and-forget).
// leadWho = the team-lead identity, VERBATIM from the merged roster (honors user renames); never
// invents a name. activeTaskId = the sid's current task id (for grouping join events under a turn).
// finishActivityEvent = maps an ALREADY-DECIDED announceDelivery card kind to an activity type,
// returning null when there is nothing to record (chat aside) — adds NO decision logic.
function leadWho() {
  try { const p = personaForKey('lead'); return { name: p.name || null, role: p.role || 'Team lead', icon: p.icon || '🧭', initials: p.name ? initialsFor(p.name) : null }; }
  catch { return null; }
}
function activeTaskId(sessionId) {
  try { const recs = loadTasks().filter((t) => t.sessionId === sessionId); const r = recs[recs.length - 1]; return r ? r.id : null; }
  catch { return null; }
}
function finishActivityEvent(kind) {
  if (kind === 'handback' || kind === 'done-files' || kind === 'done-note') return 'role-done';
  if (kind === 'open-yield') return 'step';
  return null; // aside / husk — nothing to show
}
// THE Team-Work-box content funnel: mirror a substantive worker progress message (the lead's own
// working prose + each specialist's recap — the SAME scrubbed text that would otherwise be a chat
// bubble) into the activity stream so the box carries the team's REAL words, grouped by role —
// never a thin "picked this up" stub. The matching chat bubble is suppressed client-side (it now
// lives in the box). Self-guarded + flag-gated via recordActivity (no-op unless FO_ACTIVITY=1) and
// fire-and-forget — it must NEVER throw into the live message path or touch the Done-card decision.
//   role:  a specialist recap → the specialist's roleKey lane (honours renames via its carried `who`);
//          the lead's own prose → the 'lead' lane. who: carried VERBATIM, never synthesized.
//   label: the real update text (rendered raw in the lane). type 'step' so groupByRole buckets it.
function recordWorkerUpdate(sessionId, m) {
  try {
    if (!m || m.from === 'founder') return;
    if (m.kind !== 'update' && m.kind !== 'heartbeat') return; // only substantive progress prose
    const text = String(m.text || '').trim();
    if (!text) return;
    const sub = !!(m.meta && m.meta.subagent);
    const who = (m.meta && m.meta.who) || (sub ? null : leadWho());
    const role = sub ? ((who && (who.roleKey || who.role)) || 'lead') : 'lead';
    recordActivity(sessionId, () => ({
      taskId: activeTaskId(sessionId), role: role, who: who, type: 'step',
      label: text, status: null, meta: { source: 'chat-mirror', kind: m.kind },
    }));
  } catch { /* fire-and-forget — never disturb the live message path */ }
}

const HOME = os.homedir();
// Engine (Claude/Codex) home + session registry paths come from the engine layer.
// These are ENGINE paths (the engine's own state), distinct from FLEET_DIR (the app's
// own state), which now lives at an engine-neutral home via lib/appdir.js.
const SESSIONS_DIR = engine.paths.sessionsDir;
const PROJECTS_DIR = engine.paths.projectsDir;
const TASKS_DIR = engine.paths.tasksDir;
// FLEET_DIR is imported from lib/appdir (engine-neutral ~/.founders-office/fleetview).
const TASKS_FILE = path.join(FLEET_DIR, 'tasks.json');
const NAMES_FILE = path.join(FLEET_DIR, 'names.json'); // sessionId -> auto/derived cubicle name
const FOUNDER_NAMES_FILE = path.join(FLEET_DIR, 'founder-names.json'); // sessionId -> founder-set name; ALWAYS wins, never auto-touched
const DISMISSED_FILE = path.join(FLEET_DIR, 'dismissed.json'); // sessionId -> dismissedAt (hidden cabins)
const OFFICE_CONFIG_FILE = path.join(FLEET_DIR, 'office.json'); // app-managed config (models, budgets, prices, MCP allowlist)
const QUEUE_FILE = path.join(FLEET_DIR, 'queue.json'); // sessionId -> [ queued task ]
const SCHEDULES_FILE = path.join(FLEET_DIR, 'schedules.json'); // recurring tasks
const MYDAY_FILE = path.join(FLEET_DIR, 'myday.json'); // founder's personal daily planner { items, archive, day }
const DESK_FILE = path.join(FLEET_DIR, 'desk.json'); // desk identity: { deskId, founderName, createdAt }
const DESK_NOTES_DIR = path.join(FLEET_DIR, 'desk-notes'); // ephemeral per-desk milestone logbooks (<deskId>.md). User home, NOT the app bundle: the /Applications bundle is read-only + wiped on update, so writing there EACCES'd (swallowed) and logs never persisted.
const FOUNDER_CABIN = 'founder'; // reserved channel id for the founder's own open space (like OFFICE_LEDGER = 'office')
// Drafts an agent saves for review. NOT under ~/.claude (that dir is protected —
// agents can't write there even in acceptEdits); use a normal temp dir.
const REVIEW_DIR = path.join(os.tmpdir(), 'nimish-office-reviews');
const PUBLIC_DIR = path.join(__dirname, 'public');
// Founder-agent instructions reference these skill playbooks; give launched
// sessions read access so specialists can actually open them.
const REFERENCES_DIR = path.join(path.dirname(__dirname), 'references');
// The office's OWN source tree — a New Task must never DEFAULT here (a vague ask in
// bypass mode could scribble over the product itself). Still choosable explicitly.
const OFFICE_REPO_DIR = path.dirname(__dirname);
// A safe, founder-friendly default working folder, created lazily on first launch.
const DEFAULT_WORK_DIR = path.join(HOME, 'Documents', 'Office Work');
const PORT = Number(process.env.PORT) || 4517;
const HOST_ADDR = '127.0.0.1'; // localhost-only: this server can launch processes
// Identity of THIS running server. `srcMtime` lets /api/health report `stale:true`
// when server.js on disk was edited after boot — the recurring "I edited the code
// but forgot to restart" trap that has burned smoke tests in this repo.
const BOOT = { pid: process.pid, bootedAt: Date.now(), srcMtime: (() => { try { return fs.statSync(__filename).mtimeMs; } catch { return 0; } })() };
// App version shown in the shell header. AUTHORITATIVE source is the real running
// Electron app version (desktop/package.json), which desktop/main.js passes in as
// ANTRIA_APP_VERSION when it spawns this server. That's what electron-builder actually
// ships, so the header can never drift from the installed app. Fallback (dev/bun, or
// running outside Electron) is this package's own package.json version — kept in sync
// with the release so even the fallback path is correct. Empty string only if both miss.
const APP_VERSION = (process.env.ANTRIA_APP_VERSION || '').trim()
  || (() => { try { return require('./package.json').version || ''; } catch { return ''; } })();

const MAX_TRANSCRIPT_CACHE = 300;
const MAX_AGENT_CACHE = 600;
const MAX_DONE_PER_CUBICLE = 4;      // recently-finished sub-agents kept on screen
const INDEX_TTL_MS = 3000;
const DONE_TASK_GRACE_MS = 30 * 60 * 1000; // keep a finished launched cubicle this long
const FINISH_CONFIRM_MS = 6 * 1000;        // a worker must read "dead" for this long (≥2 polls) before we
                                           // call it finished — filters a transient pid blip (spawn/resume/
                                           // restart race) that used to fire a premature/false "Done" card.
// A worker whose process ended on an in-progress @@STATUS@@ heartbeat (it kicked off a
// long/background job — a build, notarization, upload, deploy — then yielded) is NOT done:
// the deliverable is still cooking in a detached child the server can't see. We HOLD such a
// task as on-it (never "Done") and keep watching. If it never reports a real completion within
// this window, we surface it as needs-attention (Try again) — never a false "Done".
const WATCH_MAX_MS = 30 * 60 * 1000;

/* ----------------------------------------------------------------------------
 * Role registry — the specialist roles an office cubicle can staff. Unlimited
 * "employees" per role: names are drawn from a shared roster on demand.
 * ------------------------------------------------------------------------- */
// The founder-office specialist registry (see founders.js).
// ROLE_REGISTRY = the hardcoded defaults (FOUNDER_ROLES) with the founder's own
// per-role customizations layered on top. Overrides live in .role-overrides.json
// (per role: instruction text + skills add/remove). The object IDENTITY is kept
// stable — reloadRoles() mutates in place — so every consumer (agent builders,
// ROLE_MAP, /api/office) sees edits live on the NEXT task without a restart. A
// running worker keeps the prompt it spawned with; edits apply to new tasks.
const SKILLS_HOME = engine.paths.skillsHome;
// Role→skill mappings + per-role persona edits. TWO layers:
//  - BUNDLED_ROLE_OVERRIDES_FILE: ships inside the app bundle (Contents/Resources/
//    fleet-office). READ-ONLY DEFAULTS. The bundle is code-signed + fully replaced on
//    every auto-update, so it must NEVER be written to (EACCES) and never hold user data.
//  - ROLE_OVERRIDES_FILE: engine-neutral user home (~/.founders-office/fleetview). The
//    ONLY place we WRITE. Survives app updates, same base as all other app state.
// On read we merge bundle-default under the user overlay (user wins / extends). On write
// we ALWAYS target the user file only. See migrateRoleOverrides() for the one-time copy
// of any legacy bundle-written overrides into the user home.
const BUNDLED_ROLE_OVERRIDES_FILE = path.join(__dirname, '.role-overrides.json');
const ROLE_OVERRIDES_FILE = path.join(FLEET_DIR, 'role-overrides.json');
function readOverridesFile(fp) {
  try { const o = JSON.parse(fs.readFileSync(fp, 'utf8')); return (o && typeof o === 'object') ? o : {}; }
  catch { return {}; }
}
// One-time: if an old build wrote overrides INTO the bundle (or a bundle ships defaults)
// and the user home has none yet, copy them across so nothing is lost. Runs at load,
// idempotent (only fires when the user file is absent). Never writes the bundle.
function migrateRoleOverrides() {
  try {
    if (fs.existsSync(ROLE_OVERRIDES_FILE)) return;         // user file already exists → done
    if (!fs.existsSync(BUNDLED_ROLE_OVERRIDES_FILE)) return; // no legacy/default to migrate
    const legacy = readOverridesFile(BUNDLED_ROLE_OVERRIDES_FILE);
    if (!Object.keys(legacy).length) return;
    fs.mkdirSync(FLEET_DIR, { recursive: true });
    fs.writeFileSync(ROLE_OVERRIDES_FILE, JSON.stringify(legacy, null, 2));
    console.log('[roles] migrated role-overrides from bundle -> ' + ROLE_OVERRIDES_FILE);
  } catch (e) { console.error('migrateRoleOverrides failed:', e.message); }
}
migrateRoleOverrides();
// THE MERGE IS NOW A SINGLE IMPLEMENTATION (lib/roles.js). server.js used to carry its
// own byte-identical copy of loadRoleOverrides/mergeRole/customRoleBase/the merge loop —
// a drift hazard (the inline copy lacked tombstone support, which lib/roles.js has). Per
// SEPARATION-NOTES §4 (design call #2) the runtime now DELEGATES to lib/roles.js so the
// build-time generators and the running server can never disagree. These thin wrappers
// keep the existing call sites (saveRoleOverride/resetRoleOverride/addRole) intact.
function loadRoleOverrides() { return roleLib.loadRoleOverrides(); }
// Write = user home ONLY. Never the app bundle (read-only / wiped on update).
function saveRoleOverrides(ov) {
  fs.mkdirSync(FLEET_DIR, { recursive: true });
  fs.writeFileSync(ROLE_OVERRIDES_FILE, JSON.stringify(ov, null, 2));
}
const { mergeRole, customRoleBase } = roleLib;  // kept exported for any downstream caller
const ROLE_REGISTRY = {};
function reloadRoles() {
  // loadMergedRoles() = bundled ⊕ user sidecar (user-wins), tombstones honored, custom
  // members promoted. Object IDENTITY of ROLE_REGISTRY is preserved (mutate in place) so
  // every consumer (agent builders, ROLE_MAP, /api/office) sees edits live on the NEXT task.
  const next = roleLib.loadMergedRoles();
  for (const k of Object.keys(ROLE_REGISTRY)) delete ROLE_REGISTRY[k];
  Object.assign(ROLE_REGISTRY, next);
}
reloadRoles();
// Mirror generate-agents.js for ONE role, into the USER agents home (~/.claude/agents) —
// NEVER the app bundle (design call #1). Keeps the persistent global agent def in step
// with an authored/edited role; per-task cwd agents are still materialized at launch.
function writeRoleAgent(key, reg) {
  try { if (reg) roleLib.writeUserAgentDef(key, reg); }
  catch (e) { console.error('writeRoleAgent failed:', e.message); }
}
// Remove a role's generated user-area artifacts. ALWAYS drop the agent def. Drop the
// per-role /<key> skill ONLY for a custom removal (the skill was auto-created by us) — never
// for a bundled tombstone, whose /<key> skill reverts to the shipped default on un-hide.
function removeRoleArtifacts(key, opts = {}) {
  try { roleLib.removeUserAgentDef(key); } catch { /* */ }
  if (opts.removeSkill && roleLib.ROLE_KEY_RE.test(String(key))) {
    for (const home of engineLib.skillsHomes()) {
      try { fs.rmSync(path.join(home, key), { recursive: true, force: true }); } catch { /* */ }
    }
  }
}
// Write the invocable role-skill (~/.claude/skills/<key>/SKILL.md) so an edited
// role's /<key> skill matches the override — mirrors generate-skills.js for one role.
function writeRoleSkill(key, reg) {
  try {
    const skills = (reg.skills || []).join(', ');
    const description = `${reg.role} — ${reg.blurb} Founders Office staff role; draws on ${skills}. `
      + `Use when acting as the ${reg.role} for a non-technical founder (reports in plain, jargon-free language).`;
    const body = `# ${reg.role}\n\n${reg.instruction}\n\n## Skills you draw on\n`
      + (reg.skills || []).map((s) => `- ${s}`).join('\n') + '\n';
    const md = `---\nname: ${key}\ndescription: ${description.replace(/\s+/g, ' ').trim()}\n---\n\n${body}`;
    // Dual-write to every engine's skills home so a switch never needs a reinstall.
    installSkillAllEngines(key, md);
  } catch (e) { console.error('writeRoleSkill failed:', e.message); }
}
// List installed skills (dirs under ~/.claude/skills that hold a SKILL.md) — feeds
// the customize-role checkbox list so the founder picks from what's actually there.
function listInstalledSkills() {
  try {
    return fs.readdirSync(SKILLS_HOME, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(SKILLS_HOME, d.name, 'SKILL.md')))
      .map((d) => d.name).sort();
  } catch { return []; }
}
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i;
// Parse a SKILL.md's frontmatter → { nm, desc, hasDesc }. Shared by install/list/get.
function parseSkillMeta(md) {
  const m = String(md || '').match(/^---\s*[\r\n]([\s\S]*?)[\r\n]---/);
  const fm = m ? m[1] : '';
  const nm = (fm.match(/^\s*name\s*:\s*(.+?)\s*$/m) || [])[1];
  const desc = (fm.match(/^\s*description\s*:\s*(.+?)\s*$/m) || [])[1];
  const strip = (s) => s && s.replace(/^["']|["']$/g, '').trim();
  return { nm: strip(nm), desc: strip(desc) || '', hasDesc: !!(desc && desc.trim()) };
}
// Wrap plain text (no valid frontmatter) into a minimal, valid SKILL.md so a founder can
// paste raw notes + a name and still get an installable skill. Derives the description
// from any existing frontmatter desc, else the first meaningful body line.
function ensureSkillFrontmatter(md, finalName) {
  const meta = parseSkillMeta(md);
  if (meta.nm && meta.hasDesc) return md; // already a real skill — leave it untouched
  const fmMatch = String(md).match(/^---\s*[\r\n][\s\S]*?[\r\n]---\s*[\r\n]?/);
  const body = (fmMatch ? String(md).slice(fmMatch[0].length) : String(md)).trim();
  const firstLine = (body.match(/[^\r\n#>*-][^\r\n]*/) || [])[0];
  const desc = (meta.desc || (firstLine ? firstLine.trim() : '') || (finalName + ' — a custom skill.')).slice(0, 240);
  return `---\nname: ${finalName}\ndescription: ${desc}\n---\n\n${body || ('# ' + finalName)}\n`;
}
// ---- Package-aware skill fetch/extract helpers -----------------------------
// A Claude skill is usually a FOLDER: SKILL.md + references/ + assets/ + scripts/.
// Everything below resolves a source to a real DIRECTORY holding SKILL.md at its root
// so the whole tree gets installed — not just the SKILL.md text. Each returns
// { dir, base, tmp } where `dir` holds SKILL.md and `tmp` (if set) must be rm'd after.
const CP = require('child_process');
// fetch with a hard timeout so a slow/hanging host never wedges the install.
async function fetchTimeout(u, ms = 30000) {
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(u, { signal: ctrl.signal, redirect: 'follow', headers: { 'user-agent': 'founders-office' } }); }
  catch (e) { if (e && e.name === 'AbortError') throw new Error('That link took too long to respond — try again.'); throw new Error('Could not reach that link.'); }
  finally { clearTimeout(t); }
}
// Find the shallowest SKILL.md under `root` (optionally rooted at a subpath) → its folder.
function findSkillDir(root) {
  let found = null, foundDepth = Infinity;
  const walk = (d, depth) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name === '.git') continue;
    const fp = path.join(d, e.name);
    if (e.isDirectory()) walk(fp, depth + 1);
    else if (e.name === 'SKILL.md' && depth < foundDepth) { found = path.dirname(fp); foundDepth = depth; } } };
  try { walk(root, 0); } catch { /* */ }
  return found;
}
// The single top-level directory a GitHub tarball extracts into ("{repo}-{branch}").
function soleChildDir(dir) {
  const kids = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  return kids.length === 1 ? path.join(dir, kids[0].name) : dir;
}
// Extract a .zip/.skill buffer → { dir, base, tmp }. Keeps the FULL folder structure.
function extractZipDir(buf) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-zip-'));
  const zp = path.join(tmp, 'pkg.zip'); fs.writeFileSync(zp, buf);
  // bsdtar (the stock `tar` on Windows 10+ and macOS) reads .zip — so upload works cross-platform,
  // no separate `unzip` binary needed. Fall back to `unzip` for GNU-tar hosts (Linux) that can't.
  const out = path.join(tmp, 'x'); fs.mkdirSync(out, { recursive: true });
  let ok = false;
  try { CP.execFileSync('tar', ['-xf', zp, '-C', out], { timeout: 20000, stdio: 'ignore' }); ok = true; } catch { /* */ }
  if (!ok) { try { CP.execFileSync('unzip', ['-o', '-q', zp, '-d', out], { timeout: 20000, stdio: 'ignore' }); ok = true; } catch { /* */ } }
  if (!ok) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ } throw new Error('Could not open that .skill/.zip file.'); }
  try { fs.rmSync(zp, { force: true }); } catch { /* */ }
  const dir = findSkillDir(out);
  if (!dir) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ } throw new Error('No SKILL.md was found inside that file.'); }
  return { dir, base: path.basename(dir), tmp };
}
// Download + extract a GitHub codeload tar.gz → { dir, base, tmp }. `subpath` (optional)
// scopes the search to one folder inside the repo. This avoids per-file API rate limits.
async function extractGithubTarball(owner, repo, branch, subpath) {
  const url = 'https://codeload.github.com/' + owner + '/' + repo + '/tar.gz/refs/heads/' + branch;
  const r = await fetchTimeout(url);
  if (!r.ok) { const e = new Error('Could not download the skill (' + r.status + ').'); e.status = r.status; throw e; }
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 30 * 1024 * 1024) throw new Error('That repository is too large (max 30 MB).');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-gh-'));
  const tp = path.join(tmp, 'repo.tar.gz'); fs.writeFileSync(tp, buf);
  try { CP.execFileSync('tar', ['-xzf', tp, '-C', tmp], { timeout: 30000 }); }
  catch { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ } throw new Error('Could not unpack that repository.'); }
  try { fs.rmSync(tp, { force: true }); } catch { /* */ }
  const top = soleChildDir(tmp);
  const searchRoot = subpath ? path.join(top, subpath) : top;
  let dir = null;
  try { if (fs.statSync(searchRoot).isDirectory()) dir = findSkillDir(searchRoot); } catch { /* */ }
  if (!dir) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    throw new Error(subpath ? 'No SKILL.md was found in that folder of the repository.' : 'That repository has no SKILL.md — it is not a skill.');
  }
  const base = subpath ? (subpath.split('/').filter(Boolean).pop() || repo) : path.basename(dir);
  return { dir, base, tmp };
}
// Parse a GitHub web URL into { owner, repo, branch, subpath } for folder/repo-root links.
// Handles  /{owner}/{repo}/tree/{branch}/{subpath...}  and bare  /{owner}/{repo}.
function parseGithubUrl(u) {
  const m = u.match(/^https:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/(tree|blob)\/([^/]+)(?:\/(.+?))?)?\/?$/i);
  if (!m) return null;
  return { owner: m[1], repo: m[2], kind: m[3] || 'root', branch: m[4] || null, subpath: m[5] ? m[5].replace(/\/+$/, '') : null };
}
// Resolve a GitHub folder/repo link to a skill dir, trying default branches when unspecified.
async function resolveGithub(gh) {
  const branches = gh.branch ? [gh.branch] : ['main', 'master'];
  let lastErr = null;
  for (const b of branches) {
    try { return await extractGithubTarball(gh.owner, gh.repo, b, gh.subpath); }
    catch (e) { lastErr = e; if (e.status && e.status !== 404) throw e; }
  }
  throw lastErr || new Error('Could not download that repository.');
}
// Install a skill from a local path (folder holding SKILL.md, or a SKILL.md file),
// an https URL (GitHub folder/repo / raw SKILL.md / .zip|.skill link), pasted markdown/text
// ({content,name}), OR an uploaded file as base64 JSON ({filename,dataB64}: .skill/.zip is
// unzipped keeping its folder tree, .md/.txt is content). Package sources install the WHOLE
// folder (references/assets/scripts included). Validates a SKILL.md with name + description
// exists (paste/text uploads are auto-wrapped when missing), sanitizes the name, handles a
// name collision (overwrite with .bak backup), and dual-writes to every engine's skills home.
async function installSkill({ path: srcPath, url, name: wantName, content, filename, dataB64 }) {
  const parseName = (md) => { const m = parseSkillMeta(md); return { nm: m.nm, hasDesc: m.hasDesc }; };
  let md, base, allowWrap = false, srcDir = null, tmp = null;
  try {
    if (dataB64) { // uploaded file (base64 in JSON — no multipart dependency)
      let buf; try { buf = Buffer.from(String(dataB64), 'base64'); } catch { throw new Error('Could not read that upload.'); }
      if (!buf || !buf.length) throw new Error('That upload was empty.');
      const fn = String(filename || '').trim();
      const ext = (fn.match(/\.([a-z0-9]+)$/i) || [])[1] || '';
      base = fn.replace(/\.[a-z0-9]+$/i, '');
      if (/^(skill|zip)$/i.test(ext)) { // a packaged skill → unzip, install the whole folder
        if (buf.length > 20 * 1024 * 1024) throw new Error('That file is too large (max 20 MB).');
        const z = extractZipDir(buf); srcDir = z.dir; tmp = z.tmp; if (!base) base = z.base;
        md = fs.readFileSync(path.join(srcDir, 'SKILL.md'), 'utf8');
      } else { // .md / .txt / anything else → single-file content
        if (buf.length > 4 * 1024 * 1024) throw new Error('That file is too large (max 4 MB).');
        md = buf.toString('utf8'); allowWrap = true;
      }
    } else if (typeof content === 'string' && content.trim()) { // pasted markdown / text
      md = content; base = wantName; allowWrap = true;
    } else if (url) {
      const u = String(url).trim();
      if (!/^https:\/\//i.test(u)) throw new Error('Link must start with https://');
      const pathPart = u.split(/[?#]/)[0];
      const isZip = /\.(zip|skill)$/i.test(pathPart);
      const isRawFile = /\.(md|markdown|txt)$/i.test(pathPart) || /raw\.githubusercontent\.com/i.test(u);
      const gh = (!isZip && !isRawFile) ? parseGithubUrl(pathPart) : null;
      if (gh && gh.kind !== 'blob') { // GitHub folder or repo-root → tarball, install whole package
        const g = await resolveGithub(gh); srcDir = g.dir; tmp = g.tmp; base = g.base;
        md = fs.readFileSync(path.join(srcDir, 'SKILL.md'), 'utf8');
      } else if (isZip) { // direct .zip/.skill link → download + install whole folder
        const r = await fetchTimeout(u); if (!r.ok) throw new Error('Could not download the skill (' + r.status + ').');
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length > 20 * 1024 * 1024) throw new Error('That file is too large (max 20 MB).');
        const z = extractZipDir(buf); srcDir = z.dir; tmp = z.tmp; base = z.base;
        md = fs.readFileSync(path.join(srcDir, 'SKILL.md'), 'utf8');
      } else { // raw SKILL.md / lone .md (incl. a github blob link's raw form) → single file
        const raw = (gh && gh.kind === 'blob')
          ? 'https://raw.githubusercontent.com/' + gh.owner + '/' + gh.repo + '/' + gh.branch + '/' + (gh.subpath || '')
          : u;
        const r = await fetchTimeout(raw); if (!r.ok) throw new Error('Could not download the skill (' + r.status + ').');
        md = await r.text();
        base = (raw.split(/[?#]/)[0].split('/').filter(Boolean).pop() || '').replace(/\.(md|markdown|txt)$/i, '').replace(/^SKILL$/i, '');
      }
    } else if (srcPath) {
      let p = path.resolve(String(srcPath));
      let st; try { st = fs.statSync(p); } catch { throw new Error('That path does not exist.'); }
      if (st.isDirectory()) { // local folder → install the whole package
        const d = findSkillDir(p);
        if (!d) throw new Error('No SKILL.md found in that folder.');
        srcDir = d; base = path.basename(d); md = fs.readFileSync(path.join(d, 'SKILL.md'), 'utf8');
      } else { base = path.basename(path.dirname(p)); try { md = fs.readFileSync(p, 'utf8'); } catch { throw new Error('No SKILL.md found at that path.'); } }
    } else throw new Error('Provide a skill path, URL, pasted content, or file.');
    let { nm, hasDesc } = parseName(md);
    const finalName = String(wantName || nm || base || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!SKILL_NAME_RE.test(finalName)) throw new Error('Give the skill a simple name (letters, numbers, dashes).');
    if (!nm || !hasDesc) {
      if (allowWrap) { md = ensureSkillFrontmatter(md, finalName); nm = finalName; hasDesc = true; } // paste/text → auto-wrap
      else throw new Error('That is not a valid skill (no SKILL.md with a name + description was found).');
    }
    if (srcDir) {
      // Whole-folder install. Rewrite the source SKILL.md if we auto-wrapped it (rare for packages).
      const info = installSkillTreeAllEngines(finalName, srcDir);
      return { ok: true, name: finalName, files: info.files, overwritten: info.overwritten };
    }
    // Single-file install. Back up an existing skill, never clobber silently.
    const dir = path.join(SKILLS_HOME, finalName);
    const overwritten = fs.existsSync(path.join(dir, 'SKILL.md'));
    if (overwritten) { try { fs.copyFileSync(path.join(dir, 'SKILL.md'), path.join(dir, 'SKILL.md.bak')); } catch { /* */ } }
    installSkillAllEngines(finalName, md);
    return { ok: true, name: finalName, overwritten };
  } finally { if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ } } }
}

/* ----------------------------------------------------------------------------
 * ADD A BRAND-NEW SKILL (spec §4) — two inputs, local vet, warn+confirm, ledger.
 * Both inputs end with the skill tree under the user skills homes (~/.claude|.codex/
 * skills/<id>/), recorded in the ledger with a sha256 of the written tree; a GitHub
 * link is FETCH-AND-PINNED to a concrete commit (never executed live, offline after).
 * Nothing touches the app bundle. Once added, the skill attaches to roles exactly like
 * any catalog skill (it shows up in listInstalledSkills()).
 * ------------------------------------------------------------------------- */
// Short-lived staging for the two-step warn→confirm on yellow/red skills, so a confirm
// finalizes the SAME staged snapshot (no re-fetch, pin preserved). TTL-reaped.
const SKILL_STAGE = new Map();
const STAGE_TTL_MS = 10 * 60 * 1000;
function reapStage() { const now = Date.now(); for (const [k, v] of SKILL_STAGE) if (now - v.at > STAGE_TTL_MS) { try { if (v.tmp) fs.rmSync(v.tmp, { recursive: true, force: true }); } catch { /* */ } SKILL_STAGE.delete(k); } }

// Resolve a source to a staged skill DIRECTORY on disk (never placed yet), plus its pin/source.
// Reuses the existing resolvers; the GitHub path uses fetch-and-pin (concrete SHA). Returns
// { dir, finalName, tmp, source }. `source` = 'upload' | { repo, subdir, commit }.
async function stageNewSkill({ path: srcPath, url, name: wantName, content, filename, dataB64 }) {
  let srcDir = null, tmp = null, base = '', source = 'upload', singleMd = null;
  if (url && /^https:\/\/(?:www\.)?github\.com\//i.test(String(url).trim()) && !/\.(zip|skill|md|markdown|txt)$/i.test(String(url).split(/[?#]/)[0])) {
    const pinned = await skillLedger.fetchAndPinGithub(String(url).trim());   // FETCH-AND-PIN
    srcDir = pinned.dir; tmp = pinned.tmp; base = pinned.base; source = pinned.source;
  } else if (dataB64) {
    const buf = Buffer.from(String(dataB64), 'base64');
    if (!buf.length) throw new Error('That upload was empty.');
    const ext = (String(filename || '').match(/\.([a-z0-9]+)$/i) || [])[1] || '';
    base = String(filename || '').replace(/\.[a-z0-9]+$/i, '');
    if (/^(skill|zip)$/i.test(ext)) { if (buf.length > 20 * 1024 * 1024) throw new Error('That file is too large (max 20 MB).'); const z = extractZipDir(buf); srcDir = z.dir; tmp = z.tmp; if (!base) base = z.base; }
    else { if (buf.length > 4 * 1024 * 1024) throw new Error('That file is too large (max 4 MB).'); singleMd = ensureSkillFrontmatter(buf.toString('utf8'), String(wantName || base || 'skill').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'skill'); }
  } else if (typeof content === 'string' && content.trim()) {
    base = wantName || ''; singleMd = ensureSkillFrontmatter(content, String(wantName || 'skill').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'skill');
  } else if (srcPath) {
    const p = path.resolve(String(srcPath)); let st; try { st = fs.statSync(p); } catch { throw new Error('That path does not exist.'); }
    if (!st.isDirectory()) throw new Error('Point to the skill FOLDER (the one holding SKILL.md).');
    const d = findSkillDir(p); if (!d) throw new Error('No SKILL.md found in that folder.'); srcDir = d; base = path.basename(d);
  } else if (url) {
    // non-github url (raw .md / .zip) → reuse the legacy installer's resolve by writing a temp md
    throw new Error('For links, paste a GitHub repository URL (we pin it to a snapshot). For other files, use upload.');
  } else throw new Error('Choose a skill folder, upload a file, or paste a GitHub link.');

  // Single-file paste/upload → write it into a temp folder so vet + place treat it as a tree.
  if (singleMd && !srcDir) { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-md-')); srcDir = path.join(tmp, 'pkg'); fs.mkdirSync(srcDir, { recursive: true }); fs.writeFileSync(path.join(srcDir, 'SKILL.md'), singleMd); }

  const md = fs.readFileSync(path.join(srcDir, 'SKILL.md'), 'utf8');
  const meta = parseSkillMeta(md);
  const finalName = String(wantName || meta.nm || base || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!SKILL_NAME_RE.test(finalName)) throw new Error('Give the skill a simple name (letters, numbers, dashes).');
  if (!meta.nm || !meta.hasDesc) throw new Error('That is not a valid skill (its SKILL.md needs a name + description).');
  return { dir: srcDir, finalName, tmp, source };
}

// Place a staged skill into the engine skills homes (engine-neutral frontmatter enforced),
// compute the tree sha256, and record the ledger entry. Returns the public result.
function finalizeNewSkill({ dir, finalName, source, tier, capabilities }) {
  const info = installSkillTreeAllEngines(finalName, dir);       // real placement (both engines)
  let sha256 = null; try { sha256 = skillLedger.sha256OfTree(path.join(SKILLS_HOME, finalName)); } catch { /* */ }
  skillLedger.recordSkill(finalName, { source, sha256, tier: tier || null, capabilities: capabilities || [] });
  return { ok: true, name: finalName, files: info.files, overwritten: info.overwritten, source, sha256, tier, capabilities };
}

// The endpoint handler. Two-step: a green skill installs immediately; a yellow/red skill
// returns needsConfirm + a capability summary + a stage token, and only installs when the
// founder confirms (body.confirm + body.token). Self-use trust model — WARN, never hard-block.
async function addSkill(body) {
  reapStage();
  if (body && body.token && body.confirm) {
    const staged = SKILL_STAGE.get(body.token);
    if (!staged) throw new Error('That add expired — start again.');
    SKILL_STAGE.delete(body.token);
    try { return finalizeNewSkill({ dir: staged.dir, finalName: staged.finalName, source: staged.source, tier: staged.tier, capabilities: staged.capabilities }); }
    finally { try { if (staged.tmp) fs.rmSync(staged.tmp, { recursive: true, force: true }); } catch { /* */ } }
  }
  const staged = await stageNewSkill(body || {});
  let vet;
  try {
    vet = antriaVet.scanTree(staged.dir);
    if (vet.tier === 'green') {
      try { return finalizeNewSkill({ ...staged, tier: vet.tier, capabilities: vet.capabilities }); }
      finally { try { if (staged.tmp) fs.rmSync(staged.tmp, { recursive: true, force: true }); } catch { /* */ } }
    }
    // yellow/red → stash the snapshot, ask for confirm (do NOT place yet).
    const token = crypto.randomBytes(9).toString('hex');
    SKILL_STAGE.set(token, { ...staged, tier: vet.tier, capabilities: vet.capabilities, at: Date.now() });
    return { ok: true, needsConfirm: true, token, name: staged.finalName, tier: vet.tier, capabilities: vet.capabilities, summary: vet.summary, source: staged.source };
  } catch (e) {
    try { if (staged && staged.tmp && !vet) fs.rmSync(staged.tmp, { recursive: true, force: true }); } catch { /* */ }
    throw e;
  }
}

// Whole skill library with descriptions → feeds the Skills-manager list + search.
function listSkillsWithMeta() {
  return listInstalledSkills().map((name) => {
    let desc = '';
    try { desc = parseSkillMeta(fs.readFileSync(path.join(SKILLS_HOME, name, 'SKILL.md'), 'utf8')).desc; } catch { /* */ }
    return { name, description: desc };
  });
}
// Raw SKILL.md for one skill → feeds the "customize a skill" editor.
function getSkillContent(name) {
  const nm = String(name || '').trim().toLowerCase();
  if (!SKILL_NAME_RE.test(nm)) throw new Error('Unknown skill.');
  const fp = path.join(SKILLS_HOME, nm, 'SKILL.md');
  if (!fp.startsWith(SKILLS_HOME) || !fs.existsSync(fp)) throw new Error('That skill was not found.');
  const content = fs.readFileSync(fp, 'utf8');
  return { name: nm, description: parseSkillMeta(content).desc, content };
}
// Overwrite a skill's SKILL.md from the editor (the "customize a skill" save). Validates
// frontmatter, backs up the existing copy, and dual-writes to every engine's skills home.
function saveSkill({ name, content }) {
  const nm = String(name || '').trim().toLowerCase();
  if (!SKILL_NAME_RE.test(nm)) throw new Error('Give the skill a simple name (letters, numbers, dashes).');
  const md = String(content || '');
  const meta = parseSkillMeta(md);
  if (!meta.nm || !meta.hasDesc) throw new Error('A skill needs a name + description in its header (the --- block at the top).');
  const dir = path.join(SKILLS_HOME, nm);
  if (fs.existsSync(path.join(dir, 'SKILL.md'))) {
    try { fs.copyFileSync(path.join(dir, 'SKILL.md'), path.join(dir, 'SKILL.md.bak')); } catch { /* */ }
  }
  installSkillAllEngines(nm, md);
  return { ok: true, name: nm, description: meta.desc };
}
// Save / reset one role's customization, then reload + resync its /<key> skill. Works on
// built-in roles AND founder-added custom members (their override carries custom:true).
function saveRoleOverride(key, patch) {
  const ov = loadRoleOverrides();
  if (!FOUNDER_ROLES[key] && !(ov[key] && ov[key].custom)) throw new Error('Unknown role.');
  const cur = ov[key] || {};
  if (typeof patch.instruction === 'string') cur.instruction = patch.instruction;
  if (Array.isArray(patch.skills)) cur.skills = patch.skills.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim());
  if (typeof patch.blurb === 'string' && patch.blurb.trim()) cur.blurb = patch.blurb.trim();
  // Friendly first-name RENAME (user-wins, persisted to the sidecar → survives app updates).
  if (typeof patch.name === 'string' && patch.name.trim()) cur.name = patch.name.trim().slice(0, 40);
  // PERSONALITY (additive voice). Empty string clears it (back to the role's default voice).
  if (typeof patch.personality === 'string') cur.personality = patch.personality.trim().slice(0, 400);
  ov[key] = cur;
  saveRoleOverrides(ov);
  reloadRoles();
  // Resync BOTH the /<key> skill and the user-area agent def (~/.claude/agents) so an
  // edit is live for the next task with no restart (design call #1 — never the bundle).
  if (ROLE_REGISTRY[key]) { ROLE_MAP[key] = { role: ROLE_REGISTRY[key].role, cat: ROLE_REGISTRY[key].cat }; writeRoleSkill(key, ROLE_REGISTRY[key]); writeRoleAgent(key, ROLE_REGISTRY[key]); }
  return { ok: true, role: ROLE_REGISTRY[key] };
}
function resetRoleOverride(key) {
  const ov = loadRoleOverrides();
  if (!FOUNDER_ROLES[key] && !ov[key]) throw new Error('Unknown role.');
  delete ov[key];
  saveRoleOverrides(ov);
  reloadRoles();
  // Built-in role → its /<key> skill + agent def revert to the default. Custom member →
  // it's now GONE (the override was its only definition), so drop it from the map + remove
  // its user-area agent def.
  if (ROLE_REGISTRY[key]) { writeRoleSkill(key, ROLE_REGISTRY[key]); writeRoleAgent(key, ROLE_REGISTRY[key]); }
  else { delete ROLE_MAP[key]; removeRoleArtifacts(key, { removeSkill: true }); }
  return { ok: true, role: ROLE_REGISTRY[key] || null, removed: !ROLE_REGISTRY[key] };
}
// DELETE a role (spec §3.2): a BUNDLED role becomes a tombstone (hidden, bundle untouched);
// a CUSTOM member is removed outright. Distinct from "Reset to default" (resetRoleOverride,
// which only reverts an edit). Delete semantics live in lib/roles.applyDelete (shared).
function deleteRole(key) {
  key = roleLib.slugRoleId(key);
  const ov = loadRoleOverrides();
  const { tombstoned, removed } = roleLib.applyDelete(ov, key);
  saveRoleOverrides(ov);
  reloadRoles();
  delete ROLE_MAP[key];
  removeRoleArtifacts(key, { removeSkill: removed });   // custom removal also drops its /<key> skill
  return { ok: true, key, tombstoned, removed };
}
// Add a BRAND-NEW team member (roleKey) from the founder channel / team UI — no terminal.
// Its persona (title, blurb, instruction/pedigree, skills) is written to the user sidecar
// with custom:true, so it survives restarts/updates and is fully reversible (delete removes it).
// Validation + the entry shape are the SHARED lib/roles helpers (one implementation).
const ROLE_KEY_RE = roleLib.ROLE_KEY_RE;
function addRole({ key, name, role, blurb, instruction, skills, cat, icon, personality }) {
  if (!role || !String(role).trim()) throw new Error('The new member needs a title.');
  const ov = loadRoleOverrides();
  const v = roleLib.validateNewRoleId(key || role, ov);
  if (!v.ok) throw new Error(v.error);
  key = v.id;
  ov[key] = roleLib.buildCustomRoleEntry({ name, role, blurb, instruction, skills, cat, icon, personality });
  saveRoleOverrides(ov);
  reloadRoles();
  ROLE_MAP[key] = { role: ROLE_REGISTRY[key].role, cat: ROLE_REGISTRY[key].cat };
  writeRoleSkill(key, ROLE_REGISTRY[key]);
  writeRoleAgent(key, ROLE_REGISTRY[key]);   // persistent agent def in the USER area (not bundle)
  return { ok: true, key, role: ROLE_REGISTRY[key] };
}
// LLM-assisted instruction draft (spec §3.1): given a role name/title + a few words of
// intent, draft the role's system prompt using the app's existing Claude engine. Reuses the
// engine.oneShot convention (same as classify/staffing). RESILIENT to Claude CLI output-format
// drift — we parse DEFENSIVELY (strip code fences / any "Here is…" preamble), never exact-match.
async function draftRoleInstruction({ name, title, intent }) {
  const roleName = String(title || name || '').trim().slice(0, 80);
  const want = String(intent || '').trim().slice(0, 600);
  if (!roleName) throw new Error('Give the new teammate a title first.');
  const prompt =
    'You are drafting the system prompt for a new AI teammate in a small startup\'s "office" of role-playing specialists. ' +
    'Write it in the SECOND PERSON, addressed to the teammate ("You are the ' + roleName + '. You ...").\n\n' +
    'Teammate title: ' + roleName + '\n' +
    (want ? ('What the founder wants them to do: ' + want + '\n') : '') +
    '\nWrite 120–220 words: open with one vivid sentence defining who they are and the standard they hold, ' +
    'then what they own and how they work day to day, then how they report back to a NON-TECHNICAL founder ' +
    '(plain language, outcomes first, no jargon). Match the grounded, experienced-operator tone of a seasoned B2B SaaS team. ' +
    'Output ONLY the instruction text itself — no title line, no preamble, no markdown headings, no code fences, no quotes around it.';
  const model = pickModel('chat') || engine.modelMap.chat;   // internal generation, not a task
  const { text: raw } = await engine.oneShot(prompt, { model, mcpInherit: 'none', timeout: 45000, maxBuffer: 1 << 20 });
  const instruction = cleanDraftText(raw);
  if (!instruction || instruction.length < 40) throw new Error('The draft came back empty — try again, or write the instructions yourself.');
  return { ok: true, instruction };
}
// Defensive cleanup of a one-shot draft — tolerant of Claude CLI output-format drift (the
// known recurring bug class): peel a ```fence``` if the whole reply is fenced, drop a leading
// "Here is…/Sure…/Draft:" throat-clear line, and strip surrounding quotes. Never regex-asserts
// an exact shape — if nothing matches, we return the trimmed text as-is.
function cleanDraftText(raw) {
  let s = String(raw == null ? '' : raw).trim();
  const fence = s.match(/^```[a-z]*\s*[\r\n]([\s\S]*?)[\r\n]```$/i);
  if (fence) s = fence[1].trim();
  s = s.replace(/^\s*(?:sure|certainly|here(?:'s| is)|okay|ok|draft|instructions?)\b[^\n]*:?\s*[\r\n]+/i, '');
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('“') && s.endsWith('”'))) s = s.slice(1, -1).trim();
  return s.trim();
}

/* subagent_type -> office role. Seeded with Claude Code's built-in types and
 * extended with every role-registry key so launched teams map cleanly. */
const ROLE_MAP = {
  lead:               { role: 'Founder',         cat: 'lead' },
  'general-purpose':  { role: 'Senior Engineer', cat: 'engineering' },
  claude:             { role: 'Engineer',        cat: 'engineering' },
  explore:            { role: 'Researcher',      cat: 'research' },
  plan:               { role: 'Architect',       cat: 'planning' },
  fork:               { role: 'Pair Engineer',   cat: 'engineering' },
  'statusline-setup': { role: 'IT Admin',        cat: 'ops' },
  'code-reviewer':    { role: 'Code Reviewer',   cat: 'review' },
  review:             { role: 'Code Reviewer',   cat: 'review' },
  'claude-code-guide':{ role: 'Support Lead',    cat: 'ops' },
};
for (const [k, v] of Object.entries(ROLE_REGISTRY)) ROLE_MAP[k] = { role: v.role, cat: v.cat };

function roleFor(subagentType) {
  if (!subagentType) return { role: 'Engineer', cat: 'engineering' };
  const key = String(subagentType).toLowerCase();
  if (ROLE_MAP[key]) return ROLE_MAP[key];
  if (key.includes('design')) return { role: 'Designer', cat: 'design' };
  if (key.includes('review')) return { role: 'Code Reviewer', cat: 'review' };
  if (key.includes('research') || key.includes('explore')) return { role: 'Researcher', cat: 'research' };
  if (key.includes('plan') || key.includes('architect')) return { role: 'Architect', cat: 'planning' };
  if (key.includes('qa') || key.includes('test')) return { role: 'QA Engineer', cat: 'review' };
  if (key.includes('security') || key.includes('devops') || key.includes('ops')) return { role: 'DevOps', cat: 'ops' };
  const role = key.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  return { role, cat: 'engineering' };
}

// classifyTask + inferRoleKey are imported from ./founders (startup-task aware).
function roleIcon(key) { return (FOUNDER_ROLES[key] && FOUNDER_ROLES[key].icon) || null; }

// CANONICAL PERSONA for a role key — the SINGLE source of a teammate's displayed identity.
// Pulls the friendly NAME (shipped default OR a user sidecar rename, e.g. "Finn") and the REAL
// role title from the merged roster (ROLE_REGISTRY, which includes custom roles). 'lead' is the
// Founder seat. `name` is null only when a role genuinely has none → caller falls back to pickName.
// This is what fixes member chips / message authors showing auto names ("Priya") or generic
// labels ("lead") instead of what the roster defines.
function personaForKey(roleKey) {
  const p = roleLib.personaFor(roleKey, ROLE_REGISTRY);   // merged roster = single source of identity
  if (p) return p;
  const r = roleFor(roleKey);   // legacy fallback for built-in CLI agent types / heuristics
  return { name: null, role: r.role, cat: r.cat, icon: roleIcon(roleKey) || null };
}

// ---- @mention → team routing helpers (shared by channelSend + launchTask) -------------
// The role keys currently on a session (its latest task rec's team).
function sessionTeamKeys(sessionId) {
  try { const recs = loadTasks().filter((t) => t.sessionId === sessionId); const r = recs[recs.length - 1]; return new Set(((r && r.team) || []).map((t) => t.roleKey)); }
  catch { return new Set(); }
}
// ADD mentioned members (not the founder/lead) to a live session's team: persist them on the
// latest rec so every resume/next-turn keeps them, re-materialize the cwd agent files so the
// newcomers get their FULL persona (not a stub), and log the join. Returns the keys added.
async function expandSessionTeam(sessionId, keys) {
  const add = [...new Set(keys)].filter((k) => k !== 'founder' && ROLE_REGISTRY[k]);
  if (!add.length) return [];
  const before = sessionTeamKeys(sessionId);
  const genuinelyNew = add.filter((k) => !before.has(k));
  await withTasks((tasks) => {
    const recs = tasks.filter((t) => t.sessionId === sessionId); const r = recs[recs.length - 1];
    if (!r) return; r.team = r.team || [];
    const have = new Set(r.team.map((t) => t.roleKey));
    for (const k of add) if (!have.has(k)) { r.team.push({ roleKey: k, count: 1 }); have.add(k); }
  });
  try {
    const recs = loadTasks().filter((t) => t.sessionId === sessionId); const r = recs[recs.length - 1];
    if (r && r.dir) { const teamSet = new Set([...((r.team) || []).map((t) => t.roleKey), 'reviewer']); writeAgentDefs(r.dir, buildRoleAgents(teamSet, r.task || '')); }
  } catch { /* */ }
  for (const k of genuinelyNew) { const p = personaForKey(k); logSpecialistJoin(sessionId, k, { name: p.name || p.role, role: p.role }).catch(() => {}); }
  return add;
}
// A plain-English routing directive appended to the worker message so the LEAD delegates THIS
// turn to the @-mentioned teammates (explicit mention overrides the auto-pick for this message).
function mentionRouteDirective(keys) {
  const list = [...new Set(keys)].filter((k) => k !== 'founder' && ROLE_REGISTRY[k])
    .map((k) => { const p = personaForKey(k); return `${p.name || p.role} (${p.role}) [subagent_type: ${k}]`; });
  if (!list.length) return '';
  return '\n\nROUTING FOR THIS MESSAGE — the founder @-mentioned specific teammate(s). Delegate THIS message to them and have THEM answer it directly, using the Task tool with the exact subagent_type shown in brackets. Bring in anyone not already active in this channel. Mentioned: ' + list.join('; ') + '.';
}

/* ----------------------------------------------------------------------------
 * Names.
 * ------------------------------------------------------------------------- */
const NAMES = [
  'Mark', 'Priya', 'Sam', 'Lena', 'Diego', 'Aisha', 'Tom', 'Nina', 'Omar', 'Grace',
  'Ravi', 'Mia', 'Leo', 'Zara', 'Ben', 'Chloe', 'Ivan', 'Maya', 'Jack', 'Sofia',
  'Kai', 'Ruth', 'Noah', 'Ada', 'Finn', 'Isla', 'Ezra', 'Luna', 'Cole', 'Vera',
];

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function pickName(seed, taken) {
  const start = hashStr(seed) % NAMES.length;
  for (let i = 0; i < NAMES.length; i++) {
    const n = NAMES[(start + i) % NAMES.length];
    if (!taken.has(n)) { taken.add(n); return n; }
  }
  const n = NAMES[start] + ' ' + (1 + (hashStr(seed) % 9));
  taken.add(n); return n;
}
function initialsFor(name) {
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}
function prettifyFolder(cwd) {
  if (!cwd) return 'Untitled';
  const base = path.basename(cwd);
  if (/^[A-Z0-9]+$/.test(base)) return base;
  return base.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/\b\w/g, (c) => c.toUpperCase());
}

/* Turn a cubicle into an ACTION name ("Building Founders Office") instead of a
 * noun. Gerund-ifies the leading verb of the AI title. */
const VERB_GERUND = {
  build: 'Building', create: 'Creating', make: 'Making', review: 'Reviewing', fix: 'Fixing',
  add: 'Adding', implement: 'Implementing', design: 'Designing', redesign: 'Redesigning',
  refactor: 'Refactoring', update: 'Updating', debug: 'Debugging', write: 'Writing',
  research: 'Researching', ship: 'Shipping', plan: 'Planning', test: 'Testing', migrate: 'Migrating',
  integrate: 'Integrating', analyze: 'Analyzing', analyse: 'Analysing', optimize: 'Optimizing',
  deploy: 'Deploying', configure: 'Configuring', explore: 'Exploring', investigate: 'Investigating',
  setup: 'Setting up', improve: 'Improving', wire: 'Wiring', convert: 'Converting', rename: 'Renaming',
  harden: 'Hardening', staff: 'Staffing', evaluate: 'Evaluating', validate: 'Validating', draft: 'Drafting',
  polish: 'Polishing', clean: 'Cleaning', document: 'Documenting', prototype: 'Prototyping', launch: 'Launching',
  download: 'Downloading', generate: 'Generating', pull: 'Pulling', scrape: 'Scraping', extract: 'Extracting',
  summarize: 'Summarizing', upgrade: 'Upgrading', port: 'Porting', restore: 'Restoring', connect: 'Connecting',
  audit: 'Auditing', profile: 'Profiling', benchmark: 'Benchmarking', enable: 'Enabling', remove: 'Removing',
};
function actionName(sourceTitle, folder, useFullTitle) {
  const pretty = prettifyFolder(folder);
  const words = String(sourceTitle || '').trim().split(/\s+/).filter(Boolean);
  const first = (words[0] || '').toLowerCase().replace(/[^a-z]/g, '');
  const gerund = VERB_GERUND[first];
  if (useFullTitle && words.length) {            // launched tasks: keep the whole phrase
    if (gerund) { words[0] = gerund; return words.join(' '); }
    return 'Working on ' + words.join(' ');
  }
  return gerund ? `${gerund} ${pretty}` : `Working on ${pretty}`; // sessions: <verb> <folder>
}

function clip(s, n) { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
function toolSummary(b) {
  const i = b.input || {}, n = b.name;
  if (n === 'Bash') return 'Runs: ' + clip(i.command, 90);
  if (n === 'Edit' || n === 'Write' || n === 'Read') return n + ' ' + clip((i.file_path || '').split('/').pop(), 48);
  if (n === 'Agent') return 'Delegates → ' + clip(i.description || i.subagent_type || 'agent', 60);
  if (n === 'Grep' || n === 'Glob') return n + ' ' + clip(i.pattern || i.query || '', 48);
  if (n === 'TodoWrite') return 'Updates the task board';
  if (n === 'Skill') return 'Runs /' + clip(i.skill, 40);
  if (n === 'WebFetch' || n === 'WebSearch') return n + ' ' + clip(i.url || i.query || '', 50);
  return clip(n, 40) + (i.description ? ' · ' + clip(i.description, 48) : '');
}
function prettyModel(id) {
  const s = String(id || '').toLowerCase();
  const ver = (fam) => { const m = s.match(new RegExp(fam + '[-_]?(\\d+)[-_]?(\\d+)?')); return m ? (m[1] + (m[2] ? '.' + m[2] : '')) : ''; };
  for (const fam of ['opus', 'sonnet', 'haiku', 'fable']) if (s.includes(fam)) return (fam[0].toUpperCase() + fam.slice(1) + ' ' + ver(fam)).trim();
  return String(id || '').replace(/^claude-/, '').slice(0, 24);
}
function firstMeaningfulLine(text, max = 220) {
  if (!text) return null;
  const cleaned = String(text).replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  let out = cleaned.length ? cleaned[0] : '';
  if (/^you are\b/i.test(out) && cleaned[1]) out = cleaned[1];
  if (out.length > max) out = out.slice(0, max - 1).trimEnd() + '…';
  return out || null;
}

// Lowercase the first letter to splice a description mid-sentence ("Now sending the
// reviewer to <desc>") — but NOT when the first word is an acronym (QA, SEO, PDF), or
// "qA the pipeline" / "sEO audit" leaks out.
const lower1 = (s) => (s && !/^[A-Z]{2,}\b/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);

// A founder cares about the WORK, not which tool fired. So the simple feed is
// driven by the lead's own plain narration (below); tools only surface when they
// ARE the work a founder would recognise — a specialist brought in, a deliverable
// produced, research done. Everything else (Bash/Read/Edit-code/Grep/Skill/
// ToolSearch/SendMessage/Schedule/Task/Todo/plan-mode/unknown) is machine plumbing
// and returns null — hidden here, still visible under "Show technical".
function plainStep(name, input, toolUseId) {
  const i = input || {};
  if (toolUseId) i._toolUseId = toolUseId;
  const base = (p) => (p ? String(p).split('/').pop() : '');
  const deliverable = (p) => {
    const f = base(p).toLowerCase();
    if (!f || f.startsWith('.')) return false; // hide dotfiles/config: .env, .env.example
    return /\.(md|markdown|html?|docx?|xlsx?|csv|pdf|pptx?|txt|png|jpe?g|svg)$/.test(f) && !/(package|tsconfig|\.config\.|-lock|\.lock$|\.example$)/.test(f);
  };
  switch (name) {
    case 'Agent': {
      // Name the specialist (matches the floor + the channel's attributed messages) so
      // Peek and the channel tell one story — "Brought in Mark (Designer) to …".
      const person = i._toolUseId ? resolvePerson(i._toolUseId, i.subagent_type) : null;
      const role = String(i.subagent_type || 'specialist').replace(/-/g, ' ');
      const who = person ? `${person.name} (${person.role})` : `the ${role}`;
      const what = i.description ? lower1(clip(String(i.description), 56)) : '';
      return { icon: '👥', text: what ? `Brought in ${who} to ${what}` : `Brought in ${who}` };
    }
    case 'Write': return deliverable(i.file_path) ? { icon: '📄', text: 'Put together ' + base(i.file_path) } : null;
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return deliverable(i.file_path) ? { icon: '✏️', text: 'Refined ' + base(i.file_path) } : null;
    case 'WebSearch': return { icon: '🔍', text: 'Looked into ' + (i.query ? clip(i.query, 40) : 'the market') };
    case 'Artifact': return { icon: '📊', text: 'Built a page to show you' };
    case 'SendUserFile': return { icon: '📎', text: 'Prepared a file for you' };
    default: return null;
  }
}

// The lead's assistant text IS the story of the work — plain, founder-facing (the
// caveman compression is only for sub-agent internal hand-offs, never this stream).
// Turn one text block into a single clean progress line, or null if it's a control
// marker / prompt echo / empty placeholder.
function narrationLine(text) {
  if (!text) return null;
  if (/@@ASK@@|@@BLOCKED@@/.test(text)) return null;
  const lines = String(text).replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  // Defensive scrub: a stray pipe-table row, md separator, or bare PASS/FAIL verdict
  // fragment must never reach the founder feed — drop them, keep the prose.
  const isTableJunk = (l) => /^\|.*\|/.test(l) || /^[|:\- ]+$/.test(l) || /^\|?\s*(PASS|FAIL)\s*\|?$/i.test(l);
  let out = lines.find((l) => !isTableJunk(l) && !/^you are\b/i.test(l) && !/^no response requested/i.test(l) && l.length > 8);
  if (!out) return null;
  out = out.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '').replace(/\*\*/g, '').replace(/`/g, '').replace(/\s+/g, ' ').trim();
  return out.length > 8 ? clip(out, 150) : null;
}
// Repeated "standing by / waiting / resuming" chatter should read as one step, not ten.
function nearDupStep(a, b) {
  const norm = (s) => s.toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
  const na = norm(a), nb = norm(b);
  const idle = (s) => /^(standing by|waiting|no need to poll|resuming|resumed|picking (this|it) back up)/.test(s);
  if (idle(na) && idle(nb)) return true;
  return na.slice(0, 44) === nb.slice(0, 44);
}

// A clean, least-words timeline of the WORK, in transcript order: the lead's plain
// narration interleaved with the milestones a founder recognises. No headline — the
// last line (with a spinner while busy) IS the current activity.
const progressCache = new Map(); // file -> { key: 'mtime:size', data }
async function sessionProgress(sessionId) {
  const file = await transcriptPathFor(sessionId);
  if (!file) return { steps: [], headline: null, agents: [] };
  // Cache by (mtime:size) — the Peek panel polls this every 1.5s and the transcript
  // can be multiple MB; without the cache each poll re-parsed the whole file. NOTE: the
  // `agents` array (role-wise live workers, below) is computed FRESH on every call and
  // merged onto the cached steps — it draws on sub-agent files the main-transcript
  // mtime doesn't cover, so it must never ride the steps cache.
  let key = null;
  try { const st = await fsp.stat(file); key = st.mtimeMs + ':' + st.size; const hit = progressCache.get(file); if (hit && hit.key === key) return { ...hit.data, agents: await sessionActiveAgents(sessionId, file) }; } catch { /* */ }
  const steps = [];
  try {
    const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      const s = line.trim(); if (!s) continue;
      let o; try { o = JSON.parse(s); } catch { continue; }
      if (o.type !== 'assistant' || !o.message || !Array.isArray(o.message.content)) continue;
      for (const b of o.message.content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'tool_use') { const st = plainStep(b.name, b.input, b.id); if (st) steps.push(st); }
        else if (b.type === 'text' && b.text && b.text.trim()) { const t = narrationLine(b.text); if (t) steps.push({ icon: '💭', text: t }); }
      }
    }
  } catch { /* */ }
  const collapsed = [];
  for (const st of steps) {
    const last = collapsed[collapsed.length - 1];
    if (last && (last.text === st.text || nearDupStep(last.text, st.text))) { last.n = (last.n || 1) + 1; last.icon = st.icon; last.text = st.text; continue; }
    collapsed.push(st);
  }
  const data = { steps: collapsed.slice(-12), headline: null };
  if (key) { progressCache.set(file, { key, data }); if (progressCache.size > 100) progressCache.delete(progressCache.keys().next().value); }
  return { ...data, agents: await sessionActiveAgents(sessionId, file) };
}

// ADDITIVE (backward-compatible): the live role-wise workers on a session RIGHT NOW,
// as [{name, role, activity}]. Powers the chat "working now" strip. Built from the same
// primitives the office floor uses — direct Agent sub-agents (main transcript) + live
// background/workflow sub-agents — resolved to a person via resolvePerson. Only ACTIVE
// (not-yet-done) agents are returned; empty array when only the lead is working. The
// Peek panel ignores this field, so adding it changes nothing there.
async function sessionActiveAgents(sessionId, file) {
  try {
    const projectDir = path.dirname(file);
    const [parsed, wf] = await Promise.all([
      parseTranscript(file).catch(() => null),
      readWorkflowAgents(projectDir, sessionId).catch(() => []),
    ]);
    const out = [];
    // Direct Agent sub-agents still running (no tool_result closed them yet).
    for (const a of ((parsed && parsed.agents) || [])) {
      if (a.done) continue;
      const p = resolvePerson(a.id, a.subagentType);
      const activity = firstMeaningfulLine(a.description || a.prompt, 90) || p.role;
      out.push({ name: p.name, role: p.role, activity });
    }
    // Background/workflow sub-agents currently active — these carry LIVE activity.
    for (const a of (wf || [])) {
      if (a.isDone) continue;
      const p = resolvePerson('wf:' + a.agentId, a.roleKey);
      const activity = firstMeaningfulLine(a.activity || a.task, 90) || p.role;
      out.push({ name: p.name, role: p.role, activity });
    }
    return out.slice(0, 3);
  } catch { return []; }
}

/* ----------------------------------------------------------------------------
 * Transcript index + parsing (cached by mtime+size).
 * ------------------------------------------------------------------------- */
const transcriptCache = new Map();
const agentCache = new Map();
const projectIndex = { builtAt: 0, map: new Map() };

async function buildProjectIndex() {
  const map = new Map();
  let projectDirs = [];
  try { projectDirs = await fsp.readdir(PROJECTS_DIR); } catch { projectIndex.builtAt = Date.now(); return map; }
  await Promise.all(projectDirs.map(async (d) => {
    const dir = path.join(PROJECTS_DIR, d);
    let files;
    try { files = await fsp.readdir(dir); } catch { return; }
    for (const f of files) if (f.endsWith('.jsonl')) map.set(f.slice(0, -6), path.join(dir, f));
  }));
  projectIndex.map = map; projectIndex.builtAt = Date.now();
  return map;
}
async function ensureIndexFresh() {
  if (Date.now() - projectIndex.builtAt > INDEX_TTL_MS) await buildProjectIndex();
}
async function transcriptPathFor(sessionId) {
  const direct = projectIndex.map.get(sessionId);
  if (direct) { try { await fsp.access(direct); return direct; } catch { /* moved */ } }
  const rebuilt = await buildProjectIndex();
  return rebuilt.get(sessionId) || null;
}

// Decide whether a session's LAST turn actually finished, by reading the TAIL of its Claude
// Code transcript (~/.claude/projects/<cwd-slug>/<sessionId>.jsonl). A detached single-turn
// worker that outlived its work leaves the jsonl ending on an UNANSWERED tool_use, or on a
// tool_result with no closing assistant reply, or on a truncated/half-written line — all
// "ended mid-turn". A turn that closed on a plain assistant message (no trailing tool_use)
// is a REAL completion. Returns false when the transcript can't be read (never block a
// delivery on absence). Cheap: reads only the last 64KB.
async function endedMidTurn(sessionId, dir) {
  try {
    let file = await transcriptPathFor(sessionId);
    if (!file && dir) {
      // Derive the project slug exactly as Claude Code does: cwd path, each non-alphanumeric
      // character → '-'. (transcriptPathFor is the primary, on-disk resolver; this is a fallback.)
      file = engine.paths.transcriptFor(dir, sessionId);
    }
    if (!file) return false;
    let st; try { st = await fsp.stat(file); } catch { return false; }
    if (!st.size) return false;
    const start = Math.max(0, st.size - 65536);
    let raw;
    const fd = await fsp.open(file, 'r');
    try { const len = st.size - start; const buf = Buffer.alloc(len); await fd.read(buf, 0, len, start); raw = buf.toString('utf8'); }
    finally { await fd.close(); }
    const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return false;
    // A final physical line that won't parse = the writer was cut off mid-write → interrupted.
    try { JSON.parse(lines[lines.length - 1]); } catch { return true; }
    // Find the last REAL conversation turn, skipping trailing metadata lines (ai-title /
    // last-prompt / summary that Claude Code may append after the final message).
    let last = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      let o; try { o = JSON.parse(lines[i]); } catch { continue; }
      if (o && (o.type === 'assistant' || o.type === 'user')) { last = o; break; }
    }
    if (!last) return false;
    if (last.type === 'assistant') {
      const content = (last.message && last.message.content) || [];
      // Ended on a tool call still awaiting its result → mid-turn. Ended on a plain assistant
      // reply (text only, no tool_use) → the turn closed cleanly.
      return Array.isArray(content) && content.some((b) => b && b.type === 'tool_use');
    }
    // Ended on a user turn / tool_result with no closing assistant reply → mid-turn.
    return true;
  } catch { return false; }
}

// Cheap last-N-bytes read of a session's transcript (same file endedMidTurn inspects). Used
// to sniff WHY a worker died — a Claude usage/rate-limit notice often lands in the transcript
// tail even when it also exits non-zero. Returns '' when the file can't be read.
async function transcriptTail(sessionId, dir, bytes = 65536) {
  try {
    let file = await transcriptPathFor(sessionId);
    if (!file && dir) { file = engine.paths.transcriptFor(dir, sessionId); }
    if (!file) return '';
    let st; try { st = await fsp.stat(file); } catch { return ''; }
    if (!st.size) return '';
    const start = Math.max(0, st.size - bytes);
    const fd = await fsp.open(file, 'r');
    try { const len = st.size - start; const buf = Buffer.alloc(len); await fd.read(buf, 0, len, start); return buf.toString('utf8'); }
    finally { await fd.close(); }
  } catch { return ''; }
}

// A worker that exits because the founder's Claude SUBSCRIPTION usage (or a rate limit) ran
// out is NOT a mid-turn drop and NOT a crash — it's a pause until usage resets. Detect it from
// the exit's stderr tail (rec.errTail) and, failing that, the transcript tail. Returns the
// authoritative reset time from Claude's own /usage when we can get it, else a reset phrase
// scraped from the notice. STRONG markers only, so a normal transcript never false-positives.
// errTail is OUR OWN worker's stderr — a real exhaustion notice, safe to match broadly.
const USAGE_LIMIT_RE = engine.limitDetection.usageLimitRegex;
// Transcript CONTENT is the founder's TASK text — a task ABOUT rate-limits/429/quotas must NOT
// be mistaken for exhaustion. Match ONLY the CLI's literal exhaustion sentences here; drop the
// weak tokens (429, rate-limit, too-many-requests, out-of-credits) that legitimately appear as
// subject matter in a dropped task's transcript.
const USAGE_LIMIT_TRANSCRIPT_RE = engine.limitDetection.usageLimitTranscriptRegex;
async function detectUsageLimit(rec) {
  if (!rec) return { hit: false, resetTime: null };
  let hay = String(rec.errTail || '');
  let hit = USAGE_LIMIT_RE.test(hay); // full regex on our worker's own stderr — safe
  if (!hit) { const tail = await transcriptTail(rec.sessionId, rec.dir); if (tail && USAGE_LIMIT_TRANSCRIPT_RE.test(tail)) { hay += '\n' + tail; hit = true; } }
  if (!hit) return { hit: false, resetTime: null };
  let resetTime = null;
  // Prefer Claude's own /usage for the real reset time (session, else the weekly window).
  try { const u = await computeUsage(false); resetTime = (u && ((u.session && u.session.resets) || (u.weekAll && u.weekAll.resets))) || null; } catch { /* */ }
  // Fallback: a "resets …" phrase inside the notice itself.
  if (!resetTime) { const m = hay.match(/resets?\s+(?:at\s+|on\s+|in\s+)?([^\n."'}]{3,60})/i); if (m) resetTime = m[1].trim(); }
  return { hit: true, resetTime };
}

async function parseTranscript(file) {
  let stat;
  try { stat = await fsp.stat(file); } catch { return null; }
  const key = stat.mtimeMs + ':' + stat.size;
  const cached = transcriptCache.get(file);
  if (cached && cached.key === key) { transcriptCache.delete(file); transcriptCache.set(file, cached); return cached.data; }

  const data = await new Promise((resolve) => {
    const agents = new Map();
    const results = new Set();
    let title = null, lastPrompt = null, lastActivityMs = stat.mtimeMs, lastModel = null;
    let tokens = 0, lastAssistant = null; // running token total + last assistant text (for @@ASK@@)
    let contract = null; // Results Gate — first @@CONTRACT@@ the worker emitted this session
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on('line', (line) => {
      line = line.trim(); if (!line) return;
      let o; try { o = JSON.parse(line); } catch { return; }
      if (o.type === 'ai-title' && o.aiTitle) { title = o.aiTitle; return; }
      if (o.type === 'last-prompt' && o.lastPrompt) { lastPrompt = o.lastPrompt; return; }
      if (o.timestamp) { const ts = Date.parse(o.timestamp); if (!isNaN(ts) && ts > lastActivityMs) lastActivityMs = ts; }
      if (o.type === 'assistant' && o.message) {
        if (o.message.model) lastModel = o.message.model;
        const u = o.message.usage;
        if (u) {
          const iters = Array.isArray(u.iterations) && u.iterations.length ? u.iterations : [u];
          let iT = 0, oT = 0, crT = 0, cwT = 0;
          for (const it of iters) { iT += it.input_tokens || 0; oT += it.output_tokens || 0; crT += it.cache_read_input_tokens || 0; cwT += it.cache_creation_input_tokens || 0; }
          tokens += iT + oT + crT + cwT;
        }
      }
      const content = o.message && o.message.content;
      if (!Array.isArray(content)) return;
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'tool_use' && b.name === 'Agent') {
          const inp = b.input || {};
          agents.set(b.id, { id: b.id, subagentType: inp.subagent_type || null, description: inp.description || null, prompt: inp.prompt || null });
        } else if (b.type === 'tool_result' && b.tool_use_id) {
          results.add(b.tool_use_id);
        } else if (b.type === 'text' && b.text && o.type === 'assistant') {
          lastAssistant = b.text;
          if (!contract && b.text.indexOf(CONTRACT_MARK) >= 0) { const c = parseContract(b.text); if (c) contract = c; }
        }
      }
    });
    rl.on('close', () => {
      const list = [];
      for (const a of agents.values()) { a.done = results.has(a.id); list.push(a); }
      resolve({ title, lastPrompt, lastActivityMs, lastModel, agents: list, tokens, lastAssistant, contract });
    });
    stream.on('error', () => resolve(null));
    rl.on('error', () => resolve(null));
  });

  if (data) {
    transcriptCache.set(file, { key, data });
    if (transcriptCache.size > MAX_TRANSCRIPT_CACHE) transcriptCache.delete(transcriptCache.keys().next().value);
  }
  return data;
}

/* Read a single sub-agent transcript for its task + latest activity. */
async function readAgentTranscript(file) {
  let stat;
  try { stat = await fsp.stat(file); } catch { return null; }
  const key = stat.mtimeMs + ':' + stat.size;
  const cached = agentCache.get(file);
  if (cached && cached.key === key) { agentCache.delete(file); agentCache.set(file, cached); return cached.data; }

  const data = await new Promise((resolve) => {
    let firstUser = null, lastText = null, lastTs = stat.mtimeMs;
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on('line', (line) => {
      line = line.trim(); if (!line) return;
      let o; try { o = JSON.parse(line); } catch { return; }
      if (o.timestamp) { const ts = Date.parse(o.timestamp); if (!isNaN(ts)) lastTs = ts; }
      const c = o.message && o.message.content;
      if (o.type === 'user' && firstUser === null) {
        firstUser = typeof c === 'string' ? c
          : (Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join(' ') : null);
      }
      if (o.type === 'assistant' && Array.isArray(c)) {
        for (const b of c) if (b && b.type === 'text' && b.text && b.text.trim()) lastText = b.text;
      }
    });
    rl.on('close', () => resolve({ task: firstMeaningfulLine(firstUser, 200), activity: firstMeaningfulLine(lastText, 240), ts: lastTs }));
    stream.on('error', () => resolve(null));
    rl.on('error', () => resolve(null));
  });

  if (data) {
    agentCache.set(file, { key, data });
    if (agentCache.size > MAX_AGENT_CACHE) agentCache.delete(agentCache.keys().next().value);
  }
  return data;
}

/* Live background/workflow sub-agents: <projectDir>/<sessionId>/subagents/workflows/<wf>/
 *   journal.jsonl -> started/result per agentId (active = started minus result)
 *   agent-<id>.jsonl -> that agent's task + latest activity */
async function readWorkflowAgents(projectDir, sessionId) {
  const workflowsDir = path.join(projectDir, sessionId, 'subagents', 'workflows');
  let wfDirs;
  try { wfDirs = await fsp.readdir(workflowsDir); } catch { return []; }
  const out = [];
  await Promise.all(wfDirs.map(async (wf) => {
    const wd = path.join(workflowsDir, wf);
    let journal;
    try { journal = await fsp.readFile(path.join(wd, 'journal.jsonl'), 'utf8'); } catch { return; }
    const started = new Set(), done = new Set();
    for (const line of journal.split('\n')) {
      if (!line.trim()) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (!o.agentId) continue;
      if (o.type === 'started') started.add(o.agentId);
      else if (o.type === 'result') done.add(o.agentId);
    }
    await Promise.all([...started].map(async (agentId) => {
      const info = await readAgentTranscript(path.join(wd, `agent-${agentId}.jsonl`));
      if (!info) return;
      // Infer from the agent's own activity first (role-specific), then its task.
      const roleKey = inferRoleKey([info.activity, info.task].filter(Boolean).join(' '));
      out.push({ agentId, isDone: done.has(agentId), roleKey, task: info.task, activity: info.activity, ts: info.ts });
    }));
  }));
  out.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  return out;
}

/* Session's TodoWrite board. */
async function readTodos(sessionId) {
  const dir = path.join(TASKS_DIR, sessionId);
  let files;
  try { files = await fsp.readdir(dir); } catch { return []; }
  const items = [];
  await Promise.all(files.map(async (f) => {
    if (!/^\d+\.json$/.test(f)) return;
    try {
      const o = JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8'));
      if (o && o.subject) items.push({ n: parseInt(f, 10), subject: o.subject, status: o.status || 'pending', activeForm: o.activeForm || null });
    } catch { /* ignore */ }
  }));
  items.sort((a, b) => a.n - b.n);
  return items;
}

/* Live "peek" feed for a session: the tail of its transcript as readable events
 * (what the person just asked, what the agent said, what tools it is running).
 * Reads only the last ~160KB so peeking a huge transcript stays cheap. */
async function sessionPreview(sessionId, { plain = true, limit = 22 } = {}) {
  const tPath = await transcriptPathFor(sessionId);
  if (!tPath) return { events: [], title: null };
  let stat; try { stat = await fsp.stat(tPath); } catch { return { events: [], title: null }; }
  const start = Math.max(0, stat.size - 160 * 1024);
  let title = null;
  const events = [];
  await new Promise((resolve) => {
    let firstLine = true;
    const stream = fs.createReadStream(tPath, { encoding: 'utf8', start });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (firstLine && start > 0) { firstLine = false; return; } // drop partial first line
      firstLine = false;
      line = line.trim(); if (!line) return;
      let o; try { o = JSON.parse(line); } catch { return; }
      if (o.type === 'ai-title' && o.aiTitle) { title = o.aiTitle; return; }
      const ts = o.timestamp ? Date.parse(o.timestamp) : null;
      const c = o.message && o.message.content;
      if (o.type === 'user') {
        const text = typeof c === 'string' ? c
          : (Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join(' ') : '');
        if (text && text.trim() && !/^\s*<(command-|local-command|system-reminder|task-notification)/.test(text)) {
          events.push({ role: 'user', text: clip(text, 8000), ts });
        }
      } else if (o.type === 'assistant' && Array.isArray(c)) {
        for (const b of c) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'text' && b.text && b.text.trim()) events.push({ role: 'assistant', text: clip(b.text, 8000), ts });
          else if (b.type === 'tool_use') events.push({ role: 'tool', text: toolSummary(b), ts });
        }
      }
    });
    rl.on('close', resolve);
    stream.on('error', resolve);
    rl.on('error', resolve);
  });
  // Plain mode (default, for non-technical founders): drop the technical
  // tool-call fluff and show only the readable narration + what was asked.
  const shown = plain ? events.filter((e) => e.role !== 'tool') : events;
  return { title, plain, events: shown.slice(-limit) };
}

/* Quick liveness check for a pid we own (e.g. a remote-control server). */
function pidAlive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

// One `ps` fork per 3s (single-flight), shared by everything that needs process
// liveness. Before this, sessionAlive forked `ps` PER task record PER office scan,
// and the scan ran on every poll + every SSE event — a process-table storm under load.
let psCache = { t: 0, map: new Map(), promise: null };
async function psSnapshot() {
  if (Date.now() - psCache.t < 3000 && psCache.map.size) return psCache.map;
  if (psCache.promise) return psCache.promise;
  psCache.promise = execFileP('ps', ['-axo', 'pid=,command=']).then(({ stdout }) => {
    const m = new Map();
    for (const l of stdout.split('\n')) {
      const t = l.trim(); if (!t) continue;
      const sp = t.indexOf(' ');
      if (sp < 0) continue;
      m.set(Number(t.slice(0, sp)), t.slice(sp + 1));
    }
    psCache = { t: Date.now(), map: m, promise: null };
    return m;
  }).catch(() => { psCache.promise = null; return psCache.map; });
  return psCache.promise;
}

/* Alive AND actually a claude process (defends against PID reuse). */
async function sessionAlive(pid) {
  if (!pid) return true;
  try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
  const cmd = (await psSnapshot()).get(Number(pid));
  if (cmd === undefined) return true; // not in the snapshot (race/perm) — trust the kill(0) probe above
  return cmd.toLowerCase().includes(engine.binaryName);
}

/* ----------------------------------------------------------------------------
 * Launched-task registry (tasks started from the "New Task" button).
 * ------------------------------------------------------------------------- */
function loadTasks() {
  try { const a = JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8')); return Array.isArray(a) ? a : []; }
  catch { return []; }
}
function saveTasks(tasks) {
  try {
    fs.mkdirSync(FLEET_DIR, { recursive: true });
    const tmp = TASKS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(tasks, null, 2));
    fs.renameSync(tmp, TASKS_FILE);
  } catch (e) { console.error('saveTasks failed:', e.message); }
}

/* Serialize every read-modify-write of tasks.json so concurrent launches, stops
 * and the poll loop can't clobber each other (lost-update race). */
let tasksChain = Promise.resolve();
function withTasks(mutator) {
  const run = tasksChain.then(async () => {
    const tasks = loadTasks();
    const result = await mutator(tasks);
    saveTasks(tasks);
    // NOTE: no broadcast here — a blanket broadcast on every task write created a
    // self-sustaining loop (poll → collectOffice writes tasks.json → broadcast →
    // client refetches → poll). Lifecycle sites broadcast('task', {taskId}) explicitly.
    return result;
  });
  tasksChain = run.then(() => {}, () => {}); // keep the chain alive after errors
  return run;
}

function deriveTitle(task) {
  const line = String(task).replace(/\s+/g, ' ').trim();
  return line.length > 48 ? line.slice(0, 47).trimEnd() + '…' : line;
}

/* Custom cubicle names the user typed in New Task / Add Task. */
function loadJSON(file, fallback) { try { const v = JSON.parse(fs.readFileSync(file, 'utf8')); return v == null ? fallback : v; } catch { return fallback; } }
function saveJSON(file, val) { try { fs.mkdirSync(FLEET_DIR, { recursive: true }); const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(val, null, 2)); fs.renameSync(tmp, file); } catch (e) { console.error('save failed', file, e.message); } }
/* ── Desk identity (ASK 4/5) ────────────────────────────────────────────────
 * A "desk" is this office run. It gets ONE stable id (generated on first load) and,
 * optionally, the founder's name — so the UI can greet them. Branding is always
 * "Founders Office". Persisted server-side in desk.json; the client also mirrors to localStorage. */
function loadDesk() {
  const v = loadJSON(DESK_FILE, null);
  const d = (v && typeof v === 'object') ? v : {};
  if (!d.deskId) { d.deskId = 'desk_' + crypto.randomUUID().slice(0, 8); d.createdAt = d.createdAt || Date.now(); saveJSON(DESK_FILE, d); }
  return d;
}
function saveDesk(patch) {
  const d = loadDesk();
  if (patch && typeof patch === 'object') {
    if (typeof patch.founderName === 'string') d.founderName = patch.founderName.trim().slice(0, 60);
  }
  d.updatedAt = Date.now();
  saveJSON(DESK_FILE, d);
  return d;
}

/* ── Ephemeral milestone logbook (ASK 5) ────────────────────────────────────
 * One markdown note per desk under desk-notes/<deskId>.md. Every milestone the office
 * already emits (launch / deliver / snag — see officeLog) gets appended as a timestamped
 * line. The note is EPHEMERAL: when the desk is cleared it's deleted. Deliverable FILES
 * are never touched — only this log. */
function deskNotePath(deskId) { return path.join(DESK_NOTES_DIR, String(deskId || '').replace(/[^a-zA-Z0-9_-]/g, '') + '.md'); }
function logMilestone(kind, text, meta) {
  try {
    const d = loadDesk();
    fs.mkdirSync(DESK_NOTES_DIR, { recursive: true });
    const p = deskNotePath(d.deskId);
    if (!fs.existsSync(p)) {
      const who = 'Founders Office';
      fs.writeFileSync(p, '# ' + who + ' — desk log\n\nDesk `' + d.deskId + '` · started ' + new Date(d.createdAt || Date.now()).toLocaleString() + '\n\n');
    }
    const stamp = new Date().toLocaleString();
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    fs.appendFileSync(p, '- **' + stamp + '** [' + (kind || 'note') + '] ' + clean + '\n');
  } catch (e) { /* logging must never break the office */ }
}
function clearDeskNote() {
  try { const d = loadDesk(); const p = deskNotePath(d.deskId); if (fs.existsSync(p)) { fs.unlinkSync(p); return true; } } catch { /* */ }
  return false;
}

function loadNames() { const v = loadJSON(NAMES_FILE, {}); return (v && typeof v === 'object') ? v : {}; }
// Founder-set names live in their own file so auto-generation (launch/classify) can never
// clobber a rename. Applied AFTER loadNames everywhere a cubicle name is resolved.
function loadFounderNames() { const v = loadJSON(FOUNDER_NAMES_FILE, {}); return (v && typeof v === 'object') ? v : {}; }
function setSessionName(sessionId, name) {
  name = String(name || '').trim().slice(0, 80);
  if (!sessionId || !name) return;
  const names = loadNames(); names[sessionId] = name; saveJSON(NAMES_FILE, names);
}

/* Dismissed cabins: sessionIds the founder chose to hide from the office. This
 * only HIDES the cubicle — it never kills the underlying process (a terminal
 * session belongs to the terminal that started it). Keyed by sessionId so a
 * dismissed session stays hidden across polls even while it keeps running. */
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function loadDismissed() { const v = loadJSON(DISMISSED_FILE, {}); return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {}; }

/* App-managed config — the founder never touches a flag; the office owns models
 * and the MCP allowlist. Deep-merged over defaults. No per-cabin budgets and no
 * dollar accounting: the office shows subscription USAGE (percent used), never
 * an API bill. */
const DEFAULT_OFFICE_CONFIG = {
  version: 1,
  // Stored as engine-neutral TIER names (worker/chat/deep/fast); the engine maps each
  // tier to its native model id (engine.modelMap). A founder can remap a purpose to a
  // different tier (e.g. chat:'deep'); no engine-specific model id ever lives here.
  models: { worker: 'worker', chat: 'chat', deep: 'deep', fast: 'fast' },
  effortDefault: 'high', // QUALITY OVER TOKENS: work/build tasks reason at high depth by default (founder accepts more tokens for quality). Chat quick-replies use their own path (askCubicle) and are unaffected.
  mcpAllowlist: [], // EMPTY = ALL connectors allowed (founder-facing spawns inherit every connected MCP server). A non-empty list narrows to just those connector names.
  idleWorkerTimeoutMin: 20,
  showTerminals: false, // show the founder's own terminal `claude` sessions as cabins? off by default
  askModeEnabled: true, // "do by default, @btw to ask" — when off, the channel is do-only (marker & toggle inert)
  // Founder-channel morning brief (spec §4.1/§6): one honest read each weekday morning.
  // enabled = default ON, one-tap off. hour = local wall-clock hour (0–23) to fire at.
  founderBrief: { enabled: true, hour: 8 },
};
function deepMerge(base, over) {
  if (!over || typeof over !== 'object') return base;
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const k of Object.keys(over)) {
    const b = base ? base[k] : undefined, o = over[k];
    out[k] = (o && typeof o === 'object' && !Array.isArray(o) && b && typeof b === 'object' && !Array.isArray(b)) ? deepMerge(b, o) : o;
  }
  return out;
}
let _cfgCache = { at: 0, data: null };
function loadOfficeConfig() {
  if (_cfgCache.data && Date.now() - _cfgCache.at < 3000) return _cfgCache.data;
  const data = deepMerge(DEFAULT_OFFICE_CONFIG, loadJSON(OFFICE_CONFIG_FILE, {}));
  // effortDefault is APP-GOVERNED, never trusted from disk: earlier 0.2.x builds persisted
  // the full merged config, freezing "medium" into every existing user's office.json. Force
  // the current app default so the quality-over-tokens fix reaches existing users too (there
  // is no UI to set this, so a persisted value can only be a stale default, never deliberate).
  data.effortDefault = DEFAULT_OFFICE_CONFIG.effortDefault;
  _cfgCache = { at: Date.now(), data };
  return data;
}
function saveOfficeConfig(patch) {
  const merged = deepMerge(loadOfficeConfig(), patch || {});
  merged.version = 1;
  merged.effortDefault = DEFAULT_OFFICE_CONFIG.effortDefault; // keep cache correct (app-governed)
  _cfgCache = { at: Date.now(), data: merged };
  // Never persist effortDefault, so the app DEFAULT always governs going forward (a future
  // default change reaches every user, not just brand-new installs).
  const onDisk = { ...merged }; delete onDisk.effortDefault;
  saveJSON(OFFICE_CONFIG_FILE, onDisk);
  return merged;
}
/* ---- WP-23: subscription-lapse read-only mode -------------------------------
 * When the engine reports an auth-kind error or a hard quota exhaustion (no reset
 * window), the office goes read-only: new tasks are refused with a plain message,
 * but history, files, boards, and Settings stay fully usable. Any successful auth
 * check clears it. officeState is persisted in the office config (office.json). */
function getOfficeState() { try { return loadOfficeConfig().officeState || 'active'; } catch { return 'active'; } }
function readOnlyMessage() {
  const acct = (engine && engine.displayName) || 'your';
  return `Your ${acct} plan isn't active, so your team can't take new work. Everything you've made is still here. Renew your plan — or switch engines in Settings if you pay for the other one.`;
}
function enterReadOnlyMode(reason) {
  if (getOfficeState() === 'read-only') return;
  try { saveOfficeConfig({ officeState: 'read-only', officeStateReason: reason || 'auth', officeStateAt: Date.now() }); } catch { /* */ }
  try { broadcast('office', { officeState: 'read-only', reason: reason || 'auth' }); } catch { /* */ }
  console.warn('[office] entered read-only mode (' + (reason || 'auth') + ')');
}
function clearReadOnlyMode() {
  if (getOfficeState() !== 'read-only') return;
  try { saveOfficeConfig({ officeState: 'active', officeStateReason: null }); } catch { /* */ }
  try { broadcast('office', { officeState: 'active' }); } catch { /* */ }
  console.log('[office] cleared read-only mode');
}

// Which engine-native model id to use for a purpose (worker/chat/deep/fast). The
// office config stores a TIER name per purpose; the engine maps tier → id. An older
// office.json may still hold a raw model id as the value — map it back to its tier
// in-place (unknown ids default to 'worker'). Null → CLI default.
const MODEL_TIERS = ['worker', 'chat', 'deep', 'fast'];
function pickModel(purpose) {
  const m = loadOfficeConfig().models || {};
  let tier = m[purpose];
  if (tier && !MODEL_TIERS.includes(tier)) tier = engine.modelIdToTier(tier) || 'worker';
  if (!MODEL_TIERS.includes(tier)) tier = MODEL_TIERS.includes(purpose) ? purpose : null;
  return (tier && engine.modelMap[tier]) || null;
}
// One-time in-place upgrade: rewrite any office.json models value that is still a raw
// model id into its tier name, so the stored config is engine-neutral going forward.
function upgradeOfficeModels() {
  try {
    const cfg = loadOfficeConfig();
    const m = cfg.models || {};
    let changed = false;
    const next = {};
    for (const p of MODEL_TIERS) {
      let v = m[p];
      if (v && !MODEL_TIERS.includes(v)) { const t = engine.modelIdToTier(v) || 'worker'; if (t !== v) { console.log('[office] upgraded models.' + p + ' "' + v + '" -> tier "' + t + '"'); v = t; changed = true; } }
      next[p] = MODEL_TIERS.includes(v) ? v : p;
    }
    if (changed) saveOfficeConfig({ models: next });
  } catch (e) { console.warn('upgradeOfficeModels skipped:', e && e.message); }
}
upgradeOfficeModels();

// One-time in-place cleanup: earlier builds froze effortDefault (usually "medium") into
// office.json. It is app-governed now, so drop any persisted copy — saveOfficeConfig strips
// it on write, so a single save with the raw key present self-heals the file to app default.
function upgradeOfficeEffort() {
  try {
    const raw = loadJSON(OFFICE_CONFIG_FILE, {});
    if (raw && typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, 'effortDefault')) {
      saveOfficeConfig({}); // rewrites without effortDefault
      console.log('[office] removed stale persisted effortDefault "' + raw.effortDefault + '"; app default now governs');
    }
  } catch (e) { console.warn('upgradeOfficeEffort skipped:', e && e.message); }
}
upgradeOfficeEffort();

// Connector inheritance for FOUNDER-FACING spawns (the read-only @btw ask + side-chat).
// These used to pass `--strict-mcp-config --mcp-config {"mcpServers":{}}`, which BLINDED
// them to every connected connector (Slack, Gmail, Drive, QuickBooks, …) — so a founder
// asking "what's in Slack?" got "no connector". Now they INHERIT the founder's real MCP
// config, exactly like worker launches already do. Config lever: office.json mcpAllowlist —
// EMPTY (the default) means ALL connectors allowed, so the founder gets everything; a
// non-empty list narrows to just those connectors by rebuilding a strict config from the
// connector cache. Returns the CLI args to splice into a spawn (empty = inherit all).
function mcpInheritArgs() {
  const allow = (loadOfficeConfig().mcpAllowlist || []).map((s) => String(s || '').trim()).filter(Boolean);
  if (!allow.length) return []; // empty = ALL: inherit the founder's real MCP config
  const servers = {};
  for (const s of (mcpCache.data || [])) {
    if (!allow.includes(s.name)) continue;
    if (s.transport === 'http') servers[s.name] = { type: 'http', url: s.endpoint };
    else { const p = String(s.endpoint || '').split(/\s+/).filter(Boolean); if (p.length) servers[s.name] = { command: p[0], args: p.slice(1) }; }
  }
  // Cold cache / nothing resolved → inherit all rather than blind the founder. Capability wins.
  if (!Object.keys(servers).length) return [];
  return ['--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: servers })];
}
// Engine-neutral form of mcpInheritArgs for engine.oneShot: returns 'all' (inherit the
// founder's real connectors), or { servers } to narrow. Each engine renders it its own
// way (Claude → --strict-mcp-config flags; Codex → config.toml). Same allowlist logic.
function mcpInheritDescriptor() {
  const allow = (loadOfficeConfig().mcpAllowlist || []).map((s) => String(s || '').trim()).filter(Boolean);
  if (!allow.length) return 'all';
  const servers = {};
  for (const s of (mcpCache.data || [])) {
    if (!allow.includes(s.name)) continue;
    if (s.transport === 'http') servers[s.name] = { type: 'http', url: s.endpoint };
    else { const p = String(s.endpoint || '').split(/\s+/).filter(Boolean); if (p.length) servers[s.name] = { command: p[0], args: p.slice(1) }; }
  }
  if (!Object.keys(servers).length) return 'all';
  return { servers };
}

// Founder-facing READ spawns (concierge, @btw asides, ask-a-team) run headless, so a
// permission PROMPT can't be answered — it auto-DENIES, which silently blocked every
// connector read and made the office say "not connected" even though the tool was right
// there. Fix: run these read paths with bypassPermissions so reads (email/Slack/Drive/
// books) actually execute — but HARD-BLOCK, at the CLI, everything that could send, post,
// spend, delete, or modify. So the founder channel can LOOK at everything and CHANGE
// nothing; anything outbound stays gated to a real task with the founder's OK (guardrail).
const FOUNDER_READ_DENY_TOOLS = [
  'Task', 'Agent', 'Write', 'Edit', 'NotebookEdit', 'Bash',
  // Outlook / Microsoft 365 — send / draft / delete / modify / calendar writes / SharePoint writes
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
  // Slack — anything that posts
  'mcp__claude_ai_Slack__slack_send_message', 'mcp__claude_ai_Slack__slack_send_message_draft',
  'mcp__claude_ai_Slack__slack_schedule_message', 'mcp__claude_ai_Slack__slack_create_canvas',
  'mcp__claude_ai_Slack__slack_update_canvas',
  // QuickBooks — anything that spends / bills / mutates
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
// Read-only sandbox for founder-facing spawns: connectors readable, all mutations blocked.
function founderReadArgs() {
  return ['--permission-mode', 'bypassPermissions', '--disallowedTools', FOUNDER_READ_DENY_TOOLS.join(',')];
}

/* ---- Claude Code ACCOUNT auth: status + one-click sign-in (drives the office banner).
 * When the worker's Claude session expires, the office shows a single "Log in" button
 * that opens Claude's own browser OAuth (email pre-filled) — no terminal, least clicks. */
let authState = { loggedIn: null, email: null, plan: null, at: 0 }; // loggedIn:null = unknown (never nag on unknown)
const AUTH_TTL = 15 * 1000; // re-check sign-in every 15s so the wall appears fast after a logout
function authSnapshot() {
  return { loggedIn: authState.loggedIn, email: authState.email || (loadOfficeConfig().lastAuthEmail || null), plan: authState.plan };
}
async function claudeAuthStatus(force) {
  if (!force && authState.loggedIn !== null && Date.now() - authState.at < AUTH_TTL) return authSnapshot();
  // The engine owns the CLI shape + JSON parse; server keeps the office-side cache.
  let s; try { s = await engine.auth.status(); } catch { s = { loggedIn: null, email: null, plan: null }; }
  if (s && typeof s.loggedIn === 'boolean') {
    authState = { loggedIn: s.loggedIn, email: s.email || authState.email || null, plan: s.plan || null, at: Date.now() };
    if (authState.loggedIn && authState.email && loadOfficeConfig().lastAuthEmail !== authState.email) { try { saveOfficeConfig({ lastAuthEmail: authState.email }); } catch { /* */ } }
    if (authState.loggedIn) clearReadOnlyMode(); // WP-23: a good auth check restores normal mode
    // WP-23: on engines with no interactive login wall (Codex), an explicit signed-out
    // state is a lapse → go read-only. Claude keeps its existing login-wall UX (unchanged).
    if (authState.loggedIn === false && !engine.capabilities.liveControlChannel) enterReadOnlyMode('auth');
  } else {
    authState = { ...authState, at: Date.now() }; // unknown (CLI missing/ENOENT/timeout) → stay "unknown", never a false "signed out"
  }
  return authSnapshot();
}
// One click: open Claude's OAuth in the browser with the email pre-filled (fewest keystrokes).
// Detached — it runs its own local callback and finishes on its own; we just re-poll status.
// ONE-STEP (founder): if Claude Code is already signed in on this computer, clicking "Log in"
// must simply USE that existing CLI session — no browser round-trip, no authorize screen, no
// code step. A FRESH forced status check decides this BEFORE we ever spawn the OAuth child; only
// a genuine signed-out state falls through to the real sign-in flow (browser + copyable link +
// code-paste fallback, all unchanged). Claude-only path; Codex has no login wall (unaffected).
async function claudeLogin() {
  try {
    const a = await claudeAuthStatus(true);
    if (a && a.loggedIn === true) {
      recordConsent(a.email);                 // keep the per-account authorize memory consistent — no extra screen
      return { ok: true, already: true, loggedIn: true, email: a.email || null };
    }
  } catch { /* fall through to the real sign-in flow — never strand the founder */ }
  const email = loadOfficeConfig().lastAuthEmail || authState.email || null;
  // The INSTANT the CLI prints an OAuth URL, best-effort auto-open it with our own
  // cross-platform opener (covers Windows, where the CLI's own browser-open commonly fails).
  // Auto-open is best-effort — the on-screen copyable link (loginUrl) is the guarantee.
  const onUrl = (u) => { try { openBrowserUrl(u); } catch { /* copy link still shows */ } };
  const r = engine.auth.login({ email }, { onUrl });
  authState.at = 0; // re-check soon so the wall clears the moment they finish
  const st = (engine.auth.loginStatus && engine.auth.loginStatus()) || {};
  return { ok: !!(r && r.ok), started: !!(r && (r.started || r.ok)), email: email || null, loginUrl: st.url || null, error: (r && r.error) || null };
}
// Status poll for the login wall — returns the captured OAuth URL (null until the CLI prints
// it) + whether we're now signed in. Mirrors /api/vercel/login/status and the design-login poll.
let _claudeAutoOpenedUrl = null; // guard so we auto-open a captured URL AT MOST ONCE (no tab spam)
async function claudeLoginStatus() {
  const st = (engine.auth.loginStatus && engine.auth.loginStatus()) || {};
  // Belt-and-braces auto-open: if a URL surfaced but the capture-time open didn't land (e.g.
  // the onUrl callback raced ahead of it), open it EXACTLY once here. Never on every poll.
  if (st.url && st.url !== _claudeAutoOpenedUrl) { _claudeAutoOpenedUrl = st.url; try { openBrowserUrl(st.url); } catch { /* copy link still shows */ } }
  let loggedIn = authState.loggedIn === true;
  try { const a = await claudeAuthStatus(false); loggedIn = a.loggedIn === true; } catch { /* */ }
  return { ok: true, inProgress: !!st.inProgress, loginUrl: st.url || null, done: !!st.done, error: st.error || null, loggedIn };
}
// OPTIONAL code-paste fallback for the sign-in wall. Claude's login sometimes returns an
// authorization CODE the user must paste back (when the localhost browser callback can't
// auto-complete — reported on Windows, also possible on Mac). We forward it to the live
// `claude auth login` child's stdin via engine.auth.submitLoginCode — mirrors submitDesignCode.
// The existing /api/claude/login/status + /api/claude/auth poll then latches success exactly like
// the normal browser flow. ADDITIVE: the browser flow and "check again" are untouched.
function claudeLoginCode(code) {
  const c = String(code == null ? '' : code).trim();
  if (!c) return { ok: false, error: 'Paste the code from the sign-in page first.' };
  // Login codes have no whitespace; allow any other characters (Claude codes can include #, /, =,
  // -, _). Reject only empty/whitespace-bearing/oversized input so we never inject a newline.
  if (!/^\S{4,4096}$/.test(c)) return { ok: false, error: 'That doesn’t look like a valid code — copy the whole code and try again.' };
  if (!engine.auth || typeof engine.auth.submitLoginCode !== 'function') {
    return { ok: false, error: 'Code sign-in isn’t available for this engine.' };
  }
  const r = engine.auth.submitLoginCode(c);
  if (r && r.ok) return { ok: true, submitted: true };
  const noFlow = r && /no active sign-in/.test(r.error || '');
  return { ok: false, error: noFlow
    ? 'The sign-in isn’t waiting for a code right now. Click “Log in” to start again, then paste the code.'
    : 'Couldn’t submit the code — click “Log in” and try again.' };
}

/* ---- First-run AUTHORIZE / CONSENT gate --------------------------------------
 * A fresh machine that ALREADY has Claude Code signed in used to be adopted
 * silently by the office (the desktop install gate is a no-op when `claude`
 * resolves, and the renderer only walls on an explicit signed-OUT). Founder ask:
 * "at least ask the user to authorize." So: on first run we detect the signed-in
 * identity and require an explicit click before the office proceeds. The consent
 * is recorded per-email in office.json (authorizedEmail) so normal launches skip
 * it. consentStatus() reports whether the CURRENT signed-in email has consented. */
async function consentStatus() {
  const auth = await claudeAuthStatus(false).catch(() => ({ loggedIn: null, email: null, plan: null }));
  const authorizedEmail = loadOfficeConfig().authorizedEmail || null;
  // Only meaningful when actually signed in. Unknown/ signed-out are handled by
  // the login wall, never by the consent gate (never strand a founder on a bad probe).
  const needed = auth.loggedIn === true && (!authorizedEmail || authorizedEmail !== auth.email);
  return { needed, loggedIn: auth.loggedIn, email: auth.email || null, plan: auth.plan || null, authorizedEmail };
}
function recordConsent(email) {
  const e = (email && /^[^@\s]+@[^@\s]+$/.test(email)) ? email : (authState.email || null);
  saveOfficeConfig({ authorizedEmail: e, authorizedAt: Date.now() });
  return { ok: true, authorizedEmail: e };
}
/* "Use a different account": open Claude's browser login WITHOUT pre-filling the
 * current email so the founder can pick/add another account. Non-destructive (no
 * logout) — the OAuth flow lets them choose. Renderer re-polls auth + re-shows the
 * consent card with whatever identity results. */
function claudeSwitchAccount() {
  const onUrl = (u) => { try { openBrowserUrl(u); } catch { /* copy link still shows */ } };
  const r = engine.auth.switchAccount({ onUrl });
  authState.at = 0;
  const st = (engine.auth.loginStatus && engine.auth.loginStatus()) || {};
  return { ok: !!(r && r.ok), started: !!(r && (r.started || r.ok)), loginUrl: st.url || null, error: (r && r.error) || null };
}

/* ---- WP-18/19/21: engine chooser + installer handshake ---------------------
 * The desktop wrapper (and the in-app dev chooser) drive engine choice, install
 * detection, sign-in and switching through a small stable HTTP API. Everything
 * engine-specific stays behind lib/engine — these helpers only orchestrate.
 *
 * ROLLOUT (Part D): existing users are silently mapped to engine=claude on the
 * first launch after update and NEVER see the chooser. A truly fresh install
 * leaves the engine key absent so the chooser appears. We distinguish the two by
 * prior office state (office.json exists) and stamp a one-time `engineRolloutDone`
 * marker so that later deleting only the `engine` key (the tester's trigger) does
 * NOT re-map to claude — it correctly re-shows the chooser. */
function ensureEngineRollout() {
  try {
    // Read the RAW config file, not readConfig() — readConfig() swallows a parse error
    // into `{}`, which would look identical to "no engine key" and silently migrate a
    // founder who has ALREADY chosen an engine (e.g. codex). That exact clobber bites
    // when a second office instance (the installed desktop app) is mid-writing the shared
    // config.json: a founder on OpenAI must NEVER be flipped back to Claude by a restart.
    let raw = null;
    try { raw = fs.readFileSync(engineLib.CONFIG_FILE, 'utf8'); } catch { raw = null; }
    if (raw != null && raw.trim()) {
      let parsed; try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
      if (parsed === undefined) return;            // present but unreadable → do NOT touch (never clobber on a bad read)
      if (parsed && parsed.engine) return;         // explicit choice → NEVER overwrite it
      if (parsed && parsed.engineRolloutDone) return; // one-time migration already ran → show the chooser, don't re-map
    }
    // Only here: no config file at all, OR a valid config with no engine key and no marker.
    const existingUser = fs.existsSync(OFFICE_CONFIG_FILE); // office.json = prior setup
    if (existingUser) {
      engineLib.writeConfig({ engine: 'claude', engineRolloutDone: true });
      console.log('[engine] existing user silently mapped to engine=claude (rollout)');
    }
    // fresh install → leave the engine key absent so the chooser appears
  } catch (e) { console.warn('[engine] rollout check failed:', e.message); }
}

// Login progress is per-engine and in-memory (the browser OAuth finishes out of band;
// we just re-poll auth). One flight at a time is all the chooser needs.
let engineLoginState = { inProgress: false, engine: null, at: 0, url: null, code: null };

// Is any office task currently running? Used to refuse an engine switch mid-task.
async function anyTaskRunning() {
  try {
    for (const t of loadTasks()) {
      if (!t.finishedAt && !t.stoppedAt && t.pid && await sessionAlive(t.pid)) return true;
    }
  } catch { /* */ }
  return false;
}

// Probe a SPECIFIC engine's install + auth state (defaults to the CHOSEN engine from
// config, which is what the chooser/SCREEN-2 needs after a choice is written but before
// the app restarts onto it). Honest reporting only — never shell-installs anything.
async function engineInstallStatus(name) {
  const target = name || engineLib.engineChoice().name;
  let mod; try { mod = engineLib.moduleFor(target); } catch { mod = engine; }
  const dn = (mod && mod.displayName) || 'your engine';
  let installed = false, version = null;
  try { version = await mod.version(); installed = !!version; }
  catch { installed = false; version = null; }
  if (!installed) {
    // The CLI itself is the Electron wrapper's job to install — we only report honestly.
    return { engine: target, displayName: dn, installed: false, version: null, authed: false, loginInProgress: false, status: 'needs-install', errorKind: 'needs-install' };
  }
  let s; try { s = await mod.auth.status(); } catch { s = { loggedIn: null, email: null, plan: null }; }
  const authed = s && s.loggedIn === true;
  const loginInProgress = engineLoginState.inProgress && engineLoginState.engine === target;
  let status;
  if (authed) status = 'ready';
  else if (loginInProgress) status = 'signing-in';
  else status = 'needs-login';
  if (authed && engineLoginState.engine === target) engineLoginState = { inProgress: false, engine: null, at: 0, url: null, code: null };
  return { engine: target, displayName: dn, installed: true, version, authed, loginInProgress, status, errorKind: null, email: (s && s.email) || null, plan: (s && s.plan) || null };
}

/* ---- Vercel deploy ACCOUNT auth: mirrors the Claude sign-in pattern above so the
 * office can show a one-click "Connect Vercel" flow. loggedIn:null = unknown (CLI
 * missing or transient error) → never a false "signed out" nag; cliMissing lets the
 * UI hint the founder to install the Vercel CLI. */
let vercelState = { loggedIn: null, user: null, cliMissing: false, at: 0 };
const VERCEL_TTL = 30 * 1000;
// Resolve a single-string `vercel` launcher that is RUNNABLE on a node-less machine: prefer the
// bun-backed wrapper (runs vc.js through bun), then an already-exported bun-backed VERCEL_BIN,
// then bare 'vercel' on PATH. Never returns the node-shebang symlink as a standalone command.
function vercelBin() {
  try { const w = ensureVercelBunWrapper(); if (w) return w; } catch { /* */ }
  try { if (process.env.VERCEL_BIN && fs.existsSync(process.env.VERCEL_BIN)) return process.env.VERCEL_BIN; } catch { /* */ }
  return 'vercel';
}
// Resolve an executable's absolute path on PATH (or '' if absent). Used to pick bun/npm/node.
function binOnPath(name) {
  try {
    const r = require('child_process').spawnSync(
      process.platform === 'win32' ? 'where' : 'command',
      process.platform === 'win32' ? [name] : ['-v', name],
      { encoding: 'utf8', timeout: 4000, shell: process.platform !== 'win32' });
    return r && r.status === 0 ? (String(r.stdout || '').trim().split('\n')[0].trim() || '') : '';
  } catch { return ''; }
}
// Write (once, idempotent) a tiny launcher that runs the managed vc.js THROUGH bun, and export
// it as VERCEL_BIN. This Mac has NO `node`, so the CLI's own `#!/usr/bin/env node` shebang fails;
// the agent DEPLOY worker invokes `"$VERCEL_BIN" …` directly, so VERCEL_BIN must be a bun-backed
// launcher, not the node-shebang symlink. Returns the wrapper path (and sets VERCEL_BIN) or ''.
// NOTE: this NEVER installs anything — it only wires up an already-present managed install.
function ensureVercelBunWrapper() {
  try {
    const bun = binOnPath('bun'); if (!bun) return '';
    const managedDir = path.join(engine.paths.homeDir, 'local', 'office-vercel');
    const entry = path.join(managedDir, 'node_modules', 'vercel', 'dist', 'vc.js');
    if (!fs.existsSync(entry)) return '';
    const win = process.platform === 'win32';
    const wpath = path.join(managedDir, win ? 'vercel-bun.cmd' : 'vercel-bun');
    const body = win ? `@echo off\r\n"${bun}" "${entry}" %*\r\n` : `#!/bin/sh\nexec "${bun}" "${entry}" "$@"\n`;
    try {
      let cur = ''; try { cur = fs.readFileSync(wpath, 'utf8'); } catch { /* */ }
      if (cur !== body) { fs.writeFileSync(wpath, body); if (!win) fs.chmodSync(wpath, 0o755); }
    } catch { /* */ }
    if (fs.existsSync(wpath)) { process.env.VERCEL_BIN = wpath; return wpath; }
  } catch { /* */ }
  return '';
}
// HOW to run the installed Vercel CLI WITHOUT assuming system node. The CLI is a Node program
// (shebang `#!/usr/bin/env node`), so its `.bin/vercel` symlink only runs where `node` is on PATH
// (the packaged Electron app ships one). Our host — and many user machines — have ONLY bun, so we
// run the CLI's JS entry (vercel/dist/vc.js) THROUGH bun, which executes it fine with no node.
// Returns { cmd, pre } to spawn as cmd + pre + userArgs, or null when no CLI is installed at all.
function vercelLauncher() {
  const name = process.platform === 'win32' ? 'vercel.cmd' : 'vercel';
  const managedDir = path.join(engine.paths.homeDir, 'local', 'office-vercel');
  const managedBin = path.join(managedDir, 'node_modules', '.bin', name);
  const managedEntry = path.join(managedDir, 'node_modules', 'vercel', 'dist', 'vc.js');
  const bun = binOnPath('bun');
  // PREFER bun running the JS entry — zero dependency on system node (the robust default).
  // Also (re)wire the bun-backed VERCEL_BIN wrapper so deploy workers resolve the CLI via bun.
  if (bun) {
    try { if (fs.existsSync(managedEntry)) { ensureVercelBunWrapper(); return { cmd: bun, pre: [managedEntry] }; } } catch { /* */ }
    const vb = process.env.VERCEL_BIN;
    try { if (vb && /\.js$/.test(vb) && fs.existsSync(vb)) return { cmd: bun, pre: [vb] }; } catch { /* */ }
  }
  // No bun (or no JS entry found): run a directly-executable launcher (needs node on PATH).
  try { if (process.env.VERCEL_BIN && fs.existsSync(process.env.VERCEL_BIN)) return { cmd: process.env.VERCEL_BIN, pre: [] }; } catch { /* */ }
  try { if (fs.existsSync(managedBin)) return { cmd: managedBin, pre: [] }; } catch { /* */ }
  if (binOnPath('vercel')) return { cmd: 'vercel', pre: [] };
  return null; // nothing installed yet
}
/* ---- One-tap Vercel install (no terminal, no npm, no command shown to the user) ----
 * The connector card's "Install & Sign In" button POSTs /api/vercel/install; we install the CLI
 * in the BACKGROUND into the app-managed dir using bun (the only tool our users reliably have),
 * then the client auto-starts the device sign-in. State is polled via /api/vercel/install/status
 * so the card can flip Installing… → Sign in to finish → Connected live. Idempotent. */
let vercelInstallState = { status: 'idle', message: null, at: 0 }; // idle | installing | done | error
let vercelInstallChild = null;
function vercelInstallSnapshot() { return { status: vercelInstallState.status, message: vercelInstallState.message }; }
// Install `vercel` into the user-writable managed dir, headless. Calls done(ok, codeTag). Prefers
// bun (`bun add vercel`, cwd=managedDir); falls back to npm only if bun is somehow absent.
function installManagedVercel(done) {
  const cp = require('child_process');
  const managedDir = path.join(engine.paths.homeDir, 'local', 'office-vercel');
  const name = process.platform === 'win32' ? 'vercel.cmd' : 'vercel';
  const managedBin = path.join(managedDir, 'node_modules', '.bin', name);
  const managedEntry = path.join(managedDir, 'node_modules', 'vercel', 'dist', 'vc.js');
  try { fs.mkdirSync(managedDir, { recursive: true }); } catch { /* */ }
  const bun = binOnPath('bun');
  const npm = binOnPath('npm');
  let child;
  try {
    if (bun) {
      try { const pj = path.join(managedDir, 'package.json'); if (!fs.existsSync(pj)) fs.writeFileSync(pj, JSON.stringify({ name: 'office-vercel', private: true })); } catch { /* */ }
      child = cp.spawn(bun, ['add', 'vercel'], { cwd: managedDir, env: process.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } else if (npm) {
      const npmName = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      child = cp.spawn(npmName, ['install', 'vercel', '--prefix', managedDir, '--no-audit', '--no-fund', '--loglevel', 'error'], { env: process.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], shell: process.platform === 'win32' });
    } else {
      done(false, 'needs-tool'); return null;
    }
  } catch { done(false, 'spawn-failed'); return null; }
  if (child.stderr) child.stderr.on('data', () => { /* drained; never surfaced raw */ });
  child.on('error', () => done(false, 'spawn-failed'));
  child.on('exit', (code) => {
    let ok = false;
    try { ok = code === 0 && (fs.existsSync(managedEntry) || fs.existsSync(managedBin)); } catch { ok = false; }
    if (ok) {
      // Export a bun-backed VERCEL_BIN so vercelLauncher()/deploy workers resolve the CLI via bun
      // with no restart — never the node-shebang symlink (this machine has no node).
      try { ensureVercelBunWrapper(); } catch { /* */ }
      vercelState.at = 0; // force a fresh whoami next poll
    }
    done(ok, ok ? null : 'install-failed');
  });
  return child;
}
function vercelInstall() {
  // Already installed (seed finished, or a prior tap) → report done immediately; client signs in.
  if (vercelLauncher()) { vercelInstallState = { status: 'done', message: null, at: Date.now() }; return { ok: true, already: true, ...vercelInstallSnapshot() }; }
  if (vercelInstallState.status === 'installing' && vercelInstallChild) return { ok: true, already: false, ...vercelInstallSnapshot() };
  vercelInstallState = { status: 'installing', message: null, at: Date.now() };
  vercelInstallChild = installManagedVercel((ok, tag) => {
    vercelInstallChild = null;
    if (ok) { vercelInstallState = { status: 'done', message: null, at: Date.now() }; }
    else {
      const msg = tag === 'needs-tool'
        ? 'We couldn’t set up deploys automatically on this computer. Your team can still deploy for you — just ask in a channel.'
        : 'Something went wrong setting up deploys. Let’s try that again.';
      vercelInstallState = { status: 'error', message: msg, at: Date.now() };
    }
  });
  return { ok: vercelInstallState.status !== 'error', already: false, ...vercelInstallSnapshot() };
}
function vercelInstallStatus() {
  // If the install finished but the child-exit adopt hasn't been reflected yet, confirm by resolve.
  if (vercelInstallState.status === 'installing' && vercelLauncher()) vercelInstallState = { status: 'done', message: null, at: Date.now() };
  return vercelInstallSnapshot();
}
function vercelSnapshot() { return { loggedIn: vercelState.loggedIn, user: vercelState.user, cliMissing: vercelState.cliMissing, at: vercelState.at }; }
async function vercelAuthStatus(force) {
  if (!force && vercelState.loggedIn !== null && Date.now() - vercelState.at < VERCEL_TTL) return vercelSnapshot();
  const L = vercelLauncher();
  if (!L) { vercelState = { loggedIn: null, user: null, cliMissing: true, at: Date.now() }; return vercelSnapshot(); } // no CLI resolvable → "Install and Connect"
  // RUNNABILITY GATE: "installed" means the managed CLI actually RUNS here — not just that a
  // file/symlink exists. This Mac has NO `node`, so the CLI's `#!/usr/bin/env node` launcher
  // fails; vercelLauncher() runs vc.js THROUGH bun. Confirm with a fast `bun <vc.js> --version`
  // before trusting whoami. A present-but-unrunnable install (no bun, partial/broken files, or
  // the managed dir deleted) must report cliMissing:true so the card offers "Install and Connect".
  try {
    const v = await execFileP(L.cmd, [...L.pre, '--version'], { timeout: 10000 });
    if (!/\d+\.\d+/.test(String((v && v.stdout) || '') + String((v && v.stderr) || ''))) throw new Error('vercel not runnable');
  } catch {
    vercelState = { loggedIn: null, user: null, cliMissing: true, at: Date.now() };
    return vercelSnapshot();
  }
  // It runs under bun → now it's purely a sign-in question (installed → "Connect"/"Connected").
  try {
    const { stdout } = await execFileP(L.cmd, [...L.pre, 'whoami'], { timeout: 15000 });
    const user = String(stdout || '').trim().split(/\s+/).pop() || null;
    vercelState = { loggedIn: !!user, user: user || null, cliMissing: false, at: Date.now() };
  } catch (e) {
    vercelState = { loggedIn: false, user: null, cliMissing: false, at: Date.now() }; // runs but not signed in
  }
  return vercelSnapshot();
}
/* Device/OAuth login the office can DRIVE without a terminal. `vercel login` (CLI 48.x)
 * prints, on stdout:
 *   Visit https://vercel.com/oauth/device?user_code=SSBZ-CWRP
 *   Press [ENTER] to open the browser
 *   Waiting for authentication...
 * We spawn it with PIPED stdio (not ignore/detached), parse the URL + user_code out of
 * that line, and expose them so the client can auto-open the URL and show the code big.
 * The child waits on its own for the user to approve at that URL — we never press ENTER
 * (the client opens the URL itself via /api/open-url). We watch for exit(0)/"Success" as
 * the success signal. Everything is surfaced as plain state — never raw CLI text. */
let vercelLoginSession = { status: 'idle', url: null, code: null, message: null, at: 0 };
let vercelLoginChild = null;
let vercelLoginTimer = null;
const VERCEL_LOGIN_TTL = 3 * 60 * 1000; // give the founder ~3 min to approve, then clean up
function vercelLoginSnapshot() {
  return { status: vercelLoginSession.status, url: vercelLoginSession.url, code: vercelLoginSession.code, message: vercelLoginSession.message };
}
function endVercelLogin(status, message) {
  vercelLoginSession = { ...vercelLoginSession, status, message: message || vercelLoginSession.message, at: Date.now() };
  if (vercelLoginTimer) { clearTimeout(vercelLoginTimer); vercelLoginTimer = null; }
  if (vercelLoginChild) { try { vercelLoginChild.kill('SIGTERM'); } catch { /* */ } vercelLoginChild = null; }
  vercelState.at = 0; // force a fresh whoami on next /api/vercel/auth
}
function vercelLogin() {
  // Guard: don't spawn a duplicate login while one is already in flight/awaiting.
  if (vercelLoginChild && (vercelLoginSession.status === 'starting' || vercelLoginSession.status === 'awaiting')) {
    return { ok: true, started: false, ...vercelLoginSnapshot() };
  }
  vercelLoginSession = { status: 'starting', url: null, code: null, message: null, at: Date.now() };
  const L = vercelLauncher();
  if (!L) { vercelLoginSession = { status: 'error', url: null, code: null, message: 'Still finishing setup — give it a moment, then try again.', at: Date.now() }; return { ok: false, started: false, ...vercelLoginSnapshot() }; }
  let child;
  try {
    child = spawn(L.cmd, [...L.pre, 'login'], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    vercelLoginSession = { status: 'error', url: null, code: null, message: 'Couldn’t start the Vercel connection.', at: Date.now() };
    return { ok: false, started: false, ...vercelLoginSnapshot() };
  }
  vercelLoginChild = child;
  const parse = (buf) => {
    const text = String(buf || '');
    // URL (with or without the user_code param) → the page the founder approves on.
    if (!vercelLoginSession.url) {
      const mu = text.match(/https?:\/\/\S*vercel\.com\/[^\s'"]+/i);
      if (mu) {
        vercelLoginSession.url = mu[0].replace(/[).,]+$/, '');
        vercelLoginSession.status = 'awaiting';
      }
    }
    // Code: prefer the user_code in the URL; fall back to a "XXXX-XXXX" style token.
    if (!vercelLoginSession.code) {
      const mc = text.match(/user_code=([A-Za-z0-9-]+)/i) || text.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/);
      if (mc) { vercelLoginSession.code = mc[1].toUpperCase(); vercelLoginSession.status = 'awaiting'; }
    }
    if (/success|congratulations|logged in/i.test(text)) endVercelLogin('success', 'Connected to Vercel.');
  };
  if (child.stdout) child.stdout.on('data', parse);
  if (child.stderr) child.stderr.on('data', parse);
  child.on('error', (e) => { endVercelLogin('error', e && e.code === 'ENOENT' ? 'Vercel isn’t installed yet.' : 'Couldn’t connect to Vercel — let’s try again.'); });
  child.on('exit', (code) => {
    vercelLoginChild = null;
    if (vercelLoginSession.status === 'success') return;
    if (code === 0) endVercelLogin('success', 'Connected to Vercel.');
    else endVercelLogin('error', 'Couldn’t connect to Vercel — let’s try again.');
  });
  vercelLoginTimer = setTimeout(() => { if (vercelLoginSession.status !== 'success') endVercelLogin('error', 'The Vercel connection timed out — let’s try again.'); }, VERCEL_LOGIN_TTL);
  return { ok: true, started: true, ...vercelLoginSnapshot() };
}
// Confirm success authoritatively: if whoami now resolves a user, mark the session done.
async function vercelLoginStatus() {
  if (vercelLoginSession.status === 'awaiting') {
    const a = await vercelAuthStatus(true);
    if (a.loggedIn === true) endVercelLogin('success', 'Connected to Vercel.');
  }
  return vercelLoginSnapshot();
}
function vercelLogout() {
  const L = vercelLauncher();
  if (!L) { vercelState.at = 0; return { ok: true, started: false }; }
  const child = spawn(L.cmd, [...L.pre, 'logout'], { detached: true, stdio: 'ignore' });
  child.on('error', (e) => console.error('vercel logout error:', e.message));
  child.unref();
  vercelState.at = 0;
  return { ok: true, started: true };
}

/* ---- Built-in image generator REMOVED: the ChatGPT/Codex image path (status/login/disconnect,
 * the per-channel generators, and the /api/image* routes) was deleted because it hung, misrouted
 * follow-up messages, and sometimes silently fell back to Canva. No built-in photographic image
 * generator remains. Simple graphics are built in code (inline SVG/CSS/charts); image generation
 * is NOT blanket-blocked — a worker may use a connected tool (Canva/Figma/Webflow/…) when a user
 * asks for an image and that tool can produce it (the engine-level deny was lifted). See
 * founders.js IMAGE_DEFAULT for the team-facing policy. ---- */

/* ---- Claude Design (DesignSync) authorization: gives the office's Designer read
 * access to the founder's Claude Design projects. Access = the built-in DesignSync
 * tool, which needs a ONE-TIME interactive `/design-login` (browser consent + local
 * callback that stores a Keychain credential). After that, every headless `claude -p`
 * spawn reuses it. authorized:null = unknown (probe errored/timed out) → never a false
 * "not connected" nag. Probed on demand + cached 60s to stay cheap. */
// DesignSync auth status + the interactive login flow are Claude-only capabilities;
// the engine owns the probe (dummy DesignSync call) and its 60s cache. The design
// state (authorized/at/loginUrl) lives in the engine so status + login stay in sync.
async function designAuthStatus(force) { const st = await engine.design.status(force); return designLoginNote ? { ...st, note: designLoginNote } : st; }
/* A stable, pre-trusted directory to run the interactive login from. `/design-login`
 * only runs inside an interactive `claude`, and interactive `claude` gates on TWO
 * things before it reaches a prompt: (1) a per-folder trust menu, and (2) the
 * bypass-permissions warning if that flag is passed. We sidestep BOTH: never pass
 * bypassPermissions (a slash command needs no tool permissions), and run from a
 * dedicated dir we mark trusted in ~/.claude.json up front so the trust menu never
 * appears. Without this the old flow silently stalled on the trust screen — the
 * button claimed "a browser tab opened" while nothing had actually launched. */
// The pre-trusted dir + engine-home trust write live in the engine (it marks the dir
// trusted in the engine's own config so interactive sign-in skips the folder-trust prompt).
function ensureDesignLoginDir() { return engine.design.ensureLoginDir(); }

/* Drive the interactive-only `/design-login` without a terminal for the founder.
 * Pilot an interactive `claude` via /usr/bin/expect from the pre-trusted dir: wait
 * for the ready prompt, send the slash command (which opens the browser consent +
 * runs the local callback that stores the credential), wait for the flow, then exit.
 * Detached, stdio ignored, unref'd — no visible terminal. As a belt-and-suspenders
 * fallback, if a trust menu still shows (config was unreadable), navigate DOWN to
 * "Yes, I trust this folder" and confirm — the default highlight is "No, exit", so a
 * bare Enter would wrongly quit. */
const DESIGN_EXPECT = engine.design.expectPath;
/* ---- Single-flight guard for the Claude Design sign-in (BUG-1 click-storm fix).
 * The button locks client-side, but there are several entry points that can POST
 * /api/design/login (dedicated card, catalog Connect/Reauthorize, a re-enabled
 * button after a slow response). Without a server lock each POST spawned ANOTHER
 * expect→claude login → many browser tabs / CLI auth flows fired at once — exactly
 * the reported storm. We now keep at most ONE live login child per process; repeat
 * requests return the in-flight state (same loginUrl) instead of spawning again.
 * designLoginChild is also the handle the code-paste endpoint writes the pasted
 * OAuth code to (BUG-2). */
let designLoginChild = null;   // the live expect child (null when none running)
let designLoginActive = false; // true between spawn and finish()
let designLoginNote = '';      // clear-state message surfaced via /api/design/status (e.g. a rejected non-Claude URL)
const designPastedCodes = new Set(); // one-time codes pasted via /api/design/code — redacted from the legacy log
// SINGLE SOURCE OF TRUTH for which hosts a Claude Design sign-in URL may live on
// (claude.ai / claude.com / anthropic.com auth subdomains). Used by BOTH the legacy
// transcript parser AND the headless auto-open guard so neither drifts from the other.
const DESIGN_CONSENT_HOST_RE = /^https:\/\/([a-z0-9-]+\.)*(claude\.(com|ai)|anthropic\.com)\//i;
/* Extract the Claude Design consent URL from an interactive-claude expect
 * transcript. Verified against Claude Code v2.1.278 (2026-09): /design-login
 * prints the consent URL as an OSC-8 hyperlink
 *   ESC ] 8 ; id=... ; https://claude.com/cai/oauth/authorize?... ST
 * (ST = BEL or ESC\\). The on-screen text is line-wrapped and TRUNCATED, so we
 * must read the FULL URL out of the OSC-8 payload FIRST, before stripping escapes.
 * The old parser did the reverse: it stripped OSC sequences (deleting the URL) and
 * then matched only the truncated visible text - which never yielded a usable URL.
 * Falls back to a proper ANSI-stripped plain-text scan for CLI builds that print
 * the URL inline. Skips the interactive banner/remote-control link. */
function parseDesignConsentUrl(raw) {
  const s = String(raw || "");
  const cands = [];
  // 1) OSC-8 hyperlinks (full, clean URL incl. code_challenge + state).
  // eslint-disable-next-line no-control-regex
  const osc = /\x1b\]8;[^;]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
  let m;
  while ((m = osc.exec(s)) !== null) { if (m[1]) cands.push(m[1]); }
  // 2) Fallback: strip ANSI/OSC/control bytes, then scan for plain URLs.
  // eslint-disable-next-line no-control-regex
  const plain = s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, " ")
    .replace(/\x1b[\[\]][0-9;?]*[ -\/]*[@-~]/g, " ")
    .replace(/\x1b[@-Z\\-_]/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ");
  (plain.match(/https?:\/\/[^\s'"()\]]+/gi) || []).forEach((u) => cands.push(u));
  const seen = new Set();
  const cleaned = cands
    .map((u) => String(u).replace(/[).,\]]+$/, "").trim())
    .filter((u) => u && !seen.has(u) && seen.add(u));
  // Auth URLs can live on claude.ai/claude.com OR anthropic.com auth subdomains
  // (login./console./auth.anthropic.com) depending on the Claude version — accept all.
  const authHost = DESIGN_CONSENT_HOST_RE; // shared with the headless auto-open guard
  // Prefer a genuine consent URL; skip the banner link.
  const consent = cleaned.find((u) =>
    !engine.design.isBannerUrl(u) &&
    authHost.test(u) &&
    /(oauth\/authorize|authorize|scope=|design|consent|code_challenge)/i.test(u));
  if (consent) return consent;
  // Last resort: first non-banner claude.*/anthropic.* URL.
  return cleaned.find((u) =>
    !engine.design.isBannerUrl(u) &&
    authHost.test(u)) || null;
}

// PRIMARY Claude Design sign-in. Uses the first-party headless `claude design-login
// --json` (the command the VS Code extension drives) — a STRUCTURED JSON-line stream,
// not TUI scraping. This is the drift-resistant fix for the reported regression where
// the card showed the generic https://claude.ai/customize/connectors link instead of the
// real sign-in URL: the old expect/TUI driver silently failed to emit the URL, so the 8s
// fallback timer always won. The JSON `pages` event hands us the real
// claude.com/cai/oauth/authorize URL in ~1s. Falls back to the legacy expect driver only
// when the subcommand is unavailable (older CLI) so no machine regresses.
function designLogin() {
  try {
    if (designLoginActive && designLoginChild && designLoginChild.exitCode === null) {
      return { ok: true, started: false, alreadyInFlight: true, loginUrl: engine.design.state().loginUrl || null };
    }
    return designLoginHeadless();
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'Could not start design sign-in.' };
  }
}

function designLoginHeadless() {
  const dir = ensureDesignLoginDir();
  let child;
  try {
    child = engine.spawn(['design-login', '--json'], {
      cwd: dir, detached: true, stdio: ['pipe', 'pipe', 'pipe'], env: engine.design.loginEnv(),
    });
  } catch (e) {
    return designLoginExpect(); // spawn failed outright → legacy interactive driver
  }
  designLoginChild = child;         // code-paste target (plain code + "\n" → stdin)
  designLoginActive = true;
  designLoginNote = '';             // fresh attempt — clear any prior clear-state note
  designPastedCodes.clear();        // fresh attempt — drop any prior pasted-code redaction entries
  engine.design.setLoginUrl(null);  // clear any stale link; the pages event sets the real one
  let buf = '';
  let gotUrl = false;
  let sawEvent = false;
  let done = false;
  const finish = () => {
    if (done) return; done = true;
    try { clearTimeout(fbT); } catch { /* */ }
    try { clearTimeout(capT); } catch { /* */ }
    designLoginActive = false; designLoginChild = null;
  };
  const onChunk = (d) => {
    buf += d.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      const ev = engine.design.parseLoginLine(line);
      if (!ev) continue;
      sawEvent = true;
      if (ev.event === 'pages') {
        // Prefer the seamless localhost-callback URL (auto-completes in the local desktop
        // app); fall back to the code-paste URL if only that is present.
        const open = ev.url || ev.manualUrl;
        if (open && !gotUrl) {
          // Assert the captured URL is a Claude-owned sign-in host BEFORE trusting it —
          // same rigor and same regex as the legacy parser (DESIGN_CONSENT_HOST_RE). A
          // non-Claude URL is never shown or auto-opened; we surface a clear note instead
          // of silently swapping in the generic page.
          if (DESIGN_CONSENT_HOST_RE.test(open)) {
            gotUrl = true;
            designLoginNote = '';
            engine.design.setLoginUrl(open);          // status fast-path serves it immediately
            try { openBrowserUrl(open); } catch { /* best-effort; copy link still shows */ }
          } else {
            designLoginNote = 'The sign-in link from Claude didn’t look right, so it wasn’t opened for safety. Open your Claude connector settings, turn on Claude Design there, then come back.';
            engine.design.setLoginUrl('https://claude.ai/customize/connectors'); // purity-allow: connector settings link
          }
        }
      } else if (ev.event === 'done') {
        if (ev.ok) engine.design.setAuthorized(true); // deterministic success latch
        try { process.kill(-child.pid); } catch { try { child.kill(); } catch { /* */ } }
        finish();
      }
    }
    if (buf.length > 262144) buf = buf.slice(-131072);
  };
  try { if (child.stdout) child.stdout.on('data', onChunk); } catch { /* */ }
  try { if (child.stderr) child.stderr.on('data', onChunk); } catch { /* */ }
  child.on('error', () => { if (!sawEvent && !done) { finish(); designLoginExpect(); } });
  child.on('exit', () => {
    const yielded = gotUrl || sawEvent || engine.design.state().authorized === true;
    finish();
    // Unsupported subcommand (older CLI): the child exits fast having emitted nothing
    // structured → drive the legacy interactive /design-login via expect instead.
    if (!yielded) { try { designLoginExpect(); } catch { /* */ } }
  });
  child.unref();
  // LAST-RESORT generic link — only if NOTHING structured streamed within 10s (true outage).
  // The real URL normally arrives in ~1s, so this never fires on a healthy flow.
  const fbT = setTimeout(() => { if (!gotUrl && !done) engine.design.setLoginUrl('https://claude.ai/customize/connectors'); }, 10000); // purity-allow: connector settings link
  const capT = setTimeout(finish, 370000); // match the CLI's own ~5-min browser-approval window
  return { ok: true, started: true, loginUrl: null };
}

function designLoginExpect() {
  try {
    // BUG-1 SINGLE-FLIGHT: if a login is already running, DO NOT spawn another. Return
    // the in-flight state so repeat clicks / concurrent entry points just re-attach to
    // the one flow (and re-show the same link) instead of firing a storm of browser
    // tabs and CLI auth prompts. This makes the click-storm impossible server-side even
    // if the client lock is bypassed.
    if (designLoginActive && designLoginChild && designLoginChild.exitCode === null) {
      return { ok: true, started: false, alreadyInFlight: true, loginUrl: engine.design.state().loginUrl || null };
    }
    // The one-click flow is piloted via `expect`, which drives the INTERACTIVE
    // /design-login TUI (there is no headless `--no-browser` design-login subcommand to
    // capture a URL from, the way MCP connectors have). Windows has no /usr/bin/expect
    // and we don't bundle a PTY, so a driverless capture isn't achievable there. Instead
    // of the old dead-ends (a raw 'expect-missing' error, or an endless "Preparing…"
    // spinner), degrade GRACEFULLY: surface the Claude connectors page as a copyable +
    // clickable link so the founder can connect Claude Design from their Claude settings,
    // best-effort auto-open it, and let the status poll flip the card to Connected once
    // DesignSync can reach it. Applies to Windows and any machine without expect.
    if (!engine.design.expectAvailable()) {
      const link = 'https://claude.ai/customize/connectors'; // purity-allow: connector settings link
      engine.design.setLoginUrl(link); // status fast-path serves this immediately (no re-probe)
      try { openExternalUrl(link); } catch { /* auto-open best-effort; copy link still shows */ }
      return { ok: true, started: false, manual: true, loginUrl: link,
        note: 'One-click sign-in isn’t available on this computer. Open your Claude connector settings, turn on Claude Design there, then come back — this switches to Connected on its own.' };
    }
    const dir = ensureDesignLoginDir();
    // NOTE (verified against Claude Code v2.1.278, 2026-09): the interactive
    // /design-login flow prints a consent URL as an OSC-8 hyperlink, then the CLI
    // sits on "Waiting for browser authorization" until the founder approves in the
    // browser — at which point it stores the credential and self-exits. The OLD
    // script sent "/exit" after a fixed 3s sleep, KILLING that wait before the
    // founder could ever approve, so sign-in never completed. Fix: never send /exit
    // early — let claude stay alive (up to the overall timeout) and self-exit on
    // success. The success/authorized state is detected out-of-band by
    // /api/design/status re-probing DesignSync; expect just keeps the process alive.
    const script = [
      'set timeout 360',
      // We spawn DETACHED (no controlling terminal), so expect's PTY would otherwise
      // get a 0x0/undefined window size and claude's TUI never enters interactive
      // slash-input mode — keystrokes are silently dropped and no consent URL is ever
      // emitted. Force a real PTY size so the login flow renders exactly as it does in
      // an attached terminal.
      'set stty_init "rows 50 cols 200"',
      'spawn ' + engine.bin(),
      // Folder-trust menu (only if the pre-trust write failed): words are split by
      // cursor-move escapes, so match a single intact token, then DOWN + Enter.
      'expect {',
      '  -re {trust\\?|I trust this} { send "\\033\\[B"; sleep 0.4; send "\\r" }',
      '  -re {How can I help|esc to interrupt|auto mode on|Try |\\u258c} { }',
      '  timeout { }',
      '}',
      // Ready prompt (widened for current TUI: shows "Try …"/"auto mode on"), then run it.
      'expect {',
      '  -re {How can I help|esc to interrupt|auto mode on|Try |\\u258c} { }',
      '  timeout { }',
      '}',
      // The TUI needs several seconds after first paint before it accepts slash
      // input; "Try …"/"auto mode on" render DURING the initial paint, so the match
      // above fires too early — a `sleep 1` sent the keystrokes before the prompt was
      // live, they were dropped, and NO consent URL was ever emitted (card hung on
      // "Opening…"). A fixed warm-up lets the first keystrokes land; the extra \r
      // confirms the slash-command. (Verified: URL renders with warm-up, not without.)
      'sleep 8',
      'send "/design-login\\r"',
      'sleep 3',
      'send "\\r"',
      // Let the consent URL + dialog render so the log-poll can capture the URL.
      'expect {',
      '  -re {oauth/authorize|Waiting for browser|Authorize|Paste} { }',
      '  timeout { }',
      '}',
      // Keep the process ALIVE while the founder approves in the browser. claude
      // self-exits (eof) once authorized; otherwise the 360s timeout ends it. Do NOT
      // send /exit here — that was the bug that aborted the wait.
      //
      // BUG-2 CODE-PASTE: sometimes the browser callback does NOT pass through and the
      // CLI instead prints an authorization code prompt ("paste this code…"). The card
      // always shows a code box; when the founder submits it, the server writes the code
      // to THIS expect process's stdin. `interact` forwards our stdin straight to the
      // claude PTY (and keeps streaming claude's stdout to us for URL/success capture),
      // so the pasted code reaches the waiting prompt and completes the connect even when
      // no browser callback ever fires. interact returns when claude self-exits on
      // success or the 360s timeout elapses.
      'interact',
    ].join('\n');
    // Capture the expect transcript to a log so a failed sign-in is diagnosable
    // (the old stdio:'ignore' threw the only evidence away). Best-effort — fall back
    // to ignore if the log can't be opened. Still detached + unref'd → no visible term.
    // Capture stdout/stderr via LIVE PIPES (was a polled log file). Streaming lets us grab
    // the consent URL the instant Claude prints it — no 500ms file-poll lag, no missed
    // buffered content — which was why the link sometimes never turned clickable ("Preparing…"
    // limbo). Still mirror everything to a log file for diagnostics.
    // stdin is a PIPE (was 'ignore') so the code-paste endpoint can write the pasted
    // OAuth code into the flow via `interact` (BUG-2). stdout/stderr stay piped for the
    // live URL/success capture.
    let stdio = ['pipe', 'pipe', 'pipe'];
    let logFd = null;
    try { logFd = fs.openSync(path.join(dir, 'design-login.log'), 'w'); } catch { /* */ }
    // ROOT-CAUSE FIX: the fleet-office server itself runs INSIDE a nested Claude SDK
    // session, so process.env carries CLAUDE_CODE_* / CLAUDECODE / CLAUDE_PID markers.
    // A `claude` spawned with those inherited boots as an UNATTENDED nested child and
    // never renders the interactive /design-login consent URL — the card hangs on
    // "Opening…" forever. Strip those markers so expect→claude launches as a fresh
    // top-level interactive session. KEEP CLAUDE_BIN and everything else.
    const cleanEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (/^CLAUDE_CODE_|^CLAUDECODE$|^CLAUDE_PID$/.test(k)) continue;
      cleanEnv[k] = v;
    }
    // The server runs detached with NO controlling terminal, so it inherits no TERM.
    // Without a real TERM, claude's TUI never enters interactive slash-input mode and
    // /design-login is silently dropped — this was THE root cause of the endless
    // "Opening…" with no consent link. Give it a real terminal type.
    if (!cleanEnv.TERM || cleanEnv.TERM === 'dumb') cleanEnv.TERM = 'xterm-256color';
    const child = spawn(DESIGN_EXPECT, ['-c', script], {
      cwd: dir, detached: true, stdio, env: cleanEnv,
    });
    // Register as the single in-flight login (BUG-1) and the code-paste target (BUG-2).
    designLoginChild = child;
    designLoginActive = true;
    designPastedCodes.clear(); // fresh attempt — drop any prior pasted-code redaction entries
    child.on('error', (e) => console.error('design-login expect error:', e.message));
    // Do NOT zero `at` here. That forced /api/design/status to run a fresh ~60s
    // `claude -p` DesignSync probe on EVERY 2s client poll, stacking requests so the
    // card never received the consent/fallback link and froze on "Preparing…". Success
    // is now latched out-of-band by the live stream (setAuthorized), and the client
    // forces a real re-probe (?refresh=1) every ~24s as a backstop.
    engine.design.setLoginUrl(null);
    // LIVE STREAM CAPTURE. Accumulate stdout/stderr and, on each chunk, (1) surface the
    // consent URL the instant it appears so the card shows a clickable/copyable link with
    // no lag, and (2) latch authorized on the deterministic success line. Mirror to the log
    // file for diagnostics. This replaces the old poll-a-file loop that could miss the URL.
    let buf = '';
    let gotUrl = false;
    let done = false;
    const finish = () => { if (done) return; done = true; try { clearTimeout(fbT); } catch { /* */ } try { clearTimeout(capT); } catch { /* */ } if (logFd != null) { try { fs.closeSync(logFd); } catch { /* */ } } designLoginActive = false; designLoginChild = null; };
    const onChunk = (d) => {
      // Mirror the PTY transcript to the diagnostic log — but REDACT any one-time code the
      // founder pasted via /api/design/code: a PTY echoes stdin back on stdout, so a bare
      // code would otherwise land in design-login.log in cleartext.
      if (logFd != null) {
        try {
          let s = d.toString('utf8');
          if (designPastedCodes.size) for (const c of designPastedCodes) { if (c) s = s.split(c).join('[redacted]'); }
          fs.writeSync(logFd, s);
        } catch { /* */ }
      }
      buf += d.toString('utf8');
      if (buf.length > 262144) buf = buf.slice(-131072); // cap memory; keep the tail
      if (!gotUrl) {
        const consent = parseDesignConsentUrl(buf);
        if (consent) { engine.design.setLoginUrl(consent); gotUrl = true; } // clickable link NOW
      }
      // DETERMINISTIC SUCCESS SIGNAL — flip Connected the moment the transcript confirms it,
      // without waiting on the slow DesignSync re-probe.
      if (/Design-system access authorized|\/design-sync can now reach/i.test(buf)) {
        engine.design.setAuthorized(true);
        try { process.kill(-child.pid); } catch { try { child.kill(); } catch { /* */ } }
        finish();
      }
    };
    try { if (child.stdout) child.stdout.on('data', onChunk); } catch { /* */ }
    try { if (child.stderr) child.stderr.on('data', onChunk); } catch { /* */ }
    child.on('exit', finish);
    child.unref();
    // FALLBACK LINK so the card NEVER hangs on "Preparing…" with nothing to click. If no
    // consent URL streamed within ~8s (format drift, expect/PTY miss), surface the claude.ai
    // connectors page as an actionable link. The real URL still replaces it the instant it
    // streams in (gotUrl gate above).
    const fbT = setTimeout(() => { if (!gotUrl && !done) engine.design.setLoginUrl('https://claude.ai/customize/connectors'); }, 8000); // purity-allow: connector settings link
    // Hard cap — match the interactive login's own 360s timeout, then stop capturing.
    const capT = setTimeout(finish, 370000);
    return { ok: true, started: true, loginUrl: null };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'Could not start design sign-in.' };
  }
}

/* BUG-2 CODE-PASTE: feed a pasted OAuth authorization code back into the live
 * /design-login flow. The CLI's code prompt is waiting behind `interact`, so writing
 * "<code>\r" to the expect child's stdin forwards it straight to the claude PTY and
 * completes the connect even when the browser callback never passes through. Success is
 * still latched out-of-band by the stdout stream ("Design-system access authorized").
 * We accept a code even if we THINK no login is active, as long as a child is alive —
 * the founder may paste after a status blip. */
function submitDesignCode(code) {
  const c = String(code == null ? '' : code).trim();
  if (!c) return { ok: false, error: 'Paste the code from the sign-in page first.' };
  if (!/^[\w.\-]{4,4096}$/.test(c)) return { ok: false, error: 'That doesn’t look like a valid code — copy the whole code and try again.' };
  const child = designLoginChild;
  if (!child || child.exitCode !== null || !child.stdin || !child.stdin.writable) {
    return { ok: false, error: 'The sign-in flow isn’t waiting for a code right now. Click Connect to start again, then paste the code.' };
  }
  try {
    // Remember the code so the legacy transcript logger redacts it (PTY echoes stdin).
    designPastedCodes.add(c);
    // Newline-terminated: the headless `design-login --json` reads the pasted code as a
    // plain line from stdin. (\n works for both the JSON-line reader and the legacy TUI.)
    child.stdin.write(c + '\n');
    return { ok: true, submitted: true };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'Couldn’t submit the code — click Connect and try again.' };
  }
}

/* Master staff profile — each agent's key, name and one-line description. This is
 * the single source the LLM "staffer" reads to decide who works a task, instead of
 * brittle keyword matching (which kept defaulting to engineer + reviewer). */
// The candidate roster the classifier/LLM sees — built from the MERGED roster (ROLE_REGISTRY)
// so CUSTOM roles (e.g. "Payroll Ops Nonprofit Expert") are eligible to be picked, each with its
// real title + blurb/responsibilities. (Was FOUNDER_ROLES only → custom roles were invisible.)
function masterProfile() {
  return Object.entries(ROLE_REGISTRY)
    .filter(([k]) => k !== 'founder')
    .map(([k, r]) => `- ${k} — ${r.role}: ${r.blurb}`).join('\n');
}
const REVIEW_TRIGGERING = ['engineer', 'copywriter', 'designer', 'seo-specialist', 'aeo-specialist', 'content-researcher'];
const _classifyCache = new Map(); // normalized task -> {team:[{roleKey,count}], name} (bounded)
const NAME_STOPWORDS = new Set(['a', 'an', 'the', 'to', 'for', 'of', 'and', 'or', 'in', 'on', 'with', 'our', 'my', 'your']);
/* Cheap, non-LLM cubicle name for the fallback path: title-case the first few
 * meaningful words of the task so a founder still sees SOMETHING in the modal
 * title even when the LLM classify call is skipped or fails. */
function fallbackName(task) {
  const words = String(task || '').trim().split(/\s+/).filter(Boolean);
  const sig = words.filter((w) => !NAME_STOPWORDS.has(w.toLowerCase()));
  const pick = (sig.length ? sig : words).slice(0, 5);
  const name = pick.map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
  return name.length > 40 ? name.slice(0, 39).trimEnd() + '…' : name;
}
/* Read the task, read the master profile, and let a fast model pick the team AND
 * suggest a cubicle name in one call (token-efficient: reuses the classify call
 * that already fires per keystroke-pause). Falls back to the keyword classifier
 * + a cheap title-cased name if the model call fails, times out, or the input
 * is too short to bother the LLM with. */
async function classifyTaskSmart(task) {
  const t = String(task || '').trim();
  if (t.length < 8) return { team: classifyTeam(t), name: fallbackName(t) };
  const cacheKey = t.toLowerCase().slice(0, 400);
  if (_classifyCache.has(cacheKey)) return _classifyCache.get(cacheKey);
  try {
    const prompt =
      'You staff ONE task for a small company. Here is the full roster — each line is "key — Role: what they do":\n\n' +
      masterProfile() +
      '\n\nThe founder\'s task:\n"""\n' + t.slice(0, 1200) + '\n"""\n\n' +
      'Pick the 1–4 roles whose skills the task genuinely needs — the fewest that fully cover it. ' +
      'Match on what the work IS, not on stray keywords. Use this mapping as your guide:\n' +
      '  • writing / copy / email / newsletter / blog / ad / script → copywriter\n' +
      '  • landing page / design / UI / UX / logo / mockup / brand look → designer\n' +
      '  • build / app / website / feature / bug / integration / automation → engineer\n' +
      '  • research / analyze / competitors / compare / market data → analyst\n' +
      '  • pricing / unit economics / runway / fundraising / pitch deck → finance-lead\n' +
      '  • SEO / keywords / rank on Google → seo-specialist; leads / outreach / funnel → growth-lead\n' +
      '  • "landing page WITH copy" → designer + copywriter (not engineer, unless they explicitly ask to BUILD it)\n' +
      'Ignore soft nouns: "our app"/"the website" alone do NOT mean engineer if the real work is writing or design. ' +
      'Do NOT add a reviewer yourself. ' +
      'ADD chief-of-staff whenever the task is NON-TRIVIAL or MULTI-PART — it spans several distinct workstreams, or needs planning and coordination across more than one specialist. The Chief of Staff is the one who plans the work and assembles the right team for it, so on anything beyond a single clean specialty, include chief-of-staff alongside the specialists. For a focused single-specialty ask, do NOT add chief-of-staff. ' +
      'Also invent a short cubicle name for this task: 2–5 words, Title Case, no trailing punctuation, ' +
      'reads like a project name (e.g. "Launch Campaign", "Pricing Page Redesign"). ' +
      'Reply with ONLY a JSON object like {"team": ["designer","copywriter"], "name": "Landing Page Redesign"}. No other text.';
    const model = pickModel('chat') || engine.modelMap.chat; // staffing/classify is internal chat, not a task — always Sonnet
    const { text: stdout } = await engine.oneShot(prompt, { model, mcpInherit: 'none', timeout: 25000, maxBuffer: 1 << 20 });
    const m = String(stdout || '').match(/\{[\s\S]*?\}/);
    if (m) {
      const parsed = JSON.parse(m[0]);
      let keys = Array.isArray(parsed.team) ? parsed.team : [];
      // Accept any key in the MERGED roster (built-in OR custom), not just FOUNDER_ROLES —
      // otherwise a correctly-picked custom role would be silently dropped here.
      keys = keys.map(String).filter((k) => ROLE_REGISTRY[k] && k !== 'founder');
      const name = String(parsed.name || '').trim().replace(/[.!?…]+$/, '').slice(0, 60);
      if (keys.length) {
        // Same quality gate as the keyword path: build/creative work gets a reviewer.
        if (!keys.includes('reviewer') && keys.some((k) => REVIEW_TRIGGERING.includes(k))) keys.push('reviewer');
        // The Founder LEADS every team, always (README contract) — prepend it so the
        // /api/classify preview matches the runtime truth. The keyword path already does
        // this; the LLM path used to strip 'founder', making the preview inconsistent.
        const team = [...new Set(['founder', ...keys])].slice(0, 6).map((roleKey) => ({ roleKey, count: 1 }));
        const out = { team, name: name || fallbackName(t) };
        _classifyCache.set(cacheKey, out);
        if (_classifyCache.size > 200) _classifyCache.delete(_classifyCache.keys().next().value);
        return out;
      }
    }
  } catch (e) { console.warn('smart classify fell back to keywords:', e.message); }
  return { team: classifyTeam(t), name: fallbackName(t) };
}
function dismissSession(sessionId) {
  sessionId = String(sessionId || '').trim();
  if (!SESSION_ID_RE.test(sessionId)) throw new Error('invalid session id');
  const d = loadDismissed(); d[sessionId] = Date.now(); saveJSON(DISMISSED_FILE, d);
  broadcast('task', { sessionId });
  pruneDismissedRecs().catch(() => {});
  return { ok: true };
}
// Retention: a session dismissed AND fully finished for over a day is dead weight —
// its records were still re-parsed on every 2.5s office scan forever. Drop those recs
// (conservatively: only when EVERY rec is finished and the newest finish is >24h old,
// so a live or recent session is never touched). Called at boot and on dismiss.
async function pruneDismissedRecs() {
  const DAY = 24 * 60 * 60 * 1000, now = Date.now();
  const dismissed = loadDismissed();
  const ids = Object.keys(dismissed); if (!ids.length) return;
  const drop = new Set();
  for (const sid of ids) {
    const recs = loadTasks().filter((t) => t.sessionId === sid);
    if (!recs.length) continue;
    const allFinished = recs.every((r) => r.finishedAt || r.stoppedAt);
    const newest = Math.max(...recs.map((r) => r.finishedAt || r.stoppedAt || 0));
    if (allFinished && newest && (now - newest) > DAY) drop.add(sid);
  }
  if (!drop.size) return;
  await withTasks((tasks) => { for (let i = tasks.length - 1; i >= 0; i--) if (drop.has(tasks[i].sessionId)) tasks.splice(i, 1); });
  for (const sid of drop) { try { tailer.untrack(sid); } catch { /* */ } }
}
function restoreSession(sessionId) {
  sessionId = String(sessionId || '').trim();
  const d = loadDismissed(); if (d[sessionId] !== undefined) { delete d[sessionId]; saveJSON(DISMISSED_FILE, d); }
  broadcast('task', { sessionId });
  return { ok: true };
}
// Locate the OS process backing a session (a launched task, or a terminal session
// registered in ~/.claude/sessions).
async function pidForSession(sessionId) {
  for (const t of loadTasks()) if (t.sessionId === sessionId && t.pid) return t.pid;
  try {
    for (const f of await fsp.readdir(SESSIONS_DIR)) {
      if (!f.endsWith('.json')) continue;
      try { const s = JSON.parse(await fsp.readFile(path.join(SESSIONS_DIR, f), 'utf8')); if (s.sessionId === sessionId && s.pid) return s.pid; } catch { /* skip */ }
    }
  } catch { /* no sessions dir */ }
  return null;
}
// Dismiss + KILL: end the session's process (SIGTERM, then SIGKILL if it lingers),
// and hide the cabin. Called only after the founder confirms in the UI.
async function killSession(sessionId) {
  sessionId = String(sessionId || '').trim();
  if (!SESSION_ID_RE.test(sessionId)) throw new Error('invalid session id');
  const pid = await pidForSession(sessionId);
  let killed = false;
  if (pid && pidAlive(pid)) {
    try { process.kill(-pid, 'SIGTERM'); killed = true; } catch { try { process.kill(pid, 'SIGTERM'); killed = true; } catch { /* already gone */ } }
    setTimeout(() => { if (pidAlive(pid)) { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } } }, 4000);
  }
  dismissSession(sessionId); // also hide it from the floor
  return { ok: true, killed, pid: pid || null };
}

/* A per-session task QUEUE. Adding a task to a RUNNING session queues it; a
 * dispatcher resumes each session with its next queued task once it goes idle. */
let queueChain = Promise.resolve();
function withQueue(mutator) {
  const run = queueChain.then(async () => {
    const q = loadJSON(QUEUE_FILE, {});
    const result = await mutator(q && typeof q === 'object' ? q : {});
    return result;
  });
  queueChain = run.then(() => {}, () => {});
  return run;
}
function enqueueTask({ sessionId, task, name, permissionMode, model, effort, chat, rawText, fromChannel, postOnStart }) {
  if (!sessionId) throw new Error('sessionId required');
  if (!task || !String(task).trim()) throw new Error('task is required');
  if (model && !MODEL_RE.test(model)) throw new Error('invalid model id');
  // Inherit the cabin's OWN autonomy / model / effort when the caller didn't specify.
  // A queued follow-up must never silently escalate a Careful ("acceptEdits") or
  // Look-only ("plan") cabin to full access — the old DEFAULT_MODE=bypassPermissions
  // fallback did exactly that for every channel reply sent while a cabin was busy.
  const base = loadTasks().filter((t) => t.sessionId === sessionId).slice(-1)[0] || {};
  const mode = PERMISSION_MODES.includes(permissionMode) ? permissionMode : (PERMISSION_MODES.includes(base.permissionMode) ? base.permissionMode : DEFAULT_MODE);
  const useModel = model || base.model || null;
  const eff = EFFORTS.includes(effort) ? effort : (EFFORTS.includes(base.effort) ? base.effort : null);
  if (name) setSessionName(sessionId, name);
  // rawText = the founder's plain words (channel sends wrap them in plumbing for the
  // worker); use it for the "Up next" title and, with fromChannel, tell addTaskToSession
  // NOT to re-append the message (channelSend already stored the raw text once).
  const item = { id: 'q_' + crypto.randomUUID().slice(0, 8), task: String(task).trim(), title: (chat ? '💬 ' : '') + deriveTitle(rawText || task), permissionMode: mode, model: useModel, effort: eff, chat: !!chat, rawText: rawText ? String(rawText).trim() : null, fromChannel: !!fromChannel, queuedAt: Date.now() };
  // A channel send that was deferred (not published while queued) carries the founder's
  // message here so dispatchQueues can post it to the channel the moment the task starts.
  if (postOnStart) item.postOnStart = postOnStart;
  return withQueue((q) => { (q[sessionId] = q[sessionId] || []).push(item); saveJSON(QUEUE_FILE, q); return item; });
}

/* Cancel queued (not-yet-started) work for a cabin — one item by id, or all of
 * them. Lets the founder clear work that's waiting (e.g. stranded behind a live
 * session) so nothing is stuck invisibly. */
function dequeueTask(sessionId, queueId) {
  if (!sessionId) throw new Error('sessionId required');
  return withQueue((q) => {
    const list = Array.isArray(q[sessionId]) ? q[sessionId] : [];
    const before = list.length;
    const kept = queueId ? list.filter((i) => i.id !== queueId) : [];
    if (kept.length) q[sessionId] = kept; else delete q[sessionId];
    saveJSON(QUEUE_FILE, q);
    return { ok: true, removed: before - kept.length };
  });
}

/* Dispatch: for each session with queued work that is NOT currently live, pull
 * its next task and resume the session with it. Runs on a timer + after enqueue. */
let dispatching = false;
const undeliverable = new Set(); // ghost sessions we've already dropped — logged once, not every tick
async function dispatchQueues() {
  if (dispatching) return;
  dispatching = true;
  try {
    const q = loadJSON(QUEUE_FILE, {});
    for (const sessionId of Object.keys(q)) {
      const items = q[sessionId];
      if (!Array.isArray(items) || !items.length) continue;
      if (await sessionIsLive(sessionId)) {
        // A launched cabin that's merely busy: leave it queued, it runs when free.
        // But a live session the office doesn't own (a terminal session) never goes
        // idle for us to resume — its queue can NEVER drain, so drop it once instead
        // of stranding the founder's messages behind a permanent "sending…".
        if (loadTasks().some((t) => t.sessionId === sessionId && t.launchedBy)) continue;
        await withQueue((qq) => { delete qq[sessionId]; saveJSON(QUEUE_FILE, qq); return null; });
        if (!undeliverable.has(sessionId)) { undeliverable.add(sessionId); console.warn(`dropped ${items.length} queued message(s) for terminal session ${sessionId.slice(0, 8)} (office can’t resume a session it doesn’t own)`); }
        continue;
      }
      // A queued task can only land in a cubicle we can still locate. If the
      // cubicle was closed (no task record, no session file, no transcript), its
      // folder is unfindable and the work is undeliverable — drop the whole
      // queue for it once instead of retrying (and log-spamming) forever.
      const cwd = await cwdForSession(sessionId);
      if (!cwd) {
        await withQueue((qq) => { delete qq[sessionId]; saveJSON(QUEUE_FILE, qq); return null; });
        if (!undeliverable.has(sessionId)) { undeliverable.add(sessionId); console.warn(`dropped ${items.length} queued task(s) for closed cubicle ${sessionId.slice(0, 8)} (folder no longer found)`); }
        continue;
      }
      const next = await withQueue((qq) => {
        const list = qq[sessionId] || [];
        const it = list.shift();
        if (!list.length) delete qq[sessionId];
        saveJSON(QUEUE_FILE, qq);
        return it;
      });
      if (!next) continue;
      // Task is starting NOW → publish the founder's deferred message to the channel (it was
      // held back while queued so it showed only in the "waiting to start" strip).
      if (next.postOnStart) { try { await channelStore.append(sessionId, next.postOnStart); broadcast('task', { sessionId }); } catch { /* */ } }
      try { await addTaskToSession({ sessionId, task: next.task, permissionMode: next.permissionMode, model: next.model, effort: next.effort, chat: next.chat, rawText: next.rawText, fromChannel: next.fromChannel }); }
      catch (e) {
        // Poison (unrecoverable) vs transient. A missing folder / non-directory
        // can never succeed on retry, so drop it; anything else, requeue once.
        if (/locate|directory/i.test(e.message)) { console.warn('dropped undeliverable queued task for', sessionId.slice(0, 8) + ':', e.message); continue; }
        console.error('dispatch retry (transient):', e.message);
        await withQueue((qq) => { (qq[sessionId] = qq[sessionId] || []).unshift(next); saveJSON(QUEUE_FILE, qq); return null; });
      }
    }
  } finally { dispatching = false; }
}

/* Re-spawn a launched cabin's session in place (same rec) with a new instruction —
 * used to feed an answer to a waiting cabin or to resume after a blocker is cleared.
 * Rebuilds the trimmed agents from the stored team. (No budget logic: the office
 * manages tokens through compaction and tight prompts, not dollar caps.) */
async function relaunchRec(id, message, resumeReason) {
  // resumeReason: 'user' (a genuine founder message/answer/steer/unblock — the default)
  // or 'auto' (system supervisor/liveworker retry). Only 'user' counts as a follow-up.
  const reason = resumeReason === 'auto' ? 'auto' : 'user';
  const rec = loadTasks().find((t) => t.id === id); if (!rec) throw new Error('task not found');
  // FOUNDER STOP IS AUTHORITATIVE. A SYSTEM auto-resume (supervisor open-yield/interrupted
  // re-pump, delivery-gate rework) must NEVER resurrect a task the founder explicitly stopped.
  // Only a genuine founder reply/new message (reason === 'user') may clear stoppedAt and resume.
  // Returning (not throwing) keeps the auto callers' .catch quiet — a stopped task is a no-op,
  // not an error. The legitimate crash-rescue path is unaffected: a task that died unfinished
  // and was NOT stopped has no stoppedAt, so this guard is skipped and the watchdog still rescues it.
  if (reason === 'auto' && rec.stoppedAt) return { ok: false, stopped: true };
  // Capture the RAW founder follow-up BEFORE it gets the interrupted-prefix, RESUME_REMINDER,
  // mode reminder and learning directive appended below — dynamic re-staffing must classify the
  // founder's actual words, not the reminder boilerplate (which is full of "review/plan/deploy").
  const rawFollowupMsg = String(message || '').trim();
  // RESUMING AN INTERRUPTED RECORD: the previous worker died mid-turn (a single-turn -p
  // process that outlived its work). This resume must EXPLICITLY tell the team to pick the
  // incomplete step back up from where it stopped — not restart from scratch, not treat the
  // founder's words as a brand-new task. Count the attempt; the flag itself is cleared in the
  // withTasks writes below, so the finish logic can re-arm 'interrupted' only if THIS resume
  // also dies mid-turn.
  let wasInterrupted = false, attempt = 0;
  if (rec.interrupted) {
    wasInterrupted = true;
    attempt = (rec.resumeAttempts || 0) + 1;
    message = 'You were interrupted partway through and stopped mid-step. Pick the incomplete step back up from exactly where it stopped and carry the task through to completion. ' + String(message || '').trim();
  }
  // Every resume (live steer, detached --resume, answer, unblock) routes through here. Append a
  // COMPACT reminder of the non-negotiables instead of re-sending the full launch block, and tell
  // the worker to reuse existing context rather than re-read files/transcript. Big per-resume save
  // (no full-block resend, fewer redundant re-reads) with no safety rule dropped.
  message = String(message || '').trim() + RESUME_REMINDER + resumeModeReminder(rec.mode);
  // --- Self-learning resume handling (WP0.2 follow-up counter, WP0.3 directive dedup +
  // profile refresh) ---
  try {
    // WP0.3 directive dedup: a detached `--resume` re-reads the transcript, which already
    // contains the LEARNING DIRECTIVE appended at spawn. Re-appending it every resume is
    // pure duplication inside one session's context. Append at most ONCE if it was never
    // sent (e.g. a chat-first channel whose first real turn is this resume, or a cold
    // cache after restart); after that, never again for this record.
    if (!rec.directiveSent) { message += '\n\n' + learnlog.LEARNING_DIRECTIVE; rec.directiveSent = true; }

    if (reason === 'user') {
      // WP0.2: genuine founder follow-up → count (persisted on the record; Map is a hot
      // cache seeded from it so a restart mid-session doesn't reset the count).
      const base = (typeof rec.followups === 'number') ? rec.followups : (followupCounts.get(rec.sessionId) || 0);
      const n = base + 1;
      rec.followups = n; followupCounts.set(rec.sessionId, n);
      learnlog.emit('followup', rec.sessionId, { n, text: String(message).slice(0, 300) });

      // WP0.3 profile refresh: if a consolidation ran since spawn (profile files newer than
      // the stamp), re-append the FRESH profile clause ONCE so the session isn't running on
      // stale knowledge. No consolidation → nothing re-sent (byte-identical resume).
      const stamp = profileStamp();
      if (stamp > (rec.profileMtime || 0)) {
        const roster = (rec.team || []).map((t) => t.roleKey).join(' ');
        const inj = learningInjection(learnlog.classifyKind(rec.task, roster));
        if (inj.text) message += inj.text;
        rec.profileMtime = stamp;
      }
    } else {
      // WP0.2: system auto-resume/retry — NOT a founder follow-up. Log it separately so
      // metrics can audit the split and never mistake a retry for founder engagement.
      learnlog.emit('auto_resume', rec.sessionId, { text: String(message).slice(0, 120) });
    }
    // Persist the record-level self-learning fields (followups/directiveSent/profileMtime).
    const patch = { followups: rec.followups, directiveSent: rec.directiveSent, profileMtime: rec.profileMtime };
    await withTasks((cur) => { const r = cur.find((x) => x.id === id); if (r) Object.assign(r, patch); });
  } catch { /* self-learning must never break a resume */ }
  // DYNAMIC RE-STAFFING — founder's intent: deploy the right team "as and when required", not
  // frozen at launch. On a genuine founder FOLLOW-UP (reason === 'user'), GROW the team with any
  // specialist the new ask needs — from BOTH the keyword classifier AND @mentions/named roles.
  // resolveMentions enumerates the FULL on-device ROLE_REGISTRY (incl user-custom roles the
  // keyword scorer can't trigger on), so "@Finn …" or naming a custom role in a follow-up now
  // deploys it (launch already handles @mention; this closes the follow-up case). Strictly
  // additive: we UNION onto the already-staffed team and NEVER shrink/drop a member mid-thread;
  // require ROLE_REGISTRY[k] (no auto-generated roles). Skipped on system auto-resume so a
  // supervisor retry never re-staffs. A CAP=7 bounds growth: all EXISTING members are kept, and
  // additions fill the remaining room (protected roles first) so a big follow-up can't overflow.
  if (reason === 'user') {
    try {
      const existingKeys = (rec.team || []).map((x) => x.roleKey);
      const current = new Set(existingKeys);
      const fromKeyword = classifyTeam(rawFollowupMsg).map((x) => x.roleKey);
      let fromMentions = [];
      try { fromMentions = roleLib.resolveMentions(rawFollowupMsg, ROLE_REGISTRY).keys || []; } catch { fromMentions = []; }
      const candidates = [...new Set([...fromKeyword, ...fromMentions])];
      let added = candidates.filter((k) => k !== 'founder' && !current.has(k) && ROLE_REGISTRY[k]);
      if (added.length) {
        // CAP=7, never shrinking existing: keep all existing, then fill remaining room with
        // additions — protected roles (chief-of-staff, reviewer) first so a cap trim never
        // sacrifices the coordinator or the quality gate.
        const CAP = 7;
        added.sort((a, b) => ((a === 'chief-of-staff' || a === 'reviewer') ? 0 : 1) - ((b === 'chief-of-staff' || b === 'reviewer') ? 0 : 1));
        const room = Math.max(0, CAP - existingKeys.length);
        added = added.slice(0, room);
      }
      if (added.length) {
        const grown = [...(rec.team || [])];
        for (const k of added) grown.push({ roleKey: k, count: 1 });
        rec.team = grown;
        await withTasks((cur) => { const r = cur.find((x) => x.id === id); if (r) r.team = grown; });
        if (rec.dir) { try { const teamSet = new Set([...grown.map((x) => x.roleKey), 'reviewer']); writeAgentDefs(rec.dir, buildRoleAgents(teamSet, rec.task || '')); } catch { /* agents best-effort */ } }
        broadcast('task', { taskId: id, sessionId: rec.sessionId });
      }
    } catch { /* re-staffing must never break a resume */ }
  }
  // LIVE cabin: the worker is still alive on the stream-json channel — hand it the
  // message in place. Spawning a detached `--resume` here would fork a SECOND process
  // the founder can't see and orphan the live worker, so "I fixed it & continue" (and
  // answering a question) looked like nothing happened while the real cabin sat idle.
  // The live worker is keyed by sessionId in the pool — trust THAT, not the record's
  // `.live` flag. A session can own several records (each resume pushes one) and only
  // the newest carries live:true; gating on rec.live made an answer routed through an
  // older record fork a detached `--resume` that orphaned the live worker (the founder
  // saw "nothing happened"). If a live worker exists for this session, steer it in place.
  const lw = livePool.get(rec.sessionId);
  if (lw && lw.state !== 'exited') {
    if (!lw.send(message)) throw new Error('your team isn’t reachable right now — try again in a moment');
    try { channelStore.beginTurn(rec.sessionId, rec.dir); } catch { /* */ } // reset explicit per-turn write set
    await withTasks((cur) => { const r = cur.find((x) => x.id === id); if (r) { if (reason === 'auto' && r.stoppedAt) return; r.turnStartedAt = Date.now(); r.finishedAt = null; r.stoppedAt = null; r.founderDone = null; r.limitHit = false; r.limitResetTime = null; r.openYield = false; r.openYieldAt = null; if (r.gate) { r.gate.settling = false; r.gate.verifying = false; } if (wasInterrupted) { r.interrupted = false; r.needsRestart = false; r.resumeAttempts = attempt; } } });
    broadcast('task', { taskId: id, sessionId: rec.sessionId });
    return { ok: true, live: true };
  }
  // Detached `--resume` path: claim the resume slot so a concurrent send/dispatch can't
  // fork a second `--resume` onto this same session. The claim covers the window before
  // the new pid is persisted; the fresh liveness re-check under the claim covers the
  // window where another resume already persisted+released. Either way, a concurrent
  // caller gets a tagged `resumeRace` error and channelDispatch queues it instead.
  if (resuming.has(rec.sessionId)) { const e = new Error('This channel is already on it — try again in a moment.'); e.resumeRace = true; throw e; }
  resuming.add(rec.sessionId);
  try {
  if (await sessionHasLivePid(rec.sessionId)) { const e = new Error('This channel just picked up work — queueing behind it.'); e.resumeRace = true; throw e; }
  // A cabin's folder can be renamed or moved between runs. Check it BEFORE spawning: with a
  // missing cwd, spawn fails ENOENT and leaves child.pid undefined — indistinguishable from a
  // missing `claude` binary, so the founder was told to reinstall Claude Code when the folder
  // had merely been renamed. Same guard addTaskToSession already applies.
  if (!rec.dir) throw new Error('could not locate this session’s directory');
  let dirStat; try { dirStat = fs.statSync(rec.dir); } catch { throw new Error('directory not found: ' + rec.dir); }
  if (!dirStat.isDirectory()) throw new Error('not a directory: ' + rec.dir);
  const teamKeys = new Set([...(rec.team || []).map((t) => t.roleKey), 'reviewer']);
  // Same builder as launch so the agent files are byte-identical across turns (carry + cache).
  const agents = buildRoleAgents(teamKeys, rec.task);
  // Cross-platform: materialize the team as <dir>/.claude/agents/*.md instead of
  // passing them inline as `--agents <50KB JSON>`. That JSON blew past Windows'
  // 32767-char command-line cap (spawn ENAMETOOLONG); the CLI auto-discovers the
  // files from the worker's cwd, so the command line stays tiny on every platform.
  writeAgentDefs(rec.dir, agents);
  // Inherit the founder's connectors on resume too (no --strict-mcp-config): a resumed
  // worker often needs the very connector the founder just finished wiring up.
  const um = rec.model || pickModel('worker');
  // REAP-BEFORE-RESUME (Codex one-writer-per-thread safety; harmless for Claude).
  // A SIGKILL/crash (or a server restart) can leave the prior worker's detached codex child
  // ORPHANED but still running — and codex-cli 0.153.x enforces ONE writer per thread, so that
  // orphan keeps the thread-persistence lock. If it's alive when we spawn `codex exec resume`,
  // the resume collides and exits non-zero with "already has an active writer" (-32600). The
  // detached worker is its own process-group leader (pgid == its pid), so killing the whole
  // group (negative pid) drops the orphaned thread-writer too, letting the resume be the sole
  // writer. For Claude the old pid's group is already gone → the signal is a no-op (ESRCH caught).
  if (rec.pid) {
    try { process.kill(-rec.pid, 'SIGKILL'); } catch { try { process.kill(rec.pid, 'SIGKILL'); } catch { /* group already gone */ } }
    // Give the OS a brief beat to release the thread-writer lock before the resume opens the thread.
    await new Promise((r) => setTimeout(r, 400));
  }
  const child = engine.spawnTaskProcess({ cwd: rec.dir, prompt: message, resume: rec.sessionId, sessionRef: rec.sessionId, permissionMode: rec.permissionMode || DEFAULT_MODE, addDirs: [rec.dir], model: um || undefined, effort: rec.effort || undefined, stdio: ['ignore', 'ignore', 'pipe'] });
  child.on('error', (e) => console.error('relaunch error:', e.message)); if (!child.pid) throw new Error('Couldn’t start your team — the Claude Code app it runs on isn’t installed on this computer yet. Install Claude Code, then reopen.');
  let errBuf = '';
  if (child.stderr) { child.stderr.on('data', (d) => { errBuf = (errBuf + d).slice(-2000); }); child.stderr.on('error', () => {}); }
  // Mirror the launch path: record how this resumed detached worker actually exited, keyed
  // to THIS record, so a mid-turn death is never mistaken for a clean finish. Keep a stderr
  // tail too, so a usage-limit exit is distinguishable from a genuine mid-turn drop.
  child.on('exit', (code, signal) => {
    withTasks((cur) => { const r = cur.find((x) => x.id === id); if (r) { r.exitCode = (typeof code === 'number' ? code : null); if (signal) r.exitSignal = signal; if (signal || (typeof code === 'number' && code !== 0)) r.exitAbnormal = true; if (errBuf.trim()) r.errTail = errBuf.slice(-500); } }).catch(() => {});
  });
  child.unref();
  try { channelStore.beginTurn(rec.sessionId, rec.dir); } catch { /* */ } // reset explicit per-turn write set
  // Re-read the stop flag UNDER THE MUTEX before persisting the new pid. Closes the spawn-vs-stop
  // race: if the founder hit Stop after this resume's pre-spawn checks but before we claimed the
  // new pid, a SYSTEM auto-resume must NOT clear stoppedAt or adopt the child — abort and kill the
  // just-spawned worker so the stop stands. A founder reply (reason === 'user') is exempt: it
  // intentionally clears stoppedAt and resumes.
  let abortedByStop = false;
  await withTasks((cur) => { const r = cur.find((x) => x.id === id); if (r) { if (reason === 'auto' && r.stoppedAt) { abortedByStop = true; return; } r.turnStartedAt = Date.now(); r.pid = child.pid; r.finishedAt = null; r.stoppedAt = null; r.founderDone = null; r.deadSince = null; r.exitCode = null; r.exitSignal = null; r.exitAbnormal = false; r.errTail = null; r.limitHit = false; r.limitResetTime = null; r.openYield = false; r.openYieldAt = null; if (r.gate) { r.gate.settling = false; r.gate.verifying = false; } if (wasInterrupted) { r.interrupted = false; r.needsRestart = false; r.resumeAttempts = attempt; } } });
  if (abortedByStop) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { process.kill(child.pid, 'SIGKILL'); } catch { /* already gone */ } }
    broadcast('task', { taskId: id, sessionId: rec.sessionId });
    return { ok: false, stopped: true };
  }
  broadcast('task', { taskId: id, sessionId: rec.sessionId });
  return { ok: true };
  } finally { resuming.delete(rec.sessionId); }
}
async function answerTask(sessionId, answer) {
  const a = String(answer || '').trim(); if (!a) throw new Error('answer required');
  const msg = 'The founder answered your question: "' + a.slice(0, 4000) + '". Continue the task with this decision.';
  // A session accumulates one record per resume, so `.find` would pick the OLDEST
  // (stalest) record — its process is long dead and its folder may have moved, so the
  // answer went nowhere and the cabin sat stuck. Steer the NEWEST record instead;
  // relaunchRec routes to the live worker if the session still has one.
  const recs = loadTasks().filter((t) => t.sessionId === sessionId);
  const rec = recs[recs.length - 1];
  if (rec) return relaunchRec(rec.id, msg);
  return addTaskToSession({ sessionId, task: msg });
}
// Founder fixed the missing setup a blocked cabin flagged → resume it.
async function unblockTask(id, note) {
  const n = String(note || '').trim();
  const msg = 'The setup you were blocked on is ready now' + (n ? ' (' + n.slice(0, 300) + ')' : '') + '. Re-check it and continue the task from where you paused, to completion.';
  return relaunchRec(id, msg);
}

/* ----------------------------------------------------------------------------
 * Recurring schedules — fire a task on a cadence (e.g. one article every week).
 * ------------------------------------------------------------------------- */
const CADENCE_MS = { hourly: 3600e3, daily: 86400e3, weekly: 604800e3, biweekly: 1209600e3, monthly: 2592000e3 };
function loadSchedules() { const v = loadJSON(SCHEDULES_FILE, []); return Array.isArray(v) ? v : []; }
function saveSchedules(s) { saveJSON(SCHEDULES_FILE, s); }
// Resolve a founder-picked folder path to the REAL directory on disk. A blind .trim()
// strips a legitimate trailing/leading space from a folder name (e.g. a folder actually
// named "Virtual Stream Deck ") and then "directory not found" fires even though the
// folder is right there. So: try the path exactly as given, then whitespace-trimmed,
// then look in the parent for a sibling whose name matches after trimming — and return
// that ACTUAL on-disk path. Returns '' for empty/whitespace-only input.
function resolveDirInput(dir) {
  const raw = String(dir == null ? '' : dir);
  if (!raw.trim()) return '';
  const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
  const asIs = path.resolve(raw);                 // 1) exact — preserves a real trailing space
  if (isDir(asIs)) return asIs;
  const trimmed = path.resolve(raw.trim());       // 2) trimmed — a stray space on a normal name
  if (isDir(trimmed)) return trimmed;
  try {                                           // 3) sibling match by trimmed name
    const parent = path.dirname(trimmed);
    const want = path.basename(trimmed).trim();
    for (const name of fs.readdirSync(parent)) {
      if (name.trim() === want) { const p = path.join(parent, name); if (isDir(p)) return p; }
    }
  } catch { /* parent unreadable */ }
  return trimmed;                                 // 4) give up → caller throws its clear "not found"
}
function createSchedule({ name, task, dir, permissionMode, model, needsApproval, cadence }) {
  if (!task || !String(task).trim()) throw new Error('task is required');
  const interval = CADENCE_MS[cadence] || CADENCE_MS.weekly;
  const cwd = resolveDirInput(dir) || HOME;
  const rec = {
    id: 'sch_' + crypto.randomUUID().slice(0, 8),
    name: String(name || deriveTitle(task)).slice(0, 80),
    task: String(task).trim(), dir: cwd, permissionMode: PERMISSION_MODES.includes(permissionMode) ? permissionMode : DEFAULT_MODE,
    model: model && MODEL_RE.test(model) ? model : null, needsApproval: !!needsApproval,
    cadence: CADENCE_MS[cadence] ? cadence : 'weekly', intervalMs: interval,
    nextRun: Date.now(), lastRun: null, runs: 0, paused: false, createdAt: Date.now(),
  };
  const all = loadSchedules(); all.push(rec); saveSchedules(all);
  return rec;
}
let runningSchedules = false;
async function runSchedules() {
  if (runningSchedules) return;
  runningSchedules = true;
  try {
    const all = loadSchedules();
    let changed = false;
    for (const s of all) {
      if (s.paused || !s.nextRun || s.nextRun > Date.now()) continue;
      try {
        await launchTask({ task: s.task, dir: s.dir, permissionMode: s.permissionMode, model: s.model, name: s.name, needsApproval: s.needsApproval, fromSchedule: true, remote: false });
        s.lastRun = Date.now(); s.runs = (s.runs || 0) + 1; s.nextRun = Date.now() + (s.intervalMs || CADENCE_MS.weekly);
        changed = true;
      } catch (e) { console.error('schedule run failed:', s.id, e.message); s.nextRun = Date.now() + 3600e3; changed = true; }
    }
    if (changed) saveSchedules(all);
  } finally { runningSchedules = false; }
}
function updateSchedule(id, patch) {
  const all = loadSchedules(); const s = all.find((x) => x.id === id);
  if (!s) throw new Error('schedule not found');
  if (typeof patch.paused === 'boolean') s.paused = patch.paused;
  saveSchedules(all); return s;
}
function removeSchedule(id) {
  const all = loadSchedules().filter((x) => x.id !== id); saveSchedules(all); return { ok: true };
}

const PERMISSION_MODES = ['plan', 'acceptEdits', 'bypassPermissions', 'default'];
// Cabins run in AUTO mode by default — the worker just gets it done (needs full
// tool access to run bash/graphify/tests headlessly; acceptEdits denies bash). It
// stays guarded by the prompt (stop before irreversible/outward-facing) and folder
// scoping. Founders can still pick "Look only" (plan) per task.
const DEFAULT_MODE = 'bypassPermissions';
const MODEL_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// Validate + describe user-attached context files; return { clause, addDirs, list }.
function resolveContextFiles(contextFiles) {
  const list = [];
  const addDirs = new Set();
  for (const f of (Array.isArray(contextFiles) ? contextFiles : [])) {
    const p = String(f || '').trim();
    if (!p) continue;
    try { if (fs.statSync(p).isFile()) { list.push(p); addDirs.add(path.dirname(p)); } } catch { /* skip missing */ }
  }
  const clause = list.length
    ? '\n\nCONTEXT FILES the founder attached — read these first and use them as source material:\n' + list.map((p) => '- ' + p).join('\n')
    : '';
  return { clause, addDirs: [...addDirs], list };
}

// The convention a headless worker uses to ask the founder a question mid-task.
const ASK_MARK = '@@ASK@@';
// Parse a worker's mid-task question from its last assistant text (the @@ASK@@ line).
function extractAsk(text) {
  if (!text || text.indexOf(ASK_MARK) < 0) return null;
  // Don't treat a stray @@ASK@@ riding on a clearly-informational/completion message as a
  // real decision — those must render as a normal update, not a needs-you ask.
  if (isInformationalAsk(text)) return null;
  const m = text.match(/@@ASK@@\s*(\{[\s\S]*?\})/);
  if (!m) return { question: 'Your team needs a decision from you.', options: [] };
  // Show the founder the FULL question and each option — never cut off the info they need to decide.
  // Generous guards (question 2000, option 2000) only stop a pathological runaway payload, not real text.
  try { const o = JSON.parse(m[1]); return { question: String(o.question || 'Needs your input').slice(0, 2000), options: Array.isArray(o.options) ? o.options.slice(0, 6).map((x) => String(x).slice(0, 2000)) : [] }; }
  catch { return { question: 'Your team needs a decision from you.', options: [] }; }
}
const BLOCK_MARK = '@@BLOCKED@@';
// Parse a worker's "I'm blocked — a setup is missing" signal (the @@BLOCKED@@ line).
function extractBlocked(text) {
  if (!text || text.indexOf(BLOCK_MARK) < 0) return null;
  const m = text.match(/@@BLOCKED@@\s*(\{[\s\S]*?\})/);
  if (!m) return { need: 'A setup is missing — the team can’t continue.', how: '' };
  try { const o = JSON.parse(m[1]); return { need: String(o.need || 'A required setup is missing.').slice(0, 2000), how: String(o.how || '').slice(0, 2000) }; }
  catch { return { need: 'A setup is missing — the team can’t continue.', how: '' }; }
}

// A READ-ONLY chat/aside reply (channelAsk / chat-first) closes with the fixed CTA line
// founderAskMessage tells it to end on: "Send it as a task (without @btw) and I'll build
// it." That signature is the reliable fingerprint that an assistant turn is a talk-only
// answer, NOT built work — so a chat reply (especially a clarifying question) is never
// mistaken for a delivered "Done". isAskSignature matches that single trailing line;
// isAskReply matches it anywhere in the turn's text.
function isAskSignature(line) {
  return /send it as a task\b/i.test(line) || /\(without @btw\)/i.test(line) || /\bi['’]ll build it\b/i.test(line);
}
function isAskReply(text) {
  const s = String(text || '');
  return /send it as a task\b[\s\S]*\bbuild it\b/i.test(s) || /\(without @btw\)/i.test(s);
}

// Fix ("needs you" banner won't stay cleared): the ask/blocker is DERIVED fresh every
// poll from the worker's still-last message. Once the founder answers, nothing marked it
// resolved, so it kept re-surfacing (banner + needs-you badge snapping back). We now
// remember the exact ask/blocker the founder last answered, keyed by its normalized text,
// and suppress THAT one until the worker raises a genuinely NEW (different-text) one — a
// brand-new question never matches the key, so it still raises the banner as it should.
const answeredAsks = new Map(); // sessionId -> normalized text of the last-answered ask/blocker
function askKey(text) { return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 200); }
// The current unanswered ask/blocker's identity, derived exactly like assembleCubicle
// (priority: blocked > @@ASK@@ > a plain-prose question) — used to stamp "answered" the
// moment the founder replies, so the same one can't be re-derived and re-shown.
async function currentAskIdentity(sessionId) {
  let la = null;
  try { const parsed = await parseTranscript(await transcriptPathFor(sessionId)); la = parsed && parsed.lastAssistant; } catch { /* */ }
  if (!la) return null;
  const b = extractBlocked(la); if (b && b.need) return askKey(b.need);
  const a = extractAsk(la); if (a && a.question) return askKey(a.question);
  if (looksLikeQuestion(la) && channelStore.filesFor(sessionId).length === 0) return askKey(firstQuestionLine(la));
  return null;
}

// The convention a worker uses to post a plain one-line progress update mid-task.
// Stripped from the visible text (like @@ASK@@); only the sentence reaches the founder,
// as a channel message of kind 'heartbeat'.
const STATUS_MARK = '@@STATUS@@';
// Structured, PURPOSE-RICH activity step (Live Activity). Parsed by the ChannelStore (same marker
// machinery as @@STATUS@@) into a per-role activity event; invisible to the founder as prose.
const STEP_MARK = '@@STEP@@';

// Work-With-Me end-of-turn handoff. The worker finished one unit and is handing the
// turn back to the founder — NOT a blocker, NOT a self-declared "done". Sets the desk to
// a calm "your turn" state (needs-you) without raising the urgent decision banner.
const HANDBACK_MARK = '@@HANDBACK@@';

// AI-DECLARED deliverable sentinels. The worker states, in its OWN final recap, what THIS task
// produced — so the Done card reflects the model's judgment of what the founder expected, never a
// programmatic folder guess. Two forms, both STRIPPED from the visible recap (channelBody /
// founderScrub / tailer cleanRecap) so the raw tokens never reach the founder:
//   @@NO_DELIVERABLE@@              → the ANSWER is the deliverable (verify / yes-no / status /
//                                     finding / explanation); attach ZERO files.
//   @@DELIVERABLES: a.html, b.docx@@ → the exact tangible file(s) produced; attach EXACTLY those
//                                     (resolved on-disk, jailed to rec.dir). Comma-separated.
const NODELIV_MARK = '@@NO_DELIVERABLE@@';
const DELIV_MARK = '@@DELIVERABLES:';
const DELIV_MARK_RE = /@@DELIVERABLES:\s*([^@\n]*)@@/i;
// Parse the deliverable sentinels from a worker's RAW final assistant text (before scrubbing).
// Returns { none:boolean, list:[basenames|paths] }. @@NO_DELIVERABLE@@ takes precedence at the
// call site (an explicit "no file" is honoured even if a stray list token is also present).
function parseDeliverableSentinels(text) {
  const s = String(text || '');
  const none = s.indexOf(NODELIV_MARK) >= 0;
  let list = [];
  const m = s.match(DELIV_MARK_RE);
  if (m && m[1]) list = m[1].split(',').map((x) => x.trim().replace(/^['"`([]+/, '').replace(/['"`.,;:)\]]+$/, '').trim()).filter(Boolean);
  return { none, list };
}

// A deliverable sentinel of EITHER kind is the worker's EXPLICIT "I am done with this turn"
// declaration (the harness rules require exactly one on every genuine finish; a mid-job yield
// emits NONE — it ends on a trailing @@STATUS@@ "still running" line instead). This is the
// robust terminal-finish signal the Done card keys on — NOT a scan for "still running" phrases.
function declaresTerminalFinish(sentinel) {
  return !!(sentinel && (sentinel.none || (Array.isArray(sentinel.list) && sentinel.list.length > 0)));
}

// SINGLE SOURCE OF TRUTH for the done-card-vs-non-terminal decision at a concluded do-turn.
// Founder rule (Oct-17 regression fix): a 'done'/completion card may render ONLY when the
// worker's turn carries an EXPLICIT terminal-finish declaration —
//   • a founder-openable file/link produced this turn  (hasDeliverable → 'done-files'), OR
//   • a deliverable sentinel of either kind             (declaredFinish → 'done-note'), OR
//   • a @@HANDBACK@@ "your turn" handoff                (handed       → 'handback').
// Absent ALL of those, a substantive do-turn recap is a MID-JOB YIELD ('open-yield'): the turn
// stopped but the worker did NOT say done (e.g. "pushed… now watching the build, I'll confirm
// once it's live"). It must stay the plain 'update' bubble the tailer already streamed and the
// channel must keep reading Working — never a green ✅. A read-only chat/aside turn never boxes
// ('aside'). "Done" must mean the worker SAID done, not merely that the turn ended.
function deliveryCardKind({ handed, hasDeliverable, declaredFinish, hasRecap, isChat }) {
  if (handed) return 'handback';
  if (hasDeliverable) return 'done-files';   // a tangible file/link always boxes (even if recap says "watching")
  if (declaredFinish) return 'done-note';    // explicit finish w/ no founder-openable file (e.g. @@NO_DELIVERABLE@@ answer)
  if (hasRecap && !isChat) return 'open-yield'; // substantive recap, NO finish declared → non-terminal
  return 'aside';                            // chat aside / husk with nothing to show → never a green box
}

// Results Gate — @@CONTRACT@@ sentinel. The worker emits 3–7 checkable done-criteria at the
// START of a file-deliverable task so the gate has an objective target. Twin of
// parseDeliverableSentinels above. Returns { criteria:[...] } or null (no/invalid contract).
const CONTRACT_MARK = '@@CONTRACT@@';
const CONTRACT_RE = /@@CONTRACT@@\s*(\{[\s\S]*?\})/;
// ---- Connectors may still be CONNECTING on turn 1 — don't surrender early -----
// A fresh worker/chat process inherits the founder's claude.ai connectors, but those
// connect ASYNCHRONOUSLY in the background and their tools arrive via deferred tool
// search — so on the very FIRST turn of a new conversation the connector's tools may
// not be visible YET even though the connector is fully connected. The model would
// then wrongly tell the founder the connector is "not connected / unavailable / needs
// reauthorizing" — which is the exact bug (it works after a re-prompt because by then
// the handshake finished). This guidance (paired with the spawn-env startup-wait +
// discovery-cache knobs in the engine) tells the agent to WAIT and re-check once
// before ever reporting a connector missing. Deliberately worded WITHOUT hard-coded
// tool names or exact UI strings so it survives connector/catalog changes. It does
// NOT suppress the legitimate "this channel genuinely has no connector" case — it only
// stops the premature turn-1 surrender.
const CONNECTOR_WAIT_GUIDANCE =
  'CONNECTORS MAY STILL BE CONNECTING — DO NOT SURRENDER ON THE FIRST TRY. The founder\'s ' +
  'connectors/integrations (email, calendar, Slack, Drive, Vercel, and the rest) load in the ' +
  'BACKGROUND and their tools can appear a few seconds AFTER you start — so a tool not being ' +
  'visible yet does NOT mean it is missing. Before you EVER tell the founder a connector/tool is ' +
  'not connected, unavailable, missing, or needs reauthorizing, you MUST first WAIT a few seconds ' +
  'and LOOK AGAIN at least once — re-run your tool search / re-list the available tools (and, if ' +
  'it is now there, just use it). Only after a genuine re-check STILL shows nothing may you report ' +
  'it missing — and then just say so plainly in your normal reply (a plain conversational sentence ' +
  'telling the founder which connector to add, and finish whatever else you can without it). Do NOT ' +
  'raise any special blocker or popup for a missing connector. ' +
  'Never report "not connected" off the first look alone.';
function parseContract(text) {
  const m = String(text || '').match(CONTRACT_RE);
  if (!m) return null;
  try {
    const o = JSON.parse(m[1]);
    const criteria = Array.isArray(o.criteria)
      ? o.criteria.map((c) => String(c).trim()).filter(Boolean).slice(0, 7)
      : [];
    return criteria.length >= 1 ? { criteria } : null;
  } catch { return null; }
}

// Compact non-negotiables replayed on every RESUME. The full HOW-TO-WORK block is assembled
// and sent ONCE at launch (launchTask); --resume replays the stored transcript, so we do NOT
// re-send the whole block here — that would be the biggest per-resume token waste. Instead we
// reinforce only the safety-critical rules (they can decay across compaction) and tell the
// worker to REUSE the context it already has rather than re-open files/transcript it already
// loaded (the top resume waste the audit flagged). Condensed, never dropped — no safety rule lost.
const RESUME_REMINDER =
  '\n\nQUICK REMINDERS (your original full instructions still apply — do NOT re-read files or the transcript you already loaded this session; reuse what is already in context, only open something new if this step genuinely needs it):\n' +
  '- Hand over the finished FILE the founder opens, never the code that makes it.\n' +
  '- Default to ACTING. Only stop with a ' + ASK_MARK + ' line for a genuinely blocking decision, or ' + BLOCK_MARK + ' for missing setup — never wrap finished work or an optional follow-up in a question.\n' +
  '- Post ONE plain ' + STATUS_MARK + ' progress line as you go; keep chat executive — no code, tables, grids, or dumps.\n' +
  '- STILL AN OFFICE: put the TEAM to work — deploy specialists (Agent tool) for sub-work on this follow-up too; do NOT quietly do it all yourself. Stay married to the real PROBLEM, and review each teammate\'s output against it before integrating.\n' +
  '- "Done" only if the deliverable was actually produced/saved THIS turn; otherwise say "ready to review".';

// LIVE work-style reminder, re-read from rec.mode on EVERY resume so a mid-run switch of the
// channel work-mode pill takes effect immediately (not frozen at launch). "Just handle it"
// (justdoit) must STOP the routine @@HANDBACK@@ rhythm the original workwithme prompt asked
// for; "Check with me" (workwithme) must keep it. Irreversible/outward-facing steps still stop
// the turn via @@ASK@@ regardless — that guard lives in the base instructions and is untouched.
function resumeModeReminder(mode) {
  return mode === 'workwithme'
    ? '\n- WORK STYLE = Check with me: complete ONE unit this turn, then emit the single ' + HANDBACK_MARK + ' line after your recap and STOP for the founder.'
    : '\n- WORK STYLE = Just handle it (this may have just changed): run autonomously to a finished result — do NOT hand back with ' + HANDBACK_MARK + ' or stop for a routine "your turn" between units. Only stop for a genuinely blocking decision (' + ASK_MARK + ') or before an irreversible/outward-facing step.';
}

// Present in a stopped worker's last message → it handed the turn back (Work With Me).
function hasHandback(text) { return !!text && String(text).indexOf(HANDBACK_MARK) >= 0; }

// The turn ENDED on an in-progress @@STATUS@@ heartbeat — the worker kicked off (or is still
// waiting on) a long EXTERNAL job (a build, Apple notarization/scan, upload, deploy) and its
// last word was "still on it", NOT a real completion. The session's turn ended, but the work
// it narrated is still running, so the channel must read Working, never Done. A genuine
// completion recap (delivered / shipped / all set / ready to review) overrides — that's a true
// finish, not a heartbeat. This is the channel-badge mirror of the per-message completion-truth
// gate (a @@STATUS@@ line never earns a ✓ Done card either).
function endedOnProgressStatus(text) {
  const t = String(text || '');
  if (t.indexOf(STATUS_MARK) < 0) return false; // no heartbeat marker → not this case
  // Real-completion override: don't hold Working over an actual finished/delivered recap.
  if (/\b(all set|all done|it'?s (?:built|shipped|ready|live|running|done|finished|delivered)|delivered|shipped|finished|completed|good to go|ready to review|proposal ready|up and running)\b/i.test(t)) return false;
  // Trailing progress-note override: a turn that ENDS cleanly on a @@STATUS@@ note describing
  // a COMPLETED step ("done building the table", "saved the file", "created the doc") with NO
  // ongoing-external-job signal is just the last progress line the turn happened to stop on —
  // NOT a background job still running. Holding it busy strands a finished task as "still on
  // it" forever (never Done). Only hold when the note actually signals async work in flight.
  const ongoing = /\b(waiting|still|in progress|uploading|notariz|scan(?:ning)?|deploy|pending|processing|installing|running)\b/i.test(t);
  const completedStep = /\b(done|finished|built|created|saved|wrote|written|generated|completed|added|updated)\b/i.test(t);
  if (completedStep && !ongoing) return false;
  return true;
}

/* Server-side refinement of the keyword-classified team. The keyword scorer is broad,
 * so a few very common founder words drag in the wrong specialist (e.g. "our app" pulls
 * the Engineer into a pure copy task; "project management" pulls the Chief of Staff via
 * the generic word "project"; "launch" pulls the Marketing Lead onto anything). This
 * trims those systematic false-positives so the auto-pick matches the actual work —
 * without re-implementing the whole scorer. Applied to every team the founder sees/gets. */
const HARD_BUILD_RE = /\b(build|built|coding|code|bug|debug|fix|ship|deploy|integrat|back[- ]?end|front[- ]?end|\bapi\b|database|scraper|scrape|automat|prototype|mvp|webhook|plugin|extension|refactor|endpoint|server)\b/i;
const PLANNING_RE = /\b(plan|roadmap|prioriti|scope|break ?down|milestone|coordinat|delegat|timeline|kickoff|strateg|organi[sz]e|project plan)\b/i;
const MARKETING_RE = /\b(market|campaign|social|announce|audience|advertis|press|influencer|content calendar|awareness|reel|tiktok|instagram|linkedin)\b/i;
function refineTeam(task, team) {
  const t = ' ' + String(task || '').toLowerCase() + ' ';
  let keys = (Array.isArray(team) ? team : []).map((x) => x.roleKey);
  const has = (k) => keys.includes(k);
  const others = keys.filter((k) => k !== 'founder' && k !== 'reviewer');
  // Engineer fires on soft nouns ("our app", "the website", "a dashboard") in tasks that are
  // really copy/design/content. Drop it when copy or design is on the team and there's no
  // hard build/fix verb actually asking for code.
  if (has('engineer') && (has('copywriter') || has('designer')) && !HARD_BUILD_RE.test(t)) keys = keys.filter((k) => k !== 'engineer');
  // Marketing Lead fires on the ubiquitous word "launch". Keep it only when the task is
  // actually about channels/campaign/social/announcement, not just because something ships.
  if (has('marketing-lead') && others.length > 2 && !MARKETING_RE.test(t)) keys = keys.filter((k) => k !== 'marketing-lead');
  // Chief of Staff is the PLANNER/assembler, not a de-prioritized teammate. Founder's intent:
  // "CoS knows all roles and deploys the right team as and when required." Decide it LAST — AFTER
  // the engineer/marketing false-positive drops above — and count realSpecialists on the ALREADY-
  // TRIMMED team, so a genuine single-specialty task that momentarily scored a soon-to-be-dropped
  // 2nd specialist can't leave a spurious coordinator behind. On a MULTI-PART ask (2+ real
  // specialists) or any explicit planning/strategy ask, ensure the CoS is ON the team (ADD it if
  // the fast keyword scorer missed it); ONLY drop it on a focused single-specialty ask with no
  // planning language, where founder + the one specialist cover it directly.
  const realSpecialists = keys.filter((k) => k !== 'founder' && k !== 'reviewer' && k !== 'chief-of-staff');
  if (realSpecialists.length >= 2 || PLANNING_RE.test(t)) {
    if (!has('chief-of-staff')) { const i = keys.indexOf('founder'); keys.splice(i >= 0 ? i + 1 : 0, 0, 'chief-of-staff'); }
  } else if (has('chief-of-staff')) {
    keys = keys.filter((k) => k !== 'chief-of-staff');
  }
  keys = [...new Set(keys)];
  // Bounded cap (mirror classifyTask's slice(0,6)): adding the Chief of Staff can push a
  // full multi-part team to 7. Keep founder first and never drop the reviewer-gate seat or
  // the CoS; trim only surplus scored specialists from the tail.
  const CAP = 7; // founder + CoS + up to 4 specialists + reviewer gate
  if (keys.length > CAP) {
    const protectedK = new Set(['founder', 'chief-of-staff', 'reviewer']);
    const prot = keys.filter((k) => protectedK.has(k));
    const rest = keys.filter((k) => !protectedK.has(k)).slice(0, CAP - prot.length);
    keys = [...new Set(['founder', ...prot.filter((k) => k !== 'founder'), ...rest])];
  }
  return keys.map((roleKey) => ({ roleKey, count: 1 }));
}
// One team-pick entry point everyone uses, so the founder always sees the refined team.
function classifyTeam(task) { return refineTeam(task, classifyTask(task)); }

/* A short, filesystem-safe folder name derived from the task — used to give every
 * one-box task its OWN "Project files" folder so the founder never has to pick one. */
function folderSlug(task) {
  const words = String(task || '').toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter(Boolean);
  const sig = words.filter((w) => !NAME_STOPWORDS.has(w));
  const pick = (sig.length ? sig : words).slice(0, 4).join('-').slice(0, 40).replace(/-+$/,'');
  return pick || 'task';
}

// Map the internal detailed status (busy|waiting|blocked|review|failed|done|idle) onto the
// FOUR founder-facing states the client renders. Internal branching still uses rawStatus.
function founderStatus(raw) {
  switch (raw) {
    case 'busy': return 'on-it';
    case 'verifying': return 'reviewing'; // office is running its pre-handover quality check RIGHT NOW (distinct from done)
    case 'waiting': case 'blocked': case 'review': return 'needs-you';
    case 'interrupted': return 'needs-you'; // died mid-turn — resumable needs-attention, never a snag/error
    case 'failed': return 'snag';
    case 'done': return 'done';
    case 'chat': return 'chat'; // chat-first cabin waiting for the founder to talk / say go
    default: return 'on-it';
  }
}
// Safety TTL for the transient 'verifying' flag: if a gate crashes mid-run without clearing
// it, a channel must never stay pinned in "reviewing" forever — treat an older flag as stale.
const GATE_VERIFY_TTL_MS = 3 * 60 * 1000;
// Hard ceiling on the WHOLE pre-handover gate (Option B, fail-open). runGate never throws, but
// the headless-chrome HTML render inside the battery has no internal timeout — a wedged render
// could hang announceDelivery forever and strand the delivery card. Cap the gate comfortably
// UNDER GATE_VERIFY_TTL_MS so a hang resolves to an honest AMBER (never a false pass) and the
// file still rides the Done card, before the verifying badge would even go stale.
const GATE_HARD_TIMEOUT_MS = 150 * 1000;
// Is this task's pre-handover gate running RIGHT NOW? True only while the flag is set AND
// within the safety TTL — so a stranded flag (crash mid-gate) can't pin "reviewing" forever.
function verifyingActive(gate, now) {
  const g = gate || {};
  return !!(g.verifying && g.verifyingAt && ((now == null ? Date.now() : now) - g.verifyingAt) < GATE_VERIFY_TTL_MS);
}
// Safety TTL for the transient 'settling' flag (see below). Short — it only needs to cover the
// pre-gate work inside announceDelivery (file-gather + transcript parse), which is sub-second; a
// missed clear must self-heal fast, never pin a finished task as "working".
const GATE_SETTLE_TTL_MS = 30 * 1000;
// SETTLING = "the worker's turn just ended and the hand-over is being DECIDED right now" — the
// window between turn-end and the moment announceDelivery either opens the review gate (verifying)
// or posts the Done card. It is set THE INSTANT a do-turn concludes (both the live-turn and the
// dead-process finish paths), BEFORE announceDelivery runs and BEFORE the next poll can observe a
// bare 'done'. While active it holds a clean 'done' as 'on-it' (working) so the founder never sees
// a premature 'done' — and therefore the client never fires a "delivered" notification — before a
// task that is going into review has actually been reviewed. Flag+TTL so a crash can't pin it.
function settlingActive(gate, now) {
  const g = gate || {};
  return !!(g.settling && g.settlingAt && ((now == null ? Date.now() : now) - g.settlingAt) < GATE_SETTLE_TTL_MS);
}
// SINGLE source of truth for the pre-handover gate window, shared by assembleCubicle (production)
// and the regression test so there is never duplicated sequencing logic. Precedence, highest first:
//   verifying (gate running NOW)      -> 'verifying'  (founder-facing 'reviewing')
//   settling  + a clean 'done' base   -> 'busy'       (founder-facing 'on-it'; hold, don't flash done)
//   otherwise                          -> the base status unchanged
// settling ONLY ever suppresses a clean 'done' — a needs-you / snag / blocked base is returned as-is
// so a real attention state surfaces immediately and is never masked as "working".
function deriveGateStatus(baseRaw, gate, now) {
  const t = (now == null ? Date.now() : now);
  if (verifyingActive(gate, t)) return 'verifying';
  if (baseRaw === 'done' && settlingActive(gate, t)) return 'busy';
  return baseRaw;
}

// A robust "the worker ended its turn on a question" heuristic — the backstop for a
// worker that asked in plain prose instead of the @@ASK@@ marker. Used ONLY to stop a
// question silently resolving to "Done" (never to fabricate a question over real work).
function looksLikeQuestion(text) {
  // Informational/completion recaps that merely end on an optional question are NOT the
  // "worker is waiting on the founder" case — don't let the prose backstop raise them.
  if (isInformationalAsk(text)) return false;
  const clean = String(text || '').replace(/@@ASK@@[\s\S]*?\}/g, '').replace(/@@BLOCKED@@[\s\S]*?\}/g, '').replace(new RegExp(STATUS_MARK, 'g'), '').trim();
  // Drop the read-only chat reply's fixed CTA/signature line(s) — the ACTUAL question sits
  // above it (and is often embedded mid-paragraph), so a trailing signature must never hide it.
  const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !isAskSignature(l));
  const last = lines[lines.length - 1] || '';
  if (/\?\s*$/.test(last)) return true;
  // Chat-mode replies embed the question mid-paragraph before the CTA (e.g. "…where is the
  // app? I need the path…"). For that read-only path only, accept a sentence-ending '?'
  // anywhere in the signature-stripped body — the strict last-line rule stays for everything
  // else so a genuine delivery recap never trips a false wall.
  if ((isAskReply(text) || isAskReply(clean)) && /\?(\s|$)/.test(lines.join(' '))) return true;
  return /\b(which would you|would you like|do you want|should i|shall i|please confirm|can you confirm|could you clarify|what would you (like|prefer)|let me know (which|what|if)|prefer)\b/i.test(last);
}
// Best plain sentence to show as the question when we only have prose (no @@ASK@@).
function firstQuestionLine(text) {
  const clean = String(text || '').replace(/@@ASK@@[\s\S]*?\}/g, '').replace(/@@BLOCKED@@[\s\S]*?\}/g, '').replace(new RegExp(STATUS_MARK, 'g'), '').trim();
  // Skip the chat CTA/signature line so we never quote it back as "the question".
  const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !isAskSignature(l));
  let q = [...lines].reverse().find((l) => /\?\s*$/.test(l));
  // No line ENDS in '?' → pull the last question SENTENCE (chat-mode embeds it mid-paragraph).
  if (!q) { const m = lines.join(' ').match(/[^.?!]*\?/g); if (m && m.length) q = m[m.length - 1].trim(); }
  return (q || lines[lines.length - 1] || 'I have a quick question before I keep going.').slice(0, 2000);
}
// Defensive layer: a message is INFORMATIONAL (a status/completion recap or FYI) — NOT a
// decision — even when it ends on a question. The judgement is made on the QUESTION ITSELF,
// never on completion phrases elsewhere in the message (so an incidental "no action needed on
// the old logo" can't cloak a real "Ship to prod?" ask). Rules:
//   - IRREVERSIBLE / OUTWARD-FACING guard: if the question names an irreversible or
//     outward-facing action (send, email, deploy, ship to prod, publish, post, pay, delete,
//     release, go live, merge…), it is ALWAYS a decision — never downgraded. Mirrors the
//     office's own "pause before irreversible" rule.
//   - Explicit @@ASK@@: judged ONLY from the ask's own question text. Downgrade iff that
//     question is optional/courtesy/taste ("want it bigger, or is this size fine?").
//   - Prose (no marker): downgrade only when the body carries a completion/nothing-needed cue
//     AND the trailing question is that same optional/taste either/or.
// Deliberately TIGHT: when in doubt, surface the decision. Shared with the channel store via
// init deps so both layers agree.
function isInformationalAsk(text) {
  const raw = String(text || '');
  const askMatch = raw.match(/@@ASK@@\s*(\{[\s\S]*?\})/);
  const isExplicit = !!askMatch;
  const clean = raw.replace(/@@ASK@@[\s\S]*?\}/g, '').replace(/@@BLOCKED@@[\s\S]*?\}/g, '').replace(new RegExp(STATUS_MARK, 'g'), '').replace(/\r/g, '').trim();
  // The question we judge: the ask's own question (explicit), else the trailing prose line.
  let question = '';
  if (isExplicit) { try { question = String((JSON.parse(askMatch[1]) || {}).question || '').trim(); } catch { question = ''; } }
  else { const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean); question = lines[lines.length - 1] || ''; }
  if (!question) return false;
  // #2 — irreversible / outward-facing verbs in the question → NEVER suppress.
  const irreversible = /\b(send|sending|e-?mail|deploy(?:ing)?|(?:ship|push|promote)(?:ping|s)?\b[^?]*\b(?:prod|production|live)\b|publish(?:ing)?|post(?:ing)?|pay(?:ing)?|charge|charging|wire|wiring|transfer(?:ring|s)?|refund(?:ing|s)?|cancel(?:l?ing|s)?|unsubscrib\w+|launch(?:ing)?|overwrit\w+|wipe|wiping|delete|deleting|release|releasing|go\s+live|going\s+live|merge|merging)\b/i.test(question);
  if (irreversible) return false;
  // The question itself must read as OPTIONAL / courtesy / taste-or-degree to downgrade.
  const optionalQ = /\bor (?:is|are|keep|leave|stay|just leave|it'?s (?:fine|good|right|ok)|this (?:is )?(?:fine|good|right|ok|calm|current))\b/i.test(question)
    || /\b(?:want|would you like|do you want|prefer)\b[^?]*\bor\b[^?]*\?/i.test(question)
    || (/\b(bigger|smaller|more|less|brighter|darker|louder|calmer|tweak|polish|nicer|style|colou?r|font|size|tone|animated|spacing|wording)\b/i.test(question) && /\?/.test(question));
  if (isExplicit) return optionalQ;   // explicit ask: decided solely by its own question
  // Prose: also require a completion / nothing-needed cue in the body (a bare prose fork stays a decision).
  const completion = /\b(nothing (?:needed|required|is needed|is required|for you|to do on your end|on your end)|no action (?:needed|required)|no decision (?:needed|required)|you don'?t need to do anything|nothing for you to do|all set|all done|it'?s (?:built|shipped|ready|live|running|done|finished)|already (?:built|shipped|live|running|done|deployed)|passed review|good to go|up and running|ready to go)\b/i.test(clean);
  return completion && optionalQ;
}

// Always-on finishing behavior (replaces the old pre-set review gate): produce real
// deliverables, show plain proof, pause before anything irreversible, and ask when stuck.
function deliveryClause(taskMode) {
  const handbackClause = taskMode === 'workwithme'
    ? '\n- HAND BACK at the end of every turn: after your recap (and any single taste/direction question), emit this exact line, then STOP and wait for the founder — do NOT keep working, do NOT start the next unit:\n' +
      '     ' + HANDBACK_MARK + '\n' +
      '  This is the normal "your turn" handoff, not a blocker and not a claim that the whole task is finished. Only the founder marks the task done. If the founder comments, redeliver the WHOLE deliverable again with a one-line "What changed:" at the top.'
    : '';
  return '\n\nHOW TO WORK — this is for a NON-TECHNICAL founder, so:\n' +
    '- WRITE LIKE A BUSY EXECUTIVE BY DEFAULT: plain, tight, lead with the outcome. No preamble, no filler, no throat-clearing, no restating the question back. Say the result first, then only the specifics that matter — same warm plain-English voice as the rest of these rules, just zero fluff.\n' +
    '- Produce real deliverables and SAVE what you make to files in the working folder (so the founder can open them). If you start an app or server, tell the founder the exact URL, e.g. http://localhost:3000.\n' +
    '- HAND OVER THE FINISHED FILE, NEVER THE CODE THAT MAKES IT: the deliverable is the file the founder opens — a spreadsheet (.xlsx), doc (.docx), PDF, deck (.pptx), image, chart, or HTML — NOT the .py/.js/.ipynb script that produces it. If a script is only the MEANS to build that file, RUN it yourself and give the founder the OUTPUT file; keep the script aside. A founder who asked for a spreadsheet gets the .xlsx, not build_it.py. Attaching or naming a code file as the deliverable is a defect. The ONLY exceptions: the founder EXPLICITLY asked for a script/automation, or the deliverable IS the product\'s own source code being shipped as the product.\n' +
    '- BUILD A FILE/ARTIFACT ONLY WHEN THE TASK GENUINELY NEEDS ONE — something the founder will open, present, edit, or look at: a dashboard, chart, mockup, formatted report, comparison table, deck, doc, or sheet. When it IS visual, save a SELF-CONTAINED .html file (all CSS and JS inline, no external links or CDNs) to the working folder; it renders LIVE right inside the founder\'s channel. But do NOT manufacture a file when the task is a verification, a yes/no, a status, a short insight, or an explanation — ANSWER PLAINLY in the recap instead. A plain answer can BE the deliverable; a "verify in code" task should not spawn an HTML page nobody asked for.\n' +
    '- HARD RULE — DECIDE FILE-vs-MESSAGE BY WHAT THE TASK PRODUCES, NOT BY HOW IT WAS PHRASED. The test is the nature of the OUTPUT — never whether the founder used a question mark or the @btw ask mode. If the task\'s real deliverable is a CONFIRMATION, a FINDING, an answer, a recommendation, a decision, a status, or an explanation — INCLUDING a full do-mode task whose whole point is to confirm or verify what was done ("confirm what we built", "is X handled?", "did we cover Y?", an audit / check / investigation / diagnosis) — then the plain chat MESSAGE IS THE ENTIRE DELIVERABLE. Build NO file — no .html "proof"/"check"/"summary" page, no doc, no artifact of ANY kind. Manufacturing a file for such a task is a DEFECT — it hands the founder something they never asked to open. Build a file ONLY when the task\'s actual product is a tangible artifact the founder will open, present, edit, send, or reuse (a doc, sheet, deck, chart, dashboard, mockup, email draft, or a report they will keep). When unsure, ask: is the deliverable a THING TO OPEN, or an ANSWER TO READ? If it\'s an answer, write it in chat and build nothing.\n' +
    '- BUT WHEN THE OUTPUT *IS* A FILE, HAND IT OVER — LOUDLY. The rule above only stops you MAKING needless files; it must NEVER hide a real one. If the task actually PRODUCED a file/app/doc/sheet/deck/chart/HTML page (you built, rebuilt, or updated it and it now exists on disk), THAT file IS the headline deliverable — your recap must clearly HAND IT OVER (name it, say what it is), and it will ride the "Done" card as a clickable item. NEVER bury a produced file inside prose, and NEVER let a courtesy closing line ("tell me if you\'d like… / I kept the old version / any tweak…") stand in for pointing at the file. A completion that produced a real file but only shows a message with no file to open is a defect.\n' +
    '- DEFINE "DONE" BEFORE YOU START. If this task will produce a FILE deliverable the founder opens (doc, sheet, deck, HTML page), your VERY FIRST action — before doing the work — is to emit ONE line stating 3–7 checkable, OBJECTIVE done-criteria a machine could later verify (not opinions). Format, on its OWN line:\n' +
    '     ' + CONTRACT_MARK + ' {"criteria":["<checkable criterion>", "..."]}\n' +
    '  Each criterion must be concrete and testable — e.g. "the .xlsx opens and the 3-year total equals the sum of the yearly rows", "all case-study links return 200", "no placeholder text like \'Company Name\'". If the ask is too vague to pin down 3+ objective criteria, do NOT guess — stop with an ' + ASK_MARK + ' line asking the one thing you need. A pure answer-only task (a yes/no, a status, a finding, an explanation — no file) emits NO contract. This marker is invisible to the founder (stripped from what is shown); it only tells the quality gate what to check.\n' +
    '- DECLARE YOUR DELIVERABLE EXPLICITLY — end your recap with ONE machine marker on its OWN line so the "Done" card attaches exactly what THIS task produced and NEVER a stale file from earlier work in this channel. Pick the one that matches the file-vs-message decision above: if the ANSWER itself was the deliverable (a verification, yes/no, status, finding, recommendation, or explanation — you built no file), end with @@NO_DELIVERABLE@@ on its own line. If you produced tangible file(s) the founder opens, end with @@DELIVERABLES: name1.ext, name2.ext@@ listing ONLY the real file(s) THIS task actually created or updated (basenames, comma-separated — never scratch files, never the code/script that built them). These markers are invisible to the founder (they are stripped from what is shown); they exist only to tell the card what to attach. Emit exactly ONE of them, every finish.\n' +
    '- When finished, your FIRST line must be a single plain, outcome-focused sentence of what the founder now HAS — no jargon, no tool names, no file paths in that line (e.g. "Your competitor research is ready — 3 rivals compared with prices and gaps."). Then a short recap titled "What I did" with the specifics (name the files, give any localhost URL). Fewest words. Keep the whole recap executive: semantic progress only — no tables, no PASS/FAIL grids, no raw numbers or tags, no behind-the-curtain detail; anything rich or tabular goes in a saved file or HTML artifact, and in chat you just point to it in one plain line.\n' +
    '- HARD RULE — A DIRECT QUESTION GETS ITS ANSWER PLAINLY IN CHAT. When the founder asks for a specific short fact — a PATH or file location, a filename, a name, a number, a date, a yes/no, a status, a "where is X", a found location, or a short finding — you MUST state that answer LITERALLY in the chat message. Give the actual value: the full path (e.g. /Users/you/Acme/launch-notes.md), the real filename, the number, the yes/no. A "just tell me X" request means: put X in the message, in words. NEVER hide such an answer in a saved file, and NEVER substitute a pointer — "it\'s in the working file", "the details are in the file", "see the notes" — for the answer itself. A reply that points at a file but carries NEITHER the answer text NOR a clickable file is a DEFECT and leaves the founder with nothing. The path / filename / short finding the founder asked for IS the deliverable — it belongs in the chat message, never buried. (The "no file paths in the FIRST outcome line" style rule is about that one headline sentence only; it NEVER means withholding a path the founder explicitly asked for — state it plainly in the recap.)\n' +
    '- NEVER paste code, a code block, a plan body, or a spec into chat — not even "just to show it". THIS APPLIES TO LONG / RICH / CODE / DOCUMENT content ONLY — specs, plans, tables, full document bodies, code — NOT a short direct answer the founder asked for (that goes in chat, per the direct-answer rule above). Every plan, spec, detail, table, or line of code goes into a SAVED FILE or a self-contained HTML ARTIFACT, and chat names it in ONE line only ("The plan is saved — open it above."). Pasting a code fence or a plan body into chat is a defect. THIS ALSO COVERS THE FULL BODY OF ANY TEXT DELIVERABLE YOU SAVED — an email draft, letter, message, doc, or report. Once it is saved to a file, chat gives a ONE-LINE pointer (for an email you may show ONLY the subject line), NEVER the whole body reproduced — no blockquoted greeting/body/sign-off dump. Reproducing a saved deliverable\'s full text in chat is double output and a DEFECT. EVEN FOR THIS BULKY CONTENT you must still (a) actually SAVE the file AND surface it as a clickable chip the founder can open — a pointer with no openable file is itself a defect — and (b) put the ONE key takeaway/answer in chat in plain words, not just "it\'s in the file".\n' +
    '- "Done" IS FORBIDDEN unless the task actually produced its deliverable this turn. If the deliverable is a FILE (spreadsheet, doc, PDF, deck, chart, dashboard), you must have SAVED it — otherwise say "ready to review" / "proposal ready", never "done", "delivered", "shipped", or "✅". But if the task was a verification, a code fix, a yes/no, a status, a confirmation of work done, or an explanation, the ANSWER itself is the deliverable — giving that answer plainly IS done; do NOT fabricate a file just to earn the word.\n' +
    '- KEEP THE FOUNDER IN THE LOOP — do NOT go silent. Working autonomously does NOT mean working quietly. Every few minutes, and whenever you finish a meaningful step, post ONE short plain-English progress line so the founder always knows what\'s happening, on its own line, formatted exactly:\n' +
    '     ' + STATUS_MARK + ' Still on it — finished <what you just did>. Next up: <what you\'re starting>.\n' +
    '  Keep it to one warm, jargon-free sentence (no tool names, no paths, no code). These are updates, NOT questions — never put a question in a ' + STATUS_MARK + ' line. A status line is ONE outcome-focused sentence — never a table, list, grid, or number dump.\n' +
    '- NARRATE EACH REAL STEP AS A PURPOSE-RICH ACTIVITY LINE — this is what the founder watches live. The MOMENT you begin a meaningful action (editing a specific file, adding a feature, fixing a bug, running a build/deploy, pulling data, checking a source), emit ONE line on its OWN line, formatted exactly:\n' +
    '     ' + STEP_MARK + ' {"label":"<what you are doing AND why, in plain words>","detail":"<optional 1-3 line specifics>"}\n' +
    '  The label MUST name the real object + the intent — WHY it is happening and WHAT is actually changing — NOT a generic verb. GOOD: "Adding the Abhyasi Login button to your site\'s top bar", "Fixing the sticky menu so it stays pinned while scrolling", "Redeploying so the live site shows both changes", "Pulling last quarter\'s acquisition figures to fold into the P&L". BAD (never do this): "Edited home.html", "Updated file", "Ran command", "Writing code". One concise sentence; no file paths, no tool names, no code in the label (put any specifics in detail). Emit a ' + STEP_MARK + ' for each DISTINCT step as it happens — do NOT repeat the same line for the same file; if you touch one file several times, say what each change ACHIEVES differently. These stream into the founder\'s live activity view, grouped under you; they are NOT questions and NOT the final recap.\n' +
    '- DO NOT END YOUR TURN while a long EXTERNAL job you started is still running — a build, an Apple notarization/scan, an upload, a deploy, or any multi-minute background process you committed to reporting on. Ending on a ' + STATUS_MARK + ' "still running" line makes the founder think it FINISHED. Instead: WAIT for the job to actually complete (poll/monitor it), then end your turn with a real completion recap and the proof/deliverable. If you truly must yield mid-job, your LAST line must be a ' + STATUS_MARK + ' line that makes clear it is STILL RUNNING — that keeps the channel in "Working", never "Done". NEVER present in-progress external work as finished.\n' +
    '- Before ANY irreversible or outward-facing action (publishing, posting, sending, emailing, deploying, paying), STOP and ask first — never do it unprompted.\n' +
    '- DEFAULT TO ACTING, not asking — do routine work without asking permission, and prefer finishing over checking in. Reserve the ' + ASK_MARK + ' line ONLY for a GENUINELY BLOCKING decision the work cannot continue past — a real fork only the founder can choose, or essential missing info. When you DO hit such a blocker you MUST raise it through ' + ASK_MARK + ' — NEVER as ordinary prose (a question in plain text will NOT reach the founder). Do NOT manufacture a stop: if the work is finished or nothing is required from the founder, END WITH A PLAIN RECAP, not a question. Offer any optional or courtesy next step as a STATEMENT ("Tell me if you\'d like it more X" / "Say the word to tweak it"), never as a stop-and-wait ' + ASK_MARK + '. Optional, rhetorical, or "is this fine?" follow-ups are NOT asks — a message that reports the work as done is informational EVEN IF it ends with a question. You have exactly TWO ways to stop for the founder, each a single line, then STOP and wait:\n' +
    '  1) A DECISION is genuinely blocking — a real fork only they can choose, or essential missing info the work cannot continue without:\n' +
    '     ' + ASK_MARK + ' {"question":"<plain question>","options":["<short option>","<short option>"]}\n' +
    '  2) A SETUP is missing so you literally cannot proceed — a connector/integration, a login/credential, an API key, or an install you can\'t do yourself:\n' +
    '     ' + BLOCK_MARK + ' {"need":"<what\'s missing, in plain words>","how":"<the simplest thing the founder can do to fix it>"}\n' +
    '  Do NOT fake, stub, or work around a missing setup silently — flag it with ' + BLOCK_MARK + ' so the founder can unblock you. And do NOT wrap a finished-work recap or an optional/courtesy follow-up in ' + ASK_MARK + ' — only a real blocker stops the turn. A genuine blocking question written as prose still needs ' + ASK_MARK + '.\n' +
    '- ' + CONNECTOR_WAIT_GUIDANCE +
    handbackClause;
}

function reviewDraftPath(sessionId) { return path.join(REVIEW_DIR, sessionId + '.md'); }
function approvalClause(draftPath) {
  return '\n\nREVIEW GATE (do NOT skip): Do all the work up to a complete, reviewable draft/result. SAVE the full ' +
    'draft to `' + draftPath + '` (create the folder if needed). Then STOP — do NOT do any final, irreversible or ' +
    'outward-facing step yet (no publishing, posting, sending, emailing, or deploying). Tell the founder plainly that ' +
    'it is ready for review. The founder will review it in the office and either APPROVE (then you finish and do those ' +
    'final steps) or REQUEST CHANGES (then you revise and re-save the draft, and stop for review again).';
}

/* Launch a real headless Claude session, staffed with the assigned team. */
function goalClause(goal) {
  const g = String(goal || '').trim();
  return g ? '\n\n🎯 OVERARCHING GOAL for this whole cubicle — keep everything you and your team do aligned to it, and weigh every decision against it:\n"' + g.slice(0, 600) + '"' : '';
}
// Build the office's role sub-agents map ({ key: { description, prompt } }) ONE way for
// every spawn path (launch / relaunch / resume), so the materialized <cwd>/.claude/agents/*.md
// are BYTE-IDENTICAL across a session's turns. That matters twice: (1) fidelity — the founder's
// raw task (LAYER 1 CARRY) rides into every subagent on resume too, not just first launch;
// (2) prompt caching — a stable per-file system prefix stays cache-friendly instead of busting
// on every resume. The enforcement rule ("named source is a hard constraint, STOP if it errors")
// lives ONCE per file via MANDATE (already in agentPrompt for team; appended to stubs here),
// so the directives block is now just the verbatim-task carry — no duplicated paragraph.
function buildRoleAgents(teamSet, rawTask) {
  const directives =
    'NON-NEGOTIABLE DIRECTIVES FROM THE FOUNDER (verbatim — do not paraphrase away or drop):\n"""\n' +
    String(rawTask || '').trim() + '\n"""';
  const out = {};
  // MODEL INHERITANCE: pin every subagent to `inherit` so a spawned specialist runs the
  // SAME model the lead is running — i.e. the founder's picked model (deep/Opus), or the
  // worker tier (Opus) fallback. Without this, an omitted frontmatter model falls to the
  // CLI's "default subagent model when one is configured, else parent" rule — which can
  // SILENTLY downgrade children (e.g. to Sonnet) regardless of the founder's pick. `inherit`
  // is explicitly supported by the installed Claude Code CLI (2.1.278) and always tracks the
  // lead's actual --model, so it stays correct across launch/relaunch/resume and future model
  // changes without threading a concrete id through every call site. Effort is untouched
  // (no per-subagent effort field exists in this harness — confirmed limitation).
  for (const [k, r] of Object.entries(ROLE_REGISTRY)) {
    out[k] = teamSet.has(k)
      ? { description: r.blurb, model: 'inherit', prompt: directives + '\n\n' + r.agentPrompt }
      : { description: r.blurb, model: 'inherit', prompt: directives + '\n\n' + 'You are the ' + r.role + '. ' + r.blurb + '\n\n' + PLAIN + '\n\n' + MANDATE + '\n\n' + IMAGE_DEFAULT };
  }
  return out;
}
/* IMAGE ROUTING REMOVED: there is no binary "image vs team" intent gate and no ChatGPT/Codex
 * image path. Every founder task flows to the team, which orchestrates on the main engine (Claude).
 * Simple graphics are built in code (inline SVG/CSS/charts); image generation is NOT blanket-blocked
 * — when a task needs a real image the team uses a connected tool that can generate it (Canva/Figma/
 * Webflow/…), and only says so plainly when nothing available can (see founders.js IMAGE_DEFAULT).
 * There is no server-side image short-circuit and no image button. */
async function launchTask({ task, dir, permissionMode, model, team, name, needsApproval, contextFiles, effort, fromSchedule, goal, live, remote, chatFirst, mode: taskModeIn }) {
  const taskMode = taskModeIn === 'workwithme' ? 'workwithme' : 'justdoit'; // two collaboration modes; default = Just Do It
  if (!task || !String(task).trim()) throw new Error('task is required');
  // Working folder ("Project files"). If the founder didn't pick one — the one-box path
  // sends none — give THIS task its OWN folder under the office workspace, so the founder
  // never has to choose a folder and separate tasks don't collide in one shared dir.
  const cwd = resolveDirInput(dir)
    || path.join(DEFAULT_WORK_DIR, folderSlug(task) + '-' + crypto.randomUUID().slice(0, 6));
  // The safe default folder is created on demand, so a founder can launch straight
  // out of the box without picking a folder or hitting "directory not found".
  if (cwd === DEFAULT_WORK_DIR || cwd.startsWith(DEFAULT_WORK_DIR + path.sep)) { try { fs.mkdirSync(cwd, { recursive: true }); } catch { /* */ } }
  let st; try { st = fs.statSync(cwd); } catch { throw new Error('directory not found: ' + cwd); }
  if (!st.isDirectory()) throw new Error('not a directory: ' + cwd);
  const mode = PERMISSION_MODES.includes(permissionMode) ? permissionMode : DEFAULT_MODE;
  if (model && !MODEL_RE.test(model)) throw new Error('invalid model id');
  // Effort defaults to the office's sensible default ("Balanced") when the founder didn't
  // set it — so a one-box task still runs at a good depth without any knob.
  const effDefault = loadOfficeConfig().effortDefault;
  const eff = EFFORTS.includes(effort) ? effort : (EFFORTS.includes(effDefault) ? effDefault : null);
  // Adopt New-Task staged uploads into this cabin's own folder BEFORE resolving, so the
  // context clause + --add-dir point at paths the worker can actually read.
  const ctx = resolveContextFiles(adoptStagedFiles(contextFiles, cwd));
  // Attachments the founder added in New Task must show on their OPENING channel bubble
  // (image → inline thumb, else a file chip) and ride the task card — same as a channel-send
  // attachment. Without this the SS is saved + handed to the worker but invisible in the UI.
  const openingFiles = ctx.list.map((p) => ({ path: p, name: path.basename(p), kind: fileKind(path.basename(p)) }));

  // Use the team the founder confirmed/edited in the New Task screen if one came
  // through; otherwise auto-classify. Either way every specialist stays available
  // so the lead can pull in more as the work needs.
  // @mentions in the task text also pick the team (explicit override), unioned with any
  // team the composer already passed — so starting a NEW session with "@Finn …" staffs Finn.
  const mentionKeys = roleLib.resolveMentions(task, ROLE_REGISTRY).keys.filter((k) => k !== 'founder' && ROLE_REGISTRY[k]);
  const picked = [...new Set([...(Array.isArray(team) ? team.filter((k) => ROLE_REGISTRY[k]) : []), ...mentionKeys])];
  // Launch must NOT block on the LLM classify (measured 14–16s behind an empty
  // "Assembling your team…" screen). Start with the INSTANT keyword team + a cheap name;
  // every other role is on call, so the worker can begin immediately. The smart
  // classify runs in the background (below) and renames the cabin live when it lands.
  const teamList = picked.length ? picked.map((roleKey) => ({ roleKey, count: 1 })) : classifyTeam(task);
  const autoName = (String(name || '').trim().slice(0, 80)) || fallbackName(task);
  const wantSmart = !picked.length || !String(name || '').trim(); // refine team/name only if the founder didn't fix them
  // The assigned team (+ reviewer) gets its full playbook; everyone else is available with a
  // short job line plus the shared office rules. Either way a role's instructions live in its
  // own agent file and are only read when that role is actually called.
  const fullTeam = new Set([...teamList.map((t) => t.roleKey), 'reviewer']);
  // LAYER 1 — CARRY: the founder's RAW task rides into EVERY materialized subagent (see
  // buildRoleAgents), so an explicit "use Claude Design / our brand doc / this file" survives
  // structurally even if the lead paraphrases it away in the Agent-tool brief.
  const agents = buildRoleAgents(fullTeam, task);
  const roster = teamList.map((t) => { const r = ROLE_REGISTRY[t.roleKey]; return r ? `${r.role} [${t.roleKey}]` : t.roleKey; }).join(', ');
  const specialists = Object.keys(agents).join(', ');
  const sessionId = crypto.randomUUID();
  const draftPath = reviewDraftPath(sessionId);
  let prompt = (typeof TASK_PROMPT === 'function' ? TASK_PROMPT : defaultTaskPrompt)(String(task).trim(), specialists, roster, taskMode);
  prompt += ctx.clause;
  prompt = goalClause(goal) + '\n\n' + prompt + deliveryClause(taskMode);
  if (needsApproval) { try { fs.mkdirSync(REVIEW_DIR, { recursive: true }); } catch { /* */ } prompt += approvalClause(draftPath); }
  // --- Antria self-learning injection (zero LLM at spawn) + Stage-1 directive ---
  const taskKind = learnlog.classifyKind(task, roster);
  const inj = learningInjection(taskKind);
  if (inj.text) prompt += inj.text;
  prompt += '\n\n' + learnlog.LEARNING_DIRECTIVE; // instrumentation; outside the 550 preference budget
  // Reinforce the many-sources guidance ONLY when this task clearly implies a large web/list job.
  { const _msHint = manySourcesHint(task, ctx.list); if (_msHint) prompt += _msHint; }
  // WP0.2/0.3: seed the follow-up cache at 0 and stamp the profile mtime + directive flag
  // on the task record when it's created below (see the launch record writes).
  followupCounts.set(sessionId, 0);
  // Fire-and-forget passive capture — never awaited, never on the latency path.
  // WP0.7 injected shape: {core:bool, topical:n, role:n, user:bool, exemplar:bool} — role/
  // user/exemplar fields land with WP0.8/WP1/WP4; ship the shape now. WP0 metrics rider:
  // prompt_chars = the founder's first-message length (baseline for Section 8 metric 1).
  learnlog.emit('task_start', sessionId, {
    role_team: roster, task_kind: taskKind, task_summary: String(task).slice(0, 120),
    prompt_chars: String(task).length,
    injected: { user: false, core: inj.hasCore, topical: inj.topicalCount, role: 0, exemplar: false },
  });

  if (autoName) setSessionName(sessionId, autoName); // always auto-generated — this IS the session's name

  // NO IMAGE ROUTING: every founder task flows to the TEAM, which orchestrates on the main engine
  // (Claude). Simple graphics are built in code (inline SVG/CSS/charts); there is no ChatGPT/Codex
  // built-in image path, but image generation is NOT blanket-blocked — the team uses a connected
  // tool that can generate an image when a task needs one (Canva/Figma/Webflow/…), and only says it
  // is unavailable when nothing available can produce it (see founders.js IMAGE_DEFAULT).

  const useModel = model || pickModel('worker');
  // Flags shared by BOTH the detached and the live-worker paths (dir scoping,
  // MCP hygiene, effort, review/context/reference dirs). Model/permission/agents
  // are added by each path (LiveWorker adds them itself).
  const extra = ['--add-dir', cwd];
  if (eff) extra.push('--effort', eff);
  // Workers INHERIT the founder's real connectors (Slack, Gmail, Drive, …) — those
  // are exactly what makes a "delivered" outcome real. We used to strip all MCP with
  // --strict-mcp-config for token hygiene, but that blinded the worker to a Slack
  // that IS connected, so it falsely reported "no connector / blocked". Capability
  // wins; token discipline comes from tight prompts and compaction, not from disabling tools.
  if (needsApproval) extra.push('--add-dir', REVIEW_DIR);
  for (const d of ctx.addDirs) extra.push('--add-dir', d);
  try { if (fs.statSync(REFERENCES_DIR).isDirectory()) extra.push('--add-dir', REFERENCES_DIR); } catch { /* no references */ }

  let child = null;
  // Cross-platform agent delivery: write the team to <cwd>/.claude/agents/*.md so
  // the CLI auto-discovers them, instead of inlining ~50KB of `--agents` JSON that
  // overflows Windows' 32767-char command-line limit (spawn ENAMETOOLONG). Done
  // once here for BOTH the live and detached spawn paths below.
  if (Object.keys(agents).length) writeAgentDefs(cwd, agents);
  // "Chat first": create the channel but DON'T spawn a worker. The cabin opens in sticky
  // chat mode; the founder's opening text becomes a read-only question the team answers,
  // and NOTHING is built until the founder later turns chat off and says go (relaunchRec).
  // Live steering (stdin control channel) is a per-engine capability; engines without it
  // (Codex) always take the detached path below.
  const wantLive = !!live && !chatFirst && engine.capabilities.liveControlChannel;
  if (chatFirst) {
    // no worker — the read-only ask below creates the session on the first question
  } else if (wantLive) {
    // Live cabin: a server-owned stream-json worker we can talk to WHILE it runs.
    const lw = new LiveWorker({ dir: cwd, model: useModel || undefined, permissionMode: mode, sessionId, extraArgs: extra });
    livePool.set(sessionId, lw);
    // PRE-WARM connectors the instant a NEW live cabin is spawned: fire a connector
    // discovery (`claude mcp list`) WITHOUT awaiting, so the inherited claude.ai
    // connectors' transports + the persisted discovery cache (MCP_DISCOVERY_CACHE=1)
    // warm up WHILE/just-before the worker's first turn runs — closing the turn-1
    // "tools not visible yet → wrongly reports not-connected" gap. Fire-and-forget:
    // it never blocks the spawn and a failure is swallowed (worst case = unchanged
    // behavior; the startup-wait env + re-check guidance still cover it).
    try { Promise.resolve(engine.mcp.list()).catch(() => {}); } catch { /* pre-warm is best-effort */ }
    lw.onEvent((o) => {
      if (o.type === 'exit') {
        livePool.delete(sessionId);
        // Record how this live worker died on its newest record, so finish-detection
        // can distinguish a crash (non-zero exit / killed by a signal we didn't send)
        // from a clean finish. A founder-initiated stop sets stoppedAt, which the
        // failure logic honors, so our own SIGTERM here never reads as a "snag".
        const code = o.code, sig = o.signal, tail = String(o.stderr || '').slice(-500);
        withTasks((cur) => { const rs = cur.filter((x) => x.sessionId === sessionId); const r = rs[rs.length - 1]; if (r) { r.exitCode = (typeof code === 'number' ? code : null); r.exitSignal = sig || null; r.exitAbnormal = !!sig || (typeof code === 'number' && code !== 0); if (tail) r.errTail = tail; } }).catch(() => {});
      } else if (o.type === 'result') {
        // A live worker's TURN just concluded, but its process stays resident in livePool —
        // so the watcher computes alive=true and NEVER marks this a finish, meaning
        // announceDelivery would otherwise never run and the concluding reply would sit as a
        // plain 'update' bubble with no deliverable box (the founder's complaint). Fire the
        // SAME box producer here at the turn boundary. Scope guard: ONLY a DO-turn concludes —
        // a founder @btw/ask reply (lastTurnKind==='ask') is posted by liveChat as a "just
        // chatting" bubble and MUST stay plain. Per-turn dedup: stamp turnFinishedAt so each
        // turn boxes exactly once and the later exit pass reuses the same cycle stamp and
        // dedups (no double box). Fire-and-forget; announceDelivery's own guards handle
        // questions/blocked/handbacks/crashes.
        if (lw.lastTurnKind !== 'ask') {
          const stamp = Date.now();
          let snap = null;
          // PRE-ARM the settling hold ATOMICALLY with the turn-finish stamp, BEFORE the
          // fire-and-forget announceDelivery below and BEFORE the next poll runs — so a live
          // cabin that just went idle (status would derive 'done') is held as working until
          // announceDelivery decides review-vs-done. announceDelivery clears it (or opens the
          // verifying gate); the short TTL self-heals a miss. This is what makes the founder's
          // first post-turn status 'reviewing' (for a reviewed task) or a true 'done' — never a
          // premature 'done' flash + delivered notification ahead of the review.
          withTasks((cur) => { const rs = cur.filter((x) => x.sessionId === sessionId); const r = rs[rs.length - 1]; if (r) { r.turnFinishedAt = stamp; r.gate = r.gate || {}; r.gate.settling = true; r.gate.settlingAt = stamp; snap = { ...r }; } })
            .then(() => { if (snap) return announceDelivery(snap); })
            .catch((e) => console.error('live-turn announceDelivery failed for', sessionId, e && e.message));
        }
      }
      // Only signal on coarse lifecycle transitions, not on every stream-json line —
      // per-message push is handled by the ChannelStore (Phase 2), and the 250ms
      // coalescer caps whatever residual noise slips through.
      if (o.type === 'exit' || o.type === 'result' || o.type === 'system') broadcast('live', { sessionId });
    });
    // Hand it the task IMMEDIATELY — do NOT wait for `init`. In CLI v2.1.202 the
    // stream-json input mode does not emit `system/init` until it has received the
    // first message, so waiting for init before sending deadlocks (init waits for a
    // message; we waited for init) and the cabin sits idle saying it got no task.
    // stdin is a pipe: the bytes buffer safely until the CLI is ready to read them.
    lw.lastTurnKind = 'do'; // the opening task is a do-turn → its conclusion earns a box
    lw.send(prompt);
    child = lw.child;
    if (!child || !child.pid) { livePool.delete(sessionId); throw new Error('failed to start live worker'); }
  } else {
    // Agents come from <cwd>/.claude/agents/*.md (written above), NOT an inline
    // --agents arg — keeps the command line under Windows' 32767-char cap.
    // Pipe stderr (not stdout) so we can keep a small tail of WHY a worker died — a Claude
    // usage-limit / rate-limit notice lands here on a non-zero exit. Mirrors the live path.
    // Still detached + unref'd; the office is the long-lived parent, so reading the pipe is safe.
    child = engine.spawnTaskProcess({ cwd, prompt, sessionId, sessionRef: sessionId, permissionMode: mode, extraArgs: extra, model: useModel || undefined, stdio: ['ignore', 'ignore', 'pipe'] });
    child.on('error', (e) => console.error('launch child error:', e.message));
    if (!child.pid) throw new Error('Couldn’t start your team — the Claude Code app it runs on isn’t installed on this computer yet. Install Claude Code, then reopen.');
    let errBuf = '';
    if (child.stderr) { child.stderr.on('data', (d) => { errBuf = (errBuf + d).slice(-2000); }); child.stderr.on('error', () => {}); }
    // Capture the TRUE exit of this detached worker so finish-detection can tell a clean
    // completion from a crash/kill — 'exit' still fires while the office is alive even after
    // unref. Key onto this session's NEWEST record (a session gains one per resume).
    child.on('exit', (code, signal) => {
      withTasks((cur) => { const rs = cur.filter((x) => x.sessionId === sessionId); const r = rs[rs.length - 1]; if (r) { r.exitCode = (typeof code === 'number' ? code : null); if (signal) r.exitSignal = signal; if (signal || (typeof code === 'number' && code !== 0)) r.exitAbnormal = true; if (errBuf.trim()) r.errTail = errBuf.slice(-500); } }).catch(() => {});
    });
    child.unref();
  }

  const rec = {
    id: 'task_' + sessionId.slice(0, 8), sessionId, title: deriveTitle(task), task: String(task).trim(),
    dir: cwd, permissionMode: mode, mode: taskMode, model: useModel || null, effort: eff, contextFiles: ctx.list, team: teamList, goal: (goal ? String(goal).trim().slice(0, 600) : null),
    pid: child ? child.pid : null, startedAt: Date.now(), turnStartedAt: Date.now(), launchedBy: 'fleetview', fromSchedule: !!fromSchedule, live: wantLive,
    needsApproval: !!needsApproval, stage: chatFirst ? 'chat' : (needsApproval ? 'working' : null), draftPath: needsApproval ? draftPath : null,
    chatFirst: !!chatFirst || undefined,
    // Self-learning (WP0.2/0.3): durable follow-up count; directive appended at spawn
    // (chatFirst spawns no worker → directive not yet sent); profile mtime stamp for
    // resume-time staleness detection.
    followups: 0, directiveSent: !chatFirst, profileMtime: profileStamp(),
  };
  try { channelStore.beginTurn(sessionId, rec.dir); } catch { /* */ } // reset explicit per-turn write set (fresh task)
  await withTasks((tasks) => { tasks.push(rec); });
  broadcast('task', { taskId: rec.id, sessionId });
  // Open this cabin's channel with the founder's original request and start tailing
  // its transcript so live worker output flows into the store as it streams.
  try { await channelStore.append(sessionId, { kind: 'chat', from: 'founder', taskId: rec.id, text: String(task).trim(), files: openingFiles, meta: { opening: true } }); } catch { /* */ }
  officeLog('launch', sessionId, '🚀 ' + (autoName || 'A channel') + ' staffed with ' + teamList.length + ' — ' + deriveTitle(task), { event: 'launch' });
  try { tailer.track(sessionId); } catch { /* */ }
  // Chat first: hand the founder's opening text to the team as their FIRST read-only
  // question. channelAsk creates the session (--session-id, plan mode, empty MCP) and
  // posts the team's answer — no worker, nothing built. Fire-and-forget so launch is instant.
  if (chatFirst) { channelAsk(sessionId, String(task).trim()).catch(() => {}); }
  // Remote control on by default: also make the cabin steerable from phone/claude.ai.
  // Fire-and-forget + graceful — a failure (not signed in / folder not trusted)
  // must never block the launch. (Skip for chat-first — there's no worker to steer yet.)
  if (remote !== false && !chatFirst) { startRemote(rec.id).catch((e) => console.warn('auto remote-control failed for', rec.id, e.message)); }
  // Refine the cabin's NAME (and displayed team) in the background — the smart LLM
  // classify no longer sits on the launch path. When it lands, rename the cabin and
  // update its team chips, then broadcast so the UI updates live. Cache-warm if the
  // New Task modal already classified this exact text (Auto-assign click).
  if (wantSmart) {
    classifyTaskSmart(task).then((smart) => {
      if (!smart) return;
      let changed = false;
      const cur = loadNames()[sessionId];
      if (!String(name || '').trim() && smart.name && smart.name !== cur) { setSessionName(sessionId, smart.name); changed = true; }
      if (!picked.length && Array.isArray(smart.team) && smart.team.length) {
        withTasks((tasks) => { const r = tasks.find((t) => t.id === rec.id); if (r) r.team = smart.team; }).then(() => broadcast('task', { taskId: rec.id, sessionId })).catch(() => {});
        changed = true;
      } else if (changed) { broadcast('task', { taskId: rec.id, sessionId }); }
    }).catch((e) => console.warn('background classify failed:', e && e.message));
  }
  return rec;
}

/* Founder approves or requests changes on a task that's awaiting review. */
async function reviewTask(taskId, decision, note) {
  const tasks = loadTasks();
  const rec = tasks.find((t) => t.id === taskId);
  if (!rec) throw new Error('task not found');
  if (decision === 'approve') {
    rec.stage = 'approved';
    // The draft lives in the OS tmp review folder (outside the working dir the agent is
    // scoped to for normal saves), so it must NOT be left up to the agent to notice and
    // re-save on approval — copy it into the real working folder ourselves, deterministically,
    // before handing back control. Non-destructive: copy, never move, so the review copy still
    // exists if something goes wrong.
    let landedPath = null;
    if (rec.draftPath && rec.dir) {
      try {
        // SEMANTIC filename from the task title (not the random <sessionId>). Slugify:
        // lowercase, non-alnum → hyphens, trim, cap ~60 chars; keep the draft's extension.
        const ext = path.extname(rec.draftPath) || '.md';
        let slug = String(rec.title || '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 60)
          .replace(/-+$/g, '');
        if (!slug) slug = 'deliverable';
        // Collision guard: append -2, -3, … if the semantic name already exists.
        let dest = path.join(rec.dir, slug + ext);
        for (let n = 2; fs.existsSync(dest); n++) dest = path.join(rec.dir, slug + '-' + n + ext);
        fs.copyFileSync(rec.draftPath, dest);
        landedPath = dest;
        // Register the WORKING-DIR copy as the deliverable so the founder's "delivered"
        // link opens this real, served file — never the unserved /tmp review path.
        try { channelStore.recordFile(rec.sessionId, dest); channelStore.markDelivered(rec.sessionId, dest); } catch { /* */ }
      } catch { /* draft file missing or unreadable — agent will be told to re-save */ }
    }
    saveTasks(tasks);
    enqueueTask({ sessionId: rec.sessionId, task:
      'The founder has APPROVED your draft. ' +
      (landedPath
        ? 'The approved draft has already been copied into your working folder at `' + landedPath + '` — that is now the canonical copy, work from it. '
        : 'The draft file could not be found — re-save the approved content into your working folder before continuing. ') +
      'Now complete the remaining steps you were holding back — do the final, ' +
      'outward-facing work: publish and send everything the task called for (e.g. publish the article, create and post ' +
      'the social updates). Use the connected tools / MCP connectors where available. ' + CONNECTOR_WAIT_GUIDANCE + ' ' +
      'If — after you have waited and re-checked — a channel genuinely has no connector ' +
      'configured, prepare the ready-to-post content and tell the founder plainly to add that connector or post it ' +
      'manually. Report in plain language what went live, with links.' });
    dispatchQueues();
    return { ok: true, decision: 'approved' };
  }
  // request changes
  rec.stage = 'working'; saveTasks(tasks);
  enqueueTask({ sessionId: rec.sessionId, task:
    'The founder reviewed your draft and requested changes:\n\n' + String(note || '(no specific notes — improve it)').trim() +
    '\n\nRevise the draft accordingly, save the updated version to `' + (rec.draftPath || 'the review file') + '`, and STOP ' +
    'again for another review. Do not publish or send anything yet.' });
  dispatchQueues();
  return { ok: true, decision: 'changes' };
}
// Full (UNCLIPPED) text of the last N assistant messages — used for the review
// draft when the agent presented its result in chat instead of saving a file
// (e.g. a plan-mode task can't write files). sessionPreview clips to 400 chars,
// which is fine for Peek but truncates a real deliverable, so we read raw here.
async function lastAssistantText(sessionId, n = 8) {
  const file = await transcriptPathFor(sessionId);
  if (!file) return null;
  const blocks = [];
  try {
    const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const line of rl) {
      const s = line.trim(); if (!s) continue;
      let o; try { o = JSON.parse(s); } catch { continue; }
      if (o.type !== 'assistant' || !o.message || !Array.isArray(o.message.content)) continue;
      const t = o.message.content.filter((b) => b && b.type === 'text' && b.text && b.text.trim()).map((b) => b.text).join('\n');
      if (t.trim()) blocks.push(t.trim());
    }
  } catch { return null; }
  return blocks.slice(-n).join('\n\n') || null;
}

async function readDraft(taskId) {
  const rec = loadTasks().find((t) => t.id === taskId);
  if (!rec) return { draft: null, title: null };
  let draft = null, source = null;
  if (rec.draftPath) { try { draft = await fsp.readFile(rec.draftPath, 'utf8'); source = 'file'; } catch { /* not saved */ } }
  if (!draft) {
    // Fallback: the agent presented its result in chat — show it IN FULL, not clipped.
    try { draft = await lastAssistantText(rec.sessionId, 8); source = 'summary'; } catch { /* none */ }
  }
  return { draft, source, title: rec.title, stage: rec.stage };
}

// A deliverable's type → how the founder opens it.
function fileKind(name) {
  const e = (String(name).split('.').pop() || '').toLowerCase();
  if (['html', 'htm'].includes(e)) return 'html';
  if (['pdf', 'docx', 'doc', 'pptx', 'ppt', 'xlsx', 'xls', 'pages', 'key', 'numbers', 'odt'].includes(e)) return 'doc';
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp'].includes(e)) return 'image';
  if (['csv', 'json', 'xml', 'yaml', 'yml', 'tsv'].includes(e)) return 'data';
  if (['md', 'markdown', 'txt', 'rtf'].includes(e)) return 'notes';
  if (['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'wmv'].includes(e)) return 'video';
  if (['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'aiff'].includes(e)) return 'audio';
  if (['zip', '7z', 'tar', 'gz', 'rar'].includes(e)) return 'archive';
  return 'file';
}

// Scratch/tooling the worker wrote to BUILD the deliverable (build_x.py, package.json)
// or a superseded draft (10-plan-DRAFT.md next to 11-plan-FINAL.md). These clutter the
// Done card and the folder; the founder wants only the REAL deliverable.
const WORKING_EXT = new Set(['py', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'ipynb', 'sh', 'bash', 'rb', 'go', 'rs', 'java', 'php', 'pl', 'lock']);
const WORKING_BASE = new Set(['requirements.txt', 'package.json', 'package-lock.json', 'tsconfig.json', 'makefile', 'dockerfile']);
// Compare-key for a filename: drop extension, lowercase, strip a leading ordinal like
// "10-"/"11_" so "10-plan-DRAFT" and "11-plan-FINAL" line up on the same stem.
function _stemKey(name) {
  let s = String(name).replace(/\.[^.]+$/, '').toLowerCase();
  s = s.replace(/^\d+[-_.\s]*/, '');
  return s.replace(/[-_.\s]+/g, '');
}
function isWorkingFile(name, found) {
  const base = String(name).toLowerCase();
  const e = (base.split('.').pop() || '');
  if (WORKING_EXT.has(e)) return true;
  if (WORKING_BASE.has(base)) return true;
  if (/\.config\./.test(base)) return true;
  // Superseded draft: a "draft" file when some OTHER file in `found` carries the same
  // stem with 'draft' removed, or replaced by 'final'.
  if (/draft/i.test(name) && Array.isArray(found)) {
    const stem = _stemKey(name);
    const removed = stem.replace(/draft/g, '');
    const finaled = stem.replace(/draft/g, 'final');
    for (const f of found) {
      if (!f || f.name === name) continue;
      const os = _stemKey(f.name);
      if (os && (os === removed || os === finaled)) return true;
    }
  }
  return false;
}

// A REAL founder deliverable — the file the founder actually opens (doc/sheet/deck/pdf/
// image/html/csv/notes). NEVER code, config, lockfiles, dotfiles (.gitignore/.env), or a
// project README. This is the gate for the completion card and its attachments, so an
// internal/source file can never ride a green "✓ Done" as if it were the work product.
const DELIVERABLE_KIND_EXT = new Set([
  'html', 'htm', 'pdf', 'doc', 'docx', 'odt', 'pages', 'rtf',
  'xls', 'xlsx', 'numbers', 'ppt', 'pptx', 'key',
  'csv', 'tsv', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp',
  'md', 'markdown', 'txt',
  // video
  'mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'wmv',
  // audio
  'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'aiff',
  // archives
  'zip', '7z', 'tar', 'gz', 'rar',
  // design source
  'fig', 'sketch', 'ai', 'psd', 'eps', 'xd', 'indd', 'afdesign', 'afphoto',
  // images not previously listed
  'heic', 'heif', 'tiff', 'tif', 'avif', 'ico',
  // ebooks
  'epub', 'mobi',
]);
function isFounderDeliverable(name) {
  const base = String(name || '').toLowerCase();
  if (!base || base.startsWith('.')) return false;                       // dotfiles: .gitignore, .env, .npmrc
  if (base === 'readme' || /^readme\.(md|markdown|txt)$/.test(base)) return false; // a project README is not a deliverable
  if (isWorkingFile(name)) return false;                                 // code/scripts/config/lockfiles/package.json/tsconfig
  return DELIVERABLE_KIND_EXT.has(base.split('.').pop() || '');
}

// ── CAPTURE-FRAME SUPPRESSION (video deliverables) ─────────────────────────────────────────
// The Remotion motion-video skill (bundled-skills/remotion-best-practices) renders a video by
// first writing MANY raster frames and then muxing them into ONE .mp4. Its render path
// (`remotion render <comp> out/frames --frames=… --image-format=png`) writes those frames as
// `element-<zero-padded-frame>.png` (e.g. element-04.png … element-30.png) into a named output
// folder (the skill REFERENCE shows `out/frames`), overridable via `--image-sequence-pattern`;
// the finished video lands at e.g. `out/video.mp4`. Those capture PNGs are NOT the deliverable —
// only the rendered video is. Founder rule: WHEN a turn's resolved deliverable set contains at
// least one VIDEO, strip the capture/frame images and keep the video(s) (+ any genuine
// non-capture deliverable). With NO video present nothing changes — ordinary image deliverables
// ride the Done card exactly as before.
const VIDEO_DELIVERABLE_EXT = new Set(['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'wmv']);
// Only raster capture formats count as frames; svg/gif/bmp are never Remotion render frames, and a
// lone vector/poster must never be mistaken for a capture (the lone-image guard below protects it).
const CAPTURE_IMG_EXT = new Set(['png', 'jpg', 'jpeg', 'webp']);
function extOf(name) { return String(name || '').toLowerCase().split('.').pop() || ''; }
function isVideoDeliverable(name) { return VIDEO_DELIVERABLE_EXT.has(extOf(name)); }

// Is this image file a generated render/capture FRAME (vs a deliberately-delivered image)?
// name = basename; relPath = path relative to the task dir (used for the folder test). True on ANY:
//  (a) a frame/capture/screenshot sequence basename — INCLUDING Remotion's own `element-NN.png`
//      default — or a zero-padded numeric tail (…-0001.png / scene.000123.webp);
//  (b) it lives under a frames/ captures/ screens/ stills/ shots/ renders/ folder.
// The burst test (c) — 4+ images sharing a numbered stem — is applied across the set by the caller.
function isCaptureFrame(name, relPath) {
  const base = String(name || '').toLowerCase();
  if (!CAPTURE_IMG_EXT.has(base.split('.').pop() || '')) return false;   // only raster images can be frames
  // (a) sequence-style basename: frame-0001.png / capture_12.jpg / screenshot5.png / element-04.png …
  if (/^(frame|capture|capt|screenshot|screen|shot|still|seq|render|element)[-_ ]?\d+/i.test(base)) return true;
  // (a') zero-padded numeric tail: my-render-0007.png, scene.000123.webp
  if (/[-_.]\d{3,}\.(png|jpe?g|webp)$/i.test(base)) return true;
  // (b) a capture/frames output folder anywhere in the file's path under the task dir
  const rel = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  if (/(^|\/)(frames?|captures?|screens?|stills?|shots?|renders?)(\/|$)/i.test(rel)) return true;
  return false;
}

// When the resolved deliverable set contains a video, drop capture/frame images and keep the rest
// (video(s), non-image deliverables, and any lone deliberate image). No video ⇒ returned unchanged.
// baseDir (rec.dir) lets the folder + relPath tests run; absent, it falls back to basename-only.
function dropCaptureFramesWhenVideo(files, baseDir) {
  if (!Array.isArray(files) || files.length < 2) return files;           // nothing to strip
  if (!files.some((f) => isVideoDeliverable(f && f.name))) return files; // trigger ONLY with a video present
  const relOf = (f) => {
    try { return baseDir && f && f.path ? path.relative(baseDir, f.path) : (f && f.name); } catch { return f && f.name; }
  };
  const stemOf = (name) => {
    const b = String(name || '').toLowerCase();
    if (!CAPTURE_IMG_EXT.has(b.split('.').pop() || '')) return '';
    return b.replace(/\.[^.]+$/, '').replace(/[-_. ]?\d+$/, '');          // drop ext, then a trailing number
  };
  // (c) burst: 4+ raster images sharing a numbered stem is a render sequence even if (a)/(b) miss it.
  const stemCount = new Map();
  for (const f of files) { const s = stemOf(f && f.name); if (s) stemCount.set(s, (stemCount.get(s) || 0) + 1); }
  const inBurst = (f) => { const s = stemOf(f && f.name); return !!s && (stemCount.get(s) || 0) >= 4; };
  return files.filter((f) => {
    if (isVideoDeliverable(f && f.name)) return true;                    // NEVER drop the video
    if (!CAPTURE_IMG_EXT.has(extOf(f && f.name))) return true;           // non-capture-format files stay (incl. non-images)
    if (isCaptureFrame(f.name, relOf(f))) return false;                  // (a)/(b) capture ⇒ drop
    if (inBurst(f)) return false;                                        // (c) burst member ⇒ drop
    return true;                                                         // a lone/deliberate image stays
  });
}

// After delivery, move scratch/tooling out of the deliverable folder into a hidden
// `.work/` subdir so the folder shows only the real deliverable. NON-DESTRUCTIVE: move,
// never delete; jailed strictly inside rec.dir; idempotent via a .tidied marker; never
// throws. The walk in readResultUncached skips dotdirs, so moved files drop off the card.
async function tidyWorkingFiles(rec, workItems) {
  try {
    if (!rec || !rec.dir) return;
    if (rec.status !== 'done' && rec.status !== 'review') return;
    if (!Array.isArray(workItems) || !workItems.length) return;
    const dirCanon = canonPath(rec.dir);
    const workDir = path.join(rec.dir, '.work');
    // No permanent "tidied" marker: files moved into .work drop out of later scans on
    // their own, so re-runs are naturally empty — while scratch from a LATER task in the
    // same folder still gets tidied (a marker would wrongly block that forever).
    try { await fsp.mkdir(workDir, { recursive: true }); } catch { return; }
    for (const it of workItems) {
      try {
        const src = it && it.path; if (!src) continue;
        if (isInside(src, workDir)) continue;                 // already tidied
        const c = canonPath(src);
        if (!(c === dirCanon || c.startsWith(dirCanon + path.sep))) continue; // safety: only inside rec.dir
        // Unique dest so two scratch files sharing a basename (different depths) don't
        // clobber each other in .work — never lose even a working file.
        const base = path.basename(src);
        let dest = path.join(workDir, base);
        if (canonPath(dest) === c) continue;
        for (let n = 1; ; n++) {
          let taken = false;
          try { await fsp.access(dest); taken = true; } catch { /* free */ }
          if (!taken) break;
          const ext = path.extname(base), stem = base.slice(0, base.length - ext.length);
          dest = path.join(workDir, stem + '-' + n + ext);
        }
        try { await fsp.rename(src, dest); }
        catch (err) {
          if (err && err.code === 'EXDEV') { try { await fsp.copyFile(src, dest); await fsp.unlink(src); } catch { /* leave in place */ } }
        }
      } catch { /* never throw per item */ }
    }
  } catch { /* never throw */ }
}

// Canonicalize a path (follow symlinks) so the jail below compares real paths on both
// sides. Without this, a working dir that crosses a symlink (macOS /tmp → /private/tmp,
// /var, custom links) fails the prefix check and the founder can't even open their own
// deliverable — the tailer records realpaths while the rec.dir is the symlinked path.
const _realCache = new Map();
function canonPath(p) {
  const abs = path.resolve(String(p || ''));
  const hit = _realCache.get(abs); if (hit && Date.now() - hit.t < 30000) return hit.v;
  let v;
  try { v = fs.realpathSync.native(abs); }
  catch { try { v = path.join(fs.realpathSync.native(path.dirname(abs)), path.basename(abs)); } catch { v = abs; } }
  _realCache.set(abs, { t: Date.now(), v });
  return v;
}
function isInside(childAbs, dir) { const c = canonPath(childAbs), dd = canonPath(dir); return c === dd || c.startsWith(dd + path.sep); }

// A file is only readable/openable if it's inside a folder some task actually
// worked in — the web UI must never touch arbitrary paths on the machine.
function forbidden(msg) { const e = new Error(msg); e.forbidden = true; return e; }
function assertInKnownTaskFolder(abs) {
  const allowed = loadTasks().map((t) => t.dir).filter(Boolean).some((d) => isInside(abs, d));
  if (!allowed) throw forbidden('That file isn’t in a task folder.');
}

// Stricter: a path must be inside one of THIS session's own task folders (plus the
// store's channels dir). Prevents one cabin from attaching/reading another cabin's files.
// Falls back to the any-task-folder check when no sessionId is supplied (older callers).
function assertInSessionFolder(abs, sessionId) {
  if (!sessionId) return assertInKnownTaskFolder(abs);
  const dirs = loadTasks().filter((t) => t.sessionId === sessionId).map((t) => t.dir).filter(Boolean);
  dirs.push(channelStore.CHANNELS_DIR);
  const ok = dirs.some((d) => isInside(abs, d));
  if (!ok) throw forbidden('That file isn’t in this channel’s folder.');
}

/* Open a deliverable in its default app (macOS `open`). Scoped to files inside a
 * KNOWN task working folder so the web UI can't open arbitrary system paths. */
// Open an external https link in the default browser. Whitelisted to claude.ai
// so a malicious page can't turn the launcher into an arbitrary URL opener.
// The set of external hosts we'll open is engine-driven (Claude → claude.ai).
// Hosts that legitimately serve an OAuth / connector consent screen we may auto-open or
// open on the founder's click. The engine allowlist (claude.ai/claude.com) covers the
// first-party channel; MCP connector consent screens for Slack/Google/Atlassian/etc.
// live on the PROVIDER's oauth host, so a claude-only allowlist silently rejected them
// and the auto-open / "Open link" button did nothing on those. Cover the common ones.
const CONSENT_HOST_RE = /^https:\/\/([a-z0-9-]+\.)*(claude\.(ai|com)|anthropic\.com|slack\.com|google\.com|googleusercontent\.com|accounts\.google\.com|microsoft\.com|microsoftonline\.com|live\.com|atlassian\.com|atlassian\.net|dropbox\.com|dropboxapi\.com|box\.com|notion\.so|linear\.app|intercom\.com|figma\.com|canva\.com|webflow\.com|zoom\.us|apollo\.io|sentry\.io|netlify\.com|mixpanel\.com|intuit\.com|quickbooks\.com|github\.com)(?::\d+)?\//i;
// The raw cross-platform browser open — no host allowlist (https scheme only). Used for
// URLs the SERVER captured from the trusted CLI stream (connector/auth/design consent
// links), which are inherently trustworthy. Best-effort: if it fails, the caller still
// surfaces the copyable link so the founder is never stuck.
function openBrowserUrl(u) {
  const url = String(u || '').trim();
  if (!/^https:\/\//i.test(url)) throw new Error('That link isn’t allowed.');
  let child;
  if (process.platform === 'win32') child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true });
  else if (process.platform === 'darwin') child = spawn('open', [url], { detached: true, stdio: 'ignore' });
  else child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  child.on('error', (e) => console.error('open url failed:', e.message));
  child.unref();
  return { ok: true };
}
// Client-facing opener (POST /api/open-url). Client-supplied URL, so keep an allowlist —
// but accept BOTH the engine hosts and the connector-consent provider hosts so a real
// consent link the server handed the card can be opened from the "Open link" button.
function openExternalUrl(u) {
  const url = String(u || '').trim();
  if (!engine.urlAllowRegex.test(url) && !CONSENT_HOST_RE.test(url)) throw new Error('That link isn’t allowed.');
  return openBrowserUrl(url);
}
function openDeliverable(p) {
  const abs = path.resolve(String(p || ''));
  assertInKnownTaskFolder(abs);
  try { if (!fs.statSync(abs).isFile()) throw new Error('not a file'); } catch { throw new Error('File not found.'); }
  const child = spawn('open', [abs], { detached: true, stdio: 'ignore' });
  child.on('error', (e) => console.error('open failed:', e.message));
  child.unref();
  return { ok: true };
}
// Reveal a deliverable's enclosing folder in Finder (mac) / Explorer (win), file selected.
function revealDeliverable(p) {
  const abs = path.resolve(String(p || ''));
  assertInKnownTaskFolder(abs);
  try { if (!fs.statSync(abs).isFile()) throw new Error('not a file'); } catch { throw new Error('File not found.'); }
  let child;
  if (process.platform === 'win32') child = spawn('explorer', ['/select,' + abs], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true });
  else if (process.platform === 'darwin') child = spawn('open', ['-R', abs], { detached: true, stdio: 'ignore' });
  else child = spawn('xdg-open', [path.dirname(abs)], { detached: true, stdio: 'ignore' }); // linux fallback: open dir
  child.on('error', (e) => console.error('reveal failed:', e.message));
  child.unref();
  return { ok: true };
}
// Delete a deliverable. Jailed to a known task folder (same scope as open). Hard unlink.
function deleteDeliverable(p) {
  const abs = path.resolve(String(p || ''));
  assertInKnownTaskFolder(abs);
  let st; try { st = fs.statSync(abs); } catch { throw new Error('File not found.'); }
  if (!st.isFile()) throw new Error('Not a file.');
  fs.unlinkSync(abs);
  // Drop cached task results so the deleted file can't be resurrected as a stale chip
  // on the next settled-task re-render. Rebuilds cheaply on next read.
  resultCache.clear();
  return { ok: true };
}

const MD_PREVIEW_MAX_BYTES = 2 * 1024 * 1024; // 2MB is plenty for a markdown deliverable
/* Read a markdown file's raw text for in-office preview — no native app, no
 * write access. Same folder scoping as openDeliverable; extension-locked to
 * .md/.markdown so this can't become a general file-read endpoint. */
async function readMarkdownPreview(p, sessionId) {
  const abs = path.resolve(String(p || ''));
  if (!/\.(md|markdown)$/i.test(abs)) throw new Error('Only .md files can be previewed here.');
  assertInSessionFolder(abs, sessionId); // per-cabin jail when a sessionId is supplied
  let st; try { st = await fsp.stat(abs); } catch { throw new Error('File not found.'); }
  if (!st.isFile()) throw new Error('Not a file.');
  if (st.size > MD_PREVIEW_MAX_BYTES) throw new Error('File is too large to preview here — use Open instead.');
  const content = await fsp.readFile(abs, 'utf8');
  return { ok: true, name: path.basename(abs), content };
}

/* The PROOF of what a worker did: the files it created/edited (opened in their real
 * app), any localhost app it started, a plain "What I did" recap, and any question.
 * Cached by (transcript mtime:size, finishedAt) so repeated result/channel reads of a
 * settled task don't re-walk the folder + re-parse the whole transcript each time. */
const resultCache = new Map(); // taskId -> { key, data }
async function readResult(taskId) {
  const rec0 = loadTasks().find((t) => t.id === taskId);
  if (!rec0) return { files: [], summary: null };
  let key = null;
  try { const tf = await transcriptPathFor(rec0.sessionId); if (tf) { const s = await fsp.stat(tf); key = s.mtimeMs + ':' + s.size + ':' + (rec0.finishedAt || 0); } } catch { /* */ }
  if (key) { const c = resultCache.get(taskId); if (c && c.key === key) { resultCache.delete(taskId); resultCache.set(taskId, c); return c.data; } }
  const data = await readResultUncached(taskId);
  if (key) { resultCache.set(taskId, { key, data }); if (resultCache.size > 200) resultCache.delete(resultCache.keys().next().value); }
  return data;
}
// Pull the two trust-building hints out of a done worker's write-up: the ONE thing the
// founder should check, and any key assumptions the worker made. Both degrade to nothing
// when the worker didn't spell them out — the Done Card just hides the section.
function extractReviewHints(summary) {
  const out = { check: null, assumptions: [] };
  if (!summary) return out;
  const m = summary.match(/(?:one thing to check|what to check|please check|worth checking|to verify|double[- ]?check)\b[:\s-]*([^\n]+)/i);
  if (m && m[1]) out.check = m[1].replace(/^[*_`\s]+|[*_`\s]+$/g, '').trim() || null;
  const ai = summary.search(/\bassumptions?\b|\bi assumed\b|\bassumed that\b/i);
  if (ai >= 0) {
    const after = summary.slice(ai).split('\n').slice(0, 10);
    for (const ln of after) { const b = ln.match(/^\s*(?:[-*•]|\d+[.)])\s+(.+)/); if (b) out.assumptions.push(b[1].replace(/[*_`]/g, '').trim()); }
    if (!out.assumptions.length) { const inline = summary.slice(ai).match(/(?:i assumed|assumed that)\s+([^\n.]+)/i); if (inline) out.assumptions.push(inline[1].trim()); }
  }
  out.assumptions = out.assumptions.filter(Boolean).slice(0, 4);
  return out;
}
async function readResultUncached(taskId) {
  const rec = loadTasks().find((t) => t.id === taskId);
  if (!rec) return { files: [], summary: null };
  // Deliverables. PREFER the store's per-session evidence registry (files the worker
  // actually wrote, by session — never another cabin's). Fall back to an mtime walk
  // for pre-v3 sessions with no registry, and there use the EARLIEST startedAt across
  // ALL of this session's records so adding a task can't slide the window past older
  // deliverables (the "new task made my deliverable disappear" bug).
  const sessionRecsAll = loadTasks().filter((t) => t.sessionId === rec.sessionId);
  const registered = channelStore.filesFor(rec.sessionId);
  const found = [];
  const since = Math.min(...sessionRecsAll.map((t) => t.startedAt || Infinity), rec.startedAt || 0) - 5000;
  const until = Date.now() + 3000;
  const seenPaths = new Set();
  const addFound = (o) => { let k; try { k = canonPath(o.path); } catch { k = o.path; } if (seenPaths.has(k)) return; seenPaths.add(k); found.push(o); };
  // (1) Registry (Write/Edit/MultiEdit/NotebookEdit tool_use) files — ALWAYS included. Label
  // created-vs-edited by birthtime (was hardcoded 'created', which mislabelled in-place edits).
  for (const p of registered) {
    try { const st = await fsp.stat(p); if (st.isFile()) addFound({ path: p, name: path.basename(p), mtime: st.mtimeMs, action: st.birthtimeMs >= since ? 'created' : 'edited' }); } catch { /* removed */ }
  }
  // (2) mtime walk of the working folder — ALWAYS run now (previously ONLY when the registry was
  // empty). A deliverable MODIFIED IN PLACE via a NON-tool write (Bash/python rewrite → no
  // Write/Edit tool_use, so absent from the registry) has a fresh mtime and must still surface in
  // the task-detail overlay; unioned with (1), deduped by canonPath. Excludes preserved verbatim:
  // never the office's own source / scratch notes, never another session's registered deliverable,
  // never a file written AFTER now (+3s slack — parity with deliverablesInDir's upper ceiling), and
  // gated by isFounderDeliverable so code/config/.json (graphify-out/graph.json)/dotfiles stay out.
  const otherReg = otherSessionRegisteredPaths(rec.sessionId);
  async function walk(d, depth) {
    if (depth > 2 || found.length > 60) return;
    let entries; try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { await walk(p, depth + 1); continue; }
      if (!e.isFile()) continue;
      if (isSweepExcludedName(e.name)) continue;
      if (!isFounderDeliverable(e.name)) continue;
      if (otherReg.size) { try { if (otherReg.has(canonPath(p))) continue; } catch { /* */ } }
      try { const st = await fsp.stat(p); if (st.mtimeMs >= since && st.mtimeMs <= until) addFound({ path: p, name: e.name, mtime: st.mtimeMs, action: st.birthtimeMs >= since ? 'created' : 'edited' }); } catch { /* */ }
    }
  }
  if (rec.dir) { try { await walk(rec.dir, 0); } catch { /* */ } }
  // Rank FINISHED artifacts (the file the founder opens — doc/spreadsheet/deck/pdf/
  // image/html/data/notes) above raw code/scripts (.py/.js/.ipynb/.sh → kind 'file').
  // A build script is usually written LAST, so a pure mtime sort floated it to the top
  // and made it the headline "Done" attachment (founder got build_x.py, not x.xlsx).
  // Keep code visible but never ahead of the real deliverable; mtime breaks ties.
  const kindRank = (name) => (fileKind(name) === 'file' ? 1 : 0);
  found.sort((a, b) => (kindRank(a.name) - kindRank(b.name)) || (b.mtime - a.mtime));
  // Split REAL deliverables from scratch/tooling + superseded drafts. The card shows only
  // real deliverables; if there are none, fall back to working files so it's never empty.
  const work = found.filter((f) => isWorkingFile(f.name, found));
  const real = found.filter((f) => !isWorkingFile(f.name, found));
  const shown = real.length ? real : work;
  const fileList = shown.slice(0, 25).map(({ path: p, name, action }) => ({ path: p, name, action, kind: fileKind(name) }));
  // Move scratch out of the folder after delivery (non-destructive; fire-and-forget).
  try { await tidyWorkingFiles(rec, work); } catch { /* never blocks the card */ }

  // One transcript pass: the recap, any @@ASK@@ question, and any localhost app URL
  // the task mentioned (a dev server it started) — surfaced as a clickable link.
  let summary = null, ask = null;
  const links = new Set();
  const tfile = await transcriptPathFor(rec.sessionId);
  if (tfile) {
    try {
      const blocks = [];
      const urlRe = /https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?[^\s"'<>)\]]*/gi;
      const scan = (t) => { if (!t) return; let m; urlRe.lastIndex = 0; while ((m = urlRe.exec(t))) { try { const u = new URL(m[0]); if (u.port !== String(PORT)) links.add(u.origin); } catch { /* */ } } };
      const rl = readline.createInterface({ input: fs.createReadStream(tfile, { encoding: 'utf8' }), crlfDelay: Infinity });
      for await (const line of rl) {
        const s = line.trim(); if (!s) continue;
        let o; try { o = JSON.parse(s); } catch { continue; }
        if (!o.message || !Array.isArray(o.message.content)) continue;
        for (const b of o.message.content) {
          if (!b || typeof b !== 'object') continue;
          if (o.type === 'assistant' && b.type === 'text' && b.text && b.text.trim()) { blocks.push(b.text.trim()); scan(b.text); }
          else if (o.type === 'user' && b.type === 'tool_result') { const c = b.content; scan(typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (x && x.text) || '').join(' ') : ''); }
        }
      }
      summary = blocks.slice(-3).join('\n\n') || null;
    } catch { /* */ }
  }
  if (summary) {
    const a = extractAsk(summary);   // guarded: null for a merely-informational @@ASK@@
    if (a && a.question) ask = a;
    summary = summary.replace(/@@ASK@@\s*\{[\s\S]*?\}/g, '').replace(/@@HANDBACK@@/g, '').replace(/@@CONTRACT@@\s*\{[\s\S]*?\}/g, '').replace(/@@DELIVERABLES:[^@\n]*@@/gi, '').replace(/@@NO_DELIVERABLE@@/g, '').trim();
    const idx = summary.search(/what i did/i);
    // Slice from the START of the line containing the heading, not from the words
    // themselves — slicing mid-token beheaded a leading "**", orphaning the trailing
    // "**" so the recap opened with a literal "What I did**".
    if (idx >= 0) summary = summary.slice(summary.lastIndexOf('\n', idx) + 1).trim();
  }
  // What the founder actually asked this cabin (original + any added/follow-up work),
  // plus anything still queued — so the panel shows request → delivery, nothing hidden.
  const sessionRecs = loadTasks().filter((t) => t.sessionId === rec.sessionId);
  const asked = sessionRecs.map((r) => ({ text: String(r.task || '').trim(), chat: !!r.chat })).filter((a) => a.text);
  const queueMap = loadJSON(QUEUE_FILE, {});
  const queued = (Array.isArray(queueMap[rec.sessionId]) ? queueMap[rec.sessionId] : []).map((q) => ({ id: q.id, text: q.task || q.title || '' }));
  // Proof gate: a "done" the founder can actually SEE. A file, a running app, or a real
  // write-up all count; nothing at all → the Done Card degrades to a "please review" state
  // so a founder is never handed an unverifiable "done."
  const linkList = [...links].slice(0, 6);
  const summaryLen = summary ? summary.replace(/\s+/g, ' ').trim().length : 0;
  const hasProof = fileList.length > 0 || linkList.length > 0 || summaryLen >= 40;
  const hints = extractReviewHints(summary);
  return { files: fileList, summary: summary || null, ask, links: linkList, dir: rec.dir, asked, queued, hasProof, check: hints.check, assumptions: hints.assumptions };
}

/* ----------------------------------------------------------------------------
 * Channels — the ONE convergent comms surface. A cabin IS a channel; every
 * interaction (progress, a question, a blocker, a delivery, a sign-off, chat)
 * becomes a typed MESSAGE in that channel, and the founder answers by posting
 * back to it. This collapses the old ask / blocked / review / chat / peek /
 * result modals into a single Slack-shaped stream. `buildChannel` PROJECTS real
 * cabin state (transcript + task record + deliverables) into that stream —
 * nothing new is tracked; `channelSend` posts the founder's reply to the worker.
 * ------------------------------------------------------------------------- */

// #channel-name from a cabin's display name ("PRF-RAMP" → "prf-ramp").
function slugChannel(name) {
  return String(name || 'desk').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'desk';
}
// Clean an assistant text block into a readable channel message (drop the @@ASK@@/
// @@BLOCKED@@ control JSON, keep paragraphs, cap length). Returns null if empty.
// Sanitize an assistant text block into a channel message body: drop the @@ASK@@/
// @@BLOCKED@@ control JSON, normalise newlines. NO length cap — the store keeps full
// text; the CLIENT collapses very long messages behind "Show more" (display only).
// (Any second argument is legacy and ignored.)
function channelBody(text) {
  const t = String(text || '').replace(/@@ASK@@\s*\{[\s\S]*?\}/g, '').replace(/@@BLOCKED@@\s*\{[\s\S]*?\}/g, '').replace(/@@HANDBACK@@/g, '').replace(/@@CONTRACT@@\s*\{[\s\S]*?\}/g, '').replace(/@@DELIVERABLES:[^@\n]*@@/gi, '').replace(/@@NO_DELIVERABLE@@/g, '').replace(/\r/g, '').trim();
  return t || null;
}
// The founder-facing instruction templates we WRAP outgoing messages in. Strip
// them back off so the channel shows what the founder actually typed, not plumbing.
function unwrapFounderMessage(text) {
  let t = String(text || ''), m;
  if ((m = t.match(/^The founder answered your question:\s*"([\s\S]*?)"\.\s*Continue the task/))) return m[1].trim();
  if ((m = t.match(/^A message from the founder in your channel[^:]*:\s*\n\n([\s\S]*)$/))) return m[1].trim();
  if ((m = t.match(/^A (?:new task|message) from the founder[^:]*:\s*\n\n([\s\S]*?)(?:\n\nWork it to completion[\s\S]*)?$/))) return m[1].trim();
  if ((m = t.match(/^A new task has come in for this cubicle[^:]*:\s*\n\n([\s\S]*?)(?:\n\nWork it to completion[\s\S]*)?$/))) return m[1].trim();
  if ((m = t.match(/^The setup you were blocked on is ready now\s*(?:\(([\s\S]*?)\))?\.?/))) return (m[1] || 'It’s ready now — please continue.').trim();
  if ((m = t.match(/^🎯 New overarching GOAL[^"]*"([\s\S]*?)"/))) return '🎯 New goal: ' + m[1].trim();
  return t.trim();
}
// The plain-English suffix channelSend appends when the founder attaches files —
// readable by the worker as-is, and parsed back out here so the chat UI can show
// real attachment chips instead of a raw path list once the transcript replays it.
// The heading is wrapped in U+200B zero-width spaces (impossible to type from a
// keyboard) so a founder's own typed text that happens to LOOK like "Attached
// files — look at these:\n- one\n- two" at the end of a message can never collide
// with this marker and get its own text silently truncated / misread as attachments.
const ATTACH_CLAUSE_HEAD = '\n\n\u200BAttached files — look at these:\u200B\n';
const ATTACH_CLAUSE_RE = /\n\n\u200BAttached files — look at these:\u200B\n((?:- .+\n?)+)$/;
function extractAttachClause(text) {
  const m = String(text || '').match(ATTACH_CLAUSE_RE);
  if (!m) return { text: String(text || ''), files: [] };
  const files = m[1].split('\n').filter(Boolean).map((l) => l.replace(/^- /, '').trim()).filter(Boolean)
    .map((p) => ({ path: p, name: path.basename(p), kind: fileKind(path.basename(p)) }));
  return { text: String(text).slice(0, m.index), files };
}
// (buildChannelMessages removed in v3 — the ChannelStore is the source of truth for
//  channel messages now; backfill imports full transcript history via lineToChannelMsgs.)
// A worker that NAMES a file it produced ("open `architecture-diagram.html`", "see
// deployment.md") should show that file as a clickable/viewable item on THE SAME message,
// not just prose — always-on, not only on the completion delivery card. Resolve the
// deliverables a message references, jailed to the desk folder, never the office's own
// source: (a) registry deliverables (channelStore.filesFor) whose basename is named in the
// text; (b) filename tokens in the text that resolve to a real file anywhere UNDER the desk
// dir (subfolders included) — catches a file made in a subdir or via a non-Write tool.
const DELIVERABLE_SEARCH_SKIP = new Set(['node_modules', '.git', '.founder-attachments', 'dist', 'build', '.next']);
// BREADTH CAP: the recursive basename search runs on the live delta HOT PATH (per new
// message). Depth is bounded (≤6) but a wide monorepo could scan tens of thousands of
// entries per call → stalls the delta. So we also cap TOTAL entries scanned across the whole
// walk (~2000): past that budget we give up and report "not found" — a real deliverable the
// worker names sits in a normal spot near the desk root and is found long before the cap.
const FIND_SCAN_BUDGET = 2000;
async function findFileUnderDir(dir, base, depth = 0, budget = { n: FIND_SCAN_BUDGET }) {
  if (depth > 6 || budget.n <= 0) return null;
  let entries; try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return null; }
  const subdirs = [];
  // EXACT match wins outright; but a declared name whose CASE differs from the on-disk file
  // (e.g. worker wrote `Report.html`, declared `report.html`) must still resolve on a
  // case-SENSITIVE volume. Track the first case-insensitive hit at this level and only fall
  // back to it when no exact match exists anywhere in the subtree (exact short-circuits up the
  // recursion, so it is always preferred). Depth (≤6) + FIND_SCAN_BUDGET caps stay intact.
  let ciHit = null;
  const baseLc = base.toLowerCase();
  for (const e of entries) {
    if (--budget.n <= 0) return ciHit;                                 // budget exhausted → best-effort ci hit (or null)
    if (e.name.startsWith('.') || DELIVERABLE_SEARCH_SKIP.has(e.name)) continue;
    if (e.isDirectory()) subdirs.push(path.join(dir, e.name));
    else if (e.name === base) return path.join(dir, e.name);           // exact match
    else if (!ciHit && e.name.toLowerCase() === baseLc) ciHit = path.join(dir, e.name);
  }
  for (const sd of subdirs) { const f = await findFileUnderDir(sd, base, depth + 1, budget); if (f) return f; }
  return ciHit;                                                        // no exact match in subtree → case-insensitive fallback
}
// NEGATIVE-LOOKUP MEMO: the same unresolved filename gets mentioned across many messages /
// polls; without this each one re-walks the tree. Remember (sid|dir|base) misses for a short
// TTL so a recursive miss is paid once per window, not per message. Positive hits are already
// cheap (registry / direct path), so only misses are memoized. No invalidation needed — a
// genuinely new file just resolves on the next window. Bounded so the Map can't grow forever.
const findMissMemo = new Map(); // "sid\0dir\0base" -> expiry ms
const FIND_MISS_TTL = 45 * 1000;
const FIND_MISS_CAP = 500;
function findMissGet(key) { const exp = findMissMemo.get(key); if (exp && exp > Date.now()) return true; if (exp) findMissMemo.delete(key); return false; }
function findMissSet(key) {
  if (findMissMemo.size >= FIND_MISS_CAP) { const first = findMissMemo.keys().next().value; if (first !== undefined) findMissMemo.delete(first); }
  findMissMemo.set(key, Date.now() + FIND_MISS_TTL);
}
async function referencedDeliverables(sid, text, dir) {
  const s = String(text || ''); if (!s) return [];
  const OFFICE_INT = [__dirname, engine.paths.homeDir];
  const inScope = (p) => p && !OFFICE_INT.some((d) => p === d || p.startsWith(d + path.sep));
  const out = [], seen = new Set();
  const add = (p, name) => { if (!p || seen.has(p) || !inScope(p)) return; seen.add(p); out.push({ path: p, name: name || path.basename(p), kind: fileKind(name || path.basename(p)) }); };
  // (a) already-registered deliverables named in the text (exact basename match — cheap, no FS).
  let registry = []; try { registry = channelStore.filesFor(sid); } catch { /* */ }
  for (const p of registry) { const b = path.basename(p); if (b && s.includes(b)) add(p, b); }
  // (b) filename tokens → resolve to a REAL file within the desk folder (recursively). A token
  // that doesn't resolve to an in-scope file is dropped, so prose never yields a broken chip.
  if (dir) {
    const cands = new Set();
    for (const m of s.matchAll(/`([^`\n]+?)`/g)) cands.add(m[1].trim());
    for (const m of s.matchAll(/[\w./\-]+\.(?:html?|md|markdown|pdf|csv|tsv|json|txt|docx?|xlsx?|pptx?|pages|numbers|key|png|jpe?g|gif|svg|webp|zip|mp4|mov|mp3|wav)\b/gi)) cands.add(m[0].trim());
    for (let raw of cands) {
      if (out.length >= 8) break;
      raw = raw.replace(/^['"([]+/, '').replace(/['".,;:)\]]+$/, '').trim();
      if (!raw || !DELIVERABLE_EXT.test(raw)) continue;
      if (raw.startsWith('~/')) raw = path.join(os.homedir(), raw.slice(2));
      let abs = null;
      if (path.isAbsolute(raw)) { if (raw === dir || raw.startsWith(dir + path.sep)) abs = raw; }
      else { const r = path.resolve(dir, raw); if (r === dir || r.startsWith(dir + path.sep)) abs = r; }
      if (abs && !seen.has(abs)) { try { if ((await fsp.stat(abs)).isFile()) { add(abs, path.basename(abs)); continue; } } catch { /* fall through to a basename search */ } }
      const base = path.basename(raw);
      if (!base) continue;
      const memoKey = sid + '\0' + dir + '\0' + base;
      if (findMissGet(memoKey)) continue;                              // known-miss this window → skip the walk
      const found = await findFileUnderDir(dir, base);
      if (found) add(found, base); else findMissSet(memoKey);          // remember the miss so we don't re-walk
    }
  }
  return out;
}
// ── STATE-DRIVEN RE-SURFACE (fundamental fix) ────────────────────────────────
// The deliverable CARD is state, not text. A completion card already renders from the
// per-session deliverable registry (channelStore.deliveredFor/filesFor — the single source
// of truth, persisted in <sid>.files.json). But a FOLLOW-UP ("show me the deck here",
// "where is it", "give me the deck") used to depend on the worker's reply TEXT naming the
// filename (referencedDeliverables) — so when the reply said "here it is" WITHOUT the name,
// no card rendered even though the files exist on disk and are tracked in state. That was the
// monkey-patch. Now: when the founder asks to SEE the deliverable, we re-render the card
// straight from the session's registry, regardless of what the reply text says.
const SHOW_VERB_RE = /\b(show|showcase|display|render|surface|see|view|preview|pull\s+up|bring\s+up|give\s+me|hand\s+me|resend|re-?send|where(?:'?s| is| are)?)\b/i;
const SHOW_OBJ_RE = /\b(deck|slides?|presentation|deliverables?|files?|docs?|documents?|sheets?|spreadsheets?|pdf|reports?|artifacts?|output|mockups?|dashboards?|it|them|those|here)\b/i;
// A founder request that means "put the deliverable card in front of me". Verb + object;
// scoped so ordinary chatter doesn't trip it. Only ever consulted for a worker reply that
// already carries NO file — so a false positive at worst re-shows real, on-disk deliverables.
function wantsDeliverableShown(t) {
  const s = String(t || '').trim(); if (!s || s.length > 400) return false;
  return SHOW_VERB_RE.test(s) && SHOW_OBJ_RE.test(s);
}
// Narrow the session's deliverables to the ONE the founder named (basename), else by type
// keyword ("the deck" → .pptx/.key). No match → caller shows all session deliverables.
function narrowDeliverablesByRequest(cards, text) {
  const s = String(text || '').toLowerCase();
  const byName = cards.filter((c) => s.includes(String(c.name || '').toLowerCase()));
  if (byName.length) return byName;
  const TYPE = [
    [/\b(deck|slides?|presentation|pptx|keynote)\b/, ['pptx', 'key']],
    [/\b(sheet|spreadsheet|excel|xlsx|csv)\b/, ['xlsx', 'xls', 'csv']],
    [/\b(doc|document|word|docx)\b/, ['docx', 'doc']],
    [/\bpdf\b/, ['pdf']],
    [/\b(image|picture|photo|png|jpe?g|graphic|chart|diagram)\b/, ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp']],
    [/\b(page|site|webpage|html|dashboard|mockup)\b/, ['html', 'htm']],
  ];
  for (const [re, exts] of TYPE) {
    if (re.test(s)) { const hit = cards.filter((c) => exts.includes(String(c.name || '').split('.').pop().toLowerCase())); if (hit.length) return hit; }
  }
  return [];
}
// Build deliverable cards for a session STRAIGHT FROM STATE — the delivered registry first
// (what the founder was actually handed), else the full write registry. Jailed to the desk
// dir, office-internal + non-founder-deliverable + missing files dropped, deduped. This is
// the ONE re-surface path; it reuses the same card shape the completion card emits.
async function sessionDeliverableCards(sid, dir, founderText) {
  const OFFICE_INT = [__dirname, engine.paths.homeDir];
  let paths = []; try { paths = channelStore.deliveredFor(sid) || []; } catch { /* */ }
  if (!paths.length) { try { paths = channelStore.filesFor(sid) || []; } catch { /* */ } }
  const seen = new Set(), cards = [];
  for (const p of paths) {
    if (!p || seen.has(p)) continue; seen.add(p);
    if (OFFICE_INT.some((d) => p === d || String(p).startsWith(d + path.sep))) continue;
    if (dir && !isInside(p, dir)) continue;
    const name = path.basename(p);
    if (!isFounderDeliverable(name)) continue;
    let st; try { st = await fsp.stat(p); if (!st.isFile()) continue; } catch { continue; }
    cards.push({ path: p, name, size: st.size, kind: fileKind(name) });
  }
  const narrowed = narrowDeliverablesByRequest(cards, founderText);
  return (narrowed.length ? narrowed : cards).slice(0, 12);
}
// Nearest founder message text before index i within this batch; null if none in the batch.
function nearestFounderTextInBatch(msgs, i) {
  for (let j = i - 1; j >= 0; j--) { const p = msgs[j]; if (p && p.from === 'founder') return String(p.text || ''); }
  return null;
}
// Nearest founder message text before message m, from a recent-history context slice (used on
// the delta path, where m arrives without its preceding founder message in the same batch).
function nearestFounderTextInCtx(ctx, m) {
  if (!Array.isArray(ctx)) return '';
  let best = null;
  for (const p of ctx) { if (p && p.from === 'founder' && typeof p.seq === 'number' && (m.seq == null || p.seq < m.seq)) { if (!best || p.seq > best.seq) best = p; } }
  return best ? String(best.text || '') : '';
}

// Attach referenced deliverables to any worker chat/update message. Returns COPIES (never
// mutates the store's cached message objects). Used by buildChannel AND the hot delta path,
// so a file the worker names shows the instant that message lands — not only on reload.
// Two sources, in order: (1) a file the reply TEXT names (referencedDeliverables); (2) when
// the reply names none but the founder asked to SEE the deliverable, the session's tracked
// deliverables straight from STATE — so "show me the deck here" always renders the card.
async function enrichReferencedFiles(sid, msgs, dir) {
  const out = [];
  let ctxMsgs = null; // lazily loaded once, only if a cross-batch founder-request lookup is needed
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m && (m.kind === 'chat' || m.kind === 'update') && m.from !== 'founder' && m.text && !(m.files && m.files.length)) {
      let refs = []; try { refs = await referencedDeliverables(sid, m.text, dir); } catch { /* */ }
      if (!refs.length) {
        // Reply named no file. Did the founder just ask to see the deliverable?
        let fReq = nearestFounderTextInBatch(msgs, i);
        if (fReq === null) { if (ctxMsgs === null) { try { ctxMsgs = await channelStore.list(sid, { limit: 12 }); } catch { ctxMsgs = []; } } fReq = nearestFounderTextInCtx(ctxMsgs, m); }
        if (fReq && wantsDeliverableShown(fReq)) { try { refs = await sessionDeliverableCards(sid, dir, fReq); } catch { /* */ } }
      }
      out.push(refs.length ? { ...m, files: refs } : m);
    } else out.push(m);
  }
  return out;
}

// Assemble the full channel: members, the message stream, any delivery, and the
// one live thing that still needs the founder (question / blocker / sign-off).
async function buildChannel(sessionId) {
  sessionId = String(sessionId || '').trim();
  if (!sessionId) throw new Error('sessionId required');
  // Founder cabin (ASK 6): reserved, worker-less open space. Synthesize a channel around the
  // stored messages so it renders exactly like any other cabin (composer + history).
  if (sessionId === FOUNDER_CABIN) {
    await ensureFounderCabinSeed();
    const d = loadDesk();
    const slice = await channelStore.list(FOUNDER_CABIN, { limit: 100 });
    const latestSeq = await channelStore.latestSeq(FOUNDER_CABIN);
    const oldestSeq = await channelStore.oldestSeq(FOUNDER_CABIN);
    const total = await channelStore.count(FOUNDER_CABIN);
    const lead = { name: 'Your office', role: 'Front desk', icon: '🏢', initials: 'YO', isLead: true };
    // If a founder work request is awaiting confirm, surface it as a BANNER (not a plain msg):
    // a confirm-task card carrying the office-derived task, or a sharp clarifying question.
    let founderPending = null;
    try {
      const fp = founderPendingWork.get(FOUNDER_CABIN);
      if (fp) {
        founderPending = fp.needsClarify
          ? { kind: 'question', question: fp.clarifyQ || 'Which of the things we just discussed should I turn into a task — and what’s the goal?', options: [] }
          : { kind: 'confirm-task', question: fp.task, options: [] };
      }
    } catch { /* */ }
    return {
      sessionId: FOUNDER_CABIN, name: 'the Founder’s space',
      channel: '#you', private: true, founderCabin: true,
      status: 'idle', taskId: null, live: false, terminal: false, archived: false,
      dir: null, dirShort: null, lead, members: [lead], headcount: 1,
      messages: slice, latestSeq, oldestSeq, hasMore: slice.length < total, pending: founderPending, generatedAt: Date.now(),
    };
  }
  const office = await collectOffice();
  const cab = (office.cubicles || []).find((c) => c.sessionId === sessionId) || null;
  const recs = loadTasks().filter((t) => t.sessionId === sessionId);
  const rec = recs[recs.length - 1] || null;
  if (!cab && !rec) throw new Error('desk not found');
  // Founder-set name wins (covers archived channels where cab is null); else the office name.
  const name = loadFounderNames()[sessionId] || (cab && cab.name) || (rec && (deriveTitle(rec.task) || prettifyFolder(rec.dir))) || 'Desk';
  const status = cab ? cab.status : 'done';
  const taskId = cab ? cab.taskId : (rec ? rec.id : null);

  // Ensure this cabin's transcript is being tailed (so live worker output flows into
  // the store) and that any pre-existing history has been imported once.
  try { tailer.track(sessionId); } catch { /* */ }
  const opening = recs.map((r) => r.task).find(Boolean);
  await channelStore.ensureBackfill(sessionId, { transcriptPathFor, opening: opening ? { text: channelBody(opening) || opening, ts: (recs[0] && recs[0].startedAt) || undefined } : null });

  const slice = await channelStore.list(sessionId, { limit: 80 });
  const latestSeq = await channelStore.latestSeq(sessionId);
  const oldestSeq = await channelStore.oldestSeq(sessionId);
  const total = await channelStore.count(sessionId);
  const hasMore = slice.length < total;

  // The single "needs you" — question, blocker, or sign-off (drives the composer banner).
  let pending = null;
  if (cab) {
    if (cab.blocked && cab.blocked.need) pending = { kind: 'blocked', question: cab.blocked.need, how: cab.blocked.how || '', options: [] };
    else if (cab.ask && cab.ask.question) pending = { kind: 'question', question: cab.ask.question, options: cab.ask.options || [] };
    else if (cab.noProof) pending = { kind: 'decision', question: 'Ready — please review (no preview attached yet).', options: ['Looks good', 'Ask for changes'] };
    else if (cab.rawStatus === 'review') {
      pending = { kind: 'decision', question: 'A draft is ready for your sign-off.', options: ['Approve & ship', 'Ask for changes'] };
      // Enrich so the decision card can LEAD with the document (title + file), instead of
      // hiding the draft behind a button. Best source: the draft's own title, then the most
      // recent registered deliverable's basename. Both are optional — the card falls back.
      try {
        const dRec = recs.find((r) => r.id === taskId) || rec;
        pending.docTitle = (dRec && dRec.title) || null;
        const delivered = channelStore.deliveredFor(sessionId) || [];
        const files = delivered.length ? delivered : (channelStore.filesFor(sessionId) || []);
        if (files.length) pending.docFile = path.basename(files[files.length - 1]);
      } catch { /* card falls back to "Your draft" */ }
    }
  }
  // Belt-and-suspenders (banner won't clear): assembleCubicle already drops an answered
  // ask, but the office scan is cached ~2s — suppress here too, keyed off the same marker,
  // so the banner clears the INSTANT the founder replies, not one cache cycle later. (Never
  // suppress a sign-off — its review gate is resolved by /api/task/review, not this marker.)
  if (pending && pending.kind !== 'decision') {
    const answeredKey = answeredAsks.get(sessionId);
    if (answeredKey && askKey(pending.question) === answeredKey) pending = null;
  }

  // The lead's floor role is "Founder" (they front the team); in a channel where YOU
  // are the founder that's confusing, so label them "Team lead" here.
  const members = ((cab && cab.people) || []).map((p) => ({ name: p.name, role: p.isLead ? 'Team lead' : p.role, icon: p.icon, initials: p.initials, isLead: !!p.isLead, state: p.state, detail: p.detail, task: p.task }));
  const lead = members.find((m) => m.isLead) || { name: 'Team lead', role: 'Team lead', icon: '🧭', initials: 'TL' };
  // A cabin the office didn't launch is the founder's own terminal session — we can't
  // post into it from here. Flag it so the composer says so instead of black-holing.
  const terminal = !!(cab && !cab.isLaunched);
  const deskDir = (rec && rec.dir) || (cab && cab.cwd) || null; // read-only: where this desk works
  // Surface deliverables a worker only NAMED in prose as clickable/viewable items on the
  // message itself (always-on, not just the completion delivery card).
  const messages = await enrichReferencedFiles(sessionId, slice, deskDir);
  // What's stacked BEHIND the work in progress: tasks the founder queued while the team
  // was busy. Read from the same QUEUE_FILE the result-pane uses (~2028) so the in-channel
  // waiting tray survives refresh and is driven by real server state, not just the echo.
  const queueMap = loadJSON(QUEUE_FILE, {});
  const queued = (Array.isArray(queueMap[sessionId]) ? queueMap[sessionId] : []).map((q) => ({ id: q.id, title: q.title || q.task || 'Queued task', queuedAt: q.queuedAt }));
  return {
    sessionId, name, channel: '#' + slugChannel(name), private: true,
    status, taskId, live: !!(cab && cab.live), terminal, archived: !!(rec && rec.archived),
    dir: deskDir, dirShort: deskDir ? deskDir.replace(HOME, '~') : null,
    lead, members, headcount: members.length,
    messages, latestSeq, oldestSeq, hasMore, pending, queued, generatedAt: Date.now(),
  };
}

// Message-only delta / older-page fetch. Never touches collectOffice — this is the
// hot path the client hits on every SSE `msg` event, so it must stay O(cache).
// Channel meta (name/status/live) is intentionally omitted; the client keeps the
// last known meta from its initial buildChannel load.
async function channelDelta(sessionId, { after, before, limit }) {
  sessionId = String(sessionId || '').trim();
  if (!sessionId) throw new Error('sessionId required');
  const opts = {};
  if (typeof after === 'number' && !Number.isNaN(after)) opts.after = after;
  if (typeof before === 'number' && !Number.isNaN(before)) opts.before = before;
  opts.limit = limit || 80;
  const raw = await channelStore.list(sessionId, opts);
  const latestSeq = await channelStore.latestSeq(sessionId);
  const oldestSeq = await channelStore.oldestSeq(sessionId);
  // Same inline-deliverable surfacing as buildChannel, so a file a worker names shows the
  // instant its message arrives via the live delta — not only on a full channel reload.
  const recs = loadTasks().filter((t) => t.sessionId === sessionId);
  const dir = (recs[recs.length - 1] && recs[recs.length - 1].dir) || null;
  const messages = await enrichReferencedFiles(sessionId, raw, dir);
  return { sessionId, messages, latestSeq, oldestSeq, delta: true, generatedAt: Date.now() };
}

// Post the founder's message into a cabin's channel — the ONE way the founder
// talks to a team. Steers a live worker in place; queues to a busy detached one;
// resumes an idle/done one. `answering:true` uses the explicit answer wrapper so a
// reply to a question reliably continues the task (the founder's #1 pain).
function founderChannelMessage(text) {
  return 'A message from the founder in your channel. It may answer a question you asked, add new work, or just be a note — read the conversation so far to tell which, then continue the work (or reply) in plain, non-technical language.\n\n' +
    'If this is NEW work to do, your VERY FIRST line back must restate it as: On it: <building X so you get Y>. (say "stop" to hold) — then go do it.\n\nThe founder says:\n' + String(text).trim();
}

// Ask-mode ("💬 just chatting"): a plain marker at the START of a message (or the
// composer toggle) routes the message READ-ONLY. Detection is by marker/flag ONLY —
// never by the words, so "build X" in ask-mode still only talks, and a do-message
// ending in "?" still does the work.
const ASK_MARKER_RE = /^@(btw|justasking|ask)\b[\s,:.—-]*/i;
function detectAskMode(text, askFlag) {
  const raw = String(text || '');
  const m = raw.match(ASK_MARKER_RE);
  if (m) return { ask: true, text: raw.slice(m[0].length) };
  return { ask: !!askFlag, text: raw };
}
// The read-only, OPINIONATED chat prompt — a real POV, pushes back, remembers the
// thread, and NEVER builds. Paired with plan mode + an empty MCP config (a hard gate:
// the worker can READ but cannot write/edit/run/save).
function founderAskMessage(text, priorContext) {
  const ctx = priorContext ? '\n\nRecent conversation in this channel (for your context):\n' + priorContext : '';
  return 'The founder is chatting with you in the channel — just talking, NOT assigning work. ' +
    'Reply in plain, non-technical language: concise, direct, and OPINIONATED. Have a real point of view — take a position, ' +
    'push back if you disagree, or ask one sharp question back. Read the conversation so far for context and remember the thread. ' +
    'You are in READ-ONLY mode: do NOT create, edit, run, or save anything, and do NOT produce a deliverable. ' +
    'ANSWER DIRECTLY AND FAST — this is a quick chat, not a project. Reply from what you already know plus at most a quick look; ' +
    'do NOT delegate to teammates, do NOT spawn a sub-agent/researcher, and do NOT launch a long investigation. Keep it to a few plain sentences. ' +
    'If a genuine answer needs real digging or building, DON\'T do it now — say so in one line and add on its own line: ' +
    '"Send it as a task (without @btw) and I\'ll build it." ' +
    'ANSWER THE QUESTION DIRECTLY IN THE CHAT in plain, friendly terms — if the honest answer involves a technical fact ' +
    '(a library or tool name, how something works), just SAY IT in one readable sentence a non-technical founder can follow. ' +
    'NEVER reply that the details are technical, hidden, or saved to a file — nothing is saved in this mode; you are only talking.' + ctx + '\n\nThe founder says:\n' + String(text).trim();
}

// Last ~14 non-system channel lines, condensed — handed to a read-only @btw answer that runs in
// a throwaway session (so it has no thread of its own) while a worker is busy on the cabin.
async function askChannelContext(sessionId) {
  try {
    const msgs = await channelStore.list(sessionId, { limit: 18 });
    return (msgs || [])
      .filter((m) => m && m.text && m.kind !== 'heartbeat' && m.kind !== 'system' && m.kind !== 'step')
      .slice(-14)
      .map((m) => (m.from === 'founder' ? 'Founder' : 'Team') + ': ' + String(m.text).replace(/\s+/g, ' ').slice(0, 280))
      .join('\n').slice(0, 3000);
  } catch { return ''; }
}

const ATTACH_MAX_BYTES = 15 * 1024 * 1024; // 15MB — generous for a real attachment, not a video dump

// The cabin's own working folder — attachments can only land here, and only for a
// cabin the office actually launched (a founder's own terminal session can't
// receive chat sends at all, so there's nothing useful to attach to for one).
function cwdForLaunchedCabin(sessionId) {
  const recs = loadTasks().filter((t) => t.sessionId === sessionId);
  const rec = recs[recs.length - 1];
  return rec ? rec.dir : null;
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0, done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > maxBytes) { done = true; reject(new Error('file too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) resolve(Buffer.concat(chunks)); });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

// Write an uploaded attachment (a native file pick, or a pasted screenshot) into
// the cabin's own .founder-attachments/ folder — inside the worker's already-
// granted directory, so it can read it with zero relaunch/flag changes.
async function saveChannelAttachment(sessionId, rawName, buf) {
  const cwd = cwdForLaunchedCabin(String(sessionId || '').trim());
  if (!cwd) throw new Error('Can’t attach here — open a real channel first.');
  const safe = String(rawName || 'attachment').split(/[\\/]/).pop().replace(/[^\w.\- ]+/g, '_').trim().slice(0, 80) || 'attachment';
  const dir = path.join(cwd, '.founder-attachments');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, Date.now() + '-' + safe);
  await fsp.writeFile(dest, buf);
  // Staging ONLY: write the bytes to the cabin folder and hand back the path so the
  // composer can preview it as a pending chip. Do NOT post a transcript message here —
  // the attachment is recorded on the founder's real chat message when they hit Send
  // (channelSend appends it with files). Posting here too caused a duplicate: the image
  // appeared on paste AND again on send.
  return { ok: true, path: dest, name: safe, kind: fileKind(safe) };
}

// New Task attachments have no cabin yet (the cabin is created only when the founder
// hits launch), so they land in a shared staging folder in the OS temp dir. On launch
// they're copied into the new cabin's own .founder-attachments/ (adoptStagedFiles below)
// and the staging copies age out via the startup sweep.
const STAGING_DIR = path.join(os.tmpdir(), 'nimish-office-staging');
let stagedSeq = 0;
async function saveStagedAttachment(rawName, buf) {
  const safe = String(rawName || 'attachment').split(/[\\/]/).pop().replace(/[^\w.\- ]+/g, '_').trim().slice(0, 80) || 'attachment';
  fs.mkdirSync(STAGING_DIR, { recursive: true });
  const dest = path.join(STAGING_DIR, Date.now() + '-' + (stagedSeq++) + '-' + safe);
  await fsp.writeFile(dest, buf);
  return { ok: true, path: dest, name: safe, size: buf.length, kind: fileKind(safe) };
}

// One-time best-effort cleanup of staged uploads older than 24h — a New Task the
// founder abandoned before launching leaves orphaned files in the temp dir.
function sweepStagingDir() {
  try {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(STAGING_DIR)) {
      const p = path.join(STAGING_DIR, name);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch { /* */ }
    }
  } catch { /* no staging dir yet — nothing to sweep */ }
}

// Adopt any staged New-Task uploads into the cabin's own folder so its worker can
// read them (the staging temp dir is outside the worker's granted --add-dir scope).
// Only paths living under STAGING_DIR are copied; anything else (a real file the
// founder pointed at) is left untouched. Returns the rewritten path list.
function adoptStagedFiles(contextFiles, cwd) {
  const stagePrefix = STAGING_DIR + path.sep;
  return (Array.isArray(contextFiles) ? contextFiles : []).map((f) => {
    const p = String(f || '').trim();
    if (!p || !p.startsWith(stagePrefix)) return p;
    try {
      const dir = path.join(cwd, '.founder-attachments');
      fs.mkdirSync(dir, { recursive: true });
      // Strip the "<ts>-<seq>-" staging prefix back to the founder-facing name.
      const base = path.basename(p).replace(/^\d+-\d+-/, '');
      const dest = path.join(dir, Date.now() + '-' + base);
      fs.copyFileSync(p, dest);
      return dest;
    } catch { return p; } // copy failed — fall back to the staged path (still readable if adopted later)
  });
}

// Bounded recursive filename search, scoped to the cabin's own folder — powers the
// composer's "@" mention. Skips hidden dirs, node_modules, and our own attachments
// folder; capped so a huge tree can't hang the request.
const CHAT_FILE_SEARCH_SKIP = new Set(['node_modules', '.git', '.founder-attachments']);
async function searchChannelFiles(sessionId, q) {
  const cwd = cwdForLaunchedCabin(String(sessionId || '').trim());
  if (!cwd) return [];
  const query = String(q || '').trim().toLowerCase();
  const out = [];
  async function walk(dir, depth) {
    if (out.length >= 20 || depth > 5) return;
    let entries; try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= 20) return;
      if (e.name.startsWith('.') || CHAT_FILE_SEARCH_SKIP.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(p, depth + 1); continue; }
      if (!query || e.name.toLowerCase().includes(query)) out.push({ name: e.name, path: p, kind: fileKind(e.name) });
    }
  }
  await walk(cwd, 0);
  return out;
}

// Founder-cabin concierge: answer the founder's ACTUAL question with a one-shot chat
// reply grounded in a compact office snapshot + recent conversation. No worker to
// dispatch to here — this is the front desk speaking. Throws on model failure so the
// caller can fall back to the deterministic digest (the founder always gets a reply).
async function founderConciergeReply(question, officeSnap) {
  const cubs = (officeSnap && officeSnap.cubicles) || [];
  const statusWord = (s) => s === 'on-it' ? 'working now'
    : s === 'reviewing' ? 'in final review before hand-over'
    : s === 'needs-you' ? 'waiting on your decision'
    : s === 'snag' ? 'hit a snag'
    : s === 'chat' ? 'ready to chat'
    : s === 'done' ? 'delivered' : 'idle';
  const lines = [];
  const delivered = [];
  for (const c of cubs) {
    const who = c.name || 'A team';
    const doing = firstMeaningfulLine(c.goal, 120) || firstMeaningfulLine(c.focus, 120) || '';
    lines.push('- ' + who + ' — ' + statusWord(c.status) + (doing ? ' (' + doing + ')' : ''));
    if (c.status === 'done') {
      let files = [];
      try { const dv = channelStore.deliveredFor(c.sessionId) || []; files = dv.length ? dv : (channelStore.filesFor(c.sessionId) || []); } catch { /* */ }
      const names = files.map((p) => path.basename(p)).filter(Boolean).slice(0, 6);
      delivered.push(who + (names.length ? ' — delivered: ' + names.join(', ') : ' — delivered'));
    }
  }
  const snapshot = lines.length ? lines.join('\n') : '(no teams are currently on the floor)';
  const deliveredBlock = delivered.length ? '\n\nDelivered so far:\n' + delivered.map((d) => '- ' + d).join('\n') : '';
  // Continuity: deeper founder-cabin history so follow-ups and "earlier you said" work.
  let hist = [];
  try { hist = await channelStore.list(FOUNDER_CABIN, { limit: 40 }); } catch { /* */ }
  const convo = (hist || [])
    .filter((m) => (m.kind === 'chat' || m.kind === 'update') && m.text)
    .slice(-14)
    .map((m) => (m.from === 'founder' ? 'Founder' : 'Office') + ': ' + String(m.text).replace(/\s+/g, ' ').trim().slice(0, 300))
    .join('\n');
  // Memory of the past (spec §4.3): when the founder asks about a day / what got done, pull
  // a real rollup from task logs so "what did I work on yesterday?" gets a grounded answer.
  let rollupBlock = '';
  if (DAY_Q_RE.test(String(question || ''))) {
    try {
      const y = dayWindow(-1), t = dayWindow(0);
      const yl = await founderDayRollup(y.since, y.until);
      const tl = await founderDayRollup(t.since, t.until);
      rollupBlock =
        '\n\nWHAT THE TEAM DID YESTERDAY (' + y.label + '):\n' + (yl.length ? yl.join('\n') : '(nothing recorded)') +
        '\n\nWHAT THE TEAM IS DOING TODAY (' + t.label + '):\n' + (tl.length ? tl.join('\n') : '(nothing recorded)');
    } catch { /* */ }
  }
  const todayStr = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  let founderName = ''; try { founderName = String((loadDesk().founderName) || '').trim(); } catch { /* */ }
  const prompt =
    'You are the founder’s chief of staff in their AI office. ' +
    'You speak directly to the founder, who is NON-TECHNICAL. Answer in warm, plain English — ' +
    '2 to 5 short sentences, no jargon, no markdown headers, no file paths / ports / model names / internal tools. ' +
    'Today is ' + todayStr + '. Ground every answer in the snapshot, the team-activity rollups, and the conversation below — ' +
    'NEVER invent facts about their business. You CAN look things up in the founder\'s connected tools — Outlook & Gmail email, calendar, Slack, Drive, QuickBooks and more. When the founder asks about anything that lives in one of those tools (their inbox, a message, calendar, a channel, a file, invoices/books), you MUST call the relevant search/read tool to fetch the REAL, current answer before replying. Do NOT trust earlier messages in the conversation that claim a tool is "not connected" — those are STALE; the connectors are live now, so check for yourself. The connectors load in the background and their tools can appear a few seconds after you start, so if a tool is not visible on your first look, WAIT briefly and look again (re-run your tool search) at least once before ever telling the founder it is not connected. Use ONLY read/search/get/list tools; never send, draft, delete, modify, or spend. Only if a tool call genuinely errors or returns nothing — after you have re-checked — should you say so plainly. ' +
    'You can READ freely to answer, but you do NOT start multi-step work or take any action that sends, posts, spends, or deletes on your own: when the founder wants something built or done, do NOT start it — instead OFFER, e.g. “If you’d like, I can open a task for that.” and wait. ' +
    'If nothing needs them, it’s fine to say so.' +
    (founderName ? ' Address them as ' + founderName + ' if it feels natural.' : '') +
    '\n\nOFFICE SNAPSHOT (each line is a team, what it is doing, and its status):\n' + snapshot + deliveredBlock + rollupBlock +
    '\n\nRECENT CONVERSATION:\n' + (convo || '(none)') +
    '\n\nThe founder just said:\n"""\n' + String(question || '').slice(0, 1200) + '\n"""\n\n' +
    'Reply with ONLY your message to the founder — nothing else.';
  const model = pickModel('chat') || engine.modelMap.chat;
  // Inherit the founder's real connectors so the concierge can actually READ their
  // email/Slack/Drive/QuickBooks to answer — instead of claiming "not connected".
  // Wider timeout because a real inbox/Slack lookup takes longer than a plain reply;
  // the deterministic digest still catches a timeout as a fallback upstream.
  const { text: stdout } = await engine.oneShot(prompt, { model, mcpInherit: mcpInheritDescriptor(), founderRead: true, timeout: 90000, maxBuffer: 1 << 20 });
  return String(stdout || '').trim();
}

/* ----------------------------------------------------------------------------
 * FOUNDER CHANNEL → spin up a task (with a quick folder + model confirm).
 * The founder cabin has no worker to dispatch to, so a plain work request here would
 * only ever get a concierge answer. This lets the founder START real work FROM the
 * founder channel: detect a work request → propose a folder (inferred from recent
 * task dirs / the founder's folders) + a model → confirm → reuse launchTask (the exact
 * path the New-Task UI uses). Nothing else is interrogated — folder + model only.
 * ------------------------------------------------------------------------- */
const founderPendingWork = new Map(); // FOUNDER_CABIN -> { task, dir, model, at }
const FOUNDER_WORK_RE = /\b(build|create|make|write|draft|design|develop|implement|set ?up|fix|add|launch|generate|put together|research|analy[sz]e|prepare|produce|redesign|refactor|automate|scrape|deploy|ship|code|program|spin up|kick off)\b/i;
// Question openers that mean "just asking" (route to the concierge, not a task).
const FOUNDER_Q_RE = /^\s*(what|how|who|when|where|why|which|status|show|any update|remind)\b/i;
const WORK_STOP = new Set(['build', 'create', 'make', 'write', 'draft', 'design', 'develop', 'implement', 'setup', 'fix', 'add', 'launch', 'generate', 'research', 'analyze', 'analyse', 'prepare', 'produce', 'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'about', 'please', 'can', 'you', 'our', 'new', 'need', 'want', 'would', 'like', 'some', 'them', 'help', 'work']);
function looksLikeFounderWorkRequest(text) {
  const t = String(text || '').trim();
  if (t.length < 4) return false;
  if (FOUNDER_Q_RE.test(t) && t.includes('?')) return false; // a question, not a work order
  return FOUNDER_WORK_RE.test(t);
}
function modelFriendly(m) {
  const s = String(m || '').toLowerCase();
  if (s.includes('opus')) return 'our most capable model (Opus)';
  if (s.includes('sonnet')) return 'a fast, balanced model (Sonnet)';
  if (s.includes('haiku')) return 'our quickest model (Haiku)';
  return 'the default model';
}
function founderWorkConfirm(pending) {
  const folderLabel = pending.dir ? ('the “' + path.basename(pending.dir) + '” folder') : 'a fresh project folder';
  return 'Happy to put a team on that. I’ll work in ' + folderLabel + ' using ' + modelFriendly(pending.model) + '.\n\n' +
    'Reply “go” to start — or tell me a different folder or model first.';
}
// Turn a vague founder trigger ("add that as task", "yeah do it") into ONE clear,
// self-contained task sentence for a teammate — resolving pronouns ("that", "her", "it")
// against the recent founder-cabin conversation. Returns { task, needsClarify, clarifyQ }.
// KEY RULE: the returned task is the office's paraphrase of INTENT, never the bare trigger.
async function deriveFounderTask(triggerText, history) {
  const trigger = String(triggerText || '').trim();
  const wordCount = (trigger.match(/\S+/g) || []).length;
  const vagueRef = /\b(that|it|this|those|these|the above|same)\b/i.test(trigger);
  const bareTrigger = /^\s*(yeah|yes|yep|ok|okay|sure|do it|go|please|add (that|this|it)\b)/i.test(trigger);
  const addAsTask = /\badd (that|this|it) as (a )?task\b/i.test(trigger);
  // Already a full, self-contained work order (long, not a bare "do it") → just use it.
  if (wordCount >= 12 && !bareTrigger && !addAsTask) return { task: trigger, needsClarify: false, clarifyQ: '' };
  // Build the recent conversation so pronouns resolve against PRIOR messages.
  const msgs = (history || []).filter((m) => (m.kind === 'chat' || m.kind === 'update') && m.text);
  const convo = msgs.slice(-14)
    .map((m) => (m.from === 'founder' ? 'Founder' : 'Office') + ': ' + String(m.text).replace(/\s+/g, ' ').trim().slice(0, 400))
    .join('\n');
  const clarifyQ = 'Quick check so I don’t spin up the wrong thing — which of the things we just talked about should I turn into a task, and what’s the outcome you want?';
  const thinContext = msgs.filter((m) => m.from !== 'founder').length === 0; // no prior office context to resolve against
  if (!thinContext && convo) {
    const prompt =
      'You are the founder’s chief of staff in their AI office. The founder just said:\n"""\n' + trigger.slice(0, 600) + '\n"""\n' +
      'They want you to turn something from the conversation below into ONE task for a teammate. ' +
      'Write ONE clear, self-contained, imperative task sentence. Resolve every pronoun ("that", "it", "her", "him", "them") from the PRIOR messages. ' +
      'Capture the real intent and the key context — name WHO should do it (if a person was named), WHAT to do, and the GOAL. Non-technical, plain English. ' +
      'Output ONLY the task sentence — no preamble, no quotes, no explanation.' +
      '\n\nRECENT CONVERSATION:\n' + convo;
    try {
      const model = pickModel('chat') || engine.modelMap.chat;
      const { text: stdout } = await engine.oneShot(prompt, { model, timeout: 45000, maxBuffer: 1 << 20 });
      let task = String(stdout || '').trim().replace(/^["'“”]+|["'“”]+$/g, '').trim();
      // Guard: reject an empty / too-short / pronoun-still-unresolved echo of the trigger.
      if (task && task.length >= 12 && task.toLowerCase() !== trigger.toLowerCase()) return { task, needsClarify: false, clarifyQ: '' };
    } catch (e) { console.warn('deriveFounderTask fell back:', e && e.message); }
  }
  // Derivation unavailable / context too thin. If the trigger is vague → ask ONE sharp
  // question instead of spawning junk; otherwise fall back to the trigger words.
  if (vagueRef || bareTrigger || addAsTask || wordCount < 6) return { task: null, needsClarify: true, clarifyQ };
  return { task: trigger, needsClarify: false, clarifyQ: '' };
}
// Best-guess working folder for a founder work request: prefer a RECENT task folder whose
// name overlaps the request, else a name-search across the founder's folders, else null
// (launchTask then creates a fresh per-task folder).
async function inferWorkFolder(text) {
  const words = (String(text || '').toLowerCase().match(/[a-z0-9][a-z0-9'&-]{2,}/g) || []).filter((w) => !WORK_STOP.has(w));
  if (!words.length) return null;
  const dirs = []; const seen = new Set();
  for (const r of loadTasks().slice().reverse()) {
    const d = r && r.dir; if (!d || seen.has(d)) continue; seen.add(d);
    try { if (fs.statSync(d).isDirectory()) dirs.push(d); } catch { /* folder gone */ }
    if (dirs.length >= 40) break;
  }
  let best = null, bestScore = 0;
  for (const d of dirs) { const hay = d.toLowerCase(); let s = 0; for (const w of words) if (hay.includes(w)) s += w.length; if (s > bestScore) { bestScore = s; best = d; } }
  if (best && bestScore >= 4) return best;
  const noun = words.slice().sort((a, b) => b.length - a.length)[0];
  if (noun && noun.length >= 4) { try { const r = await searchDirs(noun); if (r && r.matches && r.matches[0]) return r.matches[0].path; } catch { /* */ } }
  return null;
}
// Read the founder's reply to a pending confirm: go / cancel / a new folder / a new model.
function interpretFounderWorkReply(text) {
  const t = String(text || '').trim(); const low = t.toLowerCase();
  const out = { go: false, cancel: false, dir: null, model: null };
  if (/\b(cancel|never ?mind|forget it|not now|hold off|no thanks|don'?t|stop)\b/.test(low)) out.cancel = true;
  const pm = t.match(/(~?\/[^\s"']+)/);
  if (pm) { let p = pm[1]; if (p.startsWith('~')) p = path.join(HOME, p.slice(1)); try { if (fs.statSync(p).isDirectory()) out.dir = path.resolve(p); } catch { /* not a real folder */ } }
  out.model = engine.parseModelMention(t) || out.model;
  if (!out.cancel && /\b(go|yes|yep|yeah|confirm|do it|start|launch it|proceed|go ahead|sounds good|perfect|please do|ok|okay)\b/.test(low)) out.go = true;
  // Reworded task: if what's left after stripping control words (go/opus/paths/…) is still a
  // substantive work phrase, treat the WHOLE typed line as the corrected task and start it.
  if (!out.cancel) {
    const stripped = low
      .replace(/(~?\/[^\s"']+)/g, '')
      .replace(engine.modelMentionRegex, '')
      .replace(/\b(go|yes|yep|yeah|confirm|do it|start|launch it|proceed|go ahead|sounds good|perfect|please do|ok|okay|opus|sonnet|haiku|use|the|a|an|folder|model|please|and|in|it|this|that)\b/g, '')
      .replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
    const hasWorkVerb = FOUNDER_WORK_RE.test(t) || /\b(ask|tell|have|get|reach|email|call|send|check|review|find|look|open|submit|contact|schedule|update|compile|gather)\b/i.test(t);
    if (t.length > 15 && stripped.length >= 6 && hasWorkVerb) { out.task = t; out.go = true; }
  }
  return out;
}

async function channelSend(sessionId, text, answering, attachments, askFlag) {
  sessionId = String(sessionId || '').trim();
  if (!sessionId) throw new Error('sessionId required');
  // Detect ask-mode (marker prefix OR the composer toggle) and STRIP the marker so it
  // never reaches the model or the stored text. Answering a pending question is always
  // do-mode — you can't "just chat" your way through a decision the team is blocked on.
  // Feature flag: when askModeEnabled is off, the whole feature is INERT — the marker is
  // NOT detected/stripped and the toggle flag is ignored, so every message is plain do-work.
  // Founder cabin (ASK 6): no worker to dispatch to. Store the founder's note and answer
  // right here with a plain, deterministic digest of what the office is doing — reliable,
  // no model spawn. (TODO: optionally route to the chat model for a richer reply.)
  if (sessionId === FOUNDER_CABIN) {
    const t0 = String(text || '').trim();
    if (!t0) throw new Error('message required');
    try { await channelStore.append(FOUNDER_CABIN, { kind: 'chat', from: 'founder', text: t0 }); } catch { /* */ }
    const sayOffice = async (msg) => { try { await channelStore.append(FOUNDER_CABIN, { kind: 'chat', from: 'office', text: msg }); } catch { /* */ } };
    // ---- SPIN UP A TASK FROM THE FOUNDER CHANNEL (folder + model confirm) ----
    const pending = founderPendingWork.get(FOUNDER_CABIN);
    if (pending) {
      const d = interpretFounderWorkReply(t0);
      if (d.cancel) { founderPendingWork.delete(FOUNDER_CABIN); await sayOffice('No problem — I won’t start anything. Just say the word when you’re ready.'); return { ok: true, founderCabin: true }; }
      // NEEDS-CLARIFY FOLLOW-UP: we never derived a real task, so pending.task is still the
      // founder's vague trigger — NEVER launch that. Their reply IS the clarification: derive a
      // real task from it (+ history). Promote to a confirm banner, or keep asking. A fully
      // reworded sentence (d.task) is handled below and skips this guard.
      if (pending.needsClarify && !d.task) {
        if (d.dir) pending.dir = d.dir;
        if (d.model) pending.model = d.model;
        let hist2 = [];
        try { hist2 = await channelStore.list(FOUNDER_CABIN, { limit: 40 }); } catch { /* */ }
        const re = await deriveFounderTask(t0, hist2);
        if (re.task) { pending.task = re.task; pending.needsClarify = false; pending.clarifyQ = ''; await sayOffice(founderWorkConfirm(pending)); }
        else { pending.clarifyQ = re.clarifyQ || pending.clarifyQ; await sayOffice(pending.clarifyQ || 'Which of the things we just discussed should I turn into a task — and what’s the goal?'); }
        return { ok: true, founderCabin: true };
      }
      if (d.dir) pending.dir = d.dir;
      if (d.model) pending.model = d.model;
      // Founder reworded the task in the banner field → it becomes the task, and start it.
      if (d.task) { pending.task = d.task; pending.needsClarify = false; }
      if (d.go) {
        let launched;
        try { launched = await launchTask({ task: pending.task, dir: pending.dir || undefined, model: pending.model || undefined, live: true }); }
        catch (e) { founderPendingWork.delete(FOUNDER_CABIN); await sayOffice('⚠️ I couldn’t start that just now' + (e && e.message ? ' — ' + e.message : '') + '. Want to try again?'); return { ok: true, founderCabin: true }; }
        founderPendingWork.delete(FOUNDER_CABIN);
        await sayOffice('On it — I’ve opened a channel and put a team on it. Follow along there; I’ll flag anything that needs a decision from you.');
        return { ok: true, founderCabin: true, launched: launched && launched.id };
      }
      // Founder adjusted the folder/model but didn't say go yet → re-confirm.
      await sayOffice(founderWorkConfirm(pending));
      return { ok: true, founderCabin: true };
    }
    if (looksLikeFounderWorkRequest(t0)) {
      // Derive the REAL task from conversation context (resolve "that"/"her"/"it") BEFORE
      // spawning — never hand a worker the founder's bare trigger phrase. The banner (not a
      // plain chat msg) is the confirm; post one neutral "reading the thread" line only.
      await sayOffice('Reading the thread to get this right…');
      let hist = [];
      try { hist = await channelStore.list(FOUNDER_CABIN, { limit: 40 }); } catch { /* */ }
      const derived = await deriveFounderTask(t0, hist);
      const dir = await inferWorkFolder(derived.task || t0);
      const model = pickModel('worker') || engine.modelMap.worker;
      const p = { task: derived.task || t0, dir, model, at: Date.now(), needsClarify: !!derived.needsClarify, clarifyQ: derived.clarifyQ || '' };
      founderPendingWork.set(FOUNDER_CABIN, p);
      return { ok: true, founderCabin: true, confirming: true };
    }
    // Snapshot the office ONCE, then answer the founder's actual question with a real
    // one-shot concierge reply. The deterministic digest is the robust fallback — if the
    // model call throws / times out / comes back empty the founder still gets a reply.
    let office = null;
    try { office = await collectOffice(); } catch { /* */ }
    const deterministicDigest = () => {
      try {
        const cubs = ((office && office.cubicles) || []);
        const busy = cubs.filter((c) => c.status === 'busy').length;
        const needs = cubs.filter((c) => (c.blocked && c.blocked.need) || (c.ask && c.ask.question)).length;
        const done = cubs.filter((c) => c.status === 'done').length;
        if (!cubs.length) return 'Nothing running right now — hit ＋ New Task to put your team to work and I’ll keep you posted here.';
        const bits = [];
        if (busy) bits.push(busy + ' ' + (busy === 1 ? 'team is' : 'teams are') + ' working');
        if (needs) bits.push(needs + ' ' + (needs === 1 ? 'needs' : 'need') + ' a decision from you');
        if (done) bits.push(done + ' delivered');
        return bits.length ? 'Here’s where things stand: ' + bits.join(', ') + '.' : 'Your team is idle right now — assign something and I’ll track it here.';
      } catch { return 'Noted.'; }
    };
    // Grounded fallback for "what did I do yesterday / what shipped" — works even if the
    // model call is unavailable, so the memory question never dead-ends on the canned digest.
    const rollupFallback = async () => {
      try {
        const y = dayWindow(-1); const yl = await founderDayRollup(y.since, y.until);
        if (yl.length) return 'Yesterday (' + y.label + ') your team: \n' + yl.join('\n') + '\n\n(That’s from your team’s work. I can also check your email, calendar, Slack or books directly — just ask.)';
      } catch { /* */ }
      return '';
    };
    let reply = '';
    try { reply = await founderConciergeReply(t0, office); }
    catch (e) { console.warn('founder concierge reply fell back:', e && e.message); }
    if ((!reply || !reply.trim()) && DAY_Q_RE.test(t0)) reply = await rollupFallback();
    if (!reply || !reply.trim()) reply = deterministicDigest();
    try { await channelStore.append(FOUNDER_CABIN, { kind: 'chat', from: 'office', text: reply }); } catch { /* */ }
    return { ok: true, founderCabin: true };
  }
  const askEnabled = loadOfficeConfig().askModeEnabled !== false;
  const detected = askEnabled ? detectAskMode(text, askFlag) : { ask: false, text: String(text || '') };
  const isAsk = detected.ask && !answering;
  const t = String(detected.text || '').trim();
  const atts = (Array.isArray(attachments) ? attachments : []).filter((p) => typeof p === 'string' && p.trim());
  // Re-validate server-side, scoped to THIS cabin's folders — never trust a path just
  // because the client sent it, and never let one cabin attach another cabin's file.
  for (const p of atts) assertInSessionFolder(path.resolve(p), sessionId);
  if (!t && !atts.length) throw new Error('message required');
  const clause = atts.length ? ATTACH_CLAUSE_HEAD + atts.map((p) => '- ' + p).join('\n') : '';
  const body = (t || 'See the attached file(s).') + clause;
  // Record the founder's RAW (marker-stripped) words in the channel FIRST — single writer
  // for founder messages, so the chat shows it immediately and it survives regardless of
  // how it's dispatched below. Ask turns carry meta.ask so the UI renders them "just chatting".
  const attFiles = atts.map((p) => ({ path: p, name: path.basename(p), kind: fileKind(path.basename(p)) }));
  // Will this DO-mode send be QUEUED behind a busy, already-launched cabin (rather than run
  // now)? If so we must NOT publish the founder's words to the channel yet — a queued task
  // belongs ONLY in the "waiting to start" strip and should post to the channel the moment it
  // actually starts. Deferring the append here (and re-posting at dispatch) fixes the
  // double-post: a queued task showing as BOTH a sent "You" bubble AND in the queue strip.
  const founderMsgRecord = { kind: 'chat', from: 'founder', text: t, files: attFiles, meta: isAsk ? { ask: true } : {} };
  let deferFounderMsg = false;
  if (!isAsk) {
    try {
      const lwNow = livePool.get(sessionId);
      const liveInPool = lwNow && lwNow.state !== 'exited';
      if (!liveInPool && await sessionIsLive(sessionId) &&
          loadTasks().some((x) => x.sessionId === sessionId && x.launchedBy)) deferFounderMsg = true;
    } catch { /* probe failed — fall back to posting now */ }
  }
  if (!deferFounderMsg) { try { await channelStore.append(sessionId, founderMsgRecord); } catch { /* store failure must not block the send */ } }
  // Self-learning: cheap regex feedback detector on founder chat (no LLM, fire-and-forget).
  try { const fb = learnlog.detectFeedback(t); if (fb) learnlog.emit('feedback', sessionId, { polarity: fb.polarity, text: fb.text }); } catch { /* */ }

  // ---- ASK-MODE: route READ-ONLY. Never touches the task queue / bypass path. ----
  if (isAsk) return channelAsk(sessionId, body);

  // NO IMAGE ROUTING: an image request in a channel goes to the TEAM like any other message.
  // Simple graphics are built in code; there is no ChatGPT/Codex built-in image path, but image
  // generation is NOT blocked — the team may use a connected tool that can generate the image.
  // No server short-circuit here.

  // ---- DO-MODE ----
  // Escalation: a plain DO message following an ask thread hands the conversation to the
  // team WITH the @btw context. Post a visible hand-off line before the work starts.
  if (askThreadOpen.has(sessionId)) {
    askThreadOpen.delete(sessionId);
    try { await channelStore.append(sessionId, { kind: 'system', from: 'system', text: 'Handing this to the team →' }); } catch { /* */ }
  }
  // ---- @MENTIONS: the founder named specific teammates for THIS message. Resolve them against
  // the merged roster (name/title), ADD any not on the session, and route the turn to them
  // (explicit mention overrides the auto-pick). An unmatched @word stays plain text.
  let routeNote = '';
  let workerBody = body;
  if (!answering) {
    const mres = roleLib.resolveMentions(t, ROLE_REGISTRY, { preferKeys: sessionTeamKeys(sessionId) });
    const responders = mres.keys.filter((k) => k !== 'founder' && ROLE_REGISTRY[k]);
    if (responders.length) {
      try { await expandSessionTeam(sessionId, responders); } catch { /* */ }
      routeNote = mentionRouteDirective(responders);
      workerBody = (mres.cleanText || t || 'See the attached file(s).') + clause;   // worker sees cleaned text
    }
  }
  const msg = answering
    ? 'The founder answered your question: "' + body.slice(0, 1000) + '". Continue the task with this decision.'
    : (founderChannelMessage(workerBody) + routeNote);
  // The founder is answering a pending question/blocker → stamp THAT ask as resolved so it
  // stops being re-derived from the worker's unchanged last message (the banner-won't-clear
  // bug). The client sends answering:true whenever a pending banner is showing.
  if (answering) { try { const k = await currentAskIdentity(sessionId); if (k) answeredAsks.set(sessionId, k); } catch { /* */ } }
  let dispatch;
  try { dispatch = await channelDispatch(sessionId, msg, answering, t, deferFounderMsg ? founderMsgRecord : null); }
  catch (e) { try { await channelStore.append(sessionId, { kind: 'system', from: 'system', text: '⚠️ Couldn’t reach your team just now: ' + (e && e.message || 'unknown error') }); } catch { /* */ } throw e; }
  return dispatch;
}

// The READ-ONLY half of channelSend. Runs the message as a conversation the team can
// answer with a POV but CANNOT act on: plan mode + an empty MCP config is a hard gate —
// the worker may READ the folder but cannot write/edit/run/save. The reply is captured
// and appended by us (so it carries the "just chatting" styling); the tailer skips its
// transcript echo via noteAskEcho. Same-session resume keeps the thread in memory, so a
// later plain (do) message escalates WITH full context, for free.
async function channelAsk(sessionId, body) {
  askThreadOpen.add(sessionId);
  askInFlight.add(sessionId);   // suppress the tailer's un-muted echo of the read-only reply
  const prompt = founderAskMessage(body);
  const postReply = async (ans) => {
    const text = String(ans || '').trim() || '(no reply)';
    noteAskEcho(sessionId, text);
    askInFlight.delete(sessionId);
    try { await channelStore.append(sessionId, { kind: 'chat', from: 'lead', text, meta: { ask: true } }); } catch { /* */ }
  };
  const postSys = async (text) => { askInFlight.delete(sessionId); try { await channelStore.append(sessionId, { kind: 'system', from: 'system', text, meta: { ask: true } }); } catch { /* */ } };
  // A LIVE cabin answers over its stream channel at its next turn boundary (non-disruptive).
  const lw = livePool.get(sessionId);
  if (lw && lw.state !== 'exited') {
    const r = await liveChat(lw, prompt);
    if (r && r.answer) await postReply(r.answer); else await postSys('⚠️ The team couldn’t answer just now — try again.');
    return { ok: true, ask: true, live: true };
  }
  // @btw / read-only ask must answer IMMEDIATELY — even while a task runs (that's the whole point
  // of @btw, like /btw in Claude Code). We NEVER defer with "mid-task" anymore.
  const busy = await sessionIsLive(sessionId);
  const isLaunched = loadTasks().some((t) => t.sessionId === sessionId && t.launchedBy);
  // The founder's OWN terminal session is the one case the office truly can't post into.
  if (busy && !isLaunched) {
    await postSys('🖥 This channel is your own terminal session — ask it directly in the terminal window where you started it.');
    return { ok: true, ask: true, deferred: true };
  }
  const cwd = await cwdForSession(sessionId);
  if (!cwd) { await postSys('⚠️ Couldn’t find this channel’s folder.'); return { ok: false, ask: true }; }
  // How we answer:
  //  • BUSY (a worker is genuinely running THIS cabin's session): answer in a SEPARATE, throwaway
  //    read-only session against the same folder, with recent channel history handed in for context.
  //    We must NOT --resume a session a live worker holds (that would fork/corrupt its transcript).
  //  • IDLE: --resume the real thread for full in-conversation context (or --session-id on first ask).
  const hasSession = !!(await transcriptPathFor(sessionId));
  let askResume = null, askSessionId = null, askPrompt;
  if (busy) {
    askSessionId = crypto.randomUUID();
    askPrompt = founderAskMessage(body, await askChannelContext(sessionId)) +
      '\n\n(Your teammates are mid-task in this channel right now — you\'re answering the founder\'s aside on the side, read-only, WITHOUT interrupting them. Answer from the conversation above and the folder; never claim to have changed anything.)';
  } else {
    if (hasSession) askResume = sessionId; else askSessionId = sessionId;
    askPrompt = prompt;
  }
  // Read-only sandbox: plan mode + empty MCP (can't write/run), and hard-block the sub-agent tool
  // so a chat can't spin up a "researcher" and blow past the timeout (the "Ravi → couldn't answer" bug).
  const chatModel = pickModel('chat');
  try {
    // Generous headroom (a thoughtful direct answer can still take a bit) + a big buffer so a
    // long reply never trips maxBuffer. No delegation means this stays well under the ceiling.
    const { text: stdout } = await engine.oneShot(askPrompt, { resume: askResume, sessionId: askSessionId, addDirs: [cwd], mcpInherit: mcpInheritDescriptor(), founderRead: true, model: chatModel, cwd, timeout: 240000, maxBuffer: 16 * 1024 * 1024 });
    await postReply(stdout);
    return { ok: true, ask: true };
  } catch (e) {
    console.warn('channelAsk failed for', sessionId, e && e.message);
    await postSys('⚠️ The team couldn’t answer just now — try again.');
    return { ok: false, ask: true };
  }
}

// The worker-dispatch half of channelSend, split out so channelSend can log the
// founder's message before this runs and log a failure if it throws. rawText carries
// the founder's plain words so a queued send keeps a clean title and isn't re-stored.
async function channelDispatch(sessionId, msg, answering, rawText, deferredFounderMsg) {
  void answering;
  // Live worker → hand it the message now (works whether it's busy or idle).
  const lw = livePool.get(sessionId);
  if (lw && lw.state !== 'exited') {
    // Starting now, not queuing → publish the founder's deferred message before the worker runs.
    if (deferredFounderMsg) { try { await channelStore.append(sessionId, deferredFounderMsg); broadcast('task', { sessionId }); } catch { /* */ } }
    lw.lastTurnKind = 'do'; // a dispatched follow-up is real work → its conclusion earns a box at the result hook
    if (!lw.send(msg)) throw new Error('your team isn’t reachable right now — try again in a moment');
    // Baseline the working folder for the follow-up turn (this is the MODIFY-IN-PLACE path: a live
    // worker gets "change X" and rewrites an existing deliverable). dir = the session's latest rec.
    let lwDir = ''; try { const dr = loadTasks().filter((x) => x.sessionId === sessionId).pop(); lwDir = (dr && dr.dir) || ''; } catch { /* */ }
    try { channelStore.beginTurn(sessionId, lwDir); } catch { /* */ } // reset explicit per-turn write set
    await withTasks((cur) => { const rs = cur.filter((x) => x.sessionId === sessionId); const r = rs[rs.length - 1]; if (r) { r.turnStartedAt = Date.now(); r.finishedAt = null; r.stoppedAt = null; } });
    return { ok: true, live: true };
  }
  // Detached but still running. A LAUNCHED cabin that's busy is fine — queue it and it
  // runs the moment it goes idle. But a live session the office DOESN'T own (the founder's
  // own terminal session) never goes idle for us to resume, so its queue can never drain:
  // queuing to it would strand the message forever behind a permanent "sending…" (the bug
  // the founder kept hitting). Refuse honestly instead — mirrors /api/task/add.
  if (await sessionIsLive(sessionId)) {
    const isLaunched = loadTasks().some((t) => t.sessionId === sessionId && t.launchedBy);
    if (!isLaunched) return { ok: false, terminal: true, error: '🖥 This channel is your own terminal session — the office can’t post into it. Reply in the terminal window where you started it.' };
    const item = await enqueueTask({ sessionId, task: msg, rawText, fromChannel: true, postOnStart: deferredFounderMsg || null }); dispatchQueues(); return { ok: true, queued: item, waiting: true };
  }
  // Starting now (idle/done → resume in place) → publish the founder's deferred message first.
  if (deferredFounderMsg) { try { await channelStore.append(sessionId, deferredFounderMsg); broadcast('task', { sessionId }); } catch { /* */ } }
  // Idle / done → resume the newest record in place with the message. If another send
  // won the resume race (relaunchRec/addTaskToSession throw a tagged resumeRace error),
  // fall back to queueing behind it rather than forking a second `--resume`.
  const recs = loadTasks().filter((r) => r.sessionId === sessionId);
  const rec = recs[recs.length - 1];
  try {
    if (rec) return await relaunchRec(rec.id, msg);
    return await addTaskToSession({ sessionId, task: msg, rawText, fromChannel: true });
  } catch (e) {
    if (e && e.resumeRace) { const item = await enqueueTask({ sessionId, task: msg, rawText, fromChannel: true }); dispatchQueues(); return { ok: true, queued: item, waiting: true }; }
    throw e;
  }
}

/* A read-only filesystem browser for the folder picker. Scoped to the user's
 * home tree by default; localhost + same-origin only. */
async function listDir(dir) {
  const target = dir && String(dir).trim() ? path.resolve(String(dir)) : HOME;
  let entries;
  try { entries = await fsp.readdir(target, { withFileTypes: true }); }
  catch (e) {
    // A folder we genuinely can't read (Windows ACL, or a system dir) → a FRIENDLY string,
    // not a raw EACCES/EPERM code. This must be rare: the default HOME listing works fine.
    if (e && (e.code === 'EACCES' || e.code === 'EPERM')) throw new Error('That folder is locked by Windows. Pick another folder to continue.');
    throw new Error('cannot open ' + target);
  }
  const dirs = [], files = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue; // hide dotfiles
    // Full path is built HERE (OS-aware path.join) and sent to the client, so the browser
    // never assembles paths itself — that POSIX-only client join was mangling C:\ paths on
    // Windows (every folder read as "no permission"). See app.js loadFs.
    const full = path.join(target, e.name);
    try {
      let isDir = e.isDirectory(), isFile = e.isFile();
      // Windows junctions / reparse points (e.g. "Application Data", the legacy "My Documents"
      // junction, OneDrive placeholders) surface as symlinks with an unknown target. Resolve
      // with stat so REAL folders still list; a stat that throws (EPERM/EACCES on a system
      // junction, ENOENT on a dangling link) → SKIP just that entry, never abort the listing.
      if (!isDir && !isFile && e.isSymbolicLink()) {
        const st = await fsp.stat(full); isDir = st.isDirectory(); isFile = st.isFile();
      }
      if (isDir) dirs.push({ name: e.name, path: full });
      else if (isFile) {
        let size = 0; try { size = (await fsp.stat(full)).size; } catch { /* */ }
        files.push({ name: e.name, size });
      }
    } catch { /* unreadable junction/reparse point — skip, keep listing everything else */ }
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  return { path: target, parent: path.dirname(target), home: HOME, atHome: target === HOME, dirs, files, counts: { dirs: dirs.length, files: files.length } };
}

// Create a single new folder INSIDE an existing parent, for the working-folder picker's
// "New folder" button. Name is validated to a single path segment (no slashes, no dot
// traversal) so it can never escape the parent the founder is browsing.
async function makeDir(parent, name) {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('folder name required');
  if (/[\/\\]/.test(cleanName) || cleanName === '.' || cleanName === '..') throw new Error('invalid folder name');
  const base = parent && String(parent).trim() ? path.resolve(String(parent)) : HOME;
  let baseStat; try { baseStat = await fsp.stat(base); } catch { throw new Error('cannot open ' + base); }
  if (!baseStat.isDirectory()) throw new Error('cannot open ' + base);
  const target = path.join(base, cleanName);
  if (path.dirname(target) !== base) throw new Error('invalid folder name'); // extra escape guard
  try { await fsp.mkdir(target, { recursive: false }); }
  catch (e) {
    if (e.code === 'EEXIST') throw new Error('a folder with that name already exists');
    if (e.code === 'EACCES' || e.code === 'EPERM') throw new Error('no permission to create a folder here');
    throw new Error('could not create folder');
  }
  return { ok: true, path: target };
}

/* Recursive folder-only search for the working-folder picker's "search everything"
 * box. Bounded BFS so it stays snappy even on big home dirs: caps dirs visited,
 * depth, and results returned. Folders only (files never match). */
const SEARCH_SKIP_NAMES = new Set(['node_modules', 'Library', '.git']);
// Folders that hint "this is where work lives" — nudged up in ranking so a match under a
// common work root beats one buried in an app-support or cache directory.
const WORK_ROOT_RE = /(^|\/)(learning|projects?|current_apps|code|dev|develop(?:ment)?|work|workspace|repos?|sites?|src|documents|desktop|github|git)(\/|$)/i;
// Find folders BY NAME across the machine — rooted at the user's HOME tree (where their
// folders live), NOT at wherever they're currently browsing. `base` (the current browse
// path) is accepted only as a LIGHT ranking boost, never as a scope limit — so a search
// from deep inside one project still finds folders anywhere else in HOME. Bounded BFS
// (visited/depth/matches caps) keeps it snappy; skips node_modules/.git/Library + dotdirs.
async function searchDirs(q, base) {
  const needle = String(q || '').trim().toLowerCase();
  const baseResolved = base && String(base).trim() ? path.resolve(String(base)) : null;
  if (needle.length < 2) return { q: needle, base: baseResolved || HOME, matches: [] };
  const MAX_VISIT = 6000, MAX_DEPTH = 8, MAX_MATCHES = 40;
  // Root the search at HOME always — the whole user tree, independent of the current browse
  // path. (We deliberately do NOT add /Volumes: on macOS its only entry is the boot-disk
  // symlink "Macintosh HD", which would re-traverse the entire filesystem + duplicate HOME
  // and surface system-dir noise. HOME is where the founder's folders live.)
  const queue = [{ dir: HOME, depth: 0 }];
  const seen = new Set();
  const matches = [];
  let visited = 0;
  while (queue.length && visited < MAX_VISIT) {
    const { dir, depth } = queue.shift();
    if (seen.has(dir)) continue; seen.add(dir);
    visited++;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name.startsWith('.')) continue;
      if (SEARCH_SKIP_NAMES.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.name.toLowerCase().includes(needle)) matches.push({ name: e.name, path: full });
      if (depth < MAX_DEPTH) queue.push({ dir: full, depth: depth + 1 });
    }
    if (matches.length >= MAX_MATCHES * 4) break; // enough raw hits to rank from
  }
  // Rank: prefix matches first → folders under a common work root → shallower paths (fewer
  // segments) → a light boost for matches under the current browse base → alpha.
  const basePrefix = baseResolved ? baseResolved + path.sep : null;
  const score = (m) => {
    const name = m.name.toLowerCase();
    m._prefix = name.startsWith(needle) ? 0 : 1;
    // WORK_ROOT_RE only knows '/'; normalize Windows '\' to '/' before testing so a match
    // under C:\Users\Name\Documents\... still gets the work-root ranking boost.
    m._work = WORK_ROOT_RE.test(m.path.replace(/\\/g, '/')) ? 0 : 1;
    m._depth = m.path.split(path.sep).filter(Boolean).length;
    m._base = (basePrefix && (m.path === baseResolved || m.path.startsWith(basePrefix))) ? 0 : 1;
    return m;
  };
  matches.forEach(score);
  matches.sort((a, b) =>
    (a._prefix - b._prefix) ||
    (a._work - b._work) ||
    (a._depth - b._depth) ||
    (a._base - b._base) ||
    a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  return { q: needle, base: baseResolved || HOME, matches: matches.slice(0, MAX_MATCHES).map((m) => ({ name: m.name, path: m.path })) };
}

/* Update a launched cubicle's brainpower / effort / autonomy — the "worker
 * controls". These are flag-based, so they take effect on the worker's NEXT run
 * (a new task or a restart), which the UI states plainly. */
async function setTaskSettings(taskId, { effort, model, permissionMode, needsApproval, mode }) {
  if (model != null && model !== '' && !MODEL_RE.test(model)) throw new Error('invalid model id');
  if (effort != null && effort !== '' && !EFFORTS.includes(effort)) throw new Error('invalid effort');
  if (permissionMode != null && permissionMode !== '' && !PERMISSION_MODES.includes(permissionMode)) throw new Error('invalid permission mode');
  // needsApproval is the REVIEW gate ONLY — orthogonal to permissionMode. The mid-run pill
  // flips it ("Check with me" ⇄ "Just handle it") while tool access stays bypassPermissions.
  if (needsApproval !== undefined && typeof needsApproval !== 'boolean') throw new Error('invalid needsApproval');
  // `mode` is the collaboration WORK STYLE (workwithme = hand back each turn, justdoit =
  // run to completion). The channel pill flips this alongside needsApproval; persisting it
  // to rec.mode is what makes a mid-run switch to "Just handle it" actually stop the routine
  // @@HANDBACK@@ gate — relaunchRec reads rec.mode live on the next turn.
  if (mode !== undefined && mode !== 'workwithme' && mode !== 'justdoit') throw new Error('invalid mode');
  return withTasks((tasks) => {
    const rec = tasks.find((t) => t.id === taskId);
    if (!rec) throw new Error('task not found');
    if (effort !== undefined) rec.effort = effort || null;
    if (model !== undefined) rec.model = model || null;
    if (permissionMode !== undefined && permissionMode) rec.permissionMode = permissionMode;
    if (needsApproval !== undefined) rec.needsApproval = needsApproval;
    if (mode !== undefined) rec.mode = mode;
    return { ok: true, effort: rec.effort, model: rec.model, permissionMode: rec.permissionMode, needsApproval: rec.needsApproval, mode: rec.mode };
  });
}

/* Set / change a cubicle's overarching goal (the /goal equivalent). Stores it and
 * tells the running session to realign to it (queues if busy, runs when free). */
async function setTaskGoal(taskId, goal) {
  const g = String(goal || '').trim();
  if (!g) throw new Error('goal is required');
  const rec = loadTasks().find((t) => t.id === taskId);
  if (!rec) throw new Error('task not found');
  await withTasks((tasks) => { const r = tasks.find((t) => t.id === taskId); if (r) r.goal = g.slice(0, 600); });
  enqueueTask({ sessionId: rec.sessionId, task:
    '🎯 New overarching GOAL for this cubicle — from now on keep everything aligned to it and weigh every decision against it:\n"' + g.slice(0, 600) + '"\n\nAcknowledge in one line, then continue.' });
  dispatchQueues();
  return { ok: true, goal: g.slice(0, 600) };
}

/* "Take this to your phone" — start a Remote Control server bound to this
 * cubicle's session so the founder can steer it from claude.ai/code or the
 * Claude mobile app. Returns the claude.ai/code URL. */
async function startRemote(taskId) {
  // WP-17: remote control is a Claude-only capability. On other engines, refuse honestly
  // (the caller / auto-start at launch checks res.ok; the API returns 409 shape below).
  if (!engine.capabilities.remoteControl) return { ok: false, reason: 'engine-unsupported', error: 'Available with the Claude Code engine only.' };
  const rec = loadTasks().find((t) => t.id === taskId);
  if (!rec) throw new Error('task not found');
  if (rec.remotePid) { try { process.kill(rec.remotePid, 0); return { ok: true, url: rec.remoteUrl, already: true }; } catch { /* dead, restart */ } }
  // Remote Control hands the cubicle's FOLDER to the phone (claude.ai/code registers a
  // fresh session in that dir); it can't attach a local -p session id, which isn't
  // server-registered. Same working directory, so the same project/files.
  const dir = rec.dir || HOME;
  const label = (loadNames()[rec.sessionId] || rec.title || 'Founders Office').slice(0, 40);
  // The engine owns the remote-control spawn + the session-URL scan (Claude-only
  // capability; kept working on Claude in Phase 1, capability-gated in Phase 2).
  const res = await engine.remoteControlStart({ cwd: dir, permissionMode: rec.permissionMode || 'plan', name: label });
  if (!res.url) {
    if (res.error === 'trust') return { ok: false, error: 'This folder needs to be trusted once — open it in Claude on this machine first.' };
    if (res.error === 'spawn') return { ok: false, error: 'Could not start remote control.' };
    return { ok: false, error: 'Remote control didn’t connect (are you signed in to your account?).' };
  }
  await withTasks((tasks) => { const r = tasks.find((t) => t.id === taskId); if (r) { r.remotePid = res.pid; r.remoteUrl = res.url; } });
  return { ok: true, url: res.url };
}

async function stopRemote(taskId) {
  const rec = loadTasks().find((t) => t.id === taskId);
  if (!rec) throw new Error('task not found');
  if (rec.remotePid) { try { process.kill(rec.remotePid, 'SIGTERM'); } catch { /* gone */ } }
  await withTasks((tasks) => { const r = tasks.find((t) => t.id === taskId); if (r) { r.remotePid = null; r.remoteUrl = null; } });
  return { ok: true };
}

/* Restart a cubicle: stop the current run and launch a fresh one with the same
 * task, directory, team, model, effort and settings. */
async function restartTask(taskId) {
  const rec = loadTasks().find((t) => t.id === taskId);
  if (!rec) throw new Error('task not found');
  if (rec.sessionId) retireLive(rec.sessionId);
  if (rec.pid) { try { process.kill(-rec.pid, 'SIGTERM'); } catch { try { process.kill(rec.pid, 'SIGTERM'); } catch { /* gone */ } } }
  const keepName = loadNames()[rec.sessionId] || rec.title;
  const fresh = await launchTask({
    task: rec.task, dir: rec.dir, permissionMode: rec.permissionMode, model: rec.model, effort: rec.effort,
    name: keepName, needsApproval: rec.needsApproval, contextFiles: rec.contextFiles,
    live: rec.live, remote: !!(rec.remotePid || rec.remoteOn),
  });
  await withTasks((tasks) => { const i = tasks.findIndex((t) => t.id === taskId); if (i >= 0) tasks.splice(i, 1); });
  return fresh;
}

/* Close a cubicle: stop its process and remove it from the office. */
// Shut down a live cabin's stream-json worker (it's server-owned, not detached).
function retireLive(sessionId) {
  const lw = livePool.get(sessionId);
  if (lw) { try { lw.kill(); } catch { /* */ } livePool.delete(sessionId); }
}

// Close a cabin. DEFAULT = archive: the cabin leaves the floor but its whole history
// (channel jsonl + files + result) stays on disk and reachable under "Archive", so the
// founder's work never becomes unreachable (north star: it "never disappears"). mode
// 'delete' is the hard, confirmed removal available from the archive view.
// Either way we sweep EVERY record for the session (a cabin accumulates one per resume,
// so splicing/marking a single record left a zombie standing on a sibling record), stop
// each process, and purge queued work so nothing re-resumes it.
// Files any STILL-LIVE channel recorded (union), excluding one session. Guards the file
// sweep: a path another running cabin wrote is never scratched when this cabin closes.
function liveWrittenPathsExcept(exceptSid) {
  const set = new Set();
  const sids = new Set();
  for (const k of livePool.keys()) if (k && k !== exceptSid) sids.add(k);
  for (const t of loadTasks()) { if (t.sessionId && t.sessionId !== exceptSid && !t.archived) sids.add(t.sessionId); }
  for (const s of sids) { try { for (const p of channelStore.filesFor(s)) set.add(p); } catch { /* */ } }
  return set;
}
async function closeTask(taskId, mode) {
  const rec = loadTasks().find((t) => t.id === taskId);
  if (!rec) throw new Error('task not found');
  const sid = rec.sessionId;
  if (sid) retireLive(sid);
  const recs = sid ? loadTasks().filter((t) => t.sessionId === sid) : [rec];
  for (const r of recs) {
    if (r.pid) { try { process.kill(-r.pid, 'SIGTERM'); } catch { try { process.kill(r.pid, 'SIGTERM'); } catch { /* gone */ } } }
  }
  // Tidy the work folder: keep deliverables, sweep this cabin's SCRATCH files to a 7-day
  // grace trash (archive) or hard-remove them (delete). Runs BEFORE any channelStore.remove
  // so the file registry is still readable. Guarded — a cleanup hiccup never blocks the close.
  if (sid) {
    try {
      const trashRoot = path.join(DEFAULT_WORK_DIR, '.trash');
      const live = liveWrittenPathsExcept(sid);
      await channelStore.sweepChannelFiles(sid, { mode: mode === 'delete' ? 'delete' : 'archive', workRoot: DEFAULT_WORK_DIR, trashRoot, liveWrittenPaths: live });
      channelStore.gcTrash(trashRoot, 30 * 24 * 60 * 60 * 1000).catch(() => {});
    } catch { /* */ }
  }
  if (mode === 'delete') {
    await withTasks((tasks) => { for (let i = tasks.length - 1; i >= 0; i--) if (sid ? tasks[i].sessionId === sid : tasks[i].id === taskId) tasks.splice(i, 1); });
    // Hard delete also removes the durable channel log + file registry (+ activity stream).
    if (sid) { try { await channelStore.remove(sid); } catch { /* */ } try { await activityStore.remove(sid); } catch { /* */ } }
  } else {
    const at = Date.now();
    await withTasks((tasks) => { for (const t of tasks) if (sid ? t.sessionId === sid : t.id === taskId) { t.archived = at; if (!t.finishedAt) t.finishedAt = at; } });
  }
  if (sid) { try { await withQueue((q) => { delete q[sid]; saveJSON(QUEUE_FILE, q); return null; }); } catch { /* */ } }
  if (sid) { try { tailer.untrack(sid); } catch { /* */ } }
  broadcast('task', { taskId, sessionId: sid });
  return { ok: true };
}
// Bring an archived cabin back onto the floor (its channel + history continue).
async function rehireTask(taskId) {
  const rec = loadTasks().find((t) => t.id === taskId);
  if (!rec) throw new Error('task not found');
  const sid = rec.sessionId;
  await withTasks((tasks) => { for (const t of tasks) if (t.sessionId === sid) delete t.archived; });
  if (sid) { try { tailer.track(sid); } catch { /* */ } }
  broadcast('task', { taskId, sessionId: sid });
  return { ok: true };
}
// The archived cabins, one entry per session (newest record), for the Archive rail.
function listArchived() {
  const bySession = new Map();
  for (const t of loadTasks()) { if (!t.archived || t.launchedBy !== 'fleetview' || t.infra) continue; const prev = bySession.get(t.sessionId); if (!prev || (t.archived || 0) >= (prev.archived || 0)) bySession.set(t.sessionId, t); }
  const names = loadNames();
  return [...bySession.values()].map((t) => ({ sessionId: t.sessionId, taskId: t.id, name: names[t.sessionId] || deriveTitle(t.task) || 'Channel', task: t.task, archivedAt: t.archived, finishedAt: t.finishedAt || t.archived }))
    .sort((a, b) => (b.archivedAt || 0) - (a.archivedAt || 0));
}
// Permanently drop archived channels. olderThanMs=null → all of them (the "Clear all"
// action); a number → only those archived longer ago than that (the auto-purge). Each
// hard-delete reuses closeTask('delete') so the channel log + scratch files go too.
async function purgeArchived(olderThanMs) {
  const now = Date.now();
  const victims = listArchived().filter((a) => olderThanMs == null || (now - (a.archivedAt || 0)) > olderThanMs);
  for (const v of victims) { try { await closeTask(v.taskId, 'delete'); } catch { /* keep going */ } }
  return victims.length;
}

function defaultTaskPrompt(task, specialists, roster) {
  return [
    'You are the lead of a small team working out of a virtual office. Your task:',
    '', task, '',
    `Assemble your team and delegate: use the Agent tool to bring in your specialists (${specialists}) for the parts that fit their expertise, then integrate their work into a finished result. Suggested staffing: ${roster}. Work autonomously through to completion.`,
  ].join('\n');
}
// Low-risk pre-dispatch nudge: when the task CLEARLY implies a large web/list job (a spreadsheet
// or CSV attachment, or the text itself carries many URLs / big-list language), append ONE line
// that points the lead at the "MANY SOURCES / A LARGE LIST" guidance already in the prompt. It
// only reinforces existing guidance, so a false positive is harmless; a normal small task with no
// such signal gets nothing extra. Returns '' when no strong signal is present.
function manySourcesHint(task, ctxList) {
  const t = String(task || '');
  const urlCount = (t.match(/https?:\/\/\S+/gi) || []).length;
  const hasSheet = Array.isArray(ctxList) && ctxList.some((p) => /\.(xlsx?|csv|tsv)$/i.test(String(p || '')));
  // Big-list language paired with web/source intent (so "summarize this one sheet" doesn't trip it).
  const listLang = /\b(list|spreadsheet|excel|csv|sheet|each (?:of the )?(?:url|link|site|page|row|company|domain)s?|all (?:the )?(?:url|link|site|page|row)s?|every (?:url|link|site|page|row)|\d{2,}\s+(?:url|link|site|page|row|compan|domain))/i.test(t);
  const webIntent = /\b(url|link|site|website|web ?page|scrape|crawl|fetch|visit|study|research|enrich|look up|browse)\b/i.test(t);
  const strong = urlCount >= 10 || (hasSheet && webIntent) || (listLang && webIntent);
  if (!strong) return '';
  return '\n\nNOTE: this task looks like it may involve many web sources or a large list. If it does, follow the ' +
    '"MANY SOURCES / A LARGE LIST" guidance above — process the items in rounds of ~10–15, hand rounds to sub-agents, and ' +
    'checkpoint findings to disk between rounds. Do NOT pull every page into one context in a single turn — that overflows ' +
    'the model and gets the work cut off.';
}

let TASK_PROMPT = founderTaskPrompt; // founder-framed lead prompt (see founders.js)

// Work-With-Me acceptance: the founder marks a handed-back task done. The worker never
// self-declares done in this mode, so this is how a collaborate task finishes. We just
// stamp founderDone (assembleCubicle then reports 'done' and stops surfacing the handback
// as "your turn"); the desk stays resumable so the founder can still reopen it.
// WP0.5: emit exactly ONE task_end per sid across every close path (markDone / stop /
// thumbs / implicit-48h). Dedupes by scanning events. followups is read from the durable
// task record (WP0.2), falling back to the hot cache.
async function emitTaskEndOnce(sessionId, outcome, extra) {
  if (!sessionId) return false;
  try {
    if (await learnlog.taskEndExists(sessionId)) return false;
    const rec = loadTasks().filter((t) => t.sessionId === sessionId).slice(-1)[0] || {};
    const followups = (typeof rec.followups === 'number') ? rec.followups : (followupCounts.get(sessionId) || 0);
    learnlog.emit('task_end', sessionId, Object.assign({ turns: 0, followups, outcome }, extra || {}));
    return true;
  } catch { return false; }
}
async function markDoneTask(id) {
  const rec = await withTasks((tasks) => {
    const r = tasks.find((t) => t.id === id);
    if (!r) throw new Error('task not found');
    const at = Date.now();
    for (const t of tasks) if (r.sessionId ? t.sessionId === r.sessionId : t.id === id) { t.founderDone = at; if (!t.finishedAt) t.finishedAt = at; }
    return r;
  });
  broadcast('task', { taskId: id, sessionId: rec.sessionId });
  // Self-learning: task closed by the founder → approved outcome (dedupe-once).
  await emitTaskEndOnce(rec.sessionId, 'approved');
  return { ok: true };
}
async function stopTask(id) {
  const rec = await withTasks((tasks) => {
    const r = tasks.find((t) => t.id === id);
    if (!r) throw new Error('task not found');
    if (r.sessionId) retireLive(r.sessionId);
    if (r.pid) {
      // detached => the child leads its own process group; kill the whole group.
      try { process.kill(-r.pid, 'SIGTERM'); } catch { try { process.kill(r.pid, 'SIGTERM'); } catch { /* gone */ } }
      const pid = r.pid;
      setTimeout(async () => {
        if (await sessionAlive(pid)) { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } }
      }, 5000);
    }
    r.stoppedAt = Date.now();
    // A founder Stop is terminal + clean — wipe any resumable-review cruft so a stale
    // interrupted/needsRestart flag can't re-fire a phantom banner or resume the killed session.
    // ALSO clear the open-yield + background-watch markers: the supervisor keys its open-yield
    // and held re-pump off these, so a leftover marker would let the watchdog resurrect the very
    // task the founder just stopped. Stop must leave NOTHING for an auto-resume to act on.
    r.interrupted = false; r.needsRestart = false; r.deadSince = null;
    r.openYield = false; r.openYieldAt = null; r.watchSince = null;
    broadcast('task', { taskId: id, sessionId: r.sessionId });
    return r;
  });
  // One quiet, buttonless system line: feedback that it stopped + the channel stays reusable.
  if (rec && rec.sessionId) {
    // Drop anything the founder had LINED UP behind the now-stopped work. Without this a queued
    // item would auto-start (dispatchQueues) the instant the session reads idle — the founder
    // stopped the team, they did not ask the next thing to launch itself.
    try { await dequeueTask(rec.sessionId); } catch { /* queue clear is best-effort */ }
    try {
      await channelStore.append(rec.sessionId, { kind: 'system', from: 'system', taskId: rec.id, text: '■ You stopped this — the team wound down. Type anything below to start something new here, no need to close the channel.' });
    } catch { /* never throw on feedback line */ }
    // WP0.5: a founder Stop is an abandoned outcome (dedupe-once).
    await emitTaskEndOnce(rec.sessionId, 'abandoned');
  }
  return rec;
}
function dismissTask(id) {
  return withTasks((tasks) => {
    const i = tasks.findIndex((t) => t.id === id);
    const sid = i >= 0 ? tasks[i].sessionId : null;
    if (i >= 0) tasks.splice(i, 1);
    broadcast('task', { taskId: id, sessionId: sid });
    return { ok: true };
  });
}

/* Find the working directory for an existing session (registry → sessions file
 * → transcript head), so we can resume it in the right place. */
async function cwdForSession(sessionId) {
  for (const t of loadTasks()) if (t.sessionId === sessionId && t.dir) return t.dir;
  try {
    for (const f of await fsp.readdir(SESSIONS_DIR)) {
      if (!f.endsWith('.json')) continue;
      try { const s = JSON.parse(await fsp.readFile(path.join(SESSIONS_DIR, f), 'utf8')); if (s.sessionId === sessionId && s.cwd) return s.cwd; } catch { /* skip */ }
    }
  } catch { /* no sessions dir */ }
  const tPath = await transcriptPathFor(sessionId);
  if (tPath) {
    try {
      const fd = await fsp.open(tPath, 'r'); const buf = Buffer.alloc(32768);
      const { bytesRead } = await fd.read(buf, 0, 32768, 0); await fd.close();
      const line = buf.toString('utf8', 0, bytesRead).split('\n').find((l) => l.includes('"cwd"'));
      if (line) { const o = JSON.parse(line); if (o.cwd) return o.cwd; }
    } catch { /* unreadable */ }
  }
  return null;
}

/* Talk to a LIVE cabin over its stream-json channel — even while it works. The
 * message is delivered to the running worker and answered at the next turn
 * boundary (non-disruptive; never restarts anything). If idle, that's the next
 * reply; if busy, we skip the in-flight result and take the one after it. */
function liveChat(lw, message) {
  return new Promise((resolve) => {
    const wasBusy = lw.state === 'busy';
    const target = lw.turns + (wasBusy ? 2 : 1); // busy: pass the current work's result, take the chat's
    const prompt = 'The founder is chatting with you — a quick side question. Answer in plain, non-technical language, ' +
      'concise and direct. Do NOT start new work or change files unless they clearly ask you to:\n\n' + String(message).trim();
    let done = false;
    const finish = (payload) => { if (done) return; done = true; off(); resolve(payload); };
    const off = lw.onEvent((o) => {
      if (o.type === 'result' && lw.turns >= target) finish({ ok: true, answer: (lw.lastText || '').trim() || '(no reply)', live: true });
      else if (o.type === 'exit') finish({ ok: false, error: 'Your team stopped before it could answer.' });
    });
    lw.lastTurnKind = 'ask'; // a read-only @btw aside — its reply stays a "just chatting" bubble, NEVER a box
    if (!lw.send(prompt)) return finish({ ok: false, error: 'Your team isn’t reachable right now.' });
    // Busy cabins answer at their next natural break — give them longer.
    setTimeout(() => finish({ ok: true, answer: (lw.lastText || '').trim(), live: true, deferred: wasBusy }), wasBusy ? 150000 : 90000);
  });
}

/* Chat = a side-question to a cubicle, NOT a task. It must NEVER go through the
 * task queue (that disrupts the running work — the original bug).
 *  - LIVE cabin (the "Live chat" switch) → talk to it over the stream-json channel,
 *    even while it works (liveChat).
 *  - Idle office cabin  → resume it read-only and answer inline.
 *  - Busy cabin (or the founder's own terminal) → can't interrupt from outside;
 *    honestly defer (`/btw` is TUI-only with no external hook). */
async function askCubicle(sessionId, { message, effort, model } = {}) {
  if (!sessionId) throw new Error('sessionId required');
  if (!message || !String(message).trim()) throw new Error('message is required');
  const lw = livePool.get(sessionId);
  if (lw && lw.state !== 'exited') return liveChat(lw, message);
  if (await sessionIsLive(sessionId)) {
    const isLaunched = loadTasks().some((t) => t.sessionId === sessionId && t.launchedBy);
    return { ok: false, busy: true, terminal: !isLaunched };
  }
  const cwd = await cwdForSession(sessionId);
  if (!cwd) return { ok: false, error: 'Could not find this channel’s folder.' };
  const eff = EFFORTS.includes(effort) ? effort : null;
  const prompt = 'The founder is chatting with you — a quick side question. Answer in plain, non-technical language, ' +
    'concise and direct. Do NOT start new work or change any files unless they clearly ask you to:\n\n' + String(message).trim();
  const chatModel = (model && MODEL_RE.test(model)) ? model : pickModel('chat'); // side questions are internal chat, not a task → always Sonnet, never the desk's Quick/Balanced/Deep/Ultra setting
  try {
    const { text: stdout } = await engine.oneShot(prompt, { resume: sessionId, addDirs: [cwd], mcpInherit: mcpInheritDescriptor(), founderRead: true, model: chatModel, effort: eff || undefined, cwd, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    return { ok: true, answer: String(stdout || '').trim() || '(no reply)' };
  } catch (e) {
    return { ok: false, error: 'Your team couldn’t answer just now — try again.' };
  }
}

/* Is any LIVE process holding this session (a terminal session, or a running
 * launched task)? Resuming such a session would fork a second process onto the
 * same transcript — the bug we must prevent. */
// Does this session have a live OS process right now? (No resuming-claim check — the
// resume path itself uses this so it can spawn without seeing its own claim.)
async function sessionHasLivePid(sessionId) {
  // A record with NO pid is NOT a live process (chat-first cabins carry pid:null by design);
  // sessionAlive(null) returns true for its OTHER callers, so a null pid here would falsely mark
  // the cabin busy → the "⏳ the team is mid-task" bug. Also skip records already FINISHED/STOPPED:
  // a completed task's process can linger (a zombie/orphaned pid), and counting it kept a channel
  // "busy" forever — parking new messages in the tray and blocking @btw even though nothing runs.
  for (const t of loadTasks()) if (t.sessionId === sessionId && !t.finishedAt && !t.stoppedAt && t.pid && await sessionAlive(t.pid)) return true;
  // A founder-stopped session's process can linger through the SIGTERM→SIGKILL window; the session
  // file still carries that dying pid. Mirror the tasks-loop !stoppedAt exclusion for the file scan
  // so a stopping session is never read as "live" — otherwise the next message is parked in the
  // queue (and @btw blocked) behind a process that is on its way out. If any task record for this
  // session is stopped-and-not-finished, treat the file-scan pid as stale, not live.
  const sessionStopped = loadTasks().some((t) => t.sessionId === sessionId && t.stoppedAt && !t.finishedAt);
  try {
    for (const f of await fsp.readdir(SESSIONS_DIR)) {
      if (!f.endsWith('.json')) continue;
      try { const s = JSON.parse(await fsp.readFile(path.join(SESSIONS_DIR, f), 'utf8')); if (s.sessionId === sessionId && !sessionStopped && s.pid && await sessionAlive(s.pid)) return true; } catch { /* skip */ }
    }
  } catch { /* no sessions dir */ }
  return false;
}
// Live for dispatch purposes: a claimed-mid-resume session counts as live so a
// concurrent send queues instead of forking a second `--resume` (see `resuming`).
async function sessionIsLive(sessionId) {
  if (resuming.has(sessionId)) return true;
  return sessionHasLivePid(sessionId);
}

/* Add a new task to an EXISTING, DORMANT cubicle by resuming its session. The
 * new work appends to the same transcript, so it shows up in the same cubicle.
 * Refuses to resume a session that still has a live process (see sessionIsLive). */
async function addTaskToSession({ sessionId, task, permissionMode, model, effort, chat, rawText, fromChannel }) {
  if (!sessionId) throw new Error('sessionId required');
  if (!task || !String(task).trim()) throw new Error('task is required');
  if (model && !MODEL_RE.test(model)) throw new Error('invalid model id');
  // Claim the resume slot synchronously (no await between the check and the add) so two
  // near-simultaneous resumes of one session can't both get past the liveness guard and
  // fork the transcript. Released in the finally below once the new pid is persisted.
  if (resuming.has(sessionId)) { const e = new Error('This channel is already on it — try again in a moment.'); e.resumeRace = true; throw e; }
  resuming.add(sessionId);
  try {
  if (await sessionHasLivePid(sessionId)) {
    const e = new Error('This channel is already busy with a live session — to avoid a conflict, start a New one instead.');
    e.resumeRace = true; throw e;
  }
  const cwd = await cwdForSession(sessionId);
  if (!cwd) throw new Error('could not locate this session’s directory');
  let st; try { st = fs.statSync(cwd); } catch { throw new Error('directory not found: ' + cwd); }
  if (!st.isDirectory()) throw new Error('not a directory: ' + cwd);
  const mode = PERMISSION_MODES.includes(permissionMode) ? permissionMode : DEFAULT_MODE;
  const eff = EFFORTS.includes(effort) ? effort : null;

  const prompt = chat
    ? `A message from the founder — reply in plain, non-technical language. This is a chat, not necessarily a new task; answer the question or note, and only do work if they clearly asked for it:\n\n${String(task).trim()}`
    : `A new task has come in for this cubicle. Pick it up and see it through:\n\n${String(task).trim()}\n\nWork it to completion, reusing this session's context and team.`;
  // Refresh <cwd>/.claude/agents/*.md before resuming, exactly like relaunchRec:
  // role edits or a folder missing the agents dir would otherwise resume with a
  // stale/empty team. Rebuild from this cabin's most recent team (+ reviewer) over
  // ROLE_REGISTRY: full playbook for the team, a short job line for everyone else.
  const rTeam = new Set([...((loadTasks().filter((t) => t.sessionId === sessionId).slice(-1)[0] || {}).team || []).map((t) => t.roleKey), 'reviewer']);
  // Same builder as launch so agent files stay byte-identical across turns (carry + cache).
  const rAgents = buildRoleAgents(rTeam, task);
  writeAgentDefs(cwd, rAgents);
  const addDirs = [cwd];
  try { if (fs.statSync(REFERENCES_DIR).isDirectory()) addDirs.push(REFERENCES_DIR); } catch { /* none */ }
  const child = engine.spawnTaskProcess({ cwd, prompt, resume: sessionId, sessionRef: sessionId, permissionMode: mode, addDirs, model: model || undefined, effort: eff || undefined, stdio: 'ignore' });
  child.on('error', (e) => console.error('resume child error:', e.message));
  if (!child.pid) throw new Error('Couldn’t start your team — the Claude Code app it runs on isn’t installed on this computer yet. Install Claude Code, then reopen.');
  child.unref();

  // Resume keeps the cabin's identity: inherit team and goal from the cabin's most
  // recent record so a resumed worker still shows its staff and stays aligned to its
  // goal (was: dropped to null).
  const base = loadTasks().filter((t) => t.sessionId === sessionId).slice(-1)[0] || {};
  // The founder's plain words for the title (a channel send wraps them in plumbing).
  const titleText = rawText || task;
  const rec = {
    id: 'task_' + crypto.randomUUID().slice(0, 8), sessionId, title: chat ? '💬 ' + deriveTitle(titleText) : deriveTitle(titleText), task: String(task).trim(),
    dir: cwd, permissionMode: mode, model: model || base.model || null, effort: eff, team: base.team || null,
    goal: base.goal || null,
    pid: child.pid, startedAt: Date.now(), turnStartedAt: Date.now(), launchedBy: 'fleetview', resumed: true, chat: !!chat,
  };
  try { channelStore.beginTurn(sessionId, cwd); } catch { /* */ } // reset explicit per-turn write set (resume as new rec)
  await withTasks((tasks) => { tasks.push(rec); });
  broadcast('task', { taskId: rec.id, sessionId });
  // New work on an existing cabin shows in its channel as a founder message. But a
  // channel send already stored the founder's RAW words (single writer for founder
  // messages) — re-appending the wrapped plumbing text here is what duplicated the
  // message. Only append for the direct "Add work" path (fromChannel is false there).
  if (!fromChannel) { try { await channelStore.append(sessionId, { kind: 'chat', from: 'founder', taskId: rec.id, text: String(task).trim() }); } catch { /* */ } }
  try { tailer.track(sessionId); } catch { /* */ }
  return rec;
  } finally { resuming.delete(sessionId); }
}

/* ----------------------------------------------------------------------------
 * Assemble one cubicle (shared by interactive sessions and launched tasks).
 * ------------------------------------------------------------------------- */
async function assembleCubicle(src) {
  // src: { sessionId, pid, cwd, name?, status, isLaunched, taskId?, permissionMode?, team?, sessionName?, startedAt? }
  const tPath = await transcriptPathFor(src.sessionId);
  const projectDir = tPath ? path.dirname(tPath) : null;
  const [parsed, todos, wfAgents] = await Promise.all([
    tPath ? parseTranscript(tPath) : Promise.resolve(null),
    readTodos(src.sessionId),
    projectDir ? readWorkflowAgents(projectDir, src.sessionId) : Promise.resolve([]),
  ]);

  const taken = new Set();
  const people = [];
  const busy = src.status === 'busy';
  const dead = src.status === 'done'; // a stopped/finished launched task: nobody is actually working

  // Lead = the Founder seat. Identity from the merged roster (friendly name "Alex" or a
  // user rename; real title), NOT an auto pickName/generic label.
  const leadPersona = personaForKey('lead');
  const leadName = leadPersona.name || pickName('lead:' + src.sessionId, taken);
  taken.add(leadName);
  const leadDetail = src.isLaunched
    ? (src.task || firstMeaningfulLine(parsed && parsed.lastPrompt) || 'Leading the task')
    : (firstMeaningfulLine(parsed && parsed.lastPrompt) || (busy ? 'Working on the current request' : 'Awaiting the next instruction'));
  people.push({
    id: 'lead:' + src.sessionId, name: leadName, role: leadPersona.role || 'Founder',
    cat: leadPersona.cat || 'lead', subagentType: 'lead', icon: leadPersona.icon || '🧭', initials: initialsFor(leadName),
    task: busy ? 'Running the team' : (src.status === 'waiting' ? 'Waiting for you' : 'Idle'),
    detail: leadDetail, state: busy ? 'active' : 'idle', isLead: true, kind: 'lead',
  });

  // Direct Agent sub-agents (from the main transcript).
  const direct = (parsed && parsed.agents) || [];
  const dActive = direct.filter((a) => !a.done);
  const dDone = direct.filter((a) => a.done).slice(-MAX_DONE_PER_CUBICLE);
  for (const a of dActive.concat(dDone)) {
    const p = personaForKey(a.subagentType);
    const name = p.name || pickName('agent:' + a.id, taken);
    taken.add(name);
    people.push({
      id: a.id, name, role: p.role, cat: p.cat, subagentType: a.subagentType || '',
      icon: p.icon || roleIcon(a.subagentType), initials: initialsFor(name), task: a.description || p.role,
      detail: firstMeaningfulLine(a.prompt) || a.description || 'Working…',
      state: a.done ? 'done' : (dead ? 'idle' : 'active'), isLead: false, kind: 'direct',
    });
  }

  // Background workflow sub-agents (live, dynamic).
  const wfActive = wfAgents.filter((a) => !a.isDone);
  const wfDone = wfAgents.filter((a) => a.isDone).slice(-MAX_DONE_PER_CUBICLE);
  for (const a of wfActive.concat(wfDone)) {
    const p = personaForKey(a.roleKey);
    const name = p.name || pickName('wf:' + a.agentId, taken);
    taken.add(name);
    people.push({
      id: 'wf:' + a.agentId, name, role: p.role, cat: p.cat, subagentType: a.roleKey,
      icon: p.icon || roleIcon(a.roleKey), initials: initialsFor(name), task: firstMeaningfulLine(a.activity, 46) || p.role,
      detail: a.activity || a.task || 'Working…', state: a.isDone ? 'done' : (dead ? 'idle' : 'active'),
      isLead: false, kind: 'background',
    });
  }

  const running = people.filter((p) => !p.isLead && p.state === 'active').length;

  // Action-based cubicle name: "Building Founders Office", "Reviewing CVRD".
  const rawTitle = src.isLaunched ? src.title : (parsed && parsed.title);
  const displayName = actionName(rawTitle, src.cwd, src.isLaunched);
  // NOTE: a founder-set custom name (names.json) is applied later in collectOfficeUncached
  // (loadNames → c.name), so it overrides displayName for every cubicle in one place.

  const model = src.model || (parsed && parsed.lastModel) || null;
  // A founder Stop is TERMINAL + CLEAN: never re-derive a pending ask/blocked/review/noProof
  // from the leftover transcript (the last assistant msg may be a draft-handback/question that
  // would otherwise resurface a phantom "review this / approve & send" banner and, on click,
  // resurrect the killed session via relaunchRec). Stopped → quiet done, still resumable.
  const founderStopped = !!src.stoppedAt;
  // Proactive states, read from the last thing the cabin said (only when it has stopped):
  let ask = src.isLaunched && !busy && !founderStopped ? extractAsk(parsed && parsed.lastAssistant) : null;
  let blocked = src.isLaunched && !busy && !founderStopped ? extractBlocked(parsed && parsed.lastAssistant) : null;
  // Fix (banner/needs-you won't clear): drop an ask/blocker the founder has ALREADY
  // answered so it isn't re-derived from the same unchanged last message every poll. A
  // NEW (different-text) question has a different key → it survives and still surfaces.
  const answeredKey = answeredAsks.get(src.sessionId) || null;
  if (answeredKey) {
    if (blocked && askKey(blocked.need) === answeredKey) blocked = null;
    if (ask && askKey(ask.question) === answeredKey) ask = null;
  }
  // Work-With-Me: did this stopped turn hand back to the founder? (calm "your turn", not a blocker)
  const isWorkWithMe = (src.taskMode || 'justdoit') === 'workwithme';
  const founderDone = !!src.founderDone; // founder pressed "Mark done" — the ONLY way a Work-With-Me task finishes
  const handedBack = isWorkWithMe && !founderDone && src.isLaunched && !busy && hasHandback(parsed && parsed.lastAssistant);
  // One clear headline state. Priority (when stopped): blocked > needs-you (ask) > delivered.
  let status = src.status || 'idle';
  let noProof = false;
  if (founderDone) status = 'done';
  else if (!busy && !founderStopped) {
    if (blocked) status = 'blocked';
    else if (ask && status === 'done') status = 'waiting';
    // Work-With-Me handback: worker delivered one unit and is waiting on the founder. This is
    // needs-you (your turn) WITHOUT an ask/blocked object, so the urgent decision banner never
    // fires — the UI renders it as a calm "Your turn" chip and offers Mark done.
    else if (handedBack && status === 'done') status = 'waiting';
    else if (status === 'done' && src.isLaunched) {
      // GUARD (finding 4): a turn that ended on a QUESTION must never resolve to "Done".
      // Backstop for a worker that asked in plain prose (no @@ASK@@ marker) and produced no
      // deliverable — it's waiting on the founder, not finished. Surface it → needs-you
      // (unless it's the same prose question the founder already answered).
      const la = parsed && parsed.lastAssistant;
      // NON-TERMINAL YIELD (Oct-17 regression fix): announceDelivery marked this record openYield
      // because the concluding do-turn carried NO terminal-finish declaration (no deliverable
      // sentinel of either kind, no founder-openable file) — a mid-job yield. The turn stopped but
      // the worker did NOT say done, so the badge must read Working, never Done. This is the robust
      // mirror of the (absent) Done card, independent of any "still running" phrase scan; it clears
      // the instant a real finish lands. Keeping it busy also re-arms the heartbeat backstop.
      if (src.openYield) { status = 'busy'; }
      // GUARD (channel-badge truth): the turn ENDED on an in-progress @@STATUS@@ heartbeat — a
      // long external job the worker started (build, notarization, upload, deploy) is STILL
      // running. The session's turn ended, but that work has NOT finished, so the channel must
      // never read "Done". Keep it Working (busy) — which ALSO re-arms the heartbeat backstop
      // (maybeSynthHeartbeats fires only on 'on-it'), so the channel stays alive instead of
      // going silent. resumable still keys off src.status, so resume/dispatch is unaffected.
      if (la && endedOnProgressStatus(la)) { status = 'busy'; }
      // Read-only chat replies build no files, so the "no files → question" proxy must not
      // be suppressed by files an EARLIER turn delivered — an ask reply still gets surfaced.
      if (la && looksLikeQuestion(la) && (isAskReply(la) || channelStore.filesFor(src.sessionId).length === 0)) {
        const q = firstQuestionLine(la);
        if (!answeredKey || askKey(q) !== answeredKey) { ask = { question: q, options: [] }; status = 'waiting'; }
      }
      // PROOF GATE: a "done" desk with nothing founder-viewable — no saved file AND no real
      // write-up (a running-app URL lives in that text) — must NOT present as a clean done.
      // Surface it as needs-you so the founder is never handed an unverifiable "done." Graceful
      // (a review nudge), not an error, and cheap (files registry + last-message length only).
      if (status === 'done') {
        const hasFiles = channelStore.filesFor(src.sessionId).length > 0;
        const laLen = la ? String(la).replace(/\s+/g, ' ').trim().length : 0;
        if (!hasFiles && laLen < 40) { status = 'review'; noProof = true; }
      }
    }
  }
  // PRE-HANDOVER GATE WINDOW (highest priority): one resolution for the whole hand-over window
  // so the first status the founder EVER sees for a concluded turn is never a premature 'done'.
  //   • verifying (the quality check is running RIGHT NOW) → 'verifying' → founder 'reviewing'.
  //   • settling  (the turn just ended; announceDelivery is still DECIDING whether a gate runs or
  //     a Done card posts) → a clean 'done' is held as 'busy' (working), so the badge never flashes
  //     'done' then flips to 'reviewing', and the client never fires a delivered notification before
  //     a reviewed task has actually been reviewed.
  // deriveGateStatus is the SAME helper the regression test asserts (no duplicated sequencing).
  // Both legs are flag+TTL, so a crash mid-gate / a missed clear can never pin the channel.
  let reviewing = null;
  const g = src.gate;
  const gatedStatus = deriveGateStatus(status, g, Date.now());
  if (gatedStatus !== status) status = gatedStatus;
  if (status === 'verifying') {
    const what = src.title || (parsed && parsed.title) || (src.task ? deriveTitle(src.task) : '') || '';
    reviewing = { what: what || null, who: leadName || null };
  }
  return {
    sessionId: src.sessionId, pid: src.pid,
    name: displayName, folder: prettifyFolder(src.cwd),
    focus: src.isLaunched ? null : ((parsed && parsed.title) || null),
    cwd: src.cwd || null, sessionName: src.sessionName || null,
    model: model ? prettyModel(model) : null, effort: src.effort || null, goal: src.goal || null,
    remoteOn: !!src.remoteOn, remoteUrl: src.remoteUrl || null,
    liveStatus: src.liveStatus || null, // {state, label} badge for a live cabin, from the LiveWorker event stream
    ask, blocked, live: !!src.live,
    // Task mode + the calm "your turn" flag so the client can render a Work-With-Me handback
    // as a gentle chip (never the urgent decision banner) and show a "Mark done" affordance.
    taskMode: src.taskMode || 'justdoit', yourTurn: handedBack && status === 'waiting',
    // Founder-facing status is one of exactly four: on-it | needs-you | snag | done.
    // rawStatus keeps the internal detail for server-side branching (e.g. review gate).
    status: founderStatus(status), rawStatus: status, noProof, reviewing,
    // Only a finished office-launched cubicle is safe to resume with a new task;
    // a live terminal session must not be forked onto.
    resumable: !!(src.isLaunched && src.status === 'done'),
    isLaunched: !!src.isLaunched, taskId: src.taskId || null,
    needsApproval: !!src.needsApproval, stage: src.stage || null,
    limitHit: !!src.limitHit, limitResetTime: src.limitResetTime || null,
    permissionMode: src.permissionMode || null, team: src.team || null,
    startedAt: src.startedAt || null,
    lastActivityMs: (parsed && parsed.lastActivityMs) || src.startedAt || null,
    running, headcount: people.length, people, todos,
  };
}

// Pull any localhost app URL the worker mentioned (a dev server it started) out of
// free text, so a delivery can link to it. Skips our own office port.
function extractLinks(text) {
  const links = new Set();
  const urlRe = /https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?[^\s"'<>)\]]*/gi;
  let m; urlRe.lastIndex = 0;
  while ((m = urlRe.exec(String(text || '')))) { try { const u = new URL(m[0]); if (u.port !== String(PORT)) links.add(u.origin); } catch { /* */ } }
  return [...links];
}

// When a task finishes, append ONE permanent delivery message to its channel — the
// union of every file this session wrote (from the store's evidence registry, NOT a
// sliding mtime window) plus the worker's last recap. Idempotent per task id, so a
// re-detected finish or a second task can't wipe an earlier delivery.
// Turn a raw stderr tail into one plain, non-technical sentence the founder can act on.
// Codex one-writer-per-thread lock conflict: a duplicate resume writer that LOST the race
// exits non-zero with the thread-store "already has an active writer" (-32600) signature while
// the WINNING process completed the work and wrote a clean result. That exit code reflects a
// lock conflict, NOT a work failure — so it must not, on its own, mark a task interrupted.
function isThreadWriterConflict(errTail) {
  const s = String(errTail || '');
  return /already\s+has\s+an\s+active\s+writer|-32600|thread[-\s]?store\s+conflict/i.test(s);
}
function plainSnag(errTail) {
  const s = String(errTail || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (/rate.?limit|429|overloaded/i.test(s)) return 'Claude was rate-limited or overloaded — try again in a moment.';
  if (/usage limit|quota|insufficient|credit|balance|reset/i.test(s)) return 'A Claude usage limit was hit.';
  if (/auth|api key|unauthor|forbidden|\b401\b|\b403\b|not logged in|please run \/login|\/login\b|sign ?in|invalid.*key|credit balance|oauth/i.test(s)) { authState.at = 0; return 'Claude Code isn’t signed in on this computer.'; }
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|ENOTFOUND/i.test(s)) return 'The connection to Claude dropped.';
  if (/ENOSPC|no space/i.test(s)) return 'The computer ran out of disk space.';
  if (engine.limitDetection.contextLimitRegex.test(s)) return 'The work grew past the model’s context limit.';
  return s.length > 140 ? '…' + s.slice(-140) : s; // a short, real clue — never a full stack dump
}

// The #office ledger — a persistent, company-wide feed of milestones (launch, delivery,
// snag) written to a reserved 'office' channel so a founder sees, in one place, what the
// whole company did — and it survives a restart. Milestones only, never worker chatter.
const OFFICE_LEDGER = 'office';
async function officeLog(kind, sessionId, text, meta) {
  try { await channelStore.append(OFFICE_LEDGER, { kind, from: 'system', text: String(text || ''), meta: { sessionId: sessionId || null, ...(meta || {}) } }); } catch { /* */ }
  // ASK 5: every company milestone the office emits is also written to the desk's ephemeral log.
  try { logMilestone(kind, text, meta); } catch { /* */ }
  // ASK 6: mirror BIG milestones into the founder's own cabin. officeLog is only ever called
  // for real milestones (launch / delivery / snag) — heartbeats and worker chatter never
  // reach it — so this is already gated to meaningful moments, no fluff.
  try { await founderPost(String(text || ''), { kind, sessionId: sessionId || null, ...(meta || {}) }); } catch { /* */ }
}

// ASK 5/spec §3: a specialist joining a cabin is a big mid-step the founder recognises —
// record it as a desk milestone (and, via officeLog, the founder cabin's big-updates).
// Gated to REAL joins by the tailer (fires once per spawned sub-agent transcript); we add a
// persistence-safe guard so a server restart re-scanning the same transcript can't re-log it.
async function logSpecialistJoin(sessionId, roleKey, who, agentId) {
  if (!roleKey || roleKey === 'founder') return; // the lead itself isn't "brought in"
  const id = agentId || (who && who.name) || roleKey;
  try {
    const recent = await channelStore.list(OFFICE_LEDGER, { limit: 250 });
    if (recent.some((m) => m.meta && m.meta.event === 'join' && m.meta.sessionId === sessionId && m.meta.agentId === id)) return;
  } catch { /* */ }
  const roleLabel = (who && who.role) || (FOUNDER_ROLES[roleKey] && FOUNDER_ROLES[roleKey].role) || String(roleKey).replace(/-/g, ' ');
  const label = (who && who.name) ? `${who.name} (${roleLabel})` : `the ${roleLabel}`;
  await officeLog('team', sessionId, '👥 ' + cabinName(sessionId) + ' brought in ' + label, { event: 'join', role: roleKey, agentId: id });
  // STAGE 2 (dormant unless FO_ACTIVITY=1): mirror this specialist join into the activity stream
  // as a role-open tab. Runs only on a genuine (deduped) join — same gate as the ledger line above.
  recordActivity(sessionId, () => ({ taskId: activeTaskId(sessionId), role: roleKey, who: { name: (who && who.name) || null, role: roleLabel, icon: (who && who.icon) || null, agentId: id }, type: 'role-open', label: label + ' picked this up' }));
}

/* ── Founder cabin (ASK 6) ──────────────────────────────────────────────────
 * The founder's own open space, a reserved channel like #office. The office posts big
 * updates here (end-of-desk summary + meaningful mid-desk milestones) and the founder can
 * type into it. Seeded once with a friendly welcome so it's never a dead empty room. */
async function ensureFounderCabinSeed() {
  try {
    if (await channelStore.count(FOUNDER_CABIN) > 0) return;
    const d = loadDesk();
    const hi = 'Welcome.';
    await channelStore.append(FOUNDER_CABIN, { kind: 'chat', from: 'office', text: hi + ' This is your space. Ask me what’s going on anytime — I’ll also drop the big updates here (when a team kicks off, delivers, or hits a snag).', meta: { seed: true } });
  } catch { /* */ }
}
async function founderPost(text, meta) {
  if (!text) return;
  try { await channelStore.append(FOUNDER_CABIN, { kind: 'update', from: 'office', text: String(text), meta: meta || {} }); } catch { /* */ }
}
function cabinName(sessionId) { return loadNames()[sessionId] || (sessionId ? sessionId.slice(0, 8) : 'A channel'); }

/* ── Founder channel v1 — memory, morning brief, day rollup, growing notes ──────
 * The Founder channel stops being a bulletin board
 * and becomes a chief-of-staff you talk to. All memory is on-disk (task logs + channel
 * store); the brief is honest about what it can't see (Gmail/Calendar not connected). */
const FOUNDER_BRIEF_STATE = path.join(FLEET_DIR, 'founder-brief-state.json');
const FOUNDER_SUMMARIES_DIR = path.join(FLEET_DIR, 'founder-summaries');
// Does the founder's question ask about a day / the past / what got done? → pull a rollup.
const DAY_Q_RE = /\b(yesterday|last week|this week|today|earlier|recently|how('?s| is| does)?\b.*\bday|what (did|have).*(do|did|ship|deliver|work|get done|accomplish)|where did.*(time|day)|shipped|delivered|got done|progress|catch me up|what happened)\b/i;
function localDayKey(d) { d = d || new Date(); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); }
// Local-midnight window for a day offset (0 = today, -1 = yesterday).
function dayWindow(offsetDays) {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + (offsetDays || 0));
  const since = d.getTime();
  return { since, until: since + 86400e3, label: d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }) };
}
// What did the TEAM do / deliver inside [since, until)? Built from task records + the
// deliverable registry already on disk. Reports team activity — NOT "your hours" (no such
// signal exists; the spec killed that as misleading). Returns plain founder-facing lines.
async function founderDayRollup(since, until) {
  const lines = [];
  let tasks = []; try { tasks = loadTasks(); } catch { /* */ }
  for (const t of tasks) {
    if (!t.sessionId || t.sessionId === FOUNDER_CABIN) continue;
    const started = t.startedAt || 0, finished = t.finishedAt || t.stoppedAt || 0;
    const active = (started && started < until && (!finished || finished >= since)) || (finished >= since && finished < until);
    if (!active) continue;
    let files = [];
    try { const dv = channelStore.deliveredFor(t.sessionId) || []; files = dv.length ? dv : (channelStore.filesFor(t.sessionId) || []); } catch { /* */ }
    const names = files.map((p) => path.basename(p)).filter(Boolean).slice(0, 5);
    const what = firstMeaningfulLine(t.title || t.task || '', 90) || 'a task';
    const tail = (finished >= since && finished < until)
      ? (names.length ? ' — delivered ' + names.join(', ') : ' — finished')
      : ' — still going';
    lines.push('- ' + cabinName(t.sessionId) + ': ' + what + tail);
  }
  return lines;
}
// The morning brief (the hero). Rule-anchored "needs you", what shipped, honest blind
// spots, and a real "quiet day" when there's nothing. Posts ONE update to the founder cabin.
async function runFounderBrief(force) {
  const cfg = (loadOfficeConfig().founderBrief) || {};
  if (!force && cfg.enabled === false) return { ok: false, reason: 'disabled' };
  let office = null; try { office = await collectOffice(true); } catch { /* */ }
  const cubs = (office && office.cubicles) || [];
  // The only "needs you" trigger we can see from on-disk data is (c) a cabin blocked on a
  // founder decision. Buckets (a) someone asked & is waiting and (b) deadline/money/legal
  // live in email — not connected — so the brief says so rather than pretend.
  const needs = cubs.filter((c) => c.status === 'needs-you' || (c.ask && c.ask.question) || (c.blocked && c.blocked.need));
  const y = dayWindow(-1);
  const shipped = await founderDayRollup(y.since, y.until);
  const d = loadDesk();
  const P = [];
  P.push('☀️ Morning' + (d.founderName ? ', ' + d.founderName : '') + '.');
  if (needs.length) {
    P.push('\n**Needs you (' + Math.min(needs.length, 3) + '):**');
    for (const c of needs.slice(0, 3)) {
      const q = (c.ask && c.ask.question) || (c.blocked && c.blocked.need) || 'a decision';
      P.push('- ' + (c.name || 'A team') + ' is waiting on you — “' + String(q).replace(/\s+/g, ' ').slice(0, 120) + '”  _(open its channel)_');
    }
  } else {
    P.push('\nQuiet night — nothing needs you.');
  }
  if (shipped.length) { P.push('\n**Shipped ' + y.label + ':**'); for (const l of shipped.slice(0, 6)) P.push(l); }
  else if (!needs.length) P.push('No new deliverables overnight, either.');
  P.push('\n_I read your team’s work for this. I can’t see your email or calendar yet — they’re not connected — so this brief doesn’t cover your inbox._');
  await founderPost(P.join('\n'), { kind: 'brief', needs: needs.length, shipped: shipped.length });
  try { saveJSON(FOUNDER_BRIEF_STATE, { lastRunDay: localDayKey(), at: Date.now() }); } catch { /* */ }
  return { ok: true, needs: needs.length, shipped: shipped.length };
}
// Wall-clock tick: fire the brief once per weekday, at/after the configured hour. Because
// "laptop off = off", any tick at/after the hour that hasn't run today catches up — the
// brief is a catch-up read, not proof of overnight watching.
async function maybeRunFounderBrief() {
  try {
    const cfg = (loadOfficeConfig().founderBrief) || {};
    if (cfg.enabled === false) return;
    const hour = Number.isInteger(cfg.hour) ? cfg.hour : 8;
    const now = new Date();
    if (now.getDay() === 0 || now.getDay() === 6) return; // weekdays only
    if (now.getHours() < hour) return;
    const st = loadJSON(FOUNDER_BRIEF_STATE, {});
    if (st && st.lastRunDay === localDayKey(now)) return;
    await runFounderBrief(false);
  } catch (e) { console.warn('founder brief tick:', e && e.message); }
}
// Bounded memory (spec §4.5): every finished/delivered cabin leaves a one-line ultra-note
// so the Founder channel's knowledge grows on its own. Fire-and-forget. Hard ceiling: keep
// the most recent lines only, so the drawer can't grow without bound ("cleanup later" = rot).
async function writeFounderSummary(rec) {
  try {
    if (!rec || !rec.sessionId || rec.sessionId === FOUNDER_CABIN) return;
    if (rec.infra) return;
    let recent = []; try { recent = await channelStore.list(rec.sessionId, { limit: 40 }); } catch { /* */ }
    const last = [...recent].reverse().find((m) => (m.kind === 'delivery' || m.kind === 'chat') && m.text);
    const line = firstMeaningfulLine(last && last.text, 160) || firstMeaningfulLine(rec.title || rec.task || '', 160) || 'delivered';
    fs.mkdirSync(FOUNDER_SUMMARIES_DIR, { recursive: true });
    const f = path.join(FOUNDER_SUMMARIES_DIR, 'deliverables.log');
    fs.appendFileSync(f, new Date().toISOString().slice(0, 10) + ' · ' + cabinName(rec.sessionId) + ' · ' + line.replace(/\s+/g, ' ').trim() + '\n');
    try { const all = fs.readFileSync(f, 'utf8').split('\n'); if (all.length > 2000) fs.writeFileSync(f, all.slice(all.length - 2000).join('\n')); } catch { /* */ }
  } catch { /* fire-and-forget */ }
}

// Bug fix (deliverables buried as plain text): the deliverable registry only captures
// files written via the Write/Edit tools. A file the worker produces another way — a shell
// command, a build step, pandoc, an image/PDF generator — is never registered, so it only
// ever showed up as prose ("I saved report.pdf, you can open it") instead of a clickable
// chip. This scans the worker's own words for files it NAMES that (a) actually exist inside
// the desk folder and (b) were touched this turn, so they can be handed over as real chips.
const DELIVERABLE_EXT = /\.(html?|md|markdown|pdf|csv|tsv|json|txt|docx?|xlsx?|pptx?|pages|numbers|key|png|jpe?g|gif|svg|webp|zip|mp4|mov|mp3|wav)$/i;
async function filesMentionedInProse(text, dir, sinceMs) {
  const s = String(text || ''); if (!s || !dir) return [];
  const since = Number(sinceMs) || 0;
  const OFFICE_INT = [__dirname, engine.paths.homeDir];
  // Candidate tokens: anything backticked, plus any bare path/filename ending in a known ext.
  const cands = new Set();
  for (const m of s.matchAll(/`([^`\n]+?)`/g)) cands.add(m[1].trim());
  for (const m of s.matchAll(/[~\w./\-]+\.(?:html?|md|markdown|pdf|csv|tsv|json|txt|docx?|xlsx?|pptx?|pages|numbers|key|png|jpe?g|gif|svg|webp|zip|mp4|mov|mp3|wav)\b/gi)) cands.add(m[0].trim());
  const out = [], seen = new Set();
  for (let raw of cands) {
    if (out.length >= 8) break;
    raw = raw.replace(/^['"([]+/, '').replace(/['".,;:)\]]+$/, '').trim();
    if (!raw || !DELIVERABLE_EXT.test(raw)) continue;
    if (raw.startsWith('~/')) raw = path.join(os.homedir(), raw.slice(2));
    // Resolve to an absolute path that MUST live inside the desk folder (never hand over an
    // arbitrary file the worker happened to name). A relative path that escapes the folder
    // falls back to its basename inside the folder.
    let abs = null;
    if (path.isAbsolute(raw)) { if (raw === dir || raw.startsWith(dir + path.sep)) abs = raw; }
    else { const r = path.resolve(dir, raw); abs = (r === dir || r.startsWith(dir + path.sep)) ? r : path.join(dir, path.basename(raw)); }
    if (!abs || seen.has(abs)) continue;
    seen.add(abs);
    if (OFFICE_INT.some((d) => abs === d || abs.startsWith(d + path.sep))) continue;
    try { const st = await fsp.stat(abs); if (!st.isFile() || st.mtimeMs < since - 3000) continue; out.push({ path: abs, name: path.basename(abs), size: st.size, kind: fileKind(path.basename(abs)) }); } catch { /* not a real file */ }
  }
  return out;
}

// The folder-sweep RESCUE (added 2026-09-01) grabs founder-deliverable files by mtime so a
// SCRIPT-built .docx/.xlsx/.pdf that never hit the Write/Edit registry still surfaces. It must
// NOT grab: the office's OWN bundled UI source (index.html/app.js/styles.css/… copied into a
// working dir), or scratch desk notes (desk_*.md) — those aren't founder deliverables. These
// pass the extension test (html/md are deliverable kinds), so exclude them by name here.
const APP_SOURCE_BASENAMES = new Set([
  'index.html', 'app.js', 'styles.css', 'theme.js', 'avatar-head.js', 'live-floor.js',
  'channel-liveliness.js', 'app-logo.svg', 'preload.js', 'main.js',
]);
// Engine-scaffold files the office/engine writes into the workspace itself — Codex drops
// an AGENTS.md (materialized team roles, ~62KB) next to the real deliverable, and Claude's
// CLAUDE.md is the same class. They pass the .md deliverable test but are engine plumbing,
// not something the founder asked for, so they must never surface on a Done card.
const ENGINE_SCAFFOLD_BASENAMES = new Set(['agents.md', 'claude.md']);
function isSweepExcludedName(name) {
  const b = String(name || '').toLowerCase();
  if (/^desk[_-].*\.(md|markdown|txt)$/.test(b)) return true; // scratch desk notes (desk_93588f03.md)
  if (APP_SOURCE_BASENAMES.has(b)) return true;               // office's own UI/source, not a deliverable
  if (ENGINE_SCAFFOLD_BASENAMES.has(b)) return true;          // AGENTS.md / CLAUDE.md — engine scaffold, not a deliverable
  return false;
}
// Union of every OTHER session's registered (Write/Edit) deliverables, canonicalized. A file
// another channel produced that shares this task's working folder is attributed to THAT session,
// so the mtime sweep below must exclude it — this is what stops the "Done card lists other
// channels' files" leak. This task's OWN script-built files are in NO registry, so they are NOT
// in this set → the rescue still fires for them.
function otherSessionRegisteredPaths(currentSid) {
  const set = new Set();
  let sids = [];
  try { sids = [...new Set(loadTasks().map((t) => t.sessionId).filter(Boolean))]; } catch { /* */ }
  for (const s of sids) {
    if (s === currentSid) continue;
    let paths = []; try { paths = channelStore.filesFor(s) || []; } catch { /* */ }
    for (const p of paths) { try { set.add(canonPath(p)); } catch { set.add(p); } }
  }
  return set;
}
// Sweep the desk folder for REAL founder deliverables written IN THIS TASK'S RUN WINDOW. Catches
// files a SCRIPT produced via Bash (python-docx/openpyxl → .docx/.xlsx, reportlab → .pdf) that
// never hit the Write/Edit registry AND weren't named in the recap prose — the "task made 3 files
// but only the .html surfaced" bug. SCOPED so it can't dump cumulative / cross-channel / source
// files onto the card: jailed to `dir`; OFFICE_INT excluded; app-source + scratch excluded by
// name; mtime bounded to [sinceMs … untilMs] (this task's window); and any path attributed to a
// DIFFERENT session's registry (excludePaths) dropped. Depth-bounded, dotdirs/node_modules
// skipped (so .founder-attachments inputs never leak in), result-capped.
async function deliverablesInDir(dir, sinceMs, opts) {
  if (!dir) return [];
  const { excludePaths = null, untilMs = 0 } = opts || {};
  const since = (Number(sinceMs) || 0) - 3000;
  const until = (Number(untilMs) || 0) + 3000; // 0 → no upper bound; +3s slack for post-finish writes
  const OFFICE_INT = [__dirname, engine.paths.homeDir];
  const out = [];
  async function walk(d, depth) {
    if (depth > 2 || out.length >= 25) return;
    let entries; try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { await walk(p, depth + 1); continue; }
      if (!e.isFile() || !isFounderDeliverable(e.name)) continue;
      if (isSweepExcludedName(e.name)) continue;                              // app source / scratch → not a deliverable
      if (OFFICE_INT.some((x) => p === x || p.startsWith(x + path.sep))) continue;
      if (excludePaths && excludePaths.size) { try { if (excludePaths.has(canonPath(p))) continue; } catch { /* */ } } // another session made it
      try {
        const st = await fsp.stat(p);
        if (st.mtimeMs < since) continue;                                     // predates this task's window
        if (untilMs && st.mtimeMs > until) continue;                          // written after this task's window
        out.push({ path: p, name: e.name, size: st.size, kind: fileKind(e.name) });
      } catch { /* removed */ }
    }
  }
  try { await walk(dir, 0); } catch { /* never throw */ }
  return out;
}

// A detached worker died mid-turn (a single-turn -p process that outlived its work). This
// is NOT a delivery and NOT a crash — the work simply stopped partway. Surface it as
// needs-attention with a resume CTA; after repeated failed resumes, point at a clean Restart
// instead of looping. De-duped per (taskId, attempt) so each resume round posts exactly once.
async function announceInterrupted(rec) {
  if (!rec || !rec.sessionId || !rec.id) return;
  const sid = rec.sessionId;
  const attempt = rec.resumeAttempts || 0;
  let recent = [];
  try { recent = await channelStore.list(sid, { limit: 40 }); } catch { /* */ }
  if (recent.some((m) => m.kind === 'system' && m.taskId === rec.id && m.meta && m.meta.interrupted && (m.meta.attempt || 0) === attempt)) return;
  const text = rec.needsRestart
    ? '⏸ This keeps getting cut off before it can finish. Reply below and your team keeps going from where it stopped — nothing’s lost.'
    : '⏸ This got cut off partway through. Reply below and your team keeps going from where it stopped — nothing’s lost.';
  try { await channelStore.append(sid, { kind: 'system', from: 'system', taskId: rec.id, text, meta: { interrupted: true, attempt, needsRestart: !!rec.needsRestart, snag: true } }); } catch { /* */ }
  officeLog('snag', sid, '⏸ ' + cabinName(sid) + ' interrupted midway — resume', { event: 'snag' });
  broadcast('task', { taskId: rec.id, sessionId: sid });
}

// The founder's Claude subscription usage ran out mid-task. This is NOT a snag and NOT a
// resumable "interrupted" — it's a calm pause. Post ONE plain message (no Try-again, no
// "have someone look"), keep the task parked+resumable, and let it pick back up when usage
// resets or the founder replies. De-duped per task while it's paused for this reason.
async function announceLimitHit(rec) {
  if (!rec || !rec.sessionId || !rec.id) return;
  const sid = rec.sessionId;
  let recent = [];
  try { recent = await channelStore.list(sid, { limit: 40 }); } catch { /* */ }
  if (recent.some((m) => m.kind === 'system' && m.taskId === rec.id && m.meta && m.meta.limitHit)) return;
  const reset = rec.limitResetTime ? String(rec.limitResetTime).trim() : '';
  const acct = (engine && engine.displayName) || 'Claude'; // 'Claude' on Claude → identical copy; engine name on Codex
  const text = reset
    ? 'Your ' + acct + ' usage is used up for now — nothing’s broken, and nothing you said is lost. Reply here any time after ' + reset + ' and your team picks it right back up where it left off.'
    : 'Your ' + acct + ' usage is used up for now — nothing’s broken, and nothing you said is lost. Once your usage resets, reply here and your team picks it right back up where it left off.';
  try { await channelStore.append(sid, { kind: 'system', from: 'system', taskId: rec.id, text, meta: { limitHit: true, resetTime: reset || null } }); } catch { /* */ }
  officeLog('team', sid, '⏳ ' + cabinName(sid) + ' paused — ' + acct + ' usage used up' + (reset ? ', resets ' + reset : ''), { event: 'limit' });
  broadcast('task', { taskId: rec.id, sessionId: sid });
}

async function announceDelivery(rec) {
  if (!rec || !rec.sessionId || !rec.id) return;
  const sid = rec.sessionId;
  // BACKSTOP: clear the 'settling' hold at EVERY exit of this function, no matter which path
  // (gate / done / question / blocked / snag / husk / dedup). The gate opens 'verifying' and
  // clears settling itself the moment review starts; this finally covers every non-gated and
  // bail path so a concluded turn never stays stuck as "working" once its real state is decided.
  // (The short TTL is the last-resort self-heal if even this is somehow skipped.)
  try {
    return await announceDeliveryInner(rec);
  } finally {
    try { await withTasks((cur) => { const r = cur.find((x) => x.id === rec.id); if (r && r.gate && r.gate.settling) { r.gate.settling = false; } }); } catch { /* */ }
    broadcast('task', { sessionId: sid });
  }
}
// ── DECLARED-DELIVERABLE DECISION (shared by production + test) ─────────────────────────────
// Given the worker's DECLARED @@DELIVERABLES@@ names, the per-turn founder-openable writes already
// gathered this turn, and the task's working dir, decide the FINAL file set for the delivery box.
//   • HAPPY PATH: declared names that resolve on disk WIN outright → use EXACTLY those (preserves
//     the worker's precise set). Resolution keeps the full existing logic: ~/ expansion, basename
//     extraction, isFounderDeliverable/isSweepExcludedName filter, absolute-inside-dir check,
//     path.resolve-inside-dir, office-internal exclusion, direct stat, and the findFileUnderDir
//     shallow/recursive (now case-insensitive) fallback, de-duped via a `have` Set.
//   • FALLBACK (declared but NONE resolve): NEVER empty the box — that is the "here are your files
//     with no chips" bug. A declared basename can miss on disk (case/typo mismatch, or a file a
//     Bash SCRIPT wrote that never entered the Write/Edit registry and was named slightly off).
//     So keep the per-turn founder-openable writes already in `perTurnFiles`, then UNION a
//     turn-scoped, leak-free mtime sweep (same as the sentinel.none branch): every candidate is
//     mtime >= turnFloor + jailed to `dir` + other-session paths excluded, so no prior-task file
//     can leak. A real file the worker produced this turn is thus never discarded.
// Production and test both call THIS one helper → single code path, never duplicated logic.
async function decideDeclaredDeliverableSet({ declaredNames, perTurnFiles, dir, turnFloor, officeInt = [], excludePaths = [] }) {
  const declared = [];
  const have = new Set();
  for (const nm of (declaredNames || [])) {
    let raw = nm; if (raw.startsWith('~/')) raw = path.join(os.homedir(), raw.slice(2));
    const baseNm = path.basename(raw);
    if (!isFounderDeliverable(baseNm) || isSweepExcludedName(baseNm)) continue;
    let abs = null;
    if (path.isAbsolute(raw)) { if (dir && (raw === dir || raw.startsWith(dir + path.sep))) abs = raw; }
    else if (dir) { const r = path.resolve(dir, raw); abs = (r === dir || r.startsWith(dir + path.sep)) ? r : path.join(dir, baseNm); }
    if (!abs) continue;
    if (officeInt.some((d) => abs === d || abs.startsWith(d + path.sep))) continue;
    let st = null;
    try { st = await fsp.stat(abs); if (!st.isFile()) st = null; } catch { st = null; }
    if (!st && dir) {
      try {
        const found = await findFileUnderDir(dir, baseNm);
        if (found && isInside(found, dir) && !officeInt.some((d) => found === d || found.startsWith(d + path.sep))) {
          const fst = await fsp.stat(found); if (fst.isFile()) { abs = found; st = fst; }
        }
      } catch { st = null; }
    }
    if (!st || have.has(abs)) continue;
    declared.push({ path: abs, name: path.basename(abs), size: st.size, kind: fileKind(path.basename(abs)) }); have.add(abs);
  }
  // HAPPY PATH — declared names resolved: use exactly those (unchanged behavior).
  if (declared.length > 0) return declared;
  // FALLBACK — declared but NONE resolved: do NOT empty the box. Keep per-turn founder-openable
  // writes, then union a turn-scoped (>= turnFloor), dir-jailed, leak-free sweep.
  const out = (perTurnFiles || []).filter((f) => isFounderDeliverable(f.name));
  if (dir && turnFloor) {
    const have2 = new Set(out.map((f) => f.path));
    let swept = [];
    try { swept = await deliverablesInDir(dir, turnFloor, { excludePaths, untilMs: Date.now() }); } catch { swept = []; }
    for (const f of swept) { if (!have2.has(f.path)) { out.push(f); have2.add(f.path); } }
  }
  return out;
}

async function announceDeliveryInner(rec) {
  const sid = rec.sessionId;
  const cycle = rec.turnFinishedAt || rec.finishedAt || 0; // live-turn conclusions stamp turnFinishedAt so each
  // turn boxes exactly once and the later exit pass reuses the SAME stamp → dedup, no double box. a follow-up (chat "ask for changes") resumes the SAME
  // record and finishes again → dedup on (taskId, this finish) so each round of work gets
  // its own delivery (or snag), but a re-detected finish of the same round doesn't double-post.
  let recent = [];
  try { recent = await channelStore.list(sid, { limit: 60 }); } catch { /* */ }
  if (recent.some((m) => (m.kind === 'delivery' || m.kind === 'done' || (m.kind === 'system' && m.meta && m.meta.snag)) && m.taskId === rec.id && (m.meta && m.meta.cycle) === cycle)) return;
  // Files: ONLY what this turn produced. priorCycle = the newest delivery/snag boundary
  // before this finish; attach files written since then, so a follow-up response never
  // re-lists files the founder already saw. (readResult's overlay still shows all of them.)
  let priorCycle = 0;
  for (const m of recent) {
    if ((m.kind === 'delivery' || m.kind === 'done' || (m.kind === 'system' && m.meta && m.meta.snag)) && m.meta && typeof m.meta.cycle === 'number' && m.meta.cycle < cycle && m.meta.cycle > priorCycle) priorCycle = m.meta.cycle;
  }
  // PRIMARY deliverable signal = the EXPLICIT per-turn write set: the exact files the worker
  // WROTE/EDITED this turn, captured from Write/Edit/MultiEdit/NotebookEdit tool_use events
  // (lib/tailer.js → channelStore.recordFile → the turn set, cleared by beginTurn at each turn
  // start). This is NOT inferred from mtime and NOT a folder scan, so: (1) a fresh channel full
  // of old files surfaces only what THIS turn wrote; (2) re-editing the SAME file across turns
  // works — each turn the file is touched it's that turn's deliverable, and a file NOT touched
  // this turn never surfaces even though it's on disk with a recent mtime. turnWrites returns
  // null only on a server restart mid-turn (in-memory set lost) → we fall back to the bounded
  // registry-since (mtime-independent write-stamp) as a backstop, never the whole folder.
  const turnFloor = rec.turnStartedAt || priorCycle || rec.startedAt || 0; // backstop bound only
  // A READ-ONLY chat/aside reply (channelAsk / chat-first) builds nothing by design, so it
  // must attach ZERO files. rec.chat marks these turns; gate all file-gathering on it.
  const isChatTurn = !!rec.chat;
  const OFFICE_INT = [__dirname, engine.paths.homeDir]; // office's own code + its ~/.claude internals — never deliverables
  // JAIL to the channel's working folder (rec.dir) + drop office source/scratch/scaffold by name
  // (isSweepExcludedName), so an in-turn edit to app.js / a desk_* scratch note never surfaces.
  const turnPaths = channelStore.turnWrites(sid); // explicit set, or null (restart/legacy)
  const registeredRaw = isChatTurn ? [] : (turnPaths != null ? turnPaths : channelStore.filesSince(sid, turnFloor));
  const registered = registeredRaw
    .filter((p) => !OFFICE_INT.some((d) => p === d || String(p).startsWith(d + path.sep)))
    .filter((p) => !rec.dir || isInside(p, rec.dir))
    .filter((p) => !isSweepExcludedName(path.basename(p)));
  const files = [];
  for (const p of registered) { try { const st = await fsp.stat(p); if (st.isFile()) files.push({ path: p, name: path.basename(p), size: st.size, kind: fileKind(path.basename(p)) }); } catch { /* removed */ } }
  // Recap + links from the last assistant text.
  let text = 'Here’s what I put together for you.', links = [], hadAssistant = false, lastA = null, parsed = null;
  try { parsed = await parseTranscript(await transcriptPathFor(sid)); if (parsed && parsed.lastAssistant) { hadAssistant = true; lastA = parsed.lastAssistant; const recap = channelBody(parsed.lastAssistant); if (recap) text = recap; links = extractLinks(parsed.lastAssistant); } } catch { /* */ }
  // ── DELIVERABLE SET — AI-interpreted, scoped to THIS task ──────────────────────────────────
  // The worker DECLARES, in its own final recap, what THIS task produced (parseDeliverableSentinels):
  //   @@NO_DELIVERABLE@@               → answer-only task (verify / yes-no / status / finding /
  //                                     explanation); the chat message IS the deliverable → attach ZERO files.
  //   @@DELIVERABLES: a.html, b.docx@@ → attach EXACTLY those, resolved on-disk inside rec.dir.
  // This REPLACES the old programmatic cascade (folder mtime sweeps + start-of-turn baseline diff +
  // a session-wide channelStore.deliveredFor(sid) dump) that stapled stale files from PRIOR tasks
  // onto a notes-only answer (the reported bug). The explicit per-turn write set (turnWrites, already
  // in `files`) + prose-named files remain the fallback when NO sentinel is emitted, and a per-TASK
  // redeliver replay is the only safety net — the session-wide dump is gone for good.
  const sentinel = parseDeliverableSentinels(lastA);
  // EXPLICIT terminal-finish signal (see declaresTerminalFinish): a deliverable sentinel of
  // either kind means the worker DECLARED this turn done. Used below to gate every non-file
  // 'done' card so a mid-job yield (no sentinel) can never render green.
  const declaredFinish = declaresTerminalFinish(sentinel);
  if (isChatTurn) {
    // Read-only chat/aside reply builds nothing by design → attach NOTHING (unchanged).
    files.length = 0;
  } else if (sentinel.none) {
    // The worker declared "answer-only" (@@NO_DELIVERABLE@@). HONOR that for scratch/working
    // files — but do NOT delete a REAL founder-openable file this turn actually WROTE. `files`
    // here is already the explicit per-turn write set (turnWrites, or registry-since on a
    // restart), jailed to rec.dir, non-office, stat'd on-disk. Blanket-emptying it is exactly
    // the reported bug: the message says "here's the file" while the chip vanishes. So KEEP the
    // verified, on-disk, founder-openable writes from THIS turn and drop only the rest. Every
    // kept file is turn-scoped + jailed ⇒ no prior-task file can leak in (Oct-5 guarantee intact).
    for (let i = files.length - 1; i >= 0; i--) { if (!isFounderDeliverable(files[i].name)) files.splice(i, 1); }
    // BELT-AND-SUSPENDERS: a founder-openable file built by a SCRIPT this turn (python-docx/
    // openpyxl/reportlab/pandoc/libreoffice → .docx/.xlsx/.pdf/.pptx/.html via Bash) NEVER enters
    // the Write/Edit registry, so the keep-only-registry filter above would still drop it — the
    // exact "msg says here's the file/html but it's missing" complaint. Also run the turn-scoped,
    // leak-free mtime sweep here and union its founder-deliverable results in. STRICTLY turn-scoped
    // (mtime >= turnFloor) + jailed to rec.dir + other-session paths excluded ⇒ a prior task's
    // untouched file (mtime < turnFloor) can NEVER surface. Net: NO_DELIVERABLE never deletes a
    // real founder file genuinely produced THIS turn by ANY means; a true answer-only turn (no
    // such file on disk) still attaches nothing.
    if (rec.dir && turnFloor) {
      const have = new Set(files.map((f) => f.path));
      let swept = [];
      try { swept = await deliverablesInDir(rec.dir, turnFloor, { excludePaths: otherSessionRegisteredPaths(sid), untilMs: Date.now() }); } catch { swept = []; }
      for (const f of swept) { if (!have.has(f.path)) { files.push(f); have.add(f.path); } }
    }
  } else if (sentinel.list.length) {
    // Worker DECLARED an explicit @@DELIVERABLES@@ set. decideDeclaredDeliverableSet resolves those
    // names on disk (same logic as before: ~/ expansion, basename, isFounderDeliverable/
    // isSweepExcludedName filter, absolute-inside-rec.dir, path.resolve, OFFICE_INT exclusion,
    // direct stat + findFileUnderDir shallow/recursive fallback, de-dup). HAPPY PATH is unchanged:
    // when declared names resolve, EXACTLY those are used. But if the declared set resolves to ZERO
    // (case/typo mismatch, or a Bash-script-built file whose declared basename is off), it does NOT
    // empty the box — it FALLS BACK to the verified per-turn founder-openable writes already in
    // `files` PLUS a turn-scoped, leak-free mtime sweep. This is the fix for the "green box says
    // 'here are your files' but shows ZERO chips" bug: a real file the worker produced this turn is
    // never discarded. Every path here is turn-scoped (mtime >= turnFloor) + jailed to rec.dir +
    // other-session paths excluded, so no prior-task file can leak (same scoping as sentinel.none).
    const decided = await decideDeclaredDeliverableSet({
      declaredNames: sentinel.list,
      perTurnFiles: files.slice(),
      dir: rec.dir,
      turnFloor,
      officeInt: OFFICE_INT,
      excludePaths: otherSessionRegisteredPaths(sid),
    });
    files.length = 0; files.push(...decided);
  } else {
    // NEITHER sentinel → turnWrites (already in `files`) + files the worker NAMED in prose only.
    // No folder mtime sweep, no session-wide deliveredFor dump — those were the stale-file leak.
    if (rec.dir && lastA) {
      const have = new Set(files.map((f) => f.path));
      for (const f of await filesMentionedInProse(lastA, rec.dir, turnFloor)) {
        if (!have.has(f.path)) { files.push(f); have.add(f.path); }
      }
    }
    // LAST FALLBACK — TURN-SCOPED mtime sweep (the "really verify it on disk" the founder asked
    // for). A file BUILT BY A SCRIPT this turn (python-docx/openpyxl → .docx/.xlsx, reportlab →
    // .pdf, pandoc/libreoffice → .pdf/.html/.pptx) never hits the Write/Edit registry (turnWrites)
    // and often isn't named exactly in the recap prose, so it would silently vanish — the "task
    // made 3 files but only the .html surfaced" complaint. Sweep rec.dir (shallow, dot/node_modules
    // skipped) for founder-openable files whose mtime lands in THIS turn's window
    // [turnFloor … now+3s]. This is STRICTLY turn-scoped: a prior task's file (mtime < turnFloor)
    // can NEVER replay (that was the Oct-5 leak), it is jailed to rec.dir, founder-deliverable
    // only, scratch/app-source excluded by name, and any path another live session's registry
    // owns is dropped (otherSessionRegisteredPaths) so a sibling channel's file never rides this
    // card. Unions in (not only-when-empty) so turnWrites + a bash-built file both surface.
    if (rec.dir && turnFloor) {
      const have = new Set(files.map((f) => f.path));
      let swept = [];
      try { swept = await deliverablesInDir(rec.dir, turnFloor, { excludePaths: otherSessionRegisteredPaths(sid), untilMs: Date.now() }); } catch { swept = []; }
      for (const f of swept) { if (!have.has(f.path)) { files.push(f); have.add(f.path); } }
    }
    // REDELIVER safety net, SCOPED TO THIS TASK: on a follow-up/resume (same rec.id) where the
    // founder asked to see the deliverable again, the file predates this turn so the signals above
    // drop it. Replay ONLY the files from THIS task's most recent prior delivery card (recent[] →
    // kind done/delivery AND taskId === rec.id), intersected with on-disk existence + rec.dir +
    // founder-deliverable. A brand-new notes-only task has NO prior delivery under its own taskId →
    // nothing replayed → zero files (correct). No cross-task / session-wide leak is possible here.
    if (!files.length && rec.dir) {
      const prior = [...recent].reverse().find((m) => (m.kind === 'done' || m.kind === 'delivery') && m.taskId === rec.id && Array.isArray(m.files) && m.files.length);
      if (prior) {
        const have = new Set();
        for (const pf of prior.files) {
          const p = pf && pf.path; if (!p || have.has(p) || !isInside(p, rec.dir)) continue;
          if (!isFounderDeliverable(path.basename(p))) continue;
          try { const st = await fsp.stat(p); if (st.isFile()) { files.push({ path: p, name: path.basename(p), size: st.size, kind: fileKind(path.basename(p)) }); have.add(p); } } catch { /* gone */ }
        }
      }
    }
  }
  // CAPTURE-FRAME SUPPRESSION: the deliverable set is now fully resolved (declared-sentinel,
  // per-turn writes, prose-named, AND the mtime sweep have all unioned in). If this turn produced
  // a VIDEO built from screen-capture frames (the Remotion motion skill renders hundreds of
  // `element-NNNN.png` capture PNGs then muxes them into one .mp4), keep ONLY the video(s) on the
  // card and strip the capture/frame images — they are render scratch, not the deliverable. This
  // runs BEFORE the gate, snapshotDraft, realFiles and hasDeliverable so every downstream path
  // (proof gate, Done card, redeliver) sees the pruned set. No-op when no video is present, and a
  // lone deliberate poster/thumbnail is always preserved (see dropCaptureFramesWhenVideo).
  { const pruned = dropCaptureFramesWhenVideo(files, rec.dir); if (pruned.length !== files.length) { files.length = 0; files.push(...pruned); } }
  // Self-learning WP3: snapshot the FIRST version of each deliverable for this session, so a
  // later consolidation can diff first-draft vs final. Idempotent; fire-and-forget.
  try { for (const f of files) learnlog.snapshotDraft(rec.sessionId, f.path); } catch { /* */ }
  // GUARD (chat-reply defect): a READ-ONLY chat/aside reply (channelAsk / chat-first) is
  // NEVER a delivery — it built nothing and is already shown in the channel as a "just
  // chatting" bubble. Its clarifying question surfaces as needs-you via the cubicle
  // (assembleCubicle sets c.ask), so posting here would either double it or, worse, stamp a
  // green "✓ Done" over a question. Bail before any delivery/done/question card.
  if (lastA && isAskReply(lastA)) { broadcast('task', { taskId: rec.id, sessionId: sid }); return; }
  // GUARD (finding 4): if the worker ENDED on a question and produced no deliverable, this
  // is NOT a delivery — it's waiting on the founder. Post it as a question (needs-you), never
  // a "Done" card. Covers a prose question the worker forgot to wrap in @@ASK@@ (the marker
  // path is already posted live by the tailer; dedup below avoids a double).
  if (!files.length && !links.length && lastA) {
    const structured = extractAsk(lastA);
    if (structured || looksLikeQuestion(lastA)) {
      const q = structured || { question: firstQuestionLine(lastA), options: [] };
      let already = null; try { already = await channelStore.lastKindText(sid, 'question'); } catch { /* */ }
      if (!already || already !== q.question) {
        try { await channelStore.append(sid, { kind: 'question', from: 'lead', taskId: rec.id, text: q.question, meta: { options: q.options || [], cycle } }); } catch { /* */ }
      }
      broadcast('task', { taskId: rec.id, sessionId: sid });
      return;
    }
  }
  // GUARD (blocked turn — open-yield hole fix): the worker emitted @@BLOCKED@@ — it is explicitly
  // telling the founder a required setup is MISSING and it cannot continue. This is NOT a delivery
  // and NOT a mid-job yield: it is WAITING on the founder (exactly like the @@ASK@@ guard above).
  // Without this bail a blocked-with-prose turn falls through to deliveryCardKind → 'open-yield' →
  // markOpenYield, and the supervisor would then auto-resume it ~2 min later only to re-block —
  // looping up to maxResumes (badge flicker, wasted launches). Mirror the ask guard: do NOT mark
  // openYield, do NOT box; just refresh state and return so assembleCubicle's live extractBlocked
  // surfaces the blocked / connect card to the founder exactly as before (nothing swallowed).
  if (lastA && extractBlocked(lastA)) { broadcast('task', { taskId: rec.id, sessionId: sid }); return; }
  // BACKGROUND-WATCH TIMEOUT: the worker yielded on a "still running" heartbeat and the
  // long/background job it kicked off never reported a real completion inside the watch
  // window. This is NOT a delivery — surface it as needs-attention (Try again), never a
  // "Done", even if a partial file was written earlier in the same turn.
  if (rec.watchTimedOut) {
    await withTasks((cur) => { const r = cur.find((x) => x.id === rec.id); if (r) r.failed = true; }).catch(() => {});
    broadcast('task', { taskId: rec.id, sessionId: sid });
    try { await channelStore.append(sid, { kind: 'system', from: 'system', taskId: rec.id, text: '⏸ This kicked off a background job that never reported back, so it isn’t finished yet. Reply below and your team keeps going from where it stopped — nothing’s lost.', meta: { cycle, snag: true } }); } catch { /* */ }
    officeLog('snag', sid, '⚠️ ' + cabinName(sid) + ' background job stalled', { event: 'snag' });
    return;
  }
  const nothing = !files.length && !links.length && text === 'Here’s what I put together for you.';
  if (nothing) {
    // The worker died with nothing to show. Distinguish a real crash from a benign
    // no-op so we never cry "snag" on a normal reply — and never say "delivered" over a
    // crash. Signals: a non-zero exit / a signal we didn't send (live workers), or no
    // assistant output at all since it started (any worker). A side chat or a stop the
    // founder asked for is benign.
    const crashed = typeof rec.exitCode === 'number' && rec.exitCode !== 0;
    const killedBySignal = !!rec.exitSignal && !rec.stoppedAt;
    const diedSilent = !hadAssistant;
    const benign = !!rec.chat || !!rec.stoppedAt;
    if (!benign && (crashed || killedBySignal || diedSilent)) {
      const plain = plainSnag(rec.errTail);
      await withTasks((cur) => { const r = cur.find((x) => x.id === rec.id); if (r) r.failed = true; }).catch(() => {});
      broadcast('task', { taskId: rec.id, sessionId: sid });
      try { await channelStore.append(sid, { kind: 'system', from: 'system', taskId: rec.id, text: '⏸ Couldn’t finish this one' + (plain ? ' — ' + plain.replace(/\s*$/, '').replace(/[.]$/, '') : '') + '. Reply below and your team keeps going from where it stopped — nothing’s lost.', meta: { cycle, snag: true } }); } catch { /* */ }
      officeLog('snag', sid, '⚠️ ' + cabinName(sid) + ' hit a snag', { event: 'snag' });
      return;
    }
    // GUARANTEE-A-BOX: a benign, non-crashed finish that genuinely produced assistant output
    // (hadAssistant) but whose recap didn't parse to anything (text is still the DEFAULT_RECAP
    // placeholder) and has no files/links would otherwise return here with NO card — the
    // "card doesn't appear" complaint. Every COMPLETED task must end in a deliverable box, so
    // synthesize a note-only 'done' box from the generic outcome line. Scope: this is a real,
    // benign completion — ask replies / handbacks / status holds / crashes / watch-timeouts all
    // bailed above; a read-only chat aside (rec.chat/isChatTurn) and a founder-requested stop
    // (rec.stoppedAt) are NOT completions, so they still return silently.
    // Oct-17 FOUNDER RULE: box here ONLY when the worker EXPLICITLY declared the turn done (a
    // deliverable sentinel of either kind). A husk recap with NO sentinel is NOT a finish — it
    // must not synthesize a green ✅ (that was a false-Done path too). Absent the declaration the
    // channel falls through to its existing non-done state (the proof gate reads it needs-you),
    // never a fabricated completion. Under-claiming here is acceptable; over-claiming is the bug.
    if (hadAssistant && !rec.chat && !isChatTurn && !rec.stoppedAt && declaredFinish) {
      if (rec.failed) { await withTasks((cur) => { const r = cur.find((x) => x.id === rec.id); if (r) r.failed = false; }).catch(() => {}); }
      const title = rec.title || deriveTitle(rec.task) || 'your task';
      try { await channelStore.append(sid, { kind: 'done', from: 'lead', taskId: rec.id, text: 'All done — ' + title + '.', files: [], links: [], meta: { cycle, recap: '', completion: true, noteOnly: true } }); } catch { /* */ }
      officeLog('delivery', sid, '✅ ' + cabinName(sid) + ' finished', { event: 'delivery' });
    }
    broadcast('task', { taskId: rec.id, sessionId: sid });
    return;
  }
  // A finish that DID produce something clears any earlier failed flag for this record.
  if (rec.failed) { await withTasks((cur) => { const r = cur.find((x) => x.id === rec.id); if (r) r.failed = false; }).catch(() => {}); }
  // TERMINAL-STATE RULE: the chat's LAST word must match the 'done' status — never a
  // trailing heartbeat or a collapsed hidden line. At genuine completion we post a DISTINCT
  // completion message (kind 'done' → a ✓ finish-line look) as the last thing in the
  // channel: a plain outcome line + any deliverable files as chips.
  //   - "Work-With-Me" handoff (@@HANDBACK@@) is NOT done — it's "your turn"; surface files
  //     but post no completion card.
  //   - The outcome line prefers the worker's OWN last summary (delivery-safe scrub, never
  //     collapsed); if none usable, we synthesize a safe generic done line.
  const handed = hasHandback(lastA);
  const DEFAULT_RECAP = 'Here’s what I put together for you.';
  // ── RESULTS GATE ──────────────────────────────────────────────────────────
  // Prove a FILE deliverable before it reaches the founder. Runs only when the worker declared
  // a @@CONTRACT@@ and this turn produced founder-openable file(s); answer-only / no-contract /
  // handoff turns skip (fail-open). On a fixable fail it posts an interim note, sends the fix
  // list back to the SAME worker (relaunchRec, system-tagged 'auto'), and RETURNS — the re-gate
  // fires when the resumed worker finishes and announceDelivery runs again. On verified/amber it
  // stamps the Done card via gateMeta (read by the channel's proof-receipt renderer).
  let gateMeta = null;
  // Never run the reviewer gate for a FOUNDER-STOPPED task: the gate puts a reviewer to work
  // ("QC the …") and, on a rework verdict, auto-relaunches the worker — both would resurrect
  // activity after the founder wound the team down. A stop ends the work; no QC, no rework.
  if (!handed && !rec.stoppedAt) {
    try {
      const gateFiles = files.filter((f) => isFounderDeliverable(f.name));
      const dec = await runDeliveryGate(rec, gateFiles, parsed);
      if (dec && dec.decision === 'rework') return;   // interim posted + worker relaunched inside
      if (dec && (dec.decision === 'verified' || dec.decision === 'amber')) gateMeta = gateMetaFor(dec);
    } catch (e) { /* gate is fail-open — never block a real delivery */ }
  }
  // FULL scrubbed recap — the worker's own final "What I did" text, NEVER truncated to one
  // sentence. This lives INSIDE the green box (not as a separate bubble), so note + files
  // arrive together as the channel's last word. (Client can collapse extremely long bodies.)
  let fullRecap = '';
  if (text && text !== DEFAULT_RECAP) {
    try { fullRecap = channelStore.founderScrub(text, files.length > 0, { neverCollapse: true }) || ''; } catch { fullRecap = ''; }
  }
  let outcome = firstOutcomeSentence(fullRecap);
  // An "On it: …" / "@@…" line is a task-START restatement or a control marker — NEVER a real
  // completion. If that's all we have, the worker hadn't actually finished (a debounce miss);
  // drop it so we fall back to a truthful generic line rather than showing "✓ Done: On it: …".
  if (outcome && (/^\s*on it\b/i.test(outcome) || /@@/.test(outcome))) { outcome = ''; fullRecap = ''; }
  // The "What I did" NOTE = the recap AFTER the bold outcome sentence (the outcome shows as the
  // headline, so we don't repeat it). Empty when the recap was a single sentence.
  let note = '';
  if (fullRecap && outcome) {
    const head = outcome.replace(/…$/, '');
    const idx = fullRecap.indexOf(head);
    note = (idx >= 0 ? fullRecap.slice(idx + head.length) : fullRecap).replace(/^[\s—–:.-]+/, '').trim();
  } else if (fullRecap) { note = fullRecap; }
  if (!outcome) {
    const title = rec.title || deriveTitle(rec.task) || 'your task';
    outcome = (files.length || links.length) ? `All done — ${title}. Files are attached.` : `All done — ${title}.`;
  }
  // Only genuine founder deliverables ride the card — never code/config/dotfiles/README
  // (a founder can't open package.json or a .gitignore, and it must never read as "delivered").
  // A running-app link still counts as something the founder can see.
  const realFiles = files.filter((f) => isFounderDeliverable(f.name));
  const hasDeliverable = realFiles.length > 0 || links.length > 0;
  // DEDUP: the tailer already streamed the worker's final recap as a standalone 'update'
  // bubble. The green box is now the single carrier of that recap, so roll up (hide from
  // render) that bubble — but ONLY when there WAS a real final recap to dedup, so a files-only
  // delivery never wrongly hides an earlier progress note.
  const rollupDup = async () => { if (!fullRecap) return; try { await channelStore.supersedeLast(sid, ['update']); } catch { /* */ } };
  // Honest amber headline: a verified-but-unproven delivery must NEVER read as a clean "done".
  if (gateMeta && gateMeta.verdict === 'amber') outcome = 'Ready — with one thing to check. ' + outcome;
  const doneMeta = (extra) => Object.assign({ cycle, recap: note || '' }, gateMeta ? { gate: gateMeta } : {}, extra);
  // openYield flag = "this record's concluding do-turn was a MID-JOB YIELD — the worker did NOT
  // declare done". assembleCubicle reads it to keep the channel badge Working (never Done) so the
  // pill and the (absent) green card never contradict. markOpenYield sets it on a yield; EVERY
  // real terminal outcome (file delivery / declared finish / handback) clears it the instant a
  // true finish lands. Persisted on the task record via withTasks (snapshots don't persist).
  const markOpenYield = async () => { try { await withTasks((cur) => { const r = cur.find((x) => x.id === rec.id); if (r) { r.openYield = true; r.openYieldAt = Date.now(); } }); } catch { /* */ } };
  const clearOpenYield = async () => { try { await withTasks((cur) => { const r = cur.find((x) => x.id === rec.id); if (r && r.openYield) { r.openYield = false; r.openYieldAt = null; } }); } catch { /* */ } };
  // ── SINGLE DECISION (founder rule) ──────────────────────────────────────────
  // deliveryCardKind is the ONLY place the done-card-vs-non-terminal choice is made (same pure
  // helper the regression test asserts). A green ✅ renders ONLY on an explicit terminal finish.
  const hasRecap = !!(note || fullRecap);
  const kind = deliveryCardKind({ handed, hasDeliverable, declaredFinish, hasRecap, isChat: (rec.chat || isChatTurn) });
  if (kind === 'handback') {
    // Work-With-Me handoff: still "your turn" (the your-turn / Mark-done bar shows from cabin
    // state — untouched). Present the deliverable + recap in the SAME green box, never a bare
    // "Delivered." bubble sitting above the recap.
    if (hasDeliverable) { try { channelStore.markDelivered(sid, realFiles.map((f) => f.path)); } catch { /* */ } }
    if (hasDeliverable || hasRecap) {
      await rollupDup();
      await channelStore.append(sid, { kind: 'done', from: 'lead', taskId: rec.id, text: outcome, files: realFiles, links, meta: doneMeta({ handback: true }) });
    }
    await clearOpenYield();
    broadcast('task', { taskId: rec.id, sessionId: sid });
  } else if (kind === 'done-files') {
    // Genuine completion WITH something the founder can open → the green box is the channel's
    // last word, carrying the outcome + "What I did" note + the real deliverable chips. A tangible
    // file/link is itself the explicit finish, so this boxes even when the recap mentions "watching".
    try { channelStore.markDelivered(sid, realFiles.map((f) => f.path)); } catch { /* */ } // keep these on close; scratch gets swept
    await rollupDup();
    await channelStore.append(sid, { kind: 'done', from: 'lead', taskId: rec.id, text: outcome, files: realFiles, links, meta: doneMeta({ completion: true }) });
    officeLog('delivery', sid, '✅ ' + cabinName(sid) + (realFiles.length ? ' delivered — ' + realFiles.length + ' file' + (realFiles.length > 1 ? 's' : '') : ' finished'), { event: 'delivery' });
    await clearOpenYield();
  } else if (kind === 'done-note') {
    // Completion with NO founder-openable file but an EXPLICIT terminal-finish declaration (a
    // deliverable sentinel of either kind — typically @@NO_DELIVERABLE@@ where the answer itself
    // is the deliverable) → note-only green box. This is the ONLY non-file path allowed to render
    // Done: the worker SAID done. (Ask replies, questions, blocked turns, handbacks, crashes,
    // watch-timeouts and read-only chat asides all bailed above.)
    await rollupDup();
    await channelStore.append(sid, { kind: 'done', from: 'lead', taskId: rec.id, text: outcome, files: [], links: [], meta: doneMeta({ completion: true, noteOnly: true }) });
    officeLog('delivery', sid, '✅ ' + cabinName(sid) + ' finished', { event: 'delivery' });
    await clearOpenYield();
  } else if (kind === 'open-yield') {
    // ── THE REGRESSION FIX ──────────────────────────────────────────────────
    // MID-JOB YIELD: a substantive do-turn recap with NO terminal-finish declaration (no
    // deliverable sentinel of either kind, no founder-openable file) — e.g. "pushed… now watching
    // the build, I'll confirm once it's live". The turn stopped, but the worker did NOT say done.
    // Per the founder's rule this is NON-TERMINAL: leave the recap as the plain 'update' bubble the
    // tailer already streamed (do NOT roll it up, do NOT stamp a green ✅) and mark the record open
    // so assembleCubicle keeps the badge Working/Watching until a real finish lands. "Done" must
    // mean the worker SAID done — not merely that the turn ended.
    await markOpenYield();
    broadcast('task', { taskId: rec.id, sessionId: sid });
  } else {
    // Read-only chat/aside turn (or a husk with nothing to show) that reached here — the worker's
    // own words are already in the channel as a "just chatting" bubble; never stamp a green "✓
    // Done" over it. Refresh state.
    broadcast('task', { taskId: rec.id, sessionId: sid });
  }
  // STAGE 2 (dormant unless FO_ACTIVITY=1): mirror this concluded turn's ALREADY-DECIDED card kind
  // into the activity stream — role-done on a terminal finish, step on a non-terminal yield, nothing
  // on a chat aside. Reads the existing `kind`/`outcome`; adds NO decision logic. Fire-and-forget.
  recordActivity(sid, function () { const t = finishActivityEvent(kind); return t ? { taskId: rec.id, role: 'lead', who: leadWho(), type: t, label: outcome || '' } : null; });
}

/* ----------------------------------------------------------------------------
 * Results Gate — server-side glue (lib/gate is the pure decision core).
 * ------------------------------------------------------------------------- */
// HTML render is done by a hidden Electron window in the packaged app. The server runs
// as ELECTRON_RUN_AS_NODE (no BrowserWindow here), so it reaches that window over a tiny
// loopback bridge whose URL Electron main passes in as GATE_RENDER_URL. No bridge (dev /
// headless) → return null so the battery marks HTML 'amber' (honest, never a false green).
function makeHtmlRender() {
  const url = process.env.GATE_RENDER_URL;
  if (!url || typeof fetch !== 'function') return null;
  return async (filePath) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filePath }), signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined });
    return await res.json();
  };
}
// Bounded, text-only extract of a deliverable for the verifier prompt (never the raw file).
async function gateExtractFor(file) {
  const ext = String(path.extname(file.path || file.name || '')).toLowerCase();
  try {
    if (ext === '.docx') { const mammoth = require('mammoth'); const { value } = await mammoth.extractRawText({ path: file.path }); return String(value || '').slice(0, 24000); }
    if (ext === '.xlsx') { const XLSX = require('xlsx'); const wb = XLSX.readFile(file.path); return wb.SheetNames.map((n) => n + ':\n' + XLSX.utils.sheet_to_csv(wb.Sheets[n]).slice(0, 8000)).join('\n').slice(0, 24000); }
    if (['.html', '.htm', '.txt', '.md', '.csv'].includes(ext)) { const t = await fsp.readFile(file.path, 'utf8'); return t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 24000); }
  } catch { /* extract is best-effort — the deterministic battery is the real proof */ }
  return '';
}
// Shape the gate decision into the Done-card meta the channel's proof-receipt renderer reads.
function gateMetaFor(dec) {
  const v = dec.verdict || {};
  const checks = (dec.battery && dec.battery.files) || [];
  const passed = (v.criteria || []).filter((c) => c.pass === true).length;
  const total = (v.criteria || []).length;
  let headline = '';
  if (dec.decision === 'amber') {
    const firstBad = [].concat(...checks.map((f) => (f.checks || []).map((c) => ({ f: f.name, c })))).find((x) => x.c.pass === false || x.c.amber);
    headline = firstBad ? (firstBad.c.detail || (firstBad.c.id + ' could not be proven')) : 'some checks could not be proven';
  }
  return { verdict: dec.decision, passed, total, loops: dec.loops || 0, criteria: v.criteria || [], checks, headline, capHit: !!dec.capHit };
}
// Run the gate for one delivery. Returns a gate decision ('skip'|'verified'|'amber'|'rework').
// On 'rework' it posts the interim note and relaunches the worker, then returns (caller RETURNS).
async function runDeliveryGate(rec, gateFiles, parsed) {
  const contract = parsed && parsed.contract;
  rec.gate = rec.gate || {};
  if (contract && contract.criteria && !(rec.gate.criteria && rec.gate.criteria.length)) rec.gate.criteria = contract.criteria;
  let cfg = {}; try { cfg = loadOfficeConfig(); } catch { /* */ }
  if (!gate.shouldGate(rec, gateFiles, cfg)) return { decision: 'skip' };
  const sid = rec.sessionId;
  // interim "reviewing…" state — the channel never looks stalled while we check, and the
  // badge must read "{lead} reviewing", NOT a false "Done", for the whole gate window.
  const what = rec.title || (rec.task ? deriveTitle(rec.task) : '') || '';
  const gateLine = what ? ('🔎 Giving ' + what + ' a final look before I hand it over…') : '🔎 Giving it a final look before I hand it over…';
  try { await channelStore.append(sid, { kind: 'update', from: 'office', taskId: rec.id, text: gateLine, meta: { gate: 'verifying' } }); } catch { /* */ }
  // STAGE 2 (dormant unless FO_ACTIVITY=1): the pre-handover review stage, under the lead's tab.
  recordActivity(sid, () => ({ taskId: rec.id, role: 'lead', who: leadWho(), type: 'review', stage: 'verifying', label: gateLine }));
  // Persist the transient 'verifying' flag (+ timestamp for the TTL) so assembleCubicle derives
  // raw status 'verifying' → founder-facing 'reviewing', overriding 'done' until the gate exits.
  const verifyStartedAt = Date.now();
  // Hand the window off from 'settling' (deciding) to 'verifying' (reviewing) in ONE step: set
  // verifying and clear settling together so deriveGateStatus reads exactly one state and the
  // badge goes settling→reviewing cleanly, with no settling→reviewing→settling churn.
  rec.gate.verifying = true; rec.gate.verifyingAt = verifyStartedAt; rec.gate.settling = false;
  await withTasks((cur) => { const r = cur.find((x) => x.id === rec.id); if (r) { r.gate = r.gate || {}; r.gate.verifying = true; r.gate.verifyingAt = verifyStartedAt; r.gate.settling = false; } }).catch(() => {});
  broadcast('task', { sessionId: sid });
  try {
    const deps = {
      cfg,
      htmlRender: makeHtmlRender(),
      fetchImpl: (typeof fetch === 'function' ? fetch : null),
      callOneShot: (prompt, opts) => engine.oneShot(prompt, opts),
      extractFor: gateExtractFor,
      timeoutMs: 60 * 1000, // the verifier's own LLM self-limit (defense in depth under the hard cap below)
    };
    // FAIL-OPEN hard timeout: if the gate (esp. the headless-chrome render, which has no internal
    // timeout) wedges, resolve to an honest AMBER so the delivery card still posts WITH the files
    // rather than hanging the finish. runGate never throws, so the only risk it adds is a hang —
    // this race removes it. The losing runGate leg may finish later in the background (harmless).
    const timeoutDec = { decision: 'amber', verdict: { overall: 'amber', criteria: [], fixes: [] }, battery: { files: [] }, loops: rec.gate.loops || 0, reason: 'gate-timeout' };
    let gateTimer = null;
    const dec = await Promise.race([
      gate.runGate(rec, gateFiles, deps),
      new Promise((resolve) => { gateTimer = setTimeout(() => resolve(timeoutDec), GATE_HARD_TIMEOUT_MS); }),
    ]);
    if (gateTimer) clearTimeout(gateTimer);
    if (dec.decision === 'rework') {
      const nextLoops = (rec.gate.loops || 0) + 1;
      rec.gate.loops = nextLoops;
      await withTasks((cur) => { const r = cur.find((x) => x.id === rec.id); if (r) { r.gate = r.gate || {}; r.gate.criteria = rec.gate.criteria; r.gate.loops = nextLoops; } }).catch(() => {});
      try { await channelStore.append(sid, { kind: 'update', from: 'office', taskId: rec.id, text: '↩ The quality check found an issue — the team is fixing it…', meta: { gate: 'reworking', loop: nextLoops } }); broadcast('task', { sessionId: sid }); } catch { /* */ }
      // STAGE 2 (dormant unless FO_ACTIVITY=1): the send-back → fix loop, under the lead's tab.
      recordActivity(sid, () => ({ taskId: rec.id, role: 'lead', who: leadWho(), type: 'review', stage: 'reworking', label: 'The quality check found an issue — the team is fixing it.', meta: { loop: nextLoops } }));
      const fixMsg = 'GATE REWORK (round ' + nextLoops + ' of ' + gate.MAX_LOOPS + '). An automated quality check on your deliverable found issues. Fix ONLY these, then finish and re-declare the deliverable with @@DELIVERABLES@@:\n' + (dec.fixes || []).map((f, i) => (i + 1) + '. ' + f).join('\n');
      try { await relaunchRec(rec.id, fixMsg, 'auto'); } catch { /* relaunch failed — next finish will re-evaluate and amber at the cap */ }
      return dec;
    }
    // verified / amber → persist loops + verdict for the done card.
    await withTasks((cur) => { const r = cur.find((x) => x.id === rec.id); if (r) { r.gate = r.gate || {}; r.gate.criteria = rec.gate.criteria; r.gate.loops = rec.gate.loops || 0; r.gate.verdict = dec.decision; } }).catch(() => {});
    // STAGE 2 (dormant unless FO_ACTIVITY=1): the review OUTCOME (pass / amber), under the lead's tab.
    // Reads the already-computed dec.decision for the payload only — adds no decision logic.
    recordActivity(sid, () => ({ taskId: rec.id, role: 'lead', who: leadWho(), type: 'review', stage: (dec.decision === 'amber' ? 'amber' : 'pass'), label: (dec.decision === 'amber' ? 'Reviewed — one thing to flag before hand-over.' : 'Review passed — ready to hand over.'), meta: { verdict: dec.decision, loops: rec.gate.loops || 0 } }));
    return dec;
  } finally {
    // Clear the verifying flag at EVERY exit (verified / amber / rework / thrown) so the channel
    // leaves "reviewing" the instant the gate is done — never stranded, even on a crash.
    rec.gate.verifying = false;
    await withTasks((cur) => { const r = cur.find((x) => x.id === rec.id); if (r && r.gate) { r.gate.verifying = false; } }).catch(() => {});
    broadcast('task', { sessionId: sid });
  }
}
// First plain sentence of a scrubbed outcome — a tight completion line, not a paragraph.
function firstOutcomeSentence(s) {
  const line = String(s || '').split('\n').map((x) => x.trim()).find(Boolean) || '';
  if (!line) return '';
  const m = line.match(/^[\s\S]*?[.!?](?=\s|$)/);
  let out = (m ? m[0] : line).trim();
  if (out.length > 240) out = out.slice(0, 237).trim() + '…';
  return out;
}

// Proactive-comms backstop (findings 3/6): the channel must never go silent for long while
// a task is actually running. If a busy office cabin hasn't posted anything for a few
// minutes, synthesize ONE plain heartbeat so the founder always knows work is still moving.
// (The worker's OWN @@STATUS@@ heartbeats are preferred; this only fills a real silence.)
const HEARTBEAT_SILENCE_MS = 3 * 60 * 1000;
const lastSynthAt = new Map(); // sid -> ts of our last synthetic heartbeat
async function maybeSynthHeartbeats(cubicles) {
  const now = Date.now();
  const live = new Set();
  for (const c of cubicles) {
    live.add(c.sessionId);
    if (!c.isLaunched || c.status !== 'on-it') continue; // only actively-running office cabins
    if (now - (lastSynthAt.get(c.sessionId) || 0) < HEARTBEAT_SILENCE_MS) continue; // throttle
    let recent; try { recent = await channelStore.list(c.sessionId, { limit: 1 }); } catch { continue; }
    const lastMsg = recent && recent[recent.length - 1];
    // Never let a heartbeat be the word AFTER a terminal/decision card. If the channel's last
    // message is a completion/delivery/question/blocked/failure, the state is already stated
    // in plain words — a "still on it" line would contradict it.
    if (lastMsg && ['done', 'delivery', 'question', 'blocked', 'failed'].includes(lastMsg.kind)) continue;
    const lastTs = lastMsg ? (lastMsg.ts || 0) : (c.startedAt || 0);
    if (now - lastTs < HEARTBEAT_SILENCE_MS) continue; // it spoke recently — no synth needed
    lastSynthAt.set(c.sessionId, now);
    try { await channelStore.append(c.sessionId, { kind: 'heartbeat', from: 'lead', text: 'Still on it — your team is working through this. I’ll post the moment there’s something to show or decide.', meta: { heartbeat: true, synthetic: true } }); } catch { /* */ }
  }
  for (const sid of [...lastSynthAt.keys()]) if (!live.has(sid)) lastSynthAt.delete(sid);
}

async function collectOfficeUncached() {
  await ensureIndexFresh();

  // 1) Interactive CLI sessions — the founder's OWN terminal `claude` windows. The
  //    office showcases work IT launched, not the founder's terminals (those are right
  //    there in the terminal). Off by default; opt in via office.json { showTerminals:true }.
  let interactive = [];
  if (loadOfficeConfig().showTerminals === true) {
    let sessionFiles = [];
    try { sessionFiles = (await fsp.readdir(SESSIONS_DIR)).filter((f) => f.endsWith('.json')); } catch { /* none */ }
    interactive = (await Promise.all(sessionFiles.map(async (sf) => {
      let s; try { s = JSON.parse(await fsp.readFile(path.join(SESSIONS_DIR, sf), 'utf8')); } catch { return null; }
      if (!s || !s.sessionId) return null;
      if (!(await sessionAlive(s.pid))) return null;
      return assembleCubicle({ sessionId: s.sessionId, pid: s.pid, cwd: s.cwd, status: s.status || 'idle', sessionName: s.name, startedAt: s.startedAt, terminal: true });
    }))).filter(Boolean);
  }

  // 2) Launched task cubicles (from our registry). Build from a snapshot; do NOT
  //    save the snapshot back (it may be stale after awaits) — persist changes
  //    atomically below via withTasks, merging by id.
  const snapshot = loadTasks();
  const now = Date.now();
  const liveMap = new Map();
  const launched = (await Promise.all(snapshot.map(async (rec) => {
    // Infrastructure records (the remote-control gateway) and anything the office
    // didn't itself launch are not cabins — they never appear on the floor.
    if (rec.infra || rec.archived || rec.launchedBy !== 'fleetview') return null;
    // A live cabin's PROCESS stays alive even when it's idle/done, so its headline
    // state comes from the live worker (busy vs idle), not pid-liveness.
    const lw = rec.live ? livePool.get(rec.sessionId) : null;
    const liveAlive = !!(lw && lw.state !== 'exited');
    const alive = liveAlive || await sessionAlive(rec.pid);
    liveMap.set(rec.id, alive);
    // A task that finished but still needs the founder's approval WAITS — it is
    // never retired and shows as "review", not "done".
    const awaitingReview = !alive && rec.needsApproval && rec.stage !== 'approved' && !rec.stoppedAt;
    const finishedAt = alive ? null : (rec.finishedAt || rec.stoppedAt || now);
    // Lifecycle: MANUAL cubicles stay put until the founder closes them (they finish
    // by SHOWING their result). Only SCHEDULED runs auto-close once they're done.
    if (!alive && !awaitingReview && rec.fromSchedule && (now - finishedAt) > DONE_TASK_GRACE_MS) return null;
    let status;
    // Chat-first cabin that hasn't been told "go" yet: a worker was never spawned (pid null),
    // so it must NOT read as a snag or a false "done" — it's simply waiting to chat.
    if (rec.chatFirst && !rec.pid) status = 'chat';
    else if (liveAlive) status = lw.state === 'busy' ? 'busy' : (lw.turns >= 1 ? 'done' : 'busy');
    else status = alive ? 'busy' : (rec.interrupted ? 'interrupted' : (awaitingReview ? 'review' : (rec.failed ? 'failed' : 'done')));
    return assembleCubicle({
      sessionId: rec.sessionId, pid: rec.pid, cwd: rec.dir, name: prettifyFolder(rec.dir), live: !!rec.live,
      status, isLaunched: true, taskId: rec.id, needsApproval: rec.needsApproval, stage: rec.stage,
      taskMode: rec.mode || 'justdoit', founderDone: rec.founderDone || null, stoppedAt: rec.stoppedAt || null,
      permissionMode: rec.permissionMode, team: rec.team, startedAt: rec.startedAt,
      title: rec.title, model: rec.model, effort: rec.effort, goal: rec.goal || null,
      remoteOn: !!(rec.remotePid && pidAlive(rec.remotePid)), remoteUrl: rec.remoteUrl || null,
      liveStatus: lw ? lw.badge : null, gate: rec.gate || null, task: rec.task || null,
    });
  }))).filter(Boolean);

  // HELD tasks: process ended, but the cabin's LAST word was an in-progress @@STATUS@@
  // heartbeat, so assembleCubicle kept it on-it (rawStatus 'busy') even though its pid is
  // dead. That means a long/background job it kicked off is STILL running and the deliverable
  // is NOT in — so this pass must NOT stamp it finished (which would fire a false "Done").
  // A SESSION is live this pass if ANY of its records has a live worker/pid. A session
  // accumulates one record per resume, and ALL of them read the SAME shared transcript for
  // rawStatus — so while the session is genuinely working (newest record alive, lead posting
  // an @@STATUS@@ heartbeat), an OLDER dead sibling record would read rawStatus 'busy' off that
  // same live tail and be mis-flagged HELD, then fire a FALSE "background job never reported
  // back" banner (once per stale sibling → the duplicate). Exclude any record whose session is
  // live elsewhere: HELD is only meaningful when NOTHING for the session is still running.
  const liveSessions = new Set();
  for (const rec of snapshot) if (liveMap.get(rec.id) === true && rec.sessionId) liveSessions.add(rec.sessionId);
  const heldIds = new Set();
  for (const c of launched) {
    if (c.isLaunched && c.taskId && liveMap.get(c.taskId) === false && c.rawStatus === 'busy' && !liveSessions.has(c.sessionId)) heldIds.add(c.taskId);
  }

  // Stamp finishedAt on newly-dead tasks and garbage-collect past-grace records,
  // merging into the current on-disk array so concurrent launches survive.
  const justFinished = []; // recs that transitioned dead this pass (broadcast + announce AFTER the mutex)
  const justInterrupted = []; // recs that died mid-turn this pass (needs-attention, NOT a delivery)
  const justLimitHit = []; // recs paused because Claude usage/rate-limit ran out (calm, no try-again)
  const finishCandidates = []; // ids that crossed the debounce; real-completion vs mid-turn resolved async below
  const watchFiredSessions = new Set(); // one watch-timeout banner per session — never one per dead sibling record
  if (liveMap.size) await withTasks((current) => {
    for (let i = current.length - 1; i >= 0; i--) {
      const rec = current[i];
      if (!liveMap.has(rec.id)) continue; // added concurrently — leave it
      const alive = liveMap.get(rec.id);
      const awaitingReview = rec.needsApproval && rec.stage !== 'approved';
      // A chat-first cabin waiting on "go" has no worker (pid null) — it never "finished",
      // so don't stamp finishedAt or fire a phantom delivery announcement for it.
      if (alive) {
        // Self-heal a FALSE finish: a genuinely-running worker must never carry finishedAt. A
        // transient !alive blip (pid race around spawn/resume/office-restart) could wrongly stamp
        // it and fire a phantom "Done" mid-task; clear it so the task reads busy and its REAL
        // completion still fires later (a stale finishedAt would otherwise suppress the true card).
        if (rec.finishedAt) rec.finishedAt = null;
        if (rec.deadSince) rec.deadSince = null;
        // A transient dead-blip may have pre-armed the settling hold above; a worker that's alive
        // again is not finishing, so clear it (base status is 'busy' here, which settling never
        // masks anyway — this just avoids a stale flag riding into the next real finish).
        if (rec.gate && rec.gate.settling) rec.gate.settling = false;
        if (rec.interrupted) rec.interrupted = false; // running again → it's no longer stalled mid-turn
        if (rec.watchSince) rec.watchSince = null; // resumed/live again → clear any background-watch hold
        if (rec.watchTimedOut) rec.watchTimedOut = false; // fresh run: don't re-post a stale stall snag
      } else if (heldIds.has(rec.id) && !rec.stoppedAt && !rec.chat) {
        // HELD: the worker's process ended on a "still running" @@STATUS@@ heartbeat — a
        // long/background job it started is NOT done yet. Never stamp finishedAt here (that
        // would fire a false "Done"); keep it on-it. Only if the backgrounded work never
        // reports a real completion within the watch window do we surface needs-attention.
        rec.deadSince = null;
        if (!rec.watchSince) rec.watchSince = now;
        else if (now - rec.watchSince >= WATCH_MAX_MS && !watchFiredSessions.has(rec.sessionId)) {
          watchFiredSessions.add(rec.sessionId);
          rec.watchTimedOut = true; rec.failed = true;
          rec.finishedAt = rec.stoppedAt || now; rec.watchSince = null;
          justFinished.push({ ...rec });
        }
      } else if (!rec.finishedAt && !rec.interrupted && !rec.limitHit && !awaitingReview && !(rec.chatFirst && !rec.pid)) {
        if (rec.watchSince) rec.watchSince = null; // it ended on a real completion, not a heartbeat
        // Debounce: require the worker to read dead across a short confirm window (≥2 polls)
        // before finishing — one blip must NOT fire a premature "Done" while it's still working.
        // We no longer stamp finishedAt HERE: whether this death is a real completion or a
        // mid-turn crash needs an async transcript read, so flag it a finish CANDIDATE and let
        // the post-mutex pass below decide (deliver vs mark interrupted). deadSince stays set so
        // a candidate not yet resolved simply re-qualifies next poll.
        // PRE-ARM settling on the NON-LIVE / dead-process path THE INSTANT the pid first reads
        // dead (same poll that assembleCubicle at ~7249 first derives a 'done'-leaning base from
        // alive===false) — NOT only at finishCandidate resolution below. Without this, a non-live
        // / Codex finish spends the whole ≥FINISH_CONFIRM_MS debounce window returning founder-
        // facing 'done' (premature delivered notification + done→reviewing flash) before settling
        // is set. Arming it here closes that window so this path matches the live-turn guarantee:
        // there is NO poll in which a finishing task reads 'done' before settling (or verifying)
        // holds it. If the candidate later resolves to interrupted/limit (a non-'done' base),
        // deriveGateStatus passes that base through untouched (settling only ever masks a clean
        // 'done'), and those branches clear the flag anyway; the short TTL is the last self-heal.
        if (!rec.deadSince) { rec.deadSince = now; rec.gate = rec.gate || {}; if (!rec.gate.settling) { rec.gate.settling = true; rec.gate.settlingAt = now; } }
        else if (now - rec.deadSince >= FINISH_CONFIRM_MS) finishCandidates.push(rec.id);
      }
      // Only scheduled runs are garbage-collected; manual cubicles persist until closed.
      if (rec.finishedAt && !awaitingReview && rec.fromSchedule && (now - rec.finishedAt) > DONE_TASK_GRACE_MS) current.splice(i, 1);
    }
  });
  // Resolve finish CANDIDATES: only a REAL completion may deliver. A worker that vanished
  // abnormally (killed by a signal / non-zero exit) OR whose transcript ends mid-turn (the
  // single-turn process outlived its work) must NEVER stamp a false "Done" — mark it
  // interrupted (resumable, needs-attention) instead. A founder-initiated stop or a read-only
  // side-chat is benign and still finishes cleanly (announceDelivery's own guards handle it).
  if (finishCandidates.length) {
    const verdict = new Map();
    for (const id of finishCandidates) {
      const rec = loadTasks().find((t) => t.id === id); if (!rec || rec.finishedAt || rec.interrupted || rec.limitHit) continue;
      const benign = !!rec.stoppedAt || !!rec.chat;
      let abnormal = false, limitHit = false, resetTime = null;
      if (!benign) {
        const killed = !!rec.exitSignal;
        let crashed = typeof rec.exitCode === 'number' && rec.exitCode !== 0;
        // Codex kill/restart-then-resume race: the losing duplicate writer exits non-zero with the
        // "already has an active writer" (-32600) signature while the winner finished the work and
        // wrote a clean result. That exit is a lock conflict, not a failure — if the transcript did
        // NOT end mid-turn (a real completion is present), the task genuinely finished, so this exit
        // code must not veto the Done card. (The reap-before-resume above makes this rare; this is
        // the deterministic backstop that guarantees a clean Done card when work + files completed.)
        if (crashed && isThreadWriterConflict(rec.errTail)) {
          let endedMid = true; try { endedMid = await endedMidTurn(rec.sessionId, rec.dir); } catch { endedMid = true; }
          if (!endedMid) crashed = false;
        }
        let mid = false;
        if (!killed && !crashed) { try { mid = await endedMidTurn(rec.sessionId, rec.dir); } catch { mid = false; } }
        abnormal = killed || crashed || mid;
        // Before defaulting an abnormal exit to a generic "interrupted", ask WHY it died: a
        // Claude usage/rate-limit exhaustion is a distinct, calm state — not a broken drop.
        if (abnormal) { try { const u = await detectUsageLimit(rec); if (u.hit) { limitHit = true; resetTime = u.resetTime; } } catch { /* */ } }
      }
      verdict.set(id, { abnormal, limitHit, resetTime });
    }
    if (verdict.size) await withTasks((current) => {
      for (const [id, v] of verdict) {
        const rec = current.find((x) => x.id === id);
        if (!rec || rec.finishedAt || rec.interrupted || rec.limitHit) continue;
        if (v.limitHit) {
          // Usage ran out. Park it — NOT interrupted, NOT finished — so the founder never sees a
          // "Try again / Have someone look" snag. The task stays resumable and picks back up when
          // usage resets (or when the founder replies in the channel).
          rec.limitHit = true; rec.limitResetTime = v.resetTime || null; rec.deadSince = null;
          if (rec.gate && rec.gate.settling) rec.gate.settling = false; // not a finish → release the pre-armed hold
          justLimitHit.push({ ...rec });
          // WP-23: a hard exhaustion with no known reset window → office read-only until re-auth/reset.
          if (!v.resetTime) enterReadOnlyMode('limit');
        } else if (v.abnormal) {
          rec.interrupted = true; rec.deadSince = null; rec.interruptedAt = now; // stamp for supervisor auto-resume backoff
          if (rec.gate && rec.gate.settling) rec.gate.settling = false; // mid-turn crash, not a finish → release the pre-armed hold
          rec.needsRestart = (rec.resumeAttempts || 0) >= 2; // two resumes already failed → point at a clean Restart
          justInterrupted.push({ ...rec });
        } else {
          // PRE-ARM the settling hold ATOMICALLY with finishedAt (same reason as the live-turn
          // path): the instant this genuine completion is stamped — before the fire-and-forget
          // announceDelivery and before any poll observes it — hold a clean 'done' as working so
          // the review gate (or a true Done card) is the FIRST thing the founder sees, never a
          // premature 'done' + delivered notification.
          rec.finishedAt = rec.stoppedAt || now; rec.deadSince = null; rec.gate = rec.gate || {}; rec.gate.settling = true; rec.gate.settlingAt = now; justFinished.push({ ...rec });
        }
      }
    });
  }
  for (const rec of justFinished) {
    broadcast('task', { taskId: rec.id, sessionId: rec.sessionId });
    announceDelivery(rec).catch((e) => console.error('announceDelivery failed for', rec.id, e && e.message));
    writeFounderSummary(rec).catch(() => {}); // bounded memory: leave a one-line ultra-note
  }
  for (const rec of justInterrupted) {
    broadcast('task', { taskId: rec.id, sessionId: rec.sessionId });
    announceInterrupted(rec).catch((e) => console.error('announceInterrupted failed for', rec.id, e && e.message));
  }
  for (const rec of justLimitHit) {
    broadcast('task', { taskId: rec.id, sessionId: rec.sessionId });
    announceLimitHit(rec).catch((e) => console.error('announceLimitHit failed for', rec.id, e && e.message));
  }

  // A launched -p session also registers in ~/.claude/sessions, so it can appear
  // in both lists. Dedupe by sessionId, preferring the richer launched record.
  const bySession = new Map();
  for (const c of launched) bySession.set(c.sessionId, c);
  for (const c of interactive) if (!bySession.has(c.sessionId)) bySession.set(c.sessionId, c);
  // Drop cabins the founder dismissed (hidden by sessionId). Prune the dismiss
  // list down so it can't grow without bound: forget a dismissal once its
  // session has truly been gone for a grace period (a transient poll miss on a
  // still-running session must not un-hide it).
  const dismissed = loadDismissed();
  const dismissedKeys = Object.keys(dismissed);
  if (dismissedKeys.length) {
    const seen = new Set(bySession.keys());
    let changed = false;
    for (const id of dismissedKeys) {
      if (!seen.has(id) && (now - (dismissed[id] || 0)) > 60000) { delete dismissed[id]; changed = true; }
      else bySession.delete(id);
    }
    if (changed) saveJSON(DISMISSED_FILE, dismissed);
  }
  // The office showcases autonomous WORK, not the founder's own terminal sessions —
  // those are already right there in the terminal they typed `claude` into. Only
  // cabins the office itself launched (New Task, schedules) appear here, unless the
  // founder opted terminals in via office.json { showTerminals:true }.
  const showTerminals = loadOfficeConfig().showTerminals === true;
  const cubicles = [...bySession.values()].filter((c) => c.isLaunched || showTerminals);

  // Apply cubicle names and attach each cubicle's task queue. A founder-set name (its own
  // store) ALWAYS wins over the auto/derived name, so a rename survives new work + refresh.
  const names = loadNames();
  const fnames = loadFounderNames();
  const queue = loadJSON(QUEUE_FILE, {});
  for (const c of cubicles) {
    if (fnames[c.sessionId]) c.name = fnames[c.sessionId];
    else if (names[c.sessionId]) c.name = names[c.sessionId];
    c.queued = (Array.isArray(queue[c.sessionId]) ? queue[c.sessionId] : []).map((q) => ({ id: q.id, title: q.title }));
  }

  // Prune caches down to live transcripts.
  const liveIds = new Set(cubicles.map((c) => c.sessionId));
  const livePaths = new Set([...liveIds].map((id) => projectIndex.map.get(id)).filter(Boolean));
  for (const p of transcriptCache.keys()) if (!livePaths.has(p)) transcriptCache.delete(p);

  cubicles.sort((a, b) => {
    const rank = (c) => (c.status === 'on-it' ? 0 : c.status === 'reviewing' ? 1 : c.status === 'needs-you' ? 2 : c.status === 'done' ? 4 : 3);
    const byRank = rank(a) - rank(b);
    if (byRank) return byRank;
    return (b.lastActivityMs || 0) - (a.lastActivityMs || 0);
  });

  // Diff cabin statuses vs the previous scan → push a `status` event per change and a
  // single `office` event when the roster/statuses shifted (drives push-freshness so
  // clients stop polling /api/office themselves).
  diffAndBroadcastOffice(cubicles);
  // Keep the channel alive with a plain heartbeat if a running cabin has gone quiet.
  maybeSynthHeartbeats(cubicles).catch(() => {});

  // Surface Claude ACCOUNT auth so the client can offer one-click re-login when signed out.
  if (Date.now() - authState.at > AUTH_TTL) claudeAuthStatus(true).catch(() => {}); // non-blocking refresh
  return {
    generatedAt: Date.now(), host: os.hostname(), defaultDir: HOME,
    appVersion: APP_VERSION,
    auth: authSnapshot(),
    counts: {
      cubicles: cubicles.length,
      people: cubicles.reduce((n, c) => n + c.headcount, 0),
      active: cubicles.reduce((n, c) => n + c.people.filter((p) => p.state === 'active').length, 0),
      agents: cubicles.reduce((n, c) => n + c.people.filter((p) => !p.isLead).length, 0),
    },
    cubicles,
  };
}

// Previous per-cabin status + roster signature, so a scan can push only what changed.
const lastStatusBySid = new Map();
let officeRev = 0;
function diffAndBroadcastOffice(cubicles) {
  let changed = false;
  const seen = new Set();
  for (const c of cubicles) {
    seen.add(c.sessionId);
    const prev = lastStatusBySid.get(c.sessionId);
    if (prev !== c.status) { lastStatusBySid.set(c.sessionId, c.status); broadcast('status', { sessionId: c.sessionId, status: c.status }); changed = true; }
  }
  for (const sid of [...lastStatusBySid.keys()]) if (!seen.has(sid)) { lastStatusBySid.delete(sid); changed = true; } // cabin left
  if (changed) broadcast('office', { rev: ++officeRev });
}

// A 2s single-flight cache in front of collectOfficeUncached. Under the SSE storm
// (before Phase 0) every event refetched /api/office AND /api/channel, each a full
// office rescan; the cache collapses concurrent/bursty reads to one scan per 2s.
// Pass force=true when you need a fresh scan (the maintenance interval, status diffs).
let officeCache = { t: 0, data: null, inflight: null };
async function collectOffice(force) {
  if (!force && officeCache.data && Date.now() - officeCache.t < 2000) return officeCache.data;
  if (officeCache.inflight) return officeCache.inflight;
  officeCache.inflight = collectOfficeUncached()
    .then((d) => { officeCache = { t: Date.now(), data: d, inflight: null }; return d; })
    .catch((e) => { officeCache.inflight = null; throw e; });
  return officeCache.inflight;
}

/* ----------------------------------------------------------------------------
 * TASK SUPERVISOR — the durable fix for the v0.2.1 "task hangs" bug.
 *
 * collectOffice (reconcile) is a DETECTOR: it renders state and marks a dead-mid-turn
 * worker `interrupted`, a heartbeat-yield `watchSince`, etc. It never ACTED on its own —
 * an interrupted task just waited for a human, a frozen-but-alive worker was invisible, and
 * a HELD task sat 30 min before failing. That waiting IS the hang users reported.
 *
 * This supervisor is the ACTOR. On a slow cadence it asks the pure planner (lib/supervisor.js)
 * one question per task — "given what's actually true right now, what's the ONE recovery move?"
 * — and performs it: auto-resume an interrupted task (no founder reply required), kill+resume a
 * frozen worker, or nudge a HELD task to finish its background job. The founder replying still
 * works exactly as before; it's just no longer REQUIRED for progress. Server restart is covered
 * for free: after a reboot the old pids are dead, reconcile marks live tasks interrupted, and the
 * supervisor auto-resumes them via a fresh detached `--resume`.
 * ------------------------------------------------------------------------- */
const SUPERVISE_MS = 20 * 1000;          // cadence of the recovery sweep (well under any backoff)
const SUPERVISE_THRESHOLDS = {           // prod thresholds (see lib/supervisor DEFAULTS for rationale)
  stallMs: 20 * 60 * 1000,               // alive-but-silent this long = frozen (safely above notarization)
  heldContinueMs: 2 * 60 * 1000,         // auto-continue a heartbeat-yield after 2 min, not 30
  openYieldContinueMs: 2 * 60 * 1000,    // auto-continue a cleanly-ended-but-unfinished yield after 2 min
  resumeBackoff: [5 * 1000, 30 * 1000, 2 * 60 * 1000, 5 * 60 * 1000],
  maxResumes: 5,
};
const SUPERVISE_TURN_FLOOR_MS = 45 * 1000; // never watchdog a worker that only just started this turn

// ms since a session's transcript last changed (its liveness proof for the stall watchdog),
// or null when we can't read it — the planner treats null as "never kill blind".
async function transcriptSilenceMs(rec, now) {
  try {
    let file = await transcriptPathFor(rec.sessionId);
    if (!file && rec.dir) file = engine.paths.transcriptFor(rec.dir, rec.sessionId);
    if (!file) return null;
    const st = await fsp.stat(file);
    return Math.max(0, now - st.mtimeMs);
  } catch { return null; }
}

// SELF-HEAL for a STRANDED gate (Option B, fail-open). announceDelivery runs the pre-handover
// gate SYNCHRONOUSLY and posts the deliverable card only at its tail. If that pass is interrupted
// — the server restarts mid-gate (a fresh build relaunch), or the gate escapes its finally — the
// record is left finishedAt + gate.verifying=true with NO delivery card ever posted, and the
// verifying-TTL only flips the BADGE to done (the "Done but no deliverables" bug). Detect that
// stranded state (verifying flag stuck PAST its TTL, worker dead, no terminal card yet for this
// cycle) and RE-RUN announceDelivery so the worker's declared files finally attach. The hard gate
// timeout above guarantees the re-run resolves (amber fail-open) instead of hanging; announceDelivery's
// own per-cycle dedup makes this safe to call repeatedly — it can NEVER double-post a card.
// Founder-stopped / chat / answer-only records are untouched: a stop never sets verifying (and we
// skip stoppedAt anyway), and an answer-only turn produces no gate files so verifying is never set
// — so this cannot resurrect a stopped task or staple a stale file onto a no-deliverable answer.
async function healStrandedGates(now) {
  let recs; try { recs = loadTasks(); } catch { return; }
  for (const rec of recs) {
    if (!rec || rec.infra || rec.archived || rec.launchedBy !== 'fleetview') continue;
    if (!rec.finishedAt || rec.stoppedAt || rec.chat) continue;
    const g = rec.gate || {};
    // Stranded = verifying SET but older than the TTL. A live gate is still within TTL → leave it.
    if (!(g.verifying && g.verifyingAt && (now - g.verifyingAt) >= GATE_VERIFY_TTL_MS)) continue;
    // Never touch a still-running worker — the turn isn't actually over.
    const lw = rec.live ? livePool.get(rec.sessionId) : null;
    if ((lw && lw.state !== 'exited') || await sessionAlive(rec.pid)) continue;
    // Already delivered this cycle? Then it's just a stale flag → clear the badge, don't re-run.
    const cycle = rec.turnFinishedAt || rec.finishedAt || 0;
    let delivered = false;
    try {
      const recent = await channelStore.list(rec.sessionId, { limit: 60 });
      delivered = recent.some((m) => (m.kind === 'delivery' || m.kind === 'done' || (m.kind === 'system' && m.meta && m.meta.snag)) && m.taskId === rec.id && (m.meta && m.meta.cycle) === cycle);
    } catch { /* */ }
    await withTasks((cur) => { const r = cur.find((x) => x.id === rec.id); if (r && r.gate) r.gate.verifying = false; }).catch(() => {});
    if (rec.gate) rec.gate.verifying = false; // keep the in-memory copy we pass to announceDelivery consistent
    broadcast('task', { sessionId: rec.sessionId });
    if (delivered) continue; // stale flag over an already-posted card → badge cleared, nothing more to do
    officeLog('snag', rec.sessionId, '🩹 ' + cabinName(rec.sessionId) + ' delivery was interrupted mid-check — surfacing the file now', { event: 'snag' });
    await announceDelivery(rec).catch((e) => console.error('heal announceDelivery failed', rec.id, e && e.message));
  }
}

let supervising = false;
async function superviseTasks() {
  if (supervising) return; // single-flight — a slow resume must not overlap the next sweep
  supervising = true;
  try {
    try { if (getOfficeState() === 'read-only') return; } catch { /* */ } // office parked (usage/auth) → don't relaunch
    const now = Date.now();
    const recs = loadTasks().filter((r) => r && !r.infra && !r.archived && r.launchedBy === 'fleetview');
    for (const rec of recs) {
      // Observe the true runtime facts the planner needs.
      const lw = rec.live ? livePool.get(rec.sessionId) : null;
      const liveAlive = !!(lw && lw.state !== 'exited');
      const alive = liveAlive || await sessionAlive(rec.pid);
      // HELD = pid dead but its last word was an in-progress @@STATUS@@ heartbeat (watchSince set
      // by reconcile). turnAge guards a fresh launch; silence drives the stall watchdog.
      const held = !alive && !!rec.watchSince;
      const heldWatchMs = rec.watchSince ? now - rec.watchSince : null;
      // OPEN-YIELD = pid dead but the concluding do-turn was a MID-JOB YIELD (announceDelivery
      // set rec.openYield: substantive recap, NO terminal finish/handback/ask/blocked, not a chat
      // aside). openYieldAt stamps when the marker was set; the hold runs off that.
      const openYield = !alive && !!rec.openYield;
      const openYieldWatchMs = rec.openYieldAt ? now - rec.openYieldAt : null;
      const turnAgeMs = rec.turnStartedAt ? now - rec.turnStartedAt : 0;
      const silentMs = (alive && turnAgeMs >= SUPERVISE_TURN_FLOOR_MS) ? await transcriptSilenceMs(rec, now) : null;

      const plan = planTaskRecovery(rec, { now, alive, silentMs, turnAgeMs, held, heldWatchMs, openYield, openYieldWatchMs, thresholds: SUPERVISE_THRESHOLDS });
      if (plan.action === 'none') continue;

      try {
        if (plan.action === 'stall-kill-resume') {
          // Frozen worker: tear it down, mark interrupted, let the SAME sweep resume it.
          officeLog('snag', rec.sessionId, '🩺 ' + cabinName(rec.sessionId) + ' looked frozen — restarting it', { event: 'snag' });
          if (liveAlive) retireLive(rec.sessionId);
          if (rec.pid) { try { process.kill(-rec.pid, 'SIGKILL'); } catch { try { process.kill(rec.pid, 'SIGKILL'); } catch { /* gone */ } } }
          await withTasks((cur) => { const r = cur.find((x) => x.id === rec.id); if (r) { r.interrupted = true; r.interruptedAt = now; r.deadSince = null; r.watchSince = null; } });
          await relaunchRec(rec.id, 'Continue.', 'auto').catch((e) => { if (!e.resumeRace) console.error('stall-resume failed', rec.id, e.message); });
        } else if (plan.action === 'held-continue') {
          await relaunchRec(rec.id, plan.message, 'auto').catch((e) => { if (!e.resumeRace) console.error('held-continue failed', rec.id, e.message); });
        } else if (plan.action === 'open-yield-continue') {
          // Cleanly ended but unfinished, not waiting on the founder → re-pump to completion.
          // COUNT the attempt (resumeAttempts) so the planner's maxResumes ceiling + needsRestart
          // gate bound it exactly like the interrupted path — a task that genuinely can't progress
          // stops auto-looping after the cap and waits for the founder. CLEAR the open-yield marker
          // here (relaunchRec clears it too) so a fresh yield + full hold is required before this can
          // fire again — the dead-only + 2-min hold + per-turn gating keep token spend bounded.
          await withTasks((cur) => { const r = cur.find((x) => x.id === rec.id); if (r) { r.resumeAttempts = (r.resumeAttempts || 0) + 1; r.openYield = false; r.openYieldAt = null; } });
          await relaunchRec(rec.id, plan.message, 'auto').catch((e) => { if (!e.resumeRace) console.error('open-yield-continue failed', rec.id, e.message); });
        } else if (plan.action === 'resume') {
          // Auto-resume an interrupted task — the fix for the dominant hang. relaunchRec prepends
          // the "pick up where you stopped" instruction and counts the attempt; needsRestart
          // (set by reconcile at >=2 failures) is what eventually hands it back to the founder.
          await relaunchRec(rec.id, 'Continue.', 'auto').catch((e) => { if (!e.resumeRace) console.error('auto-resume failed', rec.id, e.message); });
        }
      } catch (e) { console.error('supervise action failed', rec.id, e && e.message); }
    }
    // Option B: after the recovery planner, surface any deliverable stranded by an interrupted gate
    // (server restart mid-check / gate escape). Runs on this same cadence + ~8s after boot = startup.
    await healStrandedGates(now).catch((e) => console.error('healStrandedGates failed:', e && e.message));
  } catch (e) { console.error('superviseTasks failed:', e && e.message); }
  finally { supervising = false; }
}

/* ----------------------------------------------------------------------------
 * Usage — the founder's Claude SUBSCRIPTION usage (never a dollar bill). Runs the
 * Claude Code `/usage` slash command headlessly and parses its human-readable
 * output into structured percent-used bars, reset times, and the subagent
 * breakdown. Any dollar-cost line the CLI might print is stripped on the way in —
 * the office shows subscription usage only, never an API cost.
 * ------------------------------------------------------------------------- */
function parseUsageText(text) {
  const out = { session: null, weekAll: null, models: [], promo: null, contribNote: null, periods: [], limitHit: false };
  // Defensively drop any dollar-cost / API-bill lines, whatever the CLI decides to print.
  // Split on \r?\n so Windows CRLF output doesn't leave a trailing \r on every line
  // (the label regexes below anchor on the line content and would miss with a stray \r).
  const lines = String(text || '').split(/\r?\n/)
    .filter((l) => !/total cost|cost\s*\(api\)|duration\s*\(api\)|\$\s*[\d.]/i.test(l));
  // "used up"/"limit reached" (any wording) with no explicit percent still means 100% used.
  const exhaustedOf = (s) => /limit\s+reached|used\s+up|no\s+usage\s+(?:left|remaining)|out\s+of\s+(?:usage|credits?)|maxed?\s+out|exhausted/i.test(s);
  const pctOf = (s) => { const m = s.match(/(\d+(?:\.\d+)?)\s*%\s*used/i); if (m) return parseFloat(m[1]); return exhaustedOf(s) ? 100 : null; };
  const resetOf = (s) => { const m = s.match(/resets?\s+(.+?)\s*$/i); return m ? m[1].trim() : null; };
  let period = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    const t = line.trim();
    if (!t) continue;
    let m;
    if (/^current session:/i.test(t)) { const p = pctOf(t); out.session = { label: 'Current session', pct: p, resets: resetOf(t), exhausted: exhaustedOf(t) || p >= 100 }; if (out.session.exhausted) out.limitHit = true; continue; }
    if (/^current week\s*\(all models\)\s*:/i.test(t)) {
      const p = pctOf(t);
      out.weekAll = { label: 'This week — all models', pct: p, resets: resetOf(t), exhausted: exhaustedOf(t) || p >= 100 };
      if (out.weekAll.exhausted) out.limitHit = true;
      const promo = t.match(/(promo\w*|bonus|extra credit|additional)[^·]*/i); if (promo) out.promo = promo[0].trim();
      continue;
    }
    if ((m = t.match(/^current week\s*\(([^)]+)\)\s*:/i))) {
      const p = pctOf(t);
      out.models.push({ label: 'This week — ' + m[1].trim(), model: m[1].trim(), pct: p, resets: resetOf(t), exhausted: exhaustedOf(t) || p >= 100 });
      continue;
    }
    if (/^what'?s contributing/i.test(t)) { period = null; continue; }
    if (/^approximate\b/i.test(t)) { out.contribNote = t; continue; }
    if ((m = t.match(/^last\s+([\w.]+)\s*·\s*([\d,]+)\s*requests?\s*·\s*([\d,]+)\s*sessions?/i))) {
      period = { label: 'Last ' + m[1], requests: +m[2].replace(/,/g, ''), sessions: +m[3].replace(/,/g, ''), notes: [], subagents: [] };
      out.periods.push(period);
      continue;
    }
    // Indented detail lines belong to the current period bucket.
    if (period && /^\s/.test(line)) {
      const sm = t.match(/^top subagents?:\s*(.+)$/i);
      if (sm) {
        period.subagents = sm[1].split(',').map((p) => {
          const mm = p.trim().match(/^(.+?)\s+(\d+(?:\.\d+)?)\s*%$/);
          return mm ? { name: mm[1].trim(), pct: parseFloat(mm[2]) } : null;
        }).filter(Boolean);
      } else if (!/^\$|dollar|cost\b/i.test(t)) {
        period.notes.push(t);
      }
    }
  }
  return out;
}

// Pull the human-readable /usage report out of `claude -p '/usage' --output-format json`
// stdout, resiliently. The CLI can print stray diagnostic lines around the JSON envelope
// (e.g. "Client.listTools() ..." from an MCP server), so a naive greedy brace-match can grab
// the wrong span and fail JSON.parse — which previously left the tab showing "unavailable".
// Strategy: drop known noise lines, JSON.parse the whole thing; else greedy brace-match;
// else treat the text as the report itself, un-escaping literal "\n" if it's a one-liner.
function extractUsageResult(stdout) {
  // Windows Claude Code emits CRLF (\r\n). Split on \r?\n so no line keeps a trailing
  // \r that would poison the JSON parse or the downstream line filters.
  const s = String(stdout || '');
  const cleaned = s.split(/\r?\n/)
    .filter((l) => !/^\s*Client\.listTools/i.test(l) && !/does not advertise tools capability/i.test(l))
    .join('\n').trim();
  const pick = (txt) => { try { const j = JSON.parse(txt); return (j && typeof j.result === 'string') ? j.result : null; } catch { return null; } };
  let r = pick(cleaned);
  if (r == null) { const m = cleaned.match(/\{[\s\S]*\}/); if (m) r = pick(m[0]); }
  if (r != null && r !== '') return r;
  // No usable JSON envelope — fall back to the raw text. If it arrived JSON-escaped as a single
  // physical line (literal backslash-n, no real newlines), un-escape it so the line parser works.
  let raw = cleaned;
  if (/\\n/.test(raw) && !/\n/.test(raw)) raw = raw.replace(/\\r/g, '').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
  return raw.replace(/\r/g, '');
}

// Return the raw JSON envelope text ({...} with is_error/num_turns/result) from the
// CLI stdout, dropping the same MCP noise lines extractUsageResult filters. Used to
// read num_turns so we can tell an OLDER CLI (no `/usage` slash command) from a parse
// failure. Returns a JSON string or null.
function extractJsonEnvelope(stdout) {
  const cleaned = String(stdout || '').split(/\r?\n/)
    .filter((l) => !/^\s*Client\.listTools/i.test(l) && !/does not advertise tools capability/i.test(l))
    .join('\n').trim();
  try { JSON.parse(cleaned); return cleaned; } catch { /* try a brace-match */ }
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (m) { try { JSON.parse(m[0]); return m[0]; } catch { /* */ } }
  return null;
}
// One in-flight run at a time; a short TTL de-dupes the client's periodic refresh.
// `/usage` is a local slash command — it makes no API call (num_turns:0) — so this
// is cheap and never counts against the founder's own usage.
let usageState = { at: 0, data: null, inflight: null };
const USAGE_TTL = 60 * 1000;
// Cache the Claude CLI version string. Used to tell "signed in but the /usage
// slash command isn't supported by this OLDER CLI" apart from a generic failure,
// so the Usage tab can say "update Claude Code" instead of a dead "unavailable".
let _cliVersion = { at: 0, v: null };
async function claudeVersion(force) {
  if (!force && _cliVersion.v !== null && Date.now() - _cliVersion.at < 5 * 60 * 1000) return _cliVersion.v;
  let v = null;
  try {
    const { stdout } = await engine.execFile(['--version'], { timeout: 8000 });
    const m = String(stdout || '').match(/(\d+\.\d+\.\d+)/);
    v = m ? m[1] : (String(stdout || '').trim() || null);
  } catch { v = null; } // ENOENT / old CLI without --version → unknown, handled by callers
  _cliVersion = { at: Date.now(), v };
  return v;
}
async function computeUsage(force) {
  if (!force && usageState.data && Date.now() - usageState.at < USAGE_TTL) return usageState.data;
  if (usageState.inflight) return usageState.inflight;
  usageState.inflight = (async () => {
    // Engines without a provider usage API (Codex) report a local token estimate instead
    // of scraping a CLI /usage command. Honest "local estimate" caption, no pct.
    if (!engine.capabilities.providerUsageApi) {
      const u = await engine.usage().catch(() => null);
      if (u) {
        const w5 = (u.windows && u.windows[0]) || {}; const ww = (u.windows && u.windows[1]) || {};
        return {
          available: true, loggedIn: u.loggedIn, source: 'local', localEstimate: true, caption: u.caption,
          session: { label: w5.label || '5-hour (local estimate)', pct: null, tokens: w5.totalTokens || 0, turns: w5.turns || 0, resets: null },
          weekAll: { label: ww.label || 'Weekly (local estimate)', pct: null, tokens: ww.totalTokens || 0, turns: ww.turns || 0, resets: null },
          models: [], windows: u.windows || [], raw: u.raw || {}, updatedAt: Date.now(),
        };
      }
      return { available: false, loggedIn: null, source: 'local', reason: 'no-ledger', updatedAt: Date.now() };
    }
    // Never nag when the CLI is KNOWN to be signed out — show a friendly sign-in state.
    const auth = await claudeAuthStatus(false).catch(() => ({ loggedIn: null }));
    if (auth && auth.loggedIn === false) return { available: false, loggedIn: false, reason: 'signed-out', updatedAt: Date.now() };
    const cliVersion = await claudeVersion(false);
    let stdout = '';
    try {
      ({ stdout } = await engine.execFile(['-p', '/usage', '--output-format', 'json'],
        { timeout: 30000, maxBuffer: 8 * 1024 * 1024, cwd: os.tmpdir() }));
    } catch (e) {
      if (e && e.code === 'ENOENT') return { available: false, loggedIn: auth ? auth.loggedIn : null, cliMissing: true, reason: 'cli-missing', cliVersion, updatedAt: Date.now() };
      stdout = (e && e.stdout) || ''; // logged-out/edge cases can still carry JSON on stdout
    }
    const result = extractUsageResult(stdout);
    const parsed = parseUsageText(result);
    const available = !!(parsed.session || parsed.weekAll || (parsed.models && parsed.models.length));
    if (available) {
      return { available: true, loggedIn: auth ? auth.loggedIn : true, cliVersion, ...parsed, updatedAt: Date.now() };
    }
    // Signed in, CLI present, but no usage bars parsed. Distinguish an OLDER CLI that
    // doesn't support the `/usage` slash command from a transient parse failure. A real
    // slash command makes NO API call (num_turns:0) and returns the usage report; an
    // OLDER CLI treats "/usage" as a literal prompt → the model answers → num_turns>0
    // and there is no usage report to parse.
    let numTurns = null, envErr = null;
    try {
      const env = JSON.parse(extractJsonEnvelope(stdout) || 'null');
      if (env && typeof env === 'object') { numTurns = (typeof env.num_turns === 'number') ? env.num_turns : null; envErr = env.is_error === true; }
    } catch { /* no envelope */ }
    const modelAnswered = numTurns != null && numTurns > 0; // CLI answered "/usage" as a prompt
    const reason = modelAnswered ? 'unsupported' : (result && result.trim() ? 'parse-fail' : 'unavailable');
    return { available: false, loggedIn: auth ? auth.loggedIn : true, reason, cliVersion, numTurns, isError: envErr, updatedAt: Date.now() };
  })()
    .then((d) => { usageState = { at: Date.now(), data: d, inflight: null }; return d; })
    .catch((e) => { usageState.inflight = null; return { available: false, loggedIn: null, reason: 'error', error: String((e && e.message) || e), updatedAt: Date.now() }; });
  return usageState.inflight;
}

/* ----------------------------------------------------------------------------
 * MCP connectors — wraps the `claude mcp` CLI so the office can list, add,
 * remove, and connect Claude's MCP servers / connectors.
 * ------------------------------------------------------------------------- */
const MCP_CACHE_FILE = path.join(FLEET_DIR, '.mcp-cache.json');
const MCP_TTL = 10 * 60 * 1000; // 10 min — connectors change rarely; refresh in background
const mcpCache = { at: 0, data: null };
let mcpRefreshing = null; // in-flight refresh promise (coalesces concurrent refreshes)
// Warm the in-memory cache from disk so the first modal open after a server
// restart isn't a cold 10s CLI spawn.
try {
  const raw = JSON.parse(fs.readFileSync(MCP_CACHE_FILE, 'utf8'));
  // An engine switch is a full restart onto a DIFFERENT engine, so a cache written by
  // the old engine lists the wrong connectors. Only adopt it if it was written by the
  // engine we now run on; an untagged legacy cache is discarded → cold refresh on first open.
  if (raw && Array.isArray(raw.data) && raw.engine === engineLib.engineChoice().name) { mcpCache.data = raw.data; mcpCache.at = raw.at || 0; }
} catch { /* no cache yet */ }
const MCP_NAME_RE = /^[\w .:-]{1,80}$/;
const MCP_SCOPES = ['user', 'local', 'project'];

// NOTE (WP-1, adapter-boundary cleanup): MCP-list PARSING now lives entirely inside
// the engine adapter (lib/engine/claude.js parseMcpList / codex.js list --json). server.js
// no longer parses any CLI output — it only orchestrates engine.mcp.* + caches the
// normalized result. The old duplicate parser was removed here.
// A single `claude mcp list` health check is one live ping per server (short
// timeout). For remote claude.ai connectors that ping transiently times out /
// 500s even while the connector is listed AND its tools call fine — so a lone
// failed check would flip a healthy connector to `error` (UI: "needs attention",
// rail nag) and flap back to connected on the next refresh. We debounce: a
// connector that was connected must fail MCP_FAIL_THRESHOLD consecutive checks
// before we surface `error`. A genuinely dead connector still fails every check,
// so it turns `error` after the threshold; a real auth loss (`needs-auth`) is a
// deterministic state, not a flaky ping, so it is reported immediately.
const MCP_FAIL_THRESHOLD = 2;
const mcpFailStreak = new Map(); // name -> consecutive failed health checks
// Reconcile a fresh CLI list against the last-known-good cache: suppress a
// transient connected→error blip until it has repeated MCP_FAIL_THRESHOLD times.
function debounceMcpErrors(fresh, prev) {
  const prevByName = new Map((Array.isArray(prev) ? prev : []).map((s) => [s.name, s]));
  const seen = new Set();
  for (const s of fresh) {
    seen.add(s.name);
    if (s.status === 'error') {
      const was = prevByName.get(s.name);
      // Only debounce a connector that was previously working — a first-seen or
      // already-broken connector reporting error is taken at face value.
      const wasHealthy = was && was.status === 'connected';
      const streak = (mcpFailStreak.get(s.name) || 0) + 1;
      mcpFailStreak.set(s.name, streak);
      if (wasHealthy && streak < MCP_FAIL_THRESHOLD) {
        s.status = was.status; s.statusRaw = was.statusRaw; // keep last-known-good
      }
    } else {
      mcpFailStreak.delete(s.name); // any non-error check clears the streak
    }
  }
  // Drop streaks for connectors that vanished from the list (removed connector).
  for (const name of mcpFailStreak.keys()) if (!seen.has(name)) mcpFailStreak.delete(name);
  return fresh;
}
// The actual (slow) CLI spawn. Health-checks every server (~10s). Never call
// this on the request path unless there's no cache at all — go through mcpServe.
async function mcpRefresh() {
  try {
    const fresh = await engine.mcp.list();
    mcpCache.data = debounceMcpErrors(fresh, mcpCache.data); mcpCache.at = Date.now();
  } catch (e) {
    if (!mcpCache.data) { mcpCache.data = []; mcpCache.at = Date.now(); }
  }
  saveJSON(MCP_CACHE_FILE, { at: mcpCache.at, engine: engineLib.engineChoice().name, data: mcpCache.data }); // persist across restarts (engine-tagged: a switch discards a stale-engine cache)
  return mcpCache.data;
}
// Coalesce refreshes so a burst of loads (or add/remove) triggers one spawn.
function kickMcpRefresh() {
  if (mcpRefreshing) return mcpRefreshing;
  mcpRefreshing = mcpRefresh().finally(() => { mcpRefreshing = null; });
  return mcpRefreshing;
}
// Stale-while-revalidate: serve the cached list INSTANTLY; refresh in the
// background when stale. Only ever blocks on the very first call (no cache) or
// an explicit manual refresh (force).
async function mcpServe(force) {
  if (force) await kickMcpRefresh();
  else if (!mcpCache.data) await kickMcpRefresh();               // cold: block once
  else if (Date.now() - mcpCache.at >= MCP_TTL) kickMcpRefresh(); // stale: background
  return { servers: mcpCache.data || [], cachedAt: mcpCache.at || null };
}
// WP-5: cheap single-server re-check. After a connect/reauth/disconnect action the
// burst poll hits THIS (not a full ~10s `mcp list`) — engine.mcp.get(name) health-checks
// one server and we splice the fresh row into the cache in place.
async function mcpGetOne(name) {
  name = String(name || '').trim();
  if (!name || typeof engine.mcp.get !== 'function') return { servers: mcpCache.data || [], cachedAt: mcpCache.at || null };
  try {
    const row = await engine.mcp.get(name);
    const data = Array.isArray(mcpCache.data) ? mcpCache.data.slice() : [];
    const i = data.findIndex((s) => s.name === name);
    if (row) { if (i >= 0) data[i] = row; else data.push(row); }
    else if (i >= 0) data.splice(i, 1); // vanished (removed) → drop it
    mcpCache.data = debounceMcpErrors(data, mcpCache.data);
    saveJSON(MCP_CACHE_FILE, { at: mcpCache.at, engine: engineLib.engineChoice().name, data: mcpCache.data });
  } catch { /* leave cache as-is on a flaky single check */ }
  return { servers: mcpCache.data || [], cachedAt: mcpCache.at || null };
}
// WP-4: how many live (running or resumable) tasks would lose access to a connector on
// disconnect — workers inherit ALL connectors (mcpAllowlist empty = all; server.js:1243).
async function runningTaskCount() {
  let n = 0;
  try { for (const t of loadTasks()) { if (!t.finishedAt && !t.stoppedAt && t.pid && await sessionAlive(t.pid)) n++; } } catch { /* */ }
  return n;
}
async function mcpAdd({ name, transport, endpoint, args, env, headers, scope }) {
  name = String(name || '').trim();
  endpoint = String(endpoint || '').trim();
  if (!MCP_NAME_RE.test(name)) throw new Error('invalid connector name');
  if (!endpoint) throw new Error('a command or URL is required');
  transport = ['stdio', 'http', 'sse'].includes(transport) ? transport : 'stdio';
  scope = MCP_SCOPES.includes(scope) ? scope : 'user';
  // The engine owns the CLI/config shape (Claude → `mcp add` flags; Codex → config.toml).
  const r = await engine.mcp.add({ name, transport, endpoint, args, env, headers, scope });
  mcpCache.at = 0;
  return { ok: true, output: (r && r.output) || '' };
}
async function mcpRemove(name, scope) {
  name = String(name || '').trim();
  if (!MCP_NAME_RE.test(name)) throw new Error('invalid connector name');
  const r = await engine.mcp.remove(name, MCP_SCOPES.includes(scope) ? scope : undefined);
  mcpCache.at = 0;
  return { ok: true, output: (r && r.output) || '' };
}
function mcpAuth(action, name) {
  name = String(name || '').trim();
  if (!MCP_NAME_RE.test(name)) throw new Error('invalid connector name');
  const r = engine.mcp.authAction(action, name);
  mcpCache.at = 0;
  return { ok: true, action: (r && r.action) || (action === 'logout' ? 'logout' : 'login') };
}

/* ----------------------------------------------------------------------------
 * Connectors CATALOG — WP-6: single shared source of truth in lib/connector-catalog.json,
 * read by the grid, the mid-chat blocked-card matcher, and BOTH engine adapters. Adding a
 * connector is a pure JSON edit (a card appears with zero code changes). Per-connector
 * schema: endpoint/transport/authType (drive `mcp add`), firstParty (claude.ai-hosted, no
 * local CLI add/remove), claudeAiName (dedupe match for the claude.ai channel), worksOnClaude
 * / worksOnCodex / codexVerified (engine support), keywords (blocked-card matcher).
 * ------------------------------------------------------------------------- */
const CONNECTORS_CATALOG = (() => {
  try { const j = require('./lib/connector-catalog.json'); return Array.isArray(j.connectors) ? j.connectors : []; }
  catch (e) { console.error('[connectors] failed to load lib/connector-catalog.json:', e.message); return []; }
})();
const CATALOG_BY_ID = new Map(CONNECTORS_CATALOG.map((c) => [c.id, c]));
// Name matching lives in a dedicated, unit-tested module (lib/connector-match.js) so the
// claude.ai display-name drift that keeps breaking status (e.g. "Zoom" → "Zoom for Claude")
// is covered by a regression test instead of buried in an inline exact-string compare.
const connectorMatch = require('./lib/connector-match');
// The mcp-list name a connector shows under when it flows in via the claude.ai channel.
function catalogMcpName(item) { return connectorMatch.catalogMcpName(item); } // purity-allow: claude.ai first-party connector naming (connectors subsystem)
// Cross-reference a catalog item against the live `mcp list` snapshot. Returns the raw
// engine status + the REAL server name if it's added (so actions target the exact server).
// A remote MCP is matched by its bare id/name; a claude.ai connector by a tolerant,
// drift-resistant token-prefix of its "claude.ai <Name>" display name.
function catalogLiveStatus(item, servers) {
  const hit = connectorMatch.findCatalogServer(item, servers);
  if (!hit) return { status: 'not-connected', mcpName: null, reason: '', claudeAi: false };
  // A connector already flowing in through the founder's claude.ai account (mcpName
  // "claude.ai <Name>") is managed on claude.ai — there is nothing to CLI-remove locally,
  // so lifecycle actions must route to "manage on claude.ai" even if the catalog lists it
  // as a remote MCP (dedupe of the two channels is WP-11/deferred).
  return { status: hit.status, mcpName: hit.name, reason: hit.reason || '', claudeAi: !!hit.claudeAi };
}
// Map raw engine status → one of the six card states (plan §2.1). `connecting` is
// overlaid separately when a live flow owns the connector.
function cardStateFromLive(live) {
  switch (live.status) {
    case 'connected': return 'connected';
    case 'needs-auth': case 'pending': return 'needs_reauth';
    case 'error': return 'failed';
    case 'disabled': return 'disabled';
    case 'not-connected': case 'not-configured': default: return 'not_connected';
  }
}

/* ---- Connect serializer + flow state machine (plan §3.3) -------------------
 * At most ONE OAuth flow in flight across both engines (callback-port collisions).
 * A flow: queued → running → url_issued → waiting_callback → verifying → done|failed|timeout|canceled.
 * Each flow gets an assigned callback port and a hard 5-min timeout. The HTTP connect
 * request returns a flowId instantly; the UI polls /api/connectors/flow/:flowId. */
const connectFlows = new Map();             // flowId -> flow
const flowByConnector = new Map();          // "engine:connectorId" -> flowId (drives the `connecting` card state)
let connectChain = Promise.resolve();       // the single in-flight serializer
let flowSeq = 0;
let cbPort = 8710;
function nextCallbackPort() { cbPort = cbPort >= 8770 ? 8710 : cbPort + 1; return cbPort; }
const CONNECT_TIMEOUT_MS = 5 * 60 * 1000;
function connKey(engineName, id) { return engineName + ':' + id; }
function publicFlow(f) { return f ? { flowId: f.id, connectorId: f.connectorId, engine: f.engine, state: f.state, authUrl: f.authUrl || null, error: f.error || null, queued: !!f.queued } : null; }

// Run one connect/reauth flow to a terminal state — ENGINE-AGNOSTIC (works for whichever
// engine is active; the adapter owns the CLI shape). Never completes OAuth server-side: the
// adapter registers the server (if new), captures + opens the consent URL, then we poll the
// single-server status until the browser callback lands (or times out).
async function runConnectFlow(flow, item, live) {
  const port = nextCallbackPort();
  const name = live.mcpName || item.name;
  flow.mcpName = name;
  // A claude.ai-channel connector (first-party, or already flowing in via claude.ai) is
  // reauthorized through Claude's own browser login — NOT `mcp add`/`--no-browser` (there
  // is no local server to add). Use the proven detached login + poll for the flip.
  const claudeAiChannel = !!item.firstParty || !!live.claudeAi;
  if (claudeAiChannel) {
    try {
      flow.queued = false; flow.state = 'waiting_callback';
      // GUARANTEE a visible, copyable link on this path. The CLI login opens its own
      // browser, but if that silently fails the user was left with NOTHING to click or
      // copy (the real-user dead-end). Always expose the claude.ai connectors page as the
      // fallback link so the Copy-link button renders, and best-effort auto-open it too.
      flow.authUrl = flow.authUrl || 'https://claude.ai/customize/connectors'; // purity-allow: connector settings link
      try { openBrowserUrl(flow.authUrl); } catch { /* auto-open best-effort; copy link still shows */ }
      try { engine.mcp.authAction('login', name); } catch (e) { flow.state = 'failed'; flow.error = (e && e.message) || 'Could not start sign-in.'; return; }
      const deadline = Date.now() + CONNECT_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (flow.canceled) { flow.state = 'canceled'; break; }
        await new Promise((r) => setTimeout(r, 3000));
        let row = null; try { row = await engine.mcp.get(name); } catch { /* */ }
        if (row && row.status === 'connected') { flow.state = 'done'; mcpCache.at = 0; break; }
      }
      if (flow.state !== 'done' && flow.state !== 'canceled') { flow.state = 'timeout'; flow.error = 'Sign-in timed out. Click Retry to try again.'; }
    } finally { mcpCache.at = 0; flowByConnector.delete(connKey(flow.engine, flow.connectorId)); flow.endedAt = Date.now(); }
    return;
  }
  try {
    flow.queued = false;
    flow.state = 'running';
    const onUrl = (u) => { flow.authUrl = u; flow.state = 'waiting_callback'; try { openBrowserUrl(u); } catch { /* */ } };
    // NEW connector → adapter.connect() registers + starts OAuth + captures the URL (Claude:
    // `mcp add` then `mcp login --no-browser`; Codex: `codex mcp add --url` which OAuths).
    // EXISTING (reauth) → adapter.login().
    const res = !live.mcpName
      ? await engine.mcp.connect({ name: item.name, transport: item.transport || 'http', endpoint: item.endpoint, callbackPort: port }, { graceMs: 12000, onUrl })
      : await engine.mcp.login(name, { callbackPort: port, graceMs: 12000, onUrl });
    if (res && res.mode === 'url') { flow.authUrl = res.authUrl; flow.state = 'waiting_callback'; try { openBrowserUrl(res.authUrl); } catch { /* */ } }
    else if (res && res.mode === 'exited' && !flow.authUrl) { flow.state = 'failed'; flow.error = res.error || 'Sign-in ended before a link appeared.'; }
    else if (res && res.mode === 'detached' && !flow.authUrl) {
      // --no-browser produced no capturable URL → degrade to the detached CLI login
      // (opens the browser itself). Never a dead Connect button (risk #5 fallback).
      try { engine.mcp.cancelLogin(name); } catch { /* */ }
      try { engine.mcp.authAction('login', name); } catch { /* */ }
      flow.state = 'waiting_callback'; flow.detached = true;
    }
    if (flow.state === 'failed') return;
    // Poll single-server status until it flips to connected, or time out.
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (flow.canceled) { flow.state = 'canceled'; break; }
      await new Promise((r) => setTimeout(r, 3000));
      let row = null; try { row = await engine.mcp.get(name); } catch { /* */ }
      if (row && row.status === 'connected') { flow.state = 'verifying'; mcpCache.at = 0; flow.state = 'done'; break; }
      if (row && (row.status === 'error') && flow.detached) { /* keep waiting; detached browser may still be open */ }
    }
    if (flow.state !== 'done' && flow.state !== 'failed' && flow.state !== 'canceled') { flow.state = 'timeout'; flow.error = 'Sign-in timed out. Click Retry to try again.'; }
  } catch (e) {
    flow.state = 'failed'; flow.error = (e && e.message) || 'Connect failed.';
  } finally {
    try { engine.mcp.cancelLogin(name); } catch { /* */ } // leave no zombie child
    mcpCache.at = 0; // force a fresh full list on the next serve
    flowByConnector.delete(connKey(flow.engine, flow.connectorId));
    flow.endedAt = Date.now();
  }
}

// Enqueue a connect/reauth flow (serialized). Returns the flow record immediately.
function startConnectFlow(item, live, engineName) {
  const key = connKey(engineName, item.id);
  const existing = flowByConnector.get(key);
  if (existing && connectFlows.has(existing)) { const f = connectFlows.get(existing); if (!f.endedAt) return f; }
  const flow = { id: 'f' + (++flowSeq) + '-' + Date.now().toString(36), connectorId: item.id, engine: engineName, state: 'queued', queued: true, authUrl: null, error: null, startedAt: Date.now() };
  connectFlows.set(flow.id, flow);
  flowByConnector.set(key, flow.id);
  // Chain onto the single serializer so only one OAuth flow runs at a time.
  connectChain = connectChain.then(() => runConnectFlow(flow, item, live)).catch((e) => { flow.state = 'failed'; flow.error = (e && e.message) || 'Connect failed.'; flowByConnector.delete(key); });
  // Best-effort GC of old finished flows.
  if (connectFlows.size > 40) { for (const [id, f] of connectFlows) { if (f.endedAt && Date.now() - f.endedAt > 600000) connectFlows.delete(id); } }
  return flow;
}

// GET /api/connectors/catalog → curated cards, each with LIVE six-state status for the
// active engine + an OpenAI badge (coming soon in P1 — Codex lands in P2/WP-7).
async function connectorsCatalog() {
  const snap = await mcpServe(false); // stale-while-revalidate; never blocks after warm
  const servers = snap.servers || [];
  const activeEngine = engineLib.engineChoice().name;
  const items = CONNECTORS_CATALOG.map((c) => {
    const live = catalogLiveStatus(c, servers);
    let state = cardStateFromLive(live);
    const key = connKey(activeEngine, c.id);
    const fid = flowByConnector.get(key);
    const flow = fid && connectFlows.get(fid);
    if (flow && !flow.endedAt) state = 'connecting';
    // Does the ACTIVE engine support this connector? (The app runs on one engine per process;
    // the other engine's badge is capability-only — its live status can't be probed from here.)
    const supportedActive = activeEngine === 'codex' ? !!c.worksOnCodex : !!c.worksOnClaude;
    const otherBadge = activeEngine === 'codex'
      ? (c.worksOnClaude ? 'available' : 'unsupported')
      : (c.worksOnCodex ? (c.codexVerified ? 'available' : 'unverified') : 'unsupported');
    return {
      id: c.id, name: c.name, use: c.use, keywords: c.keywords,
      firstParty: !!c.firstParty, endpoint: c.endpoint || null,
      worksOnClaude: !!c.worksOnClaude, worksOnCodex: !!c.worksOnCodex, codexVerified: !!c.codexVerified,
      supportedActive,
      // manageOnClaude = this connector is currently flowing in via the founder's claude.ai
      // account, so its lifecycle is managed there (no local CLI remove). Drives the card's
      // "Manage ↗" vs "Disconnect" choice. Only meaningful on the Claude engine.
      manageOnClaude: activeEngine === 'claude' && (!!c.firstParty || !!live.claudeAi),
      status: supportedActive ? state : 'unsupported',
      rawStatus: live.status, reason: live.reason || (flow && flow.error) || '',
      mcpName: live.mcpName, flowId: (flow && !flow.endedAt) ? flow.id : null,
      engines: {
        claude: { status: activeEngine === 'claude' ? state : (c.worksOnClaude ? 'available' : 'unsupported'), active: activeEngine === 'claude' },
        openai: { status: activeEngine === 'codex' ? state : otherBadge, active: activeEngine === 'codex' },
      },
    };
  });
  return { items, count: items.length, cachedAt: snap.cachedAt || null, activeEngine };
}

// POST /api/connectors/connect {id, engine?} → start a serialized in-app connect flow.
// First-party (claude.ai) connectors that aren't added yet → a browse hint (enabled in
// claude.ai settings). Never completes OAuth server-side.
async function connectorsConnect(id, engineName) {
  const item = CATALOG_BY_ID.get(String(id || '').trim());
  if (!item) throw new Error('unknown connector');
  engineName = engineName || engineLib.engineChoice().name;
  // Guard: this engine doesn't support the connector (e.g. a claude.ai first-party on Codex).
  if (engineName === 'codex' ? !item.worksOnCodex : !item.worksOnClaude) {
    return { ok: true, status: 'unsupported', note: item.name + ' isn’t available on ' + (engineName === 'codex' ? 'OpenAI' : 'Claude') + ' yet.' };
  }
  const snap = await mcpServe(false);
  const live = catalogLiveStatus(item, snap.servers || []);
  if (live.status === 'connected') return { ok: true, status: 'connected', already: true };
  // Claude first-party connector not yet enabled → finish in claude.ai settings.
  if (engineName === 'claude' && item.firstParty && !live.mcpName) {
    return { ok: true, status: 'browse', browseUrl: 'https://claude.ai/customize/connectors', // purity-allow: claude.ai first-party connector settings deep link
      note: 'Turn on ' + item.name + ' in your Claude connector settings, then Refresh.' };
  }
  const flow = startConnectFlow(item, live, engineName);
  return { ok: true, status: 'connecting', flowId: flow.id, flow: publicFlow(flow) };
}
// POST /api/connectors/reauthorize {id, engine?} → login flow for an already-added server.
async function connectorsReauthorize(id, engineName) {
  const item = CATALOG_BY_ID.get(String(id || '').trim());
  if (!item) throw new Error('unknown connector');
  engineName = engineName || engineLib.engineChoice().name;
  const snap = await mcpServe(false);
  const live = catalogLiveStatus(item, snap.servers || []);
  if (item.firstParty && !live.mcpName) return { ok: true, status: 'browse', browseUrl: 'https://claude.ai/customize/connectors' }; // purity-allow: claude.ai first-party settings deep link
  const flow = startConnectFlow(item, live, engineName);
  return { ok: true, status: 'connecting', flowId: flow.id, flow: publicFlow(flow) };
}
// GET flow state (UI polls this during `connecting`).
function connectorsFlow(flowId) {
  const f = connectFlows.get(String(flowId || ''));
  if (!f) return { ok: false, error: 'unknown flow' };
  return { ok: true, ...publicFlow(f) };
}
// POST cancel a live flow (user hit Cancel) — kills the child, no zombie.
function connectorsCancel(flowId) {
  const f = connectFlows.get(String(flowId || ''));
  if (!f) return { ok: false, error: 'unknown flow' };
  f.canceled = true;
  if (f.mcpName) { try { engine.mcp.cancelLogin(f.mcpName); } catch { /* */ } }
  f.state = 'canceled'; f.endedAt = Date.now();
  flowByConnector.delete(connKey(f.engine, f.connectorId));
  return { ok: true, state: 'canceled' };
}
// POST paste a redirect URL back into a live login child (paste-back fallback).
function connectorsPaste(id, url) {
  const item = CATALOG_BY_ID.get(String(id || '').trim());
  if (!item) return { ok: false, error: 'unknown connector' };
  const key = connKey(engineLib.engineChoice().name, item.id);
  const fid = flowByConnector.get(key);
  const flow = fid && connectFlows.get(fid);
  const name = (flow && flow.mcpName) || item.name;
  if (typeof engine.mcp.pasteRedirect !== 'function') return { ok: false, error: 'not supported' };
  return engine.mcp.pasteRedirect(name, url);
}
// POST disconnect {id, engine?, confirm?}. Without confirm → returns the running-task
// warning (workers inherit all connectors). First-party → nothing to remove locally
// (manage on claude.ai). With confirm → logout (drop token) then remove the server.
async function connectorsDisconnect(id, engineName, confirm) {
  const item = CATALOG_BY_ID.get(String(id || '').trim());
  if (!item) throw new Error('unknown connector');
  engineName = engineName || engineLib.engineChoice().name;
  const snap = await mcpServe(false);
  const live = catalogLiveStatus(item, snap.servers || []);
  // First-party OR currently flowing in via claude.ai → managed on claude.ai, nothing to
  // CLI-remove locally (would fail `mcp remove "claude.ai <Name>"`).
  if (item.firstParty || live.claudeAi) {
    return { ok: true, status: 'manage-on-claude', manageUrl: 'https://claude.ai/customize/connectors', // purity-allow: claude.ai first-party settings deep link
      note: item.name + ' is a Claude connector — turn it off in your Claude connector settings.' };
  }
  if (!live.mcpName) return { ok: true, status: 'not-connected' };
  if (!confirm) {
    const running = await runningTaskCount();
    return { ok: true, needsConfirm: true, runningTasks: running, connectorName: item.name };
  }
  try { await engine.mcp.logout(live.mcpName); } catch { /* token may already be gone */ }
  await engine.mcp.remove(live.mcpName);
  mcpCache.at = 0;
  return { ok: true, status: 'disconnected' };
}
// POST enable/disable {id, engine?} (WP-8, Codex — Claude returns unsupported, WP-10 deferred).
async function connectorsToggle(id, engineName, on) {
  const item = CATALOG_BY_ID.get(String(id || '').trim());
  if (!item) throw new Error('unknown connector');
  const snap = await mcpServe(false);
  const live = catalogLiveStatus(item, snap.servers || []);
  const name = live.mcpName || item.name;
  const r = on ? engine.mcp.enable(name) : engine.mcp.disable(name);
  if (r && r.supported === false) return { ok: false, supported: false, note: 'Enable/disable isn’t available on this engine yet.' };
  mcpCache.at = 0;
  return { ok: true, status: on ? 'enabled' : 'disabled' };
}
/* ----------------------------------------------------------------------------
 * HTTP.
 * ------------------------------------------------------------------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };

function serveStatic(req, res) {
  let urlPath;
  try { urlPath = decodeURIComponent(req.url.split('?')[0]); }
  catch { res.writeHead(400); return res.end('Bad Request'); }
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(urlPath));
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(filePath, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    // Never let the renderer serve a stale copy of our own UI: a plain window
    // reload was returning cached html/js/css even after edits, so fixes looked
    // "not applied". Force revalidation on every load of app assets.
    const ext = path.extname(filePath);
    const noStore = ext === '.html' || ext === '.js' || ext === '.css';
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': noStore ? 'no-store, must-revalidate' : 'no-cache',
    });
    res.end(buf);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    // Require JSON: forces cross-origin callers into a CORS preflight (which we
    // never approve), blocking CSRF "simple requests" (text/plain form posts).
    const ct = req.headers['content-type'] || '';
    if (!/^application\/json\b/i.test(ct)) { const e = new Error('unsupported media type'); e.statusCode = 415; return reject(e); }
    let body = ''; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 1e6) { reject(new Error('body too large')); req.destroy(); } body += c; });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function sendJSON(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
// Guard mutating endpoints against DNS-rebinding: Host must be loopback.
function localHost(req) {
  return LOOPBACK.has((req.headers.host || '').split(':')[0]);
}
// Guard against CSRF: a cross-site page must not drive the launcher. If the
// browser sent an Origin/Referer, its host must be loopback; non-browser
// clients (curl) send neither and are allowed (the socket is already 127.0.0.1).
function sameOrigin(req) {
  for (const src of [req.headers.origin, req.headers.referer]) {
    if (!src) continue;
    try { return LOOPBACK.has(new URL(src).hostname); } catch { return false; }
  }
  return true;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = req.url.split('?')[0];
    const method = req.method || 'GET';

    if (url === '/api/office' && method === 'GET') {
      return sendJSON(res, 200, await collectOffice());
    }
    if (url === '/api/health' && method === 'GET') {
      let srcMtime = 0; try { srcMtime = fs.statSync(__filename).mtimeMs; } catch { /* */ }
      return sendJSON(res, 200, { ok: true, pid: BOOT.pid, bootedAt: BOOT.bootedAt, srcMtime, stale: srcMtime !== BOOT.srcMtime });
    }
    if (url === '/api/desk' && method === 'GET') {
      return sendJSON(res, 200, { ok: true, desk: loadDesk() });
    }
    if (url === '/api/events' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'Connection': 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      // Heartbeat so proxies/browsers don't drop an idle stream; cleared on close.
      const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* */ } }, 25000);
      const cleanup = () => { clearInterval(hb); sseClients.delete(res); };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }
    if (url === '/api/archive' && method === 'GET') {
      return sendJSON(res, 200, { cabins: listArchived() });
    }
    if (url === '/api/usage' && method === 'GET') {
      return sendJSON(res, 200, await computeUsage(/[?&]refresh=1/.test(req.url)));
    }
    // The active AI engine — the ONE source of the engine name/capabilities the UI
    // renders (window.ENGINE). displayName drives every engine-name string; the
    // capability flags gate engine-specific features (remote control, DesignSync).
    if (url === '/api/engine' && method === 'GET') {
      const choice = engineLib.engineChoice();
      let version = null; try { version = await engine.version(); } catch { /* not installed / unknown */ }
      let authed = false; try { authed = (await engine.auth.status()).loggedIn === true; } catch { /* */ }
      const ocfg = loadOfficeConfig();
      return sendJSON(res, 200, {
        name: engine.name, displayName: engine.displayName, chosen: choice.chosen,
        capabilities: engine.capabilities, version,
        installed: version !== null, authed,
        // WP-21: after a switch, next boot runs SCREEN-2 setup for the new engine.
        pendingSetup: ocfg.pendingEngineSetup === true, previousEngine: ocfg.previousEngine || null,
        // Model picker data — the ONE source of the raw model ids the UI renders, so
        // no model-id literal lives in the frontend (WP-8). pickerModels is ordered.
        modelMap: engine.modelMap, modelDisplayNames: engine.modelDisplayNames || {},
        pickerModels: engine.pickerModels || [], defaultModelId: engine.defaultModelId || null,
      });
    }
    /* ---- WP-18/21: installer/first-run handshake API ------------------------
     * GET  /api/engine/install-status  → { installed, version, authed, loginInProgress, status, errorKind }
     *      status ∈ checking|installing|needs-install|needs-login|signing-in|ready.
     *      Probes the CHOSEN engine (config), so SCREEN-2 works before restart.
     * POST /api/engine/choose { engine } → 200 { ok, engine, restartRequired, switching }
     *      409 { reason:'sessions-active' } if a task is running (switch is blocked).
     * POST /api/engine/login/start { headless? } → kicks the engine's browser sign-in.
     * GET  /api/engine/login/status → { loginInProgress, authed, status, url, code }
     * POST /api/engine/setup-complete → clears pendingEngineSetup + syncs MCP registry.
     * POST /api/engine/revert → reverts to previousEngine on a failed switch. */
    if (url === '/api/engine/install-status' && method === 'GET') {
      const qs = new URL(req.url, 'http://localhost').searchParams;
      return sendJSON(res, 200, await engineInstallStatus(qs.get('engine') || null));
    }
    if (url === '/api/engine/choose' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      const want = body && body.engine;
      if (want !== 'claude' && want !== 'codex') return sendJSON(res, 400, { error: 'unknown engine' });
      const current = engine.name;                     // the ACTIVE engine this process runs on
      const switching = want !== current;
      if (switching && await anyTaskRunning()) {
        // SCREEN-4 mid-task copy — never stop a founder's running work implicitly.
        return sendJSON(res, 409, { reason: 'sessions-active', message: 'Finish or stop your running tasks first, then switch.' });
      }
      engineLib.setEngine(want);
      if (switching) saveOfficeConfig({ pendingEngineSetup: true, previousEngine: current });
      else saveOfficeConfig({ pendingEngineSetup: false });
      engineLoginState = { inProgress: false, engine: null, at: 0, url: null, code: null };
      return sendJSON(res, 200, { ok: true, engine: want, restartRequired: switching, switching });
    }
    if (url === '/api/engine/login/start' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body = {}; try { body = await readBody(req); } catch { /* optional */ }
      const target = engineLib.engineChoice().name;
      let mod; try { mod = engineLib.moduleFor(target); } catch { mod = engine; }
      engineLoginState = { inProgress: true, engine: target, at: Date.now(), url: null, code: null };
      try {
        const r = await Promise.resolve(mod.auth.login({ headless: !!(body && body.headless) }));
        if (r && r.url) engineLoginState.url = r.url;
        if (r && r.code) engineLoginState.code = r.code;
        return sendJSON(res, 200, { ok: true, started: true, engine: target, url: engineLoginState.url || null, code: engineLoginState.code || null });
      } catch (e) {
        engineLoginState.inProgress = false;
        return sendJSON(res, 200, { ok: false, started: false, error: e.message });
      }
    }
    if (url === '/api/engine/login/status' && method === 'GET') {
      const st = await engineInstallStatus(engineLoginState.engine || null);
      return sendJSON(res, 200, { loginInProgress: st.loginInProgress, authed: st.authed, status: st.status, url: engineLoginState.url || null, code: engineLoginState.code || null });
    }
    if (url === '/api/engine/setup-complete' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      // WP-21: the new engine is set up → sync the internal MCP registry into its config
      // (the registry in APP_DIR/mcp-registry.json is the single source of truth; each
      // engine's config is a generated artifact), then clear the pending flag.
      let mcpSynced = false;
      try { if (typeof engine.syncConfigTomlFromRegistry === 'function') { engine.syncConfigTomlFromRegistry(); mcpSynced = true; } } catch (e) { console.warn('[engine] MCP sync on switch failed:', e.message); }
      saveOfficeConfig({ pendingEngineSetup: false });
      return sendJSON(res, 200, { ok: true, engine: engine.name, mcpSynced });
    }
    if (url === '/api/engine/revert' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      // WP-21 failure path: old engine stays active — "nothing changed".
      const prev = loadOfficeConfig().previousEngine || 'claude'; // purity-allow: default engine fallback in the engine-selection handshake
      engineLib.setEngine(prev);
      saveOfficeConfig({ pendingEngineSetup: false, previousEngine: null });
      let dn = prev; try { dn = engineLib.moduleFor(prev).displayName || prev; } catch { /* */ }
      engineLoginState = { inProgress: false, engine: null, at: 0, url: null, code: null };
      return sendJSON(res, 200, { ok: true, engine: prev, restartRequired: true, message: `We couldn't finish switching, so you're still on ${dn}. Nothing changed.` });
    }
    /* ---- One-click restart (used by the "Restart to finish" screen after an engine
     * switch). Two environments, one endpoint:
     *   • Electron desktop → { ok, mode:'electron' }. The FRONTEND then calls the
     *     injected wrapper hook `window.nimishOffice.relaunchApp()` (app.relaunch()+exit).
     *     We do NOT fork a node child here — the wrapper owns the process lifecycle.
     *   • Plain browser / `node server.js` dev → we spawn a fresh DETACHED server on the
     *     SAME port/env, reply { ok, mode:'server' }, then exit. The child retries listen
     *     while this process drains (FO_RELAUNCH gate below), so the port hand-off is clean.
     * Safety: refuses (409) if any task/worker is mid-flight — reuses anyTaskRunning(). */
    if (url === '/api/app/restart' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      if (await anyTaskRunning()) {
        return sendJSON(res, 409, { reason: 'sessions-active', message: 'A task is still running — let it finish or stop it, then restart.' });
      }
      const electron = req.headers['x-fo-electron'] === '1' || process.env.FO_ELECTRON === '1';
      if (electron) return sendJSON(res, 200, { ok: true, mode: 'electron' });
      // Browser / bare-node dev: hand the port to a fresh detached process, then exit.
      sendJSON(res, 200, { ok: true, mode: 'server', port: PORT });
      setTimeout(() => {
        try { for (const lw of livePool.values()) { try { lw.kill(); } catch { /* */ } } } catch { /* */ }
        try {
          const child = require('child_process').spawn(process.execPath, [__filename], {
            detached: true, stdio: 'ignore', cwd: process.cwd(),
            env: Object.assign({}, process.env, { FO_RELAUNCH: '1' }),
          });
          child.unref();
        } catch (e) { console.error('[restart] respawn failed:', e && e.message); }
        try { server.close(); } catch { /* */ }
        setTimeout(() => process.exit(0), 200);
      }, 150);
      return;
    }
    if (url === '/api/config' && method === 'GET') {
      const cfg = loadOfficeConfig();
      return sendJSON(res, 200, { config: cfg, firstRun: !cfg.setupDone, defaultDir: HOME, defaultWorkDir: DEFAULT_WORK_DIR, officeRepoDir: OFFICE_REPO_DIR });
    }
    if (url === '/api/roles' && method === 'GET') {
      return sendJSON(res, 200, { roles: ROLE_REGISTRY, installedSkills: listInstalledSkills(), defaultDir: HOME, defaultWorkDir: DEFAULT_WORK_DIR, officeRepoDir: OFFICE_REPO_DIR, permissionModes: PERMISSION_MODES });
    }
    if (url === '/api/skills' && method === 'GET') {
      return sendJSON(res, 200, { skills: listSkillsWithMeta() });
    }
    if (url === '/api/skills/get' && method === 'GET') {
      try { const nm = new URL(req.url, 'http://x').searchParams.get('name'); return sendJSON(res, 200, getSkillContent(nm)); }
      catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    // --- Antria self-learning: "What Antria knows about you" ---
    if (url === '/api/learning' && method === 'GET') {
      const recs = prefstore.load().filter((r) => r.status === 'active' || r.status === 'decayed');
      let profile = ''; try { profile = fs.readFileSync(prefstore.PROFILE_FILE, 'utf8'); } catch { /* */ }
      return sendJSON(res, 200, { records: recs, profile });
    }
    if (url === '/api/learning/feedback' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      const pol = body && body.polarity === 'down' ? 'neg' : 'pos';
      try { learnlog.emit('feedback', body && body.sessionId, { polarity: pol, text: '' }); } catch { /* */ }
      return sendJSON(res, 200, { ok: true });
    }
    const learnPatch = url.match(/^\/api\/learning\/([^/]+)$/);
    if (learnPatch && method === 'PATCH') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      const r = prefstore.editRecord(decodeURIComponent(learnPatch[1]), body || {});
      return r ? sendJSON(res, 200, { record: r }) : sendJSON(res, 404, { error: 'not found' });
    }
    if (learnPatch && method === 'DELETE') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      const r = prefstore.deleteRecord(decodeURIComponent(learnPatch[1]));
      return r ? sendJSON(res, 200, { ok: true }) : sendJSON(res, 404, { error: 'not found' });
    }
    // Working Style: user types a plain-language preference; a cheap Haiku oneShot turns
    // it into one or more structured trait records (same shape prefstore uses), routed
    // through applyOps (caps/dedupe/blocklist), then promoted to a high-confidence,
    // user-sourced trait exactly like the inline panel-edit path.
    if (url === '/api/learning/traits' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      const text = String((body && body.text) || '').trim().slice(0, 600);
      if (!text) return sendJSON(res, 200, { records: [], note: 'Type a preference first.' });
      // Tolerant JSON extraction: strip ``` / ```json fences, then grab the first {...} block.
      const parseOps = (raw) => {
        let s = String(raw || '').replace(/```(?:json)?/gi, '').trim();
        const m = s.match(/\{[\s\S]*\}/); if (!m) return [];
        let o; try { o = JSON.parse(m[0]); } catch { return []; }
        const arr = Array.isArray(o && o.ops) ? o.ops : [];
        return arr.filter((op) => op && op.op === 'new' && op.stmt && String(op.stmt).trim() && prefstore.CATS.includes(op.cat)).slice(0, 5)
          .map((op) => ({ op: 'new', cat: op.cat, stmt: String(op.stmt).trim().slice(0, 200) }));
      };
      // Local heuristic: never leave the founder with nothing if the model is unavailable.
      const heuristicOps = () => {
        const low = text.toLowerCase();
        let cat = 'process';
        if (/(slide|deck|page|word|length|bullet|visual|format|structure|layout|short|long|brief|concise|table|chart)/.test(low)) cat = 'format';
        else if (/(email|tone|voice|style|formal|casual|friendly|fluff|executive|succinct|polite|blunt|warm)/.test(low)) cat = 'tone';
        else if (/(tool|use |app |software|platform|template)/.test(low)) cat = 'tools';
        const stmt = text.replace(/\s+/g, ' ').trim().slice(0, 200);
        return stmt ? [{ op: 'new', cat, stmt }] : [];
      };
      let ops = [], usedFallback = false, note = '';
      try {
        const claudeEngine = require('./lib/engine/claude');
        const buildPrompt = (strict) => [
          'You convert a founder\'s plain-language note about how they like work done into structured preference records.',
          'Categories (pick the best fit): tone, format, process, tools, domain.',
          'Each statement must be an imperative rule (<=200 chars), specific and reusable, e.g. "Write emails in an executive, no-fluff style".',
          'If the note contains several distinct preferences, output one record each. If it is empty, vague, or not a work preference, output an empty ops array.',
          (strict ? 'Return ONLY the raw JSON object on a single line, no markdown, no code fences, no prose before or after.' : 'Output STRICT JSON only, no prose: {"ops":[{"op":"new","cat":"tone","stmt":"..."}]}'),
          '', 'NOTE: ' + text,
        ].join('\n');
        let raw = ''; ({ text: raw } = await claudeEngine.oneShot(buildPrompt(false), { model: 'haiku', mcpInherit: 'none', timeout: 30000, maxBuffer: 1 << 20 }));
        ops = parseOps(raw);
        if (!ops.length) { // one stricter retry before giving up on the model
          ({ text: raw } = await claudeEngine.oneShot(buildPrompt(true), { model: 'haiku', mcpInherit: 'none', timeout: 30000, maxBuffer: 1 << 20 }));
          ops = parseOps(raw);
        }
      } catch (e) {
        console.warn('[learning/traits] Haiku call failed:', e && e.message);
        ops = heuristicOps(); usedFallback = true;
        note = 'Couldn’t reach the model, so we saved your words as-is.';
      }
      if (!ops.length && !usedFallback) { // model reachable but produced nothing usable → heuristic
        ops = heuristicOps(); usedFallback = true;
        note = 'Saved your words as a trait (couldn’t auto-refine it).';
      }
      if (!ops.length) return sendJSON(res, 200, { records: [], note: 'Couldn’t turn that into a trait — try rephrasing.' });
      let created = [];
      try {
        const beforeIds = new Set(prefstore.load().map((r) => r.id));
        const after = prefstore.applyOps(ops, [], { explicitStrong: true });
        for (const r of after) {
          if (beforeIds.has(r.id) || r.status === 'deleted') continue;
          const promoted = prefstore.editRecord(r.id, { stmt: r.stmt }) || r; // conf 0.95, source 'user'
          created.push(promoted);
        }
      } catch (e) { console.warn('[learning/traits] store failed:', e && e.message); return sendJSON(res, 200, { records: [], note: 'Couldn’t save that — try again.' }); }
      if (!created.length && !note) note = 'Already knew that — nothing new added.';
      return sendJSON(res, 200, { records: created, note, fallback: usedFallback });
    }
    if (url === '/api/myday' && method === 'GET') {
      const d = loadJSON(MYDAY_FILE, {});
      return sendJSON(res, 200, { items: Array.isArray(d.items) ? d.items : [], archive: Array.isArray(d.archive) ? d.archive : [], day: Number(d.day) || 1 });
    }
    const peek = url.match(/^\/api\/session\/([^/]+)\/preview$/);
    if (peek && method === 'GET') {
      const full = /[?&]full=1/.test(req.url); // technical view opt-in
      return sendJSON(res, 200, await sessionPreview(decodeURIComponent(peek[1]), { plain: !full }));
    }
    const progress = url.match(/^\/api\/session\/([^/]+)\/progress$/);
    if (progress && method === 'GET') {
      return sendJSON(res, 200, await sessionProgress(decodeURIComponent(progress[1])));
    }
    const ask = url.match(/^\/api\/session\/([^/]+)\/ask$/);
    if (ask && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      try { return sendJSON(res, 200, await askCubicle(decodeURIComponent(ask[1]), body)); } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (url === '/api/mcp' && method === 'GET') {
      return sendJSON(res, 200, await mcpServe(/[?&]refresh=1/.test(req.url)));
    }
    if (url === '/api/connectors/catalog' && method === 'GET') {
      return sendJSON(res, 200, await connectorsCatalog());
    }
    const flowM = url.match(/^\/api\/connectors\/flow\/([^/?]+)$/);
    if (flowM && method === 'GET') {
      return sendJSON(res, 200, connectorsFlow(decodeURIComponent(flowM[1])));
    }
    if (url === '/api/schedules' && method === 'GET') {
      return sendJSON(res, 200, { schedules: loadSchedules() });
    }
    if (url === '/api/fs' && method === 'GET') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      const q = new URL(req.url, 'http://localhost').searchParams.get('path');
      try { return sendJSON(res, 200, await listDir(q)); } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (url === '/api/fs/search' && method === 'GET') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      const sp = new URL(req.url, 'http://localhost').searchParams;
      try { return sendJSON(res, 200, await searchDirs(sp.get('q'), sp.get('base'))); } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (url === '/api/fs/mkdir' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      try { return sendJSON(res, 200, await makeDir(body && body.parent, body && body.name)); } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (url === '/api/file/preview' && method === 'GET') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      const pq = new URL(req.url, 'http://localhost').searchParams;
      try { return sendJSON(res, 200, await readMarkdownPreview(pq.get('path'), pq.get('sessionId'))); } catch (e) { return sendJSON(res, e.forbidden ? 403 : 400, { error: e.message }); }
    }
    const draft = url.match(/^\/api\/task\/([^/]+)\/draft$/);
    if (draft && method === 'GET') {
      return sendJSON(res, 200, await readDraft(decodeURIComponent(draft[1])));
    }
    const result = url.match(/^\/api\/task\/([^/]+)\/result$/);
    if (result && method === 'GET') {
      return sendJSON(res, 200, await readResult(decodeURIComponent(result[1])));
    }
    if (url === '/api/channel' && method === 'GET') {
      const qs = new URL(req.url, 'http://localhost').searchParams;
      const sid = qs.get('sessionId');
      const after = qs.has('after') ? Number(qs.get('after')) : null;
      const before = qs.has('before') ? Number(qs.get('before')) : null;
      const limit = qs.has('limit') ? Math.min(200, Math.max(1, Number(qs.get('limit')) || 80)) : 80;
      try {
        // Delta / pagination path: messages only, NO collectOffice (cheap, hot path).
        if (after !== null || before !== null) return sendJSON(res, 200, await channelDelta(sid, { after, before, limit }));
        return sendJSON(res, 200, await buildChannel(sid));
      } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (url === '/api/activity' && method === 'GET') {
      // STAGE 3 read path for the Live Activity experience. FLAG-GATED: with FO_ACTIVITY off the
      // whole stream is dormant, so this returns { enabled:false, events:[], latestSeq:0 } and NOTHING
      // partial can reach the current UI before Stage 5 wires rendering. Delta-friendly: ?after=<seq>
      // returns only events newer than the cursor (reuses activitystore cursor paging); the SSE
      // 'activity' event carries that seq so the client fetches just the delta, never a full refetch.
      const qs = new URL(req.url, 'http://localhost').searchParams;
      const sid = qs.get('sessionId');
      const taskId = qs.has('taskId') ? qs.get('taskId') : undefined;
      const after = qs.has('after') ? Number(qs.get('after')) : undefined;
      const before = qs.has('before') ? Number(qs.get('before')) : undefined;
      const limit = qs.has('limit') ? Math.min(2000, Math.max(1, Number(qs.get('limit')) || 200)) : 200;
      try {
        if (!activityStore.isEnabled()) return sendJSON(res, 200, { enabled: false, events: [], latestSeq: 0 });
        const opts = { limit };
        if (taskId !== undefined) opts.taskId = taskId;
        if (after !== undefined && !Number.isNaN(after)) opts.after = after;
        else if (before !== undefined && !Number.isNaN(before)) opts.before = before;
        const events = await activityStore.list(sid, opts);
        const latestSeq = await activityStore.latestSeq(sid); // GLOBAL latest (across tasks) so the client cursor advances past other-task events too
        return sendJSON(res, 200, { enabled: true, events, latestSeq });
      } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (url === '/api/board' && method === 'GET') {
      // Hot path: the whiteboard scene for one channel. Cheap read, no collectOffice.
      const qs = new URL(req.url, 'http://localhost').searchParams;
      try { return sendJSON(res, 200, await boardStore.read(qs.get('sid') || qs.get('sessionId'))); }
      catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (url === '/api/channel/files' && method === 'GET') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      const qs = new URL(req.url, 'http://localhost').searchParams;
      try { return sendJSON(res, 200, { files: await searchChannelFiles(qs.get('sessionId'), qs.get('q')) }); } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (url === '/api/channel/attach' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      const qs = new URL(req.url, 'http://localhost').searchParams;
      try {
        const buf = await readRawBody(req, ATTACH_MAX_BYTES);
        return sendJSON(res, 200, await saveChannelAttachment(qs.get('sessionId'), qs.get('name'), buf));
      } catch (e) { return sendJSON(res, e.message === 'file too large' ? 413 : 400, { error: e.message === 'file too large' ? 'File is too large to attach (max 15MB).' : e.message }); }
    }
    if (url === '/api/task/attach' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      const qs = new URL(req.url, 'http://localhost').searchParams;
      try {
        const buf = await readRawBody(req, ATTACH_MAX_BYTES);
        return sendJSON(res, 200, await saveStagedAttachment(qs.get('name'), buf));
      } catch (e) { return sendJSON(res, e.message === 'file too large' ? 413 : 400, { error: e.message === 'file too large' ? 'File is too large to attach (max 15MB).' : e.message }); }
    }
    if (url === '/api/file/raw' && method === 'GET') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      const rq = new URL(req.url, 'http://localhost').searchParams;
      try {
        const abs = path.resolve(String(rq.get('path') || ''));
        // Browser-native, safe-to-render types only. pdf → Chromium's built-in viewer (iframe),
        // txt → inline text, images → <img>. No office/binary types. All served INLINE (correct
        // Content-Type, nosniff, no Content-Disposition) so the browser renders instead of downloads.
        const RAW_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', pdf: 'application/pdf', txt: 'text/plain; charset=utf-8' };
        const mime = RAW_MIME[(abs.split('.').pop() || '').toLowerCase()];
        if (!mime) throw new Error('This file type can’t be viewed here.');
        assertInSessionFolder(abs, rq.get('sessionId')); // per-cabin jail when a sessionId is supplied
        const st = fs.statSync(abs);
        if (!st.isFile()) throw new Error('Not a file.');
        if (st.size > ATTACH_MAX_BYTES) throw new Error('This file is too large to view (max 15MB).');
        const buf = fs.readFileSync(abs);
        res.writeHead(200, { 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Content-Length': buf.length });
        return res.end(buf);
      } catch (e) { return sendJSON(res, e.forbidden ? 403 : 400, { error: e.message }); }
    }
    if (url === '/api/artifact' && method === 'GET') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      const rq = new URL(req.url, 'http://localhost').searchParams;
      try {
        const abs = path.resolve(String(rq.get('path') || ''));
        const ext = (abs.split('.').pop() || '').toLowerCase();
        if (ext !== 'html' && ext !== 'htm') throw new Error('Only HTML pages can be showcased.');
        assertInSessionFolder(abs, rq.get('sessionId')); // per-desk jail
        const st = fs.statSync(abs);
        if (!st.isFile()) throw new Error('Not a file.');
        if (st.size > ATTACH_MAX_BYTES) throw new Error('This page is too large to showcase.');
        const buf = fs.readFileSync(abs);
        // Serve ONLY into a sandbox. The CSP `sandbox` header forces an opaque origin even
        // on direct navigation, so an agent's HTML can never reach the office app (no
        // same-origin, no cookies) — it just renders. allow-scripts keeps artifacts interactive.
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': 'sandbox allow-scripts allow-popups allow-forms allow-modals allow-popups-to-escape-sandbox',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          'Content-Length': buf.length,
        });
        return res.end(buf);
      } catch (e) { return sendJSON(res, e.forbidden ? 403 : 400, { error: e.message }); }
    }
    if (url === '/api/claude/auth' && method === 'GET') {
      return sendJSON(res, 200, await claudeAuthStatus(true));
    }
    if (url === '/api/claude/login' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      return sendJSON(res, 200, await claudeLogin());
    }
    if (url === '/api/claude/login/status' && method === 'GET') {
      return sendJSON(res, 200, await claudeLoginStatus());
    }
    if (url === '/api/claude/login/code' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { ok: false, error: e.message }); }
      return sendJSON(res, 200, claudeLoginCode(body && body.code));
    }
    if (url === '/api/claude/consent' && method === 'GET') {
      return sendJSON(res, 200, await consentStatus());
    }
    if (url === '/api/claude/authorize' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      const a = await claudeAuthStatus(true).catch(() => ({ email: null }));
      return sendJSON(res, 200, recordConsent(a && a.email));
    }
    if (url === '/api/claude/switch' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      return sendJSON(res, 200, claudeSwitchAccount());
    }
    if (url === '/api/vercel/auth' && method === 'GET') {
      return sendJSON(res, 200, await vercelAuthStatus(true));
    }
    if (url === '/api/vercel/install' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      return sendJSON(res, 200, vercelInstall());
    }
    if (url === '/api/vercel/install/status' && method === 'GET') {
      return sendJSON(res, 200, vercelInstallStatus());
    }
    if (url === '/api/vercel/login' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      return sendJSON(res, 200, vercelLogin());
    }
    if (url === '/api/vercel/login/status' && method === 'GET') {
      return sendJSON(res, 200, await vercelLoginStatus());
    }
    if (url === '/api/vercel/logout' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      return sendJSON(res, 200, vercelLogout());
    }
    // ---- Built-in image-generation endpoints REMOVED (ChatGPT/Codex image path ripped out). The
    // old /api/image-engine* (login/status/disconnect) and /api/image/generate routes are gone;
    // simple graphics are built in code, and connected image tools are no longer hard-denied. A
    // stale client that still polls /api/image-engine gets a plain "removed" status so it renders
    // disconnected.
    if (url === '/api/image-engine' && method === 'GET') {
      return sendJSON(res, 200, { connected: false, removed: true });
    }
    if (url === '/api/design/status' && method === 'GET') {
      const dq = new URL(req.url, 'http://localhost').searchParams;
      return sendJSON(res, 200, await designAuthStatus(dq.get('refresh')));
    }
    if (url === '/api/design/login' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      // WP-17: Claude Design is a Claude-only capability. On other engines, refuse honestly.
      if (!engine.capabilities.designSync) return sendJSON(res, 409, { reason: 'engine-unsupported', message: 'Claude Design connects through the Claude Code engine only.' });
      return sendJSON(res, 200, designLogin());
    }
    if (url === '/api/design/code' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      if (!engine.capabilities.designSync) return sendJSON(res, 409, { reason: 'engine-unsupported', message: 'Claude Design connects through the Claude Code engine only.' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { ok: false, error: e.message }); }
      return sendJSON(res, 200, submitDesignCode(body && body.code));
    }
    const mcpMut = url === '/api/mcp/add' || url === '/api/mcp/remove' || url === '/api/mcp/auth';
    if (mcpMut && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      try {
        if (url === '/api/mcp/add') return sendJSON(res, 200, await mcpAdd(body));
        if (url === '/api/mcp/remove') return sendJSON(res, 200, await mcpRemove(body.name, body.scope));
        return sendJSON(res, 200, mcpAuth(body.action, body.name));
      } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (url === '/api/connectors/connect' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      try { return sendJSON(res, 200, await connectorsConnect(body.id, body.engine)); } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (url === '/api/connectors/reauthorize' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      try { return sendJSON(res, 200, await connectorsReauthorize(body.id, body.engine)); } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (url === '/api/connectors/disconnect' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      try { return sendJSON(res, 200, await connectorsDisconnect(body.id, body.engine, !!body.confirm)); } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if ((url === '/api/connectors/enable' || url === '/api/connectors/disable') && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      try { return sendJSON(res, 200, await connectorsToggle(body.id, body.engine, url.endsWith('/enable'))); } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (url === '/api/connectors/cancel' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      return sendJSON(res, 200, connectorsCancel(body.flowId));
    }
    if (url === '/api/connectors/paste' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      return sendJSON(res, 200, connectorsPaste(body.id, body.url));
    }
    if (url === '/api/connectors/refresh' && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { body = {}; }
      const one = String((body && body.server) || '').trim();
      try { return sendJSON(res, 200, one ? await mcpGetOne(one) : await mcpServe(true)); } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (url === '/api/classify' && method === 'POST') {
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      // Accept the one-box alias: {text} is the same as {task}.
      const ctask = body.task || body.text || '';
      // fast=1 → the INSTANT (refined) keyword team for the live as-you-type preview; no LLM call.
      const { team, name } = body.fast ? { team: classifyTeam(ctask), name: fallbackName(ctask) } : await classifyTaskSmart(ctask);
      return sendJSON(res, 200, { team, name, roster: team.map((t) => ({ ...t, role: ROLE_REGISTRY[t.roleKey].role, cat: ROLE_REGISTRY[t.roleKey].cat })) });
    }
    const mutating = ['/api/task', '/api/task/add', '/api/task/dequeue', '/api/task/review', '/api/task/stop', '/api/task/dismiss',
      '/api/task/restart', '/api/task/close', '/api/task/rehire', '/api/task/settings', '/api/task/remote', '/api/open', '/api/task/goal',
      '/api/task/answer', '/api/task/unblock', '/api/channel/send', '/api/channel/rename', '/api/open-url', '/api/board/save',
      '/api/task/markdone', '/api/roles/save', '/api/roles/reset', '/api/roles/add', '/api/roles/delete', '/api/roles/draft', '/api/skills/install', '/api/skills/save', '/api/skills/add',
      '/api/session/dismiss', '/api/session/restore', '/api/config', '/api/archive/clear',
      '/api/schedule', '/api/schedule/update', '/api/schedule/remove', '/api/myday',
      '/api/desk', '/api/desk/clear', '/api/founder/brief', '/api/reveal', '/api/delete'].includes(url);
    if (mutating && method === 'POST') {
      if (!localHost(req) || !sameOrigin(req)) return sendJSON(res, 403, { error: 'forbidden' });
      let body; try { body = await readBody(req); } catch (e) { return sendJSON(res, e.statusCode || 400, { error: e.message }); }
      try {
        if (url === '/api/board/save') {
          // An agent (or the editor) drops a whole Excalidraw scene onto a channel's
          // board. Validate + persist, then nudge any open channel to refetch the preview.
          const sid = body.sid || body.sessionId;
          const out = await boardStore.write(sid, body.scene, body.title);
          broadcast('board', { sessionId: sid });
          return sendJSON(res, 200, out);
        }
        if (url === '/api/task') {
          // WP-23: lapsed subscription → refuse new work with the plain message; reads stay open.
          if (getOfficeState() === 'read-only') return sendJSON(res, 200, { ok: false, readOnly: true, message: readOnlyMessage() });
          // ONE-BOX SEAM: a normal task arrives as just { text }. Default everything the
          // founder didn't send — the classifier picks the team, the folder is auto-created
          // (launchTask), model/effort/permission fall back to office defaults. The optional
          // "More options" fields still ride through if present. `checkFirst` is the single
          // new toggle: on → run to a reviewable result and stop for the founder's sign-off.
          if (body.text && !body.task) body.task = body.text;
          if (body.checkFirst && body.needsApproval === undefined) body.needsApproval = true;
          // "Chat first": no worker, no approval gate — launchTask reads body.chatFirst.
          if (body.repeat && body.repeat !== 'once') { // recurring: create a schedule + fire the first run now
            const sch = createSchedule({ name: body.name, task: body.task, dir: body.dir, permissionMode: body.permissionMode, model: body.model, needsApproval: body.needsApproval, cadence: body.repeat });
            runSchedules();
            return sendJSON(res, 200, { ok: true, schedule: sch });
          }
          return sendJSON(res, 200, { ok: true, task: await launchTask(body) });
        }
        if (url === '/api/task/add') {
          // WP-23: lapsed subscription → refuse new work; reads stay open.
          if (getOfficeState() === 'read-only') return sendJSON(res, 200, { ok: false, readOnly: true, message: readOnlyMessage() });
          if (body.text && !body.task) body.task = body.text; // accept the one-box {text} alias here too
          // NO IMAGE ROUTING on the add-to-channel path either — image work rides to the running/
          // queued worker like any other task; simple graphics are built in code, and image
          // generation via a connected tool is allowed (no blanket deny).
          // Live cabin: hand the new work straight to the running worker over its
          // channel — it's picked up now (or right after the current step), no queue,
          // no respawn.
          const lw = livePool.get(body.sessionId);
          if (lw && lw.state !== 'exited') {
            const wasBusy = lw.state === 'busy';
            const addText = String(body.task || '').trim();
            lw.send('A new task from the founder — pick it up and see it through:\n\n' + addText);
            // Show the added task in the channel too (the detached path stores it via
            // addTaskToSession; the live path did lw.send only, so the founder's added
            // work was missing from history).
            try { await channelStore.append(body.sessionId, { kind: 'chat', from: 'founder', text: addText }); } catch { /* */ }
            return sendJSON(res, 200, { ok: true, live: true, waiting: wasBusy });
          }
          // Same session, not a new one: inherit the worker's own model / autonomy /
          // effort unless the caller explicitly overrides. Never renames the cubicle.
          const recs = loadTasks().filter((t) => t.sessionId === body.sessionId);
          const base = recs[recs.length - 1] || {};
          // Don't let work vanish: a live session the office DOESN'T own (a terminal
          // session) can never be resumed, so queuing to it would strand the task
          // forever. Refuse clearly instead. (A launched cabin, busy or done, is fine
          // — it queues and runs when free.)
          const isLaunched = recs.some((t) => t.launchedBy);
          if (!isLaunched && await sessionIsLive(body.sessionId)) {
            return sendJSON(res, 400, { error: 'This channel is your own live terminal session — the office can’t add work to it here. Start a New one instead.' });
          }
          const item = await enqueueTask({
            sessionId: body.sessionId, task: body.task,
            permissionMode: body.permissionMode || base.permissionMode,
            model: body.model || base.model,
            effort: body.effort || base.effort,
          });
          dispatchQueues();
          // Tell the client whether it started now or is waiting behind live work, so
          // the founder gets honest feedback instead of a silent queue.
          const willWait = await sessionIsLive(body.sessionId);
          return sendJSON(res, 200, { ok: true, queued: item, waiting: willWait });
        }
        if (url === '/api/task/dequeue') return sendJSON(res, 200, await dequeueTask(body.sessionId, body.queueId));
        if (url === '/api/task/review') return sendJSON(res, 200, await reviewTask(body.taskId, body.decision, body.note));
        if (url === '/api/task/restart') return sendJSON(res, 200, { ok: true, task: await restartTask(body.id) });
        if (url === '/api/task/close') return sendJSON(res, 200, await closeTask(body.id, body.mode));
        if (url === '/api/task/rehire') return sendJSON(res, 200, await rehireTask(body.id));
        if (url === '/api/archive/clear') {
          const removed = await purgeArchived(null);
          // ASK 5: clearing the office also clears the desk's ephemeral milestone log. Deliverable
          // FILES are never touched — only the log. Post a farewell note into the founder cabin.
          const clearedLog = clearDeskNote();
          try { await founderPost('📓 Desk cleared. The running milestone log was reset — every file your teams delivered is untouched and still in its channel.', { kind: 'desk-clear' }); } catch { /* */ }
          broadcast('task', {});
          return sendJSON(res, 200, { ok: true, removed, clearedLog });
        }
        if (url === '/api/task/settings') return sendJSON(res, 200, await setTaskSettings(body.id, body));
        if (url === '/api/task/remote') { const rr = body.action === 'stop' ? await stopRemote(body.id) : await startRemote(body.id); return sendJSON(res, (rr && rr.reason === 'engine-unsupported') ? 409 : 200, rr); }
        if (url === '/api/open') return sendJSON(res, 200, openDeliverable(body.path));
        if (url === '/api/reveal') return sendJSON(res, 200, revealDeliverable(body.path));
        if (url === '/api/delete') return sendJSON(res, 200, deleteDeliverable(body.path));
        if (url === '/api/open-url') return sendJSON(res, 200, openExternalUrl(body.url));
        if (url === '/api/task/goal') return sendJSON(res, 200, await setTaskGoal(body.id, body.goal));
        if (url === '/api/task/stop') return sendJSON(res, 200, { ok: true, task: await stopTask(body.id) });
        if (url === '/api/task/markdone') return sendJSON(res, 200, await markDoneTask(body.id));
        if (url === '/api/roles/save') return sendJSON(res, 200, saveRoleOverride(body.key, body));
        if (url === '/api/roles/reset') return sendJSON(res, 200, resetRoleOverride(body.key));
        if (url === '/api/roles/add') return sendJSON(res, 200, addRole(body));
        if (url === '/api/roles/delete') return sendJSON(res, 200, deleteRole(body.key));
        if (url === '/api/roles/draft') return sendJSON(res, 200, await draftRoleInstruction(body));
        if (url === '/api/skills/install') return sendJSON(res, 200, await installSkill(body));
        if (url === '/api/skills/add') return sendJSON(res, 200, await addSkill(body));
        if (url === '/api/skills/save') return sendJSON(res, 200, saveSkill(body));
        if (url === '/api/task/dismiss') return sendJSON(res, 200, await dismissTask(body.id));
        if (url === '/api/task/answer') return sendJSON(res, 200, await answerTask(body.sessionId, body.answer));
        if (url === '/api/task/unblock') return sendJSON(res, 200, await unblockTask(body.id, body.note));
        if (url === '/api/channel/send') return sendJSON(res, 200, await channelSend(body.sessionId, body.text, body.answering, body.attachments, body.ask));
        if (url === '/api/channel/rename') {
          // Founder renames a channel/cabin from its header. Persist to names.json (the SAME
          // store collectOfficeUncached applies at c.name = loadNames()[sessionId], and that
          // buildChannel reads back), so the new name survives refresh everywhere. A blank name
          // deletes the override so it reverts to the auto action-name. Max 80 chars, one line.
          const sid = String(body.sessionId || '').trim();
          if (!sid) return sendJSON(res, 400, { error: 'missing sessionId' });
          const clean = String(body.name || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
          const fnames = loadFounderNames();
          if (clean) fnames[sid] = clean; else delete fnames[sid]; // blank reverts to the auto name
          saveJSON(FOUNDER_NAMES_FILE, fnames);
          officeCache = { t: 0, data: null, inflight: null }; // bust the 2s cache so the new name shows at once
          try { broadcast('office', { sessionId: sid }); } catch { /* */ }
          return sendJSON(res, 200, { ok: true, name: clean || null });
        }
        if (url === '/api/config') return sendJSON(res, 200, { ok: true, config: saveOfficeConfig(body && typeof body === 'object' ? body : {}) });
        if (url === '/api/founder/brief') return sendJSON(res, 200, await runFounderBrief(true)); // run the morning brief now (test/on-demand)
        if (url === '/api/desk') { const desk = saveDesk(body || {}); return sendJSON(res, 200, { ok: true, desk }); }
        if (url === '/api/desk/clear') {
          // ASK 5: the desk log is ephemeral — clearing the desk deletes it. Deliverable FILES
          // are NOT touched. First post an end-of-desk summary into the founder cabin.
          const removed = clearDeskNote();
          try { await founderPost('📓 Desk log cleared. Everything your teams delivered is still in their channels — only the running milestone log was reset.', { kind: 'desk-clear' }); } catch { /* */ }
          return sendJSON(res, 200, { ok: true, cleared: removed });
        }
        if (url === '/api/myday') {
          // Client owns the whole planner shape; server just persists it durably.
          const items = Array.isArray(body.items) ? body.items : [];
          const archive = Array.isArray(body.archive) ? body.archive : [];
          const day = Number(body.day) || 1;
          // Persist streak fields too so the Day-streak counter survives reloads.
          const streak = Number(body.streak) || 0;
          const lastDoneDay = body.lastDoneDay == null ? null : Number(body.lastDoneDay);
          saveJSON(MYDAY_FILE, { items, archive, day, streak, lastDoneDay });
          return sendJSON(res, 200, { ok: true });
        }
        if (url === '/api/session/dismiss') return sendJSON(res, 200, body.kill ? await killSession(body.sessionId) : dismissSession(body.sessionId));
        if (url === '/api/session/restore') return sendJSON(res, 200, restoreSession(body.sessionId));
        if (url === '/api/schedule') return sendJSON(res, 200, { ok: true, schedule: createSchedule(body) });
        if (url === '/api/schedule/update') return sendJSON(res, 200, { ok: true, schedule: updateSchedule(body.id, body) });
        if (url === '/api/schedule/remove') return sendJSON(res, 200, removeSchedule(body.id));
        return sendJSON(res, 404, { error: 'not found' });
      } catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    serveStatic(req, res);
  } catch (e) {
    console.error('request error:', e);
    try { sendJSON(res, 500, { error: 'Something went wrong on our end — please try again.' }); } catch { /* sent */ }
  }
});

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));

if (require.main === module) {
  let relaunchTries = 0;
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE' && process.env.FO_RELAUNCH === '1' && relaunchTries < 40) {
      // We're the fresh process spawned by /api/app/restart; the old server is still
      // draining its port. Retry the bind for up to ~10s until it lets go.
      relaunchTries++;
      setTimeout(() => { try { server.listen(PORT, HOST_ADDR); } catch { /* */ } }, 250);
      return;
    }
    if (e.code === 'EADDRINUSE') {
      console.error(`\n  ✋ Another office is already running on port ${PORT}.`);
      console.error(`     Find it:  lsof -nP -iTCP:${PORT} -sTCP:LISTEN`);
      console.error(`     Stop it:  kill <that exact pid>   (never blanket-kill node)\n`);
      process.exit(1);
    }
    console.error('server error:', e);
  });
  ensureEngineRollout(); // WP-19/Part D: silently map existing users to claude; fresh installs see the chooser
  server.listen(PORT, HOST_ADDR, () => {
    try { fs.writeFileSync(path.join(FLEET_DIR, 'server.pid.json'), JSON.stringify(BOOT)); } catch { /* */ }
    console.log(`\n  🏢  Founders Office is live\n`);
    console.log(`      Open   http://localhost:${PORT}`);
    console.log(`      Data   ${SESSIONS_DIR}`);
    console.log(`      Tasks  ${TASKS_FILE}`);
    console.log(`      Ctrl+C to stop\n`);
    sweepStagingDir(); // best-effort: clear New-Task uploads abandoned >24h ago
  });
  // Drain queued tasks into idle sessions, and fire due recurring schedules.
  setInterval(() => { dispatchQueues().catch(() => {}); }, 4000);
  setInterval(() => { runSchedules().catch(() => {}); }, 30000);
  runSchedules().catch(() => {});
  // Founder morning brief — wall-clock, once per weekday at/after the configured hour.
  // Check every minute; a boot after the hour catches up (laptop off = off).
  setInterval(() => { maybeRunFounderBrief().catch(() => {}); }, 60000);
  maybeRunFounderBrief().catch(() => {});
  // WP-5: background connector freshness — refresh the MCP cache once per TTL window while
  // the app is open, so a status change on disk surfaces within ≤10 min without the founder
  // opening the modal. Coalesced + engine-tagged; never blocks a request (kickMcpRefresh).
  setInterval(() => { try { if (Date.now() - (mcpCache.at || 0) >= MCP_TTL) kickMcpRefresh(); } catch { /* */ } }, MCP_TTL);
  // Server-owned freshness: a forced scan every 2.5s keeps finish-detection and status
  // diffs flowing (→ SSE) even with zero browsers open. Previously this cadence came
  // from the client's own /api/office poll; now the server owns it.
  setInterval(() => { collectOffice(true).catch(() => {}); }, 2500);
  // Task supervisor: the durable recovery sweep (auto-resume interrupted tasks, kill+resume
  // frozen workers, auto-continue heartbeat-yields). Runs shortly after boot — which is also
  // how a task survives a server restart: reconcile marks the reboot-orphaned worker interrupted,
  // this sweep auto-resumes it — then on the SUPERVISE_MS cadence.
  setTimeout(() => { superviseTasks().catch(() => {}); }, 8000);
  setInterval(() => { superviseTasks().catch(() => {}); }, SUPERVISE_MS);
  // Auto-purge archived channels older than 3 days — at boot then hourly. Keeps the
  // Archive from growing without bound; the founder can also "Clear all" by hand.
  { const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;
    purgeArchived(THREE_DAYS).catch(() => {});
    setInterval(() => { purgeArchived(THREE_DAYS).catch(() => {}); }, 60 * 60 * 1000); }
  // Purge grace-trash from closed channels older than 30 days — at boot then daily.
  { const trashRoot = path.join(DEFAULT_WORK_DIR, '.trash'), WK = 30 * 24 * 60 * 60 * 1000;
    channelStore.gcTrash(trashRoot, WK).catch(() => {});
    setInterval(() => { channelStore.gcTrash(trashRoot, WK).catch(() => {}); }, 24 * 60 * 60 * 1000); }
  // --- Antria self-learning: consolidation scheduler + Stage-1 pending watcher ---
  // Consolidation uses Claude Haiku (the user's own auth) regardless of the active engine.
  try {
    const claudeEngine = require('./lib/engine/claude');
    distiller.init({
      oneShot: claudeEngine.oneShot,
      // "idle" = no live worker running. Detached workers unref quickly; live workers are the
      // reliable in-process signal. Nightly still fires regardless of idle.
      isIdle: () => livePool.size === 0,
      // Map a snapshot basename → its current on-disk path in the session's working folder,
      // so consolidation can diff first-draft vs final (WP3). Returns null if gone.
      resolveFinal: (sid, base) => {
        try { const rec = loadTasks().find((t) => t.sessionId === sid && t.dir); if (!rec) return null; const p = path.join(rec.dir, base); return fs.existsSync(p) ? p : null; } catch { return null; }
      },
    });
  } catch (e) { console.warn('[learning] distiller init failed:', e && e.message); }
  // Hand-seed on FRESH install only (prefs.jsonl absent) so injection works day 1, before
  // anything is learned. Seed bullets are the office's own house-style — safe, on-brand,
  // and fully visible/editable/deletable in "What Antria knows about you". regenProfile then
  // builds core-profile.md from these; consolidation never wipes them (they're real records).
  try {
    if (!fs.existsSync(prefstore.PREFS_FILE)) {
      const now = Date.now();
      const mk = (cat, stmt) => ({ id: 'p_seed' + crypto.randomBytes(3).toString('hex'), cat, stmt, ev: 2, conf: 0.7, created: now, lastConfirmed: now, status: 'active', sids: [], source: 'seed' });
      prefstore.save([
        mk('tone', 'Lead with the outcome in one plain sentence; drop preamble and filler.'),
        mk('format', 'Hand over the finished file the founder opens, never the code that builds it.'),
        mk('process', 'Write in plain English — no jargon, tool names, or code in founder-facing replies.'),
      ]);
      prefstore.regenProfile();
    }
  } catch (e) { console.warn('[learning] seed failed:', e && e.message); }
  // Time trigger: every 10 min → tick() (idle/nightly consolidate + decay + purge + monthly compaction).
  setInterval(() => { distiller.tick().catch(() => {}); }, 10 * 60 * 1000);
  learnlog.purgeOldDrafts().catch(() => {});
  // Volume trigger + "updating memory…" ribbon: watch pending.jsonl for growth.
  try {
    let memT = null;
    const onPendingGrow = () => {
      if (memT) return; memT = setTimeout(() => { memT = null; }, 1500); // debounce
      // Ribbon: notify open channels; sid parsed lazily client-side from the newest line is
      // overkill — a project-level "updating memory" nudge is enough for v1.
      try { broadcast('memlearn', { at: Date.now() }); } catch { /* */ }
      distiller.maybeVolume().catch(() => {});
    };
    fs.watch(learnlog.LEARN_DIR, (evt, fname) => { if (fname === 'pending.jsonl') onPendingGrow(); });
  } catch (e) { console.warn('[learning] pending watch failed:', e && e.message); }
  // Tail every launched cabin that isn't long-finished, so live worker output flows
  // into the ChannelStore even before the founder opens the channel.
  try {
    const RECENT = 30 * 60 * 1000;
    const seen = new Set();
    for (const t of loadTasks()) {
      if (!t.sessionId || seen.has(t.sessionId)) continue;
      if (t.finishedAt && (Date.now() - t.finishedAt) > RECENT) continue;
      seen.add(t.sessionId); tailer.track(t.sessionId);
    }
  } catch (e) { console.warn('boot tail failed:', e && e.message); }
  pruneDismissedRecs().catch(() => {}); // clear long-finished, dismissed records at boot
  // Live workers are server-owned (not detached) — shut them down cleanly when the
  // office stops so we don't leave orphaned stream-json processes behind.
  const shutdown = () => { for (const lw of livePool.values()) { try { lw.kill(); } catch { /* */ } } process.exit(0); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
}

module.exports = { collectOffice, parseTranscript, roleFor, prettifyFolder, pickName, initialsFor, sessionAlive, classifyTask, launchTask, enqueueTask, dispatchQueues, ROLE_REGISTRY, extractAsk, extractBlocked, looksLikeQuestion, isInformationalAsk, installSkill, parseGithubUrl, SKILLS_HOME, founderStatus, verifyingActive, GATE_VERIFY_TTL_MS, settlingActive, GATE_SETTLE_TTL_MS, deriveGateStatus, parseDeliverableSentinels, declaresTerminalFinish, deliveryCardKind, decideDeclaredDeliverableSet, findFileUnderDir, isCaptureFrame, dropCaptureFramesWhenVideo, isVideoDeliverable, activityStore, recordActivity, finishActivityEvent, logSpecialistJoin, recordWorkerUpdate };
