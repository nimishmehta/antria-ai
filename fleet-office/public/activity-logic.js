'use strict';
/* ----------------------------------------------------------------------------
 * Activity UI — PURE logic + PURE markup builders (no DOM, no fetch). Exposed as
 * the browser global `window.ActivityLogic` AND a CommonJS export so every piece is
 * unit-testable under bun/node and the app + a render harness share ONE source of
 * truth for the markup. Stage 5.
 *
 * Decision cores:
 *   mergeEvents / maxSeq — delta-merge the stream by id, keep seq order (cursor)
 *   latestTaskId         — newest event's task (scopes tabs to the current run)
 *   groupByRole          — events -> ordered role lanes; null role -> lead lane
 *   pickActiveTab        — which tab auto-surfaces (live pin wins; else hottest)
 *   shouldMount          — FAIL-SAFE gate: mount only when enabled AND events exist
 * Markup builders (return HTML strings; caller sets innerHTML):
 *   stepHTML / laneHeaderHTML / surfaceHTML
 * ------------------------------------------------------------------------- */
(function (root) {
  var LEAD = 'lead';
  var ICON = { verifying: '🔎', reviewing: '🔎', reworking: '↻', sentback: '↩', pass: '✓', amber: '△', insight: '✦', handoff: '⇄', step: '•' };

  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function escAttr(s) { return esc(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }

  // ---- delta-merge cursor --------------------------------------------------
  function mergeEvents(prev, incoming) {
    var seen = Object.create(null), out = [];
    var push = function (e) { if (!e || !e.id || seen[e.id]) return; seen[e.id] = 1; out.push(e); };
    (prev || []).forEach(push); (incoming || []).forEach(push);
    out.sort(function (a, b) { return (a.seq || 0) - (b.seq || 0); });
    return out;
  }
  function maxSeq(events) { var m = 0; (events || []).forEach(function (e) { if (typeof e.seq === 'number' && e.seq > m) m = e.seq; }); return m; }
  function latestTaskId(events) {
    var best = null, bestSeq = -1;
    (events || []).forEach(function (e) { if ((e.seq || 0) > bestSeq) { bestSeq = e.seq || 0; best = (e.taskId != null ? String(e.taskId) : null); } });
    return best;
  }

  // ---- events -> ordered role lanes ----------------------------------------
  function groupByRole(events, opts) {
    opts = opts || {};
    var scope = (opts.taskId !== undefined) ? opts.taskId : latestTaskId(events);
    var order = [], map = Object.create(null), runDone = false;
    (events || []).forEach(function (e) {
      if (scope != null && (e.taskId != null ? String(e.taskId) : null) !== scope) return;
      var key = (e.role != null && e.role !== '') ? String(e.role) : LEAD;
      // Only the LEAD's terminal role-done means the whole RUN delivered (box collapses). A
      // specialist's role-done finishes only ITS lane (handled below) while the lead keeps working.
      if (e.type === 'role-done' && key === LEAD) runDone = true;
      var lane = map[key];
      if (!lane) { lane = map[key] = { role: key, who: e.who || null, events: [], done: false, lastSeq: 0 }; order.push(lane); }
      if (!lane.who && e.who) lane.who = e.who;
      lane.events.push(e);
      if ((e.seq || 0) > lane.lastSeq) lane.lastSeq = e.seq || 0;
      if (e.type === 'role-done' || (e.type === 'review' && (e.stage === 'pass' || e.stage === 'amber'))) lane.done = true;
    });
    if (runDone) order.forEach(function (l) { l.done = true; });
    return order;
  }

  // ---- events -> ordered per-TASK groups (one inline box per task) ---------
  // Returns [{ taskId, events, firstSeq, lastSeq, delivered }] in first-seen task order. delivered =
  // the task carries a role-done (its terminal delivery) → the inline box collapses under the Done card.
  function groupByTask(events) {
    var order = [], map = Object.create(null);
    (events || []).forEach(function (e) {
      var key = e.taskId != null ? String(e.taskId) : '_';
      var g = map[key];
      if (!g) { g = map[key] = { taskId: (e.taskId != null ? String(e.taskId) : null), events: [], firstSeq: e.seq || 0, lastSeq: 0, delivered: false }; order.push(g); }
      g.events.push(e);
      if ((e.seq || 0) < g.firstSeq) g.firstSeq = e.seq || 0;
      if ((e.seq || 0) > g.lastSeq) g.lastSeq = e.seq || 0;
      if (e.type === 'role-done') g.delivered = true;
    });
    return order;
  }

  // ---- which lane auto-surfaces --------------------------------------------
  function pickActiveTab(lanes, pinned, selected) {
    if (!lanes || !lanes.length) return null;
    var byRole = Object.create(null); lanes.forEach(function (l) { byRole[l.role] = l; });
    if (pinned && byRole[pinned] && !byRole[pinned].done) return pinned;
    if (selected && byRole[selected] && !byRole[selected].done) return selected;
    var hot = lanes[0]; lanes.forEach(function (l) { if (l.lastSeq > hot.lastSeq) hot = l; });
    return hot.role;
  }

  // ---- FAIL-SAFE mount gate ------------------------------------------------
  function shouldMount(resp) { return !!(resp && resp.enabled === true && Array.isArray(resp.events) && resp.events.length > 0); }

  // ---- noise-replacement decision (which chat bubbles the inline box replaces) ----
  // A message is agent "progress noise" the box now carries: a NON-founder update/heartbeat/step.
  // Everything else — the founder's own messages, the deliverable/Done card, questions/@@ASK@@,
  // blocked, failures, chat answers, system notes — STAYS in the conversation.
  var NOISE_KINDS = ['update', 'heartbeat', 'step'];
  var NOISE = { update: 1, heartbeat: 1, step: 1 };
  function isProgressNoise(m) { return !!(m && m.from !== 'founder' && NOISE[m.kind]); }
  // Suppress THIS message's bubble iff its task currently has an inline box. boxTaskSet is a Set of
  // taskId strings; empty/absent ⇒ nothing suppressed (fail-safe default → today's exact render).
  function suppressMsg(m, boxTaskSet) {
    return !!(m && m.taskId && boxTaskSet && typeof boxTaskSet.has === 'function' && boxTaskSet.has(String(m.taskId)) && isProgressNoise(m));
  }

  // ---- markup builders -----------------------------------------------------
  function stepHTML(ev) {
    if (!ev || ev.type === 'role-open' || ev.type === 'role-done') return ''; // tab/header convey these
    if (ev.type === 'handoff') {
      var thread = (ev.thread || []).map(function (c) { return '<span class="cmt"><b>' + esc(c.who) + '</b> ' + esc(c.msg) + '</span>'; }).join('');
      return '<div class="step k-handoff"><div class="step-row"><span class="ico">' + ICON.handoff + '</span><span class="label">' +
        '<span class="hoff"><b>' + esc(ev.from) + '</b> <span class="muted2">(' + esc(ev.fromRole) + ')</span> ⇒ <b>' + esc(ev.to) + '</b> <span class="muted2">(' + esc(ev.toRole) + ')</span></span>' +
        (ev.note ? '<span class="hoff-note">' + esc(ev.note) + '</span>' : '') + (thread ? '<span class="thread">' + thread + '</span>' : '') + '</span></div></div>';
    }
    if (ev.type === 'review') {
      var stage = ev.stage || 'reviewing';
      return '<div class="step k-review ' + escAttr(stage) + '"><div class="step-row"><span class="ico">' + (ICON[stage] || ICON.reviewing) + '</span><span class="label">' + esc(ev.label) + '</span></div></div>';
    }
    var insight = ev.type === 'insight';
    var hasDetail = !!(ev.detail && String(ev.detail).trim());
    var running = ev.status === 'running';
    var statusHtml = (ev.status === 'ok' || ev.status === 'fail') ? '<span class="status ' + (ev.status === 'ok' ? 'ok' : 'fail') + '">' + (ev.status === 'ok' ? '✓' : 'fail') + '</span>' : '';
    var drill = hasDetail ? '<span class="drill">⌄</span>' : '';
    var cls = 'step' + (insight ? ' insight' : '') + (hasDetail ? ' has-detail' : '') + (hasDetail && !running ? ' collapsed' : '');
    var h = '<div class="' + cls + '" data-eid="' + escAttr(ev.id) + '"><div class="step-row"><span class="ico">' + (insight ? ICON.insight : ICON.step) + '</span><span class="label">' + esc(ev.label) + '</span>' + statusHtml + drill + '</div>';
    if (hasDetail) h += '<div class="step-detail"><div class="step-detail-in">' + esc(String(ev.detail)) + '</div></div>';
    return h + '</div>';
  }
  function laneHeaderHTML(lane, live) {
    var who = lane.who || {};
    var name = who.name || (lane.role === LEAD ? 'Your team lead' : (who.role || lane.role));
    var roleTx = who.role ? (' <span class="muted2">— ' + esc(who.role) + '</span>') : '';
    var last = lane.events[lane.events.length - 1];
    var sub = lane.done ? ' <span class="muted2">— done</span>' : (live ? ' <span class="muted2">— ' + esc((last && last.label) ? String(last.label).slice(0, 80) : 'working…') + '</span>' : '');
    var ico = who.icon ? (esc(who.icon) + ' ') : '';
    return '<div class="role-hd"><span>' + ico + '<b>' + esc(name) + '</b>' + roleTx + sub + '</span></div>';
  }
  // ---- STACKED-LANE design — the "Team Work" box (ALWAYS "Team Work", live or delivered) --------
  // The box is ONE inline chat-stream card with EVERY role lane stacked and visible at once (no
  // tabs). Each lane shows that teammate's REAL update text in their own words. Live → teal rail +
  // pulse, fully expanded. Delivered → collapses to a single re-expandable header row that sits
  // directly ABOVE the unchanged green Done card (a distinct cool chrome, never a second output
  // card). Content is derived client-side from the real channel messages (buildRuns).
  var TINT = {
    lead: '#5E6440', founder: '#5E6440', 'chief-of-staff': '#5E6440',
    'content-researcher': '#7A5566', 'content-writer': '#7A5566', copywriter: '#7A5566',
    'seo-specialist': '#7A5566', 'aeo-specialist': '#7A5566',
    analyst: '#167C8C',
    engineer: '#3E6CA3', devops: '#3E6CA3',
    designer: '#9A6A2E',
    'growth-lead': '#6E7A4E', 'gtm-strategist': '#6E7A4E', 'marketing-lead': '#6E7A4E',
    'product-strategist': '#5A5BA6',
    'finance-lead': '#4F7A52',
    'ops-lead': '#6B655D',
    'support-lead': '#8A5A5A',
    'security-compliance-lead': '#7A4E4E',
    reviewer: '#8A6D3B',
    'delivery-lead': '#3E7A6C',
  };
  var GLYPH = {
    lead: '🧭', founder: '🧭', 'chief-of-staff': '🧭',
    'content-researcher': '📚', 'content-writer': '📚', copywriter: '📚',
    'seo-specialist': '📚', 'aeo-specialist': '📚', 'content-researcher2': '📚',
    analyst: '📊', engineer: '🛠', devops: '🛠', designer: '✎',
    'growth-lead': '📈', 'gtm-strategist': '📈', 'marketing-lead': '📈',
    'ops-lead': '⚙', 'finance-lead': '💷', 'support-lead': '💬',
    'product-strategist': '🧪', reviewer: '🔎', 'delivery-lead': '🚚',
    'security-compliance-lead': '🛡',
  };
  function laneTint(roleKey) { return TINT[roleKey] || 'var(--accent-soft)'; }
  function fallbackGlyph(roleKey) { return GLYPH[roleKey] || '•'; }
  function prettyRole(roleKey) {
    if (!roleKey || roleKey === LEAD) return 'Team lead';
    return String(roleKey).split(/[-_\s]+/).map(function (w) { return w ? w.charAt(0).toUpperCase() + w.slice(1) : w; }).join(' ');
  }
  function fmtTime(ts) {
    if (!ts) return '';
    try {
      var d = new Date(ts); var h = d.getHours(); var m = d.getMinutes();
      return h + ':' + (m < 10 ? '0' : '') + m;
    } catch (e) { return ''; }
  }
  // Events that become a visible update LINE inside a lane. role-open / role-done carry no words of
  // their own — they only set the lane's live/done status — so they are NOT rendered as lines.
  function isLineEvent(ev) { return !!ev && ev.type !== 'role-open' && ev.type !== 'role-done'; }
  // One update line = the teammate's actual words (ev.label), optional raw ev.detail block beneath,
  // and (on the newest line of a still-live lane) the typing dots. Everything escaped.
  function updateLineHTML(ev, isNow) {
    var inner;
    if (ev.type === 'handoff') {
      inner = '<b>' + esc(ev.from || '') + '</b> → <b>' + esc(ev.to || '') + '</b>' + (ev.note ? ' — ' + esc(ev.note) : '');
    } else {
      inner = esc(ev.label == null ? '' : String(ev.label));
    }
    var reviewCls = (ev.type === 'review' && ev.stage === 'pass') ? ' u-pass'
      : (ev.type === 'review' && ev.stage === 'amber') ? ' u-amber' : '';
    var timeHtml = ev.ts ? '<span class="u-time">' + esc(fmtTime(ev.ts)) + '</span>' : '';
    var detail = (ev.detail && String(ev.detail).trim()) ? '<div class="u-detail">' + esc(String(ev.detail)) + '</div>' : '';
    var typing = isNow ? '<div class="typing"><i></i><i></i><i></i></div>' : '';
    return '<div class="u' + (isNow ? ' now' : '') + '" data-eid="' + escAttr(ev.id) + '">' +
      '<span class="tick"></span>' +
      '<div class="u-main"><div class="u-text' + reviewCls + '">' + inner + timeHtml + '</div>' + detail + typing + '</div>' +
      '</div>';
  }
  // One stacked lane — teammate identity VERBATIM (name/role/icon as the user set them; fallbacks
  // only when a field is genuinely absent), a right-aligned Working/Done status, a faint role-tint
  // rail, and the role's real update lines.
  function laneHTML(lane, isActive, runLive) {
    var who = lane.who || {};
    var roleKey = lane.role;
    var name = who.name || (roleKey === LEAD ? 'Your team lead' : (who.role || prettyRole(roleKey)));
    var role = who.role || prettyRole(roleKey);
    var icon = who.icon || fallbackGlyph(roleKey);
    var live = runLive && !lane.done; // a lane is "working" only while the whole run is live and it hasn't finished
    var stat = live
      ? '<span class="lane-stat live"><span class="d"></span>Working</span>'
      : '<span class="lane-stat done"><span class="chk">✓</span>Done</span>';
    var head = '<div class="lane-head"><span class="lane-ic">' + esc(icon) + '</span>' +
      '<span class="lane-name">' + esc(name) + '</span>' +
      '<span class="lane-role">— ' + esc(role) + '</span>' + stat + '</div>';
    var lineEvents = lane.events.filter(isLineEvent);
    var lastIdx = lineEvents.length - 1;
    var updates = lineEvents.map(function (ev, i) { return updateLineHTML(ev, live && isActive && i === lastIdx); }).join('');
    if (!updates) updates = '<div class="u"><span class="tick"></span><div class="u-main"><div class="u-text">' + (live ? 'Getting started…' : 'Done.') + '</div></div></div>';
    return '<div class="lane" style="--lane-tint:' + laneTint(roleKey) + '">' + head + '<div class="updates">' + updates + '</div></div>';
  }
  function boxMeta(lanes, events, anyLive) {
    var n = lanes.length;
    var who = n + ' teammate' + (n === 1 ? '' : 's');
    var first = 0, last = 0;
    (events || []).forEach(function (e) { var t = e.ts || 0; if (!t) return; if (!first || t < first) first = t; if (t > last) last = t; });
    if (anyLive) return who + (first ? ' · started ' + fmtTime(first) : '');
    var mins = (first && last) ? Math.max(1, Math.round((last - first) / 60000)) : 0;
    return who + (mins ? ' · ' + mins + ' min' : '');
  }
  // Full surface — the "Team Work" box. ALWAYS titled "Team Work" (live OR delivered). Returns
  // { html, anyLive }, '' html when nothing to show.
  //   LIVE run  → .box.is-live, teal rail + pulse, fully expanded, every role lane visible, the
  //               active lane (newest activity) carrying the Working pulse + typing dots.
  //   DELIVERED → .box.done; every lane ✓ Done; collapses to a SINGLE header row (state.folded !==
  //               false) that the founder clicks to re-expand the full per-role trail. NOT green —
  //               a distinct Team-Work chrome so it reads as a sibling ABOVE the green Done card,
  //               never a second output card.
  function surfaceHTML(events, state) {
    state = state || {};
    var lanes = groupByRole(events);
    if (!lanes.length) return { html: '', anyLive: false, selected: null, activeRole: null, activeLastSeq: 0 };
    // Delivered when the caller says so (the run carries a Done/delivery card) OR every lane finished.
    var delivered = !!state.delivered || lanes.every(function (l) { return l.done; });
    var anyLive = !delivered;
    if (delivered) lanes.forEach(function (l) { l.done = true; });
    var collapsed = delivered && (state.folded !== false);
    var title = 'Team Work';
    var taskName = state.taskName ? String(state.taskName) : '';
    var taskSuffix = taskName ? ' · ' + taskName : '';
    // The active lane = the live lane with the newest activity (gets the typing dots).
    var activeRole = null;
    if (anyLive) { var hot = -1; lanes.forEach(function (l) { if (!l.done && l.lastSeq > hot) { hot = l.lastSeq; activeRole = l.role; } }); }
    var gdot = '<span class="gdot' + (anyLive ? '' : ' done') + '"></span>';
    var head = '<div class="box-head">' + gdot +
      '<span class="box-title">' + title + (taskSuffix ? '<span class="task">' + esc(taskSuffix) + '</span>' : '') + '</span>' +
      '<span class="box-meta">' + esc(boxMeta(lanes, events, anyLive)) + '</span>' +
      (delivered ? '<span class="box-chev">⌄</span>' : '') + '</div>';
    var lanesHtml = lanes.map(function (l) { return laneHTML(l, l.role === activeRole, anyLive); }).join('');
    var boxCls = 'box ' + (anyLive ? 'is-live' : 'done') + (collapsed ? ' collapsed' : '');
    var html = '<div class="' + boxCls + '">' + head + '<div class="lanes">' + lanesHtml + '</div></div>';
    return { html: html, anyLive: anyLive, selected: null, activeRole: activeRole, activeLastSeq: 0 };
  }

  // ---- CLIENT-SIDE run builder: the box is a PRESENTATION layer over the REAL channel messages ----
  // A "team progress" message = a NON-founder update/heartbeat/step that is not superseded and not an
  // ask aside. These are the exact lines that today render as chat bubbles; the box regroups them by
  // role (the SAME text, verbatim) and the chat suppresses them. No invented logs, no activity-stream
  // stubs — works on a plain browser reload with the messages the client already has.
  var PROG_KIND = { update: 1, heartbeat: 1, step: 1 };
  function isTeamProgressMsg(m) {
    return !!(m && m.from !== 'founder' && PROG_KIND[m.kind] && !(m.meta && m.meta.superseded) && !(m.meta && m.meta.ask));
  }
  function msgLineLabel(m) {
    // The founder-facing text as stored (already scrubbed server-side). Step messages carry a leading
    // icon separately (m.icon) — keep the text as-is; it already reads as a sentence.
    return String((m && m.text) || '').trim();
  }
  // Group a channel message run into per-role lane EVENTS (reusing groupByRole/surfaceHTML). lead
  // identity (opts.lead = { name, role, icon, initials }) fills the lead lane; a specialist carries
  // its own m.meta.who verbatim.
  function msgToLaneEvent(m, lead) {
    var who = (m.meta && m.meta.who) || null;
    var roleKey = (who && (who.roleKey || who.role)) ? String(who.roleKey || who.role) : LEAD;
    if (!who) who = { name: (lead && lead.name) || null, role: (lead && lead.role) || null, icon: (lead && lead.icon) || null, initials: (lead && lead.initials) || null, roleKey: LEAD };
    return { id: m.id, seq: m.seq || 0, taskId: '_run', role: roleKey, who: who, type: 'step', label: msgLineLabel(m), ts: m.ts, meta: { source: 'chat-mirror', kind: m.kind } };
  }
  // Segment the full message list into task RUNS — STRICTLY PER TURN. Each run = [one founder query →
  // the team progress answering it → that turn's Done/delivery card]. A NEW founder message ALWAYS
  // closes the previous run (even with no Done card — an un-delivered turn never swallows the next
  // turn's work); a Done/delivery card also closes the run. Each run remembers its founder query
  // (founderId) so its box anchors in that turn's slot, never floated to the end. Returns an array of
  // { ids, events, delivered, doneId, founderId, firstId, lastId, firstSeq, isLast, live }.
  function buildRuns(messages, opts) {
    opts = opts || {};
    var lead = opts.lead || {};
    var runs = [], cur = null, lastFounderId = null;
    function flush() { if (cur && cur.msgs.length) runs.push(cur); cur = null; }
    (messages || []).forEach(function (m) {
      if (!m) return;
      if (m.from === 'founder') { flush(); lastFounderId = m.id; return; } // new ask → close prior run, start fresh
      if (isTeamProgressMsg(m)) { if (!cur) cur = { msgs: [], doneId: null, founderId: lastFounderId }; cur.msgs.push(m); return; }
      if (m.kind === 'done' || m.kind === 'delivery') { if (cur && cur.msgs.length) { cur.doneId = m.id; flush(); } return; }
      // question / blocked / failed / system → stay in chat, do NOT break the run
    });
    flush();
    var n = runs.length;
    return runs.map(function (run, i) {
      var isLast = (i === n - 1);
      return {
        ids: run.msgs.map(function (m) { return m.id; }),
        events: run.msgs.map(function (m) { return msgToLaneEvent(m, lead); }),
        delivered: !!run.doneId,
        doneId: run.doneId,
        founderId: run.founderId || null,
        firstId: run.msgs[0].id,
        lastId: run.msgs[run.msgs.length - 1].id,
        firstSeq: run.msgs[0].seq || 0,
        isLast: isLast,
        // Only the CURRENT (latest) turn with no Done card is LIVE/expanded. Every earlier turn is a
        // past turn → collapsed in place, even if it never delivered (it was superseded by a new ask).
        live: isLast && !run.doneId,
      };
    });
  }

  var api = {
    mergeEvents: mergeEvents, maxSeq: maxSeq, latestTaskId: latestTaskId, groupByRole: groupByRole,
    groupByTask: groupByTask, pickActiveTab: pickActiveTab, shouldMount: shouldMount, stepHTML: stepHTML,
    laneHeaderHTML: laneHeaderHTML, surfaceHTML: surfaceHTML, isProgressNoise: isProgressNoise, suppressMsg: suppressMsg,
    buildRuns: buildRuns, isTeamProgressMsg: isTeamProgressMsg,
    NOISE_KINDS: NOISE_KINDS, esc: esc, escAttr: escAttr, LEAD: LEAD, ICON: ICON,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ActivityLogic = api;
})(typeof window !== 'undefined' ? window : null);
