'use strict';
/* ----------------------------------------------------------------------------
 * Transcript tailer — the ONLY writer of worker messages into the ChannelStore.
 *
 * Each tracked session has a Claude Code transcript JSONL that the CLI appends to
 * as the worker streams. We hold a per-file byte offset and, whenever the file
 * grows, parse ONLY the appended lines (keeping any trailing partial line in a
 * remainder buffer) and map each entry through store.lineToChannelMsgs(skipUser).
 *
 * First track of an EXISTING transcript starts the offset at end-of-file — the
 * pre-existing history enters via store.ensureBackfill, so the tailer never
 * re-emits it (which would flood the channel with duplicates).
 *
 * Change detection is fs.watch on the transcript's directory (one shared watcher
 * per directory) PLUS a 2s stat-poll safety net (fs.watch drops events on macOS).
 *
 * No require('../server.js') — everything server-side arrives via init({...}).
 * ------------------------------------------------------------------------- */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const readline = require('readline');

let store = null;
let transcriptPathFor = async () => null;
let resolvePerson = null;
// Ask-mode: channelAsk appends the read-only reply itself (with "just chatting" styling)
// and registers its text here; if the same reply also lands in the transcript, we skip
// that one un-styled echo. Returns true when the given lead text should be dropped.
let suppressAssistant = () => false;
// Fired ONCE per real specialist join — the first time a delegated sub-agent's own
// transcript appears with a known role. Lets the server log "Brought in X (Role)" as a
// desk milestone / founder-cabin update, gated to genuine joins (a sub-transcript only
// exists once the Agent actually spawned, so speculative/errored delegations never fire).
let onTeamJoin = null;
// Team Work box plumbing (injected by server.js). activeTaskId(sid) → the sid's current task id,
// stamped on each worker message so the inline box can claim/anchor it. onWorkerMsg(sid, msg) →
// mirror a substantive worker progress message into the activity stream (the box's real content).
// Both default to inert no-ops so the tailer stays standalone + cycle-free.
let activeTaskId = () => null;
let onWorkerMsg = () => {};
// onSpecialistDone(sid, roleKey, who) — fired ONCE when a delegated specialist's sub-transcript has
// gone quiet (it finished its part), so the Team Work box can flip that lane to ✓ DONE while the
// lead keeps working. Inert no-op by default.
let onSpecialistDone = () => {};
function init(injected) {
  if (injected.store) store = injected.store;
  if (injected.transcriptPathFor) transcriptPathFor = injected.transcriptPathFor;
  if (injected.resolvePerson) resolvePerson = injected.resolvePerson;
  if (injected.suppressAssistant) suppressAssistant = injected.suppressAssistant;
  if (injected.onTeamJoin) onTeamJoin = injected.onTeamJoin;
  if (injected.activeTaskId) activeTaskId = injected.activeTaskId;
  if (injected.onWorkerMsg) onWorkerMsg = injected.onWorkerMsg;
  if (injected.onSpecialistDone) onSpecialistDone = injected.onSpecialistDone;
}
// Append a worker message, stamping the active taskId when the mapper didn't set one (so the Team
// Work box can group/anchor it), then mirror substantive progress prose into the activity stream.
// Fire-and-forget on the mirror; the append itself is awaited exactly as before. Returns the append.
async function appendWorker(sid, msg) {
  let taskId = msg.taskId;
  if (taskId == null) { try { taskId = activeTaskId(sid); } catch { taskId = null; } }
  const full = Object.assign({}, msg, { taskId: taskId == null ? null : taskId });
  const appended = await store.append(sid, full);
  try { onWorkerMsg(sid, appended || full); } catch { /* never disturb the tail */ }
  return appended;
}

const tracked = new Map();  // sessionId -> { file, offset, remainder, reading, pending }
const dirWatchers = new Map(); // dir -> fs.FSWatcher
let pollTimer = null;

// The office's leads DELEGATE via the Agent tool; a delegated worker's Write/Edit
// calls land in the sub-agent transcript, NOT the lead's. So to attribute files by
// evidence we also scan <projectDir>/<sessionId>/subagents/agent-*.jsonl.
function subDirFor(mainFile, sid) { return path.join(path.dirname(mainFile), sid, 'subagents'); }

// Persist each session's byte offset so a server restart RESUMES from where it left
// off instead of jumping to EOF — otherwise anything the worker wrote while the office
// was down (or restarting) is silently lost from the channel and files.json.
function offsetPath(sid) { return path.join(store.CHANNELS_DIR, sid + '.offset.json'); }
function loadOffsetState(sid) { try { return JSON.parse(fs.readFileSync(offsetPath(sid), 'utf8')); } catch { return null; } }
function persistOffsetState(sid) {
  const st = tracked.get(sid); if (!st || !st.file) return;
  if (st.offset === st.lastPersisted) return;
  try { fs.writeFileSync(offsetPath(sid), JSON.stringify({ file: st.file, offset: st.offset, subOffsets: Object.fromEntries(st.subOffsets) })); st.lastPersisted = st.offset; } catch { /* */ }
}

async function track(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid || tracked.has(sid)) return;
  const file = await transcriptPathFor(sid);
  if (!file) { // transcript not written yet — retry lazily via the poll loop
    tracked.set(sid, { file: null, offset: 0, remainder: '', lastRemainder: '', remainderSince: 0, reading: false, pending: false, subDir: null, subOffsets: new Map(), lastPersisted: -1, catchUp: false });
    ensurePoll();
    return;
  }
  let size = 0; try { size = (await fsp.stat(file)).size; } catch { /* */ }
  const subDir = subDirFor(file, sid);
  // Resume from the persisted offset if we have one for THIS transcript; a gap between
  // it and EOF is real work done while we were down, replayed on the first drain. No
  // saved state → start at EOF (a first-ever track; history enters via ensureBackfill,
  // which the tailer must never re-emit). A saved offset past EOF means the file was
  // rotated/truncated → re-read from 0 (dedup below guards against re-storing).
  const saved = loadOffsetState(sid);
  let offset = size, subOffsets = new Map(), catchUp = false;
  if (saved && saved.file === file && typeof saved.offset === 'number') {
    offset = saved.offset <= size ? saved.offset : 0;
    if (saved.subOffsets && typeof saved.subOffsets === 'object') subOffsets = new Map(Object.entries(saved.subOffsets));
    catchUp = offset < size;
  }
  tracked.set(sid, { file, offset, remainder: '', lastRemainder: '', remainderSince: 0, reading: false, pending: false, subDir, subOffsets, lastPersisted: offset, catchUp });
  watchDir(path.dirname(file));
  watchDir(subDir);
  ensurePoll();
  if (catchUp) drain(sid); // replay the downtime gap right away
}

function untrack(sessionId) {
  const sid = String(sessionId || '').trim();
  const st = tracked.get(sid);
  if (st && st.subDir) { // drop this session's sub-agent bookkeeping so the maps don't grow forever
    for (const map of [subMeta, subRecap, subPrevSize, subStable]) for (const k of [...map.keys()]) if (k.startsWith(st.subDir)) map.delete(k);
    for (const k of [...subPosted]) if (k.startsWith(st.subDir)) subPosted.delete(k);
    for (const k of [...teamJoined]) if (k.startsWith(st.subDir)) teamJoined.delete(k);
  }
  tracked.delete(sid);
  try { fs.unlinkSync(offsetPath(sid)); } catch { /* */ }
}

function watchDir(dir) {
  if (!dir || dirWatchers.has(dir)) return;
  try {
    const w = fs.watch(dir, () => { for (const [sid, st] of tracked) if (st.file && (path.dirname(st.file) === dir || st.subDir === dir)) drain(sid); });
    dirWatchers.set(dir, w);
  } catch { /* dir may not exist yet — the poll loop retries */ }
}

function ensurePoll() {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    for (const [sid, st] of tracked) {
      if (!st.file) { resolveLate(sid); continue; }
      drain(sid);
    }
  }, 2000);
  if (pollTimer.unref) pollTimer.unref();
}

async function resolveLate(sid) {
  const st = tracked.get(sid); if (!st || st.file) return;
  const file = await transcriptPathFor(sid); if (!file) return;
  let size = 0; try { size = (await fsp.stat(file)).size; } catch { return; }
  // A late-appearing transcript is brand new (this session's own fresh work), so
  // start at 0 and let the tailer emit everything — there's no prior history to skip.
  st.file = file; st.offset = 0; st.subDir = subDirFor(file, sid); st.lastPersisted = -1; st.catchUp = false;
  watchDir(path.dirname(file)); watchDir(st.subDir); drain(sid);
}

// Read appended bytes since offset, emit complete lines, keep the partial tail.
async function drain(sid) {
  const st = tracked.get(sid);
  if (!st || !st.file) return;
  if (st.reading) { st.pending = true; return; } // coalesce concurrent triggers
  st.reading = true;
  try {
    let size; try { size = (await fsp.stat(st.file)).size; } catch { st.reading = false; return; }
    if (size <= st.offset) {
      // No new bytes. If an unterminated FINAL line has sat in remainder through the
      // quiescence window, the stream was cut off mid-write — flush it now (see below) so a
      // dropped-connection artifact lands under the turn it belongs to, not the next query.
      await maybeFlushRemainder(sid);
      st.reading = false; if (st.pending) { st.pending = false; drain(sid); } return;
    }
    const chunk = await readRange(st.file, st.offset, size);
    st.offset = size;
    const text = st.remainder + chunk;
    const lines = text.split('\n');
    st.remainder = lines.pop(); // last element is a partial (or '') line
    st.lastRemainder = ''; st.remainderSince = 0; // fresh bytes arrived → restart the idle-flush timer
    // On a restart catch-up, a crash between store.append and persisting the offset can
    // make us re-read already-stored lines. Dedup this batch against recent stored
    // messages by (kind, ts, text) — precise, so a legit repeat (different ts) still shows.
    let seen = null;
    if (st.catchUp) { try { const recent = await store.list(sid, { limit: 300 }); seen = new Set(recent.map((m) => m.kind + ' ' + (m.ts || 0) + ' ' + (m.text || ''))); } catch { seen = new Set(); } }
    for (const line of lines) {
      const s = line.trim(); if (!s) continue;
      let o; try { o = JSON.parse(s); } catch { continue; }
      const ts = o.timestamp ? Date.parse(o.timestamp) : undefined;
      const msgs = store.lineToChannelMsgs(o, { sessionId: sid, skipUser: true });
      for (const m of msgs) {
        if (m.kind === 'question' || m.kind === 'blocked') {
          const last = await store.lastKindText(sid, m.kind);
          if (last && last === m.text) continue; // dedupe a repeated ask/blocker
        }
        if (seen && seen.has(m.kind + ' ' + (ts || 0) + ' ' + (m.text || ''))) continue; // replay of an already-stored line
        if (m.meta && m.meta.streamError && await isDupStreamError(sid, m)) continue; // one cut-off notice, not many
        if ((m.kind === 'update' || m.kind === 'chat') && m.from === 'lead' && suppressAssistant(sid, m.text)) continue; // ask reply already posted by channelAsk
        await appendWorker(sid, { ...m, ts });
      }
    }
    await drainSubagents(sid); // harvest file evidence from delegated workers
    st.catchUp = false; // the gap (if any) is now replayed
    persistOffsetState(sid);
  } catch { /* transient read error — next tick retries */ }
  st.reading = false;
  if (st.pending) { st.pending = false; drain(sid); }
}

// Only ONE "your previous reply was cut off" notice — a re-read of the same artifact (or a
// second detection path) must not stack duplicates. Compares against the most recent few.
async function isDupStreamError(sid, m) {
  try { const recent = await store.list(sid, { limit: 6 }); return recent.some((x) => x.meta && x.meta.streamError && x.text === m.text); }
  catch { return false; }
}

// Idle-flush the remainder buffer. Normally the last (partial) line stays buffered until the
// NEXT append completes it with a newline — correct for live streaming. But a stream killed
// mid-write leaves a COMPLETE-but-newline-less final entry (e.g. the "API Error: Connection
// closed mid-response" artifact) stranded in remainder; without this it would only surface an
// hour later when the founder's next query resumes the CLI — popping in under that new query.
// So once the tail has sat UNCHANGED through the quiescence window (~2 poll ticks) with no new
// bytes, if it parses as a complete JSON entry we emit it now, stamped with the file's mtime
// (it happened earlier). If it does NOT parse it's genuinely truncated → leave it (never emit
// half-JSON). The offset already covers these bytes, so clearing remainder can't lose data and
// a later resume won't re-read this line.
async function maybeFlushRemainder(sid) {
  const st = tracked.get(sid);
  if (!st || !st.file) return;
  const rem = st.remainder;
  if (!rem || !rem.trim()) { st.lastRemainder = ''; st.remainderSince = 0; return; }
  if (rem !== st.lastRemainder) { st.lastRemainder = rem; st.remainderSince = Date.now(); return; } // just observed — start the clock
  if (Date.now() - (st.remainderSince || 0) < 4000) return;   // not quiet long enough (≥2 of the 2s ticks)
  let o; try { o = JSON.parse(rem.trim()); } catch { return; } // truly truncated half-JSON → never emit
  let mtime; try { mtime = (await fsp.stat(st.file)).mtimeMs; } catch { mtime = Date.now(); }
  const ts = o.timestamp ? Date.parse(o.timestamp) : mtime;
  st.remainder = ''; st.lastRemainder = ''; st.remainderSince = 0; // consume it — offset already points past these bytes
  for (const m of store.lineToChannelMsgs(o, { sessionId: sid, skipUser: true })) {
    if (m.kind === 'question' || m.kind === 'blocked') { const last = await store.lastKindText(sid, m.kind); if (last && last === m.text) continue; }
    if (m.meta && m.meta.streamError && await isDupStreamError(sid, m)) continue;
    if ((m.kind === 'update' || m.kind === 'chat') && m.from === 'lead' && suppressAssistant(sid, m.text)) continue;
    await appendWorker(sid, { ...m, ts });
  }
}

// Scan this session's sub-agent transcripts for (1) Write/Edit file evidence and (2)
// each specialist's FINAL recap, which we attribute to that specialist and post to the
// channel — so the founder hears the team's own voices, not one anonymous lead.
// Per-file offsets so we read only appends.
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const subMeta = new Map();     // file -> { toolUseId, agentType } from the .meta.json sidecar
const subRecap = new Map();    // file -> the latest assistant text (the running recap)
const subPrevSize = new Map(); // file -> size at the previous drain
const subStable = new Map();   // file -> consecutive drains with no growth
const subPosted = new Set();   // files whose recap we've already posted
const teamJoined = new Set();  // sub-agent files we've already logged a "brought in" join for
function cleanRecap(t) {
  let s = String(t || '');
  // STAGE 4 leak safety: strip @@STEP@@ {json} from a specialist's recap BEFORE it becomes a
  // founder-facing message — via the store's leak-proof balanced-brace parser (handles nested/
  // multiline). Guarded: store is injected before any recap is processed.
  if (store && typeof store.parseStepMarkers === 'function') { try { s = store.parseStepMarkers(s).rest; } catch { /* */ } }
  return s.replace(/@@ASK@@\s*\{[\s\S]*?\}/g, '').replace(/@@BLOCKED@@\s*\{[\s\S]*?\}/g, '').replace(/@@STATUS@@[^\n]*/g, '').replace(/@@STEP@@[^\n]*/g, '').replace(/@@DELIVERABLES:[^@\n]*@@/gi, '').replace(/@@NO_DELIVERABLE@@/g, '').replace(/\r/g, '').trim();
}
// A "dead pointer" is a STRUCTURE, not a fixed phrase: a sub-agent hand-off whose only content
// is "I looked into X — the real answer lives in a file/notes/doc", carrying no answer of its
// own. We classify by structure, not by matching canned wording, so reworded variants ("details
// live in the doc", "captured in my notes", "see the working file") are all caught, while a
// recap that states a REAL answer survives EVEN IF it also mentions a file. Bias = keep answers,
// only kill pure pointers.
//   REF  — names a file/doc/notes as a place content could live.
//   LOC  — a locational construction saying the content IS there (in/see/saved/captured/…).
// A clause is a POINTER clause when it has both. A clause with a real answer (a number, or ≥4
// substantive words after filler is stripped) and no such location is a CONTENT clause. Suppress
// only when the recap pointed at a file AND offered no content clause of its own.
const PTR_REF = /\b(?:working |scratch )?(?:files?|docs?|document|notes?|write[- ]?ups?|writeup|summary|report)\b/;
const PTR_LOC = /\b(?:in|inside|into|see|saved|stored|captured|documented|logged|recorded|kept|written|wrote|lives?|lived|sits?|reside[sd]?|detailed|is in|are in)\b/;
function isHandoffPointer(t) {
  const low = String(t || '').toLowerCase().trim();
  if (!low) return true;
  if (!PTR_REF.test(low)) return false; // never references a file/doc/notes → not a pointer at all
  const clauses = low.split(/[.!?;\n]+|—|--| - | – /).map((c) => c.trim()).filter(Boolean);
  let hasPointer = false, hasContent = false;
  for (const cl of clauses) {
    if (PTR_REF.test(cl) && PTR_LOC.test(cl)) { hasPointer = true; continue; } // "the notes are in the file"
    const stripped = cl
      .replace(/\b(?:looked into|look(?:ing|ed)? at|how (?:this|it) works?|here'?s what i (?:did|found|looked at)|i (?:looked|dug) (?:into|at|through)|for you|basically|just|so|overall|in short|done|all done|finished|complete|ok|okay)\b/g, ' ')
      .replace(/[^a-z0-9%$]+/g, ' ').trim();
    if (!stripped) continue;
    if (/[0-9]/.test(stripped)) { hasContent = true; continue; } // a real figure/claim
    if (stripped.split(/\s+/).filter((w) => w.length > 2).length >= 4) hasContent = true; // a real sentence
  }
  return hasPointer && !hasContent;
}
// True once the channel's last SUBSTANTIVE message is the lead's completion card — so a late
// sub-agent hand-off isn't appended below the terminal done/delivery card.
async function deliveredAlready(sid) {
  try {
    const recent = await store.list(sid, { limit: 8 });
    for (let i = recent.length - 1; i >= 0; i--) {
      const k = recent[i].kind;
      if (k === 'step' || k === 'heartbeat' || k === 'system') continue;
      return k === 'done' || k === 'delivery';
    }
  } catch { /* */ }
  return false;
}
async function drainSubagents(sid) {
  const st = tracked.get(sid);
  if (!st || !st.subDir) return;
  let files; try { files = (await fsp.readdir(st.subDir)).filter((f) => f.startsWith('agent-') && f.endsWith('.jsonl')); } catch { return; }
  for (const f of files) {
    const full = path.join(st.subDir, f);
    let size; try { size = (await fsp.stat(full)).size; } catch { continue; }
    // Read the meta sidecar once — it carries the role (agentType) and the parent's
    // Agent tool_use id, which we seed the name from so it matches the floor + step line.
    if (!subMeta.has(full)) {
      try { const m = JSON.parse(await fsp.readFile(full.replace(/\.jsonl$/, '.meta.json'), 'utf8')); subMeta.set(full, { toolUseId: m.toolUseId || null, agentType: m.agentType || null }); }
      catch { subMeta.set(full, { toolUseId: null, agentType: null }); }
    }
    // A real specialist just joined this cabin — its own transcript now exists. Log it
    // ONCE (a milestone the founder recognises), the moment we know its role.
    if (onTeamJoin && !teamJoined.has(full)) {
      const jm = subMeta.get(full) || {};
      if (jm.agentType) {
        teamJoined.add(full);
        const who = resolvePerson ? resolvePerson(jm.toolUseId || f, jm.agentType) : null;
        try { onTeamJoin(sid, jm.agentType, who, jm.toolUseId || f); } catch { /* */ }
      }
    }
    const off = st.subOffsets.get(full) || 0;
    if (size > off) {
      let chunk; try { chunk = await readRange(full, off, size); } catch { chunk = null; }
      if (chunk) {
        // Advance only past the last COMPLETE line so a split line is re-read next tick.
        const lastNl = chunk.lastIndexOf('\n');
        if (lastNl >= 0) {
          const consumed = chunk.slice(0, lastNl + 1);
          st.subOffsets.set(full, off + Buffer.byteLength(consumed, 'utf8'));
          for (const line of consumed.split('\n')) {
            const s = line.trim(); if (!s) continue;
            let o; try { o = JSON.parse(s); } catch { continue; }
            const c = o.message && o.message.content;
            if (o.type === 'assistant' && Array.isArray(c)) {
              // Capture the recap as the FULL text of the latest assistant MESSAGE — join every
              // text block in this line, not just the last one. A final turn split into several
              // text blocks (text · tool_use · text) otherwise kept only the trailing fragment,
              // so the founder saw a recap cut off mid-message. Only overwrite when THIS message
              // has real text, so a pure tool_use line never blanks a good running recap.
              let msgText = '';
              for (const b of c) {
                if (b && b.type === 'tool_use' && WRITE_TOOLS.has(b.name) && b.input && b.input.file_path) store.recordFile(sid, b.input.file_path);
                else if (b && b.type === 'text' && b.text && b.text.trim()) msgText += (msgText ? '\n\n' : '') + b.text;
              }
              // STAGE 5b: record THIS specialist's @@STEP@@ steps + write-tool synth into its OWN role
              // lane (reuses the exact Stage-4 machinery; @@STEP@@ is recorded-only, never a bubble, and
              // the recap bubble is still leak-stripped via cleanRecap). Keyed to the specialist's role
              // + resolved identity (honours renames). ONE guarded fire-and-forget call; no other change
              // to this hot path, so the drained message log stays byte-identical.
              const sm = subMeta.get(full) || {};
              if (sm.agentType && typeof store.recordAgentActivity === 'function') {
                const w = resolvePerson ? resolvePerson(sm.toolUseId || f, sm.agentType) : null;
                try { store.recordAgentActivity(sid, c, { role: sm.agentType, who: w }); } catch { /* */ }
              }
              if (msgText.trim()) subRecap.set(full, msgText);
            }
          }
        }
      }
    }
    // Post the specialist's recap ONCE the file has stopped growing for two drains (~4s
    // of no writes = a solid "this specialist finished" signal without perfect tracking).
    const prev = subPrevSize.get(full);
    subStable.set(full, prev === size ? (subStable.get(full) || 0) + 1 : 0);
    subPrevSize.set(full, size);
    if (!subPosted.has(full) && subStable.get(full) >= 2 && subRecap.has(full)) {
      subPosted.add(full);
      const meta = subMeta.get(full) || {};
      const raw = cleanRecap(subRecap.get(full));
      // A specialist recap is founder-facing → it MUST pass the same guards as any other
      // channel message: drop leaked system-prompt/meta chatter outright, and scrub any
      // code/file/dump before posting. If it's a leak or scrubs to nothing → post nothing.
      let text = '';
      if (raw && !store.isSystemLeak(raw)) {
        try { text = store.founderScrub(raw, false); } catch { text = raw; }
        if (text && store.isSystemLeak(text)) text = '';
      }
      // DEAD-POINTER GUARD (root fix): a sub-agent's final message is often an INTERNAL hand-off
      // to its lead — "looked into it, the notes are in the working file" — with no answer of its
      // own and no clickable file. Surfaced verbatim it lands in the founder's channel as a dead
      // pointer (no answer, no chip) — the exact defect. The lead's ✓ done card carries the real
      // deliverable, so a bare pointer is MERGED into that (suppressed here), never posted alone.
      if (text && isHandoffPointer(text)) text = '';
      // TERMINAL-STATE GUARD: if the task is already delivered (the lead's done/delivery card is
      // the channel's last substantive word), a sub-agent recap arriving late — sub-transcripts
      // stabilize ~4s after the lead finishes — would sit BELOW the card as a stray "last message"
      // that breaks the done state. It's internal follow-through; suppress it.
      if (text && await deliveredAlready(sid)) text = '';
      if (text && text.length >= 24 && meta.agentType) {
        const who = resolvePerson ? resolvePerson(meta.toolUseId || f, meta.agentType) : null;
        // appendWorker stamps the active taskId + mirrors this specialist's recap into its OWN role
        // lane in the Team Work box (via onWorkerMsg → recordWorkerUpdate, which reads meta.subagent +
        // meta.who). The chat bubble is then suppressed client-side so it isn't double-rendered.
        try { await appendWorker(sid, { kind: 'update', from: 'lead', text, meta: { who, agentId: meta.toolUseId || f, subagent: true } }); } catch { /* */ }
      }
      // This specialist's transcript has gone quiet → flip its Team Work lane to ✓ DONE (lead keeps
      // working). Fired once (subPosted guard above). Flag-gated + fire-and-forget on the server side.
      if (meta.agentType) {
        const dWho = resolvePerson ? resolvePerson(meta.toolUseId || f, meta.agentType) : null;
        try { onSpecialistDone(sid, meta.agentType, dWho); } catch { /* */ }
      }
    }
  }
}

function readRange(file, start, end) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const rs = fs.createReadStream(file, { encoding: 'utf8', start, end: end - 1 });
    rs.on('data', (c) => chunks.push(c));
    rs.on('end', () => resolve(chunks.join('')));
    rs.on('error', reject);
  });
}

module.exports = { init, track, untrack, drain };
