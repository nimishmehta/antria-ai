/* FleetView client — polls /api/office, reconciles the DOM, and drives the
 * "New Task" launcher. */
(function () {
  'use strict';

  // The active AI engine — fetched once at boot. displayName is the ONE source of the
  // engine name shown in UI; defaults to Claude so anything reading it pre-fetch is
  // correct on a Claude install. Capabilities gate engine-specific features.
  window.ENGINE = window.ENGINE || { name: 'claude', displayName: 'Claude', capabilities: { remoteControl: true, designSync: true } };
  function applyEngineName() {
    var dn = (window.ENGINE && window.ENGINE.displayName) || 'Claude';
    try { document.querySelectorAll('[data-engine-name]').forEach(function (el) { el.textContent = dn; }); } catch (e) { /* */ }
  }
  // Model picker data comes from the engine (window.ENGINE) — the frontend carries NO
  // model-id literal of its own (WP-8). These lazy helpers read window.ENGINE at use
  // time, so a picker rendered after the /api/engine fetch always has the right ids.
  function ENG() { return window.ENGINE || {}; }
  function pickerModels() { return (ENG().pickerModels && ENG().pickerModels.length) ? ENG().pickerModels : []; }
  function modelIdByTier(k) { var f = pickerModels().filter(function (x) { return x.key === k; })[0]; return (f && f.id) || null; }
  function defaultModelId() { return ENG().defaultModelId || modelIdByTier('deep') || null; }
  function modelLabelMap() { var o = {}; pickerModels().forEach(function (x) { o[x.id] = x.label; }); return o; }
  // Friendly label for an engine-neutral tier slot (fast/balanced/deep/ultra), sourced
  // from the active engine's pickerModels. On Claude these are byte-identical to the old
  // hardcoded strings ("Quick (Haiku)" …); on Codex they read the Codex model names.
  function tierLabel(k, fb) { var f = pickerModels().filter(function (x) { return x.key === k; })[0]; return (f && f.label) || fb; }
  // A stored office model value may be an engine-neutral TIER name (worker/chat/deep/
  // fast) or a raw id; resolve either to the engine-native id the picker buttons carry.
  function tierToId(v) { if (v == null || v === '') return null; var mm = ENG().modelMap || {}; return (mm[v] != null ? mm[v] : v) || null; }
  // Fill each model-picker button's data-m/data-model + label from the engine's
  // pickerModels (keyed by the button's engine-neutral data-tier). Idempotent.
  function hydrateModelButtons() {
    var pm = pickerModels();
    var by = {}; pm.forEach(function (x) { by[x.key] = x; });
    var haveAny = pm.length > 0; // only prune once the engine's real picker has loaded
    try {
      document.querySelectorAll('[data-tier]').forEach(function (b) {
        // The composer's "Default" row is not an engine tier — never hydrate/hide it.
        if (b.dataset.tier === '__default__') return;
        var m = by[b.dataset.tier];
        // An engine may offer fewer tiers than the 4 fixed buttons (e.g. OpenAI has just
        // two distinct models). HIDE the buttons it doesn't offer instead of leaving them
        // showing another engine's labels or three copies of the same model.
        if (!m) { if (haveAny) b.style.display = 'none'; return; }
        b.style.display = '';
        b.dataset.m = m.id; b.dataset.model = m.id;
        if (m.label && b.classList.contains('seg-btn')) b.textContent = m.label;
        // Capsule model rows carry their label in a .m-label span (engine-sourced).
        else if (m.label) { var ml = b.querySelector('.m-label'); if (ml) ml.textContent = m.label; }
      });
    } catch (e) { /* */ }
  }
  // The Setup-wizard default-model hint names two tiers by their friendly labels — keep
  // it engine-sourced so Codex shows Codex model names (Claude stays byte-identical).
  function hydrateBrainHint() {
    try {
      var h = document.getElementById('wz-brain-hint'); if (!h) return;
      var by = {}; pickerModels().forEach(function (x) { by[x.key] = x; });
      if (by.deep || by.ultra) {
        h.textContent = 'Balanced fits most work. ' + tierLabel('deep', 'Deep (Opus)') + ' or ' + tierLabel('ultra', 'Ultra (Fable)') + ' for the hardest problems, Quick for fast jobs.';
      } else if (pickerModels().length) {
        // Engines with only a couple of real models (e.g. OpenAI) — name what's there, no fake tiers.
        h.textContent = tierLabel('balanced', 'Standard') + ' fits most work; ' + tierLabel('fast', 'Quick') + ' is faster for simple jobs.';
      }
    } catch (e) { /* */ }
  }
  function applyEngineBoot() { applyEngineName(); hydrateModelButtons(); hydrateBrainHint(); }
  fetch('/api/engine').then(function (r) { return r.json(); }).then(function (e) {
    if (e && e.displayName) { window.ENGINE = e; applyEngineBoot(); }
  }).catch(function () { /* keep the Claude default */ });
  try { if (document.readyState !== 'loading') applyEngineBoot(); else document.addEventListener('DOMContentLoaded', applyEngineBoot); } catch (e) { /* */ }

  const POLL_MS = 2500;
  const emptyEl = document.getElementById('empty');
  const tooltip = document.getElementById('tooltip');
  const live = document.getElementById('live');
  const liveText = document.getElementById('live-text');

  const cubEls = new Map();          // legacy DOM cubicles (unused in scene mode)
  const cubById = new Map();         // sessionId -> latest cubicle object
  let lastGeneratedAt = null;

  // One consistent thin-stroke line-icon set (editorial, 1.5px ink stroke) used
  // across the chrome so no emoji/system glyphs leak into the UI.
  const _svg = (p, sw) => `<svg class="ic" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw || 1.6}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
  const ICON = {
    folder: _svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
    trash: _svg('<path d="M4 7h16M10 4h4M9 7v11m6-11v11M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13"/>'),
    plus: _svg('<path d="M12 5v14M5 12h14"/>'),
    check: _svg('<path d="M20 6 9 17l-5-5"/>'),
    close: _svg('<path d="M6 6l12 12M18 6 6 18"/>'),
    back: _svg('<path d="M15 6l-6 6 6 6"/>'),
    edit: _svg('<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
    lock: _svg('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'),
    chat: _svg('<path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.3 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8A8.5 8.5 0 0 1 12.5 3 8.5 8.5 0 0 1 21 11.5z"/>'),
    stop: _svg('<rect x="6" y="6" width="12" height="12" rx="1.5"/>'),
    board: _svg('<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>'),
    arrowUpRight: _svg('<path d="M7 17 17 7M9 7h8v8"/>'),
  };

  // Category ink, on the design's role ramp — muted enough to sit on cool paper.
  const CAT_COLOR = {
    lead: '#2A2724', engineering: '#3A4A4F', research: '#7A5566',
    planning: '#6E7A4E', review: '#A8563A', design: '#C9A87C', ops: '#4F5838',
    strategy: '#566B60', growth: '#4F7A52',
    marketing: '#955566', support: '#8A5A44', finance: '#5E6440',
  };

  /* ---------- how a channel and its people read, everywhere ---------- */
  // A channel is WORKING, it's in final REVIEW before hand-over, it NEEDS YOU, or it has
  // DELIVERED. Reviewing beats delivered so the badge never lies "Done" while the gate runs.
  function liveOf(c) {
    if (attnOf(c)) return 'help';
    if (c.status === 'reviewing') return 'reviewing';
    return (c.status === 'done' ? 'delivered' : 'working');
  }
  // Review tone: a calm slate/indigo — reads "in progress, almost there", never the delivered
  // green and never the alarm terracotta.
  var LIVE_TONE = { working: '#6E7A4E', reviewing: '#5B6B8C', help: '#A8563A', delivered: '#4F7A52' };
  var LIVE_LABEL = { working: 'WORKING ON IT', reviewing: 'FINAL REVIEW', help: 'NEEDS YOUR HELP', delivered: 'DELIVERED' };
  // ── Reviewing-status copy — ONE place to swap marketing's wording ──────────────────────
  // All approved. Compact badge is all-caps (matches siblings); named/full/tooltip name the
  // lead and, where space allows, WHAT is under review.
  var REVIEW_COPY = {
    badge:      'FINAL REVIEW',                 // compact (channel-list dot + small pill); fallback below
    badgeNarrow:'IN REVIEW',                    // if the pill is too tight for "FINAL REVIEW"
    named:      function (who) { return who.toUpperCase() + ' REVIEWING'; },              // e.g. "ALEX REVIEWING"
    full:       function (who, what) { return who + ' is reviewing ' + what + ' before handing it over'; },
    fullNoTask: function (who) { return who + ' is giving the work a final look before handing it over'; },
    fullNoName: 'Final review before hand-over',
    tip:        function (who) { return 'Not done yet — ' + who + ' is personally checking the work before it reaches you.'; },
    tipNoName:  'Not done yet — a final look at the work before it reaches you.',
  };
  // Route brand-accent tones through the active theme so "working on it" / "busy" follow
  // the picked theme (warm-paper → terracotta). Success greens (delivered/free) barely
  // rotate (leaf band leans only) and stay green.
  const themeTint = (h) => (window.FOTheme ? window.FOTheme.tint(h) : h);
  // The rail live-pip: distinguished by SHAPE + motion, not color alone (colorblind-safe).
  // working = pulsing dot (motion), delivered = static check, help = attention "!" ring.
  function liveDot(live) {
    var t = LIVE_LABEL[live] || '';
    if (live === 'delivered') {
      return '<span class="ch-item-dot st-delivered" title="' + t + '">' +
        '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" ' +
        'stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.4L5 9l4.5-5.4"/></svg></span>';
    }
    if (live === 'help') {
      return '<span class="ch-item-dot st-help" title="' + t + '">' +
        '<svg viewBox="0 0 12 12" fill="none"><circle cx="6" cy="6" r="5" stroke="currentColor" ' +
        'stroke-width="1.5"/><line x1="6" y1="3.1" x2="6" y2="6.7" stroke="currentColor" ' +
        'stroke-width="1.5" stroke-linecap="round"/><circle cx="6" cy="8.7" r="0.9" ' +
        'fill="currentColor"/></svg></span>';
    }
    if (live === 'reviewing') {
      // Distinct SHAPE (a magnifier — "being looked at") + a soft pulse via CSS, so it reads
      // as active rigor/motion, never the static delivered check and never the alarm ring.
      return '<span class="ch-item-dot st-reviewing" title="' + t + '">' +
        '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" ' +
        'stroke-linecap="round"><circle cx="5" cy="5" r="3.2"/><line x1="7.4" y1="7.4" x2="10" y2="10"/></svg></span>';
    }
    return '<span class="ch-item-dot st-working" title="' + t + '"></span>';
  }

  function personTone(p) { return CAT_COLOR[(p && p.cat) || 'lead'] || CAT_COLOR.lead; }
  function personTint(p) { return '#EDECE4'; }
  // desk → one of the design's four crew states
  function crewKind(c, p) {
    if (liveOf(c) === 'help' && (p.isLead || p.state === 'idle')) return 'blocked';
    if (p.state === 'busy' || p.state === 'working' || p.state === 'running') return 'busy';
    if (p.state === 'done') return 'away';
    return 'free';
  }
  function avatar(p, size, delay) {
    const s = size || 26;
    return `<span class="fo-face" style="width:${s}px;height:${s}px">${pebbleSVG(personTone(p), null, p && p.initials)}</span>`;
  }

  // ---- the pebble avatar (v0.1.2 look) ----
  // Every teammate reads as ONE flat shape: a soft squircle filled with the person's
  // tone (softened to a pastel so the two dark eye-dots stay legible), plus two dots.
  // No hair, no skin, no ornament — people differ ONLY by fill color. Crisp ~16–48px.
  function hashStr(s) { let h = 2166136261; s = String(s); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function _hx(c) { c = String(c || '').replace('#', ''); if (c.length === 3) c = c.split('').map((x) => x + x).join(''); return [parseInt(c.slice(0, 2), 16), parseInt(c.slice(2, 4), 16), parseInt(c.slice(4, 6), 16)]; }
  function mixHex(a, b, t) { const A = _hx(a), B = _hx(b); const m = (i) => Math.round(A[i] + (B[i] - A[i]) * t); return '#' + [m(0), m(1), m(2)].map((n) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0')).join(''); }
  const PEBBLE_INK = '#2A2724';       // shared dark eye-dot ink (same for every person)
  const PEBBLE_PAPER = '#F3F1E9';     // warm paper the tone is softened toward
  // Deterministic prop key from initials — SAME formula as the old FOAvatar, so each
  // person keeps a stable prop across every place they appear.
  //   0 plain · 1 glasses · 2 cap · 3 hair · 4 headset · 5 hair · 6 hair · 7 plain
  function pebbleK(initials) {
    const ini = String(initials || 'XX').toUpperCase().slice(0, 2).padEnd(2, 'X');
    return (ini.charCodeAt(0) + (ini.charCodeAt(1) || 65) * 3) % 8;
  }
  function initialsFromName(s) {
    return String(s || '').replace(/[^A-Za-z ]/g, ' ').trim().split(/\s+/).map((w) => w[0] || '').join('').slice(0, 2).toUpperCase();
  }
  // The prop layer — FLAT fills only. Caps/hair use a dark tone of the person's own
  // color; glasses/headset use the shared ink. No gradients, no shadows, no animation.
  // Everything sits ABOVE the eye line so the two eye-dots always stay visible.
  function pebbleProps(tone, initials) {
    const k = pebbleK(initials);
    const dark = mixHex(tone || CAT_COLOR.lead, PEBBLE_INK, 0.5); // dark tone of the pebble color
    const ink = PEBBLE_INK;                                       // shared ink (glasses/headset)
    if (k === 1) { // glasses — two rings around the eyes + a bridge
      return `<circle cx="17" cy="25" r="5.2" fill="none" stroke="${ink}" stroke-width="1.9"/>` +
        `<circle cx="31" cy="25" r="5.2" fill="none" stroke="${ink}" stroke-width="1.9"/>` +
        `<line x1="22.2" y1="24.6" x2="25.8" y2="24.6" stroke="${ink}" stroke-width="1.9" stroke-linecap="round"/>`;
    }
    if (k === 2) { // brimmed cap — crown dome + side brim + button
      return `<path d="M6 20 Q6 5 24 5 Q42 5 42 20 Z" fill="${dark}"/>` +
        `<path d="M23 18.4 L43.6 19.2 Q46.4 20.8 43.6 22 L23 21.6 Z" fill="${dark}"/>` +
        `<circle cx="24" cy="5.2" r="1.7" fill="${dark}"/>`;
    }
    if (k === 4) { // headset — band over the crown + ear pads + boom mic
      return `<path d="M6 23 Q6 3.5 24 3.5 Q42 3.5 42 23" fill="none" stroke="${ink}" stroke-width="3.2" stroke-linecap="round"/>` +
        `<rect x="1.4" y="19" width="5.6" height="11" rx="2.6" fill="${ink}"/>` +
        `<rect x="41" y="19" width="5.6" height="11" rx="2.6" fill="${ink}"/>` +
        `<path d="M44 30 Q44.4 38 36 39" fill="none" stroke="${ink}" stroke-width="1.9" stroke-linecap="round"/>` +
        `<circle cx="35" cy="39.2" r="2.1" fill="${ink}"/>`;
    }
    if (k === 3) return `<path d="M5 16.5 Q5 4 24 4 Q43 4 43 16.5 Q24 13 5 16.5 Z" fill="${dark}"/>`;   // hair A
    if (k === 6) return `<path d="M4 17.5 Q4 3 24 3 Q44 3 44 17.5 Q24 14 4 17.5 Z" fill="${dark}"/>`;   // hair B (fuller)
    if (k === 5) return `<path d="M6 13.5 Q6 5 24 5 Q42 5 42 13.5 Z" fill="${dark}"/>`;                 // hair C (shorter)
    return ''; // 0 / 7 plain
  }
  function pebbleSVG(tone, size, initials) {
    const fill = mixHex(tone || CAT_COLOR.lead, PEBBLE_PAPER, 0.6);
    const wh = size ? ` width="${size}" height="${size}"` : '';
    return `<svg class="pebble" viewBox="0 0 48 48"${wh} xmlns="http://www.w3.org/2000/svg" aria-hidden="true">` +
      `<rect x="2.5" y="2.5" width="43" height="43" rx="14.5" ry="14.5" fill="${fill}"/>` +
      pebbleProps(tone, initials) +
      `<circle cx="18.6" cy="25" r="3.05" fill="${PEBBLE_INK}"/>` +
      `<circle cx="29.4" cy="25" r="3.05" fill="${PEBBLE_INK}"/></svg>`;
  }

  // The office mascot — a chunky terracotta pixel critter, drawn on a grid so it
  // renders crisp at any size (Anthropic's pixel-art house style). Pure inline SVG.
  function creatureSVG() {
    const clay = '#A8563A', clayDk = '#8A4229', dark = '#1C1A18', kraft = '#D6A57F';
    return '<svg viewBox="0 0 20 16" shape-rendering="crispEdges" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
      '<rect x="5" y="2" width="10" height="1" fill="' + clay + '"/>' +
      '<rect x="4" y="3" width="12" height="8" fill="' + clay + '"/>' +
      '<rect x="3" y="4" width="1" height="6" fill="' + clay + '"/>' +
      '<rect x="16" y="4" width="1" height="6" fill="' + clay + '"/>' +
      '<rect x="16" y="7" width="2" height="2" fill="' + clay + '"/>' +   /* snout */
      '<rect x="4" y="9" width="12" height="2" fill="' + clayDk + '"/>' + /* belly shade */
      '<rect x="7" y="6" width="2" height="2" fill="' + dark + '"/>' +    /* eye */
      '<rect x="11" y="6" width="2" height="2" fill="' + dark + '"/>' +   /* eye */
      '<rect x="4" y="11" width="2" height="2" fill="' + kraft + '"/>' +  /* basket */
      '<rect x="5" y="11" width="2" height="2" fill="' + clay + '"/>' +   /* front leg */
      '<rect x="8" y="11" width="1.6" height="2.4" fill="' + clay + '"/>' +
      '<rect x="11" y="11" width="1.6" height="2" fill="' + clay + '"/>' +
      '<rect x="14" y="11" width="1.6" height="1.6" fill="' + clay + '"/>' +
      '</svg>';
  }

  const svgNS = 'http://www.w3.org/2000/svg';
  function laptopSVG() {
    const s = document.createElementNS(svgNS, 'svg');
    s.setAttribute('class', 'laptop'); s.setAttribute('viewBox', '0 0 26 15');
    s.innerHTML = '<rect class="screen" x="4" y="1" width="18" height="11" rx="1.5"/>' +
      '<rect class="glow" x="5.2" y="2.2" width="15.6" height="8.6" rx="1"/>' +
      '<path class="base" d="M1 13.5 L25 13.5 L23 11 L3 11 Z"/>';
    return s;
  }
  function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
  // Never let a raw JS exception or an unexpected server string reach the founder's
  // screen. Our own hand-written error messages already read like plain sentences
  // and pass through unchanged; anything that looks like a raw stack trace / fetch
  // failure / bare identifier gets swapped for a calm, generic fallback instead.
  function friendlyError(msg) {
    const m = String(msg == null ? '' : msg).trim();
    if (!m) return 'Something went wrong — please try again.';
    const looksRaw = /^[A-Za-z]+Error\b|ENOENT|ECONNREFUSED|Unexpected token|is not defined|is not a function|fetch failed|NetworkError|Failed to fetch|at\s+\S+\s+\(/.test(m);
    if (looksRaw || m.length > 160) return 'Something went wrong — please try again.';
    return m;
  }
  const FOUNDER_CABIN = 'founder'; // reserved channel id for the founder's own space (mirrors server)
  function prettyModelLabel(id) { return modelLabelMap()[id] || id || 'Default'; }
  function api(path, body) {
    return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-fleetview': '1' }, body: JSON.stringify(body || {}) }).then((r) => r.json());
  }
  function ctrlAction(btn, path, id) {
    btn.disabled = true;
    api(path, { id }).then((r) => {
      if (r && r.error) { btn.disabled = false; btn.title = friendlyError(r.error); }
      else tick();
    }).catch(() => { btn.disabled = false; });
  }
  function timeAgo(ms) {
    if (!ms) return '';
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return s + 's ago';
    const m = Math.round(s / 60); if (m < 60) return m + 'm ago';
    const h = Math.round(m / 60); if (h < 24) return h + 'h ago';
    return Math.round(h / 24) + 'd ago';
  }

  /* ---------- person ---------- */
  function buildPerson(p) {
    const node = el('div', 'person');
    node.dataset.pid = p.id;
    const wrap = el('div', 'avatar-wrap');
    const av = el('div', 'avatar'); av.innerHTML = pebbleSVG(personTone(p), null, p && p.initials); wrap.appendChild(av);
    if (p.isLead) { const c = el('div', 'crown', '★'); c.setAttribute('aria-hidden', 'true'); wrap.appendChild(c); }
    wrap.appendChild(el('div', 'pip'));
    wrap.appendChild(el('div', 'role-badge'));
    node.appendChild(wrap);
    const desk = el('div', 'desk'); desk.appendChild(laptopSVG()); node.appendChild(desk);
    const typing = el('div', 'typing'); typing.appendChild(el('i')); typing.appendChild(el('i')); typing.appendChild(el('i')); node.appendChild(typing);
    node.appendChild(el('div', 'p-name'));
    node.appendChild(el('div', 'p-role'));
    node.appendChild(el('div', 'p-task'));
    node.addEventListener('mouseenter', (e) => { showTip(node); moveTip(e); });
    node.addEventListener('mousemove', moveTip);
    node.addEventListener('mouseleave', hideTip);
    updatePerson(node, p);
    return node;
  }
  function updatePerson(node, p) {
    node.className = 'person cat-' + p.cat + ' state-' + p.state + ' kind-' + (p.kind || 'direct') + (p.isLead ? ' lead' : '');
    node.querySelector('.p-name').textContent = p.name;
    node.querySelector('.p-role').textContent = p.role;
    node.querySelector('.p-task').textContent = p.task || '';
    node.dataset.name = p.name; node.dataset.role = p.role; node.dataset.cat = p.cat;
    node.dataset.type = p.subagentType || ''; node.dataset.detail = p.detail || p.task || '';
    node.dataset.state = p.state; node.dataset.initials = p.initials; node.dataset.lead = p.isLead ? '1' : '';
    node.dataset.kind = p.kind || 'direct'; node.dataset.icon = p.icon || '';
    const rb = node.querySelector('.role-badge'); if (rb) rb.textContent = p.icon || '';
    if (tipNode === node) showTip(node);
  }

  /* ---------- cubicle ---------- */
  function buildCubicle(c) {
    const node = el('div', 'cubicle');
    node.dataset.sid = c.sessionId;
    node.appendChild(el('div', 'door')); // a doorway punched into the top wall
    const plate = el('div', 'nameplate');
    const l = el('div', 'nameplate-l');
    const name = el('h2', 'cub-name');
    name.appendChild(el('span', 'pin', '▸'));
    name.appendChild(document.createTextNode(' '));
    name.appendChild(el('span', 'cub-name-txt', c.name));
    name.appendChild(el('span', 'badge-launched hidden', 'launched'));
    l.appendChild(name);
    l.appendChild(el('p', 'cub-focus'));
    l.appendChild(el('p', 'cub-path'));
    l.appendChild(el('div', 'cub-meta'));
    l.appendChild(el('div', 'cub-mve'));
    l.appendChild(el('div', 'cub-ctrls'));
    plate.appendChild(l);
    const sw = el('div', 'status-wrap');
    sw.appendChild(el('div', 'status-pill'));
    plate.appendChild(sw);
    node.appendChild(plate);
    // Actions live in their own toolbar row below the nameplate, so a long title
    // never gets crushed by the buttons.
    const actions = el('div', 'cub-actions');
    const peekBtn = el('button', 'peek-btn'); peekBtn.type = 'button'; peekBtn.innerHTML = '👁 See progress';
    peekBtn.title = 'Watch what your team is doing, in plain English';
    peekBtn.onclick = () => openPeek(c.sessionId);
    actions.appendChild(peekBtn);
    const askBtn = el('button', 'peek-btn ask-btn'); askBtn.type = 'button'; askBtn.innerHTML = '💬 Ask';
    askBtn.title = 'Ask a quick question — read-only, nothing gets built';
    // ONE ask concept: open this desk's channel and switch the composer to "just ask".
    askBtn.onclick = () => { openChannel(c.sessionId); setTimeout(() => { try { setAskMode(true); chInput.focus(); } catch (e) { /* */ } }, 90); };
    actions.appendChild(askBtn);
    const addBtn = el('button', 'peek-btn add-task-btn'); addBtn.type = 'button'; addBtn.innerHTML = '＋ Add work';
    addBtn.title = 'Queue another job for this channel';
    addBtn.onclick = () => openAddTask(c.sessionId);
    actions.appendChild(addBtn);
    const reviewBtn = el('button', 'review-btn hidden'); reviewBtn.type = 'button'; reviewBtn.textContent = '✋ Review';
    reviewBtn.onclick = () => openReview(node.dataset.taskId, node.querySelector('.cub-name-txt').textContent);
    actions.appendChild(reviewBtn);
    const gearBtn = el('button', 'gear-btn'); gearBtn.type = 'button'; gearBtn.textContent = '⚙️'; gearBtn.title = 'Settings & commands';
    gearBtn.onclick = (e) => openCubMenu(e, node);
    actions.appendChild(gearBtn);
    node.appendChild(actions);
    node.appendChild(el('div', 'board'));
    node.appendChild(el('div', 'cub-whiteboard')); // static Excalidraw preview chip (part 2)
    node.appendChild(el('div', 'cub-queue'));
    node.appendChild(el('div', 'desks'));
    updateCubicle(node, c);
    return node;
  }
  function updateCubicle(node, c) {
    node.classList.toggle('launched', !!c.isLaunched);
    node.querySelector('.cub-name-txt').textContent = c.name;
    node.querySelector('.badge-launched').classList.toggle('hidden', !c.isLaunched);

    const focus = node.querySelector('.cub-focus');
    focus.textContent = c.focus || c.sessionName || '';
    focus.style.display = focus.textContent ? '' : 'none';
    const p = node.querySelector('.cub-path');
    p.textContent = c.cwd || ''; p.title = c.cwd || '';

    // meta tags (launched: permission mode)
    const meta = node.querySelector('.cub-meta');
    meta.innerHTML = '';
    if (c.isLaunched && c.permissionMode) {
      // Work-mode label from the truth table (permissionMode + needsApproval): a
      // bypassPermissions desk with the review gate on reads "Check with me", not "Just handle it".
      const wm = c.permissionMode === 'plan' ? '👁 Plan it first' : (c.needsApproval ? '✋ Check with me' : '⚡ Just handle it');
      meta.appendChild(el('span', 'meta-tag mode-' + c.permissionMode, wm));
    }
    meta.style.display = meta.children.length ? '' : 'none';

    // model + effort tags, and stash the cubicle for the ⚙️ menu
    node.__cub = c;
    const mve = node.querySelector('.cub-mve'); mve.innerHTML = '';
    // (Fix 5) The raw model name is jargon — the founder concept is "Effort" (hidden in More
    // options). Show only the plain effort tag on the tile, never the model id.
    if (c.effort) { const t = el('span', 'mve-tag'); t.innerHTML = '<span class="k">effort</span> ' + escapeHtml(c.effort); mve.appendChild(t); }
    if (c.goal) { const t = el('span', 'mve-tag goal'); t.textContent = '🎯 ' + (c.goal.length > 44 ? c.goal.slice(0, 44) + '…' : c.goal); t.title = 'Goal: ' + c.goal; mve.appendChild(t); }
    if (c.remoteOn) { const t = el('span', 'mve-tag remote'); t.innerHTML = '📱 on your phone'; mve.appendChild(t); }
    if (!c.isLaunched) { const t = el('span', 'mve-tag term'); t.innerHTML = '🖥 your terminal'; mve.appendChild(t); }
    if (c.sessionId) {
      const sc = el('span', 'mve-tag session'); sc.style.cursor = 'pointer';
      sc.innerHTML = '🔑 ' + escapeHtml(c.sessionId.slice(0, 8));
      sc.title = 'Session ' + c.sessionId + '\nClick to copy:  claude --resume ' + c.sessionId;
      sc.onclick = (ev) => {
        ev.stopPropagation();
        const cmd = 'claude --resume ' + c.sessionId;
        (navigator.clipboard ? navigator.clipboard.writeText(cmd) : Promise.reject()).then(() => {
          const was = sc.innerHTML; sc.classList.add('copied'); sc.innerHTML = '✓ copied';
          setTimeout(() => { sc.classList.remove('copied'); sc.innerHTML = was; }, 1200);
        }).catch(() => {});
      };
      mve.appendChild(sc);
    }
    mve.style.display = mve.children.length ? '' : 'none';

    // controls (launched: stop / dismiss)
    const ctrls = node.querySelector('.cub-ctrls');
    ctrls.innerHTML = '';
    if (c.isLaunched && c.taskId) {
      if (c.status === 'busy') {
        const stop = el('button', 'stop', 'Stop'); stop.onclick = () => ctrlAction(stop, '/api/task/stop', c.taskId);
        ctrls.appendChild(stop);
      } else {
        const dis = el('button', 'dismiss', 'Dismiss'); dis.onclick = () => ctrlAction(dis, '/api/task/dismiss', c.taskId);
        ctrls.appendChild(dis);
      }
    }
    ctrls.style.display = ctrls.children.length ? '' : 'none';

    // status pill — the 4 founder-facing badges (Fix 3). Client guard (Fix 4): a desk with
    // an open question can never read "Done" — it stays "Needs you" until it's answered.
    const pill = node.querySelector('.status-pill');
    const st = normStatus(c.status);
    // Same shared guard the channel list/pill use: Work-With-Me handback shows a calm
    // "Your turn"; an open question can never read "Done" (stays "Needs you").
    const badge = cubBadge(c);
    pill.className = 'status-pill ' + badge.cls;
    pill.innerHTML = '';
    pill.appendChild(el('span', 'dot'));
    pill.appendChild(document.createTextNode(badge.label));

    // Review button appears when the cubicle is waiting on the founder's approval
    node.dataset.taskId = c.taskId || '';
    node.dataset.status = st;
    const reviewBtn = node.querySelector('.review-btn');
    if (reviewBtn) reviewBtn.classList.toggle('hidden', st !== 'review');

    // "＋ Task" is available on every cubicle — it runs now if the cubicle is
    // free, otherwise it queues until the current work finishes.
    const addBtn = node.querySelector('.add-task-btn');
    if (addBtn) addBtn.classList.remove('hidden');

    // queued tasks (added while the cubicle was busy)
    const q = node.querySelector('.cub-queue');
    const queued = c.queued || [];
    q.innerHTML = queued.length
      ? '<span class="cub-queue-label">Up next</span>' + queued.map((it) => `<span class="qchip"><span class="qn">⏳</span>${escapeHtml(it.title || 'task')}</span>`).join('')
      : '';
    q.style.display = queued.length ? '' : 'none';

    // task board
    const board = node.querySelector('.board');
    board.innerHTML = '';
    const active = (c.todos || []).filter((t) => t.status === 'in_progress');
    const show = (active.length ? active : (c.todos || [])).slice(0, 3);
    for (const t of show) {
      const note = el('div', 'note ' + t.status);
      note.appendChild(el('span', 'nb', '▪'));
      note.appendChild(document.createTextNode(t.subject));
      note.title = (t.activeForm || t.subject) + '  ·  ' + t.status;
      board.appendChild(note);
    }
    board.style.display = show.length ? '' : 'none';

    // Static whiteboard preview chip (part 2) — lazy, cached, click opens the editor.
    renderCubWhiteboard(node, c.sessionId);

    // Working agents sit at desks; idle agents head to the break room.
    reconcilePeople(node.querySelector('.desks'), c.people.filter((p) => p.state !== 'idle'));
  }

  function reconcilePeople(desks, people) {
    const existing = new Map();
    desks.querySelectorAll(':scope > .person').forEach((n) => existing.set(n.dataset.pid, n));
    const seen = new Set();
    people.forEach((p) => {
      seen.add(p.id);
      const cur = existing.get(p.id);
      if (cur) updatePerson(cur, p); else desks.appendChild(buildPerson(p));
    });
    existing.forEach((n, id) => {
      if (!seen.has(id)) {
        if (tipNode && (n === tipNode || n.contains(tipNode))) hideTip();
        n.classList.add('leaving'); setTimeout(() => n.remove(), 300);
      }
    });
    let ph = desks.querySelector(':scope > .desks-empty');
    if (!people.length) { if (!ph) desks.appendChild(el('div', 'desks-empty', '🚪 On a break — see the lounge')); }
    else if (ph) ph.remove();
  }

  /* ---------- tooltip ---------- */
  let tipNode = null;
  function showTip(node) {
    tipNode = node;
    const color = CAT_COLOR[node.dataset.cat] || '#6E7A4E';
    const isLead = node.dataset.lead === '1';
    const kind = node.dataset.kind;
    const stateLabel = { active: 'Working now', idle: 'Idle', done: 'Finished' }[node.dataset.state] || '';
    tooltip.innerHTML = '';
    const head = el('div', 'tt-head');
    const av = el('div', 'tt-av'); av.innerHTML = pebbleSVG(color, null, node.dataset.initials); head.appendChild(av);
    const metaDiv = el('div');
    const nm = el('div', 'tt-name'); nm.textContent = node.dataset.name + (isLead ? '  ★' : ''); metaDiv.appendChild(nm);
    metaDiv.appendChild(el('div', 'tt-role', (node.dataset.icon ? node.dataset.icon + ' ' : '') + node.dataset.role + (stateLabel ? ' · ' + stateLabel : '')));
    if (node.dataset.type) metaDiv.appendChild(el('span', 'tt-badge', node.dataset.type + (kind === 'background' ? ' · bg' : '')));
    head.appendChild(metaDiv);
    tooltip.appendChild(head);
    tooltip.appendChild(el('div', 'tt-label', isLead ? 'On their desk' : 'Currently doing'));
    tooltip.appendChild(el('div', 'tt-task', node.dataset.detail || '—'));
    tooltip.classList.remove('hidden');
    requestAnimationFrame(() => tooltip.classList.add('show'));
  }
  function moveTip(e) {
    const pad = 16, w = tooltip.offsetWidth, h = tooltip.offsetHeight;
    let x = e.clientX + pad, y = e.clientY + pad;
    if (x + w > window.innerWidth - 8) x = e.clientX - w - pad;
    if (y + h > window.innerHeight - 8) y = e.clientY - h - pad;
    tooltip.style.left = Math.max(8, x) + 'px';
    tooltip.style.top = Math.max(8, y) + 'px';
  }
  function hideTip() { tipNode = null; tooltip.classList.remove('show'); setTimeout(() => { if (!tipNode) tooltip.classList.add('hidden'); }, 140); }

  /* ---------- render (drives the animated office-floor scene) ---------- */
  // The server now emits founder-facing task statuses (on-it | needs-you | snag | done).
  // Normalise them once, at the boundary, back to the internal vocabulary the rest of the
  // client already speaks (busy | waiting | failed | done) so every downstream check keeps
  // working. Old status strings pass through unchanged, so we're robust either way.
  const STATUS_ALIAS = { 'on-it': 'busy', 'needs-you': 'waiting', 'snag': 'failed' };
  function normStatus(s) { return STATUS_ALIAS[s] || s || 'idle'; }
  // The 4 honest badges: On it · Needs you · Hit a snag · Done. Takes internal-vocab status.
  function statusBadge(s) {
    switch (s) {
      case 'busy': return { cls: 'busy', label: 'On it' };
      case 'reviewing': return { cls: 'reviewing', label: REVIEW_COPY.badge }; // pre-handover gate; cubBadge adds the named/full variant
      case 'waiting': case 'blocked': return { cls: 'waiting', label: 'Needs you' };
      case 'review': return { cls: 'review', label: 'Needs you' };
      case 'failed': case 'stuck': case 'snag': return { cls: 'stuck', label: 'Hit a snag' };
      case 'done': return { cls: 'done', label: 'Done' };
      case 'chat': return { cls: 'idle', label: 'Ready to chat' }; // chat-first cabin, no work started yet
      default: return { cls: 'idle', label: 'idle' };
    }
  }
  // The reviewing badge, enriched from the cubicle's reviewing.{who,what}: a compact named
  // label ("ALEX REVIEWING") plus a fuller line + tooltip for roomy surfaces (the top pill).
  function reviewingBadge(c) {
    var r = c && c.reviewing || {};
    var who = r.who || '', what = r.what || '';
    var label = who ? REVIEW_COPY.named(who) : REVIEW_COPY.badge;
    var full = who ? (what ? REVIEW_COPY.full(who, what) : REVIEW_COPY.fullNoTask(who)) : REVIEW_COPY.fullNoName;
    var tip = who ? REVIEW_COPY.tip(who) : REVIEW_COPY.tipNoName;
    return { cls: 'reviewing', label: label, full: full, tip: tip };
  }
  // Shared badge resolution for a cubicle — the SAME guard the office floor uses so the
  // channel signal (list dot + top-bar pill) never lies "Done" while a question is pending.
  function cubBadge(c) {
    if (!c) return statusBadge('idle');
    const openQuestion = !!((c.ask && c.ask.question) || (c.blocked && c.blocked.need));
    if (c.yourTurn && !openQuestion) return { cls: 'yourturn', label: 'Your turn' };
    let badgeSt = normStatus(c.status);
    // REVIEWING wins over everything (incl. any 'done'/'delivered' read) for the whole gate
    // window — the whole point of the fix. Named + full + tooltip come from reviewing.{who,what}.
    if (badgeSt === 'reviewing') return reviewingBadge(c);
    if (openQuestion && (badgeSt === 'done' || badgeSt === 'busy' || badgeSt === 'idle')) badgeSt = 'waiting';
    return statusBadge(badgeSt);
  }
  function render(office) {
    updateAuthWall(office.auth);
    const cubicles = office.cubicles || [];
    cubicles.forEach((c) => { if (STATUS_ALIAS[c.status]) c.status = STATUS_ALIAS[c.status]; });
    // Just-resumed desks: keep them showing "working" through the brief gap between
    // "Add work" and the worker actually re-spawning, so the floor never looks like
    // nothing happened. Clears itself once the server confirms busy (or the guard ages out).
    const nowMs = Date.now();
    cubicles.forEach((c) => {
      const exp = resumeGuard.get(c.sessionId);
      if (!exp) return;
      if (c.status === 'busy' || nowMs >= exp) resumeGuard.delete(c.sessionId);
      else { c.status = 'busy'; c.ask = null; c.blocked = null; c.resumable = false; }
    });
    lastOfficeData = office;
    emptyEl.classList.toggle('hidden', cubicles.length > 0);
    // Minute zero: a soft pulse on ＋ New Task until the founder has launched their first
    // task (localStorage-guarded so it never nags a returning founder with an empty floor).
    const ntb = document.getElementById('new-task-btn');
    if (ntb) ntb.classList.toggle('nt-pulse', cubicles.length === 0 && !localStorage.getItem('fo_launched'));
    cubById.clear();
    cubicles.forEach((c) => cubById.set(c.sessionId, c));
    if (typeof syncStopBtn === 'function') syncStopBtn();   // keep the composer Stop CTA in step with live status
    if (typeof ensureBoardImages === 'function') ensureBoardImages(); // feed cabin whiteboard thumbnails
    // header stats (the canvas no longer draws chrome — these live in the topbar)
    const ct = office.counts || {};
    { const c1 = ct.cubicles != null ? ct.cubicles : cubicles.length;
      const c2 = ct.people != null ? ct.people : '–';
      const c3 = ct.active != null ? ct.active : '–';
      const si = document.getElementById('stat-inline');
      // The rail is narrow — the design's peek reads "N people · M cabins live".
      if (si) si.textContent = c2 + ' people · ' + c1 + (c1 === 1 ? ' channel' : ' channels') + ' live'; }
    lastGeneratedAt = office.generatedAt;
    // Showcase the app version under the wordmark (sourced from package.json via the office payload).
    if (office.appVersion) { const av = document.getElementById('app-version'); if (av) av.textContent = 'v' + office.appVersion; }

    // If more than 5 cubicles exist, the floor's 5 desks can't show them all —
    // surface the overflow honestly rather than silently hiding sessions.
    const over = document.getElementById('overflow-note');
    if (over) { const extra = cubicles.length - 40; over.textContent = extra > 0 ? '+' + extra + ' more channel' + (extra > 1 ? 's' : '') + ' off-floor' : ''; over.classList.toggle('hidden', extra <= 0); }

    // "Needs you" = only when the desk genuinely can't move without you: it's
    // BLOCKED (a setup is missing), it has a QUESTION, or a draft needs REVIEW.
    // Delivered is NOT here — that's a cabin-level highlight + in-cabin CTA, not an
    // interruption. This keeps the top-level attention bar honest and quiet.
    needsYou = [];
    cubicles.forEach((c) => {
      if (c.blocked && c.blocked.need) needsYou.push({ kind: 'blocked', taskId: c.taskId, sessionId: c.sessionId, name: c.name, summary: c.blocked.need, blocked: c.blocked });
      else if (c.ask && c.ask.question) needsYou.push({ kind: 'ask', taskId: c.taskId, sessionId: c.sessionId, name: c.name, summary: c.ask.question, ask: c.ask });
      else if (c.noProof && c.taskId) needsYou.push({ kind: 'review', taskId: c.taskId, sessionId: c.sessionId, name: c.name, summary: 'Ready — please review (no preview attached yet)' });
      else if (c.status === 'review' && c.taskId) needsYou.push({ kind: 'review', taskId: c.taskId, sessionId: c.sessionId, name: c.name, summary: 'Draft ready to review' });
      else if (c.status === 'failed' && c.taskId) needsYou.push({ kind: 'failed', taskId: c.taskId, sessionId: c.sessionId, name: c.name, summary: 'Hit a snag — open to see what happened' });
    });
    lastNeedsYou = needsYou;          // the founder view reads this same list
    // sidebar Claude: a calm "looks up" when a worker newly needs the founder (NO siren).
    if (window.ChannelLife && needsYou.length > nyPrevCount && needsYou.length > 0) window.ChannelLife.onEvent('needs-you');
    if (needsYou.length > nyPrevCount && needsYou.length > 0) {
      try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission(); } catch (e) { /* */ }
    }
    nyPrevCount = needsYou.length;
    renderNeedsYouBar();              // always-visible attention chips under the topbar
    reconcileAsk();                   // keep an OPEN ask modal in sync with fresh state
    renderChannelList();              // the rail is always on screen — keep it live every tick
    if (curView === 'activity') renderActivity();  // Activity view: patch cards on real change only (no RAF, no own poll)
    renderShell(office);              // rail counters + the working column's header
    if (curView === 'channel') {   // live-refresh the open channel workspace
      // Keep the "your turn / Mark done" bar in sync as the worker hands back or the founder resumes.
      const ytBar = document.getElementById('ch-yourturn-bar');
      if (ytBar && chSid) {
        const cub = cubById.get(chSid);
        const show = !!(cub && cub.taskMode === 'workwithme' && cub.yourTurn && !(chData && chData.archived));
        ytBar.classList.toggle('hidden', !show);
        if (show) ytBar.dataset.taskId = (cub && cub.taskId) || ytBar.dataset.taskId || '';
      }
      if (chView === 'office') renderOfficeFeed();
      // NOTE: do NOT refreshChannel() here — the 2.5/10s office poll must not repaint
      // the chat stream (that caused scroll-flicker + history loss). The chat refreshes
      // only on channel open, send success, and the throttled SSE nudge (connectEvents).
      else if (chSid) markSeen(chSid);
      updateChStatusPill();            // live-refresh the top-bar status pill
    }
    proactiveNotify(needsYou);        // push toasts + desktop alerts for NEW attention
    notifyFinishes(cubicles);         // the office never goes silent: announce deliveries
  }
  // Keep an open "needs a decision" modal honest against each poll: close it once the
  // desk has moved on (the answer landed), and refresh it in place if the worker
  // rephrased the question — otherwise a resolved/re-asked question lingers looking
  // identical, which reads as "my answer didn't go through / it's stuck".
  function reconcileAsk() {
    if (!askItem || askOverlay.classList.contains('hidden')) return;
    // Don't yank the modal out from under a founder who's mid-answer — leave it until
    // they send or clear the box.
    const box = document.getElementById('ask-input');
    if (box && box.value.trim()) return;
    const cur = cubById.get(askItem.sessionId);
    const curQ = cur && cur.ask && cur.ask.question;
    const wasQ = askItem.ask && askItem.ask.question;
    if (!curQ) { closeAsk(); infoToast('✓', askItem.name || 'Your team', 'Answer received — the channel is moving on.'); return; }
    if (curQ !== wasQ) openAsk({ name: cur.name, sessionId: cur.sessionId, taskId: cur.taskId, ask: cur.ask });
  }
  let needsYou = [];
  let nyPrevCount = 0;   // prior attention count — fire the sidebar "needs-you" reaction only on a rise
  let lastOfficeData = null;              // last office snapshot, for optimistic re-renders
  const resumeGuard = new Map();          // sessionId -> expiry ms; keep a just-resumed desk "working"

  /* ---------- break room (idle agents socializing) ---------- */
  const breakroom = document.getElementById('breakroom');
  let breakSig = '';
  const BREAK_ACTS = ['☕ grabbing coffee', '🚰 by the water cooler', '🥪 at lunch', '🪴 stretching', '📱 quick break', '🍵 tea break', '🧋 boba run', '🪟 staring out the window'];
  const SMALL_TALK = ['How’s the sprint?', 'Shipping today?', 'Coffee? ☕', 'Nice avatar 😄', 'Standup in 5', 'Seen the new desk?', 'Any blockers?', 'Lunch soon?'];
  function renderBreakRoom(idle) {
    const sig = idle.map((x) => x.p.id).join('|');
    if (sig === breakSig) return; // unchanged → don't restart animations
    breakSig = sig;
    // Keep the floor focused on work — the break room only appears when someone's in it.
    if (!idle.length) { breakroom.classList.add('hidden'); breakroom.innerHTML = ''; return; }
    breakroom.classList.remove('hidden');
    const decor = '<span class="breakroom-decor" title="water cooler · coffee · plants">🚰 ☕ 🪴</span>';
    const items = idle.map((x) => ({ ...x, social: null }));
    for (let i = 0; i < items.length; i += 2) {
      if (i + 1 < items.length) { // pair them into a conversation
        const a = items[i], b = items[i + 1];
        a.social = { act: '💬 chatting', withName: b.p.name, speech: SMALL_TALK[hashStr(a.p.id) % SMALL_TALK.length] };
        b.social = { act: '💬 chatting', withName: a.p.name };
      } else {
        items[i].social = { act: BREAK_ACTS[hashStr(items[i].p.id) % BREAK_ACTS.length] };
      }
    }
    const people = items.map((x) => {
      const s = x.social;
      const speech = s.speech ? `<div class="speech">${escapeHtml(s.speech)}</div>` : '';
      const where = s.withName ? 'with ' + escapeHtml(s.withName) : escapeHtml(x.cub);
      return `<div class="break-person">${speech}<div class="avatar">${pebbleSVG(CAT_COLOR[x.p.cat] || CAT_COLOR.lead, null, x.p.initials)}</div>` +
        `<div class="bp-name">${escapeHtml(x.p.name)}</div><div class="bp-act">${escapeHtml(s.act)}</div>` +
        `<div class="bp-where">${where}</div></div>`;
    }).join('');
    breakroom.innerHTML = `<div class="breakroom-inner"><div class="door"></div>` +
      `<div class="breakroom-head">☕ Cafeteria · ${idle.length} on a break ${decor}</div>` +
      `<div class="breakroom-people">${people}</div></div>`;
  }

  /* ---------- peek: live preview of a session ---------- */
  const peekEl = document.getElementById('peek');
  const peekFeed = document.getElementById('peek-feed');
  let peekSid = null, peekTimer = null, peekFull = false;
  function renderPeekSub() {
    const sub = document.getElementById('peek-sub');
    // The live pip must tell the truth: a finished desk's peek used to still say
    // "● live" even while the feed showed "✓ Finished".
    const c = cubById.get(peekSid);
    const busy = !!(c && c.status === 'busy');
    const reviewing = !!(c && c.status === 'reviewing');
    const badge = reviewing
      ? '<span class="peek-live"><span class="live-dot"></span>in review</span>'
      : busy
      ? '<span class="peek-live"><span class="live-dot"></span>live</span>'
      : '<span class="peek-done">' + (c && c.status === 'failed' ? 'stopped' : 'finished') + '</span>';
    sub.innerHTML = badge + ' · ' +
      (peekFull ? 'technical detail' : 'step-by-step') +
      ' <button class="peek-toggle" id="peek-toggle" type="button">' + (peekFull ? '← Back to simple' : 'Show technical') + '</button>';
    const tg = document.getElementById('peek-toggle');
    if (tg) tg.onclick = () => { peekFull = !peekFull; renderPeekSub(); pollPeek(); };
  }
  function openPeek(sid) {
    peekSid = sid; peekFull = false;
    const c = cubById.get(sid);
    document.getElementById('peek-title').textContent = c ? c.name : 'Session';
    renderPeekSub();
    peekEl.classList.remove('hidden');
    peekFeed.innerHTML = '<div class="peek-empty">Loading…</div>';
    pollPeek();
    clearInterval(peekTimer); peekTimer = setInterval(pollPeek, 1500);
  }
  function closePeek() { peekEl.classList.add('hidden'); peekSid = null; clearInterval(peekTimer); }
  async function pollPeek() {
    if (document.hidden) return; // idle the 1.5s poll while the window isn't visible
    if (!peekSid) return;
    renderPeekSub(); // keep the live/finished pip in sync as the desk's status changes
    const sid = peekSid; // guard: bail if the peek target changed while this was in flight
    try {
      if (peekFull) {
        const r = await (await fetch('/api/session/' + encodeURIComponent(sid) + '/preview?full=1', { cache: 'no-store' })).json();
        if (peekSid === sid) renderPeek(r);
      } else {
        const r = await (await fetch('/api/session/' + encodeURIComponent(sid) + '/progress', { cache: 'no-store' })).json();
        const c = cubById.get(sid);
        const busy = !!(c && c.status === 'busy');
        if (peekSid === sid) renderProgress(r, busy);
      }
    } catch { /* keep last frame */ }
  }
  function renderProgress(r, busy) {
    const steps = r.steps || [];
    if (!steps.length) { peekFeed.innerHTML = '<div class="peek-empty">Just getting started…</div>'; return; }
    const nearBottom = peekFeed.scrollHeight - peekFeed.scrollTop - peekFeed.clientHeight < 100;
    let html = (busy && r.headline) ? `<div class="prog-headline">${escapeHtml(r.headline)}</div>` : '';
    html += '<div class="prog-steps">' + steps.map((s, idx) => {
      const current = busy && idx === steps.length - 1;
      const count = s.n && s.n > 1 ? ` <span class="prog-n">×${s.n}</span>` : '';
      const ic = current ? '<span class="prog-spin"></span>' : escapeHtml(s.icon || '•');
      return `<div class="prog-step ${current ? 'current' : 'done'}"><span class="prog-ic">${ic}</span><span class="prog-txt">${escapeHtml(s.text)}${count}</span></div>`;
    }).join('') + '</div>';
    if (!busy) html += '<div class="prog-fin">✓ Finished — hit “See what I did” for the result.</div>';
    peekFeed.innerHTML = html;
    if (nearBottom) peekFeed.scrollTop = peekFeed.scrollHeight;
  }
  function renderPeek(r) {
    const evs = r.events || [];
    if (!evs.length) { peekFeed.innerHTML = '<div class="peek-empty">Nothing to show yet — the team is getting started.</div>'; return; }
    const nearBottom = peekFeed.scrollHeight - peekFeed.scrollTop - peekFeed.clientHeight < 80;
    peekFeed.innerHTML = evs.map((e) => {
      const label = e.role === 'user' ? 'You' : e.role === 'assistant' ? 'The office' : 'Action';
      return `<div class="ev ${e.role}"><div class="ev-role">${label}</div><div class="ev-body">${escapeHtml(e.text)}</div></div>`;
    }).join('');
    if (nearBottom) peekFeed.scrollTop = peekFeed.scrollHeight;
  }
  document.getElementById('peek-close').onclick = closePeek;

  /* ---------- ch-live "working now" strip ------------------------------------
   * A persistent, breathing indicator pinned above the composer while the OPEN
   * channel is busy. Client-side live overlay ONLY — never persisted to the
   * transcript/store. Driven by the same /progress poll the Peek panel uses; we
   * read the last step (current activity) + the additive `agents` array (live
   * role-wise workers). Vanishes the instant the task goes done/idle/blocked. */
  let liveStripSig = '';            // last-rendered content signature (skip no-op repaints)
  let liveStripSince = 0;           // when the current activity last changed (for elapsed)
  let liveStripPollAt = 0;          // last /progress fetch (throttle to ~2s)
  let liveStripBusyPoll = false;    // single-flight guard on the fetch
  let liveStripLast = null;         // last /progress payload (so ticks re-render elapsed)
  function liveElapsed(sinceMs) {
    const s = Math.max(0, Math.round((Date.now() - sinceMs) / 1000));
    if (s < 60) return '';                 // under a minute → no counter (avoids a stopwatch feel)
    const m = Math.floor(s / 60);
    if (m < 60) return '· ' + m + 'm';
    return '· ' + Math.floor(m / 60) + 'h';
  }
  function liveStripActors(prog) {
    const agents = (prog && Array.isArray(prog.agents)) ? prog.agents : [];
    const steps = (prog && prog.steps) || [];
    const lastStep = steps.length ? String(steps[steps.length - 1].text || '') : '';
    if (agents.length) {
      return agents.slice(0, 2).map((a) => ({
        name: a.name || 'Teammate', role: a.role || '',
        activity: a.activity || lastStep || 'working…',
        initials: initialsFromName(a.name || a.role || '·'),
      }));
    }
    // No sub-agents fanned out yet → the lead is on it. Derive from chData.lead.
    const lead = (chData && chData.lead) || {};
    return [{
      name: lead.name || 'Team lead', role: lead.role || 'Team Lead',
      activity: lastStep || 'getting started…',
      initials: lead.initials || initialsFromName(lead.name || lead.role || '·'),
    }];
  }
  function renderLiveStrip(prog) {
    const strip = document.getElementById('ch-live-strip');
    if (!strip) return;
    // Only while THIS open channel is actively working. channelIsBusy() is the same
    // truth the composer/stop button use, so the strip and the done-card never coexist.
    // Never on the aggregated founder feed (it's not one task — a per-task "working now" line
    // there is misleading) nor the office view / an idle channel. Mirrors the Stop button.
    if (!chSid || chView === 'office' || chView === FOUNDER_CABIN || typeof channelIsBusy !== 'function' || !channelIsBusy()) {
      if (!strip.classList.contains('hidden')) { strip.classList.add('hidden'); strip.innerHTML = ''; liveStripSig = ''; }
      return;
    }
    const tone = themeTint(LIVE_TONE.working);   // follow the picked theme (warm-paper → terracotta), like every other busy cue
    strip.style.setProperty('--ch-live-tone', tone);
    const actors = liveStripActors(prog);
    const sig = actors.map((a) => a.name + '|' + a.role + '|' + a.activity).join('~~');
    if (sig !== liveStripSig) { liveStripSince = Date.now(); liveStripSig = sig; } // activity changed → reset elapsed
    const mins = Math.floor((Date.now() - liveStripSince) / 60000);
    const rows = actors.map((a, i) => {
      const who = escapeHtml(a.name) + (a.role ? ', <span class="ch-live-role">' + escapeHtml(a.role) + '</span>' : '');
      const since = i === 0 ? '<span class="ch-live-since">' + escapeHtml(liveElapsed(liveStripSince)) + '</span>' : '';
      // On a long single step, prefix "still …" so it reads ALIVE (working, not stuck), never anxious.
      const act = (i === 0 && mins >= 5) ? 'still ' + a.activity : a.activity;
      return '<div class="ch-live-row">' +
        '<span class="ch-live-av">' + pebbleSVG(tone, null, a.initials) + '</span>' +
        '<span class="ch-live-txt"><span class="ch-live-who">' + who + '</span>' +
        '<span class="ch-live-dash"> — </span><span class="ch-live-act">' + escapeHtml(act) + '</span></span>' +
        since + '</div>';
    }).join('');
    // >2 teammates active → a calm "+N more" rather than a cluttered stack.
    const totalAgents = (prog && Array.isArray(prog.agents)) ? prog.agents.length : 0;
    const moreRow = totalAgents > 2 ? '<div class="ch-live-more">+' + (totalAgents - 2) + ' more</div>' : '';
    strip.innerHTML = '<span class="ch-live-pulse" aria-hidden="true"><i></i><i></i><i></i></span>' +
      '<div class="ch-live-actors">' + rows + moreRow + '</div>';
    strip.classList.remove('hidden');
  }
  async function pollLiveStrip(force) {
    const strip = document.getElementById('ch-live-strip');
    if (!strip) return;
    if (!chSid || chView === 'office' || chView === FOUNDER_CABIN || typeof channelIsBusy !== 'function' || !channelIsBusy()) { renderLiveStrip(null); return; }
    // Re-render elapsed off the last payload every tick; only re-fetch every ~2s.
    if (!force && Date.now() - liveStripPollAt < 2000) { renderLiveStrip(liveStripLast); return; }
    if (liveStripBusyPoll || document.hidden) { renderLiveStrip(liveStripLast); return; }
    liveStripBusyPoll = true; liveStripPollAt = Date.now();
    const sid = chSid;
    try {
      const r = await (await fetch('/api/session/' + encodeURIComponent(sid) + '/progress', { cache: 'no-store' })).json();
      if (sid === chSid) { liveStripLast = r; renderLiveStrip(r); }
    } catch { renderLiveStrip(liveStripLast); }
    finally { liveStripBusyPoll = false; }
  }
  // One steady heartbeat: fetch throttled to 2s inside pollLiveStrip, elapsed refreshes each second.
  setInterval(() => pollLiveStrip(false), 1000);

  /* ---------- staff roster ---------- */
  const rosterOverlay = document.getElementById('roster-overlay');
  const rosterGrid = document.getElementById('roster-grid');
  async function openRoster(force) {
    if (force) { ROLES = {}; } // force a fresh /api/roles after an edit
    await ensureRoles();
    rosterGrid.innerHTML = Object.entries(ROLES).map(([k, r]) => {
      const skills = (r.skills || []).map((s) => `<span class="rc-skill">${escapeHtml(s)}</span>`).join('');
      const instr = r.instruction
        ? `<button class="rc-toggle" type="button">▸ Full instruction</button><div class="rc-instruction">${escapeHtml(r.instruction)}</div>` : '';
      const badge = r.customized ? '<span class="rc-custom">✎ customized</span>' : '';
      const person = r.name || r.role;
      // Show the position as the existing "· Position" subtitle, but not when the friendly
      // name IS the position (unnamed custom role) — avoids "Product Strategist · Product Strategist".
      const roleSub = (r.role && r.role.toLowerCase() !== String(person).toLowerCase()) ? ` <span class="muted">· ${escapeHtml(r.role)}</span>` : '';
      return `<div class="rc" data-key="${escapeHtml(k)}"><div class="rc-av">${pebbleSVG(CAT_COLOR[r.cat] || CAT_COLOR.lead, null, r.initials || initialsFromName(person))}</div>` +
        `<div class="rc-body"><div class="rc-name">${r.icon ? r.icon + ' ' : ''}${escapeHtml(person)}${roleSub} ${badge}` +
        `<button class="rc-edit" type="button" data-key="${escapeHtml(k)}">✎ Customize</button></div>` +
        `<div class="rc-blurb">${escapeHtml(r.blurb || '')}</div><div class="rc-skills">${skills}</div>${instr}</div></div>`;
    }).join('');
    rosterOverlay.classList.remove('hidden');
  }
  rosterGrid.addEventListener('click', (e) => {
    const edit = e.target.closest('.rc-edit');
    if (edit) { openRoleEditor(edit.dataset.key); return; }
    const t = e.target.closest('.rc-toggle'); if (!t) return;
    const open = t.closest('.rc').classList.toggle('open');
    t.textContent = open ? '▾ Hide instruction' : '▸ Full instruction';
  });
  const staffBtn = document.getElementById('staff-btn');
  if (staffBtn) staffBtn.onclick = () => openRoster(false);

  /* ---------- Role customization: edit instruction, toggle skills, install a skill ---------- */
  const reOverlay = document.getElementById('role-edit-overlay');
  const reBody = document.getElementById('role-edit-body');
  const reTitle = document.getElementById('role-edit-title');
  const reNote = document.getElementById('role-edit-note');
  // reFrom tracks which surface opened the editor so save/reset refreshes the right one:
  // the Know-your-team grid ('kyt') or the legacy staff roster ('roster').
  let reKey = null, reSkills = [], reFrom = 'roster';

  /* ---------- shared skill picker (searchable library + removable chips + collapsible upload)
   * Used by BOTH the role editor and the create-a-role overlay so attaching skills looks and
   * behaves identically to the Skills-manager (skm-*) pattern — one house style, no new design.
   * Segregates two actions: (1) "Add an existing skill" = search/browse the merged catalog
   * (bundled + installed); (2) "Upload or add a new skill" = the folder/GitHub vet flow,
   * collapsed and clearly secondary. */
  let SKILL_LIB = null;   // [{name, description}] — the merged catalog from /api/skills, cached
  async function loadSkillLib(force) {
    if (SKILL_LIB && !force) return SKILL_LIB;
    try { const r = await (await fetch('/api/skills', { cache: 'no-store' })).json(); SKILL_LIB = (r && r.skills) || []; }
    catch { SKILL_LIB = (INSTALLED_SKILLS || []).map((n) => ({ name: n, description: '' })); }
    return SKILL_LIB;
  }
  // Derive a browse category from a skill id — a plugin prefix (before ':') wins, else a
  // keyword bucket, else Other (catch-all). Good enough for scannable browsing; skills carry no formal cat.
  const SKILL_CAT_RULES = [
    [/(seo|aeo|search|rank|keyword|content)/, 'SEO & Content'],
    [/(design|^ui|ux|brand|figma|redesign|minimal|excalidraw|diagram)/, 'Design'],
    [/(xlsx|docx|pptx|pdf|doc-|sheet|slide|make-pdf)/, 'Documents'],
    [/(finance|invest|pricing|runway|cash|tax)/, 'Finance'],
    [/(email|outreach|sales|growth|funnel|lead|hiring|sow)/, 'Sales & Growth'],
    [/(data|analy|sql|dashboard|viz|chart|benchmark)/, 'Data'],
    [/(deploy|ship|devops|land|canary|release|setup-)/, 'Ship & Deploy'],
    [/(review|qa|test|health|investigate|security|cso|careful|guard)/, 'Quality & Safety'],
    [/(meeting|investor|ops|context|weekly|retro|office|plan|spec|caveman)/, 'Ops & Planning'],
  ];
  function skillCategory(x) {
    const n = String((x && x.name) || x || '');
    if (n.includes(':')) return n.split(':')[0].replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    for (const [re, cat] of SKILL_CAT_RULES) if (re.test(n)) return cat;
    return 'Other';
  }
  const SEARCH_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.6"/><line x1="15.6" y1="15.6" x2="20.5" y2="20.5"/></svg>';
  // Mount the picker into ctx.host. ctx = { host, prefix, get:()=>attachedArr, set:(arr)=>void, note }.
  function mountSkillPicker(ctx) {
    const p = ctx.prefix;
    const st = { q: '', cat: 'All', uploadOpen: false };
    const norm = (s) => String(s || '').replace(/^\//, '').trim().toLowerCase();
    const descOf = (name) => { const f = (SKILL_LIB || []).find((x) => x.name === norm(name)); return f ? f.description : ''; };
    function render() {
      const attached = ctx.get();
      const have = new Set(attached.map(norm));
      const lib = SKILL_LIB || [];
      const cats = ['All', ...Array.from(new Set(lib.map(skillCategory))).sort()];
      if (!cats.includes(st.cat)) st.cat = 'All';
      const q = st.q.trim().toLowerCase();
      const avail = lib.filter((x) => !have.has(x.name))
        .filter((x) => st.cat === 'All' || skillCategory(x) === st.cat)
        .filter((x) => !q || x.name.toLowerCase().includes(q) || (x.description || '').toLowerCase().includes(q));
      const chips = attached.length
        ? attached.map((s) => `<button type="button" class="sp-chip" data-skill="${escapeHtml(s)}" title="Remove">/${escapeHtml(norm(s))}<span class="sp-x">×</span></button>`).join('')
        : '<span class="muted">No skills attached yet — search the library below and tap Add.</span>';
      const catChips = cats.length > 2
        ? '<div class="sp-cats">' + cats.map((c) => `<button type="button" class="sp-cat${c === st.cat ? ' on' : ''}" data-cat="${escapeHtml(c)}">${escapeHtml(c)}</button>`).join('') + '</div>'
        : '';
      const rows = avail.length
        ? avail.map((x) => `<div class="sp-row"><div class="sp-row-main"><div class="sp-row-name">/${escapeHtml(x.name)}</div>${x.description ? `<div class="sp-row-desc">${escapeHtml(x.description)}</div>` : ''}</div><button type="button" class="sp-add" data-name="${escapeHtml(x.name)}">＋ Add</button></div>`).join('')
        : `<div class="sp-empty">${q ? ('No skills match “' + escapeHtml(st.q) + '”.') : 'Nothing left to add in this category.'}</div>`;
      ctx.host.innerHTML =
        `<div class="sp-sec"><div class="sp-sec-head">ATTACHED SKILLS<span class="sp-count">${attached.length}</span></div><div class="sp-attached">${chips}</div></div>` +
        '<div class="sp-sec"><div class="sp-sec-head">ADD AN EXISTING SKILL</div>' +
          `<div class="sp-search">${SEARCH_SVG}<input id="${p}-sp-search" type="text" placeholder="Search skills by name or what they do…" spellcheck="false" /></div>` +
          catChips +
          `<div class="sp-list">${rows}</div></div>` +
        `<div class="sp-sec sp-upload${st.uploadOpen ? ' open' : ''}">` +
          `<button type="button" id="${p}-sp-upload-toggle" class="sp-upload-toggle" aria-expanded="${st.uploadOpen}">` +
          '<span class="sp-upload-l"><span class="sp-sec-head sp-sec-head-plain">UPLOAD OR ADD A NEW SKILL</span>' +
          '<span class="sp-upload-hint">Advanced — bring a skill from a GitHub link or a file</span></span>' +
          `<span class="sp-chev">${st.uploadOpen ? '−' : '+'}</span></button>` +
          (st.uploadOpen ? ('<div class="sp-upload-body">' + skillAddRowHTML(p) + '</div>') : '') +
        '</div>';
      const si = document.getElementById(p + '-sp-search');
      if (si) { si.value = st.q; si.oninput = () => { st.q = si.value; render(); requestAnimationFrame(() => { const n = document.getElementById(p + '-sp-search'); if (n) { n.focus(); n.setSelectionRange(n.value.length, n.value.length); } }); }; }
      const tg = document.getElementById(p + '-sp-upload-toggle'); if (tg) tg.onclick = () => { st.uploadOpen = !st.uploadOpen; render(); };
      if (st.uploadOpen) wireSkillAddRow(p, ctx.note, (name) => { const a = ctx.get(); if (!a.includes('/' + name)) { a.push('/' + name); ctx.set(a); } loadSkillLib(true).then(render); });
    }
    ctx.host.onclick = (e) => {
      const cat = e.target.closest('.sp-cat'); if (cat) { st.cat = cat.dataset.cat; render(); return; }
      const add = e.target.closest('.sp-add'); if (add) { const a = ctx.get(); const s = '/' + norm(add.dataset.name); if (!a.includes(s)) { a.push(s); ctx.set(a); } render(); return; }
      const chip = e.target.closest('.sp-chip'); if (chip) { ctx.set(ctx.get().filter((x) => x !== chip.dataset.skill)); render(); return; }
    };
    render();
    return { render };
  }

  /* ---------- shared PERSONALITY field (role editor + quick-edit + create) ----------
   * Free-text "how should they talk?" box + one-tap preset vibes that prefill it. Free text
   * wins; presets are shortcuts. Plain, no jargon. The value is saved to the sidecar and the
   * server injects it into the teammate's generated persona (lib/roles.js). */
  const PERSONALITY_PRESETS = [
    { label: 'Warm & encouraging', text: 'Warm and encouraging — supportive, upbeat, generous with praise.' },
    { label: 'Blunt & direct', text: 'Blunt and direct — say it straight, no hedging, no filler.' },
    { label: 'Witty', text: 'Witty — light and clever, with a dry sense of humor.' },
    { label: 'Formal', text: 'Formal — polished, professional, and measured.' },
    { label: 'Calm & measured', text: 'Calm and measured — steady, unflappable, and thoughtful.' },
  ];
  function personalityFieldHTML(p, current) {
    return '<div class="re-field"><span class="re-label">Personality <span class="muted">— how they talk (optional)</span></span>' +
      `<div class="pv-presets" id="${p}-pv-presets">` +
      PERSONALITY_PRESETS.map((x) => `<button type="button" class="pv-chip" data-text="${escapeHtml(x.text)}">${escapeHtml(x.label)}</button>`).join('') +
      '</div>' +
      `<textarea id="${p}-personality" class="pv-ta" rows="3" spellcheck="false" placeholder="e.g. warm and encouraging, blunt and direct, witty, formal…"></textarea></div>`;
  }
  function wirePersonality(p, current) {
    const ta = document.getElementById(p + '-personality');
    if (ta) ta.value = current || '';
    const presets = document.getElementById(p + '-pv-presets');
    if (presets) presets.onclick = (e) => { const c = e.target.closest('.pv-chip'); if (!c) return; const t = document.getElementById(p + '-personality'); if (t) { t.value = c.dataset.text; t.focus(); } };
  }

  async function openRoleEditor(key, from) {
    const r = ROLES[key]; if (!r) return;
    reKey = key; reSkills = (r.skills || []).slice(); reNote.textContent = '';
    reFrom = from || 'roster';
    reTitle.textContent = (r.icon ? r.icon + ' ' : '') + r.role;
    // Editable friendly NAME sits at the top; the role/descriptor stays shown in the title.
    reBody.innerHTML =
      '<label class="re-field"><span class="re-label">Name <span class="muted">— what you call this teammate</span></span>' +
      '<input id="re-name" type="text" spellcheck="false" maxlength="40" placeholder="e.g. Ravi" /></label>' +
      '<label class="re-field"><span class="re-label">What this teammate does & how they work</span>' +
      `<textarea id="re-instruction" rows="10" spellcheck="false"></textarea></label>` +
      personalityFieldHTML('re', r.personality) +
      '<div class="re-field"><span class="re-label">Skills</span><div id="re-skillpicker" class="sp"></div></div>';
    document.getElementById('re-name').value = r.name || '';
    document.getElementById('re-instruction').value = r.instruction || '';
    wirePersonality('re', r.personality);
    // Delete control: a custom (user-authored) teammate can be removed; a built-in one can be
    // hidden (tombstone). Label + confirm copy differ so the founder knows which they're doing.
    const delBtn = document.getElementById('role-edit-delete');
    if (delBtn) {
      const isCustom = !!r.custom;
      delBtn.textContent = isCustom ? 'Remove teammate' : 'Hide teammate';
      delBtn.classList.remove('hidden');
      delBtn.dataset.custom = isCustom ? '1' : '';
    }
    reOverlay.classList.remove('hidden');
    await loadSkillLib();
    mountSkillPicker({ host: document.getElementById('re-skillpicker'), prefix: 're', note: reNote, get: () => reSkills, set: (a) => { reSkills = a; } });
  }
  // Shared "add a NEW skill" row (GitHub repo link, local folder path, or .zip/.skill upload).
  // Used by the role editor (prefix 're') and the create-a-role overlay (prefix 'rn').
  function skillAddRowHTML(p) {
    return '<div class="re-field"><span class="re-label">Add a NEW skill <span class="muted">— paste a GitHub repo link, or a skill folder path</span></span>' +
      `<div class="re-add-row"><input id="${p}-skill-src" type="text" spellcheck="false" placeholder="https://github.com/owner/repo  or  /path/to/skill-folder" />` +
      `<button id="${p}-skill-add" class="btn-ghost" type="button">Add skill</button></div>` +
      `<div class="re-add-sub"><input id="${p}-skill-file" type="file" accept=".zip,.skill,.md,.markdown,.txt" hidden />` +
      `<button id="${p}-skill-file-btn" class="btn-ghost" type="button">Upload a .zip / .skill file</button>` +
      '<span class="muted"> A link is pinned to a snapshot on your device. Nothing runs until you add it.</span></div></div>';
  }
  function fileToB64(file) { return new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',').pop()); fr.onerror = () => rej(new Error('Could not read that file.')); fr.readAsDataURL(file); }); }
  // POST to /api/skills/add, handle the vet warn→confirm for yellow/red, then onAdded(name).
  async function addSkillViaVet(payload, noteEl, onAdded) {
    noteEl.textContent = 'Checking the skill…';
    try {
      let r = await api('/api/skills/add', payload);
      if (r && r.needsConfirm) {
        const head = r.tier === 'red' ? '⚠️  Caution — only add if you fully trust the source\n\n' : 'Heads up — only add skills you trust\n\n';
        const ok = window.confirm(head + (r.summary || ('This skill can: ' + (r.capabilities || []).join('; '))) + '\n\nAdd "' + r.name + '" anyway?');
        if (!ok) { noteEl.textContent = 'Cancelled — not added.'; return null; }
        r = await api('/api/skills/add', { token: r.token, confirm: true });
      }
      if (r && r.ok && r.name) {
        if (!INSTALLED_SKILLS.includes(r.name)) INSTALLED_SKILLS.push(r.name);
        noteEl.textContent = 'Added /' + r.name + (r.tier && r.tier !== 'green' ? ' (' + r.tier + ')' : '') + ' ✓';
        if (onAdded) onAdded(r.name);
        return r.name;
      }
      noteEl.textContent = (r && r.error) || 'Could not add that skill.'; return null;
    } catch (err) { noteEl.textContent = (err && err.message) || 'Could not add that skill.'; return null; }
  }
  // Wire a skillAddRowHTML block (by prefix) to addSkillViaVet; onAdded gets the new skill name.
  function wireSkillAddRow(p, noteEl, onAdded) {
    const srcEl = () => document.getElementById(p + '-skill-src');
    const fileEl = () => document.getElementById(p + '-skill-file');
    const go = async () => {
      const v = (srcEl().value || '').trim(); if (!v) return;
      const payload = /^https?:\/\//i.test(v) ? { url: v } : { path: v };
      const name = await addSkillViaVet(payload, noteEl, onAdded);
      if (name) srcEl().value = '';
    };
    const addBtn = document.getElementById(p + '-skill-add'); if (addBtn) addBtn.onclick = go;
    const se = srcEl(); if (se) se.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } };
    const fb = document.getElementById(p + '-skill-file-btn'); if (fb) fb.onclick = () => fileEl() && fileEl().click();
    const fe = fileEl(); if (fe) fe.onchange = async () => {
      const f = fe.files && fe.files[0]; if (!f) return;
      try { const dataB64 = await fileToB64(f); await addSkillViaVet({ filename: f.name, dataB64 }, noteEl, onAdded); } catch (err) { noteEl.textContent = (err && err.message) || 'Could not read that file.'; }
      fe.value = '';
    };
  }
  async function saveRole() {
    const instruction = document.getElementById('re-instruction').value;
    const name = (document.getElementById('re-name').value || '').trim();
    const personality = (document.getElementById('re-personality').value || '').trim();
    reNote.textContent = 'Saving…';
    try {
      const r = await api('/api/roles/save', { key: reKey, name, personality, instruction, skills: reSkills });
      if (r && r.ok) { reOverlay.classList.add('hidden'); await refreshAfterRoleChange(); }
      else reNote.textContent = (r && r.error) || 'Could not save.';
    } catch (err) { reNote.textContent = (err && err.message) || 'Could not save.'; }
  }
  async function resetRole() {
    reNote.textContent = 'Resetting…';
    try {
      const r = await api('/api/roles/reset', { key: reKey });
      if (r && r.ok) { reOverlay.classList.add('hidden'); await refreshAfterRoleChange(); }
      else reNote.textContent = (r && r.error) || 'Could not reset.';
    } catch (err) { reNote.textContent = (err && err.message) || 'Could not reset.'; }
  }
  // After a save/reset, re-render whichever surface launched the editor so the new
  // skills show immediately. Clear ROLES first so ensureRoles refetches fresh data.
  async function refreshAfterRoleChange() {
    ROLES = {};
    if (reFrom === 'kyt') await openKyt();
    else await openRoster(true);
  }
  async function deleteRole() {
    const delBtn = document.getElementById('role-edit-delete');
    const isCustom = !!(delBtn && delBtn.dataset.custom);
    const msg = isCustom
      ? 'Remove this teammate for good? Their role is deleted from your office.'
      : 'Hide this built-in teammate? You can bring them back later with Reset to default.';
    if (!window.confirm(msg)) return;
    reNote.textContent = isCustom ? 'Removing…' : 'Hiding…';
    try {
      const r = await api('/api/roles/delete', { key: reKey });
      if (r && r.ok) { reOverlay.classList.add('hidden'); await refreshAfterRoleChange(); }
      else reNote.textContent = (r && r.error) || 'Could not remove.';
    } catch (err) { reNote.textContent = (err && err.message) || 'Could not remove.'; }
  }
  if (reOverlay) {
    document.getElementById('role-edit-save').onclick = saveRole;
    document.getElementById('role-edit-reset').onclick = resetRole;
    const reDel = document.getElementById('role-edit-delete');
    if (reDel) reDel.onclick = deleteRole;
    document.getElementById('role-edit-close').onclick = () => reOverlay.classList.add('hidden');
    reOverlay.addEventListener('click', (e) => { if (e.target === reOverlay) reOverlay.classList.add('hidden'); });
  }

  /* ---------- Create a role (authoring builder, spec §3) ----------
   * Name + title + one-line intent → "Draft instructions for me" (LLM fills the box,
   * fully editable) → pick skills to attach → Add. Writes to the user sidecar via
   * /api/roles/add, regenerates, and the teammate shows up in the office with no restart.
   * Plain + non-technical; reuses the same skill-chip pattern as the role editor. */
  const rnOverlay = document.getElementById('role-new-overlay');
  const rnBody = document.getElementById('role-new-body');
  const rnNote = document.getElementById('role-new-note');
  let rnSkills = [];
  // A small friendly-name pool so a new teammate gets a sensible SUGGESTED name to accept or change.
  const RN_SUGGEST = ['Quinn', 'Remy', 'Sage', 'Theo', 'Nova', 'Milo', 'June', 'Zoe', 'Kai', 'Ivy', 'Leo', 'Mira', 'Finn', 'Tessa', 'Hugo', 'Nora', 'Wren', 'Ezra'];
  async function openRoleCreator() {
    await ensureRoles();
    rnSkills = []; rnNote.textContent = '';
    const suggested = RN_SUGGEST[Math.floor(Math.random() * RN_SUGGEST.length)];
    rnBody.innerHTML =
      '<label class="re-field"><span class="re-label">Name <span class="muted">— what you\'ll call them (change if you like)</span></span>' +
      `<input id="rn-name" type="text" spellcheck="false" maxlength="40" value="${suggested}" /></label>` +
      '<label class="re-field"><span class="re-label">Title <span class="muted">— e.g. "Growth Hacker"</span></span>' +
      '<input id="rn-title" type="text" spellcheck="false" placeholder="Growth Hacker" /></label>' +
      '<label class="re-field"><span class="re-label">In one line, what should they do?</span>' +
      '<input id="rn-intent" type="text" spellcheck="false" placeholder="Find and test new growth channels and write outreach that converts." /></label>' +
      '<div class="re-field"><span class="re-label">What this teammate does & how they work</span>' +
      '<div class="rn-draft-row"><button id="rn-draft" class="btn-ghost" type="button">✨ Draft instructions for me</button>' +
      '<span id="rn-draft-note" class="muted"></span></div>' +
      '<textarea id="rn-instruction" rows="10" spellcheck="false" placeholder="Write the teammate&#39;s instructions, or let the office draft them from the line above."></textarea></div>' +
      personalityFieldHTML('rn', '') +
      '<div class="re-field"><span class="re-label">Skills</span><div id="rn-skillpicker" class="sp"></div></div>';
    wirePersonality('rn', '');
    rnOverlay.classList.remove('hidden');
    await loadSkillLib();
    mountSkillPicker({ host: document.getElementById('rn-skillpicker'), prefix: 'rn', note: rnNote, get: () => rnSkills, set: (a) => { rnSkills = a; } });
  }
  async function rnDraft() {
    const title = (document.getElementById('rn-title').value || '').trim();
    const intent = (document.getElementById('rn-intent').value || '').trim();
    const note = document.getElementById('rn-draft-note');
    if (!title) { note.textContent = 'Add a title first.'; return; }
    note.textContent = 'Drafting…';
    try {
      const r = await api('/api/roles/draft', { title, name: title, intent });
      if (r && r.ok && r.instruction) { document.getElementById('rn-instruction').value = r.instruction; note.textContent = 'Drafted — edit it however you like.'; }
      else note.textContent = (r && r.error) || 'Could not draft — write it yourself.';
    } catch (err) { note.textContent = (err && err.message) || 'Could not draft — write it yourself.'; }
  }
  async function rnSave() {
    const role = (document.getElementById('rn-title').value || '').trim();
    const name = (document.getElementById('rn-name').value || '').trim();
    const personality = (document.getElementById('rn-personality').value || '').trim();
    const instruction = (document.getElementById('rn-instruction').value || '').trim();
    const blurb = (document.getElementById('rn-intent').value || '').trim();
    if (!role) { rnNote.textContent = 'Give the teammate a title.'; return; }
    rnNote.textContent = 'Adding…';
    try {
      const r = await api('/api/roles/add', { name, role, blurb, instruction, personality, skills: rnSkills });
      if (r && r.ok) { rnOverlay.classList.add('hidden'); ROLES = {}; await openKyt(); }
      else rnNote.textContent = (r && r.error) || 'Could not add that teammate.';
    } catch (err) { rnNote.textContent = (err && err.message) || 'Could not add that teammate.'; }
  }
  if (rnOverlay) {
    rnBody.addEventListener('click', (e) => { if (e.target.closest('#rn-draft')) rnDraft(); });
    document.getElementById('role-new-save').onclick = rnSave;
    document.getElementById('role-new-cancel').onclick = () => rnOverlay.classList.add('hidden');
    document.getElementById('role-new-close').onclick = () => rnOverlay.classList.add('hidden');
    rnOverlay.addEventListener('click', (e) => { if (e.target === rnOverlay) rnOverlay.classList.add('hidden'); });
  }
  // NOTE: the single "Create a role" CTA is #kyt-create-inline, rendered at the top of the
  // Team grid (openKyt) and wired via the kytGrid click delegation. The old header button was
  // removed to collapse the two CTAs into one.

  /* ---------- Quick edit a teammate from their card (rename + personality) ----------
   * The fast path the founder reaches for: a ✎ on the Team card opens a small popover with
   * the Name + Personality. Same persistence as the full editor (/api/roles/save → sidecar,
   * user-wins, survives updates, honored everywhere via the persona resolver). */
  const mqOverlay = document.getElementById('member-quick-overlay');
  const mqBody = document.getElementById('mq-body');
  const mqNote = document.getElementById('mq-note');
  let mqKey = null;
  function openMemberQuick(key) {
    const r = ROLES[key]; if (!r) return;
    mqKey = key; mqNote.textContent = '';
    document.getElementById('mq-title').textContent = 'Edit ' + (r.name || r.role);
    mqBody.innerHTML =
      '<label class="re-field"><span class="re-label">Name <span class="muted">— ' + escapeHtml(r.role) + '</span></span>' +
      '<input id="mq-name" type="text" maxlength="40" spellcheck="false" placeholder="e.g. Finn" /></label>' +
      personalityFieldHTML('mq', r.personality);
    document.getElementById('mq-name').value = r.name || '';
    wirePersonality('mq', r.personality);
    mqOverlay.classList.remove('hidden');
  }
  async function mqSave() {
    const name = (document.getElementById('mq-name').value || '').trim();
    const personality = (document.getElementById('mq-personality').value || '').trim();
    mqNote.textContent = 'Saving…';
    try {
      const r = await api('/api/roles/save', { key: mqKey, name, personality });
      if (r && r.ok) { mqOverlay.classList.add('hidden'); ROLES = {}; await openKyt(); }
      else mqNote.textContent = (r && r.error) || 'Could not save.';
    } catch (e) { mqNote.textContent = (e && e.message) || 'Could not save.'; }
  }
  if (mqOverlay) {
    document.getElementById('mq-save').onclick = mqSave;
    document.getElementById('mq-cancel').onclick = () => mqOverlay.classList.add('hidden');
    document.getElementById('mq-close').onclick = () => mqOverlay.classList.add('hidden');
    mqOverlay.addEventListener('click', (e) => { if (e.target === mqOverlay) mqOverlay.classList.add('hidden'); });
  }

  document.getElementById('roster-close').onclick = () => rosterOverlay.classList.add('hidden');
  rosterOverlay.addEventListener('click', (e) => { if (e.target === rosterOverlay) rosterOverlay.classList.add('hidden'); });

  /* ---------- Know your team (founder-facing, people-first roster) ----------
   * The bold promise + plain-English "knows how to" copy is the SHIPPED wording from
   * know-your-team.html / the Founder-and-Team spec — reused verbatim, never invented.
   * We render only roles the office actually has (gated by /api/roles) so no card ever
   * claims a teammate that isn't wired. */
  const KYT_CATS = [
    ['Direction & planning', ['founder', 'chief-of-staff', 'product-strategist', 'gtm-strategist']],
    ['Build & ship', ['engineer', 'designer', 'devops', 'ops-lead']],
    ['Grow & sell', ['marketing-lead', 'copywriter', 'growth-lead', 'support-lead', 'seo-specialist', 'aeo-specialist']],
    ['Money, trust & quality', ['finance-lead', 'security-compliance-lead', 'reviewer', 'delivery-lead']],
    ['Research', ['analyst', 'content-researcher']],
  ];
  const KYT_TEAM = {
    'founder': { ic: '🧭', name: 'Founder / CEO', promise: 'You stay pointed at the one thing that grows the business — everything else gets handled.', knows: ['Weekly focus reviews', 'Founder office-hours', 'Honest gut-check on ideas', 'CEO-style plan reviews'] },
    'chief-of-staff': { ic: '🗂️', name: 'Chief of Staff', promise: 'Say what you want in a sentence; get it done without chasing anyone.', knows: ['Turns asks into plans', 'Runs meetings end-to-end', 'Hiring kits', 'Juggles multiple projects at once'] },
    'product-strategist': { ic: '🔍', name: 'Product Strategist', promise: 'Never waste a month building something nobody wants.', knows: ['Buyer & seller teardown', 'Pressure-tests ideas', 'Structured brainstorming'] },
    'gtm-strategist': { ic: '🎯', name: 'GTM Strategist', promise: 'Know exactly who to sell to, what to charge, and when to launch.', knows: ['Ideal-customer profile', 'Pricing & packaging', 'Launch sequencing', 'Honest-take strategy reviews'] },
    'engineer': { ic: '💻', name: 'Engineer / Builder', promise: 'Get a real product, site, or app built — no code, no dev shop, no waiting.', knows: ['Builds from a plan', 'Ships working software', 'Finds & fixes root causes', 'Connects new tools & apps'] },
    'designer': { ic: '🎨', name: 'Designer', promise: 'Look like a funded company from day one.', knows: ['Design taste (anti-AI-look)', 'Brand guidelines', 'Design reviews', 'Polished decks'] },
    'marketing-lead': { ic: '📣', name: 'Marketing Lead', promise: 'Reach the right people with a message that actually lands.', knows: ['Channel & messaging', 'Competitor research', 'Honest-take positioning', 'Instagram content planning', 'Captions, carousels & hooks', 'Hashtags & profile growth'] },
    'copywriter': { ic: '✍️', name: 'Copywriter', promise: 'Every word your company says sounds sharp, human, and on-brand.', knows: ['Website & doc copy', 'Emails in your voice', 'Polished PDFs & Word docs', 'Design-aware formatting'] },
    'growth-lead': { ic: '📈', name: 'Sales & Growth', promise: 'Turn strangers into a steady stream of paying customers.', knows: ['Lead sourcing', 'Outreach email drafts', 'Funnel testing & fixes', 'Performance benchmarking'] },
    'support-lead': { ic: '💬', name: 'Customer Success', promise: 'Keep the customers you win happy enough to stay and refer.', knows: ['Onboarding docs', 'Investigates customer issues', 'Reply & follow-up emails', 'Retention outreach'] },
    'finance-lead': { ic: '💰', name: 'Finance & Fundraising', promise: 'Know your numbers cold and tell a story investors fund.', knows: ['Pricing & unit economics', 'Runway models (Excel)', 'Investor updates & decks', 'Honest-take financial reviews'] },
    'ops-lead': { ic: '⚙️', name: 'Operations', promise: "Run a company that doesn't fall apart when you look away.", knows: ['Processes & SOPs', 'Builds custom automations', 'Safety checks on risky actions', 'Meeting & hiring kits'] },
    'devops': { ic: '🚀', name: 'DevOps', promise: 'Your product goes live and stays live — no 2 a.m. fire drills.', knows: ['One-click deploys', 'Domains & environments', 'Safe rollbacks', 'Full test-to-live pipeline'] },
    'security-compliance-lead': { ic: '🛡️', name: 'Security & Compliance', promise: 'Pass the security review and close the enterprise deal.', knows: ['SOC 2 readiness', 'Security questionnaires', 'DPAs & vendor risk', 'Security issue investigations'] },
    'analyst': { ic: '🧠', name: 'Research Analyst', promise: 'Get a straight, evidence-backed answer to any question you have.', knows: ['Deep investigation', 'Web research', 'Data into spreadsheets', 'Clear charts & diagrams'] },
    'reviewer': { ic: '🔎', name: 'Quality Reviewer', promise: 'Nothing reaches a customer or investor with your name on a mistake.', knows: ['Final quality check', 'Product QA', "Verifies before 'done'"] },
    'content-researcher': { ic: '📚', name: 'Content Researcher', promise: 'Publish with confidence — every fact and figure checks out.', knows: ['Gathers every source', 'Fact & stat checking', 'Angles for the story'] },
    'seo-specialist': { ic: '📊', name: 'SEO Specialist', promise: 'Get found on Google by people already searching for you.', knows: ['Keywords', 'On-page & technical SEO', 'Search research', 'SEO visuals & diagrams'] },
    'aeo-specialist': { ic: '🤖', name: 'AEO Specialist', promise: 'Be the answer ChatGPT and Perplexity give when someone asks.', knows: ['Answer-engine optimization', 'Citable content', 'AI-overview research'] },
    'delivery-lead': { ic: '🚀', name: 'Delivery Lead', promise: 'Take signed customers from "yes" to live and paying — fast.', knows: ['Statements of work', 'Onboarding & implementation', 'Go-live plans', 'Excel trackers & timelines'] },
  };
  const kytOverlay = document.getElementById('kyt-overlay');
  const kytGrid = document.getElementById('kyt-grid');
  async function openKyt() {
    await ensureRoles();
    // Top action row — "Create a role" lives in the body because the team page is a VIEW
    // (its modal head is hidden by .view-host .modal-head { display:none }).
    let html = '<div class="kyt-actions"><button id="kyt-create-inline" class="btn-primary" type="button">+ Create a role</button>' +
      '<span class="muted">Add your own teammate — name them, draft their instructions, pick their skills.</span></div>';
    for (const [label, keys] of KYT_CATS) {
      const cards = keys.filter((k) => KYT_TEAM[k] && ROLES[k]).map((k) => {
        const t = KYT_TEAM[k];
        const chips = t.knows.map((x) => `<span class="kyt-skill">${escapeHtml(x)}</span>`).join('');
        // PRIMARY display = the teammate's friendly first name (ROLES[k].name, shipped default or
        // a user rename). The role title (t.name) stays as the descriptor beneath. Avatar initials
        // now come from the friendly name so the person reads as a person.
        const person = (ROLES[k] && ROLES[k].name) || t.name;
        const ini = person.replace(/[^A-Za-z ]/g, ' ').trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || 'XX';
        const head = `<span class="fo-face" style="width:38px;height:38px">${pebbleSVG(CAT_COLOR[(ROLES[k] && ROLES[k].cat) || 'lead'] || CAT_COLOR.lead, null, ini)}</span>`;
        const onFloor = ((lastOfficeData && lastOfficeData.cubicles) || [])
          .some((c) => (c.people || []).some((pp) => (pp.subagentType === k) || (pp.role === t.name)));
        return `<div class="kyt-card" data-key="${escapeHtml(k)}">` +
          `<div class="kyt-card-head">${head}<div class="kyt-card-id">` +
          `<span class="kyt-person">${escapeHtml(person)}</span>` +
          `<span class="kyt-role">${escapeHtml(t.name)}</span>` +
          `<span class="kyt-status">${onFloor ? 'ON THE FLOOR' : 'AVAILABLE'}</span></div>` +
          `<button class="kyt-rename" type="button" data-key="${escapeHtml(k)}" title="Edit name & personality" aria-label="Edit name and personality">✎</button></div>` +
          `<p class="kyt-promise">${escapeHtml(t.promise)}</p>` +
          `<div class="kyt-knows"><span class="kyt-knows-label">KNOWS HOW TO</span><div class="kyt-skills">${chips}</div></div>` +
          `<button class="kyt-manage-skills" type="button" data-key="${escapeHtml(k)}">` +
          `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11.2 2.8l2 2-7.4 7.4-2.6.6.6-2.6 7.4-7.4Z"/></svg>` +
          `Manage skills<span class="kyt-skill-count">${(ROLES[k].skills || []).length}</span></button>` +
          `<button class="kyt-edit kyt-edit-skills hidden" type="button" data-key="${escapeHtml(k)}">` +
          `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11.2 2.8l2 2-7.4 7.4-2.6.6.6-2.6 7.4-7.4Z"/></svg>Edit skills</button></div>`;
      }).join('');
      if (cards) html += `<section class="kyt-group"><div class="sec-head"><span class="sec-label">${escapeHtml(label.toUpperCase())}</span><div class="sec-rule"></div></div>` +
        `<div class="kyt-cards">${cards}</div></section>`;
    }
    // Roles YOU authored (custom:true, not one of the built-in 20) — rendered from their own
    // sidecar persona so a just-created teammate shows up immediately, with Customize to edit/remove.
    const customKeys = Object.keys(ROLES).filter((k) => ROLES[k] && ROLES[k].custom && !KYT_TEAM[k]);
    if (customKeys.length) {
      const cards = customKeys.map((k) => {
        const r = ROLES[k];
        const person = r.name || r.role;
        const roleLine = (r.icon ? r.icon + ' ' : '') + r.role;
        const ini = String(person || k).replace(/[^A-Za-z ]/g, ' ').trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || 'XX';
        const head = `<span class="fo-face" style="width:38px;height:38px">${pebbleSVG(CAT_COLOR[r.cat] || CAT_COLOR.engineering || CAT_COLOR.lead, null, ini)}</span>`;
        const chips = (r.skills || []).map((s) => `<span class="kyt-skill">${escapeHtml(s)}</span>`).join('') || '<span class="muted">No skills attached yet.</span>';
        return `<div class="kyt-card" data-key="${escapeHtml(k)}">` +
          `<div class="kyt-card-head">${head}<div class="kyt-card-id">` +
          `<span class="kyt-person">${escapeHtml(person)}</span>` +
          `<span class="kyt-role">${escapeHtml(roleLine)}</span>` +
          `<span class="kyt-status">YOUR ROLE</span></div>` +
          `<button class="kyt-rename" type="button" data-key="${escapeHtml(k)}" title="Edit name & personality" aria-label="Edit name and personality">✎</button></div>` +
          `<p class="kyt-promise">${escapeHtml(r.blurb || '')}</p>` +
          `<div class="kyt-knows"><span class="kyt-knows-label">SKILLS</span><div class="kyt-skills">${chips}</div></div>` +
          `<button class="kyt-edit kyt-edit-skills" type="button" data-key="${escapeHtml(k)}">` +
          `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11.2 2.8l2 2-7.4 7.4-2.6.6.6-2.6 7.4-7.4Z"/></svg>Customize</button></div>`;
      }).join('');
      html += `<section class="kyt-group"><div class="sec-head"><span class="sec-label">ROLES YOU CREATED</span><div class="sec-rule"></div></div>` +
        `<div class="kyt-cards">${cards}</div></section>`;
    }
    kytGrid.innerHTML = html;
    showView('team');
  }
  // "Edit skills" on a teammate's card opens the same customize editor, scoped to that
  // teammate — the founder-facing replacement for the old Setup ▸ "Your team" entry.
  kytGrid.addEventListener('click', (e) => {
    if (e.target.closest('#kyt-create-inline')) { openRoleCreator(); return; }
    const rn = e.target.closest('.kyt-rename'); if (rn) { openMemberQuick(rn.dataset.key); return; }
    const mng = e.target.closest('.kyt-manage-skills');
    if (mng) { openSkm(mng.dataset.key); return; }
    const btn = e.target.closest('.kyt-edit-skills'); if (!btn) return;
    openRoleEditor(btn.dataset.key, 'kyt');
  });
  const kytBtn = document.getElementById('kyt-btn');
  if (kytBtn) kytBtn.onclick = openKyt;
  document.getElementById('kyt-close').onclick = () => showView('floor');

  /* ---------- "What Antria knows about you" (learned, on-device memory) ----------
   * User-visible, editable preference store. Rows grouped by category; each row is
   * inline-editable with a confidence bar, evidence count, pin and delete. Reads
   * /api/learning; edits via PATCH; deletes (permanent blocklist) via DELETE. */
  const learnOverlay = document.getElementById('learn-overlay');
  // Single source of truth for the feature's user-facing name (was "Memory"). Change
  // these three strings here and the nav label, page header + shell head all follow.
  const WORKING_STYLE = { label: 'Working Style', sub: 'How your team works with you', item: 'trait' };
  const LEARN_CATS = { tone: 'Tone', format: 'Format', process: 'Process', tools: 'Tools', domain: 'Domain' };
  function learnFetch(path, opts) { return fetch(path, Object.assign({ headers: { 'content-type': 'application/json', 'x-fleetview': '1' } }, opts || {})).then((r) => r.json()); }
  // Apply the rename constant to the static DOM once (nav item, page header, subtitle).
  (function applyWorkingStyleLabels() {
    const set = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
    set('learn-nav-label', WORKING_STYLE.label); set('learn-title', WORKING_STYLE.label); set('learn-sub', WORKING_STYLE.sub);
  })();
  async function openLearn() {
    showView('workingStyle');   // dedicated full-page view, mounted in #view-host
    await renderLearn();
  }
  function closeLearn() { showView('activity'); }
  async function renderLearn() {
    const body = document.getElementById('learn-body');
    let data; try { data = await learnFetch('/api/learning'); } catch { body.innerHTML = '<div class="learn-empty">Couldn’t load your working style.</div>'; return; }
    const recs = (data.records || []);
    const active = recs.filter((r) => r.status === 'active');
    const fading = recs.filter((r) => r.status === 'decayed');
    if (!active.length && !fading.length) { body.innerHTML = '<div class="learn-empty">No traits yet — add one above in plain words, or Antria learns them as you revise its work.</div>'; return; }
    const byCat = {}; for (const r of active) (byCat[r.cat] = byCat[r.cat] || []).push(r);
    let html = '';
    for (const cat of Object.keys(LEARN_CATS)) {
      const list = byCat[cat]; if (!list || !list.length) continue;
      html += '<section class="learn-group"><div class="sec-head"><span class="sec-label">' + LEARN_CATS[cat] + '</span><div class="sec-rule"></div></div>';
      for (const r of list) html += learnRow(r);
      html += '</section>';
    }
    if (fading.length) {
      html += '<details class="learn-fading"><summary>Fading out (' + fading.length + ')</summary>';
      for (const r of fading) html += learnRow(r, true);
      html += '</details>';
    }
    body.innerHTML = html;
  }
  function learnRow(r, faded) {
    const conf = Math.round((r.conf || 0) * 100);
    const seen = (r.ev || 1);
    return '<div class="learn-row' + (faded ? ' faded' : '') + '" data-id="' + escapeHtml(r.id) + '">' +
      '<div class="learn-main">' +
      '<div class="learn-stmt" contenteditable="' + (faded ? 'false' : 'true') + '" spellcheck="false">' + escapeHtml(r.stmt) + '</div>' +
      '<div class="learn-meta"><span class="learn-chip">' + escapeHtml(LEARN_CATS[r.cat] || r.cat) + '</span>' +
      '<span class="learn-seen">seen ' + seen + '×</span>' +
      (r.pinned ? '<span class="learn-pin-badge">pinned</span>' : '') +
      '<span class="learn-bar"><i style="width:' + conf + '%"></i></span></div></div>' +
      '<div class="learn-actions">' +
      (faded ? '<button class="learn-btn-act" data-act="pin" title="Keep this">Restore</button>' :
        '<button class="learn-btn-act" data-act="save" title="Save edit">Save</button>' +
        '<button class="learn-btn-act" data-act="pin" title="' + (r.pinned ? 'Unpin' : 'Pin — never forget') + '">' + (r.pinned ? 'Unpin' : 'Pin') + '</button>') +
      '<button class="learn-btn-act danger" data-act="del" title="Delete forever — never relearned">Delete</button>' +
      '</div></div>';
  }
  if (learnOverlay) {
    document.getElementById('learn-close').onclick = closeLearn;
    learnOverlay.addEventListener('click', (e) => { if (e.target === learnOverlay) closeLearn(); });
    document.getElementById('learn-body').addEventListener('click', async (e) => {
      const btn = e.target.closest('.learn-btn-act'); if (!btn) return;
      const row = btn.closest('.learn-row'); const id = row && row.dataset.id; if (!id) return;
      const act = btn.dataset.act;
      btn.disabled = true;
      try {
        if (act === 'save') { const stmt = row.querySelector('.learn-stmt').textContent.trim(); if (stmt) await learnFetch('/api/learning/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ stmt }) }); }
        else if (act === 'pin') { const pinning = btn.textContent !== 'Unpin'; await learnFetch('/api/learning/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ pinned: pinning }) }); }
        else if (act === 'del') { if (!confirm('Delete this? Antria will never relearn it.')) { btn.disabled = false; return; } await learnFetch('/api/learning/' + encodeURIComponent(id), { method: 'DELETE' }); }
        await renderLearn();
      } catch { btn.disabled = false; }
    });
  }
  const learnBtn = document.getElementById('learn-btn');
  if (learnBtn) learnBtn.onclick = openLearn;

  // ---- Add a trait from plain text (Working Style page). Free text → Haiku → structured
  // trait record(s) via /api/learning/traits, then re-render the list. ----
  (function wireLearnAdd() {
    const form = document.getElementById('learn-add');
    const input = document.getElementById('learn-add-input');
    const statusEl = document.getElementById('learn-add-status');
    const btn = document.getElementById('learn-add-btn');
    if (!form || !input) return;
    const setStatus = (t, cls) => { if (statusEl) { statusEl.textContent = t || ''; statusEl.className = 'learn-add-status' + (cls ? ' ' + cls : ''); } };
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = (input.value || '').trim();
      if (!text) { setStatus('Type a preference first.', 'warn'); return; }
      btn.disabled = true; input.disabled = true; setStatus('Adding…');
      try {
        const r = await learnFetch('/api/learning/traits', { method: 'POST', body: JSON.stringify({ text }) });
        const made = (r && r.records) || [];
        if (made.length) {
          input.value = '';
          const added = 'Added ' + made.length + ' ' + WORKING_STYLE.item + (made.length > 1 ? 's' : '') + '.';
          // Surface the fallback note (e.g. model unreachable → saved as-is) alongside the win.
          setStatus(r.note ? added + ' ' + r.note : added, 'ok');
          await renderLearn();
        } else setStatus((r && r.note) || 'Couldn’t turn that into a trait — try rephrasing.', 'warn');
      } catch { setStatus('Something went wrong — try again.', 'warn'); }
      btn.disabled = false; input.disabled = false; input.focus();
    });
  })();

  /* ---------- Skills manager (per-role) ----------
   * Elegant, founder-facing skills manager opened from a Team card. Three jobs on one
   * screen: (1) the skills THIS role has (name + description + remove), (2) add from the
   * whole library with search, plus "bring your own" (upload a .skill/.md or paste text),
   * and (3) customize any skill's actual SKILL.md. Persists role skills via /api/roles/save
   * and library edits via /api/skills/{install,save}. Back-compat: reuses ROLES/INSTALLED
   * caches and never touches the legacy role editor. */
  const skmOverlay = document.getElementById('skm-overlay');
  let skmKey = null;        // role key being managed
  let skmSkills = [];       // this role's skills as stored (strings, usually '/name')
  let skmLibrary = [];      // [{name, description}] whole installed library
  let skmQuery = '';
  let skmByoOpen = false;   // "Bring your own" panel collapsed by default
  const skmNorm = (s) => String(s || '').replace(/^\//, '').trim().toLowerCase();
  function skmDesc(name) { const f = skmLibrary.find((x) => x.name === skmNorm(name)); return f ? f.description : ''; }
  async function openSkm(key) {
    await ensureRoles();
    const r = ROLES[key]; if (!r) return;
    skmKey = key; skmSkills = (r.skills || []).slice(); skmQuery = ''; skmByoOpen = false;
    const t = (typeof KYT_TEAM !== 'undefined' && KYT_TEAM[key]) || null;
    document.getElementById('skm-title').textContent = 'Skills — ' + (t ? t.name : r.role);
    document.getElementById('skm-kicker').textContent = (r.icon ? r.icon + '  ' : '') + 'Manage this teammate’s skills';
    skmNote('');
    await refreshSkmLibrary();
    showSkmManage();
    showView('skills');   // full-page view (mounted in #view-host), not a modal overlay
  }
  // Back to the Team page — re-render the grid so skill counts reflect any changes.
  function closeSkm() { try { openKyt(); } catch (e) { showView('team'); } }
  function skmNote(msg, kind) {
    const el = document.getElementById('skm-note'); if (!el) return;
    el.textContent = msg || ''; el.className = 'mcp-note' + (kind ? ' skm-note-' + kind : '');
  }
  async function refreshSkmLibrary() {
    try { const r = await (await fetch('/api/skills', { cache: 'no-store' })).json(); skmLibrary = (r && r.skills) || []; }
    catch { skmLibrary = INSTALLED_SKILLS.map((n) => ({ name: n, description: '' })); }
  }
  // ----- screen: MANAGE (added list + add-from-library + bring-your-own) -----
  function showSkmManage() {
    document.getElementById('skm-edit').classList.add('hidden');
    const mng = document.getElementById('skm-manage'); mng.classList.remove('hidden');
    document.getElementById('skm-back').classList.add('hidden');
    document.getElementById('skm-foot-actions').innerHTML =
      '<button id="skm-done" class="btn-primary" type="button">Done</button>';
    document.getElementById('skm-done').onclick = closeSkm;
    renderSkmManage();
  }
  function renderSkmManage() {
    const mng = document.getElementById('skm-manage');
    // (a) skills this role HAS
    const added = skmSkills.length ? skmSkills.map((s) => {
      const nm = skmNorm(s); const d = skmDesc(s);
      return '<div class="skm-item" data-name="' + escapeHtml(nm) + '">' +
        '<div class="skm-item-main"><div class="skm-item-name">/' + escapeHtml(nm) + '</div>' +
        (d ? '<div class="skm-item-desc">' + escapeHtml(d) + '</div>' : '') + '</div>' +
        '<div class="skm-item-acts">' +
        '<button class="skm-mini skm-edit-btn" type="button" data-name="' + escapeHtml(nm) + '" title="Customize this skill">Customize</button>' +
        '<button class="skm-mini skm-remove-btn" type="button" data-skill="' + escapeHtml(s) + '" title="Remove from this teammate">Remove</button>' +
        '</div></div>';
    }).join('') : '<div class="skm-empty">No skills added yet — add some from the library below.</div>';
    // (b) library search — everything NOT already on the role, filtered by name+desc
    const have = new Set(skmSkills.map(skmNorm));
    const q = skmQuery.trim().toLowerCase();
    const avail = skmLibrary.filter((x) => !have.has(x.name) &&
      (!q || x.name.toLowerCase().includes(q) || (x.description || '').toLowerCase().includes(q)));
    const libRows = avail.length ? avail.map((x) =>
      '<div class="skm-item" data-name="' + escapeHtml(x.name) + '">' +
      '<div class="skm-item-main"><div class="skm-item-name">/' + escapeHtml(x.name) + '</div>' +
      (x.description ? '<div class="skm-item-desc">' + escapeHtml(x.description) + '</div>' : '') + '</div>' +
      '<div class="skm-item-acts">' +
      '<button class="skm-mini skm-edit-btn" type="button" data-name="' + escapeHtml(x.name) + '">Customize</button>' +
      '<button class="skm-mini skm-add-btn primary" type="button" data-name="' + escapeHtml(x.name) + '">＋ Add</button>' +
      '</div></div>').join('')
      : '<div class="skm-empty">' + (q ? 'No skills match “' + escapeHtml(skmQuery) + '”.' : 'Every library skill is already added.') + '</div>';
    // (c) "Bring your own" — top of panel, collapsed by default, click header to expand
    const byoBody = skmByoOpen ?
      '<div class="skm-byo-stack">' +
      // 1) Upload a file
      '<div class="skm-byo-card"><div class="skm-byo-t">1 · Upload a skill file</div>' +
      '<div class="skm-byo-help">Already have a skill saved on your computer? Pick the file and we install it — the whole package. Accepts a .zip or .skill of a skill folder, or a single .md / .txt.</div>' +
      '<label class="btn-ghost skm-upload-lbl" id="skm-file-lbl">Choose file…<input id="skm-file" type="file" accept=".skill,.zip,.md,.txt,.markdown" hidden /></label></div>' +
      // 2) Paste text
      '<div class="skm-byo-card"><div class="skm-byo-t">2 · Paste a skill</div>' +
      '<div class="skm-byo-help">Copy a skill’s text and paste it below. The name is just a short label so you can find it later — letters, numbers and dashes.</div>' +
      '<input id="skm-paste-name" class="skm-inp" type="text" placeholder="Short name (e.g. my-playbook)" spellcheck="false" />' +
      '<textarea id="skm-paste-body" class="skm-ta" rows="4" spellcheck="false" placeholder="Paste the skill’s markdown or plain text here. No header? We’ll add one for you."></textarea>' +
      '<button id="skm-paste-install" class="btn-ghost skm-byo-go" type="button">Install &amp; add</button></div>' +
      // 3) From a link / URL
      '<div class="skm-byo-card"><div class="skm-byo-t">3 · Add from a link</div>' +
      '<div class="skm-byo-help">Paste a public link and we pull the whole skill: a GitHub folder (…/tree/main/path/to/skill), a GitHub repo, or a direct link to a SKILL.md or .zip.</div>' +
      '<input id="skm-url" class="skm-inp" type="url" placeholder="https://github.com/owner/repo/tree/main/path/to/skill" spellcheck="false" />' +
      '<button id="skm-url-install" class="btn-ghost skm-byo-go" type="button">Install &amp; add</button></div>' +
      '</div>' : '';
    mng.innerHTML =
      '<section class="skm-sec skm-byo' + (skmByoOpen ? ' open' : '') + '">' +
      '<button id="skm-byo-toggle" class="skm-byo-toggle" type="button" aria-expanded="' + (skmByoOpen ? 'true' : 'false') + '">' +
      '<span class="skm-byo-toggle-l"><span class="skm-sec-label">BRING YOUR OWN</span>' +
      '<span class="skm-byo-hint">Upload or paste your own custom skill</span></span>' +
      '<span class="skm-byo-chev" aria-hidden="true">' + (skmByoOpen ? '−' : '+') + '</span></button>' +
      byoBody + '</section>' +
      '<section class="skm-sec"><div class="skm-sec-head"><span class="skm-sec-label">ADDED TO THIS TEAMMATE</span>' +
      '<span class="skm-sec-count">' + skmSkills.length + '</span></div>' +
      '<div class="skm-list">' + added + '</div></section>' +
      '<section class="skm-sec"><div class="skm-sec-head"><span class="skm-sec-label">ADD SKILLS</span></div>' +
      '<div class="skm-search"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.6"/><line x1="15.6" y1="15.6" x2="20.5" y2="20.5"/></svg>' +
      '<input id="skm-search-input" type="text" placeholder="Search skills by name or what they do…" spellcheck="false" /></div>' +
      '<div class="skm-list">' + libRows + '</div></section>';
    const bt = document.getElementById('skm-byo-toggle');
    if (bt) bt.onclick = () => { skmByoOpen = !skmByoOpen; renderSkmManage(); };
    const si = document.getElementById('skm-search-input');
    if (si) { si.value = skmQuery; si.oninput = () => { skmQuery = si.value; renderSkmManage(); requestAnimationFrame(() => { const n = document.getElementById('skm-search-input'); if (n) { n.focus(); n.setSelectionRange(n.value.length, n.value.length); } }); }; }
    const fi = document.getElementById('skm-file'); if (fi) fi.onchange = skmUpload;
    const pi = document.getElementById('skm-paste-install'); if (pi) pi.onclick = skmPasteInstall;
    const ui = document.getElementById('skm-url-install'); if (ui) ui.onclick = skmUrlInstall;
    const uu = document.getElementById('skm-url');
    if (uu) uu.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); skmUrlInstall(); } };
  }
  // Toggle an inline spinner + busy label on a button/label while an install runs.
  let skmBusy = false;
  function skmSetBusy(el, busy, label) {
    if (!el) return;
    if (busy) {
      if (el.dataset.orig == null) el.dataset.orig = el.innerHTML;
      el.classList.add('skm-is-busy');
      if (el.tagName === 'BUTTON') el.disabled = true;
      el.innerHTML = '<span class="skm-spin" aria-hidden="true"></span>' + (label || 'Working…');
    } else {
      el.classList.remove('skm-is-busy');
      if (el.tagName === 'BUTTON') el.disabled = false;
      if (el.dataset.orig != null) { el.innerHTML = el.dataset.orig; delete el.dataset.orig; }
    }
  }
  // persist this role's skills → /api/roles/save (skills only; instruction untouched)
  async function saveSkmSkills(msg) {
    skmNote('Saving…');
    try {
      const r = await api('/api/roles/save', { key: skmKey, skills: skmSkills });
      if (r && r.ok) {
        if (ROLES[skmKey]) ROLES[skmKey].skills = (r.role && r.role.skills) || skmSkills.slice();
        skmNote(msg || 'Saved ✓', 'ok');
        return true;
      }
      skmNote((r && r.error) || 'Could not save.', 'err'); return false;
    } catch (e) { skmNote((e && e.message) || 'Could not save.', 'err'); return false; }
  }
  async function skmAdd(name) {
    const s = '/' + skmNorm(name);
    if (!skmSkills.includes(s)) skmSkills.push(s);
    renderSkmManage();
    await saveSkmSkills('Added /' + skmNorm(name) + ' ✓');
  }
  async function skmRemove(skill) {
    skmSkills = skmSkills.filter((x) => x !== skill);
    renderSkmManage();
    await saveSkmSkills('Removed ✓');
  }
  function fileToB64(file) {
    return new Promise((resolve, reject) => {
      const rd = new FileReader();
      rd.onerror = () => reject(new Error('Could not read that file.'));
      rd.onload = () => { const s = String(rd.result || ''); resolve(s.slice(s.indexOf(',') + 1)); };
      rd.readAsDataURL(file);
    });
  }
  async function skmUpload(e) {
    const file = e.target && e.target.files && e.target.files[0]; if (!file) return;
    if (skmBusy) { try { e.target.value = ''; } catch (_) { /* */ } return; }
    skmBusy = true;
    skmSetBusy(document.getElementById('skm-file-lbl'), true, 'Installing…');
    skmNote('Installing ' + file.name + '…');
    try {
      const dataB64 = await fileToB64(file);
      const r = await api('/api/skills/install', { filename: file.name, dataB64 });
      if (r && r.name) { await refreshSkmLibrary(); await skmAdd(r.name); skmNote('Installed & added /' + r.name + (r.overwritten ? ' (replaced existing)' : '') + ' ✓', 'ok'); }
      else { skmNote((r && r.error) || 'Could not install that file.', 'err'); renderSkmManage(); }
    } catch (err) { skmNote((err && err.message) || 'Could not install that file.', 'err'); renderSkmManage(); }
    finally { skmBusy = false; try { e.target.value = ''; } catch (_) { /* */ } }
  }
  async function skmPasteInstall() {
    if (skmBusy) return;
    const btn = document.getElementById('skm-paste-install');
    const nameEl = document.getElementById('skm-paste-name');
    const bodyEl = document.getElementById('skm-paste-body');
    const name = ((nameEl && nameEl.value) || '').trim();
    const content = ((bodyEl && bodyEl.value) || '').trim();
    if (!content) { skmNote('Paste the skill text first.', 'err'); return; }
    skmBusy = true; skmSetBusy(btn, true, 'Installing…'); skmNote('Installing…');
    try {
      const r = await api('/api/skills/install', { name, content });
      if (r && r.name) { await refreshSkmLibrary(); await skmAdd(r.name); skmNote('Installed & added /' + r.name + ' ✓', 'ok'); }
      else { skmNote((r && r.error) || 'Could not install that skill.', 'err'); skmSetBusy(btn, false); }
    } catch (err) { skmNote((err && err.message) || 'Could not install that skill.', 'err'); skmSetBusy(btn, false); }
    finally { skmBusy = false; }
  }
  async function skmUrlInstall() {
    if (skmBusy) return;
    const btn = document.getElementById('skm-url-install');
    const urlEl = document.getElementById('skm-url');
    const url = ((urlEl && urlEl.value) || '').trim();
    if (!url) { skmNote('Paste a link first.', 'err'); return; }
    if (!/^https:\/\//i.test(url)) { skmNote('Link must start with https://', 'err'); return; }
    skmBusy = true; skmSetBusy(btn, true, 'Installing…'); skmNote('Fetching & installing…');
    try {
      const r = await api('/api/skills/install', { url });
      if (r && r.name) { await refreshSkmLibrary(); await skmAdd(r.name); skmNote('Installed & added /' + r.name + (r.overwritten ? ' (replaced existing)' : '') + ' ✓', 'ok'); }
      else { skmNote((r && r.error) || 'Could not install from that link.', 'err'); skmSetBusy(btn, false); }
    } catch (err) { skmNote((err && err.message) || 'Could not install from that link.', 'err'); skmSetBusy(btn, false); }
    finally { skmBusy = false; }
  }
  // ----- screen: EDIT (customize a skill's SKILL.md) -----
  async function openSkmEdit(name) {
    const nm = skmNorm(name);
    skmNote('Loading /' + nm + '…');
    let data;
    try { data = await (await fetch('/api/skills/get?name=' + encodeURIComponent(nm), { cache: 'no-store' })).json(); }
    catch { skmNote('Could not open that skill.', 'err'); return; }
    if (!data || data.error || typeof data.content !== 'string') { skmNote((data && data.error) || 'Could not open that skill.', 'err'); return; }
    skmNote('');
    document.getElementById('skm-manage').classList.add('hidden');
    const ed = document.getElementById('skm-edit'); ed.classList.remove('hidden');
    ed.innerHTML =
      '<div class="skm-edit-head"><div class="skm-edit-name">/' + escapeHtml(nm) + '</div>' +
      '<div class="skm-edit-hint">Edit this skill’s playbook. Keep the <code>---</code> header (name + description) at the top.</div></div>' +
      '<textarea id="skm-edit-ta" class="skm-edit-ta" spellcheck="false"></textarea>';
    document.getElementById('skm-edit-ta').value = data.content;
    document.getElementById('skm-back').classList.remove('hidden');
    document.getElementById('skm-foot-actions').innerHTML =
      '<button id="skm-edit-save" class="btn-primary" type="button">Save skill</button>';
    document.getElementById('skm-edit-save').onclick = () => skmSaveEdit(nm);
  }
  async function skmSaveEdit(nm) {
    const content = document.getElementById('skm-edit-ta').value;
    skmNote('Saving…');
    try {
      const r = await api('/api/skills/save', { name: nm, content });
      if (r && r.ok) { await refreshSkmLibrary(); showSkmManage(); skmNote('Saved /' + nm + ' ✓', 'ok'); }
      else skmNote((r && r.error) || 'Could not save the skill.', 'err');
    } catch (err) { skmNote((err && err.message) || 'Could not save the skill.', 'err'); }
  }
  if (skmOverlay) {
    document.getElementById('skm-close').onclick = closeSkm;
    const pageBack = document.getElementById('skm-page-back'); if (pageBack) pageBack.onclick = closeSkm;
    document.getElementById('skm-back').onclick = showSkmManage;
    document.getElementById('skm-manage').addEventListener('click', (e) => {
      const add = e.target.closest('.skm-add-btn'); if (add) { skmAdd(add.dataset.name); return; }
      const rm = e.target.closest('.skm-remove-btn'); if (rm) { skmRemove(rm.dataset.skill); return; }
      const ed = e.target.closest('.skm-edit-btn'); if (ed) { openSkmEdit(ed.dataset.name); return; }
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!peekEl.classList.contains('hidden')) closePeek();
    if (!rosterOverlay.classList.contains('hidden')) rosterOverlay.classList.add('hidden');
    if (skmOverlay && !skmOverlay.classList.contains('hidden')) { closeSkm(); return; }
    if (kytOverlay && !kytOverlay.classList.contains('hidden')) kytOverlay.classList.add('hidden');
  });

  /* ---------- connectors (MCP) ---------- */
  const mcpOverlay = document.getElementById('mcp-overlay');
  const mcpListEl = document.getElementById('mcp-list');
  const mcpNote = document.getElementById('mcp-note');
  const mcpRefreshBtn = document.getElementById('mcp-refresh');
  const mcpUpdatedEl = document.getElementById('mcp-updated');
  const MCP_STATUS = { connected: 'Connected', 'needs-auth': 'Needs sign-in', pending: 'Pending', error: 'Not reachable', disabled: 'Disabled', 'not-configured': 'Not configured', unknown: '—' };
  let mcpLoaded = false;   // have we ever rendered a real list this session?
  let mcpCachedAt = null;  // epoch ms of the served snapshot → "updated X ago"
  function relTime(ms) {
    if (!ms) return '';
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 5) return 'just now';
    if (s < 60) return s + 's ago';
    const m = Math.round(s / 60);
    if (m < 60) return m + 'm ago';
    return Math.round(m / 60) + 'h ago';
  }
  function paintUpdated() { mcpUpdatedEl.textContent = mcpCachedAt ? 'Updated ' + relTime(mcpCachedAt) : ''; }
  function openConnectors() { mcpNote.textContent = ''; showView('connectors'); loadConnectors(false); loadVercel(false); try { loadCatalog(); } catch (e) { /* catalog offline */ } try { loadDesign(); } catch (e) { /* design status offline */ } }
  function closeConnectors() { mcpOverlay.classList.remove('above-wall'); showView('floor'); }
  // Dedicated Vercel entry: open Connectors focused on the Vercel card. `aboveWall`
  // raises the modal above the Claude sign-in wall so deployment can be set up even
  // when signed out of Claude (Vercel is our own connector, not Claude-gated).
  function openVercelConnect(aboveWall) {
    openConnectors();
    if (aboveWall) mcpOverlay.classList.add('above-wall');
    const card = document.getElementById('vercel-card');
    if (card) {
      requestAnimationFrame(() => {
        try { card.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* */ }
        card.classList.remove('flash'); void card.offsetWidth; card.classList.add('flash');
      });
    }
  }
  async function loadConnectors(force) {
    // Never wipe an existing list — refresh keeps it visible with an inline
    // spinner on the button. Only the very first (empty) load shows "Checking…".
    if (!mcpLoaded) mcpListEl.innerHTML = '<div class="mcp-loading">Checking your connectors…</div>';
    mcpRefreshBtn.disabled = true;
    if (force) mcpRefreshBtn.classList.add('spinning');
    try {
      const r = await (await fetch('/api/mcp' + (force ? '?refresh=1' : ''), { cache: 'no-store' })).json();
      renderConnectors(r.servers || []);
      mcpLoaded = true;
      mcpCachedAt = r.cachedAt || Date.now();
      paintUpdated();
    } catch {
      if (!mcpLoaded) mcpListEl.innerHTML = '<div class="mcp-loading">Could not load connectors.</div>';
    } finally {
      mcpRefreshBtn.disabled = false;
      mcpRefreshBtn.classList.remove('spinning');
    }
  }
  // Keep the "updated X ago" label fresh while the modal is open.
  setInterval(() => { if (!mcpOverlay.classList.contains('hidden')) paintUpdated(); }, 15000);
  function renderConnectors(servers) {
    document.getElementById('mcp-count').textContent = servers.length ? '· ' + servers.length : '';
    // Feed the rail: it only speaks up when a connector is signed out or unreachable.
    shellConnectorsNeedingAttention = servers.filter((s) => s.status === 'needs-auth' || s.status === 'error').length;
    renderShell();
    if (!servers.length) { mcpListEl.innerHTML = '<div class="mcp-loading">No connectors yet — add one below.</div>'; return; }
    // The design splits these in two: what is broken and needs the founder, then the
    // quiet list of everything that already works.
    const clean = (n) => n.replace(/^claude\.ai /, '');
    const row = (s, attn) => {
      const badge = `<span class="mcp-badge ${s.status}">${MCP_STATUS[s.status] || s.status}</span>`;
      let act = '';
      if (s.status === 'needs-auth' || s.status === 'error') act += `<button data-act="login" data-name="${escapeHtml(s.name)}">${s.status === 'error' ? 'Retry' : 'Connect'}</button>`;
      else if (s.claudeAi && s.status === 'connected') act += `<button data-act="logout" data-name="${escapeHtml(s.name)}">Disconnect</button>`;
      if (!s.claudeAi) act += `<button class="danger" data-act="remove" data-name="${escapeHtml(s.name)}">Remove</button>`;
      return `<div class="mcp-row${attn ? ' attn' + (s.status === 'error' ? ' err' : '') : ''}">` +
        (attn ? '' : '<span class="mcp-dot"></span>') +
        `<div class="mcp-row-l"><div class="mcp-name">${escapeHtml(clean(s.name))}</div>` +
        `<div class="mcp-endpoint" title="${escapeHtml(s.endpoint)}">${escapeHtml(s.endpoint)}</div></div>` +
        `${badge}<div class="mcp-act">${act}</div></div>`;
    };
    const bad = servers.filter((s) => s.status === 'needs-auth' || s.status === 'error').sort((a, b) => a.name.localeCompare(b.name));
    const ok = servers.filter((s) => !(s.status === 'needs-auth' || s.status === 'error')).sort((a, b) => a.name.localeCompare(b.name));
    let html = '';
    if (bad.length) html += `<section class="mcp-sec"><div class="sec-head"><span class="sec-label warn">NEEDS ATTENTION</span>` +
      `<span class="sec-count">${bad.length}</span><div class="sec-rule"></div></div>` +
      `<div class="mcp-rows">${bad.map((s) => row(s, true)).join('')}</div></section>`;
    if (ok.length) html += `<section class="mcp-sec"><div class="sec-head"><span class="sec-label ok">CONNECTED</span>` +
      `<span class="sec-count">${ok.length}</span><div class="sec-rule"></div></div>` +
      `<div class="mcp-connected-list">${ok.map((s) => row(s, false)).join('')}</div></section>`;
    mcpListEl.innerHTML = html;
  }
  mcpListEl.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]'); if (!b) return;
    const act = b.dataset.act, name = b.dataset.name;
    b.disabled = true; b.textContent = act === 'remove' ? 'Removing…' : 'Working…';
    mcpNote.className = 'mcp-note';
    const reload = (delay) => setTimeout(() => loadConnectors(true), delay);
    if (act === 'remove') {
      api('/api/mcp/remove', { name }).then((r) => {
        if (r && r.ok) reload(300);
        else { b.disabled = false; mcpNote.className = 'mcp-note warn'; mcpNote.textContent = friendlyError((r && r.error) || 'Could not remove.'); }
      }).catch((err) => { b.disabled = false; mcpNote.textContent = friendlyError(err.message); });
    } else {
      api('/api/mcp/auth', { action: act, name }).then((r) => {
        mcpNote.className = 'mcp-note ok';
        mcpNote.textContent = act === 'login'
          ? 'Opening a browser window to connect “' + name.replace(/^claude\.ai /, '') + '” — finish sign-in there, then Refresh.'
          : '“' + name.replace(/^claude\.ai /, '') + '” disconnected.';
        reload(act === 'login' ? 6000 : 800);
      }).catch((err) => { b.disabled = false; mcpNote.className = 'mcp-note warn'; mcpNote.textContent = friendlyError(err.message); });
    }
  });

  /* ---------- connectors CATALOG (curated top-20, one-tap Connect) ---------- */
  const cxcGrid = document.getElementById('cxc-grid');
  const cxcSearch = document.getElementById('cxc-search');
  let cxcItems = [];            // last-served catalog (with live status)
  let cxcFilter = 'all';        // all | connected | attention
  let cxcCachedAt = 0;
  let cxcActiveEngine = 'claude'; // which engine this office runs on (per-engine badges)
  const cxcFlowPolls = new Map(); // connectorId -> interval handle (connecting flows)
  // Six card states (plan §2.1). label = pill text; cls = css hook.
  const CXC_STATE = {
    not_connected: { label: 'Not connected', cls: 'not_connected' },
    connecting:    { label: 'Connecting…',   cls: 'connecting' },
    connected:     { label: 'Connected',     cls: 'connected' },
    needs_reauth:  { label: 'Needs sign-in', cls: 'needs_reauth' },
    failed:        { label: 'Not reachable', cls: 'failed' },
    disabled:      { label: 'Disabled',      cls: 'disabled' },
    unsupported:   { label: 'Not on this engine', cls: 'unsupported' },
  };
  // Official brand logos live in assets/connectors/{id}.svg (light, few-KB SVGs).
  // Keyed off the stable connector id; a name-regex fallback covers connectors whose
  // id isn't set yet (dropbox/asana/airtable) so a later addition still shows its logo.
  const KNOWN_LOGO_IDS = new Set([
    'gmail', 'gdrive', 'gcal', 'slack', 'notion', 'linear', 'atlassian', 'github',
    'hubspot', 'stripe', 'quickbooks', 'canva', 'figma', 'zoom', 'ms365', 'box',
    'sentry', 'mixpanel', 'netlify', 'webflow', 'dropbox', 'asana', 'airtable', 'zapier',
  ]);
  // name-regex -> asset id, for connectors without a populated id.
  const CXC_NAME_LOGO = [
    [/gmail|google mail/, 'gmail'], [/google drive|gdrive/, 'gdrive'], [/calendar/, 'gcal'],
    [/slack/, 'slack'], [/notion/, 'notion'], [/atlassian|jira|confluence/, 'atlassian'],
    [/linear/, 'linear'], [/github/, 'github'], [/hubspot/, 'hubspot'], [/stripe/, 'stripe'],
    [/quickbooks|intuit/, 'quickbooks'], [/canva/, 'canva'], [/figma/, 'figma'], [/zoom/, 'zoom'],
    [/microsoft|365|outlook/, 'ms365'], [/box/, 'box'], [/sentry/, 'sentry'], [/mixpanel/, 'mixpanel'],
    [/netlify/, 'netlify'], [/webflow/, 'webflow'], [/dropbox/, 'dropbox'], [/asana/, 'asana'],
    [/airtable/, 'airtable'], [/zapier/, 'zapier'],
  ];
  function cxcLogoImg(id, name) {
    return '<img class="cxc-logo-img" src="assets/connectors/' + id + '.svg" alt="' +
      attr(String(name || id)) + '" width="20" height="20" loading="lazy">';
  }
  function cxcLogo(c) {
    const id = String(c && c.id || '').toLowerCase();
    const name = c && c.name || '';
    if (KNOWN_LOGO_IDS.has(id)) return cxcLogoImg(id, name);
    const n = String(name).toLowerCase();
    for (const [re, lid] of CXC_NAME_LOGO) if (re.test(n)) return cxcLogoImg(lid, name);
    return escapeHtml((String(name || '?').trim()[0] || '?').toUpperCase());
  }
  // Escape for use inside a double-quoted HTML attribute.
  function attr(s) { return escapeHtml(s).replace(/'/g, '&#39;'); }
  function cxcActions(c) {
    const cid = attr(c.id);
    const disc = '<button class="cxc-btn ghost" data-act="disconnect" data-cid="' + cid + '">Disconnect</button>';
    const det = '<button class="cxc-btn ghost cxc-details-btn" data-act="details" data-cid="' + cid + '">Details</button>';
    const managed = c.manageOnClaude;
    switch (c.status) {
      case 'connected': {
        if (managed) return '<button class="cxc-btn ghost" data-act="disconnect" data-cid="' + cid + '">Manage ↗</button>' + det;
        // Codex: offer Disable (keeps the token, hides the tools). Claude Disable = WP-10 deferred.
        const dis = (cxcActiveEngine === 'codex') ? '<button class="cxc-btn ghost" data-act="disable" data-cid="' + cid + '">Disable</button>' : '';
        return disc + dis + det;
      }
      case 'needs_reauth':
        return '<button class="cxc-btn primary" data-act="reauthorize" data-cid="' + cid + '">Reauthorize</button>' + (managed ? '' : disc);
      case 'failed':
        return '<button class="cxc-btn primary" data-act="retry" data-cid="' + cid + '">Retry</button>' + (managed ? '' : disc) + det;
      case 'disabled':
        // Codex supports enable/disable (WP-8); Claude enable is WP-10 (deferred, read-only).
        return (cxcActiveEngine === 'codex')
          ? '<button class="cxc-btn primary" data-act="enable" data-cid="' + cid + '">Enable</button>' + disc + det
          : det;
      case 'unsupported':
        return det;
      case 'connecting':
        // Surface the captured consent link as BOTH a clickable opener AND a copy button
        // (founder rule) the instant it's present — auto-open is only best-effort.
        return '<button class="cxc-btn ghost" data-act="cancel" data-cid="' + cid + '">Cancel</button>' +
          (c.authUrl ? '<button class="cxc-btn primary" data-act="openlink" data-cid="' + cid + '">Open sign-in ↗</button>' +
            '<button class="cxc-btn ghost" data-act="copylink" data-cid="' + cid + '">Copy link</button>' : '');
      case 'not_connected':
      default:
        return '<button class="cxc-btn primary" data-act="connect" data-cid="' + cid + '">Connect</button>';
    }
  }
  function cxcMatchesFilter(c) {
    if (cxcFilter === 'connected') return c.status === 'connected';
    if (cxcFilter === 'attention') return c.status === 'needs_reauth' || c.status === 'failed' || c.status === 'disabled';
    return true;
  }
  function cxcRender() {
    if (!cxcGrid) return;
    const q = (cxcSearch && cxcSearch.value || '').trim().toLowerCase();
    let items = cxcItems.filter(cxcMatchesFilter);
    if (q) items = items.filter((c) => (c.name + ' ' + c.use).toLowerCase().indexOf(q) >= 0);
    // Freshness label ("checked Xm ago") for the catalog.
    const freshEl = document.getElementById('cxc-updated');
    if (freshEl) freshEl.textContent = cxcCachedAt ? ('checked ' + agoLabel(cxcCachedAt)) : '';
    // Attention count on the filter chip.
    const attnN = cxcItems.filter((c) => c.status === 'needs_reauth' || c.status === 'failed' || c.status === 'disabled').length;
    const attnChip = document.querySelector('#cxc-filters [data-filter="attention"] .cxc-chip-n');
    if (attnChip) attnChip.textContent = attnN ? String(attnN) : '';
    if (!cxcItems.length) { cxcGrid.innerHTML = '<div class="mcp-loading">Loading connectors…</div>'; return; }
    if (!items.length) { cxcGrid.innerHTML = '<div class="mcp-loading">No connectors ' + (q ? 'match “' + escapeHtml(q) + '”.' : 'here yet.') + '</div>'; return; }
    cxcGrid.innerHTML = items.map((c) => {
      const st = CXC_STATE[c.status] || CXC_STATE.not_connected;
      const sub = (c.status === 'failed' && c.reason) ? ('⚠ ' + escapeHtml(c.reason)) : escapeHtml(c.use);
      // Small badge = the OTHER engine's availability (the active engine's live state is the pill).
      let badge;
      if (cxcActiveEngine === 'codex') {
        badge = c.worksOnClaude ? '<span class="cxc-badge muted" title="Also on Claude">Claude ✓</span>' : '<span class="cxc-badge muted" title="OpenAI only">OpenAI only</span>';
      } else {
        badge = c.worksOnCodex
          ? '<span class="cxc-badge soon" title="' + (c.codexVerified ? 'Verified on OpenAI' : 'Available on OpenAI (unverified)') + '">OpenAI' + (c.codexVerified ? ' ✓' : '') + '</span>'
          : '<span class="cxc-badge muted" title="Claude only">Claude only</span>';
      }
      return '<div class="cxc-item state-' + st.cls + '" data-cid="' + attr(c.id) + '">' +
        '<span class="cxc-logo" aria-hidden="true">' + cxcLogo(c) + '</span>' +
        '<div class="cxc-item-l"><div class="cxc-name">' + escapeHtml(c.name) + ' ' + badge + '</div>' +
        '<div class="cxc-use">' + sub + '</div></div>' +
        '<span class="cxc-pill ' + st.cls + '">' + st.label + '</span>' +
        '<div class="cxc-item-act">' + cxcActions(c) + '</div></div>';
    }).join('');
  }
  function agoLabel(ts) {
    const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 45) return 'just now';
    const m = Math.round(s / 60); if (m < 60) return m + 'm ago';
    return Math.round(m / 60) + 'h ago';
  }
  async function loadCatalog() {
    if (!cxcGrid) return;
    try {
      const r = await (await fetch('/api/connectors/catalog', { cache: 'no-store' })).json();
      cxcItems = r.items || [];
      cxcCachedAt = r.cachedAt || cxcCachedAt;
      if (r.activeEngine) cxcActiveEngine = r.activeEngine;
      cxcRender();
    } catch { if (!cxcItems.length) cxcGrid.innerHTML = '<div class="mcp-loading">Could not load connectors.</div>'; }
  }
  if (cxcSearch) cxcSearch.addEventListener('input', cxcRender);
  // Filter chips (All / Connected / Needs attention). Engine chips (Claude/OpenAI) land in P2.
  const cxcFilters = document.getElementById('cxc-filters');
  if (cxcFilters) cxcFilters.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-filter]'); if (!chip) return;
    cxcFilter = chip.dataset.filter;
    cxcFilters.querySelectorAll('[data-filter]').forEach((el) => el.classList.toggle('on', el === chip));
    cxcRender();
  });
  // Poll one connect flow until it reaches a terminal state; keep the card's `connecting`
  // sub-state and Copy-link fresh; reload the catalog on done/fail so the card flips.
  function cxcPollFlow(cid, flowId) {
    if (cxcFlowPolls.has(cid)) { clearInterval(cxcFlowPolls.get(cid)); }
    let n = 0;
    const t = setInterval(async () => {
      n++;
      let f = null;
      try { f = await (await fetch('/api/connectors/flow/' + encodeURIComponent(flowId), { cache: 'no-store' })).json(); } catch { /* */ }
      if (f && f.authUrl) { const it = cxcItems.find((x) => x.id === cid); if (it) { it.authUrl = f.authUrl; it.status = 'connecting'; cxcRender(); } }
      const terminal = f && ['done', 'failed', 'timeout', 'canceled'].includes(f.state);
      if (terminal || n > 120) {
        clearInterval(t); cxcFlowPolls.delete(cid);
        if (f && f.state === 'done') { mcpNote.className = 'mcp-note ok'; mcpNote.textContent = 'Connected.'; }
        else if (f && (f.state === 'failed' || f.state === 'timeout')) { mcpNote.className = 'mcp-note warn'; mcpNote.textContent = friendlyError(f.error || 'Sign-in didn’t complete. Try again.'); }
        await loadCatalog();
      }
    }, 1500);
    cxcFlowPolls.set(cid, t);
  }
  // Open an external link in the system browser. In the packaged Electron app the
  // renderer's window.open is a no-op unless the main process opts in, so route through
  // the server's /api/open-url (cross-platform), and fall back to window.open in a plain
  // browser. Either way the on-screen note still carries the link, so the user is never stuck.
  function openExt(url) {
    if (!url) return;
    api('/api/open-url', { url }).catch(() => { try { window.open(url, '_blank', 'noopener'); } catch { /* */ } });
  }
  function cxcStartConnect(cid, endpoint) {
    mcpNote.className = 'mcp-note';
    api(endpoint, { id: cid }).then((r) => {
      if (r && r.status === 'browse' && r.browseUrl) { openExt(r.browseUrl); mcpNote.className = 'mcp-note ok'; mcpNote.innerHTML = 'Turn it on in your Claude connector settings, then Refresh. <a href="' + r.browseUrl + '" target="_blank" rel="noopener">Open link</a>'; return; }
      if (r && r.status === 'connected') { loadCatalog(); return; }
      if (r && r.flowId) { const it = cxcItems.find((x) => x.id === cid); if (it) { it.status = 'connecting'; cxcRender(); } cxcPollFlow(cid, r.flowId); }
    }).catch((err) => { mcpNote.className = 'mcp-note warn'; mcpNote.textContent = friendlyError(err.message); });
  }
  async function cxcDisconnect(cid) {
    const it = cxcItems.find((x) => x.id === cid) || {};
    // First-party → server returns a manage-on-claude hint, no confirm needed.
    const pre = await api('/api/connectors/disconnect', { id: cid }).catch(() => null);
    if (!pre) return;
    if (pre.status === 'manage-on-claude') { openExt(pre.manageUrl); mcpNote.className = 'mcp-note ok'; mcpNote.innerHTML = (pre.note || 'Manage this connector in Claude settings.') + ' <a href="' + pre.manageUrl + '" target="_blank" rel="noopener">Open link</a>'; return; }
    if (pre.needsConfirm) {
      const warn = pre.runningTasks > 0
        ? ('\n\n' + pre.runningTasks + ' running task' + (pre.runningTasks === 1 ? '' : 's') + ' may lose access to ' + (pre.connectorName || 'this connector') + '.')
        : '';
      if (!window.confirm('Disconnect ' + (pre.connectorName || it.name || 'this connector') + '?' + warn)) return;
      const done = await api('/api/connectors/disconnect', { id: cid, confirm: true }).catch((e) => ({ error: e.message }));
      if (done && done.status === 'disconnected') { mcpNote.className = 'mcp-note ok'; mcpNote.textContent = (pre.connectorName || 'Connector') + ' disconnected.'; setTimeout(() => loadCatalog(), 400); }
      else { mcpNote.className = 'mcp-note warn'; mcpNote.textContent = friendlyError((done && done.error) || 'Could not disconnect.'); }
    }
  }
  if (cxcGrid) cxcGrid.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]'); if (!b) return;
    const cid = b.dataset.cid, act = b.dataset.act;
    if (act === 'connect' || act === 'retry') { b.disabled = true; b.textContent = 'Connecting…'; cxcStartConnect(cid, '/api/connectors/connect'); return; }
    if (act === 'reauthorize') { b.disabled = true; b.textContent = 'Reauthorizing…'; cxcStartConnect(cid, '/api/connectors/reauthorize'); return; }
    if (act === 'disconnect') { cxcDisconnect(cid); return; }
    if (act === 'enable' || act === 'disable') {
      b.disabled = true; b.textContent = act === 'enable' ? 'Enabling…' : 'Disabling…';
      api('/api/connectors/' + act, { id: cid }).then((r) => {
        if (r && r.ok) { mcpNote.className = 'mcp-note ok'; mcpNote.textContent = act === 'enable' ? 'Enabled.' : 'Disabled.'; loadCatalog(); }
        else { b.disabled = false; mcpNote.className = 'mcp-note warn'; mcpNote.textContent = friendlyError((r && r.note) || 'Could not update.'); }
      }).catch((err) => { b.disabled = false; mcpNote.className = 'mcp-note warn'; mcpNote.textContent = friendlyError(err.message); });
      return;
    }
    if (act === 'cancel') { const it = cxcItems.find((x) => x.id === cid); const fid = it && it.flowId; if (cxcFlowPolls.has(cid)) { clearInterval(cxcFlowPolls.get(cid)); cxcFlowPolls.delete(cid); } api('/api/connectors/cancel', { flowId: fid }).catch(() => {}).then(() => loadCatalog()); return; }
    if (act === 'openlink') { const it = cxcItems.find((x) => x.id === cid); if (it && it.authUrl) { openExt(it.authUrl); mcpNote.className = 'mcp-note ok'; mcpNote.textContent = 'Opening the sign-in page — approve it there, then this flips to Connected.'; } return; }
    if (act === 'copylink') { const it = cxcItems.find((x) => x.id === cid); if (it && it.authUrl) { try { navigator.clipboard.writeText(it.authUrl); mcpNote.className = 'mcp-note ok'; mcpNote.textContent = 'Sign-in link copied — open it in your browser.'; } catch { /* */ } } return; }
    if (act === 'details') {
      const it = cxcItems.find((x) => x.id === cid) || {};
      const lines = [it.name, it.endpoint ? ('Endpoint: ' + it.endpoint) : (it.firstParty ? 'Claude connector (managed in Claude settings)' : ''), 'Status: ' + (CXC_STATE[it.status] ? CXC_STATE[it.status].label : it.status), it.reason ? ('Reason: ' + it.reason) : '', it.mcpName ? ('Server: ' + it.mcpName) : ''].filter(Boolean);
      mcpNote.className = 'mcp-note'; mcpNote.textContent = lines.join('  ·  '); return;
    }
  });

  /* ---------- Vercel deploy account (standing connector card) ----------
   * Vercel is Antria's go-to deploy platform. The card shows exactly two actionable states:
   * CLI missing → "Install and Connect" (installs the managed CLI, then signs in);
   * installed but signed out → "Connect" (signs in). Signed in → Connected + Disconnect. */
  const vercelSub = document.getElementById('vercel-sub');
  const vercelBadge = document.getElementById('vercel-badge');
  const vercelAct = document.getElementById('vercel-act');
  const vercelNote = document.getElementById('vercel-note');
  let vercelPollT = null;
  function renderVercel(a) {
    a = a || {};
    if (a.cliMissing) {
      // Not installed yet. ONE friendly tap installs it in the background, then opens sign-in.
      // NEVER a terminal command: our users don't use a terminal.
      vercelBadge.className = 'mcp-badge unknown'; vercelBadge.textContent = 'Not set up';
      vercelSub.textContent = 'Vercel is how your site goes live. Install it and connect in one tap.';
      vercelAct.innerHTML = '<button data-vact="install">Install and Connect</button>';
    } else if (a.loggedIn === true) {
      vercelBadge.className = 'mcp-badge connected'; vercelBadge.textContent = 'Connected';
      vercelSub.textContent = a.user ? ('Signed in as ' + a.user) : 'Signed in';
      vercelAct.innerHTML = '<button data-vact="logout">Disconnect</button>';
    } else if (a.loggedIn === false) {
      vercelBadge.className = 'mcp-badge needs-auth'; vercelBadge.textContent = 'Needs sign-in';
      vercelSub.textContent = 'Connect Vercel so the office can deploy your site.';
      vercelAct.innerHTML = '<button data-vact="login">Connect</button>';
    } else {
      // null/unknown but CLI present → transient; don't nag, offer connect.
      vercelBadge.className = 'mcp-badge unknown'; vercelBadge.textContent = '—';
      vercelSub.textContent = 'Checking your deploy account…';
      vercelAct.innerHTML = '<button data-vact="login">Connect</button>';
    }
  }
  async function loadVercel() {
    try {
      const a = await (await fetch('/api/vercel/auth', { cache: 'no-store' })).json();
      renderVercel(a);
      return a;
    } catch { renderVercel({ loggedIn: null }); return null; }
  }
  function pollVercelUntilLoggedIn() {
    if (vercelPollT) clearInterval(vercelPollT);
    let n = 0;
    vercelPollT = setInterval(async () => {
      n++;
      const a = await loadVercel();
      if ((a && a.loggedIn === true) || n > 40) { clearInterval(vercelPollT); vercelPollT = null; }
    }, 3000);
  }
  vercelAct.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-vact]'); if (!b) return;
    const act = b.dataset.vact;
    if (act === 'install') { installVercel(); return; }
    if (act === 'login') { startVercelLogin(); return; }
    b.disabled = true; b.textContent = 'Working…';
    vercelNote.className = 'mcp-note';
    api('/api/vercel/logout', {}).then(() => {
      vercelNote.className = 'mcp-note ok'; vercelNote.textContent = 'Disconnected from Vercel.';
      setTimeout(loadVercel, 800);
    }).catch((err) => { b.disabled = false; b.textContent = 'Disconnect'; vercelNote.className = 'mcp-note warn'; vercelNote.textContent = friendlyError(err.message); });
  });

  /* ---------- One-tap "Install and Connect": background install → auto sign-in → live watcher ----------
   * No terminal, no command text EVER. POST /api/vercel/install installs the CLI headless (bun), we
   * poll /api/vercel/install/status on a tight 1.5s interval and flip the card live:
   *   Installing…  →  Sign in to finish (device-login overlay opens the browser + shows the link)  →  Connected
   * On stall/failure we show a plain-English message and re-offer the button — never a command. */
  let vercelInstallT = null;
  function setVercelCardBusy(badgeText, subText) {
    vercelBadge.className = 'mcp-badge unknown'; vercelBadge.textContent = badgeText;
    vercelSub.textContent = subText;
  }
  function vercelInstallFailed(msg) {
    if (vercelInstallT) { clearInterval(vercelInstallT); vercelInstallT = null; }
    vercelBadge.className = 'mcp-badge unknown'; vercelBadge.textContent = 'Not set up';
    vercelSub.textContent = 'Setup didn’t finish.';
    vercelAct.innerHTML = '<button data-vact="install">Install and Connect</button>';
    vercelNote.className = 'mcp-note warn'; vercelNote.textContent = msg || 'Something went wrong — let’s try again.';
  }
  function vercelInstalled() {
    // Install done → immediately kick off the no-terminal sign-in and watch for Connected.
    setVercelCardBusy('Sign in to finish', 'Opening Vercel sign-in…');
    startVercelLogin();        // reuses the device-login overlay: opens the browser + shows the Sign in link
    pollVercelUntilLoggedIn(); // flips the card to Connected the moment `vercel whoami` returns a user
  }
  function installVercel() {
    if (vercelPollT) { clearInterval(vercelPollT); vercelPollT = null; }
    if (vercelInstallT) { clearInterval(vercelInstallT); vercelInstallT = null; }
    const btn = vercelAct.querySelector('button[data-vact="install"]');
    if (btn) { btn.disabled = true; btn.textContent = 'Installing…'; }
    setVercelCardBusy('Installing…', 'Setting up live deploys — this takes a few seconds.');
    vercelNote.className = 'mcp-note'; vercelNote.textContent = '';
    api('/api/vercel/install', {}).then((s) => {
      if (s && s.status === 'done') { vercelInstalled(); return; }
      if (s && s.status === 'error') { vercelInstallFailed(s.message); return; }
      let n = 0;
      vercelInstallT = setInterval(async () => {
        n++;
        let st = null;
        try { st = await (await fetch('/api/vercel/install/status', { cache: 'no-store' })).json(); } catch { /* keep polling */ }
        if (st && st.status === 'done') { clearInterval(vercelInstallT); vercelInstallT = null; vercelInstalled(); return; }
        if (st && st.status === 'error') { clearInterval(vercelInstallT); vercelInstallT = null; vercelInstallFailed(st.message); return; }
        if (n > 120) { clearInterval(vercelInstallT); vercelInstallT = null; vercelInstallFailed('This is taking longer than expected — let’s try again.'); } // ~3 min ceiling
      }, 1500);
    }).catch(() => vercelInstallFailed('Something went wrong setting up deploys — let’s try again.'));
  }

  /* ---------- Built-in image generator REMOVED (ChatGPT/Codex image path ripped out) ----------
   * The Settings image-generation card and the in-chat connect card are gone; simple graphics are
   * built in code, and image generation via a connected tool (Canva/Figma/Webflow/…) is allowed
   * (no blanket deny). These stubs keep the few historic call sites (loadImageEngine on settings
   * open, window.officeImageNeedsConnect) harmless no-ops so nothing throws. */
  function loadImageEngine() { /* image generation removed — nothing to load */ }
  window.officeImageNeedsConnect = function () { /* image generation removed — no connect card */ };

  /* ---------- Claude Design access (DesignSync) ----------
   * One click runs the interactive /design-login on the server (browser consent), then
   * we poll status until it flips authorized. authorized:null/undefined = unknown →
   * "Checking…", never a red "not connected". */
  const designSub = document.getElementById('design-sub');
  const designBadge = document.getElementById('design-badge');
  const designAct = document.getElementById('design-act');
  const designNote = document.getElementById('design-note');
  const designLinkWrap = document.getElementById('design-link-wrap');
  const designLink = document.getElementById('design-link');
  const designLinkCopy = document.getElementById('design-link-copy');
  const designCodeInput = document.getElementById('design-code-input');
  const designCodeSubmit = document.getElementById('design-code-submit');
  const designCodeNote = document.getElementById('design-code-note');
  let designPollT = null;
  let designUrlOpened = false; // auto-open the consent URL only once per attempt
  let designPrepT = null; // watchdog: never leave the bare "Preparing…" placeholder up forever
  const DESIGN_FALLBACK_URL = 'https://claude.ai/customize/connectors'; // purity-allow: connector settings link
  // Show the consent link on-screen (clickable + copyable) and auto-open the browser
  // the first time we learn the URL's on-screen treatment.
  function showDesignLink(url) {
    designLinkWrap.classList.remove('hidden');
    if (url) {
      if (designPrepT) { clearTimeout(designPrepT); designPrepT = null; } // real link arrived
      designLink.href = url; designLink.textContent = url;
      if (designLinkCopy) designLinkCopy.classList.remove('hidden'); // real link → offer Copy
      if (!designUrlOpened) { designUrlOpened = true; api('/api/open-url', { url }).catch(() => {}); }
    } else {
      designLink.removeAttribute('href'); designLink.textContent = 'Preparing your sign-in link…';
      if (designLinkCopy) designLinkCopy.classList.add('hidden'); // no link yet → no dead Copy button
      // WATCHDOG: never let the bare "Preparing…" placeholder sit forever (the reported
      // hang — the browser never opened and no link ever showed). If no real consent URL
      // has streamed in within 12s, surface the claude.ai connectors page as a real,
      // clickable/copyable fallback and tell the founder how to finish by hand. A real URL,
      // if it arrives later, still replaces this (showDesignLink(url) clears the timer).
      if (designPrepT) clearTimeout(designPrepT);
      designPrepT = setTimeout(() => {
        designPrepT = null;
        if (designLink.getAttribute('href')) return; // a real link already landed
        designLink.href = DESIGN_FALLBACK_URL; designLink.textContent = DESIGN_FALLBACK_URL;
        if (designLinkCopy) designLinkCopy.classList.remove('hidden');
        if (!designUrlOpened) { designUrlOpened = true; api('/api/open-url', { url: DESIGN_FALLBACK_URL }).catch(() => {}); }
        designNote.className = 'mcp-note warn';
        designNote.textContent = 'Couldn’t auto-open the sign-in tab. Open the link below, connect Claude Design there, then come back — it’ll switch to Connected.';
      }, 12000);
    }
  }
  function hideDesignLink() { if (designPrepT) { clearTimeout(designPrepT); designPrepT = null; } designLinkWrap.classList.add('hidden'); if (designCodeNote) { designCodeNote.className = 'mcp-note'; designCodeNote.textContent = ''; } }
  // BUG-2: the code box lives inside design-link-wrap so it appears with the link every
  // time (link + optional code box), guaranteeing the code path always works whether or
  // not the browser callback fires. Submit feeds the pasted code to the CLI flow waiting
  // behind /api/design/login via /api/design/code.
  if (designCodeSubmit) designCodeSubmit.onclick = () => {
    const code = (designCodeInput && designCodeInput.value || '').trim();
    if (!code) { if (designCodeNote) { designCodeNote.className = 'mcp-note warn'; designCodeNote.textContent = 'Paste the code from the sign-in page first.'; } return; }
    designCodeSubmit.disabled = true; designCodeSubmit.textContent = 'Connecting…';
    if (designCodeNote) { designCodeNote.className = 'mcp-note'; designCodeNote.textContent = ''; }
    api('/api/design/code', { code }).then((r) => {
      designCodeSubmit.disabled = false; designCodeSubmit.textContent = 'Connect';
      if (r && r.ok) {
        if (designCodeNote) { designCodeNote.className = 'mcp-note ok'; designCodeNote.textContent = 'Code sent — finishing the connection…'; }
        if (designCodeInput) designCodeInput.value = '';
        if (!designPollT) pollDesignUntilAuthorized(); // make sure we watch it flip to Connected
      } else {
        if (designCodeNote) { designCodeNote.className = 'mcp-note warn'; designCodeNote.textContent = friendlyError((r && r.error) || 'Couldn’t submit the code.'); }
      }
    }).catch((err) => {
      designCodeSubmit.disabled = false; designCodeSubmit.textContent = 'Connect';
      if (designCodeNote) { designCodeNote.className = 'mcp-note warn'; designCodeNote.textContent = friendlyError(err.message); }
    });
  };
  if (designCodeInput) designCodeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (designCodeSubmit) designCodeSubmit.click(); } });
  if (designLinkCopy) designLinkCopy.onclick = () => {
    const url = designLink.getAttribute('href') || '';
    if (!url) return; // no real link yet (placeholder text showing) — nothing to copy
    const done = () => { designLinkCopy.textContent = 'Copied ✓'; setTimeout(() => { designLinkCopy.textContent = 'Copy'; }, 1500); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done).catch(done);
    else { try { const t = document.createElement('textarea'); t.value = url; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); done(); } catch { /* */ } }
  };
  function renderDesign(a) {
    a = a || {};
    if (a.authorized === true) {
      designBadge.className = 'mcp-badge connected'; designBadge.textContent = 'Connected ✓';
      designSub.textContent = 'Your Designer can read your Claude Design projects.';
      designAct.innerHTML = '<button data-dact="login">Re-authorize</button>';
      // Already connected → never leave a stuck "sign-in link" box showing under a
      // Connected card (that contradictory state was the reported bug). Hide it unless a
      // fresh re-auth is actively mid-flight (designPollT running).
      if (!designPollT) hideDesignLink();
    } else if (a.authorized === false) {
      designBadge.className = 'mcp-badge needs-auth'; designBadge.textContent = 'Not connected';
      designSub.textContent = 'Connect so your Designer can pull from your Claude Design projects.';
      // BUG-1: while a sign-in is mid-flight (poll running) keep the button LOCKED so the
      // 2s status re-render can't hand the founder a fresh enabled button to spam.
      designAct.innerHTML = designPollT
        ? '<button data-dact="login" disabled>Opening sign-in…</button>'
        : '<button data-dact="login">Connect</button>';
    } else {
      // null/unknown → don't nag; offer connect.
      designBadge.className = 'mcp-badge unknown'; designBadge.textContent = 'Checking…';
      designSub.textContent = 'Checking your design access…';
      designAct.innerHTML = designPollT
        ? '<button data-dact="login" disabled>Opening sign-in…</button>'
        : '<button data-dact="login">Connect</button>';
    }
  }
  async function loadDesign() {
    try {
      const a = await (await fetch('/api/design/status', { cache: 'no-store' })).json();
      renderDesign(a);
      return a;
    } catch { renderDesign({ authorized: null }); return null; }
  }
  function pollDesignUntilAuthorized() {
    if (designPollT) clearInterval(designPollT);
    let n = 0;
    // Poll every 2s (was 4s) and fire once immediately, so the consent link — which the
    // server now captures the instant Claude prints it — shows on the card almost at once
    // instead of after a multi-second lag.
    const tick = async () => {
      n++;
      try {
        // The server latches authorized=true the instant the login transcript prints its
        // success line, so a plain (cached) status read flips the card immediately and
        // cheaply. Force a real DesignSync re-probe only every ~24s as a backstop.
        const force = (n % 12 === 0) ? '?refresh=1' : '';
        // Bound each status read (~8s). A forced re-probe can take up to 60s server-side;
        // without an abort the polls stacked and the card froze mid-flow. On abort we just
        // skip this tick and try again — the watchdog still guarantees a visible fallback.
        const ac = new AbortController();
        const to = setTimeout(() => { try { ac.abort(); } catch { /* */ } }, 8000);
        let a;
        try { a = await (await fetch('/api/design/status' + force, { cache: 'no-store', signal: ac.signal })).json(); }
        finally { clearTimeout(to); }
        renderDesign(a);
        if (a && a.loginUrl) showDesignLink(a.loginUrl); // reveal the consent link once captured
        if (a && a.authorized === true) {
          clearInterval(designPollT); designPollT = null;
          hideDesignLink();
          designNote.className = 'mcp-note ok'; designNote.textContent = 'Design access connected.';
        }
      } catch { /* keep polling */ }
      // Never leave "connecting…" hanging forever. Match the interactive login's own 360s
      // timeout — the founder may take minutes to approve across tabs — then stop with a
      // next step and re-enable the Connect button.
      if (n > 184) {
        clearInterval(designPollT); designPollT = null;
        renderDesign({ authorized: false });
        designNote.className = 'mcp-note warn';
        designNote.textContent = 'Design sign-in didn’t finish. Approve it in the browser tab if it’s still open, then click Connect again.';
      }
    };
    designPollT = setInterval(tick, 2000);
    tick(); // immediate first check — don't wait a full interval to reveal the link
  }
  designAct.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-dact]'); if (!b) return;
    if (b.disabled) return; // BUG-1: ignore repeat clicks while a sign-in is in flight
    b.disabled = true; b.textContent = 'Opening sign-in…';
    designNote.className = 'mcp-note';
    designUrlOpened = false; hideDesignLink();
    api('/api/design/login', {}).then((r) => {
      if (r && r.ok) {
        designNote.className = 'mcp-note ok';
        // Windows / no-expect machines return a manual link + guidance (r.manual); use that
        // wording instead of the browser-consent copy so the founder gets the right steps.
        designNote.textContent = (r.manual && r.note) ? r.note : 'Approve design access in the browser, then it’ll switch to Connected.';
        showDesignLink(r.loginUrl || null); // shows "Opening…" now; the poll fills in the link
        pollDesignUntilAuthorized();
      } else {
        b.disabled = false; b.textContent = 'Connect';
        hideDesignLink();
        designNote.className = 'mcp-note warn'; designNote.textContent = friendlyError((r && r.error) || 'Couldn’t start design sign-in.');
      }
    }).catch((err) => { b.disabled = false; b.textContent = 'Connect'; hideDesignLink(); designNote.className = 'mcp-note warn'; designNote.textContent = friendlyError(err.message); });
  });

  /* ---------- Connect Vercel: no-terminal device login ----------
   * POST /api/vercel/login spawns the CLI (piped); we poll /api/vercel/login/status,
   * auto-open the login URL in the founder's browser, show the code big + copyable,
   * and flip to Connected on success. No terminal, no CLI text ever shown. */
  const vloginOverlay = document.getElementById('vercel-login-overlay');
  let vloginPollT = null, vloginOpened = false;
  const vloginPane = (id) => {
    ['starting', 'awaiting', 'success', 'error'].forEach((k) => {
      const el = document.getElementById('vlogin-' + k); if (el) el.classList.toggle('hidden', k !== id);
    });
  };
  function closeVloginModal() {
    if (vloginPollT) { clearInterval(vloginPollT); vloginPollT = null; }
    vloginOverlay.classList.add('hidden'); vloginOverlay.classList.remove('above-wall');
  }
  function renderVlogin(s) {
    s = s || {};
    if (s.status === 'awaiting') {
      vloginPane('awaiting');
      const codeEl = document.getElementById('vlogin-code');
      if (s.code && codeEl.textContent !== s.code) codeEl.textContent = s.code;
      const link = document.getElementById('vlogin-link');
      if (s.url) { link.href = s.url; if (!vloginOpened) { vloginOpened = true; api('/api/open-url', { url: s.url }).catch(() => {}); } }
    } else if (s.status === 'success') {
      vloginPane('success');
      loadVercel().then((a) => { document.getElementById('vlogin-success-msg').textContent = (a && a.user) ? ('Connected as ' + a.user + '.') : 'Connected to Vercel.'; });
      if (vloginPollT) { clearInterval(vloginPollT); vloginPollT = null; }
      setTimeout(closeVloginModal, 1600);
    } else if (s.status === 'error') {
      vloginPane('error');
      document.getElementById('vlogin-error-msg').textContent = s.message || 'Couldn’t connect to Vercel — let’s try again.';
      if (vloginPollT) { clearInterval(vloginPollT); vloginPollT = null; }
    } else {
      vloginPane('starting'); // starting / idle
    }
  }
  function startVercelLogin() {
    vloginOpened = false;
    // If opened from atop the Claude wall, keep this modal above it too.
    const aboveWall = vloginOverlay.classList.contains('above-wall') || mcpOverlay.classList.contains('above-wall') || !document.getElementById('auth-wall').classList.contains('hidden');
    vloginOverlay.classList.remove('hidden');
    if (aboveWall) vloginOverlay.classList.add('above-wall');
    vloginPane('starting');
    const startingLead = document.querySelector('#vlogin-starting .vlogin-lead');
    if (startingLead) startingLead.textContent = 'Getting your secure code…';
    api('/api/vercel/login', {}).then((s) => {
      renderVlogin(s);
      if (vloginPollT) clearInterval(vloginPollT);
      let n = 0;
      vloginPollT = setInterval(async () => {
        n++;
        try {
          const st = await (await fetch('/api/vercel/login/status', { cache: 'no-store' })).json();
          renderVlogin(st);
          if (st.status === 'success' || st.status === 'error') { clearInterval(vloginPollT); vloginPollT = null; }
        } catch { /* keep polling */ }
        if (n > 90) { clearInterval(vloginPollT); vloginPollT = null; renderVlogin({ status: 'error', message: 'The Vercel connection timed out — let’s try again.' }); }
      }, 2000);
    }).catch(() => renderVlogin({ status: 'error', message: 'Couldn’t connect to Vercel — let’s try again.' }));
  }
  document.getElementById('vlogin-close').onclick = closeVloginModal;
  document.getElementById('vlogin-retry').onclick = startVercelLogin;
  document.getElementById('vlogin-copy').onclick = () => {
    const code = document.getElementById('vlogin-code').textContent || '';
    const btn = document.getElementById('vlogin-copy');
    const done = () => { btn.textContent = 'Copied ✓'; setTimeout(() => { btn.textContent = 'Copy'; }, 1500); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(code).then(done).catch(done);
    else { try { const t = document.createElement('textarea'); t.value = code; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); done(); } catch { /* */ } }
  };
  vloginOverlay.addEventListener('click', (e) => { if (e.target === vloginOverlay) closeVloginModal(); });

  const mcpTransport = document.getElementById('mcp-transport');
  const mcpEndpoint = document.getElementById('mcp-endpoint');
  const mcpExtra = document.getElementById('mcp-extra');
  function syncMcpForm() {
    const stdio = mcpTransport.value === 'stdio';
    document.getElementById('mcp-endpoint-label').textContent = stdio ? 'Command to run' : 'Server URL';
    mcpEndpoint.placeholder = stdio ? 'npx -y @modelcontextprotocol/server-filesystem ~/Documents' : 'https://mcp.example.com/mcp';
    document.getElementById('mcp-extra-label').innerHTML = stdio
      ? 'Environment variables <span class="muted">(KEY=value, one per line)</span>'
      : 'Headers <span class="muted">(Name: value, one per line)</span>';
    mcpExtra.placeholder = stdio ? 'API_KEY=...' : 'Authorization: Bearer ...';
  }
  mcpTransport.onchange = syncMcpForm;
  document.getElementById('mcp-add-btn').onclick = () => {
    const name = document.getElementById('mcp-name').value.trim();
    const endpoint = mcpEndpoint.value.trim();
    const transport = mcpTransport.value;
    const scope = document.getElementById('mcp-scope').value;
    if (!name || !endpoint) { mcpNote.className = 'mcp-note warn'; mcpNote.textContent = 'Name and command/URL are both required.'; return; }
    const lines = mcpExtra.value.split('\n').map((x) => x.trim()).filter(Boolean);
    const body = { name, transport, endpoint, scope };
    if (transport === 'stdio') body.env = lines; else body.headers = lines;
    const btn = document.getElementById('mcp-add-btn'); btn.disabled = true;
    mcpNote.className = 'mcp-note'; mcpNote.textContent = 'Adding…';
    api('/api/mcp/add', body).then((r) => {
      btn.disabled = false;
      if (r && r.ok) {
        mcpNote.className = 'mcp-note ok'; mcpNote.textContent = 'Added “' + name + '”.';
        document.getElementById('mcp-name').value = ''; mcpEndpoint.value = ''; mcpExtra.value = '';
        loadConnectors(true);
      } else { mcpNote.className = 'mcp-note warn'; mcpNote.textContent = friendlyError((r && r.error) || 'Could not add connector.'); }
    }).catch((e) => { btn.disabled = false; mcpNote.className = 'mcp-note warn'; mcpNote.textContent = friendlyError(e.message); });
  };
  document.getElementById('connectors-btn').onclick = openConnectors;
  document.getElementById('mcp-close').onclick = closeConnectors;
  document.getElementById('mcp-refresh').onclick = () => loadConnectors(true);
  document.getElementById('mcp-browse').onclick = () => {
    mcpNote.className = 'mcp-note ok';
    mcpNote.textContent = 'Opening Claude’s connector catalog in your browser…';
    api('/api/open-url', { url: 'https://claude.ai/customize/connectors' }) // purity-allow: DesignSync/connectors UI, Phase-2 capability-gated (WP-17)
      .catch(() => { mcpNote.className = 'mcp-note warn'; mcpNote.textContent = 'Couldn’t open the browser.'; });
  };
  mcpOverlay.addEventListener('click', (e) => { if (e.target === mcpOverlay) closeConnectors(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !mcpOverlay.classList.contains('hidden')) closeConnectors(); });

  /* ---------- poll ---------- */
  let esConnected = false; // true while the SSE stream is open → slow the fallback poll right down
  async function tick() {
    try {
      const r = await fetch('/api/office', { cache: 'no-store' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      render(await r.json());
      live.className = 'live on'; liveText.textContent = 'live';
    } catch (e) {
      live.className = 'live err'; liveText.textContent = 'offline';
    } finally { clearTimeout(tick._t); tick._t = setTimeout(tick, esConnected ? 10000 : POLL_MS); }
  }

  /* ---------- push channel: SSE nudges an immediate refetch. While SSE is healthy
   * the fallback poll drops to 10s (SSE drives freshness); if it drops, tick's own
   * 2.5s loop resumes so a blocked EventSource never breaks the UI. The nudge is
   * throttled (leading + trailing, 1s) so a burst of events can't storm refetches. */
  function connectEvents() {
    if (typeof EventSource === 'undefined') return; // no SSE support — polling alone still works
    try {
      const es = new EventSource('/api/events');
      // Floor freshness (throttled): status/office/legacy-nudge → refetch /api/office.
      let evTimer = null, evDirty = false;
      function onFloor() {
        if (evTimer) { evDirty = true; return; }
        tick();
        // Keep the open channel's sign-off / needs-you banner in sync with the worker's
        // state so it auto-clears the moment the gate resolves (no stream repaint).
        if (!channelOverlay.classList.contains('hidden') && chSid && typeof refreshPending === 'function') refreshPending(chSid);
        evTimer = setTimeout(() => { evTimer = null; if (evDirty) { evDirty = false; onFloor(); } }, 1000);
      }
      es.onmessage = onFloor;                       // legacy unnamed nudge (removed server-side in 3.9)
      es.addEventListener('office', onFloor);
      es.addEventListener('status', onFloor);
      // Chat freshness: a message landed in some channel. If it's the open one, pull
      // just the new messages; otherwise flag it unread in the list.
      es.addEventListener('msg', (e) => {
        let data = {}; try { data = JSON.parse(e.data); } catch { /* */ }
        if (!data.sessionId) return;
        // Founder's own space is its own view (not the overlay) — refresh its inline
        // conversation feed when a founder-cabin message lands and we're looking at it.
        if (data.sessionId === FOUNDER_CABIN) { if (curView === 'founder') { try { window.__loadFounderChat && window.__loadFounderChat(); } catch (e) { /* */ } } else { onFloor(); } return; }
        const overlayOpen = !channelOverlay.classList.contains('hidden');
        if (overlayOpen && data.sessionId === 'office' && chView === 'office') { renderOfficeFeed(); return; } // a milestone landed
        if (overlayOpen && data.sessionId === chSid) {
          if (typeof fetchChannelDelta === 'function') fetchChannelDelta(chSid);
          else refreshChannel();
        } else { onFloor(); } // other channel got a message → refresh the list's unread dots
      });
      // Stage 5: a structured activity event landed. Delta-fetch ONLY the open channel's stream
      // (reuses the cursor pattern; never a full /api/office+/api/channel refetch). Flag-gated +
      // fail-safe inside actOnSSE/actFetch → if the stream is off or empty, nothing happens.
      es.addEventListener('activity', (e) => {
        let data = {}; try { data = JSON.parse(e.data); } catch { /* */ }
        if (data.sessionId && typeof actOnSSE === 'function') actOnSSE(data.sessionId);
      });
      // A whiteboard changed (agent drew a diagram, or the editor saved). Drop the cache
      // for that channel and repaint the desk chip + top bar if it's the open one.
      es.addEventListener('board', (e) => {
        let data = {}; try { data = JSON.parse(e.data); } catch { /* */ }
        if (!data.sessionId) return;
        if (window.__board) { window.__board.boardCache.delete(data.sessionId); window.__board.refreshBoardImage(data.sessionId); if (chSid === data.sessionId) window.__board.renderChannelBoard(data.sessionId); }
        // Re-emphasize the board buttons now this channel's board changed (has/lost content).
        try { refreshOpenBoardHighlight(data.sessionId); if (data.sessionId === FOUNDER_CABIN) refreshFounderBoardHighlight(); } catch (e) { /* */ }
      });
      // "updating memory…" ribbon: Stage-1 candidate landed. Flash the live strip in the
      // open channel if it's otherwise idle, then auto-clear (like other live states).
      es.addEventListener('memlearn', () => {
        try {
          const strip = document.getElementById('ch-live-strip');
          if (!strip || channelOverlay.classList.contains('hidden')) return;
          if (!strip.classList.contains('hidden') && strip.innerHTML && strip.dataset.mem !== '1') return; // don't clobber real work status
          strip.dataset.mem = '1';
          strip.classList.remove('hidden');
          strip.innerHTML = '<span class="ch-live-mem">✎ updating memory…</span>';
          clearTimeout(window.__memRibbonT);
          window.__memRibbonT = setTimeout(() => { strip.dataset.mem = ''; strip.classList.add('hidden'); strip.innerHTML = ''; liveStripSig = ''; }, 4000);
        } catch (e) { /* */ }
      });
      es.onopen = () => {
        esConnected = true;
        // Catch up on anything missed while the stream was down (laptop sleep, network
        // drop, server restart). The seq cursor makes the delta cheap; without this the
        // open channel could sit stale on "working" forever after a delivery landed in
        // the gap (the 10s fallback poll only repaints the floor, never the chat).
        tick();
        if (!channelOverlay.classList.contains('hidden') && chSid) { if (typeof fetchChannelDelta === 'function') fetchChannelDelta(chSid); else refreshChannel(); }
      };
      es.onerror = () => { esConnected = false; /* EventSource auto-reconnects on its own */ };
    } catch (e) { /* stay on polling */ }
  }

  /* ====================================================================
   * New Task modal
   * ================================================================= */
  const overlay = document.getElementById('newtask-view');   // New Task is an in-page view now (promoted dialog), not a floating modal
  const taskInput = document.getElementById('task-input'); // the one task box (plain textarea)
  const dirInput = document.getElementById('dir-input');
  const modelSeg = document.getElementById('model-seg');
  const modelHelp = document.getElementById('model-help');
  let officeDefaultModel = defaultModelId(); // the founder's real Default Model (Settings) — resolved from /api/config below
  let modelValue = officeDefaultModel;
  let modelTouched = false; // true once the founder explicitly picks a model in THIS modal session
  // Paint the Model CAPSULE: pick the matching row, set the trigger label, and mark the
  // capsule .set only when the founder chose a specific tier (default stays a ghost pill).
  function paintModelSeg(model) {
    if (!modelSeg) return;
    const opts = modelSeg.querySelectorAll('.cap-opt');
    let picked = null;
    opts.forEach((b) => {
      const isDefault = b.dataset.tier === '__default__';
      const on = modelTouched ? (b.dataset.model === model && !isDefault) : isDefault;
      b.classList.toggle('sel', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      if (on) picked = b;
    });
    const labelEl = document.getElementById('nt-model-label');
    if (labelEl) {
      // Default state must show the RESOLVED named model (e.g. "Sonnet 4.5"), never the
      // bare word "Default" — the founder should see which model actually runs.
      if (!modelTouched || !picked) labelEl.textContent = modelLabelMap()[officeDefaultModel] || officeDefaultModel || 'Default';
      else { const ml = picked.querySelector('.m-label'); labelEl.textContent = (ml && ml.textContent.trim()) || 'Model'; }
    }
    const cap = document.getElementById('cap-model'); if (cap) cap.classList.toggle('set', !!modelTouched);
    if (modelHelp) modelHelp.innerHTML = 'Uses your Default Model from Settings (<b>' + (modelLabelMap()[officeDefaultModel] || officeDefaultModel || 'Default') + '</b>) unless you pick one here.';
  }
  // Pull the real Default Model once at load, and again whenever the modal opens, so the
  // segmented control never shows a stale/hardcoded choice (was hardcoded to Opus — the
  // "new tasks always use Opus" bug — even when the founder had set a different default).
  function refreshOfficeDefaultModel() {
    return fetch('/api/config', { cache: 'no-store' }).then((r) => r.json()).then((r) => {
      const cfg = (r && r.config) || {};
      officeDefaultModel = tierToId(cfg.models && cfg.models.worker) || defaultModelId();
      try { if (window.__paintComposerModel) window.__paintComposerModel(); } catch (e) { /* */ }
    }).catch(() => { /* keep previous/fallback */ });
  }
  refreshOfficeDefaultModel();
  const goalInput = document.getElementById('goal-input');
  const repeatInput = document.getElementById('repeat-input');
  const teamChips = document.getElementById('team-chips');
  const teamArea = document.getElementById('team-area');
  const teamModeSeg = document.getElementById('team-mode-seg');
  const teamNote = document.getElementById('team-note');
  const launchBtn = document.getElementById('launch-btn');
  const launchNote = document.getElementById('launch-note');

  let ROLES = {};           // roleKey -> {role, cat, blurb, skills, instruction, customized}
  let INSTALLED_SKILLS = []; // every /skill installed on this machine — the customize picker's source
  let team = [];            // the staffing preview — auto-assigned, then editable
  let teamEdited = false;   // once the founder adds/removes, stop auto-clobbering
  let teamMode = null;      // null | 'auto' | 'manual' — set once the founder picks how to staff
  let permMode = 'bypassPermissions';  // default: AUTO — the team just gets it done
  let classifySeq = 0;
  let addMode = null; // { sid } when adding a task to an existing cubicle
  let contextFiles = []; // absolute file paths attached as context in New Task
  // New Task one-box attachments — mirrors the channel composer's attach UX (📎 pick,
  // paste a screenshot, drag-drop). [{ id, name, path, kind, previewUrl, status }].
  let taskAttachments = [];
  let taskAttachSeq = 0;
  const DIR_PLACEHOLDER_DEFAULT = dirInput.placeholder; // the static "type a path" hint — never a real folder
  let officeDefaultDir = ''; // captured once from /api/roles
  let defaultWorkDir = '';   // safe founder-facing default folder (~/Documents/Office Work)
  let officeRepoDir = '';    // the office's OWN source tree — never a default target
  let folderRecentList = []; try { folderRecentList = JSON.parse(localStorage.getItem('recentFolders') || '[]'); } catch { /* */ }
  // The founder's LAST actively-selected folder, persisted across sessions. On open we
  // auto-select it (chip shows its name); if none/empty we fall back to the Default folder.
  let lastFolder = ''; try { lastFolder = localStorage.getItem('lastFolder') || ''; } catch { /* */ }
  // True the moment the founder ACTIVELY chooses a folder (picker "Use", recent menu,
  // "start here", or typing a path). The chip must then show that folder's NAME even when
  // it happens to equal safeDefaultDir() — because the New Task modal PRE-FILLS dir-input
  // with the newest recent folder and the picker OPENS INTO it, so the founder's most
  // natural pick (the folder already shown) equals the "default" and was wrongly re-labelled
  // "Default folder" every time. Reset to false only in resetModal / clear (the pre-fill state).
  let folderPicked = false;
  // Is this path inside the office's own repo? Such a folder must never be the default
  // (a vague task in bypass mode could damage the product itself); still choosable by hand.
  const isOfficeRepo = (p) => !!officeRepoDir && (p === officeRepoDir || String(p || '').startsWith(officeRepoDir + '/'));
  // The folder a fresh New Task should target: newest SAFE recent, else the safe work dir.
  const safeDefaultDir = () => (folderRecentList.find((p) => !isOfficeRepo(p)) || defaultWorkDir || officeDefaultDir || '');
  // Does this folder still exist on disk? (Browser can't touch fs — ask the same /api/fs
  // the picker uses; a listable dir returns { path }, a gone/renamed one throws server-side.)
  async function dirExists(p) {
    p = String(p || '').trim(); if (!p) return false;
    try { const r = await (await fetch('/api/fs?path=' + encodeURIComponent(p), { cache: 'no-store' })).json(); return !!(r && r.path && !r.error); }
    catch { return false; }
  }
  // Drop a persisted lastFolder that no longer exists so we never auto-select a gone path.
  if (lastFolder) dirExists(lastFolder).then((ok) => { if (!ok) { lastFolder = ''; try { localStorage.removeItem('lastFolder'); } catch (e) { /* */ } } });


  async function ensureRoles() {
    if (Object.keys(ROLES).length) return;
    try {
      const r = await (await fetch('/api/roles')).json();
      ROLES = r.roles || {};
      INSTALLED_SKILLS = r.installedSkills || [];
      if (r.defaultDir) officeDefaultDir = r.defaultDir;
      if (r.defaultWorkDir) defaultWorkDir = r.defaultWorkDir;
      if (r.officeRepoDir) officeRepoDir = r.officeRepoDir;
      if (!dirInput.value) dirInput.placeholder = defaultWorkDir || r.defaultDir || dirInput.placeholder;
      // First modal open runs resetModal BEFORE this async fetch resolves, so its default
      // was computed with officeRepoDir still empty and may point at the office's own repo.
      // Correct an empty OR unsafe (office-repo) auto-default now that we know the repo path.
      const cur = dirInput.value.trim();
      if (!overlay.classList.contains('hidden') && (!cur || isOfficeRepo(cur))) {
        dirInput.value = safeDefaultDir(); renderFolderPill();
      }
    } catch { /* offline */ }
  }

  /* ---------- the one box: a plain auto-growing textarea ---------- */
  // One prominent text box, no toolbar. Enter sends, Shift+Enter is a newline. The value
  // is already a clean plain string — nothing to sanitise downstream.
  function getTaskText() { return (taskInput.value || '').trim(); }
  function setTaskText(text) { taskInput.value = text || ''; autoGrowTask(); }
  function autoGrowTask() { const floor = 66; taskInput.style.height = 'auto'; taskInput.style.height = Math.min(240, Math.max(floor, taskInput.scrollHeight)) + 'px'; }
  taskInput.addEventListener('input', () => { autoGrowTask(); updateLaunchNote(); scheduleTeamPreview(); });
  // Enter submits the task; Shift+Enter drops a newline (like a chat composer).
  taskInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!launchBtn.disabled) launchBtn.onclick(); }
  });

  // Live staffing preview (Fix 2): a small, read-only reassurance line under the box —
  // "→ Copywriter & Designer will take this." Fires ~400ms after the founder pauses
  // typing (debounced, not per-keystroke), calls the fast keyword classify. Read-only:
  // the faint "Change" affordance (hover only) is the sole knob, and it opens the manual
  // picker in More options. Reflects the server's pick honestly — it is a signal, not a knob.
  const teamPreview = document.getElementById('team-preview');
  const TEAM_EMPTY = 'Start typing — I’ll line up the right people.';
  const TEAM_THINKING = 'Working out who’s best…';
  let previewTimer = null, previewSeq = 0, previewRoster = [];
  function previewEmptyState() {
    if (!teamPreview) return;
    teamPreview.innerHTML = `<span class="tp-empty">${TEAM_EMPTY}</span>`;
    teamPreview.classList.remove('hidden');
  }
  function scheduleTeamPreview() {
    if (!teamPreview) return;
    if (addMode || teamMode) { teamPreview.classList.add('hidden'); return; } // add-work inherits; manual pick takes over
    const task = getTaskText();
    clearTimeout(previewTimer);
    if (!task || task.length < 6) { previewRoster = []; previewSeq++; previewEmptyState(); return; }
    previewTimer = setTimeout(runTeamPreview, 400);   // debounce ~400ms after a typing pause
  }
  function runTeamPreview() {
    if (!teamPreview || teamMode) { if (teamPreview) teamPreview.classList.add('hidden'); return; }
    const task = getTaskText();
    if (!task || task.length < 6) { previewEmptyState(); return; }
    const seq = ++previewSeq;
    teamPreview.innerHTML = `<span class="team-loading">${TEAM_THINKING}</span>`;
    teamPreview.classList.remove('hidden');
    fetch('/api/classify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ task, fast: true }) })
      .then((r) => r.json()).then((r) => {
        if (seq !== previewSeq || teamMode) return;
        const fullRoster = r.roster || [];
        const shown = fullRoster.filter((t) => t.cat !== 'lead' && t.cat !== 'review'); // hide always-on Founder/Reviewer scaffolding from the reassurance line
        const roster = shown.length ? shown : fullRoster;
        if (!roster.length) { teamPreview.classList.add('hidden'); return; } // classify failed → silently hide; Send still works
        previewRoster = fullRoster;
        const names = roster.map((t) => `<b>${escapeHtml(t.role)}</b>`);
        let line;
        if (names.length === 1) line = `Sounds like a job for ${names[0]} — I’ll send it over.`;
        else if (names.length === 2) line = `Sounds like ${names[0]} & ${names[1]} — I’ll send it over.`;
        else line = `Sounds like ${names[0]}, ${names[1]} & a couple more — I’ll send it over.`;
        teamPreview.innerHTML = `<span class="tp-lead-line">${line}</span>` +
          `<button type="button" class="tp-edit" id="tp-edit" title="Not right? Pick the team yourself.">not them?</button>`;
        teamPreview.classList.remove('hidden');
        const ed = document.getElementById('tp-edit');
        if (ed) ed.onclick = () => {
          setTeamMode('manual'); teamEdited = true;
          team = fullRoster.map((t) => ({ roleKey: t.roleKey, count: 1 })); renderTeam();
          // The picker lives in the hidden legacy block by default — lift it into the
          // composer on demand so "not them?" actually surfaces a usable picker.
          const area = document.getElementById('team-area');
          if (area && teamPreview.parentNode) {
            teamPreview.parentNode.insertBefore(area, teamPreview.nextSibling);
            area.classList.remove('hidden'); area.classList.add('team-inline');
          }
          teamPreview.classList.add('hidden'); // the picker replaces the auto line
        };
      }).catch(() => { if (seq === previewSeq) teamPreview.classList.add('hidden'); });
  }

  // Auto-assigned, but editable — the founder can drop or add specialists.
  function renderTeam() {
    const chips = team.map((t) => {
      const reg = ROLES[t.roleKey]; if (!reg) return '';
      return `<span class="chip" data-key="${t.roleKey}"><span class="dot cat-${reg.cat}"></span>` +
        `<span class="role">${reg.icon ? reg.icon + ' ' : ''}${escapeHtml(reg.role)}</span>` +
        `<span class="rm" title="Remove">✕</span></span>`;
    }).join('');
    const avail = Object.entries(ROLES).filter(([k]) => !team.some((t) => t.roleKey === k));
    const opts = avail.map(([k, reg]) => `<option value="${k}">${escapeHtml((reg.icon ? reg.icon + ' ' : '') + reg.role)}</option>`).join('');
    const addSel = avail.length ? `<select class="team-add" title="Add a specialist"><option value="">＋ Add</option>${opts}</select>` : '';
    const reset = teamEdited ? `<button type="button" class="team-reset" title="Reset to auto-assigned">↻ auto</button>` : '';
    teamChips.innerHTML = chips + addSel + reset;
    teamChips.querySelectorAll('.chip .rm').forEach((rm) => {
      rm.onclick = () => { const key = rm.closest('.chip').dataset.key; team = team.filter((t) => t.roleKey !== key); teamEdited = true; renderTeam(); };
    });
    const sel = teamChips.querySelector('.team-add');
    if (sel) sel.onchange = () => { const k = sel.value; if (k && !team.some((t) => t.roleKey === k)) { team.push({ roleKey: k, count: 1 }); teamEdited = true; renderTeam(); } };
    const rst = teamChips.querySelector('.team-reset');
    if (rst) rst.onclick = () => {
      teamEdited = false; teamMode = null; team = [];
      teamModeSeg.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
      teamArea.classList.add('hidden');            // collapse the inline picker
      teamPreview.classList.remove('hidden');
      runTeamPreview();                            // back to the quiet auto line
    };
    updateTeamNote();
    updateLaunchNote();
  }
  function updateTeamNote() {
    if (!teamNote) return;
    teamNote.textContent = teamEdited
      ? (teamMode === 'manual' ? 'Your picks — add more with ＋ or remove with ✕.' : 'Auto-assigned, then edited — add with ＋, remove with ✕, or ↻ auto to reset.')
      : 'Auto-assigned from your task — remove anyone with ✕ or add a specialist with ＋.';
  }
  function setTeamMode(mode) {
    teamMode = mode;
    teamModeSeg.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    teamArea.classList.remove('hidden');
  }
  teamModeSeg.querySelectorAll('.seg-btn').forEach((b) => {
    b.onclick = () => {
      setTeamMode(b.dataset.mode);
      if (b.dataset.mode === 'auto') { teamEdited = false; classify(); }
      else { teamEdited = true; team = []; renderTeam(); }
    };
  });

  // Team is generated ONLY on demand — clicking Auto-assign — never on every
  // keystroke. Keeps typing free of background LLM calls (token-lean by design).
  function classify() {
    const task = getTaskText();
    if (!task) { team = []; renderTeam(); return; }
    const seq = ++classifySeq;
    teamChips.innerHTML = '<span class="team-loading">🪄 Assigning your team…</span>';
    if (teamNote) teamNote.textContent = '';
    api('/api/classify', { task }).then((r) => {
      if (seq !== classifySeq) return;
      team = (r.team || []).map((t) => ({ roleKey: t.roleKey, count: t.count }));
      renderTeam();
    }).catch(() => { if (seq === classifySeq) renderTeam(); });
  }

  function updateLaunchNote() {
    const has = !!getTaskText();
    if (addMode) {
      launchNote.textContent = has
        ? 'Goes to this same worker — runs now if they’re free, otherwise lines up next.'
        : 'What else should this worker do?';
      launchBtn.textContent = 'Send to Team';
      launchBtn.disabled = !has;
      return;
    }
    const rep = repeatInput.value !== 'once' ? ` · repeats ${repeatInput.value}` : '';
    launchNote.textContent = has
      ? `Opens a workspace and staffs it automatically${rep}.`
      : 'Describe the task — the office staffs it for you.';
    launchBtn.textContent = repeatInput.value !== 'once' ? 'Schedule ▸' : 'Send to Team';
    launchBtn.disabled = !has;
    // Never launch mid-upload — the file paths aren't ready yet, so gate the button.
    if (has && taskAttachments.some((a) => a.status === 'uploading')) {
      launchBtn.disabled = true;
      launchNote.textContent = 'Just finishing your upload…';
    }
  }

  // New Task is an in-page view (like "New chat" in Claude): opening it REPLACES the
  // main column with the composer; closing returns to wherever the founder came from.
  var newtaskReturnTo = 'floor';
  function openModal() {
    ensureRoles();
    if (curView !== 'newtask') newtaskReturnTo = (curView === 'founder') ? 'founder' : 'floor';
    showView('newtask');
    setTimeout(() => taskInput.focus(), 30);
  }
  function closeModal() { if (curView === 'newtask') showView(newtaskReturnTo === 'founder' ? 'founder' : 'floor'); }
  // The extra fields that only make sense when opening a NEW cubicle. Adding work
  // to an existing worker hides all of these — it inherits the cubicle's own settings.
  const NEWTASK_ONLY = ['more-settings-details'];
  function resetModal() {
    addMode = null;
    document.getElementById('modal-title').textContent = 'Let’s get something done';
    NEWTASK_ONLY.forEach((id) => document.getElementById(id).classList.remove('hidden'));
    taskInput.placeholder = 'What do you need done? Say it like you’d tell a coworker.';
    launchBtn.textContent = 'Send to Team';
    setTaskText(''); goalInput.value = '';
    modelValue = officeDefaultModel;
    modelTouched = false;
    paintModelSeg(modelValue);
    refreshOfficeDefaultModel().then(() => { if (!modelTouched) { modelValue = officeDefaultModel; paintModelSeg(modelValue); } });
    setWorkMode('handle'); // default work-mode = "Get to Work" (autonomous; still pauses before anything goes out)
    document.getElementById('more-settings-details').open = false;
    previewSeq++; previewRoster = []; previewEmptyState(); // reset the staffing preview to its empty state
    repeatInput.value = 'once'; syncRepeatSeg(); // keep the visible Repeat pills in sync with the reset
    try { if (window.__ntRefreshBarLabels) window.__ntRefreshBarLabels(); } catch (e) { /* */ } // mirror model/repeat into the compact bar labels
    document.getElementById('live-toggle').checked = false;   // live chat off by default
    document.getElementById('remote-toggle').checked = true;  // remote control on by default
    contextFiles = []; renderContextChips(); document.getElementById('dir-filecount').textContent = '';
    taskAttachments = []; renderTaskAttachChips();
    team = []; teamEdited = false; teamMode = null; permMode = 'acceptEdits';
    teamArea.classList.add('hidden');
    teamModeSeg.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    const ph = dirInput.placeholder || '';
    // Auto-select the LAST selected folder (persisted). Mark it picked so the chip shows
    // its real NAME. If there's no safe last folder, fall back to the Default folder
    // (folderPicked stays false → chip reads "Default project").
    const last = (lastFolder && !isOfficeRepo(lastFolder)) ? lastFolder : '';
    const applyDefaultFolder = () => {
      dirInput.value = safeDefaultDir() || (ph !== DIR_PLACEHOLDER_DEFAULT ? ph : '');
      folderPicked = false; // pre-fill is the "default" state until the founder picks
      renderFolderPill();
    };
    if (last) {
      dirInput.value = last;
      folderPicked = true;
      renderFolderPill();
      // Validate the persisted path still exists; if it's gone (deleted/renamed), drop it
      // and fall back to Default — but only if the founder hasn't already typed something.
      dirExists(last).then((ok) => {
        if (!ok) {
          lastFolder = ''; try { localStorage.removeItem('lastFolder'); } catch (e) { /* */ }
          if (dirInput.value === last) applyDefaultFolder();
        }
      });
    } else {
      applyDefaultFolder();
    }
    document.getElementById('assemble-overlay').classList.add('hidden');
    { const ar = document.getElementById('assemble-roster'); if (ar) { ar.innerHTML = ''; ar.classList.remove('all-in'); } }
    renderTeam(); updateLaunchNote();
  }
  // Add work to an existing cubicle: just "what else should they do?" — same session,
  // inherits its settings; queues if busy, runs now if free. No new session, no naming.
  function openAddTask(sid) {
    resetModal();
    const nm = (cubById.get(sid) || {}).name || 'this worker';
    addMode = { sid };
    document.getElementById('modal-title').textContent = 'Add task · ' + nm;
    NEWTASK_ONLY.forEach((id) => document.getElementById(id).classList.add('hidden'));
    taskInput.placeholder = 'e.g. Now also draft the FAQ section, then a short summary';
    launchBtn.textContent = 'Send to Team';
    if (teamPreview) teamPreview.classList.add('hidden'); // add-work inherits the desk's team
    openModal();
    updateLaunchNote();
  }

  document.getElementById('new-task-btn').onclick = () => { resetModal(); openModal(); };
  document.getElementById('modal-close').onclick = closeModal;
  document.getElementById('cancel-btn').onclick = closeModal;
  // Empty-state example chips → open New Task prefilled, auto-assigned.
  document.querySelectorAll('.empty-examples .ex-chip').forEach((chip) => {
    chip.onclick = () => { resetModal(); openModal(); setTaskText(chip.textContent); scheduleTeamPreview(); updateLaunchNote(); };
  });
  // NOTE: no backdrop-click-to-close. New Task is a full in-page view, so the empty
  // area below the composer is dead space — clicking it must do NOTHING. (A backdrop
  // handler here routed empty clicks through closeModal → showView('floor') → Activity,
  // i.e. clicking anywhere below the box jumped the founder to the Activity view.)
  // Close is the ← button and Escape only.
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !overlay.classList.contains('hidden')) closeModal(); });

  dirInput.addEventListener('input', () => { folderPicked = true; renderFolderPill(); updateLaunchNote(); });

  /* ---------- folder quick-actions: start / recent / search + the pill ---------- */
  function renderFolderPill() {
    const v = dirInput.value.trim();
    // The visible chip in the New Tasks pickers row: show "Default folder" only when the
    // folder really is the default; the moment the founder picks another, show its name so
    // they can see the change took. (Was hard-coded to "Default folder" and never updated.)
    { const tag = document.getElementById('nt-folder-tag');
      const cap = document.getElementById('cap-project');
      const def = (safeDefaultDir() || defaultWorkDir || officeDefaultDir || '').trim();
      // Once the founder has actively picked a folder, ALWAYS show its name — never fall
      // back to the generic "Default project" label just because the path equals the
      // pre-filled/most-recent folder (that false-match was the "chip stuck on Default" bug).
      const isDefault = !v || (!folderPicked && v === def);
      if (tag) {
        if (isDefault) {
          tag.textContent = 'Default project';
          tag.classList.remove('is-custom');
          tag.removeAttribute('title');
        } else {
          const name = v.split('/').filter(Boolean).pop() || v;
          tag.textContent = name;
          tag.classList.add('is-custom');
          tag.title = v;
          // Remember this active pick so the next New Task auto-selects it.
          lastFolder = v; try { localStorage.setItem('lastFolder', v); } catch (e) { /* */ }
        }
      }
      if (cap) cap.classList.toggle('set', !isDefault);
      // Reflect the current pick + default path inside the Project popover.
      const defSub = document.getElementById('nt-default-dir'); if (defSub && def) defSub.textContent = def;
      try { if (window.__ntSyncProjectMenu) window.__ntSyncProjectMenu(); } catch (e) { /* */ }
    }
    const pill = document.getElementById('folder-pill');
    const fl = document.getElementById('files-link');
    if (fl) {
      // Always show the actual working folder + a clear Change — WYSIWYG, and prominent.
      const name = v ? (v.split('/').filter(Boolean).pop() || v) : 'your workspace';
      fl.innerHTML = '📁 <span class="fl-lead">Working folder:</span> <b class="fl-name">' + escapeHtml(name) + '</b><span class="fl-change">Change</span>';
      fl.title = v || 'Default workspace';
    }
    if (!v) { pill.classList.add('hidden'); return; }
    let shown = v;
    if (v.length > 40) {
      const parts = v.split('/').filter(Boolean);
      shown = parts.length > 1 ? '…/' + parts.slice(-2).join('/') : v;
    }
    document.getElementById('folder-pill-path').textContent = shown;
    pill.classList.remove('hidden');
  }
  let folderUseCounts = {}; try { folderUseCounts = JSON.parse(localStorage.getItem('folderUseCounts') || '{}'); } catch { /* */ }
  function pushRecentFolder(p) {
    p = String(p || '').trim(); if (!p) return;
    folderRecentList = [p, ...folderRecentList.filter((x) => x !== p)].slice(0, 8);
    try { localStorage.setItem('recentFolders', JSON.stringify(folderRecentList)); } catch { /* */ }
    folderUseCounts[p] = (folderUseCounts[p] || 0) + 1;
    try { localStorage.setItem('folderUseCounts', JSON.stringify(folderUseCounts)); } catch { /* */ }
  }
  // Most-used folders for the picker's quick-pick tiles: count desc, tie-break by recency.
  function topFolders() {
    const counted = Object.keys(folderUseCounts);
    if (!counted.length) return folderRecentList.slice(0, 4);
    return counted
      .sort((a, b) => (folderUseCounts[b] - folderUseCounts[a]) || (folderRecentList.indexOf(a) - folderRecentList.indexOf(b)))
      .slice(0, 4);
  }
  function renderFolderRecentMenu() {
    const menu = document.getElementById('folder-recent-menu');
    if (!folderRecentList.length) { menu.innerHTML = '<div class="folder-recent-empty">No recent folders yet</div>'; return; }
    menu.innerHTML = folderRecentList.map((p) => {
      const base = p.split('/').filter(Boolean).pop() || p;
      return `<div class="folder-recent-item" data-path="${escapeHtml(p)}" title="${escapeHtml(p)}"><b>${escapeHtml(base)}</b><span>${escapeHtml(p)}</span></div>`;
    }).join('');
  }
  function onFolderRecentOutsideClick(e) { if (!e.target.closest('.folder-recent-wrap')) closeFolderRecentMenu(); }
  function closeFolderRecentMenu() {
    document.getElementById('folder-recent-menu').classList.add('hidden');
    document.removeEventListener('click', onFolderRecentOutsideClick);
  }
  document.getElementById('folder-pill-clear').onclick = () => { dirInput.value = ''; folderPicked = false; renderFolderPill(); updateLaunchNote(); };
  document.getElementById('folder-start-btn').onclick = () => {
    const ph = dirInput.placeholder || '';
    dirInput.value = defaultWorkDir || officeDefaultDir || (ph !== DIR_PLACEHOLDER_DEFAULT ? ph : '');
    folderPicked = true; renderFolderPill(); updateLaunchNote();
  };
  document.getElementById('folder-recent-btn').onclick = () => {
    const menu = document.getElementById('folder-recent-menu');
    if (!menu.classList.contains('hidden')) { closeFolderRecentMenu(); return; }
    renderFolderRecentMenu();
    menu.classList.remove('hidden');
    setTimeout(() => document.addEventListener('click', onFolderRecentOutsideClick), 0);
  };
  document.getElementById('folder-recent-menu').addEventListener('click', (e) => {
    const item = e.target.closest('.folder-recent-item'); if (!item || !item.dataset.path) return;
    dirInput.value = item.dataset.path; folderPicked = true; renderFolderPill(); updateLaunchNote(); closeFolderRecentMenu();
  });
  // #folder-search-btn now toggles the Project capsule popover (wired in wireCapsules);
  // the popover's Browse… row opens the full folder picker.
  { const fb = document.getElementById('folder-browse'); if (fb) fb.onclick = (e) => { e.stopPropagation(); const cap = document.getElementById('cap-project'); if (cap) cap.classList.remove('open'); openFolderPicker(dirInput); }; }

  // Model capsule rows: "Default" clears the explicit pick (submit omits model → office
  // default applies); any tier row sets an explicit, engine-sourced model id.
  if (modelSeg) modelSeg.querySelectorAll('.cap-opt').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.tier === '__default__') { modelTouched = false; modelValue = officeDefaultModel; }
      else { modelTouched = true; modelValue = b.dataset.model || modelIdByTier(b.dataset.tier) || modelValue; }
      paintModelSeg(modelValue);
      const cap = document.getElementById('cap-model'); if (cap) cap.classList.remove('open');
      const tr = document.getElementById('nt-model-trigger'); if (tr) tr.setAttribute('aria-expanded', 'false');
    };
  });

  /* ---------- THE one work-mode control: "How should we work on this?" ----------
   * Three founder-facing choices, each quietly sets the three underlying switches
   * (work style `mode`, `permissionMode`, and the `needsApproval` gate). One control,
   * shown identically here and in the channel bar. Default = "Get to Work". */
  const WORKMODE = {
    plan:   { mode: 'justdoit',   permissionMode: 'plan',              needsApproval: true  },
    check:  { mode: 'workwithme', permissionMode: 'bypassPermissions', needsApproval: true  },
    handle: { mode: 'justdoit',   permissionMode: 'bypassPermissions', needsApproval: false },
    // Chat first: opens the channel in sticky chat mode, nothing gets built until "go".
    // The submit block special-cases this (sets chatFirst, skips the other three switches).
    chat:   { mode: 'justdoit',   permissionMode: 'plan',              needsApproval: false, chatFirst: true },
  };
  // Only two work-mode buttons are shown in the New Task modal now ("Get to Work" = handle
  // (autonomous), "Brainstorm Together" = chat). Arrow-key nav must cycle only the buttons
  // that exist, else it focuses a removed pill. WORKMODE (plan/check) stays intact for other callers.
  const WORKMODE_ORDER = ['handle', 'chat'];
  let taskMode = 'justdoit';     // work style for the submit payload (`mode`)
  let workMode = 'handle';       // which of the pills is chosen
  function setWorkMode(m) {
    if (!WORKMODE[m]) m = 'handle';
    workMode = m;
    const map = WORKMODE[m];
    taskMode = map.mode;
    permMode = map.permissionMode;
    // keep the hidden back-compat #approval-toggle in sync (submit still reads it)
    const at = document.getElementById('approval-toggle'); if (at) at.checked = map.needsApproval;
    const p = document.getElementById('workmode-picker'); if (!p) return;
    let lbl = '';
    p.querySelectorAll('.cap-opt').forEach((b) => {
      const on = b.dataset.work === m;
      b.classList.toggle('sel', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      if (on) { const t = b.querySelector('.lead span'); lbl = (t && t.textContent.trim()) || b.textContent.trim(); }
    });
    const val = document.getElementById('nt-mode-val'); if (val && lbl) val.textContent = lbl;
  }
  (function wireWorkMode() {
    const p = document.getElementById('workmode-picker'); if (!p) return;
    p.querySelectorAll('.cap-opt').forEach((b) => {
      b.onclick = () => {
        setWorkMode(b.dataset.work);
        const cap = document.getElementById('cap-mode'); if (cap) cap.classList.remove('open');
        const tr = document.getElementById('workmode-trigger'); if (tr) tr.setAttribute('aria-expanded', 'false');
      };
    });
  })();

  /* ---------- "Work from my files": a quiet link that ONLY on tap opens the existing
   * folder picker (#fs-overlay). Not shown expanded by default. renderFolderPill() reflects a
   * chosen custom folder back onto the link text. */
  (function wireFilesLink() {
    const fl = document.getElementById('files-link'); if (!fl) return;
    fl.onclick = () => openFolderPicker(dirInput);
  })();

  /* ---------- New Task attachments: 📎 pick, paste a screenshot, drag-drop ----------
   * Same proven pattern as the channel composer. Files stage on the server (no cabin
   * yet); on launch they're carried through as contextFiles and adopted into the new
   * cabin's folder. Image chips show a thumbnail; everything else a plain 📎 + name. */
  const taskAttachChips = document.getElementById('task-attach-chips');
  function renderTaskAttachChips() {
    if (!taskAttachChips) return;
    taskAttachChips.classList.toggle('hidden', !taskAttachments.length);
    taskAttachChips.innerHTML = taskAttachments.map((a) => {
      const thumb = a.previewUrl ? `<img class="ch-attach-thumb" src="${a.previewUrl}" alt="">` : `<span class="ch-attach-ic">${FILE_IC[a.kind] || '📎'}</span>`;
      const state = a.status === 'uploading' ? '<span class="ch-attach-status">adding…</span>' : a.status === 'error' ? '<span class="ch-attach-status err">didn’t upload</span>' : '';
      return `<span class="ch-attach-chip" data-id="${a.id}">${thumb}<span class="ch-attach-name">${escapeHtml(a.name)}</span>${state}<span class="ch-attach-rm" data-rm="${a.id}">✕</span></span>`;
    }).join('');
    taskAttachChips.querySelectorAll('[data-rm]').forEach((b) => {
      b.onclick = () => { const id = b.getAttribute('data-rm'); taskAttachments = taskAttachments.filter((a) => a.id !== id); renderTaskAttachChips(); updateLaunchNote(); };
    });
  }
  function uploadTaskAttachment(blob, name) {
    const id = 'tatt' + (taskAttachSeq++);
    const isImg = /^image\//.test(blob.type || '');
    const item = { id, name, path: null, kind: isImg ? 'image' : 'file', previewUrl: isImg ? URL.createObjectURL(blob) : null, status: 'uploading' };
    taskAttachments.push(item);
    renderTaskAttachChips(); updateLaunchNote();
    fetch('/api/task/attach?name=' + encodeURIComponent(name), {
      method: 'POST', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob,
    }).then((r) => r.json()).then((r) => {
      const it = taskAttachments.find((a) => a.id === id); if (!it) return;
      if (r && r.ok) { it.path = r.path; it.kind = r.kind || it.kind; it.status = 'ready'; }
      else { it.status = 'error'; }
      renderTaskAttachChips(); updateLaunchNote();
    }).catch(() => { const it = taskAttachments.find((a) => a.id === id); if (it) { it.status = 'error'; renderTaskAttachChips(); updateLaunchNote(); } });
  }
  (function wireTaskAttach() {
    const btn = document.getElementById('task-attach-btn');
    const input = document.getElementById('task-attach-input');
    if (btn && input) {
      btn.onclick = () => input.click();
      input.addEventListener('change', (e) => { [...(e.target.files || [])].forEach((f) => uploadTaskAttachment(f, f.name)); e.target.value = ''; });
    }
    // Paste a screenshot straight into the box — the zero-friction path (Cmd+V).
    taskInput.addEventListener('paste', (e) => {
      const items = [...((e.clipboardData && e.clipboardData.items) || [])];
      const imgItem = items.find((it) => it.kind === 'file' && /^image\//.test(it.type));
      if (!imgItem) return; // no image on clipboard — let normal text paste through
      e.preventDefault();
      const blob = imgItem.getAsFile(); if (!blob) return;
      const ext = (imgItem.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');
      uploadTaskAttachment(blob, 'Screenshot ' + new Date().toLocaleString().replace(/[/,:]/g, '-') + '.' + ext);
    });
    // Drag-drop onto the box — nice-to-have, kept simple.
    ['dragover', 'dragenter'].forEach((ev) => taskInput.addEventListener(ev, (e) => { e.preventDefault(); taskInput.classList.add('drop-hot'); }));
    ['dragleave', 'dragend'].forEach((ev) => taskInput.addEventListener(ev, () => taskInput.classList.remove('drop-hot')));
    taskInput.addEventListener('drop', (e) => {
      e.preventDefault(); taskInput.classList.remove('drop-hot');
      [...((e.dataTransfer && e.dataTransfer.files) || [])].forEach((f) => uploadTaskAttachment(f, f.name));
    });
  })();

  launchBtn.onclick = () => {
    const task = getTaskText();
    if (!task) return;
    launchBtn.disabled = true;
    launchBtn.textContent = addMode ? 'Adding…' : 'Sending it over…';
    launchNote.textContent = addMode ? 'Adding…' : 'Launching…';
    const retryLabel = () => { launchBtn.textContent = addMode ? 'Send to Team' : 'Send again'; };
    const done = (r) => {
      if (r && r.ok) {
        // Go STRAIGHT from the assembling overlay into the new channel. Do NOT route via
        // closeModal() first — that ran showView('floor'→activity), flashing the Activity
        // view (half-screen bg) between the overlay and the channel. openChannel()'s
        // showView('channel') hides the New Tasks view itself, so nothing intermediate paints.
        // Chat-first tasks additionally get sticky chat mode ON so the founder's opening
        // text reads as a question and nothing gets built until they say go.
        if (r.task && r.task.sessionId) {
          const sid = r.task.sessionId;
          if (r.task.chatFirst) saveChatMode(sid, true);
          openChannel(sid);
          if (r.task.chatFirst) setTimeout(() => { try { setAskMode(true); chInput.focus(); } catch (e) { /* */ } }, 90);
        } else {
          closeModal(); // no channel to land in → just return to the prior view
        }
        tick();
      }
      else { launchNote.textContent = 'Error: ' + friendlyError((r && r.error) || 'failed'); launchBtn.disabled = false; retryLabel(); }
    };
    const fail = (e) => { launchNote.textContent = 'Error: ' + friendlyError(e.message); launchBtn.disabled = false; retryLabel(); };
    if (addMode) {
      const sid = addMode.sid, c0 = cubById.get(sid) || {}, nm = c0.name || 'the channel';
      api('/api/task/add', { sessionId: sid, task, text: task }).then((r) => {
        if (r && r.ok) {
          if (r.waiting) { infoToast('➕', nm + ' will pick this up', 'Lined up — starts as soon as it’s free'); }
          else { resumeGuard.set(sid, Date.now() + 6000); infoToast('▶️', nm + ' is on it', 'Picking up your new work now'); }
          closeModal();
          if (lastOfficeData) render(lastOfficeData);
          tick();
        } else done(r);
      }).catch(fail);
    } else {
      // Minimal payload (Fix 1 seam): just the text, plus ONLY the options the founder
      // actually changed in More options. The server defaults model / permission / folder /
      // team when they're omitted. `task` is kept as a back-compat alias alongside `text`.
      const teamKeys = team.map((t) => t.roleKey).filter(Boolean);
      const dir = dirInput.value.trim();
      const body = { text: task, task };
      // ALWAYS send the shown/picked folder (WYSIWYG). Omitting it when it merely matched a
      // guessed default let the SERVER invent a random per-task folder — the "folder isn't working" bug.
      if (dir) body.dir = dir;
      // Only send model when the founder explicitly picked one in this modal — otherwise
      // omit it so the server applies the office's live Default Model setting (was buggy:
      // this used to compare against a hardcoded 'claude-opus-4-8' literal, which forced
      // every untouched task onto Opus whenever the client's stale snapshot of the real
      // default happened to equal Opus's own id in the comparison's inverse case).
      if (modelTouched && modelValue) body.model = modelValue;
      // ONE control → the underlying switches, per the work-mode table.
      const wm = WORKMODE[workMode] || WORKMODE.handle;
      if (wm.chatFirst) {
        // Chat first: no worker, no approval gate, no work-style — just open the channel
        // to chat. The server creates the cabin and waits for the founder to say go.
        body.chatFirst = true;
      } else {
        body.permissionMode = wm.permissionMode;
        if (wm.needsApproval) body.needsApproval = true;
        if (wm.mode === 'workwithme') body.mode = 'workwithme';
      }
      if (repeatInput.value && repeatInput.value !== 'once') body.repeat = repeatInput.value;
      const goal = goalInput.value.trim(); if (goal) body.goal = goal;
      if (teamKeys.length && (teamMode === 'manual' || teamEdited)) body.team = teamKeys;
      // Carry one-box attachments through as context files (merge, don't clobber any
      // folder-picked ones). Only 'ready' uploads have a server path — the launch gate
      // guarantees none are still uploading here.
      const readyAttachPaths = taskAttachments.filter((a) => a.status === 'ready' && a.path).map((a) => a.path);
      const allContext = [...new Set([...contextFiles, ...readyAttachPaths])];
      if (allContext.length) body.contextFiles = allContext;
      if (document.getElementById('live-toggle').checked) body.live = true;
      if (!document.getElementById('remote-toggle').checked) body.remote = false; // remote defaults ON
      // assemble animation: the founder's manual picks, else the live staffing preview roster.
      // GUARANTEE a non-empty, renderable roster so the founder never sees a blank flash:
      // keep only keys the client knows (ROLES), and fall back to the office's standard
      // starting crew if nothing survives (e.g. the preview hadn't computed yet).
      const ASSEMBLE_DEFAULT_KEYS = ['founder', 'engineer', 'designer', 'reviewer'];
      let roster = (teamKeys.length ? team : previewRoster.map((t) => ({ roleKey: t.roleKey })))
        .filter((t) => t && t.roleKey && ROLES[t.roleKey]);
      if (!roster.length) roster = ASSEMBLE_DEFAULT_KEYS.filter((k) => ROLES[k]).map((k) => ({ roleKey: k }));
      if (!roster.length) roster = ASSEMBLE_DEFAULT_KEYS.map((k) => ({ roleKey: k })); // last-ditch (ROLES not loaded)
      // Give each teammate a stable human name derived from their role key — the same
      // role always reads as the same person, so the assemble scene feels real.
      const AM_FIRST = ['Ada', 'Ravi', 'Mia', 'Leo', 'Sana', 'Kai', 'Noa', 'Ivan',
        'Zoe', 'Omar', 'Lena', 'Theo', 'Priya', 'Dev', 'Nora', 'Jude'];
      const AM_LAST = ['Vance', 'Okafor', 'Reyes', 'Halden', 'Sato', 'Moreau',
        'Bianchi', 'Costa', 'Nair', 'Frost', 'Adler', 'Quinn'];
      const assembleRoster = document.getElementById('assemble-roster');
      assembleRoster.classList.remove('all-in');
      assembleRoster.innerHTML = roster.map((t, i) => {
        const reg = ROLES[t.roleKey]; if (!reg) return '';
        const h = hashStr(t.roleKey);
        const first = AM_FIRST[h % AM_FIRST.length];
        const last = AM_LAST[(h >>> 4) % AM_LAST.length];
        const name = first + ' ' + last;
        const title = reg.role;
        const initials = (first[0] + last[0]).toUpperCase();
        const avatar = `<span class="fo-face" style="width:46px;height:46px">${pebbleSVG(CAT_COLOR[reg.cat] || CAT_COLOR.lead)}</span>`;
        return `<div class="am-card" style="animation-delay:${i * 180}ms">` +
          `<div class="am-av">${avatar}</div>` +
          `<div class="am-id"><span class="am-name">${escapeHtml(name)}</span>` +
          `<span class="am-role">${escapeHtml(title)}</span></div>` +
          `<span class="am-check" style="animation-delay:${i * 180 + 600}ms">✓</span></div>`;
      }).join('');
      // ---- Persistent honest loader gated on WORKER-LIVE readiness (not a fixed timer). ----
      const overlayEl = document.getElementById('assemble-overlay');
      const titleEl = document.getElementById('assemble-title');
      const rosterEl = document.getElementById('assemble-roster');
      const statusEl = document.getElementById('assemble-status');
      titleEl.textContent = 'Assembling your team…';
      overlayEl.classList.remove('hidden', 'leaving', 'stalled');
      rosterEl.classList.remove('settled', 'all-in');

      // MIN display: never transition before the entrance timeline (cards land) completes.
      const entranceMs = Math.max(1300, (roster.length - 1) * 180 + 1300);
      let entranceOver = false;
      const entranceDone = new Promise((res) => setTimeout(() => { entranceOver = true; res(); }, entranceMs));

      // Rotating honest status line — updates an ISOLATED node so the roster (avatars)
      // is NEVER re-mounted on tick (that was the flash bug). Crossfade out 200 / in 200.
      const LINES = ['Reviewing your request…', 'Assigning roles…', 'Briefing the team…',
        'Pulling the right context…', 'Drafting the plan…'];
      let lineIdx = 0, injectedAlmost = false, rotT = null;
      const statusStart = Date.now();
      statusEl.textContent = LINES[0];
      function swapStatus(next) {
        statusEl.classList.add('fade-out');
        setTimeout(() => { statusEl.textContent = next; statusEl.classList.remove('fade-out'); }, 200);
      }
      (function rotate() {
        rotT = setTimeout(function step() {
          let next;
          if (!injectedAlmost && Date.now() - statusStart > 20000) { injectedAlmost = true; next = 'Almost ready…'; }
          else { lineIdx = (lineIdx + 1) % LINES.length; next = LINES[lineIdx]; }
          swapStatus(next);
          rotT = setTimeout(step, 2800);
        }, 2800);
      })();

      // Start staggered avatar breathing once cards have settled.
      entranceDone.then(() => { if (!finished) rosterEl.classList.add('settled'); });

      // Failure after ~60s: stop breathing, calm retrying line.
      const stallT = setTimeout(() => {
        overlayEl.classList.add('stalled');
        if (rotT) clearTimeout(rotT); rotT = null;
        swapStatus('Hit a snag assembling — retrying');
      }, 60000);

      let finished = false, readyPollT = null, fallbackT = null;
      function cleanup() { if (rotT) clearTimeout(rotT); clearTimeout(stallT); clearTimeout(readyPollT); clearTimeout(fallbackT); }
      // Transition OUT: fade the WHOLE overlay (title + cards together) as one element,
      // keeping the title in the DOM the whole time so it's never orphaned.
      function transitionOut(r) {
        if (finished) return; finished = true; cleanup();
        titleEl.textContent = 'Your workspace is live.';
        rosterEl.classList.add('all-in');
        setTimeout(() => {
          // Hide the assembling overlay and open the channel in the SAME frame — no opacity
          // crossfade. The old .leaving fade dissolved the overlay while it was still inside
          // the New Tasks view, revealing the composer/chat box behind it for ~380ms (the
          // "temp chat box flashes in" glitch) before the view switched. Swapping straight to
          // the channel means the founder only ever sees: assembling → live → channel.
          overlayEl.classList.add('hidden');
          rosterEl.classList.remove('settled', 'all-in');
          done(r);
        }, 550); // hold "live." a beat, then go straight to the channel
      }
      function bail(r, err) { // not-ok / thrown → close overlay immediately, no live transition
        if (finished) return; finished = true; cleanup();
        overlayEl.classList.add('hidden'); rosterEl.classList.remove('settled', 'all-in');
        if (err) fail(err); else done(r);
      }
      // Readiness gate: poll the floor snapshot (cubById, refreshed by tick()/SSE) for this
      // task's channel going 'busy' (worker live) — or 'chat' for chat-first. First hit → out,
      // but never before the entrance timeline finishes (MIN display).
      function watchReady(sid, chatFirst) {
        (function poll() {
          if (finished) return;
          const c = cubById.get(sid);
          const live = c && (chatFirst ? (c.status === 'chat' || c.status === 'busy') : c.status === 'busy');
          if (live) { entranceDone.then(() => transitionOut(taskResult)); return; }
          readyPollT = setTimeout(poll, 250);
        })();
      }

      let taskResult = null;
      api('/api/task', body).then((r) => {
        if (dir) pushRecentFolder(dir);
        if (r && r.ok) { try { localStorage.setItem('fo_launched', '1'); } catch { /* */ } }
        taskResult = r;
        if (r && r.schedule) { // a recurring task was created → keep the topbar badge current
          fetch('/api/schedules', { cache: 'no-store' }).then((x) => x.json()).then((x) => refreshScheduledBadge(x.schedules || [])).catch(() => {});
        }
        if (r && r.ok && r.task && r.task.sessionId) {
          tick(); // nudge a fresh floor snapshot so readiness resolves fast
          watchReady(r.task.sessionId, !!r.task.chatFirst);
          // Fallback: if no readiness in ~9s, transition anyway (never hang).
          fallbackT = setTimeout(() => { entranceDone.then(() => transitionOut(r)); }, 9000);
        } else if (r && r.ok) {
          entranceDone.then(() => transitionOut(r)); // ok but no sessionId — go on entrance
        } else {
          bail(r); // server said not-ok → surface the error via done(r)
        }
      }).catch((e) => { bail(null, e); });
    }
  };
  repeatInput.onchange = updateLaunchNote;

  /* ---------- visible Repeat pills (drive the hidden #repeat-input) ---------- */
  // Plain-English label per backend cadence — one source of truth, reused in the Scheduled list.
  const CADENCE_LABEL = { once: 'Just once', hourly: 'Every hour', daily: 'Every day', weekly: 'Every week', biweekly: 'Every 2 weeks', monthly: 'Every month' };
  const CADENCE_PILL = { hourly: 'HOURLY', daily: 'DAILY', weekly: 'WEEKLY', biweekly: '2 WEEKS', monthly: 'MONTHLY' };
  const repeatSeg = document.getElementById('repeat-seg');
  const repeatReassure = document.getElementById('repeat-reassure');
  // Paint the pills to match whatever #repeat-input currently holds, then show/hide the reassurance.
  function syncRepeatSeg() {
    if (!repeatSeg) return;
    const rep = repeatInput.value || 'once';
    repeatSeg.querySelectorAll('.cap-opt').forEach((b) => {
      const on = b.dataset.rep === rep; b.classList.toggle('sel', on); b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    const lbl = document.getElementById('nt-repeat-label'); if (lbl) lbl.textContent = CADENCE_LABEL[rep] || 'Just once';
    const cap = document.getElementById('cap-freq'); if (cap) cap.classList.toggle('set', rep !== 'once');
    if (repeatReassure) {
      if (rep === 'once') { repeatReassure.hidden = true; repeatReassure.textContent = ''; }
      else {
        const label = (CADENCE_LABEL[rep] || rep).toLowerCase();
        repeatReassure.hidden = false;
        repeatReassure.textContent = `Runs ${label} while your office is open. See & manage under 🔁 Scheduled.`;
      }
    }
  }
  if (repeatSeg) repeatSeg.addEventListener('click', (e) => {
    const b = e.target.closest('.cap-opt'); if (!b) return;
    repeatInput.value = b.dataset.rep;
    repeatInput.dispatchEvent(new Event('change', { bubbles: true })); // reuse the existing onchange→updateLaunchNote wiring
    syncRepeatSeg();
    const cap = document.getElementById('cap-freq'); if (cap) cap.classList.remove('open');
    const tr = document.getElementById('nt-repeat-trigger'); if (tr) tr.setAttribute('aria-expanded', 'false');
  });

  /* ---------- Capsule dropdowns under the box (Claude-Code style) ----------
   * 4 pill triggers (Project / Mode / Model / Frequency) each open a popover. One open at
   * a time; click-outside + Esc close. The option clicks are wired in their own handlers
   * above (they also close their own capsule); this block only owns open/close + the
   * Project popover's recent-folder list + label refresh hooks. */
  (function wireCapsules() {
    const scope = document.getElementById('newtask-view'); if (!scope) return;
    const caps = [].slice.call(scope.querySelectorAll('.cap'));
    function closeAll(except) { caps.forEach((c) => { if (c !== except) { c.classList.remove('open'); const t = c.querySelector('.cap-trigger'); if (t) t.setAttribute('aria-expanded', 'false'); } }); }
    // Render the Project popover's recent-folder rows from localStorage.recentFolders.
    function syncProjectMenu() {
      const wrap = document.getElementById('project-recent'); if (!wrap) return;
      const cur = (dirInput.value || '').trim();
      const list = folderRecentList.slice(0, 6);
      wrap.innerHTML = list.length ? list.map((p) => {
        const name = p.split('/').filter(Boolean).pop() || p;
        const sel = folderPicked && p === cur ? ' sel' : '';
        return `<button type="button" class="cap-opt${sel}" data-project="${escapeHtml(p)}"><span class="lead"><span>${escapeHtml(name)}</span><span class="sub">${escapeHtml(p)}</span></span><span class="tick">✓</span></button>`;
      }).join('') : '<div class="cap-note">No recent projects yet</div>';
      // Default row selected only when no explicit pick is active.
      const defOpt = document.querySelector('#project-pop .cap-opt[data-project="__default__"]');
      const isDefault = !cur || !folderPicked;
      if (defOpt) defOpt.classList.toggle('sel', isDefault);
      wrap.querySelectorAll('.cap-opt[data-project]').forEach((b) => {
        b.onclick = (e) => { e.stopPropagation(); dirInput.value = b.dataset.project; folderPicked = true;
          // Belt-and-suspenders: persist the pick here too, not only as a renderFolderPill side effect.
          lastFolder = b.dataset.project; try { localStorage.setItem('lastFolder', b.dataset.project); } catch (e2) { /* */ }
          renderFolderPill(); updateLaunchNote(); closeAll(null); };
      });
    }
    window.__ntSyncProjectMenu = syncProjectMenu;
    // Default-project row: clear the pick back to the office default.
    const defOpt = document.querySelector('#project-pop .cap-opt[data-project="__default__"]');
    if (defOpt) defOpt.onclick = (e) => { e.stopPropagation(); dirInput.value = safeDefaultDir() || defaultWorkDir || officeDefaultDir || ''; folderPicked = false;
      // Choosing Default explicitly forgets the remembered pick so the next New Task opens on Default.
      lastFolder = ''; try { localStorage.removeItem('lastFolder'); } catch (e2) { /* */ }
      renderFolderPill(); updateLaunchNote(); closeAll(null); };
    // dir-input lives inside the popover — typing must not bubble up and close it.
    if (dirInput) dirInput.addEventListener('click', (e) => e.stopPropagation());
    caps.forEach((c) => {
      const t = c.querySelector('.cap-trigger'); if (!t) return;
      t.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = !c.classList.contains('open');
        closeAll(c);
        c.classList.toggle('open', willOpen);
        t.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
        if (willOpen && c.id === 'cap-project') syncProjectMenu();
      });
    });
    document.addEventListener('click', (e) => { if (!e.target.closest('#newtask-view .cap')) closeAll(null); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAll(null); });
    // Keep the model capsule label current when the composer repaints its default model.
    const prevPaint = window.__paintComposerModel;
    window.__paintComposerModel = function () { try { if (prevPaint) prevPaint(); } catch (e) { /* */ } try { paintModelSeg(modelValue); } catch (e2) { /* */ } };
    window.__ntRefreshBarLabels = function () { try { paintModelSeg(modelValue); } catch (e) { /* */ } syncRepeatSeg(); };
  })();

  /* ---------- review gate ---------- */
  const reviewOverlay = document.getElementById('review-overlay');
  const reviewDraftEl = document.getElementById('review-draft');
  const reviewNoteOut = document.getElementById('review-note-out');
  let reviewTaskId = null;
  // STRATEGIST GATE: the founder must actually OPEN a draft before "Approve & send" unlocks.
  // Tracked per taskId for the session — set the instant the review modal opens (from the
  // decision tile, the ask-changes button, OR a draft file chip in the stream). Any of those
  // paths counts as "read", so Approve enables. Prevents blind approval of an unseen draft.
  const reviewOpenedTasks = new Set();
  function syncApproveGate() {
    const b = document.getElementById('dc-approve');
    if (b && reviewTaskId && reviewOpenedTasks.has(reviewTaskId)) {
      b.disabled = false; b.classList.remove('dc-locked'); b.removeAttribute('title');
    }
  }
  function openReview(taskId, cubName) {
    reviewTaskId = taskId;
    if (taskId) { reviewOpenedTasks.add(taskId); try { syncApproveGate(); } catch (e) {} }
    document.getElementById('review-title').textContent = 'Review · ' + (cubName || 'draft');
    document.getElementById('review-note').value = '';
    reviewNoteOut.textContent = '';
    reviewDraftEl.textContent = 'Loading the draft…';
    reviewOverlay.classList.remove('hidden');
    fetch('/api/task/' + encodeURIComponent(taskId) + '/draft', { cache: 'no-store' }).then((r) => r.json()).then((r) => {
      reviewDraftEl.innerHTML = r.draft ? mdLite(r.draft) : 'The team hasn’t produced a draft yet.';
      reviewDraftEl.scrollTop = 0;
    }).catch(() => { reviewDraftEl.textContent = 'Could not load the draft.'; });
  }
  // Tiny, safe markdown → HTML (escape first, then format) for the review draft
  // and the in-office file preview.
  // chatSafe (used ONLY by the chat body, mdChat) renders a fenced code block as a compact
  // muted affordance instead of a giant <pre> dump — belt to the server scrub. openReview /
  // file preview call mdLite WITHOUT chatSafe, so legitimate artifact/draft previews are unaffected.
  const CODE_OMITTED = '<div class="ch-code-omitted" style="opacity:.5;font-size:12px;font-style:italic">· code omitted</div>';
  const TECH_HIDDEN = '<div class="ch-code-omitted" style="opacity:.5;font-size:12px;font-style:italic">· technical details hidden — saved to file</div>';
  // ---- chat-body scrub (mirror of server founderScrub) — cleans ALREADY-STORED worker
  // messages at render time, so garbage the server scrub missed never reaches the founder.
  // Scoped ONLY to the chat body (chatSafe); artifact/review/file previews are untouched.
  const CH_FILE_EXT = 'js|ts|jsx|tsx|mjs|cjs|json|jsonl|sh|bash|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|css|scss|less|html|htm|xml|yml|yaml|toml|ini|env|sql|php|lua';
  const CH_FILE_LINE = /[\w./~-]*[\w-]\.[a-zA-Z]{1,6}:\d+(?:\s*[-–]\s*\d+)?/;
  const CH_FILE_EXT_RE = new RegExp('\\b[\\w-]+\\.(?:' + CH_FILE_EXT + ')\\b');
  const chStripUrls = (t) => String(t || '').replace(/https?:\/\/\S+/g, ' ');
  function chHasBarePath(t) {
    if (/~\/|\.claude\//.test(t)) return true;
    if (new RegExp('(?:[\\w.-]+\\/)+[\\w.-]+\\.(?:' + CH_FILE_EXT + ')\\b').test(t)) return true;
    if (/(?:[\w.-]+\/){2,}[\w.-]+/.test(t)) return true;
    return false;
  }
  function chIsCodeDense(t) {
    if (/=>|\bfunction\b\s*\w*\s*\(|\}\s*;?\s*$/.test(t) && /[(){};=]/.test(t)) return true;
    if (/\b(?:var|let|const)\s+[\w$]+\s*=/.test(t) && /[;{}()]/.test(t)) return true;
    if (/^[\w.$]+\s*\([^)]*\)\s*[;{]?\s*$/.test(t)) return true;
    const syms = (t.match(/[{}\[\];=<>|&]/g) || []).length;
    if (syms >= 4 && syms / t.length > 0.12) return true;
    return false;
  }
  // A line that STATES a path/location/finding as an ANSWER (real prose words around the path)
  // is founder-facing CONTENT, not noise — e.g. "The ODI/OPI docs are at /Users/you/Acme/ODI".
  // Strip the path/file/code tokens, then require ≥3 natural-language words remaining. This keeps
  // a spoken answer while a raw code-ref line ("src/lib/x.js:12", a bare token) stays classifiable.
  function chPathIsProseAnswer(t) {
    const stripped = String(t || '')
      .replace(/(?:[~.\w-]*\/)+[~.\w-]+/g, ' ')          // path-like tokens
      .replace(/`[^`]*`/g, ' ')                            // inline code spans
      .replace(/\b[\w-]+\.(?:[a-zA-Z]{1,6})\b/g, ' ');     // file.ext tokens
    const words = stripped.match(/\b[a-zA-Z]{2,}\b/g) || [];
    return words.length >= 3;
  }
  function chIsJunkLine(t) {
    if (!t) return false;
    const u = chStripUrls(t);
    if (CH_FILE_LINE.test(u)) return true;
    if (chIsCodeDense(u)) return true;
    // A bare path is junk ONLY when it's a raw token, not when it's the answer stated in a
    // sentence — a founder who asked "where is X" gets the path as content, never suppressed.
    if (chHasBarePath(u) && !chPathIsProseAnswer(u)) return true;
    const spans = (t.match(/`[^`]+`/g) || []).length;
    if (spans >= 2) return true;
    if (spans >= 1 && /`[^`]*(?:\([^`]*\)|--\w|:\d|\/\w|\.[a-z]{1,5}\b|\[|\{)[^`]*`/.test(t)) return true;
    if (CH_FILE_EXT_RE.test(u) && /[(){}\[\]:]|--\w|\bspawn\b|\bexecFile\b/.test(u)) return true;
    return false;
  }
  const CH_JARGON = /\b(?:authentication|authorization|middleware|seriali[sz]e[drs]?|deseriali[sz]e[drs]?|cach(?:e[drs]?|ing)|hydrat(?:e[ds]?|ing|ion)|datastore|marshall?(?:ed|ing)?|pipeline|payload|schema|orm|namespace|runtime|mutex|semaphore|callback|webhook|entit(?:y|ies)|token[s]?|session[s]?|thread\s?pool|async|coroutine|kubernetes|dockeri[sz]ed|microservice[s]?|endpoint[s]?|query\s?planner)\b/gi;
  function chHasCodeSignal(t) {
    const u = chStripUrls(t);
    if (CH_FILE_LINE.test(u)) return true;
    if (chHasBarePath(u)) return true;
    if (/\b[A-Za-z_]\w*\([^)]*\)/.test(u)) return true;
    if (/\[[^\]]*['"][^\]]*\]/.test(u)) return true;
    if (/(?:^|\s)--[a-zA-Z][\w-]*/.test(u)) return true;
    if (/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/.test(u)) return true;
    if (chIsCodeDense(u)) return true;
    return false;
  }
  function chIsJargonWall(text) {
    const s = String(text || '');
    if (s.length < 300) return false;
    const bullets = (s.match(/^\s*(?:[-*•]|\d+[.)])\s/gm) || []).length;
    if (bullets > 2) return false;
    const hits = s.match(CH_JARGON) || [];
    const distinct = new Set(hits.map((w) => w.toLowerCase().replace(/(?:e?[ds]|ing|ion|es)$/, '')));
    return distinct.size >= 4;
  }
  function chIsTechDump(text) {
    if (chIsJargonWall(text)) return true;
    const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length < 3) return false;
    let junk = 0, refBullets = 0;
    for (const l of lines) {
      if (chIsJunkLine(l)) junk++;
      if (/^(?:[-*•]|\d+[.)])\s/.test(l) && chHasCodeSignal(l)) refBullets++;
    }
    return refBullets >= 3 || junk / lines.length > 0.4 || (/\bfindings?\b/i.test(text) && junk >= 3);
  }
  // Mirror of server isShortCmdBlock — a SHORT runnable command/snippet the founder must copy
  // or run (a few lines, compact) is KEPT and shown as a real code block, not "· code omitted".
  function chIsShortCmdBlock(code) {
    const body = String(code || '').replace(/\r/g, '').trim();
    if (!body) return false;
    const lines = body.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length > 4) return false;
    if (body.length > 240) return false;
    return true;
  }
  // Mirror of server channelStore.isSystemLeak — a last-line-of-defense at the render
  // boundary so a leaked system-prompt / meta-thinking preamble that slipped into the store
  // NEVER paints in the founder's channel. Role/meta patterns are anchored so real prose
  // ("You are all set", "Landing page is live…") survives.
  function chIsSystemLeak(text) {
    const s = String(text || '');
    if (!s.trim()) return false;
    const BOILER = [
      /only skills explicitly listed/i,
      /treat any skill\s+not in this list/i,
      /skills?\s+(?:are\s+)?(?:not\s+)?available in this environment/i,
      /do not use emoji/i,
      /keep to a professional register/i,
      /trust the guidance in these skills/i,
      /you run the founder'?s office/i,
      /\byou are the lead of a small team\b/i,
      /overarching goal/i,
      /delegate to your team/i,
      /assemble your team/i,
      /\byou are (?:the|an?)\s+(?:lead|founder|ceo|chief|designer|engineer|builder|developer|copywriter|writer|analyst|researcher|reviewer|qa|marketer|marketing|strateg\w*|specialist|growth|sales|devops|operations?|ops|finance|security|compliance|seo|aeo|content|support|delivery|product)\b/i,
    ];
    const META = [
      /^(?:let me|i'?ll|i will|i should|first,?\s+i|let's|let us)\s+(?:start|begin|look|check|understand|read|explore|dig|investigate|examine|review|design)\b/i,
      /let me start by understanding/i,
      /here'?s (?:my|the) plan\b/i,
      /i need to (?:understand|look|read|check|explore|investigate)\b/i,
    ];
    for (const ln of s.split('\n')) {
      const t = ln.trim();
      if (!t) continue;
      for (const re of BOILER) if (re.test(t)) return true;
      for (const re of META) if (re.test(t)) return true;
    }
    return false;
  }
  // Would this chat body collapse to a single muted line? Returns the collapse HTML or null.
  // Used by BOTH mdLite (render) and mdBody (so a collapsed body never gets a dead
  // "Show full message" button — clicking it would only reveal another hidden-line).
  function chChatCollapse(source) {
    const s = String(source);
    // A KEPT short command/snippet block is legitimate chat content — never let it (or the
    // prose around it) trip the whole-message collapse. Probe with those blocks removed.
    let hasCmd = false;
    const probe = s.replace(/```[^\n]*\n?([\s\S]*?)```/g, (m, inner) => { if (chIsShortCmdBlock(inner)) { hasCmd = true; return '\n'; } return m; });
    if (hasCmd) return null;
    if (chIsTechDump(probe)) return TECH_HIDDEN;
    // A SHORT direct answer (a path, a filename, a found location, a yes/no, one short finding —
    // exactly what "just tell me X" produces) must NEVER whole-collapse to the muted "hidden"
    // line. Only genuine multi-line dumps (caught by chIsTechDump above, which needs ≥3 lines)
    // collapse. Without this, a one-line path answer whose only line reads as a "path" got
    // junk-filtered to empty and replaced by a dead pointer.
    const neLines = probe.split('\n').map((l) => l.trim()).filter(Boolean);
    const isShortAnswer = neLines.length <= 2 && probe.replace(/\s+/g, ' ').trim().length <= 300;
    if (isShortAnswer) return null;
    const filtered = probe.split('\n').filter((ln) => !chIsJunkLine(ln.trim())).join('\n');
    if (!filtered.replace(/[\s>*#\-•.]+/g, '')) return TECH_HIDDEN;
    return null;
  }
  function mdLite(src, chatSafe, opts) {
    let source = String(src);
    const neverCollapse = !!(opts && opts.neverCollapse);
    // Chat body only: nuke a stored technical dump to one muted line; else drop junk lines.
    // EXCEPTION — a delivery/completion (neverCollapse) is never whole-collapsed to the
    // "technical details hidden" line; we still strip code/junk lines but always keep the
    // readable human outcome. (Fixes completion summaries being swallowed by the collapse.)
    if (chatSafe) {
      // Strip EVERY internal control marker from already-stored/streamed text so a leaked
      // @@HANDBACK@@ / @@STATUS@@ / @@ASK@@{…} / @@WORD@@ never paints in the founder's channel
      // (mirror of the server stripControlMarkers). Applies to persisted history too, since old
      // messages re-render through here. Uppercase-only so ordinary prose is untouched.
      source = source
        .replace(/@@[A-Z][A-Z0-9_]*@@\s*\{[\s\S]*?\}/g, '')
        .replace(/^[ \t]*@@[A-Z][A-Z0-9_]*@@[^\n]*$/gm, '')
        .replace(/@@[A-Z][A-Z0-9_]*@@/g, '');
      if (!neverCollapse) {
        const collapsed = chChatCollapse(source);
        if (collapsed) return collapsed;
      }
      // Junk-filter PROSE only — never strip lines inside a fenced block, so a kept short
      // command/snippet survives intact for the code-block render below. SKIP the strip entirely
      // for a SHORT direct answer (≤2 lines, ≤300 chars): a founder who asked "where is X" must
      // see the path/finding even if the answer line alone looks path-like — never strip it to empty.
      const _neLines = source.split('\n').map((l) => l.trim()).filter(Boolean);
      const _isShortAnswer = _neLines.length <= 2 && source.replace(/\s+/g, ' ').trim().length <= 300;
      if (!_isShortAnswer) source = (function (src) {
        const out = []; let inFence = false;
        for (const ln of src.split('\n')) {
          if (/^```/.test(ln.trim())) { inFence = !inFence; out.push(ln); continue; }
          if (inFence) { out.push(ln); continue; }
          if (!chIsJunkLine(ln.trim())) out.push(ln);
        }
        return out.join('\n');
      })(source);
    }
    const esc = escapeHtml(source);
    const lines = esc.split('\n');
    let html = '', inList = false, inCode = false, codeBuf = '';
    const inline = (s) => s
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    for (let ln of lines) {
      const t = ln.trim();
      if (/^```/.test(t)) {
        if (inCode) { html += (chatSafe && !chIsShortCmdBlock(codeBuf)) ? CODE_OMITTED : ('<pre><code>' + codeBuf + '</code></pre>'); inCode = false; codeBuf = ''; }
        else { if (inList) { html += '</ul>'; inList = false; } inCode = true; }
        continue;
      }
      if (inCode) { codeBuf += ln + '\n'; continue; }
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { if (inList) { html += '</ul>'; inList = false; } html += '<hr>'; continue; }
      const h = t.match(/^(#{1,4})\s+(.*)$/);
      if (h) { if (inList) { html += '</ul>'; inList = false; } const lvl = Math.min(h[1].length + 1, 4); html += '<h' + lvl + '>' + inline(h[2]) + '</h' + lvl + '>'; continue; }
      const li = t.match(/^[-*]\s+(.*)$/) || t.match(/^\d+\.\s+(.*)$/);
      if (li) { if (!inList) { html += '<ul>'; inList = true; } html += '<li>' + inline(li[1]) + '</li>'; continue; }
      if (inList) { html += '</ul>'; inList = false; }
      if (t) html += '<p>' + inline(t) + '</p>';
    }
    if (inList) html += '</ul>';
    if (inCode) html += (chatSafe && !chIsShortCmdBlock(codeBuf)) ? CODE_OMITTED : ('<pre><code>' + codeBuf + '</code></pre>'); // unterminated fence
    return html;
  }
  function closeReview() { reviewOverlay.classList.add('hidden'); reviewTaskId = null; }

  /* ---------- right preview pane: a worker's output shown BESIDE the chat ----------
     One canvas for everything the founder VIEWS (rendered artifact, file, markdown,
     "what I did" result). Chat stays visible on the left; ✕ returns it to full width.
     Action-you-complete surfaces (settings, add-work, confirms, fullscreen expand)
     stay modals. */
  const chPreview = document.getElementById('ch-preview');
  const chPreviewBody = document.getElementById('ch-preview-body');
  const chPreviewFull = document.getElementById('ch-preview-full');
  let previewToken = 0;       // guards async fills: a newer open() must win the paint
  let previewFullPath = null; // path the ⤢ Full screen button expands (artifacts only)
  // Fill the pane. kind 'artifact' → the iframe html fills it; 'md' → scrollable text.
  function openPreview({ title, html, kind, fullscreenPath }) {
    const tok = ++previewToken;
    document.getElementById('ch-preview-title').textContent = title || 'Preview';
    chPreviewBody.innerHTML = kind === 'artifact'
      ? html
      : `<div id="ch-preview-scroll" class="review-draft ch-preview-scroll">${html}</div>`;
    chPreviewBody.scrollTop = 0;
    previewFullPath = fullscreenPath || null;
    chPreviewFull.classList.toggle('hidden', !fullscreenPath);
    const wasHidden = chPreview.classList.contains('hidden');
    chPreview.classList.remove('hidden');
    chWorkspace.classList.add('preview-open');
    if (wasHidden && window.ChannelLife) window.ChannelLife.onEvent('preview');   // sidebar Claude glances at the screen
    return tok;
  }
  function closePreview() {
    chPreview.classList.add('hidden');
    chWorkspace.classList.remove('preview-open');
    chPreviewBody.innerHTML = '';
    previewFullPath = null;
  }
  chPreviewFull.onclick = () => { if (previewFullPath) openArtifactFull(previewFullPath); };
  document.getElementById('ch-preview-close').onclick = closePreview;
  // One delegated handler for everything inside the pane (file opens + md external-open) —
  // content is re-rendered on each open, so per-element wiring is out.
  chPreviewBody.addEventListener('click', (e) => {
    const ext = e.target.closest('[data-ext-open]');
    if (ext) { api('/api/open', { path: ext.getAttribute('data-ext-open') }).catch(() => {}); return; }
  });


  /* ---------- markdown file preview: rendered in the right pane, no native app ---------- */
  function isMarkdownFile(p) { return /\.(md|markdown)$/i.test(String(p || '')); }
  // Which desk owns the file the founder is opening — so the server can jail the read
  // to that desk's folders. Falls back to '' (any-task-folder) when nothing's open.
  function activeFileSid() {
    if (!channelOverlay.classList.contains('hidden') && chSid) return chSid;
    return '';
  }
  function openMdPreview(p) {
    const name = p.split('/').pop();
    const sid = activeFileSid();
    const toolbar = `<div class="ch-preview-toolbar"><button class="btn-ghost" type="button" data-ext-open="${escapeAttr(p)}">Open externally ↗</button></div>`;
    const tok = openPreview({ title: '📝 ' + name, kind: 'md', html: toolbar + 'Loading…' });
    fetch('/api/file/preview?path=' + encodeURIComponent(p) + (sid ? '&sessionId=' + encodeURIComponent(sid) : ''), { cache: 'no-store' }).then((r) => r.json()).then((r) => {
      if (tok !== previewToken) return;
      const sc = document.getElementById('ch-preview-scroll'); if (!sc) return;
      sc.innerHTML = toolbar + (r.ok ? mdLite(r.content) : ('Could not preview this file: ' + escapeHtml(friendlyError(r.error || 'unknown error'))));
    }).catch(() => { if (tok !== previewToken) return; const sc = document.getElementById('ch-preview-scroll'); if (sc) sc.textContent = 'Could not load this file.'; });
  }

  // ---------- HTML artifact viewer: render an agent's self-contained .html inline in the
  // channel AND in a full-screen viewer. Always sandboxed (no same-origin) so the content
  // can never touch the office app. ----------
  function isHtmlFile(p) { return /\.html?$/i.test(String(p || '')); }
  // Browser-native file types the right pane can render itself (no OS app, no extra libs).
  function isImageFile(p) { return /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(String(p || '')); }
  function isPdfFile(p) { return /\.pdf$/i.test(String(p || '')); }
  function isTextFile(p) { return /\.txt$/i.test(String(p || '')); }
  // Raw byte serve for native types (mirrors artifactSrc, incl. per-cabin jail via chSid).
  function rawSrc(p) { return '/api/file/raw?path=' + encodeURIComponent(p) + (chSid ? '&sessionId=' + encodeURIComponent(chSid) : ''); }
  function artifactSrc(p) { return '/api/artifact?path=' + encodeURIComponent(p) + (chSid ? '&sessionId=' + encodeURIComponent(chSid) : ''); }
  function artifactEmbed(f) {
    const p = f.path;
    return `<div class="ch-artifact"><div class="ch-artifact-head">` +
      `<span class="ch-artifact-name">🌐 ${escapeHtml(f.name)}</span>` +
      `<span class="ch-artifact-acts"><button class="ch-art-btn" type="button" data-artifull="${escapeAttr(p)}">⤢ Full screen</button></span></div>` +
      `<iframe class="ch-artifact-frame" src="${escapeAttr(artifactSrc(p))}" sandbox="allow-scripts allow-popups allow-forms allow-modals" loading="lazy" referrerpolicy="no-referrer" title="${escapeAttr(f.name)}"></iframe></div>`;
  }
  const artifactOverlay = document.getElementById('artifact-overlay');
  let artifactPath = null;
  // View a rendered .html deliverable in the RIGHT PANE (chat stays visible). Same
  // sandbox as the fullscreen modal. The pane's ⤢ Full screen opens openArtifactFull.
  function openArtifact(p) {
    const name = String(p).split('/').pop();
    const frame = `<iframe class="ch-preview-frame" src="${escapeAttr(artifactSrc(p))}" sandbox="allow-scripts allow-popups allow-forms allow-modals" loading="lazy" referrerpolicy="no-referrer" title="${escapeAttr(name)}"></iframe>`;
    openPreview({ title: '🌐 ' + name, html: frame, kind: 'artifact', fullscreenPath: p });
  }
  // ⤢ Full screen — the true-fullscreen expand (kept as a modal per spec).
  function openArtifactFull(p) {
    artifactPath = p;
    document.getElementById('artifact-title').textContent = '🌐 ' + String(p).split('/').pop();
    document.getElementById('artifact-frame').src = artifactSrc(p);
    artifactOverlay.classList.remove('hidden');
  }
  function closeArtifact() { artifactOverlay.classList.add('hidden'); document.getElementById('artifact-frame').src = 'about:blank'; artifactPath = null; }
  document.getElementById('artifact-close').onclick = closeArtifact;
  artifactOverlay.addEventListener('click', (e) => { if (e.target === artifactOverlay) closeArtifact(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !artifactOverlay.classList.contains('hidden')) closeArtifact(); });

  /* ---------- native file viewers: image / pdf / txt in the right pane (no OS app) ----------
     All read through /api/file/raw (jailed + 15MB cap). No pdf.js/libs — the PDF path uses
     Chromium's built-in viewer via an iframe. Fullscreen ⤢ is omitted for these (openArtifactFull
     is HTML-specific); the panel view is the deliverable. */
  function openImagePreview(p) {
    const name = String(p).split('/').pop();
    const img = `<div class="ch-preview-media" style="flex:1;min-height:0;overflow:auto;padding:16px;background:#fff"><img src="${escapeAttr(rawSrc(p))}" alt="${escapeAttr(name)}" style="max-width:100%;height:auto;display:block;margin:0 auto"></div>`;
    openPreview({ title: '🖼️ ' + name, html: img, kind: 'artifact' });
  }
  function openPdfPreview(p) {
    const name = String(p).split('/').pop();
    const frame = `<iframe class="ch-preview-frame" src="${escapeAttr(rawSrc(p))}" loading="lazy" referrerpolicy="no-referrer" title="${escapeAttr(name)}"></iframe>`;
    openPreview({ title: '📄 ' + name, html: frame, kind: 'artifact' });
  }
  function openTxtPreview(p) {
    const name = String(p).split('/').pop();
    const tok = openPreview({ title: '📄 ' + name, kind: 'md', html: 'Loading…' });
    fetch(rawSrc(p), { cache: 'no-store' }).then((r) => r.ok ? r.text() : Promise.reject(new Error('read failed'))).then((txt) => {
      if (tok !== previewToken) return;
      const sc = document.getElementById('ch-preview-scroll'); if (!sc) return;
      const MAX = 500000; // guard huge text files (server cap is 15MB; keep the DOM sane)
      const clipped = txt.length > MAX;
      sc.innerHTML = `<pre style="white-space:pre-wrap;word-break:break-word;margin:0">${escapeHtml(clipped ? txt.slice(0, MAX) : txt)}</pre>` + (clipped ? '<p class="mcp-note">…file truncated for preview. Open externally to see all of it.</p>' : '');
    }).catch(() => { if (tok !== previewToken) return; const sc = document.getElementById('ch-preview-scroll'); if (sc) sc.textContent = 'Could not load this file.'; });
  }

  /* ========== WHITEBOARD (Excalidraw per channel) ==========================
   * The core value: an agent auto-DRAWS a diagram; the founder just glances at it.
   * Previews (desk chip + channel top-bar) are painted here on a tiny read-only
   * <canvas> straight from the Excalidraw scene JSON — vanilla, no React on the floor.
   * The heavy editor mounts ONLY on click, lazily, inside a sandboxed iframe. */
  const boardCache = new Map();   // sid -> { scene, title, updatedAt } | null (fetched, none)
  const boardInflight = new Map(); // sid -> Promise (dedupe concurrent fetches)
  function fetchBoard(sid, force) {
    if (!sid) return Promise.resolve(null);
    if (!force && boardCache.has(sid)) return Promise.resolve(boardCache.get(sid));
    if (boardInflight.has(sid)) return boardInflight.get(sid);
    const p = fetch('/api/board?sid=' + encodeURIComponent(sid)).then((r) => r.json())
      .then((d) => { const v = (d && d.scene) ? { scene: d.scene, title: d.title || '', updatedAt: d.updatedAt || 0, hasContent: !!(d && d.hasContent) } : ((d && d.hasContent) ? { scene: null, title: '', updatedAt: 0, hasContent: true } : null); boardCache.set(sid, v); return v; })
      .catch(() => { boardCache.set(sid, null); return null; })
      .finally(() => boardInflight.delete(sid));
    boardInflight.set(sid, p);
    return p;
  }
  // Whiteboard "Whiteboard" button: a small workflow glyph + label, and a .has-content
  // highlight driven purely by the board API's hasContent flag (never by scanning elements).
  var BOARD_ICON_SVG = '<svg class="chq-board-ic" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.5" y="2" width="5" height="3.6" rx="1"/><rect x="9.5" y="2" width="5" height="3.6" rx="1"/><rect x="5.5" y="10.4" width="5" height="3.6" rx="1"/><path d="M4 5.6v1.9a1 1 0 0 0 1 1h3a1 1 0 0 1 1 1v.9M12 5.6v1.9a1 1 0 0 1-1 1H9"/></svg>';
  function boardBtnHTML(label) { return BOARD_ICON_SVG + '<span class="chq-board-lbl">' + label + '</span>'; }
  // Toggle .has-content on a board button from the stored hasContent boolean.
  function applyBoardBtnHighlight(btn, sid) { if (!btn || !sid) return; fetchBoard(sid).then(function (b) { if (btn.isConnected !== false) btn.classList.toggle('has-content', !!(b && b.hasContent)); }); }
  function refreshFounderBoardHighlight() { var b = document.getElementById('fv-board-btn'); if (b) applyBoardBtnHighlight(b, FOUNDER_CABIN); }
  function refreshOpenBoardHighlight(sid) { if (chSid !== sid) return; var box = document.getElementById('ch-quick-settings'); var btn = box && box.querySelector('.chq-board'); if (btn) applyBoardBtnHighlight(btn, sid); }

  // Read-only canvas paint of an Excalidraw scene. ONE paint, no loop. Frames the whole
  // scene into the given canvas. Handles the common element types the /diagram skill emits.
  function paintBoardCanvas(canvas, scene, opts) {
    opts = opts || {};
    const ctx = canvas.getContext('2d');
    const off = !!(opts.w && opts.h);            // offscreen (floor thumbnail) → no DPR scaling
    const dpr = off ? 1 : (window.devicePixelRatio || 1);
    const cw = opts.w || canvas.clientWidth || 120, ch = opts.h || canvas.clientHeight || 72;
    canvas.width = cw * dpr; canvas.height = ch * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, cw, ch);
    const els = ((scene && scene.elements) || []).filter((e) => e && !e.isDeleted);
    if (!els.length) return;
    // scene bounding box (includes relative points of lines/arrows/freedraw)
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const e of els) {
      const x = e.x || 0, y = e.y || 0, w = e.width || 0, h = e.height || 0;
      minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h);
      if (Array.isArray(e.points)) for (const p of e.points) { minX = Math.min(minX, x + (p[0] || 0)); minY = Math.min(minY, y + (p[1] || 0)); maxX = Math.max(maxX, x + (p[0] || 0)); maxY = Math.max(maxY, y + (p[1] || 0)); }
    }
    if (!isFinite(minX)) return;
    const pad = 8; minX -= pad; minY -= pad; maxX += pad; maxY += pad;
    const sw = maxX - minX || 1, sh = maxY - minY || 1;
    const scale = Math.min(cw / sw, ch / sh);
    const ox = (cw - sw * scale) / 2, oy = (ch - sh * scale) / 2;
    const TX = (x) => ox + (x - minX) * scale, TY = (y) => oy + (y - minY) * scale;
    const col = (e, k, f) => { const v = e[k]; return (typeof v === 'string' && v && v !== 'transparent') ? v : f; };
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    // Hand-drawn vibe: match Excalidraw's sketchy look instead of crisp vector. A tiny
    // deterministic per-element jitter (seeded from geometry so previews are stable, no
    // shimmer between repaints) wobbles every stroke with a bowed quadratic + a light
    // double-pass. Amplitude is capped small so tiny thumbnails stay legible.
    const rndFor = (seed) => { let s = (Math.abs(Math.round(seed)) % 2147483646) + 1; return () => (s = (s * 48271) % 2147483647) / 2147483647; };
    const amp = Math.max(0.6, Math.min(2, scale * 30)); // wobble in device px, scaled to preview size
    function rLine(x1, y1, x2, y2, rnd, pass) {
      for (let k = 0; k < (pass || 2); k++) {
        const j = () => (rnd() - 0.5) * amp;
        const mx = (x1 + x2) / 2 + j() * 2, my = (y1 + y2) / 2 + j() * 2;
        ctx.beginPath(); ctx.moveTo(x1 + j(), y1 + j()); ctx.quadraticCurveTo(mx, my, x2 + j(), y2 + j()); ctx.stroke();
      }
    }
    function rPoly(pts, rnd, close) {
      const n = pts.length; if (!n) return;
      for (let i = 0; i < (close ? n : n - 1); i++) { const a = pts[i], b = pts[(i + 1) % n]; rLine(a[0], a[1], b[0], b[1], rnd, 2); }
    }
    for (const e of els) {
      const x = e.x || 0, y = e.y || 0, w = (e.width || 0) * scale, h = (e.height || 0) * scale;
      ctx.globalAlpha = (typeof e.opacity === 'number' ? e.opacity : 100) / 100;
      ctx.strokeStyle = col(e, 'strokeColor', '#1e1e1e');
      ctx.lineWidth = Math.max(0.75, (e.strokeWidth || 2) * scale);
      const bg = col(e, 'backgroundColor', null);
      const px = TX(x), py = TY(y);
      const rnd = rndFor((x * 13 + y * 7 + (e.width || 0) * 3 + (e.height || 0)) || 1);
      switch (e.type) {
        case 'rectangle': {
          if (bg) { ctx.fillStyle = bg; ctx.fillRect(px, py, w, h); }
          rPoly([[px, py], [px + w, py], [px + w, py + h], [px, py + h]], rnd, true); break;
        }
        case 'ellipse': {
          const cx2 = px + w / 2, cy2 = py + h / 2, rx = Math.abs(w / 2), ry = Math.abs(h / 2);
          if (bg) { ctx.beginPath(); ctx.ellipse(cx2, cy2, rx, ry, 0, 0, Math.PI * 2); ctx.fillStyle = bg; ctx.fill(); }
          // rough ellipse: sketch as a jittered 20-gon, twice
          for (let pass = 0; pass < 2; pass++) {
            ctx.beginPath();
            for (let i = 0; i <= 20; i++) { const t = (i / 20) * Math.PI * 2; const jx = (rnd() - 0.5) * amp, jy = (rnd() - 0.5) * amp; const gx = cx2 + Math.cos(t) * rx + jx, gy = cy2 + Math.sin(t) * ry + jy; i ? ctx.lineTo(gx, gy) : ctx.moveTo(gx, gy); }
            ctx.stroke();
          }
          break;
        }
        case 'diamond': {
          const dp = [[px + w / 2, py], [px + w, py + h / 2], [px + w / 2, py + h], [px, py + h / 2]];
          if (bg) { ctx.beginPath(); ctx.moveTo(dp[0][0], dp[0][1]); dp.slice(1).forEach((p) => ctx.lineTo(p[0], p[1])); ctx.closePath(); ctx.fillStyle = bg; ctx.fill(); }
          rPoly(dp, rnd, true); break;
        }
        case 'line': case 'arrow': {
          const pts = (Array.isArray(e.points) && e.points.length) ? e.points : [[0, 0], [e.width || 0, e.height || 0]];
          const gpts = pts.map((p) => [TX(x + (p[0] || 0)), TY(y + (p[1] || 0))]);
          rPoly(gpts, rnd, false);
          if (e.type === 'arrow' && gpts.length >= 2) {
            const a = gpts[gpts.length - 2], b = gpts[gpts.length - 1];
            const ang = Math.atan2(b[1] - a[1], b[0] - a[0]), L = 7 + ctx.lineWidth;
            rLine(b[0], b[1], b[0] + L * Math.cos(ang + Math.PI - 0.4), b[1] + L * Math.sin(ang + Math.PI - 0.4), rnd, 1);
            rLine(b[0], b[1], b[0] + L * Math.cos(ang + Math.PI + 0.4), b[1] + L * Math.sin(ang + Math.PI + 0.4), rnd, 1);
          }
          break;
        }
        case 'draw': case 'freedraw': {
          const pts = Array.isArray(e.points) ? e.points : [];
          if (pts.length) { ctx.beginPath(); pts.forEach((p, i) => { const gx = TX(x + (p[0] || 0)), gy = TY(y + (p[1] || 0)); i ? ctx.lineTo(gx, gy) : ctx.moveTo(gx, gy); }); ctx.stroke(); }
          break;
        }
        case 'text': {
          const fsz = Math.max(6, (e.fontSize || 20) * scale);
          ctx.fillStyle = col(e, 'strokeColor', '#1e1e1e');
          ctx.font = fsz + 'px ' + (e.fontFamily === 3 ? 'monospace' : 'sans-serif');
          ctx.textBaseline = 'top';
          ctx.textAlign = e.textAlign === 'center' ? 'center' : (e.textAlign === 'right' ? 'right' : 'left');
          const tx = e.textAlign === 'center' ? px + w / 2 : (e.textAlign === 'right' ? px + w : px);
          String(e.text || '').split('\n').forEach((ln, i) => ctx.fillText(ln, tx, py + i * fsz * 1.2));
          break;
        }
        default: break;
      }
    }
    ctx.globalAlpha = 1;
  }

  // Desk chip (part 2): tiny static preview on each cubicle. Lazy — fetches the board
  // only when the cubicle is on the floor, and only once (cache). Click opens the editor.
  function renderCubWhiteboard(node, sid) {
    const host = node.querySelector('.cub-whiteboard');
    if (!host || !sid) return;
    if (host.dataset.sid !== sid) { host.dataset.sid = sid; host.dataset.painted = ''; }
    const paint = (b) => {
      if (host.dataset.sid !== sid) return;
      if (b && b.scene) {
        const stamp = String(b.updatedAt || 0);
        if (host.dataset.painted === stamp) return; // already showing this version
        host.dataset.painted = stamp;
        host.innerHTML = '<canvas class="cub-wb-cv"></canvas>' + (b.title ? '<span class="cub-wb-cap">' + escapeHtml(b.title) + '</span>' : '');
        host.classList.add('has-board'); host.title = 'Open the whiteboard';
        requestAnimationFrame(() => paintBoardCanvas(host.querySelector('canvas'), b.scene));
      } else {
        if (host.dataset.painted === 'empty') return;
        host.dataset.painted = 'empty';
        host.innerHTML = '<span class="cub-wb-empty">🖊 board</span>';
        host.classList.remove('has-board'); host.title = 'No whiteboard yet';
      }
    };
    host.onclick = (e) => { e.stopPropagation(); openBoard(sid); };
    if (boardCache.has(sid)) paint(boardCache.get(sid)); else { if (!host.dataset.painted) { host.innerHTML = '<span class="cub-wb-empty">🖊 board</span>'; host.dataset.painted = 'loading'; } fetchBoard(sid).then(paint); }
  }

  // Channel top bar (part 3): the whiteboard is now reached via the 🖊 icon on the
  // right of the quick-settings bar (renderChQuickSettings) — always available, one click
  // to draw or view. We intentionally DON'T pin a thumbnail strip here: a shrunk
  // architecture diagram doesn't do it justice. Keep this as a hide-only no-op so the
  // existing call sites (channel open / board SSE) stay wired without showing anything.
  function renderChannelBoard(sid) {
    const bar = document.getElementById('ch-board-bar');
    if (bar) { bar.classList.add('hidden'); bar.innerHTML = ''; }
  }

  // Desk preview (part 2), the canvas floor: the office scene draws each cabin's
  // whiteboard. Feed it an offscreen thumbnail per channel so a founder GLANCES at the
  // agent's diagram right on the desk. Cheap: paints once per board version, the scene's
  // own rAF loop picks the image up; clicking the board opens the editor (scene.boardAt).
  const boardImgCanvases = new Map(); // sid -> offscreen HTMLCanvasElement (reused)
  function ensureBoardImages() {
    // office-scene.js (the old `scene` global) was removed in the 2026-08-29 live-view
    // consolidation; the floor (live-floor.js) draws its own board thumbnails now, so this
    // relic must no-op. Referencing the deleted global directly throws a ReferenceError —
    // which, called from render(), aborted the whole poll and blanked the channel rail.
    if (typeof scene === 'undefined' || !scene) return;
    if (!scene.boardImages) scene.boardImages = {};
    const imgs = scene.boardImages;
    const cubs = (lastOfficeData && lastOfficeData.cubicles) || [];
    cubs.forEach((c) => {
      const sid = c.sessionId; if (!sid) return;
      fetchBoard(sid).then((b) => {
        const stampK = sid + ':stamp';
        if (b && b.scene) {
          if (imgs[stampK] === b.updatedAt && imgs[sid]) return; // already current
          const off = boardImgCanvases.get(sid) || document.createElement('canvas');
          paintBoardCanvas(off, b.scene, { w: 150, h: 100 });
          boardImgCanvases.set(sid, off);
          imgs[sid] = off; imgs[stampK] = b.updatedAt;
        } else if (imgs[sid]) { delete imgs[sid]; delete imgs[stampK]; }
      });
    });
  }
  // Repaint one channel's floor thumbnail immediately (used on the SSE 'board' push).
  function refreshBoardImage(sid) {
    // Same relic as ensureBoardImages: the old `scene` global is gone, so no-op safely
    // instead of throwing a ReferenceError on the SSE 'board' push / board save.
    if (typeof scene === 'undefined' || !scene || !sid) return;
    if (!scene.boardImages) scene.boardImages = {};
    fetchBoard(sid, true).then((b) => {
      if (b && b.scene) {
        const off = boardImgCanvases.get(sid) || document.createElement('canvas');
        paintBoardCanvas(off, b.scene, { w: 150, h: 100 });
        boardImgCanvases.set(sid, off);
        scene.boardImages[sid] = off; scene.boardImages[sid + ':stamp'] = b.updatedAt;
      } else { delete scene.boardImages[sid]; delete scene.boardImages[sid + ':stamp']; }
    });
  }

  /* ---- Full editor overlay (part 4): lazy, vendored Excalidraw in a sandboxed iframe ---- */
  const boardOverlay = document.getElementById('board-overlay');
  let boardEditorSid = null, boardIframeReady = false, boardLatestScene = null, boardSaveTimer = null;
  function openBoard(sid) {
    if (!boardOverlay || !sid) return;
    boardEditorSid = sid; boardIframeReady = false; boardLatestScene = null;
    const c = cubById.get(sid);
    document.getElementById('board-title').textContent = (c && c.name) ? (c.name + ' · whiteboard') : 'Whiteboard';
    const frame = document.getElementById('board-frame');
    // Lazy mount: point the iframe at the vendored editor only on first open of this session.
    frame.src = '/vendor/excalidraw/editor.html?sid=' + encodeURIComponent(sid);
    boardOverlay.classList.remove('hidden');
    document.body.classList.add('board-open');
  }
  function closeBoard() {
    if (!boardOverlay) return;
    boardOverlay.classList.add('hidden'); document.body.classList.remove('board-open');
    const frame = document.getElementById('board-frame'); if (frame) frame.src = 'about:blank';
    boardEditorSid = null; boardIframeReady = false; boardLatestScene = null;
    if (boardSaveTimer) { clearTimeout(boardSaveTimer); boardSaveTimer = null; }
  }
  // Bridge with the sandboxed editor iframe.
  window.addEventListener('message', (ev) => {
    const m = ev.data || {};
    if (!boardEditorSid) return;
    if (m.type === 'ready') {
      boardIframeReady = true;
      // Seed the editor with the saved scene (fetch fresh so it's authoritative).
      fetchBoard(boardEditorSid, true).then((b) => {
        const frame = document.getElementById('board-frame');
        if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: 'load-scene', scene: (b && b.scene) || { type: 'excalidraw', elements: [] } }, '*');
      });
    } else if (m.type === 'save-scene' && m.scene) {
      boardLatestScene = { scene: m.scene, title: m.title || '' };
      if (boardSaveTimer) clearTimeout(boardSaveTimer);
      boardSaveTimer = setTimeout(saveBoardNow, 600); // debounce editor churn
    }
  });
  function saveBoardNow() {
    if (!boardEditorSid || !boardLatestScene) return;
    const sid = boardEditorSid, payload = boardLatestScene;
    api('/api/board/save', { sid, scene: payload.scene, title: payload.title }).then((r) => {
      if (r && r.ok) { const hc = (r.hasContent != null) ? !!r.hasContent : !!(payload.scene && (payload.scene.elements || []).some((e) => e && !e.isDeleted)); boardCache.set(sid, { scene: payload.scene, title: payload.title, updatedAt: r.updatedAt, hasContent: hc }); if (chSid === sid) renderChannelBoard(sid); refreshBoardImage(sid); refreshOpenBoardHighlight(sid); if (sid === FOUNDER_CABIN) refreshFounderBoardHighlight(); }
    }).catch(() => {});
  }
  if (boardOverlay) {
    const bc = document.getElementById('board-close'); if (bc) bc.onclick = closeBoard;
    boardOverlay.addEventListener('click', (e) => { if (e.target === boardOverlay) closeBoard(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !boardOverlay.classList.contains('hidden')) closeBoard(); });
    const bx = document.getElementById('board-export');
    if (bx) bx.onclick = () => {
      const scene = (boardLatestScene && boardLatestScene.scene) || (boardCache.get(boardEditorSid) && boardCache.get(boardEditorSid).scene);
      if (!scene) return;
      const blob = new Blob([JSON.stringify(scene, null, 2)], { type: 'application/json' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'whiteboard.excalidraw'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    };
  }
  // Expose for the cubicle/channel render sites elsewhere in this file.
  window.__board = { renderCubWhiteboard, renderChannelBoard, refreshBoardImage, openBoard, fetchBoard, boardCache };

  // Shared by every "open a deliverable" click site: .md previews in-office,
  // everything else still opens in its real app via /api/open.
  function openFileSmart(p, actEl) {
    if (isHtmlFile(p)) { openArtifact(p); return; }   // .html → showcase rendered, in-app
    if (isMarkdownFile(p)) { openMdPreview(p); return; }
    if (isImageFile(p)) { openImagePreview(p); return; } // png/jpg/gif/webp/svg/bmp → in-pane
    if (isPdfFile(p)) { openPdfPreview(p); return; }     // pdf → Chromium built-in viewer (iframe)
    if (isTextFile(p)) { openTxtPreview(p); return; }    // txt → scrollable text
    if (actEl) actEl.textContent = 'Opening…';
    api('/api/open', { path: p }).then((r) => { if (actEl) actEl.textContent = (r && r.ok) ? 'Opened ✓' : friendlyError((r && r.error) || 'Couldn’t open'); setTimeout(() => { if (actEl) actEl.textContent = 'Open'; }, 1600); })
      .catch(() => { if (actEl) actEl.textContent = 'Error'; });
  }

  function revealFile(p) { api('/api/reveal', { path: p }).catch(() => {}); }
  function deleteFileChip(btn) {
    const p = btn.getAttribute('data-del'); const name = btn.getAttribute('data-name') || 'this file';
    if (!window.confirm('Delete “' + name + '”? This removes the file from your computer and can’t be undone.')) return;
    api('/api/delete', { path: p }).then((r) => {
      if (r && r.ok) { const card = btn.closest('.ch-file'); if (card) card.remove(); }
      else { infoToast('⚠️', 'Couldn’t delete', friendlyError((r && r.error) || 'Unknown error')); }
    }).catch(() => infoToast('⚠️', 'Couldn’t delete', 'Please try again.'));
  }

  /* ---------- set / change a cubicle's goal (/goal) ---------- */
  const goalOverlay = document.getElementById('goal-overlay');
  let goalTaskId = null;
  function openGoal(taskId, name, current) {
    goalTaskId = taskId;
    document.getElementById('goalm-title').textContent = '🎯 Goal · ' + (name || 'this channel');
    document.getElementById('goalm-input').value = current || '';
    document.getElementById('goalm-note').textContent = '';
    goalOverlay.classList.remove('hidden');
    setTimeout(() => document.getElementById('goalm-input').focus(), 40);
  }
  function closeGoal() { goalOverlay.classList.add('hidden'); goalTaskId = null; }
  document.getElementById('goalm-set').onclick = () => {
    const g = document.getElementById('goalm-input').value.trim();
    const note = document.getElementById('goalm-note');
    if (!g) { note.className = 'mcp-note warn'; note.textContent = 'Type a goal.'; return; }
    note.className = 'mcp-note'; note.textContent = 'Setting the goal…';
    api('/api/task/goal', { id: goalTaskId, goal: g }).then((r) => {
      if (r && r.ok) { closeGoal(); tick(); } else { note.className = 'mcp-note warn'; note.textContent = friendlyError((r && r.error) || 'Failed.'); }
    }).catch((e) => { note.className = 'mcp-note warn'; note.textContent = friendlyError(e.message); });
  };
  document.getElementById('goalm-close').onclick = closeGoal;
  document.getElementById('goalm-cancel').onclick = closeGoal;
  goalOverlay.addEventListener('click', (e) => { if (e.target === goalOverlay) closeGoal(); });
  function submitReview(decision) {
    if (!reviewTaskId) return;
    const note = document.getElementById('review-note').value.trim();
    if (decision === 'changes' && !note) { reviewNoteOut.className = 'mcp-note warn'; reviewNoteOut.textContent = 'Add a note describing the changes.'; return; }
    document.getElementById('review-approve').disabled = true; document.getElementById('review-changes').disabled = true;
    reviewNoteOut.className = 'mcp-note'; reviewNoteOut.textContent = decision === 'approve' ? 'Approving — the office will publish now…' : 'Sending it back for changes…';
    api('/api/task/review', { taskId: reviewTaskId, decision, note }).then((r) => {
      document.getElementById('review-approve').disabled = false; document.getElementById('review-changes').disabled = false;
      if (r && r.ok) { closeReview(); tick(); if (chSid) refreshPending(chSid); }
      else { reviewNoteOut.className = 'mcp-note warn'; reviewNoteOut.textContent = friendlyError((r && r.error) || 'Failed.'); }
    }).catch((e) => { reviewNoteOut.className = 'mcp-note warn'; reviewNoteOut.textContent = friendlyError(e.message); document.getElementById('review-approve').disabled = false; document.getElementById('review-changes').disabled = false; });
  }
  document.getElementById('review-approve').onclick = () => submitReview('approve');
  document.getElementById('review-changes').onclick = () => submitReview('changes');
  document.getElementById('review-close').onclick = closeReview;
  reviewOverlay.addEventListener('click', (e) => { if (e.target === reviewOverlay) closeReview(); });

  /* ---------- automations (recurring schedules) ---------- */
  const autoOverlay = document.getElementById('auto-overlay');
  const autoListEl = document.getElementById('auto-list');
  function openAutomations() { showView('scheduled'); loadAutomations(); }
  function closeAutomations() { showView('floor'); }
  async function loadAutomations() {
    autoListEl.innerHTML = '<div class="auto-empty">Loading…</div>';
    try {
      const r = await (await fetch('/api/schedules', { cache: 'no-store' })).json();
      renderAutomations(r.schedules || []);
    } catch { autoListEl.innerHTML = '<div class="auto-empty">Could not load.</div>'; }
  }
  function renderAutomations(list) {
    refreshScheduledBadge(list);
    document.getElementById('auto-count').textContent = list.length ? '· ' + list.length : '';
    if (!list.length) { autoListEl.innerHTML = '<div class="auto-empty">No scheduled tasks yet.<br>Start one from ＋ New task — pick how often under <strong>Repeat</strong>.</div>'; return; }
    autoListEl.innerHTML = list.map((s) => {
      const label = CADENCE_LABEL[s.cadence] || s.cadence;                          // plain "Every week"
      const pill = CADENCE_PILL[s.cadence] || String(s.cadence || '').toUpperCase(); // short "WEEKLY"
      const next = s.paused ? 'paused' : (s.nextRun ? 'Next ' + friendlyNextRun(s.nextRun) : '');
      const runs = (s.runs || 0) + ' run' + ((s.runs === 1) ? '' : 's');
      const meta = [label, next, runs].filter(Boolean).join(' · ') + (s.needsApproval ? ' · review gate on' : '');
      return `<div class="auto-row${s.paused ? '' : ' on'}"><span class="auto-dot"></span>` +
        `<div class="auto-main"><span class="auto-title">${escapeHtml(s.name)}</span>` +
        `<span class="auto-meta">${escapeHtml(meta)}</span></div>` +
        `<span class="auto-cadence">${escapeHtml(pill)}</span>` +
        `<button class="auto-btn" data-sact="${s.paused ? 'resume' : 'pause'}" data-id="${escapeHtml(s.id)}">${s.paused ? 'Resume' : 'Pause'}</button>` +
        `<button class="auto-btn danger" data-sact="remove" data-id="${escapeHtml(s.id)}">Delete</button></div>`;
    }).join('');
  }
  // Calendar-ish future time: "in 12m" / "in 3h" under a day, "tomorrow 9am" / "Mon 9am" beyond.
  function friendlyNextRun(ms) {
    const now = Date.now(); const diff = ms - now;
    if (diff <= 0) return 'due now';
    if (diff < 3600e3) return 'in ' + Math.max(1, Math.round(diff / 60e3)) + 'm';
    if (diff < 86400e3) return 'in ' + Math.round(diff / 3600e3) + 'h';
    const d = new Date(ms); const t = new Date(now);
    const hr = d.getHours(); const h12 = ((hr + 11) % 12) + 1; const ampm = hr < 12 ? 'am' : 'pm';
    const min = d.getMinutes(); const clock = h12 + (min ? ':' + String(min).padStart(2, '0') : '') + ampm;
    const dayDiff = Math.round((d.setHours(0, 0, 0, 0) - t.setHours(0, 0, 0, 0)) / 86400e3);
    if (dayDiff === 1) return 'tomorrow ' + clock;
    if (dayDiff < 7) return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(ms).getDay()] + ' ' + clock;
    return 'in ' + Math.round(diff / 86400e3) + 'd';
  }
  // Topbar 🔁 Scheduled badge = number of active (non-paused) schedules; hidden at zero.
  function refreshScheduledBadge(list) {
    const badge = document.getElementById('scheduled-count'); if (!badge) return;
    const n = (list || []).filter((s) => !s.paused).length;
    badge.textContent = n; badge.classList.toggle('hidden', n === 0);
  }
  autoListEl.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-sact]'); if (!b) return;
    const act = b.dataset.sact, id = b.dataset.id; b.disabled = true;
    const p = act === 'remove' ? api('/api/schedule/remove', { id }) : api('/api/schedule/update', { id, paused: act === 'pause' });
    p.then(() => loadAutomations()).catch(() => { b.disabled = false; });
  });
  { const ab = document.getElementById('automations-btn'); if (ab) ab.onclick = openAutomations; } // may be absent: scheduled tasks live in the sidebar now
  document.getElementById('scheduled-btn').onclick = openAutomations; // first-class topbar entry point
  document.getElementById('auto-close').onclick = closeAutomations;
  // Prime the topbar badge on load (and it re-refreshes after every add/pause/remove via renderAutomations).
  fetch('/api/schedules', { cache: 'no-store' }).then((r) => r.json()).then((r) => refreshScheduledBadge(r.schedules || [])).catch(() => {});
  autoOverlay.addEventListener('click', (e) => { if (e.target === autoOverlay) closeAutomations(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!reviewOverlay.classList.contains('hidden')) closeReview();
    if (!autoOverlay.classList.contains('hidden')) closeAutomations();
  });

  /* ---------- folder picker + context files ---------- */
  const fsOverlay = document.getElementById('fs-overlay');
  const fsListEl = document.getElementById('fs-list');
  const contextChipsEl = document.getElementById('context-chips');
  let fsPath = null;
  let fsParent = null; // server-provided parent of the current folder — drives the "Up" button
                       // (OS-agnostic: works for Windows C:\ roots where the old '/'-regex died)
  let fsHome = ''; // captured from listDir responses, used to shorten paths to "~"
  // Defensive fallback only — the server now returns each entry's full path (d.path), so this
  // POSIX join is no longer used to navigate. Kept separator-agnostic just in case it fires.
  const joinPath = (base, name) => (!base || base === '/' ? '' : base) + (/[\\]/.test(base || '') ? '\\' : '/') + name;
  function fmtSize(n) { if (n < 1024) return n + 'B'; if (n < 1048576) return Math.round(n / 1024) + 'K'; return (n / 1048576).toFixed(1) + 'M'; }
  function prettyHome(p) { return fsHome && p && p.startsWith(fsHome) ? '~' + p.slice(fsHome.length) : (p || ''); }
  function baseName(p) { return (p || '').split(/[/\\]/).filter(Boolean).pop() || p || ''; } // handles both '/' and Windows '\'
  let fsTargetInput = dirInput; // which input the folder picker writes to (New Task dir, or the wizard)
  let fsPickCb = null;          // optional: called with the chosen path when the founder confirms
  function openFolderPicker(target, cb) { fsTargetInput = target || dirInput; fsPickCb = cb || null; fsOverlay.classList.remove('hidden'); renderFsFavorites(); navTo(fsTargetInput.value.trim() || fsTargetInput.placeholder || ''); }
  function closeFolderPicker() { fsOverlay.classList.add('hidden'); fsPickCb = null; }
  function renderFsFavorites() {
    const el = document.getElementById('fs-favorites');
    const tops = topFolders();
    if (!tops.length) { el.innerHTML = ''; el.classList.add('hidden'); return; }
    el.classList.remove('hidden');
    el.innerHTML = tops.map((p) =>
      `<button class="fs-fav" data-path="${escapeHtml(p)}" type="button"><svg class="ic ic-folder fs-fav-ic" width="30" height="30"><use href="#sym-folder"/></svg><span class="fs-fav-txt"><span class="fs-fav-name">${escapeHtml(baseName(p))}</span><span class="fs-fav-path">${escapeHtml(prettyHome(p))}</span></span></button>`
    ).join('');
  }
  document.getElementById('fs-favorites').addEventListener('click', (e) => {
    const b = e.target.closest('.fs-fav'); if (!b || !b.dataset.path) return;
    navTo(b.dataset.path);
  });
  let fsSeq = 0;
  // Navigate INTO a folder — the only place the search box is cleared. loadFs()
  // itself never touches the search input (clobbering it mid-type was the "can't
  // type / flickers on every keystroke" bug).
  function navTo(p) { fsSearchInput.value = ''; fsInSearch = false; const nr = document.getElementById('fs-newrow'); if (nr) nr.classList.add('hidden'); loadFs(p); }
  async function loadFs(p) {
    const seq = ++fsSeq; // guard: rapid folder clicks can resolve out of order
    // OPTIMISTIC capture: set fsPath to the folder being opened NOW, before the async
    // /api/fs fetch resolves. Without this, a founder who clicks a folder then quickly
    // taps "Use this folder" captures the PREVIOUS fsPath (still the default), because
    // fsPath was only assigned after the fetch returned — the intermittent "picked folder
    // doesn't stick, task uses the default folder" race. The resolved r.path below still
    // overwrites this with the canonical path once the fetch lands.
    if (p) fsPath = p;
    fsListEl.innerHTML = '<div class="fs-empty">Loading…</div>';
    try {
      const r = await (await fetch('/api/fs' + (p ? '?path=' + encodeURIComponent(p) : ''), { cache: 'no-store' })).json();
      if (seq !== fsSeq) return; // a newer folder load superseded this one
      if (r.error) { fsListEl.innerHTML = '<div class="fs-empty">' + escapeHtml(friendlyError(r.error)) + '</div>'; return; }
      fsPath = r.path;
      fsParent = r.parent; // capture the server-provided parent for the "Up" button
      fsHome = r.home || fsHome;
      document.getElementById('fs-crumb').textContent = r.path;
      document.getElementById('fs-up').disabled = r.path === r.parent;
      document.getElementById('fs-count').textContent = r.counts.dirs + ' folders';
      fsListEl.innerHTML = r.dirs.map((d) =>
        `<div class="fs-item folder" data-dir="${escapeHtml(d.path || joinPath(r.path, d.name))}"><svg class="ic ic-folder fs-ic" width="22" height="22"><use href="#sym-folder"/></svg><span class="fs-name">${escapeHtml(d.name)}</span></div>`).join('')
        || '<div class="fs-empty">No folders here.</div>';
    } catch { fsListEl.innerHTML = '<div class="fs-empty">Could not open that folder.</div>'; }
  }
  fsListEl.addEventListener('click', (e) => { const f = e.target.closest('.fs-item.folder'); if (f) navTo(f.dataset.dir); });
  // Go up to the server-provided parent. OS-agnostic: on Windows the root is C:\ (not '/'),
  // and fs-up is already disabled when path === parent, so we never loop at the root.
  document.getElementById('fs-up').onclick = () => { if (fsParent && fsParent !== fsPath) navTo(fsParent); };
  // Create a new folder INSIDE the folder currently being browsed.
  const fsNewRow = document.getElementById('fs-newrow');
  const fsNewName = document.getElementById('fs-newname');
  const fsNewErr = document.getElementById('fs-newerr');
  function showNewErr(msg) { fsNewErr.textContent = msg || ''; fsNewErr.classList.toggle('hidden', !msg); }
  function openNewFolder() {
    if (!fsPath) return;               // only when a folder is actually open
    fsNewRow.classList.remove('hidden');
    showNewErr(''); fsNewName.value = ''; fsNewName.focus();
  }
  function closeNewFolder() { fsNewRow.classList.add('hidden'); showNewErr(''); fsNewName.value = ''; }
  async function createNewFolder() {
    const name = fsNewName.value.trim();
    if (!name) { showNewErr('Type a name for the new folder.'); fsNewName.focus(); return; }
    if (/[\/\\]/.test(name)) { showNewErr('A folder name can’t contain slashes.'); return; }
    showNewErr('');
    try {
      const r = await (await fetch('/api/fs/mkdir', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parent: fsPath, name }) })).json();
      if (r.error) { showNewErr(friendlyError(r.error)); return; }
      closeNewFolder();
      navTo(r.path);                   // hop straight into the folder we just made
    } catch { showNewErr('Could not create that folder.'); }
  }
  document.getElementById('fs-newfolder').onclick = () => { if (fsNewRow.classList.contains('hidden')) openNewFolder(); else closeNewFolder(); };
  document.getElementById('fs-newcreate').onclick = createNewFolder;
  document.getElementById('fs-newcancel').onclick = closeNewFolder;
  fsNewName.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); createNewFolder(); } else if (e.key === 'Escape') { e.preventDefault(); closeNewFolder(); } });
  document.getElementById('fs-use').onclick = () => { const cb = fsPickCb; const picked = fsPath; if (fsPath) { fsTargetInput.value = fsPath; if (fsTargetInput === dirInput) { folderPicked = true; updateDirCount(); lastFolder = fsPath; try { localStorage.setItem('lastFolder', fsPath); } catch (e2) { /* */ } renderFolderPill(); } } closeFolderPicker(); updateLaunchNote(); if (cb && picked) { try { cb(picked); } catch (e) { /* callback owns its own errors */ } } }; // renderFolderPill: refresh the chip so the picked folder actually shows (was stuck on the default); explicit lastFolder persist so it survives even if renderFolderPill is skipped
  document.getElementById('fs-cancel').onclick = closeFolderPicker;
  document.getElementById('fs-close').onclick = closeFolderPicker;
  fsOverlay.addEventListener('click', (e) => { if (e.target === fsOverlay) closeFolderPicker(); });
  const fsSearchInput = document.getElementById('fs-search');
  let fsInSearch = false; // true while the list is showing global search results
  let fsSearchTimer = null, fsSearchSeq = 0;
  fsSearchInput.addEventListener('input', () => {
    clearTimeout(fsSearchTimer);
    const q = fsSearchInput.value.trim();
    if (q.includes('/')) return; // full-path paste is handled on Enter, not live search
    if (q.length < 2) {
      // Cleared back below 2 chars — restore the current folder view ONCE (only if
      // we were showing search results), never on every keystroke.
      if (fsInSearch) { fsInSearch = false; loadFs(fsPath || ''); }
      return;
    }
    fsSearchTimer = setTimeout(() => runFsSearch(q), 180);
  });
  async function runFsSearch(q) {
    const seq = ++fsSearchSeq;
    // Only show the "Searching…" placeholder on the FIRST search — while refining,
    // keep the previous results on screen so the list doesn't flicker per keystroke.
    if (!fsInSearch) fsListEl.innerHTML = '<div class="fs-empty">Searching…</div>';
    fsInSearch = true;
    try {
      const r = await (await fetch('/api/fs/search?q=' + encodeURIComponent(q) + '&base=' + encodeURIComponent(fsPath || ''), { cache: 'no-store' })).json();
      if (seq !== fsSearchSeq) return; // a newer keystroke superseded this search
      if (r.error) { fsListEl.innerHTML = '<div class="fs-empty">' + escapeHtml(friendlyError(r.error)) + '</div>'; return; }
      document.getElementById('fs-count').textContent = r.matches.length + ' match' + (r.matches.length === 1 ? '' : 'es');
      fsListEl.innerHTML = r.matches.map((m) =>
        `<div class="fs-item folder fs-result" data-dir="${escapeHtml(m.path)}"><svg class="ic ic-folder fs-ic" width="22" height="22"><use href="#sym-folder"/></svg><span class="fs-name-wrap"><span class="fs-name">${escapeHtml(m.name)}</span><span class="fs-sub">${escapeHtml(prettyHome(m.path))}</span></span></div>`
      ).join('') || '<div class="fs-empty">No folders match.</div>';
    } catch { fsListEl.innerHTML = '<div class="fs-empty">Search failed.</div>'; }
  }
  fsSearchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && fsSearchInput.value.includes('/')) navTo(fsSearchInput.value.trim());
  });
  function renderContextChips() {
    contextChipsEl.innerHTML = contextFiles.map((f) => `<span class="ctx-chip">📎 ${escapeHtml(f.split('/').pop())}<span class="rm" data-f="${escapeHtml(f)}">✕</span></span>`).join('');
  }
  contextChipsEl.addEventListener('click', (e) => { const rm = e.target.closest('.rm'); if (!rm) return; contextFiles = contextFiles.filter((x) => x !== rm.dataset.f); renderContextChips(); if (!fsOverlay.classList.contains('hidden')) loadFs(fsPath); });
  let dirCountTimer = null;
  async function updateDirCount() {
    const p = dirInput.value.trim(); const out = document.getElementById('dir-filecount');
    if (!p) { out.textContent = ''; return; }
    try { const r = await (await fetch('/api/fs?path=' + encodeURIComponent(p))).json(); out.textContent = r.counts ? `· ${r.counts.files} files, ${r.counts.dirs} folders` : ''; } catch { out.textContent = ''; }
  }
  dirInput.addEventListener('input', () => { clearTimeout(dirCountTimer); dirCountTimer = setTimeout(updateDirCount, 500); });

  /* ---------- chat: a real side-question, never a task ---------- */
  const chatOverlay = document.getElementById('chat-overlay');
  const chatFeed = document.getElementById('chat-feed');
  const chatInput = document.getElementById('chat-input');
  const chatSend = document.getElementById('chat-send');
  let chatSid = null, chatMsgs = [];
  function openChat(sid, name) {
    // Ask is a clean side-conversation, NOT a transcript replay (that's "See
    // progress"). Start fresh so no internal prompt scaffolding leaks in.
    chatSid = sid; chatMsgs = [];
    document.getElementById('chat-title').textContent = '💬 ' + (name || 'Ask your team');
    chatOverlay.classList.remove('hidden');
    renderChat();
    setTimeout(() => chatInput.focus(), 40);
  }
  function closeChat() { chatOverlay.classList.add('hidden'); chatSid = null; }
  function renderChat() {
    if (!chatMsgs.length) { chatFeed.innerHTML = '<div class="chat-empty">Ask a quick question. If the channel is free you get an answer right here; if it’s mid-task, your question is picked up the moment it finishes.</div>'; return; }
    chatFeed.innerHTML = chatMsgs.map((m) => {
      if (m.role === 'system') return `<div class="chat-sys">${escapeHtml(m.text)}</div>`;
      if (m.typing) return '<div class="chat-msg office typing"><span></span><span></span><span></span></div>';
      const body = m.role === 'you' ? escapeHtml(m.text) : `<div class="ch-md">${mdLite(m.text)}</div>`;
      return `<div class="chat-msg ${m.role === 'you' ? 'you' : 'office'}">${body}</div>`;
    }).join('');
    chatFeed.scrollTop = chatFeed.scrollHeight;
  }
  function sendChat() {
    const msg = chatInput.value.trim(); if (!msg || !chatSid) return;
    chatInput.value = '';
    chatMsgs.push({ role: 'you', text: msg });
    const typing = { role: 'office', typing: true }; chatMsgs.push(typing);
    renderChat(); chatSend.disabled = true;
    api('/api/session/' + encodeURIComponent(chatSid) + '/ask', { message: msg }).then((r) => {
      chatMsgs = chatMsgs.filter((m) => m !== typing); chatSend.disabled = false;
      if (r && r.ok && r.answer) chatMsgs.push({ role: 'office', text: r.answer });
      else if (r && r.terminal) chatMsgs.push({ role: 'system', text: '🖥 This channel is your own terminal session — I can’t message into it from here. Ask it directly in the terminal where you started it.' });
      else if (r && r.busy) chatMsgs.push({ role: 'system', text: '⏳ This channel is mid-task. I can’t slip a question in without interrupting its work — it’ll be free to chat the moment it finishes.' });
      else chatMsgs.push({ role: 'system', text: friendlyError((r && r.error) || 'Couldn’t reach the channel.') });
      renderChat();
    }).catch((e) => { chatMsgs = chatMsgs.filter((m) => m !== typing); chatSend.disabled = false; chatMsgs.push({ role: 'system', text: friendlyError(e.message) }); renderChat(); });
  }
  chatSend.onclick = sendChat;
  document.getElementById('chat-close').onclick = closeChat;
  chatInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); } });
  chatOverlay.addEventListener('click', (e) => { if (e.target === chatOverlay) closeChat(); });

  /* ---------- cubicle ⚙️ settings + command menu ---------- */
  let cubMenuEl = null;
  function closeCubMenu() { if (cubMenuEl) { cubMenuEl.remove(); cubMenuEl = null; document.removeEventListener('click', closeCubMenu); } }
  function menuItem(html, onclick, danger) { const mi = el('div', 'mi' + (danger ? ' danger' : '')); mi.innerHTML = html; mi.onclick = (ev) => { ev.stopPropagation(); closeCubMenu(); onclick(); }; return mi; }
  // A tactile segmented row: label + pills. Picking updates live, keeps the menu open.
  function segRow(icon, label, pills, currentKey, onPick) {
    const row = el('div', 'deck-row');
    const lbl = el('div', 'deck-lbl'); lbl.textContent = icon + ' ' + label; row.appendChild(lbl);
    const seg = el('div', 'seg-mini');
    pills.forEach((p) => {
      const b = el('button'); b.type = 'button'; b.textContent = p.text; b.title = p.hint || '';
      if (p.key === currentKey) b.classList.add('on');
      b.onclick = (ev) => { ev.stopPropagation(); seg.querySelectorAll('button').forEach((x) => x.classList.remove('on')); b.classList.add('on'); onPick(p.val); };
      seg.appendChild(b);
    });
    row.appendChild(seg); return row;
  }
  // THE one work-mode control, channel/gear variant: same 3 pills + hints as the New
  // Task box (compact). A running desk maps its live `permissionMode` to the pill; picking
  // sets it the same way the old "Check with me?" row did — server-supported, mid-run safe.
  // The TRUE 3-mode model = permissionMode + the needsApproval review gate. Check-with-me
  // and Just-handle-it BOTH run full tools (bypassPermissions); the only difference is the
  // review gate. So each option carries both switches and we pick the current one from BOTH.
  const WORKMODE_CH = [
    { work: 'plan',   perm: 'plan',              approval: true,  mode: 'justdoit',   t: 'Plan it first',  h: 'Plans only. Nothing runs until you say go.' },
    { work: 'check',  perm: 'bypassPermissions', approval: true,  mode: 'workwithme', t: 'Check with me',  h: 'Pauses before anything sends, publishes, or spends.' },
    { work: 'handle', perm: 'bypassPermissions', approval: false, mode: 'justdoit',   t: 'Just handle it', h: 'Full autopilot. Pings only if truly stuck.' },
  ];
  // Truth table: plan → 'plan'; else needsApproval → 'check'; else → 'handle'.
  function workModeKey(c) { return c && c.permissionMode === 'plan' ? 'plan' : (c && c.needsApproval ? 'check' : 'handle'); }
  function workModeRow(c, onPick) {
    const cur = workModeKey(c);
    const row = el('div', 'deck-row wm-row');
    const lbl = el('div', 'deck-lbl'); lbl.textContent = '🔓 How should we work on this?'; row.appendChild(lbl);
    const picker = el('div', 'picker compact'); picker.setAttribute('role', 'radiogroup');
    WORKMODE_CH.forEach((o) => {
      const b = el('button', 'pick' + (o.work === cur ? ' on' : '')); b.type = 'button';
      b.innerHTML = '<span class="pt"><span class="pico"></span>' + o.t + '</span><span class="ph">' + o.h + '</span>';
      b.onclick = (ev) => {
        ev.stopPropagation();
        picker.querySelectorAll('.pick').forEach((x) => x.classList.remove('on'));
        b.classList.add('on');
        onPick({ permissionMode: o.perm, needsApproval: o.approval, mode: o.mode });
      };
      picker.appendChild(b);
    });
    row.appendChild(picker); return row;
  }
  const modelKey = (m) => !m ? '' : (/haiku/i.test(m) ? 'fast' : /sonnet/i.test(m) ? 'balanced' : /opus/i.test(m) ? 'deep' : /fable/i.test(m) ? 'ultra' : '');
  const effortKey = (e) => e === 'low' ? 'quick' : e === 'high' ? 'thorough' : e === 'max' ? 'max' : '';
  // Clicking a desk on the floor opens its controls, anchored at the click.
  function openCabin(c, sx, sy) {
    closeCubMenu();
    if (!c) return;
    const name = c.name || 'Desk';
    const menu = el('div', 'cub-menu deck cabin-menu');
    // header + quick actions (progress / ask / add work / result / review)
    menu.appendChild(el('div', 'deck-title', name));
    if (c.liveStatus && c.liveStatus.label) {
      const LIVE_ICON = { working: '🛠', blocked: '🚧', done: '✅', idle: '💤' };
      const lw = el('div', 'deck-live-status');
      const tag = el('span', 'mve-tag live-' + c.liveStatus.state);
      tag.textContent = (LIVE_ICON[c.liveStatus.state] || '•') + ' ' + c.liveStatus.label;
      lw.appendChild(tag); menu.appendChild(lw);
    }
    menu.appendChild(menuItem('👁 <span>See progress</span>', () => openPeek(c.sessionId)));
    // Chat and Add-work only make sense for desks the OFFICE runs. A terminal
    // session (your own `claude`) can't be reached from here — offering them just
    // produced the confusing "busy" replies. It stays observe-only (banner below).
    if (c.isLaunched) {
      menu.appendChild(menuItem('💬 <span>Open channel</span>', () => openChannel(c.sessionId)));
      menu.appendChild(menuItem('＋ <span>Add work</span>', () => openAddTask(c.sessionId)));
    }
    // Queued (waiting-to-start) work — shown so it can't get lost, each cancellable.
    (c.queued || []).forEach((q) => {
      const mi = el('div', 'mi mi-queued');
      mi.innerHTML = '⏳ <span class="miq-txt">' + escapeHtml(q.title || 'Queued work') + '</span><button class="miq-x" type="button" title="Cancel this queued work">✕</button>';
      mi.querySelector('.miq-x').onclick = (ev) => { ev.stopPropagation(); closeCubMenu(); api('/api/task/dequeue', { sessionId: c.sessionId, queueId: q.id }).then(() => tick()); };
      menu.appendChild(mi);
    });
    if (c.ask && c.ask.question) menu.appendChild(menuItem('🙋 <span>Answer their question</span>', () => openAsk({ name, sessionId: c.sessionId, ask: c.ask })));
    if (c.status === 'review' && c.taskId) menu.appendChild(menuItem('✋ <span>Review draft</span>', () => openReview(c.taskId, name)));
    menu.appendChild(el('div', 'sep'));
    if (c.isLaunched && c.taskId) {
      menu.appendChild(el('div', 'deck-title', 'Worker controls'));
      menu.appendChild(segRow('⚡', 'Effort', [
        { key: 'fast', text: tierLabel('fast', 'Quick (Haiku)'), val: { model: modelIdByTier('fast') }, hint: 'Fastest, lightest' },
        { key: 'balanced', text: tierLabel('balanced', 'Balanced (Sonnet)'), val: { model: modelIdByTier('balanced') }, hint: 'A solid default' },
        { key: 'deep', text: tierLabel('deep', 'Deep (Opus)'), val: { model: modelIdByTier('deep') }, hint: 'Deep reasoning for hard problems' },
        { key: 'ultra', text: tierLabel('ultra', 'Ultra (Fable)'), val: { model: modelIdByTier('ultra') }, hint: 'Maximum capability' },
      ], modelKey(c.model), (v) => setSetting(c.taskId, v)));
      menu.appendChild(workModeRow(c, (v) => setSetting(c.taskId, v)));
      menu.appendChild(el('div', 'deck-note', 'Takes effect on this worker’s next run.'));
      menu.appendChild(el('div', 'sep'));
      menu.appendChild(menuItem('🎯 <span>' + (c.goal ? 'Change goal' : 'Set a goal') + '</span>', () => openGoal(c.taskId, name, c.goal)));
      menu.appendChild(el('div', 'sep'));
      menu.appendChild(remoteControlRow(c, name));
      menu.appendChild(el('div', 'sep'));
      const life = el('div', 'deck-life');
      const rb = el('button', 'life-btn'); rb.innerHTML = '🔄 Restart'; rb.onclick = (ev) => { ev.stopPropagation(); closeCubMenu(); cubAction('/api/task/restart', c.taskId); };
      const cb = el('button', 'life-btn'); cb.innerHTML = '🗑 Delete'; cb.onclick = (ev) => { ev.stopPropagation(); closeCubMenu(); askConfirm({ title: 'Delete this channel?', body: 'Delete “' + name + '” and its whole history? This can’t be undone.', confirmLabel: '🗑 Delete', danger: true, onConfirm: () => api('/api/task/close', { id: c.taskId, mode: 'delete' }).then(() => { refreshArchive(); closeChannel(); tick(); }).catch(() => {}) }); };
      life.appendChild(rb); life.appendChild(cb); menu.appendChild(life);
    } else {
      // A session the founder started in their OWN terminal. The office can't reach
      // in to change its model/effort/rewind — that's controlled where it was started.
      const banner = el('div', 'deck-term');
      banner.innerHTML = '<div class="dt-title">🖥 Your terminal session</div>' +
        '<div class="dt-body">Effort and rewind are steered in the terminal where you started this. ' +
        'Workers you launch with <strong>＋ New</strong> get all those controls right here.</div>';
      menu.appendChild(banner);
      if (c.model) { const m = el('div', 'deck-term-model'); m.innerHTML = '🧠 Running on <strong>' + escapeHtml(prettyModelLabel(c.model)) + '</strong>'; menu.appendChild(m); }
      menu.appendChild(el('div', 'sep'));
      const db = el('button', 'life-btn danger'); db.innerHTML = '⏹ End & dismiss';
      db.onclick = (ev) => { ev.stopPropagation(); closeCubMenu(); confirmKill(c.sessionId, name, c.status === 'busy'); };
      menu.appendChild(db);
      menu.appendChild(el('div', 'deck-note', 'Ends the session — stops its process and removes the channel. You’ll be asked to confirm.'));
    }
    document.body.appendChild(menu);
    const mw = menu.offsetWidth, mh = menu.offsetHeight;
    const left = Math.max(8, Math.min(sx, window.innerWidth - mw - 8));
    let top = sy + 8; if (top + mh > window.innerHeight - 8) top = Math.max(8, sy - mh - 8);
    menu.style.left = (left + window.scrollX) + 'px';
    menu.style.top = (top + window.scrollY) + 'px';
    cubMenuEl = menu;
    setTimeout(() => document.addEventListener('click', closeCubMenu), 0);
  }
  // Quick model/effort/mode controls, right in the channel — no gear-menu hunt
  // needed. Same worker-settings plumbing as openCabin's fuller menu, just the
  // three dials a founder actually reaches for while mid-conversation with a
  // desk. Mode is deliberately just Auto/Plan here (the full Look/Edit/Full
  // 3-way still lives in the ⚙ menu for anyone who wants the middle option).
  // Collapsed by default so the conversation gets the room. A single tappable
  // summary line stands in for the whole effort + work-mode + folder block; tap
  // to reveal the real controls inline. State survives the frequent SSE re-renders
  // (a tick can't slam an expanded panel shut mid-edit).
  let chQuickExpanded = false;
  const EFFORT_SHORT = { fast: 'Quick', balanced: 'Balanced', deep: 'Deep', ultra: 'Ultra' };
  // Label from the true truth table (permissionMode + needsApproval), not permissionMode alone
  // (check & handle are both bypassPermissions — only the review gate separates them).
  function workModeShortLabel(c) { return c && c.permissionMode === 'plan' ? 'Plan it first' : (c && c.needsApproval ? 'Check with me' : 'Just handle it'); }
  function renderChQuickSettings() {
    const box = document.getElementById('ch-quick-settings');
    const c = chSid ? cubById.get(chSid) : null;
    if (!c || !c.isLaunched || !c.taskId) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    box.innerHTML = '';
    // The folder is now folded into the summary chip below — hide the separate
    // read-only path row so it isn't shown twice (and reclaim that line too).
    const folRow = document.getElementById('ch-folder');
    if (folRow) { folRow.classList.add('hidden'); }

    // Friendly, human folder name only in the collapsed line — never the /Users/... path.
    const friendly = c.folder || 'this project';
    const effShort = EFFORT_SHORT[modelKey(c.model)] || 'Balanced';
    const wmShort = workModeShortLabel(c);

    // COLLAPSED: one tappable line — ⚡ Effort · Work-mode · 📁 Folder ▾
    const chip = el('button', 'chq-chip'); chip.type = 'button';
    chip.setAttribute('aria-expanded', chQuickExpanded ? 'true' : 'false');
    chip.setAttribute('aria-label', 'Worker settings: ' + effShort + ', ' + wmShort + ', folder ' + friendly + '. Tap to change.');
    chip.innerHTML =
      '<span class="chq-seg">⚡ ' + escapeHtml(effShort) + '</span>' +
      '<span class="chq-dot">·</span>' +
      '<span class="chq-seg">' + escapeHtml(wmShort) + '</span>' +
      '<span class="chq-dot">·</span>' +
      '<span class="chq-seg chq-fol">📁 ' + escapeHtml(friendly) + '</span>' +
      '<span class="chq-caret" aria-hidden="true">▾</span>';

    // File board CTA — always available, floats to the RIGHT of this bar. Deliberately a
    // small icon and NOT a thumbnail: a shrunk architecture diagram doesn't do it justice.
    // Click opens the whiteboard to draw (empty board) or view (existing one).
    const qrow = el('div', 'chq-row');
    qrow.appendChild(chip);
    const boardBtn = el('button', 'chq-board'); boardBtn.type = 'button';
    boardBtn.title = 'Whiteboard — draw or view';
    boardBtn.setAttribute('aria-label', 'Open the team whiteboard');
    boardBtn.innerHTML = boardBtnHTML('Whiteboard'); // static label + glyph — no escaping needed
    boardBtn.onclick = (ev) => { ev.stopPropagation(); openBoard(chSid); };
    qrow.appendChild(boardBtn);
    applyBoardBtnHighlight(boardBtn, chSid); // emphasize when this channel's board has content
    box.appendChild(qrow);

    // EXPANDED: the real controls, inline. Blurbs live here (and in New Task) — not in the chip.
    const panel = el('div', 'chq-panel');
    panel.appendChild(segRow('⚡', 'Effort', [
      { key: 'fast', text: tierLabel('fast', 'Quick (Haiku)'), val: { model: modelIdByTier('fast') }, hint: 'Fastest, lightest' },
      { key: 'balanced', text: tierLabel('balanced', 'Balanced (Sonnet)'), val: { model: modelIdByTier('balanced') }, hint: 'A solid default' },
      { key: 'deep', text: tierLabel('deep', 'Deep (Opus)'), val: { model: modelIdByTier('deep') }, hint: 'Deep reasoning for hard problems' },
      { key: 'ultra', text: tierLabel('ultra', 'Ultra (Fable)'), val: { model: modelIdByTier('ultra') }, hint: 'Maximum capability' },
    ], modelKey(c.model), (v) => { setSetting(c.taskId, v); collapseQuick(); }));
    panel.appendChild(workModeRow(c, (v) => { setSetting(c.taskId, v); collapseQuick(); }));
    // Full path lives ONLY here in the expanded view — read-only, set at launch.
    const folInfo = el('div', 'chq-folinfo');
    folInfo.innerHTML = '<span class="chf-ic">📁</span><span class="chf-lbl">Project files</span>' +
      '<span class="chf-path">' + escapeHtml(c.cwd || friendly) + '</span>' +
      '<span class="chf-lock" title="Set when this channel started — can’t be changed">🔒</span>';
    if (c.cwd) folInfo.title = c.cwd;
    panel.appendChild(folInfo);
    box.appendChild(panel);

    function collapseQuick() { chQuickExpanded = false; box.classList.remove('open'); chip.setAttribute('aria-expanded', 'false'); }
    chip.onclick = (ev) => {
      ev.stopPropagation();
      chQuickExpanded = !chQuickExpanded;
      box.classList.toggle('open', chQuickExpanded);
      chip.setAttribute('aria-expanded', chQuickExpanded ? 'true' : 'false');
    };
    box.classList.toggle('open', chQuickExpanded);
    box.classList.remove('hidden');
  }
  // Tap anywhere outside the settings block collapses it back to the one-line chip.
  document.addEventListener('click', (e) => {
    if (!chQuickExpanded) return;
    const box = document.getElementById('ch-quick-settings');
    if (box && !box.contains(e.target)) { chQuickExpanded = false; box.classList.remove('open'); const chip = box.querySelector('.chq-chip'); if (chip) chip.setAttribute('aria-expanded', 'false'); }
  });
  function remoteControlRow(c, name) {
    const wrap = el('div', 'deck-phone-wrap');
    if (c.remoteOn && c.remoteUrl) {
      wrap.classList.add('on');
      const l = el('div', 'dpo-l');
      l.innerHTML = '<div class="dpo-title">📱 On your phone</div>' +
        '<a class="dpo-link" href="' + escapeHtml(c.remoteUrl) + '" target="_blank" rel="noopener">Open in Claude app / claude.ai/code ↗</a>'; // purity-allow: remote-control UI, Phase-2 capability-gated (WP-17)
      wrap.appendChild(l);
      const off = el('button', 'dpo-off'); off.type = 'button'; off.textContent = 'Turn off';
      off.onclick = (ev) => { ev.stopPropagation(); closeCubMenu(); api('/api/task/remote', { id: c.taskId, action: 'stop' }).then(() => tick()); };
      wrap.appendChild(off);
    } else {
      const btn = el('button', 'deck-phone'); btn.type = 'button'; btn.innerHTML = '📱 Take this to your phone';
      btn.onclick = (ev) => {
        ev.stopPropagation(); btn.disabled = true; btn.textContent = 'Connecting…';
        api('/api/task/remote', { id: c.taskId, action: 'start' }).then((r) => {
          if (r && r.ok && r.url) { closeCubMenu(); showRemoteToast(name, r.url); tick(); }
          else { btn.disabled = false; btn.textContent = friendlyError((r && r.error) || 'Couldn’t connect — try again'); }
        }).catch(() => { btn.disabled = false; btn.innerHTML = '📱 Take this to your phone'; });
      };
      wrap.appendChild(btn);
    }
    return wrap;
  }
  function showRemoteToast(name, url) {
    const old = document.getElementById('remote-toast'); if (old) old.remove();
    const t = el('div', 'remote-toast'); t.id = 'remote-toast';
    t.innerHTML = '<div class="rt-emoji">📱</div><div class="rt-body">' +
      '<div class="rt-title">' + escapeHtml(name) + ' is now on your phone</div>' +
      '<div class="rt-sub">Open the <strong>Claude app → Code</strong> tab, or on a browser:</div>' +
      '<a class="rt-link" href="' + escapeHtml(url) + '" target="_blank" rel="noopener">' + escapeHtml(url.replace(/^https:\/\//, '')) + ' ↗</a></div>' +
      '<button class="rt-x" type="button" aria-label="Dismiss">✕</button>';
    t.querySelector('.rt-x').onclick = () => t.remove();
    document.body.appendChild(t);
    setTimeout(() => { if (t.parentNode) t.remove(); }, 15000);
  }
  function setSetting(taskId, patch) {
    // Optimistic: reflect the new effort/mode in the collapsed chip the instant it's
    // picked — don't wait for the next poll. tick() then reconciles with the server.
    const cub = [...cubById.values()].find((x) => x.taskId === taskId);
    if (cub) { Object.assign(cub, patch); try { renderChQuickSettings(); } catch (e) { /* */ } }
    api('/api/task/settings', { id: taskId, ...patch }).then(() => tick()).catch(() => {});
  }
  function cubAction(path, id) { api(path, { id }).then(() => tick()).catch(() => {}); }
  // Hide a lingering desk from the office (does NOT kill the process). Remove it
  // from the floor immediately, then persist server-side so it stays hidden.
  function dismissCabin(sessionId) {
    const node = cubEls.get(sessionId);
    if (node) { if (tipNode && (node === tipNode || node.contains(tipNode))) hideTip(); node.classList.add('leaving'); setTimeout(() => { node.remove(); }, 220); cubEls.delete(sessionId); }
    api('/api/session/dismiss', { sessionId }).then(() => tick()).catch(() => tick());
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    closeCubMenu();
    if (!fsOverlay.classList.contains('hidden')) closeFolderPicker();
    if (!chatOverlay.classList.contains('hidden')) closeChat();
  });

  /* ---------- Usage: the founder's Claude SUBSCRIPTION usage (percent used, resets,
       per-model, and which teammates drove it). NOT a dollar bill — no cost is ever
       shown. Data comes from the office's /api/usage (which runs Claude's own /usage).
       Auto-refreshes every few minutes ONLY while this view is open. ---------- */
  const usageBody = document.getElementById('usage-body');
  const fmtNumUz = (n) => Math.round(n || 0).toLocaleString('en-US');
  let usageTimer = null, usageLoading = false;

  function usageBar(pct) {
    const p = Math.max(0, Math.min(100, Math.round(pct == null ? 0 : pct)));
    const tone = p >= 90 ? 'hot' : p >= 70 ? 'warm' : 'ok';
    return `<div class="uz-bar uz-${tone}"><span class="uz-fill" style="width:${p}%"></span></div>`;
  }
  function usageMeter(item, primary) {
    if (!item) return '';
    const pct = item.pct == null ? null : item.pct;
    // Local-estimate engines (OpenAI/codex) expose no quota % — show the real token
    // count instead of a dead "—" and an empty bar. No fake percentage.
    const isLocal = pct == null && item.tokens != null;
    const label = item.exhausted ? 'Used up' : (pct != null ? pct + '%' : (isLocal ? fmtNumUz(item.tokens) + ' tokens' : '—'));
    return `<div class="uz-meter${primary ? ' uz-primary' : ''}${item.exhausted ? ' uz-exhausted' : ''}">` +
      `<div class="uz-meter-top"><span class="uz-label">${escapeHtml(item.label || '')}</span>` +
      `<span class="uz-pct">${label}</span></div>` +
      // Only draw the fill bar when we have a real % (or exhaustion); a local token
      // estimate has no denominator, so no bar.
      ((pct != null || item.exhausted) ? usageBar(item.exhausted ? 100 : pct) : '') +
      (isLocal && item.turns != null ? `<div class="uz-reset">${fmtNumUz(item.turns)} task${item.turns === 1 ? '' : 's'} counted</div>` : '') +
      (item.resets ? `<div class="uz-reset">Resets ${escapeHtml(item.resets)}</div>` : '') + `</div>`;
  }
  function usageEmpty(title, sub) {
    return `<div class="uz-empty"><div class="uz-empty-title">${escapeHtml(title)}</div><div class="uz-empty-sub">${escapeHtml(sub)}</div></div>`;
  }
  function renderUsage(d) {
    if (!d || d.available === false) {
      if (d && d.loggedIn === false) return void (usageBody.innerHTML = usageEmpty('Sign in to see your usage', 'Your team isn’t signed in to Claude yet. Sign in from the banner and this fills in automatically.'));
      if (d && (d.cliMissing || d.reason === 'cli-missing')) return void (usageBody.innerHTML = usageEmpty('Usage unavailable', 'The Claude tool isn’t installed on this computer, so usage can’t be read.'));
      // Signed in, but this computer’s Claude Code is too old to report usage. Tell the
      // founder exactly what to do instead of a dead "unavailable". Tasks still work.
      if (d && d.reason === 'unsupported') return void (usageBody.innerHTML = usageEmpty('Update Claude Code to see usage',
        'Your team is signed in and working — but the Claude tool on this computer is an older version that can’t report usage yet' +
        (d.cliVersion ? ' (found ' + d.cliVersion + ')' : '') + '. Update Claude Code, then reopen this tab.'));
      return void (usageBody.innerHTML = usageEmpty('Usage unavailable right now', 'Couldn’t read your usage this time — it’ll retry on its own.'));
    }
    let html = '';
    if (d.limitHit) {
      const reset = (d.session && d.session.exhausted && d.session.resets) || (d.weekAll && d.weekAll.exhausted && d.weekAll.resets) || '';
      html += `<div class="uz-limit">Your Claude usage is used up for now — nothing’s broken. Reply in any paused channel${reset ? ' after ' + escapeHtml(reset) : ' once it resets'} and your team picks it right back up.</div>`;
    }
    if (d.localEstimate || d.source === 'local') {
      html += `<div class="uz-note">${escapeHtml(d.caption || 'Estimated locally from your own tasks — your provider doesn’t share quota with apps, so this is a token tally, not a bill or a limit.')}</div>`;
    } else {
      html += '<div class="uz-note">You’re on your Claude subscription — this shows how much of it you’ve used, not a bill.</div>';
    }
    html += '<div class="uz-meters">';
    html += usageMeter(d.session, true);
    html += usageMeter(d.weekAll, true);
    (d.models || []).forEach((mo) => { html += usageMeter(mo, false); });
    html += '</div>';
    if (d.promo) html += `<div class="uz-promo">🎁 ${escapeHtml(d.promo)}</div>`;
    if ((d.periods || []).length) {
      html += '<div class="uz-sec-h">What’s driving your usage</div>';
      if (d.contribNote) html += `<div class="uz-approx">${escapeHtml(d.contribNote)}</div>`;
      (d.periods || []).forEach((p) => {
        html += `<div class="uz-period"><div class="uz-period-h"><span class="uz-period-label">${escapeHtml(p.label)}</span>` +
          `<span class="uz-period-meta">${fmtNumUz(p.requests)} requests · ${fmtNumUz(p.sessions)} sessions</span></div>`;
        if ((p.notes || []).length) html += '<ul class="uz-notes">' + p.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('') + '</ul>';
        if ((p.subagents || []).length) {
          const max = Math.max.apply(null, p.subagents.map((s) => s.pct).concat([1]));
          html += '<div class="uz-subs-h">Which teammates used it</div><div class="uz-subs">' +
            p.subagents.map((s) => `<div class="uz-sub"><span class="uz-sub-name">${escapeHtml(s.name)}</span>` +
              `<div class="uz-sub-bar"><span class="uz-sub-fill" style="width:${Math.round(s.pct / max * 100)}%"></span></div>` +
              `<span class="uz-sub-pct">${s.pct}%</span></div>`).join('') + '</div>';
        }
        html += '</div>';
      });
    }
    usageBody.innerHTML = html;
  }
  function stampUsageUpdated(ts) {
    const el = document.getElementById('usage-updated');
    if (!el) return;
    const dt = ts ? new Date(ts) : new Date();
    el.textContent = 'Updated ' + dt.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  function loadUsage(mode) {
    if (usageLoading) return;
    usageLoading = true;
    if (mode === 'hard' || !usageBody.innerHTML) usageBody.innerHTML = '<div class="uz-loading">Checking your usage…</div>';
    const refresh = mode === 'hard' || mode === 'refresh';
    fetch('/api/usage' + (refresh ? '?refresh=1' : ''), { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => { renderUsage(d); stampUsageUpdated(d && d.updatedAt); })
      .catch(() => { usageBody.innerHTML = usageEmpty('Usage unavailable right now', 'Couldn’t reach your office just now — it’ll retry.'); })
      .finally(() => { usageLoading = false; });
  }
  function startUsageAuto() { stopUsageAuto(); usageTimer = setInterval(() => { if (curView === 'usage' && !document.hidden) loadUsage('refresh'); }, 4 * 60 * 1000); }
  function stopUsageAuto() { if (usageTimer) { clearInterval(usageTimer); usageTimer = null; } }
  function openUsage() { showView('usage'); loadUsage('hard'); startUsageAuto(); }
  function closeUsage() { stopUsageAuto(); showView('floor'); }
  document.getElementById('usage-btn').onclick = openUsage;
  document.getElementById('usage-close').onclick = closeUsage;
  document.getElementById('usage-refresh').onclick = () => loadUsage('refresh');

  /* ---------- Founder First (Northstar): intelligent founder planner (server-persisted) ---------- */
  const mydayOverlay = document.getElementById('myday-overlay');
  let myDay = { items: [], archive: [], day: 1 };
  const FF_ROLES = ['Product', 'Sales', 'Fundraising', 'Hiring', 'Ops', 'Personal'];
  const FF_DAY = 86400000;
  let ffView = 'today';
  let ffFilter = 'All';
  let ffEditId = null;       // id of the task whose inline editor tray is open (one at a time)
  let ffDragId = null;       // id of the row currently being dragged in the All Tasks list
  let ffEffort = 1;          // add-box effort (S=1, M=3, L=5)
  let ffEndBusy = false;
  const CELEB = ['Nice. One down.', "That's done.", 'Off your plate.', 'Good one.'];
  let ffCelebIx = 0;
  // Priority weights (founder-set): impact, urgency, role-balance, effort, momentum, staleness. Overdue flat +15.
  const FF_W = { impact: .30, urgency: .25, role: .15, effort: .10, momentum: .10, stale: .10 };

  const ffNow = () => Date.now();
  const ffTodayMid = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };
  function ffTodayISO() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function ffId() { return 'md_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function mydaySave() { api('/api/myday', myDay).catch(() => { /* keep local; retries next change */ }); }

  // BACKWARD COMPAT: old My Day items had {desc, time(clock), prio, ...}. Map every item to the
  // Northstar shape, defaulting anything missing so legacy myday.json loads without crashing.
  const PRIO_IMPACT = { high: 5, mid: 3, low: 2 };
  function ffMigrate(it) {
    if (!it || typeof it !== 'object') it = {};
    const created = it.createdAt || ffNow();
    return {
      id: it.id || ffId(),
      title: (it.title != null ? it.title : it.desc) || '(untitled)',
      role: FF_ROLES.indexOf(it.role) >= 0 ? it.role : 'Ops',
      // legacy 'time' was a clock time (HH:MM), not a date — do not treat as deadline
      deadline: (typeof it.deadline === 'number') ? it.deadline : null,
      effort: [1, 3, 5].indexOf(it.effort) >= 0 ? it.effort : (it.prio === 'high' ? 3 : it.prio === 'low' ? 1 : 3),
      impact: (it.impact >= 1 && it.impact <= 5) ? it.impact : (PRIO_IMPACT[it.prio] || 3),
      createdAt: created,
      lastTouched: it.lastTouched || it.touched || created,
      done: !!it.done,
      doneAt: it.doneAt || (it.done ? created : null),
      carried: !!it.carried,
      carryDays: it.carryDays || 0,
      // manual drag-order for the All Tasks list; null until first assigned (see ffEnsureOrder)
      order: (typeof it.order === 'number') ? it.order : null
    };
  }
  // Highest manual order currently in use (open items), 0 if none.
  function ffMaxOrder() { return myDay.items.reduce((m, t) => (typeof t.order === 'number' && t.order > m ? t.order : m), 0); }
  // Give any open task without a manual order one, seeded by score so the first
  // render of All Tasks is sensibly ranked; returns true if anything changed.
  function ffEnsureOrder() {
    const missing = ffOpen().filter((t) => typeof t.order !== 'number');
    if (!missing.length) return false;
    let max = ffMaxOrder();
    ffScored(missing).forEach((x) => { max += 1; x.t.order = max; });
    return true;
  }
  function ffLoad(d) {
    myDay = {
      items: (Array.isArray(d.items) ? d.items : []).map(ffMigrate),
      archive: Array.isArray(d.archive) ? d.archive : [],
      day: Number(d.day) || 1,
      streak: Number(d.streak) || 0,
      lastDoneDay: d.lastDoneDay || null
    };
  }

  // ---- PRIORITY ENGINE ----
  function ffRoleAttention() {
    const map = {}; FF_ROLES.forEach((r) => { map[r] = 0; });
    myDay.items.forEach((t) => { const w = Math.max(t.lastTouched || 0, t.doneAt || 0); if (w > map[t.role]) map[t.role] = w; });
    return map;
  }
  function ffFactors(t, ctx) {
    ctx = ctx || { att: ffRoleAttention() };
    const T = ffTodayMid();
    const nImpact = (t.impact - 1) / 4;
    let nUrg = 0.15, urgLabel = 'No deadline', overdue = false, days = null;
    if (t.deadline != null) {
      days = Math.round((t.deadline - T) / FF_DAY);
      if (days < 0) { nUrg = 1; overdue = true; urgLabel = 'Overdue ' + (-days) + 'd'; }
      else if (days === 0) { nUrg = 0.95; urgLabel = 'Due today'; }
      else if (days === 1) { nUrg = 0.8; urgLabel = 'Due tomorrow'; }
      else if (days <= 3) { nUrg = 0.6; urgLabel = 'Due in ' + days + 'd'; }
      else if (days <= 7) { nUrg = 0.4; urgLabel = 'Due in ' + days + 'd'; }
      else { nUrg = 0.22; urgLabel = 'Due in ' + days + 'd'; }
    }
    const roleGap = (ffNow() - (ctx.att[t.role] || ffNow())) / FF_DAY;
    const nRole = Math.max(0, Math.min(1, roleGap / 10));
    const nEffort = (5 - t.effort) / 4;
    const sinceTouch = (ffNow() - (t.lastTouched || t.createdAt)) / FF_DAY;
    const nMom = sinceTouch < 1 ? 1 : sinceTouch < 2 ? 0.5 : sinceTouch < 4 ? 0.2 : 0;
    const ageDays = (ffNow() - t.createdAt) / FF_DAY;
    const nStale = Math.min(1, ageDays / 14);
    let score = 100 * (FF_W.impact * nImpact + FF_W.urgency * nUrg + FF_W.role * nRole + FF_W.effort * nEffort + FF_W.momentum * nMom + FF_W.stale * nStale);
    if (overdue) score += 15;
    score = Math.round(Math.max(0, Math.min(100, score)));
    return {
      score, overdue, urgLabel, ageDays: Math.floor(ageDays),
      fImpact: Math.round(FF_W.impact * nImpact * 100),
      fUrg: Math.round(FF_W.urgency * nUrg * 100),
      fRole: Math.round(FF_W.role * nRole * 100),
      fEffort: Math.round(FF_W.effort * nEffort * 100),
      fMom: Math.round(FF_W.momentum * nMom * 100),
      fStale: Math.round(FF_W.stale * nStale * 100)
    };
  }
  function ffScored(list) { const ctx = { att: ffRoleAttention() }; return list.map((t) => ({ t, f: ffFactors(t, ctx) })).sort((a, b) => b.f.score - a.f.score); }
  // Focus-3: top by score, max 2 of the same role, #1 = the one thing.
  function ffFocus3(ranked) {
    const pick = [], cnt = {};
    for (const x of ranked) { const r = x.t.role; if ((cnt[r] || 0) >= 2) continue; pick.push(x); cnt[r] = (cnt[r] || 0) + 1; if (pick.length === 3) break; }
    if (pick.length < 3) { for (const x of ranked) { if (pick.indexOf(x) < 0) { pick.push(x); if (pick.length === 3) break; } } }
    return pick;
  }
  const ffOpen = () => myDay.items.filter((t) => !t.done);
  const ffDone = () => myDay.items.filter((t) => t.done);
  // Today's queue: overdue / no-far-deadline / due within 3 days, ranked.
  function ffTodayQueue() {
    const T = ffTodayMid();
    return ffScored(ffOpen()).filter((x) => x.t.deadline == null || x.t.deadline <= T + 3 * FF_DAY);
  }

  // ---- ACTIONS ----
  function mydayAdd() {
    const el = document.getElementById('myday-desc');
    const title = (el.value || '').trim();
    if (!title) { el.classList.add('myday-shake'); setTimeout(() => el.classList.remove('myday-shake'), 400); el.focus(); return; }
    const dueV = document.getElementById('ff-due').value;
    myDay.items.push({
      id: ffId(), title,
      role: document.getElementById('ff-role').value,
      deadline: dueV ? new Date(dueV + 'T00:00:00').getTime() : null,
      effort: ffEffort,
      impact: +document.getElementById('ff-impact').value,
      createdAt: ffNow(), lastTouched: ffNow(), done: false, doneAt: null, carried: false, carryDays: 0,
      order: ffMaxOrder() + 1
    });
    el.value = ''; document.getElementById('ff-due').value = '';
    mydaySave(); ffRender(); el.focus();
  }
  function ffFind(id) { return myDay.items.find((i) => i.id === id); }
  function ffBumpStreak() {
    const d = ffTodayMid();
    if (myDay.lastDoneDay === d) return;
    if (myDay.lastDoneDay === d - FF_DAY) myDay.streak = (myDay.streak || 0) + 1; else myDay.streak = 1;
    myDay.lastDoneDay = d;
  }
  function ffToggleDone(id) {
    const it = ffFind(id); if (!it) return;
    it.done = !it.done; it.doneAt = it.done ? ffNow() : null; it.lastTouched = ffNow();
    if (it.done) { it.carried = false; ffBumpStreak(); ffCelebrate(); }
    mydaySave(); ffRender();
  }
  function ffSnooze(id) {
    const it = ffFind(id); if (!it) return;
    const base = Math.max(it.deadline || 0, ffTodayMid());
    it.deadline = base + FF_DAY; it.lastTouched = ffNow(); mydaySave(); ffRender();
  }
  // Inline edit: clicking the pencil toggles an in-row editor tray (no dialog).
  function ffEdit(id) { ffEditId = (ffEditId === id) ? null : id; ffRender(); }
  // Commit a single quick attribute edited in place; keeps the tray open.
  function ffSetField(id, field, value) {
    const it = ffFind(id); if (!it) return;
    if (field === 'title') { const v = (value || '').trim(); if (!v) return; it.title = v; }
    else if (field === 'role') { if (FF_ROLES.indexOf(value) >= 0) it.role = value; }
    else if (field === 'due') { it.deadline = value ? new Date(value + 'T00:00:00').getTime() : null; }
    else if (field === 'effort') { const e = +value; if ([1, 3, 5].indexOf(e) >= 0) it.effort = e; }
    else if (field === 'impact') { const i = +value; if (i >= 1 && i <= 5) it.impact = i; }
    else return;
    it.lastTouched = ffNow(); mydaySave(); ffRender();
  }
  function ffDelete(id) {
    if (!window.confirm('Delete this task?')) return;
    myDay.items = myDay.items.filter((i) => i.id !== id); mydaySave(); ffRender();
  }
  function ffCelebrate() {
    const el = document.getElementById('myday-endnote'); if (!el) return;
    el.textContent = CELEB[ffCelebIx % CELEB.length]; ffCelebIx++;
    el.classList.add('myday-note-celebrate');
    clearTimeout(el._t); el._t = setTimeout(() => { el.classList.remove('myday-note-celebrate'); if (CELEB.indexOf(el.textContent) >= 0) el.textContent = ''; }, 2200);
  }
  function ffEndDay() {
    if (ffEndBusy) return; ffEndBusy = true; setTimeout(() => { ffEndBusy = false; }, 600);
    const note = document.getElementById('myday-endnote');
    const doneItems = ffDone();
    if (!doneItems.length) { note.classList.remove('myday-note-celebrate'); note.textContent = 'Nothing to close out yet.'; return; }
    const date = ffTodayISO();
    doneItems.forEach((it) => myDay.archive.push({ date, desc: it.title, role: it.role, impact: it.impact }));
    const carried = ffOpen();
    carried.forEach((it) => { it.carried = true; it.carryDays = (it.carryDays || 0) + 1; });
    myDay.items = carried;
    myDay.day = (myDay.day || 1) + 1;
    mydaySave(); ffRender();
    note.classList.remove('myday-note-celebrate');
    note.textContent = doneItems.length + ' done, ' + carried.length + ' moved to tomorrow. Tomorrow’s a fresh start — they’ll be waiting.';
  }

  // ---- RENDER HELPERS ----
  function ffRolePill(role, extra) {
    return `<span class="ff-tag ${extra || ''}" style="background:color-mix(in srgb, var(--${role}) 14%, transparent);color:var(--${role})">${String(role).toUpperCase()}</span>`;
  }
  function ffEffLabel(e) { return e <= 1 ? 'S' : e <= 3 ? 'M' : 'L'; }
  function ffDueInfo(t) {
    if (t.deadline == null) return { txt: 'No deadline', cls: '' };
    const days = Math.round((t.deadline - ffTodayMid()) / FF_DAY);
    if (days < 0) return { txt: (-days) + 'd overdue', cls: 'over' };
    if (days === 0) return { txt: 'Due today', cls: 'soon' };
    if (days === 1) return { txt: 'Due tomorrow', cls: 'soon' };
    if (days <= 3) return { txt: 'Due in ' + days + 'd', cls: 'soon' };
    return { txt: 'Due in ' + days + 'd', cls: '' };
  }
  function ffScoreCls(s) { return s >= 70 ? 'hi' : s >= 50 ? 'mid' : 'lo'; }

  // In-place editor tray (no dialog) — quick attributes editable right in the list.
  function ffDueInputVal(t) {
    if (t.deadline == null) return '';
    const d = new Date(t.deadline);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function ffEditTray(t) {
    const roleOpts = FF_ROLES.map((r) => `<option${r === t.role ? ' selected' : ''}>${r}</option>`).join('');
    const impactOpts = [[5, 'Critical'], [4, 'High'], [3, 'Medium'], [2, 'Low'], [1, 'Minor']]
      .map((p) => `<option value="${p[0]}"${t.impact === p[0] ? ' selected' : ''}>${p[0]} · ${p[1]}</option>`).join('');
    const seg = [[1, 'S'], [3, 'M'], [5, 'L']].map((p) =>
      `<button type="button" class="seg-btn${t.effort === p[0] ? ' active' : ''}" data-act="seteff" data-v="${p[0]}">${p[1]}</button>`).join('');
    return `<div class="ff-edit">` +
      `<input class="ff-edit-title" data-edit="title" value="${escapeHtml(t.title)}" aria-label="Task title" />` +
      `<div class="ff-edit-fields">` +
        `<label>Role<select class="ff-sel" data-edit="role">${roleOpts}</select></label>` +
        `<label>Due<input type="date" class="ff-sel" data-edit="due" value="${ffDueInputVal(t)}" /></label>` +
        `<label>Effort<span class="seg ff-seg ff-seg-mini">${seg}</span></label>` +
        `<label>Priority<select class="ff-sel" data-edit="impact">${impactOpts}</select></label>` +
      `</div></div>`;
  }

  function ffTaskRow(x, opts) {
    opts = opts || {};
    const t = x.t, f = x.f, d = ffDueInfo(t);
    const editing = ffEditId === t.id && !t.done;
    const drag = opts.drag && !t.done && !editing;
    const handle = drag ? `<span class="ff-drag" title="Drag to reorder" aria-hidden="true"><svg width="12" height="16" viewBox="0 0 12 16" fill="currentColor"><circle cx="3" cy="3" r="1.4"/><circle cx="9" cy="3" r="1.4"/><circle cx="3" cy="8" r="1.4"/><circle cx="9" cy="8" r="1.4"/><circle cx="3" cy="13" r="1.4"/><circle cx="9" cy="13" r="1.4"/></svg></span>` : '';
    const meta = [d.txt, 'Impact ' + t.impact + '/5', 'Effort ' + ffEffLabel(t.effort),
      (f.ageDays >= 3 && !t.done) ? f.ageDays + 'd old' : ''].filter(Boolean).join(' \u00b7 ');
    const stale = (f.ageDays >= 5 && !t.done) ? '<span class="ff-tag flag">STALE</span>' : '';
    const carried = (t.carried && t.carryDays > 0) ? `<span class="ff-tag flag">${t.carryDays}D CARRIED</span>` : '';
    return `<div class="ff-row ff-task${t.done ? ' done' : ''}${editing ? ' editing' : ''}"${drag ? ' draggable="true"' : ''} data-id="${t.id}">` +
      handle +
      `<button class="ff-box${t.done ? ' ck' : ''}" data-act="done" type="button" aria-label="Mark done">${t.done ? '✓' : ''}</button>` +
      `<div class="ff-row-main">` +
        `<div class="ff-row-top"><span class="ff-row-title">${escapeHtml(t.title)}</span>${ffRolePill(t.role)}${stale}${carried}</div>` +
        `<span class="ff-row-meta">${escapeHtml(meta)}</span>` +
        (editing ? ffEditTray(t) : '') +
        `<div class="ff-why" data-why>` +
          `<b>Why rank ${f.score}/100?</b> Weighted blend — impact 30% · urgency 25% · role balance 15% · effort 10% · momentum 10% · staleness 10%${f.overdue ? ' · <b>overdue +15</b>' : ''}.` +
          `<div class="fx"><span>Impact +${f.fImpact}</span><span>Urgency +${f.fUrg} · ${f.urgLabel}</span><span>Role balance +${f.fRole}</span><span>Light effort +${f.fEffort}</span><span>Momentum +${f.fMom}</span><span>Staleness +${f.fStale}</span>${f.overdue ? '<span style="color:var(--c-review)">Overdue +15</span>' : ''}</div>` +
        `</div>` +
      `</div>` +
      `<div class="ff-score ${ffScoreCls(f.score)}" data-act="why" title="Why this rank"><b>${f.score}</b><span>SCORE</span></div>` +
      `<div class="ff-acts">` +
        `<button class="ff-act" data-act="edit" title="Edit" type="button"><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11.2 2.8l2 2-7.4 7.4-2.6.6.6-2.6 7.4-7.4Z"/></svg></button>` +
        `${t.done ? '' : `<button class="ff-act" data-act="snz" title="Snooze to tomorrow" type="button"><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="5.4"/><path d="M8 5.4V8l2 1.3"/></svg></button>`}` +
        `<button class="ff-act del" data-act="del" title="Delete" type="button"><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3.4 5h9.2M6.2 5V3.6h3.6V5M4.6 5l.6 7.4h5.6L11.4 5"/></svg></button>` +
      `</div>` +
    `</div>`;
  }

  // ---- VIEWS ----
  function ffRender() {
    const dc = document.getElementById('ff-datechip');
    if (dc) dc.textContent = new Date().toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    document.getElementById('myday-daycount').textContent = 'Day ' + (myDay.day || 1);
    document.getElementById('ff-c-today').textContent = ffTodayQueue().length;
    document.getElementById('ff-c-all').textContent = ffOpen().length;
    document.getElementById('ff-c-done').textContent = ffDone().length;
    ffRenderNudges();
    if (ffView === 'today') ffRenderToday();
    else if (ffView === 'all') ffRenderAll();
    else if (ffView === 'role') ffRenderRole();
    else if (ffView === 'done') ffRenderDone();
    ffWire();
  }
  function ffRenderNudges() {
    const box = document.getElementById('ff-nudges');
    const open = ffOpen(), T = ffTodayMid();
    const overdue = open.filter((t) => t.deadline != null && t.deadline < T);
    const stale = open.filter((t) => (ffNow() - (t.lastTouched || t.createdAt)) / FF_DAY >= 5);
    let h = '';
    if (open.length > 3) h += `<div class="ff-insight"><span class="ffi-mark">★</span><p>You have <b>${open.length} open tasks</b> but only <b>${Math.min(3, open.length)} truly matter today</b> — start at the top of Focus.</p></div>`;
    if (overdue.length) h += `<div class="ff-insight stale"><span class="ffi-mark">!</span><p><b>${overdue.length} task${overdue.length > 1 ? 's' : ''} overdue.</b> ${escapeHtml(overdue[0].title)}${overdue.length > 1 ? ` and ${overdue.length - 1} more` : ''} — clear or reschedule.</p></div>`;
    if (stale.length) h += `<div class="ff-insight stale"><span class="ffi-mark">↻</span><p><b>${stale.length} task${stale.length > 1 ? 's have' : ' has'} gone stale</b> (untouched 5+ days). Oldest: “${escapeHtml(stale[0].title)}”. Ship it, snooze it, or drop it.</p></div>`;
    box.innerHTML = h;
  }
  function ffRenderToday() {
    const q = ffTodayQueue(), f3 = ffFocus3(q);
    document.getElementById('ff-heroSub').textContent = f3.length ? 'Ranked by impact over effort, balanced across roles. #1 is the one thing.' : 'Nothing urgent queued — add a task or enjoy the clarity.';
    const hero = document.getElementById('ff-f3');
    if (!f3.length) hero.innerHTML = `<div class="ff-f3empty">✨ Inbox zero for today. Add what matters, or take the win.</div>`;
    else hero.innerHTML = f3.map((x, i) => {
      const t = x.t, d = ffDueInfo(t);
      const meta = [d.txt, 'Impact ' + t.impact + '/5', 'Score ' + x.f.score].join(' \u00b7 ');
      return `<div class="ff-focus-card" data-id="${t.id}">` +
        `<div class="ff-row-top"><span class="ff-focus-rank">${i + 1}</span>` +
        `<span class="ff-focus-role">${String(t.role).toUpperCase()}</span></div>` +
        `<p class="ff-focus-title">${escapeHtml(t.title)}</p>` +
        `<span class="ff-focus-meta">${escapeHtml(meta)}</span>` +
        `<div class="ff-focus-acts"><button class="ff-focus-done" data-act="done" type="button">✓ Done</button>` +
        `<button class="ff-focus-snz" data-act="snz" type="button">Snooze</button></div></div>`;
    }).join('');
    const f3ids = {}; f3.forEach((x) => { f3ids[x.t.id] = 1; });
    const rest = q.filter((x) => !f3ids[x.t.id]);
    document.getElementById('ff-todayPill').textContent = q.length + ' task' + (q.length !== 1 ? 's' : '');
    document.getElementById('ff-todayList').innerHTML = rest.length ? rest.map(ffTaskRow).join('') : `<div class="ff-empty"><div class="ee">✓</div><p>Just your Focus 3 today. Beautifully clear.</p></div>`;
  }
  function ffRenderAll() {
    if (ffEnsureOrder()) mydaySave();
    const fbox = document.getElementById('ff-allFilters');
    fbox.innerHTML = ['All'].concat(FF_ROLES).map((r) => `<span class="ff-chip${ffFilter === r ? ' on' : ''}" data-f="${r}">${r}</span>`).join('');
    // Manual drag-order (not score) drives this list; scores still shown per row.
    let items = ffOpen().slice().sort((a, b) => (a.order || 0) - (b.order || 0));
    if (ffFilter !== 'All') items = items.filter((t) => t.role === ffFilter);
    const ctx = { att: ffRoleAttention() };
    const list = items.map((t) => ({ t, f: ffFactors(t, ctx) }));
    // Drag-reorder only in the unfiltered list, where the visible order == the full order.
    const draggable = ffFilter === 'All';
    document.getElementById('ff-allList').innerHTML = list.length
      ? list.map((x) => ffTaskRow(x, { drag: draggable })).join('')
      : `<div class="ff-empty"><div class="ee">◎</div><p>No open tasks${ffFilter !== 'All' ? ' in ' + ffFilter : ''}.</p></div>`;
  }
  function ffRenderRole() {
    const open = ffOpen();
    // The design groups by role down the page — a tinted role tag, a count, then the rows.
    document.getElementById('ff-board').innerHTML = FF_ROLES.map((role) => {
      const items = ffScored(open.filter((t) => t.role === role));
      if (!items.length) return '';
      return `<div class="ff-group"><div class="ff-group-head">` +
        `<span class="ff-group-tag" style="background:color-mix(in srgb, var(--${role}) 14%, transparent);color:var(--${role})">${String(role).toUpperCase()}</span>` +
        `<span class="sec-count">${items.length} open</span><div class="sec-rule"></div></div>` +
        items.map(ffTaskRow).join('') + `</div>`;
    }).join('') || `<div class="ff-empty"><p>No open tasks.</p></div>`;
  }
  function ffRenderDone() {
    const done = ffDone().sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
    const T = ffTodayMid();
    const doneToday = done.filter((t) => t.doneAt && t.doneAt >= T).length;
    const doneWeek = done.filter((t) => t.doneAt && t.doneAt >= T - 6 * FF_DAY).length;
    document.getElementById('ff-stats').innerHTML =
      `<div class="ff-stat"><div class="se">✅</div><div class="sv">${doneToday}</div><div class="sl">Completed today</div></div>` +
      `<div class="ff-stat"><div class="se">📆</div><div class="sv">${doneWeek}</div><div class="sl">Completed this week</div></div>` +
      `<div class="ff-stat"><div class="se">🔥</div><div class="sv">${myDay.streak || 0}</div><div class="sl">Day streak</div></div>` +
      `<div class="ff-stat"><div class="se">🗂️</div><div class="sv">${myDay.archive.length + done.length}</div><div class="sl">Total done</div></div>`;
    document.getElementById('ff-donePill').textContent = done.length + ' done';
    document.getElementById('ff-doneList').innerHTML = done.length ? done.map((t) => ffTaskRow({ t, f: ffFactors(t) })).join('') : `<div class="ff-empty"><div class="ee">🌱</div><p>Nothing completed yet. Knock out your Focus 3.</p></div>`;
    // Archive history grouped by date
    const arc = document.getElementById('ff-archive-list');
    if (!myDay.archive.length) { arc.innerHTML = ''; return; }
    const byDate = {};
    myDay.archive.forEach((a) => { (byDate[a.date] = byDate[a.date] || []).push(a); });
    const dates = Object.keys(byDate).sort().reverse();
    arc.innerHTML = `<div class="ff-sec-h"><h3>Archive</h3><span class="ff-pill">${myDay.archive.length} closed out</span></div>` + dates.map((d) => (
      `<div class="ff-arc-group"><div class="ff-arc-date">${escapeHtml(d)}</div>` +
      byDate[d].map((a) => `<div class="ff-arc-item"><span class="ck">✓</span><span class="ff-arc-desc">${escapeHtml(a.desc || a.title || '')}</span>${a.role ? ffRolePill(a.role) : ''}</div>`).join('') +
      `</div>`
    )).join('');
  }

  // Delegated events inside the list bodies (rebind each render).
  function ffWire() {
    mydayOverlay.querySelectorAll('[data-act]').forEach((el) => {
      if (el._ffb) return; el._ffb = 1;
    });
  }

  function openMyDay() {
    showView('tasks');
    ffView = 'today';
    document.querySelectorAll('#ff-nav .ff-tab').forEach((b) => b.classList.toggle('on', b.dataset.view === 'today'));
    document.querySelectorAll('.ff-view').forEach((v) => v.classList.toggle('hidden', v.id !== 'ff-view-today'));
    fetch('/api/myday', { cache: 'no-store' }).then((r) => r.json()).then((d) => {
      ffLoad(d); ffRender();
      setTimeout(() => { const el = document.getElementById('myday-desc'); if (el) el.focus(); }, 40);
    }).catch(() => { ffRender(); });
  }
  function closeMyDay() { showView('floor'); }

  // Tab switching
  document.getElementById('ff-nav').addEventListener('click', (e) => {
    const b = e.target.closest('.ff-tab'); if (!b) return;
    ffView = b.dataset.view;
    document.querySelectorAll('#ff-nav .ff-tab').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('.ff-view').forEach((v) => v.classList.toggle('hidden', v.id !== 'ff-view-' + ffView));
    ffRender();
  });
  // Delegated task/card/chip/mini actions across the whole modal body.
  document.getElementById('myday-body').addEventListener('click', (e) => {
    const chip = e.target.closest('.ff-chip');
    if (chip) { ffFilter = chip.dataset.f; ffRenderAll(); return; }
    const actEl = e.target.closest('[data-act]');
    if (!actEl) return;
    const card = e.target.closest('[data-id]'); if (!card) return;
    const id = card.dataset.id, act = actEl.dataset.act;
    if (act === 'done') ffToggleDone(id);
    else if (act === 'del') ffDelete(id);
    else if (act === 'snz') ffSnooze(id);
    else if (act === 'edit') ffEdit(id);
    else if (act === 'seteff') ffSetField(id, 'effort', actEl.dataset.v);
    else if (act === 'why') { const w = card.querySelector('[data-why]'); if (w) w.classList.toggle('open'); }
    else if (act === 'open') { ffView = 'all'; ffFilter = 'All'; document.querySelector('#ff-nav .ff-tab[data-view="all"]').click(); }
  });

  document.getElementById('myday-btn').onclick = openMyDay;
  document.getElementById('myday-close').onclick = closeMyDay;
  document.getElementById('myday-add').onclick = mydayAdd;
  document.getElementById('myday-desc').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); mydayAdd(); } });
  document.getElementById('myday-endday').onclick = ffEndDay;
  document.getElementById('ff-effort').querySelectorAll('.seg-btn').forEach((b) => {
    b.onclick = () => { ffEffort = +b.dataset.v; document.getElementById('ff-effort').querySelectorAll('.seg-btn').forEach((x) => x.classList.toggle('active', x === b)); };
  });
  mydayOverlay.addEventListener('click', (e) => { if (e.target === mydayOverlay) closeMyDay(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || mydayOverlay.classList.contains('hidden')) return;
    // If an inline task editor is open, Escape closes just the tray, not the whole view.
    if (ffEditId != null) { ffEditId = null; ffRender(); return; }
    closeMyDay();
  });

  // Simple-add: "＋ Details" reveals the optional role/due/effort/impact fields.
  (function () {
    const tgl = document.getElementById('ff-details-toggle');
    const meta = document.getElementById('ff-addmeta');
    if (tgl && meta) tgl.onclick = () => {
      const open = meta.classList.toggle('hidden') === false;
      tgl.setAttribute('aria-expanded', open ? 'true' : 'false');
      tgl.classList.toggle('on', open);
    };
  })();

  // Inline quick-edit: role / due / priority committed the moment they change.
  document.getElementById('myday-body').addEventListener('change', (e) => {
    const el = e.target.closest('[data-edit]'); if (!el) return;
    const card = e.target.closest('[data-id]'); if (!card) return;
    ffSetField(card.dataset.id, el.dataset.edit, el.value);
  });
  // Commit inline title on Enter; Escape cancels the tray.
  document.getElementById('myday-body').addEventListener('keydown', (e) => {
    const el = e.target.closest('.ff-edit-title'); if (!el) return;
    if (e.key === 'Enter') { e.preventDefault(); const card = e.target.closest('[data-id]'); if (card) ffSetField(card.dataset.id, 'title', el.value); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); ffEditId = null; ffRender(); }
  });

  // Drag-and-drop reordering of the All Tasks list; the new order is persisted.
  (function () {
    const list = document.getElementById('ff-allList');
    if (!list) return;
    function afterEl(y) {
      const rows = Array.prototype.slice.call(list.querySelectorAll('.ff-row:not(.ff-dragging)'));
      let closest = null, closestOffset = -Infinity;
      rows.forEach((row) => {
        const box = row.getBoundingClientRect();
        const offset = y - box.top - box.height / 2;
        if (offset < 0 && offset > closestOffset) { closestOffset = offset; closest = row; }
      });
      return closest;
    }
    list.addEventListener('dragstart', (e) => {
      const row = e.target.closest('.ff-row'); if (!row || !row.getAttribute('draggable')) return;
      ffDragId = row.dataset.id; row.classList.add('ff-dragging');
      if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', ffDragId); } catch (_) {} }
    });
    list.addEventListener('dragend', () => {
      const d = list.querySelector('.ff-dragging'); if (d) d.classList.remove('ff-dragging'); ffDragId = null;
    });
    list.addEventListener('dragover', (e) => {
      if (ffDragId == null) return; e.preventDefault();
      const dragging = list.querySelector('.ff-dragging'); if (!dragging) return;
      const after = afterEl(e.clientY);
      if (after == null) list.appendChild(dragging); else list.insertBefore(dragging, after);
    });
    list.addEventListener('drop', (e) => {
      if (ffDragId == null) return; e.preventDefault();
      // Persist: walk the DOM order and rewrite each open task's manual order.
      const ids = Array.prototype.map.call(list.querySelectorAll('.ff-row[data-id]'), (r) => r.dataset.id);
      ids.forEach((id, i) => { const it = ffFind(id); if (it) it.order = i + 1; });
      ffDragId = null; mydaySave(); ffRender();
    });
  })();

  /* ---------- Needs-You attention bar + ask widget ---------- */
  const askOverlay = document.getElementById('ask-overlay');
  const KIND_ICON = { blocked: '🚫', ask: '🙋', review: '✋', failed: '⚠️', delivered: '✅' };
  const KIND_LABEL = { blocked: 'Blocked', ask: 'Question', review: 'Review', failed: 'Snag' };
  const NY_CTA = { blocked: 'help me', ask: 'answer', review: 'review', failed: 'see why' };
  // The always-on attention bar under the topbar — one chip per desk that wants
  // the founder, so the state is impossible to miss and one tap resolves it.
  function renderNeedsYouBar() {
    const bar = document.getElementById('needsyou-bar');
    if (!bar) return;
    // Activity-only attention surface (was floor-only). On any overlay (channel/connectors/
    // team/etc.) the absolute full-width strip would sit over that screen's own header CTAs — hide it.
    if (curView !== 'activity') { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
    if (!needsYou.length) { bar.classList.add('hidden'); bar.innerHTML = ''; return; }
    bar.classList.remove('hidden');
    const lead = '<span class="ny-lead">🔔 ' + needsYou.length + (needsYou.length > 1 ? ' desks need you' : ' desk needs you') + '</span>';
    const chips = needsYou.map((it, i) =>
      `<button class="ny-chip ny-${it.kind}" data-i="${i}" type="button" title="${escapeHtml(it.summary || '')}">` +
      `<span class="ny-ic">${KIND_ICON[it.kind] || '🔔'}</span>` +
      `<span class="ny-name">${escapeHtml(it.name)}</span>` +
      `<span class="ny-act">${escapeHtml(NY_CTA[it.kind] || 'open')}</span></button>`).join('');
    bar.innerHTML = lead + chips;
    bar.querySelectorAll('.ny-chip').forEach((c) => { c.onclick = () => { const it = needsYou[+c.dataset.i]; if (it) { bar.classList.add('hidden'); routeNeedsYou(it); } }; });
  }
  function routeNeedsYou(it) {
    // One rule: a notification always lands the founder IN the channel it came from.
    // The channel itself surfaces the right thing there — the pending banner (question/
    // blocked/review sign-off) or the ✓ Done card with deliverable chips.
    if (it && it.sessionId) openChannel(it.sessionId, it.name);
  }
  // Blocked dialog — what's missing + how to fix + "I fixed it, continue"
  const blockedOverlay = document.getElementById('blocked-overlay');
  let blockedItem = null;
  function openBlocked(it) {
    blockedItem = it;
    document.getElementById('blocked-cabin').textContent = it.name;
    document.getElementById('blocked-need').textContent = (it.blocked && it.blocked.need) || 'A required setup is missing.';
    const how = it.blocked && it.blocked.how;
    const howEl = document.getElementById('blocked-how');
    howEl.textContent = how || ''; howEl.classList.toggle('hidden', !how);
    blockedOverlay.classList.remove('hidden');
  }
  function closeBlocked() { blockedOverlay.classList.add('hidden'); blockedItem = null; }
  document.getElementById('blocked-fixed').onclick = () => { if (!blockedItem) return; api('/api/task/unblock', { id: blockedItem.taskId }).then(() => { closeBlocked(); tick(); }).catch(() => closeBlocked()); };
  document.getElementById('blocked-connectors').onclick = () => { closeBlocked(); const b = document.getElementById('connectors-btn'); if (b) b.click(); };
  document.getElementById('blocked-close').onclick = closeBlocked;
  blockedOverlay.addEventListener('click', (e) => { if (e.target === blockedOverlay) closeBlocked(); });

  /* ---------- proactive notifications: toasts + desktop alerts + bell ---------- */
  const toastWrap = document.getElementById('toast-wrap');
  const seenNeeds = new Map(); // sessionId -> kind (last attention we already announced)
  const NOTE = {
    blocked: (n) => ['🚫 ' + n + ' is blocked', 'Needs your help to continue'],
    ask: (n) => ['🙋 ' + n + ' needs a decision', 'Tap to answer'],
    review: (n) => ['✋ ' + n + ' has a draft to review', 'Tap to review'],
    failed: (n) => ['⚠️ ' + n + ' hit a snag', 'Tap to see what happened'],
  };
  /* The office must never go silent: announce every DELIVERY the moment it lands, so a
   * founder who looked away still learns their work is done (toast + desktop alert +
   * a title badge). Finish detection = a desk transitioning INTO 'done' (failures are
   * handled via needsYou above). */
  const seenStatus = new Map();       // sessionId -> last status seen (finish detection)
  const pendingDeliveries = new Set(); // delivered but not yet opened by the founder
  const OFFICE_TITLE = document.title;
  function updateTitle() { try { document.title = pendingDeliveries.size ? '(' + pendingDeliveries.size + ') ✅ ' + OFFICE_TITLE : OFFICE_TITLE; } catch { /* */ } }
  function clearPending(sid) { if (pendingDeliveries.delete(sid)) updateTitle(); }
  function notifyFinishes(cubs) {
    const now = new Set();
    for (const c of cubs || []) {
      if (!c.sessionId) continue;
      now.add(c.sessionId);
      const prev = seenStatus.get(c.sessionId);
      seenStatus.set(c.sessionId, c.status);
      if (c.status !== 'done' || !c.isLaunched || !c.taskId) continue;
      if (prev === undefined || prev === 'done' || prev === 'review' || firstRender) continue; // first-seen/already-done → don't blast
      pendingDeliveries.add(c.sessionId); updateTitle();
      const it = { kind: 'delivered', sessionId: c.sessionId, taskId: c.taskId, name: c.name };
      showToast(it, '✅ ' + c.name + ' delivered', 'Tap to see the work');
      desktopNotify('✅ ' + c.name + ' delivered', 'Tap to see the work', it);
    }
    for (const sid of [...seenStatus.keys()]) if (!now.has(sid)) { seenStatus.delete(sid); clearPending(sid); }
  }
  function proactiveNotify(items) {
    if (!toastWrap) return;
    const now = new Set();
    for (const it of items) {
      const prev = seenNeeds.get(it.sessionId);
      now.add(it.sessionId);
      if (prev === it.kind) continue;          // already announced this exact state
      seenNeeds.set(it.sessionId, it.kind);
      if (!prev && firstRender) continue;      // don't blast a toast for everything already there on load
      const [title, sub] = (NOTE[it.kind] || ((n) => [n + ' needs you', '']))(it.name);
      showToast(it, title, sub);
      desktopNotify(title, sub, it);
    }
    for (const sid of [...seenNeeds.keys()]) if (!now.has(sid)) seenNeeds.delete(sid); // desk resolved/closed
    firstRender = false;
  }
  let firstRender = true;
  function showToast(it, title, sub) {
    const t = el('button', 'toast toast-' + it.kind); t.type = 'button';
    t.innerHTML = '<span class="toast-ic">' + (KIND_ICON[it.kind] || '🔔') + '</span>' +
      '<span class="toast-body"><span class="toast-title">' + escapeHtml(title) + '</span>' +
      '<span class="toast-sub">' + escapeHtml(sub) + '</span></span>';
    const kill = () => { t.classList.remove('in'); setTimeout(() => t.remove(), 200); };
    t.onclick = () => { kill(); routeNeedsYou(it); };
    toastWrap.appendChild(t);
    requestAnimationFrame(() => t.classList.add('in'));
    setTimeout(kill, 9000);
    while (toastWrap.children.length > 4) toastWrap.firstChild.remove();
  }
  // A plain confirmation toast (no routing) — e.g. "the desk is on it".
  // ---- Full-screen Claude sign-in wall: when signed out, the whole office is blocked behind
  // this until you're back in. The button opens Claude's browser login (email pre-filled) and
  // polls until you're in. Preview any time with ?loginwall=1. ----
  let authPollTimer = null;
  let authPreview = false;
  // SINGLE-FLIGHT + NO-RESET lock: true the moment the user starts a sign-in, false only on a
  // terminal outcome (signed in, or a reset after an error). While true, the periodic render tick
  // must NOT re-initialize the wall (no bounce back to the start screen, no focus-steal, no
  // teardown of the code-paste field), and a second "Log in" click is ignored. (Founder bug:
  // multiple popups + state resetting before the code could be entered.)
  let authLoginInFlight = false;
  try { authPreview = new URLSearchParams(location.search).get('loginwall') === '1'; } catch { /* */ }
  // The card carries the ONE state class: default (none) | is-signing | is-flow (+ has-code).
  function authWallCard() { return document.querySelector('#auth-wall .auth-wall-card'); }
  // Reset the card to its calm DEFAULT (clears is-signing/is-flow/has-code + restores copy/button),
  // so a re-prompt after logout looks exactly first-run. (TEAM-LOGIN-SIMPLIFY-DESIGN §3.)
  function resetAuthWallState() {
    authLoginInFlight = false;                                  // back to a calm default → no flow in flight
    const card = authWallCard(); if (card) card.classList.remove('is-signing', 'is-flow', 'has-code');
    try { hideAuthFallbackLink(); } catch { /* */ }
    resetAuthBtn();
    const h = document.getElementById('auth-wall-hint'); if (h) h.textContent = AUTH_HINT_DEFAULT;
  }
  function showAuthWall(email, preview) {
    const wall = document.getElementById('auth-wall'); if (!wall) return;
    const card = authWallCard();
    // NO-RESET (BUG-2/3): the periodic render tick re-calls showAuthWall on every poll while
    // loggedIn===false — i.e. for the ENTIRE sign-in, which stays "signed out" until the CLI
    // finishes. If we reset on each tick we bounce back to the start screen and tear down the
    // OAuth link + the paste-the-code field under the user. So only reset to a clean default
    // wall when NO sign-in is in flight; an in-flight card (is-signing/is-flow, incl. has-code)
    // is left exactly as-is.
    const inFlow = authLoginInFlight || (card && (card.classList.contains('is-signing') || card.classList.contains('is-flow')));
    if (!preview && !inFlow) resetAuthWallState();             // re-prompt → clean default wall (never mid sign-in)
    const sub = document.getElementById('auth-wall-sub');
    if (sub && email) sub.textContent = 'Signed out as ' + email + '. Your office is paused — your team can’t work until you sign back in.';
    if (preview) { const h = document.getElementById('auth-wall-hint'); if (h) h.textContent = 'Preview — this is what you’ll see when signed out. Remove ?loginwall=1 from the address to dismiss.'; }
    wall.classList.remove('hidden');
    // Focus the button only when NOT mid-flow — else every tick steals focus from the code field.
    if (!inFlow) { try { const b = document.getElementById('auth-login-btn'); if (b) setTimeout(() => b.focus(), 0); } catch { /* */ } } // §5 focus
  }
  function hideAuthWall() {
    if (authPreview) return;
    authLoginInFlight = false;                                  // signed in → flow is complete
    const wall = document.getElementById('auth-wall'); if (wall) wall.classList.add('hidden');
    try { hideAuthFallbackLink(); } catch { /* */ }
    const card = authWallCard(); if (card) card.classList.remove('is-signing', 'is-flow', 'has-code');
  }
  function updateAuthWall(auth) {
    if (authPreview) return;                                   // preview stays up until URL cleared
    if (auth && auth.loggedIn === false) showAuthWall(auth.email, false);
    else if (auth && auth.loggedIn === true) hideAuthWall();
    // loggedIn null/unknown → leave as-is (never a false wall)
  }
  // Final approved auth-wall copy (verbatim).
  const AUTH_HINT_DEFAULT = "One click. If you're already signed in to Claude on this computer, you'll go straight through.";
  const AUTH_HINT_TRYING = 'Opening Claude sign-in in your browser…';
  const AUTH_HINT_FALLBACK = 'Browser should open. If it doesn’t, the link below always works.';
  const AUTH_COPIED_TOAST = 'Link copied — paste it into your browser.';
  const authLoginBtn = document.getElementById('auth-login-btn');
  function resetAuthBtn() { if (authLoginBtn) { authLoginBtn.disabled = false; authLoginBtn.textContent = 'Log in to ' + ((window.ENGINE && window.ENGINE.displayName) || 'Claude'); } }
  // Progressive code-paste reveal: the backend has NO "code required" signal (the code flows
  // user→CLI), so we reveal the field a short beat into the signed-out browser flow — late enough
  // to stay off the calm/instant screens, but always available if Claude showed the user a code.
  // The code-paste capability is therefore never lost. (TEAM-LOGIN-SIMPLIFY-DESIGN §3 has-code.)
  let authCodeRevealT = null;
  function scheduleAuthCodeReveal() {
    if (authCodeRevealT) return;
    authCodeRevealT = setTimeout(() => {
      const card = authWallCard();
      if (card && card.classList.contains('is-flow')) card.classList.add('has-code');
      authCodeRevealT = null;
    }, 2200);
  }
  // Reveal the copyable/clickable fallback link the moment a sign-in URL is available. No long
  // placeholder lag (founder rule). Marks the card in-flow and arms the progressive code reveal.
  function showAuthFallbackLink(u) {
    if (!u) return;
    const card = authWallCard(); if (card) card.classList.add('is-flow');
    const fb = document.getElementById('auth-wall-fallback');
    const a = document.getElementById('auth-wall-link');
    if (a) a.href = u;
    if (fb) fb.classList.remove('hidden');
    const h = document.getElementById('auth-wall-hint'); if (h) h.textContent = AUTH_HINT_FALLBACK;
    scheduleAuthCodeReveal();
  }
  function hideAuthFallbackLink() { const fb = document.getElementById('auth-wall-fallback'); if (fb) fb.classList.add('hidden'); if (authCodeRevealT) { clearTimeout(authCodeRevealT); authCodeRevealT = null; } }
  let authLinkPollT = null;
  function pollAuthLoginLink() {
    if (authLinkPollT) return;
    let tries = 0;
    authLinkPollT = setInterval(() => {
      tries++;
      fetch('/api/claude/login/status', { cache: 'no-store' }).then((r) => r.json()).then((s) => {
        if (s && s.loginUrl) { showAuthFallbackLink(s.loginUrl); clearInterval(authLinkPollT); authLinkPollT = null; }
        else if (s && s.loggedIn === true) { clearInterval(authLinkPollT); authLinkPollT = null; }
        else if (tries >= 60) { clearInterval(authLinkPollT); authLinkPollT = null; } // ~60s to capture the URL
      }).catch(() => {});
    }, 1000);
  }
  // Open link click → route through the app's cross-platform, allowlisted opener (target=_blank
  // is unreliable inside Electron); href stays the real URL so right-click / copy still works.
  { const a = document.getElementById('auth-wall-link'); if (a) a.onclick = (e) => {
      e.preventDefault(); const u = a.href; if (!u || u.endsWith('#')) return;
      api('/api/open-url', { url: u }).catch(() => { try { window.open(u, '_blank'); } catch { /* */ } });
    };
  }
  // Copy link → clipboard with a textarea fallback for older/locked webviews.
  { const cp = document.getElementById('auth-wall-copy'); if (cp) cp.onclick = () => {
      const a = document.getElementById('auth-wall-link'); const u = a && a.href; if (!u || u.endsWith('#')) return;
      const done = () => infoToast('✓', 'Copied', AUTH_COPIED_TOAST);
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(u).then(done).catch(() => {
        try { const t = document.createElement('textarea'); t.value = u; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); done(); } catch { /* */ } });
      else { try { const t = document.createElement('textarea'); t.value = u; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); done(); } catch { /* */ } }
    };
  }
  // INSTANT-USE finish: the CLI already had a session → clear the wall and land in the office.
  function finishInstantUse() {
    resetAuthBtn();
    if (!authPreview) { hideAuthWall(); infoToast('✓', 'Signed in', 'You’re in — your team can work.'); tick(); maybeShowWizard(); }
  }
  // Signed-out path: the real browser sign-in flow — OAuth + copyable link + progressive code-paste,
  // all preserved. The server ALSO guards (returns already/loggedIn) in case the CLI raced to signed-in.
  function startBrowserLogin() {
    const card = authWallCard(); if (card) { card.classList.remove('is-signing'); card.classList.add('is-flow'); }
    authLoginBtn.disabled = true; authLoginBtn.textContent = 'Opening login in your browser…';
    hideAuthFallbackLink();
    const h = document.getElementById('auth-wall-hint'); if (h) h.textContent = AUTH_HINT_TRYING;
    api('/api/claude/login', {}).then((r) => {
      if (r && r.ok && (r.already === true || r.loggedIn === true)) { finishInstantUse(); return; } // raced to signed-in
      if (r && r.ok) {
        if (r.loginUrl) showAuthFallbackLink(r.loginUrl); else pollAuthLoginLink(); // link now if we have it, else poll for it
        pollAuthUntilLoggedIn();
      } else { resetAuthWallState(); infoToast('⚠️', 'Login', friendlyError((r && r.error) || 'Couldn’t start the login.')); }
    }).catch((e) => { resetAuthWallState(); infoToast('⚠️', 'Login', friendlyError(e.message)); });
  }
  if (authLoginBtn) authLoginBtn.onclick = () => {
    // SINGLE-FLIGHT (BUG-1): ignore extra clicks while a sign-in is already running, so one click
    // starts exactly ONE flow. The server/engine ALSO reuses a live login, but we gate here too so
    // a stray click never even fires a second request or disturbs the in-flight card.
    if (authLoginInFlight) return;
    authLoginInFlight = true;
    // ONE-STEP (TEAM-LOGIN-SIMPLIFY-DESIGN §3): show "Signing you in…", then decide from a FRESH
    // forced auth check. Already signed in → use it (brief dwell, no browser/authorize/code).
    // Genuinely signed out → the browser flow. There is NO separate authorize screen on this path.
    const card = authWallCard();
    if (card) { card.classList.remove('is-flow', 'has-code'); card.classList.add('is-signing'); }
    const startedAt = Date.now();
    fetch('/api/claude/auth', { cache: 'no-store' }).then((r) => r.json()).then((a) => {
      if (a && a.loggedIn === true) {
        const dwell = Math.max(0, 800 - (Date.now() - startedAt));   // ~0.8s legibility dwell, then dissolve
        setTimeout(finishInstantUse, dwell);
        return;
      }
      startBrowserLogin();                        // signed out (or unknown) → browser flow
    }).catch(() => { startBrowserLogin(); });      // probe failed → never strand; go to the browser flow
  };
  const authRecheckBtn = document.getElementById('auth-wall-recheck');
  if (authRecheckBtn) authRecheckBtn.onclick = () => {
    authRecheckBtn.disabled = true; authRecheckBtn.textContent = 'Checking…';
    fetch('/api/claude/auth', { cache: 'no-store' }).then((r) => r.json()).then((a) => {
      authRecheckBtn.disabled = false; authRecheckBtn.textContent = 'I’ve logged in — check again';
      if (a && a.loggedIn === true && !authPreview) { hideAuthWall(); resetAuthBtn(); infoToast('✓', 'Signed in', 'You’re back in.'); tick(); maybeShowWizard(); }
      else if (!authPreview) infoToast('🔓', 'Still signed out', 'Not signed in yet — finish the login in your browser, then try again.');
    }).catch(() => { authRecheckBtn.disabled = false; authRecheckBtn.textContent = 'I’ve logged in — check again'; });
  };
  // OPTIONAL code-paste fallback (sign-in wall): Claude's login sometimes returns an authorization
  // CODE to paste back instead of the localhost browser callback auto-completing. Feed it to the
  // live `claude auth login` child via /api/claude/login/code, then watch it flip to signed-in.
  // Mirrors the design-connector code submit. ADDITIVE — the browser flow + "check again" untouched.
  { const acSubmit = document.getElementById('auth-code-submit');
    const acInput = document.getElementById('auth-code-input');
    const acNote = document.getElementById('auth-code-note');
    const acSetNote = (cls, msg) => { if (acNote) { acNote.className = 'mcp-note' + (cls ? ' ' + cls : ''); acNote.textContent = msg || ''; } };
    if (acSubmit) acSubmit.onclick = () => {
      const code = (acInput && acInput.value || '').trim();
      if (!code) { acSetNote('warn', 'Paste the code from the sign-in page first.'); return; }
      acSubmit.disabled = true; acSubmit.textContent = 'Finishing…'; acSetNote('', '');
      api('/api/claude/login/code', { code }).then((r) => {
        acSubmit.disabled = false; acSubmit.textContent = 'Finish sign-in';
        if (r && r.ok) {
          acSetNote('ok', 'Code sent — finishing sign-in…');
          if (acInput) acInput.value = '';
          pollAuthUntilLoggedIn(); // flips the wall to signed-in the moment auth completes
        } else {
          acSetNote('warn', friendlyError((r && r.error) || 'Couldn’t submit the code.'));
        }
      }).catch((err) => { acSubmit.disabled = false; acSubmit.textContent = 'Finish sign-in'; acSetNote('warn', friendlyError(err.message)); });
    };
    if (acInput) acInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (acSubmit) acSubmit.click(); } });
  }
  // Deployment (Vercel) is reachable even while the Claude wall is up — it's our own
  // connector, not Claude-gated. Opens the on-demand Install & Sign In prompt ABOVE the wall.
  { const wv = document.getElementById('auth-wall-vercel'); if (wv) wv.onclick = () => openVercelConnect(true); }
  function pollAuthUntilLoggedIn() {
    if (authPollTimer) return;
    let tries = 0;
    authPollTimer = setInterval(() => {
      tries++;
      fetch('/api/claude/auth', { cache: 'no-store' }).then((r) => r.json()).then((a) => {
        if (a && a.loggedIn === true) {
          clearInterval(authPollTimer); authPollTimer = null; resetAuthBtn();
          if (!authPreview) { hideAuthWall(); infoToast('✓', 'Signed in', 'You’re back in — your team can work again.'); tick(); maybeShowWizard(); }
        } else if (tries >= 150) { clearInterval(authPollTimer); authPollTimer = null; authLoginInFlight = false; resetAuthBtn(); } // ~6 min → release the lock so a retry is possible
      }).catch(() => {});
    }, 2500);
  }
  if (authPreview) showAuthWall(null, true);                   // ?loginwall=1 → preview immediately
  function infoToast(icon, title, sub) {
    if (!toastWrap) return;
    const t = el('div', 'toast toast-delivered');
    t.innerHTML = '<span class="toast-ic">' + icon + '</span>' +
      '<span class="toast-body"><span class="toast-title">' + escapeHtml(title) + '</span>' +
      '<span class="toast-sub">' + escapeHtml(sub) + '</span></span>';
    const kill = () => { t.classList.remove('in'); setTimeout(() => t.remove(), 200); };
    toastWrap.appendChild(t);
    requestAnimationFrame(() => t.classList.add('in'));
    setTimeout(kill, 5000);
    while (toastWrap.children.length > 4) toastWrap.firstChild.remove();
  }
  function desktopNotify(title, sub, it) {
    try {
      if (!('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return;
      const n = new Notification(title, { body: sub, tag: 'nimish-office', silent: false });
      // Land the founder ON the channel the notification came from (question, blocker,
      // delivery, snag). Fall back to the Founder view only if we somehow have no item to route to.
      n.onclick = () => { window.focus(); n.close(); { const bar = document.getElementById('needsyou-bar'); if (bar) bar.classList.add('hidden'); } if (it) routeNeedsYou(it); else showView('activity'); };
    } catch (e) { /* */ }
  }
  // Ask widget
  let askItem = null;
  function openAsk(it) {
    askItem = it;
    document.getElementById('ask-cabin').textContent = it.name;
    document.getElementById('ask-q').textContent = (it.ask && it.ask.question) || 'Your team needs a decision.';
    const opts = document.getElementById('ask-options');
    const list = (it.ask && it.ask.options) || [];
    opts.innerHTML = list.map((o, i) => `<button class="ask-opt${String(o).length > 40 ? ' is-long' : ''}" data-i="${i}" type="button">${escapeHtml(o)}</button>`).join('');
    opts.querySelectorAll('.ask-opt').forEach((b) => { b.onclick = () => sendAnswer(list[+b.dataset.i]); });
    document.getElementById('ask-input').value = '';
    askOverlay.classList.remove('hidden');
  }
  function closeAsk() { askOverlay.classList.add('hidden'); askItem = null; }
  function sendAnswer(answer) {
    const a = String(answer || '').trim(); if (!a || !askItem) return;
    const it = askItem;                               // capture: closeAsk() nulls askItem
    // api() resolves with the parsed body even on a 4xx/5xx, so we must inspect it —
    // a bare .then() used to treat "task not found" as success and silently close the
    // modal, so a failed answer looked delivered while the desk stayed stuck.
    api('/api/task/answer', { sessionId: it.sessionId, answer: a }).then((r) => {
      if (!r || r.ok === false || r.error) { infoToast('⚠️', it.name || 'Your team', 'Couldn’t deliver your answer — please try again.'); return; }
      closeAsk();
      infoToast('✓', it.name || 'Your team', 'Answer sent — the channel is on it.');
      tick();
    }).catch(() => { infoToast('⚠️', it.name || 'Your team', 'Couldn’t deliver your answer — please try again.'); });
  }
  document.getElementById('ask-send').onclick = () => sendAnswer(document.getElementById('ask-input').value);
  document.getElementById('ask-close').onclick = closeAsk;
  askOverlay.addEventListener('click', (e) => { if (e.target === askOverlay) askOverlay.classList.add('hidden'); });

  /* ---------- Channel: the ONE place a team talks to you ----------
   * A desk's whole conversation — progress, questions, deliveries, chat — as a
   * single Slack-shaped stream. Clicking a desk opens its channel; you reply by
   * typing. This is what replaces the ask/blocked/chat/peek/result modal sprawl. */
  const channelOverlay = document.getElementById('channel-overlay');
  const chWorkspace = document.querySelector('.channel-workspace');
  const chStream = document.getElementById('ch-stream');
  const chInput = document.getElementById('ch-input');
  let chSid = null;        // sessionId of the OPEN desk channel (null when on #office or closed)
  // Live-activity: taskIds that currently have an inline box in the open channel. renderMsg reads
  // this to suppress those tasks' progress bubbles. EMPTY ⇒ nothing suppressed (fail-safe default).
  let actSuppressIds = new Set();
  let chView = null;       // what's showing: 'office' | a sessionId | null (closed)
  let chData = null;       // last channel payload from the server
  let chBusy = false;      // a send is in flight
  let chAskMode = false;   // sticky per-channel chat-mode toggle — read-only sends, stays on until turned off
  function chatModeKey(sid) { return 'chatMode:' + sid; }
  function loadChatMode(sid) { try { return localStorage.getItem(chatModeKey(sid)) === '1'; } catch (e) { return false; } }
  function saveChatMode(sid, on) { try { if (on) localStorage.setItem(chatModeKey(sid), '1'); else localStorage.removeItem(chatModeKey(sid)); } catch (e) { /* */ } }
  let askFeatureEnabled = true;  // office config flag: when off, the whole ask feature is inert (toggle+hint hidden, marker not special)
  let chEchoes = [];       // optimistic founder messages not yet confirmed by the server
  // Ask-mode marker: starting a message with @btw / @justasking / @ask routes it read-only.
  const ASK_MARKER_RE = /^@(btw|justasking|ask)\b[\s,:.—-]*/i;
  const chSeen = new Map();// sessionId -> last lastActivityMs the founder has seen (drives unread)

  function escapeAttr(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  const normMsg = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  function chTime(ts) {
    if (!ts) return '';
    const d = new Date(ts), now = new Date();
    const hm = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return d.toDateString() === now.toDateString() ? hm : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + hm;
  }
  // Message grouping: consecutive messages from the same speaker within 5 min collapse
  // under one header (avatar/name shown once) — Slack-style, so a run of lead updates
  // doesn't repeat "Noah · Team lead" eight times. Deliveries/questions stay standalone.
  const senderKey = (m) => m ? (m.from + (m.meta && m.meta.who ? ':' + (m.meta.who.roleKey || m.meta.who.name || '') : '')) : '';
  const STANDALONE = (k) => k === 'delivery' || k === 'done' || k === 'question' || k === 'blocked' || k === 'attachment';
  function isCont(m, prev) {
    return !!prev && senderKey(m) === senderKey(prev) && Math.abs((m.ts || 0) - (prev.ts || 0)) < 5 * 60 * 1000
      && !STANDALONE(m.kind) && !STANDALONE(prev.kind)
      // An ask ("just chatting") turn never groups with a build turn — keep its muted tag visible.
      && !(m.meta && m.meta.ask) === !(prev.meta && prev.meta.ask);
  }
  const dayKey = (ts) => { const d = new Date(ts || 0); return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate(); };
  function daySepHtml(ts) {
    const d = new Date(ts || 0), now = new Date();
    const yday = new Date(now); yday.setDate(now.getDate() - 1);
    let label = d.toDateString() === now.toDateString() ? 'Today'
      : d.toDateString() === yday.toDateString() ? 'Yesterday'
      : d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
    return `<div class="ch-daysep"><span>${escapeHtml(label)}</span></div>`;
  }
  // Render a list slice with day separators + grouping, tracking the last message for
  // incremental appends. Returns the HTML string.
  function renderMsgRun(msgs, d, prevSeed) {
    let out = '', prev = prevSeed || null;
    for (const m of msgs) {
      const html = renderMsg(m, d, isCont(m, prev));
      if (!html) continue; // suppressed (routed into the Team Work box) → no bubble, no day separator
      if (!prev || dayKey(m.ts) !== dayKey(prev.ts)) out += daySepHtml(m.ts);
      out += html;
      prev = m;
    }
    return out;
  }
  const FILE_IC = { html: '🌐', doc: '📄', image: '🖼', data: '📊', notes: '📝', file: '📎' };
  // Per-extension chip glyph — matches the founder's mental model (website/pdf/deck/sheet/
  // doc/text/md/image) so a deliverable chip reads at a glance, instead of one generic 📄.
  const _CHIP_IC = {
    html: '🌐', htm: '🌐',
    pdf: '📕',
    ppt: '📊', pptx: '📊', key: '📊',
    doc: '📄', docx: '📄', odt: '📄', pages: '📄',
    xls: '📗', xlsx: '📗', numbers: '📗', csv: '📗', tsv: '📗',
    md: '📝', markdown: '📝',
    txt: '📃', rtf: '📃',
    png: '🖼', jpg: '🖼', jpeg: '🖼', gif: '🖼', svg: '🖼', webp: '🖼', bmp: '🖼',
    mp4: '🎬', mov: '🎬', m4v: '🎬', webm: '🎬', mkv: '🎬', avi: '🎬', wmv: '🎬',
    mp3: '🎵', wav: '🎵', m4a: '🎵', aac: '🎵', flac: '🎵', ogg: '🎵', aiff: '🎵',
    zip: '🗜', '7z': '🗜', tar: '🗜', gz: '🗜', rar: '🗜',
  };
  function chipIcon(name) {
    const e = String(name || '').split('.').pop().toLowerCase();
    return _CHIP_IC[e] || '📎';
  }
  function prettyLink(u) { try { const url = new URL(u); return url.host + (url.pathname === '/' ? '' : url.pathname); } catch { return u; } }
  const parentDirName = (p) => { const parts = String(p || '').split('/').filter(Boolean); return parts.length >= 2 ? parts[parts.length - 2] : ''; };
  // ---- Claude-style file type system: label + a subtly-tinted glyph ----
  function fileType(name) {
    const e = String(name || '').split('.').pop().toLowerCase();
    const M = {
      html: ['Code', '#167C8C', 'web'], htm: ['Code', '#167C8C', 'web'],
      js: ['Code', '#167C8C', 'code'], ts: ['Code', '#167C8C', 'code'], jsx: ['Code', '#167C8C', 'code'],
      tsx: ['Code', '#167C8C', 'code'], py: ['Code', '#167C8C', 'code'], json: ['Code', '#167C8C', 'code'],
      css: ['Code', '#167C8C', 'code'], sh: ['Code', '#167C8C', 'code'],
      md: ['Doc', '#6E7A4E', 'doc'], txt: ['Doc', '#6E7A4E', 'doc'], rtf: ['Doc', '#6E7A4E', 'doc'],
      doc: ['Doc', '#6E7A4E', 'doc'], docx: ['Doc', '#6E7A4E', 'doc'], pdf: ['Doc', '#A8563A', 'doc'],
      csv: ['Sheet', '#4F7A52', 'grid'], xls: ['Sheet', '#4F7A52', 'grid'], xlsx: ['Sheet', '#4F7A52', 'grid'], tsv: ['Sheet', '#4F7A52', 'grid'],
      ppt: ['Deck', '#7A5566', 'play'], pptx: ['Deck', '#7A5566', 'play'], key: ['Deck', '#7A5566', 'play'],
      png: ['Image', '#7A5566', 'image'], jpg: ['Image', '#7A5566', 'image'], jpeg: ['Image', '#7A5566', 'image'],
      gif: ['Image', '#7A5566', 'image'], svg: ['Image', '#7A5566', 'image'], webp: ['Image', '#7A5566', 'image'],
      mp4: ['Video', '#7A5566', 'play'], mov: ['Video', '#7A5566', 'play'], m4v: ['Video', '#7A5566', 'play'],
      webm: ['Video', '#7A5566', 'play'], mkv: ['Video', '#7A5566', 'play'], avi: ['Video', '#7A5566', 'play'], wmv: ['Video', '#7A5566', 'play'],
      mp3: ['Audio', '#7A5566', 'play'], wav: ['Audio', '#7A5566', 'play'], m4a: ['Audio', '#7A5566', 'play'],
      aac: ['Audio', '#7A5566', 'play'], flac: ['Audio', '#7A5566', 'play'], ogg: ['Audio', '#7A5566', 'play'], aiff: ['Audio', '#7A5566', 'play'],
      zip: ['Archive', '#8C867C', 'doc'], '7z': ['Archive', '#8C867C', 'doc'], tar: ['Archive', '#8C867C', 'doc'],
      gz: ['Archive', '#8C867C', 'doc'], rar: ['Archive', '#8C867C', 'doc'],
    };
    const [label, tint, glyph] = M[e] || ['File', '#8C867C', 'doc'];
    return { label, tint, glyph, fmt: e ? e.toUpperCase() : 'FILE' };
  }
  // Stacked two-sheet paper icon with a small tinted type glyph on the front sheet.
  function fileIcon(name) {
    const t = fileType(name);
    const G = {
      web: '<circle cx="12" cy="16" r="3.4" fill="none"/><path d="M8.6 16h6.8M12 12.6c1.5 1.5 1.5 5.3 0 6.8M12 12.6c-1.5 1.5-1.5 5.3 0 6.8"/>',
      code: '<path d="M10.4 13.8 8.2 16l2.2 2.2M13.6 13.8 15.8 16l-2.2 2.2"/>',
      doc: '<path d="M9 13.6h6M9 16h6M9 18.4h4"/>',
      grid: '<path d="M8.4 13.4h7.2v5.2H8.4zM12 13.4v5.2M8.4 16h7.2"/>',
      play: '<path d="M10.8 13.4 15.4 16l-4.6 2.6z" fill="currentColor" stroke="none"/>',
      image: '<circle cx="10.6" cy="14.6" r="1.1" fill="currentColor" stroke="none"/><path d="M8.4 18.4l2.8-2.6 2 1.6 1.6-1.4 1.2 1.2"/>',
    };
    return `<svg class="fc-ic" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" style="color:${t.tint}">` +
      `<rect x="9" y="3.5" width="12.5" height="16" rx="2.4" fill="#fff" stroke="rgba(28,26,24,.20)" stroke-width="1.3"/>` +
      `<rect x="4.5" y="6" width="12.5" height="16" rx="2.4" fill="#fff" stroke="rgba(28,26,24,.30)" stroke-width="1.3"/>` +
      `<g transform="translate(-1.2 0)" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none">${G[t.glyph] || G.doc}</g>` +
      `</svg>`;
  }
  function fileCard(f, dupNames) {
    // Two files with the same basename (e.g. reel-to-carousel-pipeline/README.md and
    // scripts/README.md) were indistinguishable — show the parent folder when the name
    // collides in this list.
    const parent = dupNames && dupNames.has(f.name) ? parentDirName(f.path) : '';
    const t = fileType(f.name || f.path);
    const meta = (parent ? parent + '/ · ' : '') + t.label + ' · ' + t.fmt;
    return `<div class="ch-file"><button class="ch-file-open" type="button" data-open="${escapeAttr(f.path)}">` +
      `<span class="ch-file-ic">${fileIcon(f.name || f.path)}</span>` +
      `<span class="ch-file-main"><span class="ch-file-name">${escapeHtml(f.name)}</span><span class="ch-file-sub">${escapeHtml(meta)}</span></span></button>` +
      `<span class="ch-file-acts">` +
      `<button class="ch-file-mini" type="button" data-reveal="${escapeAttr(f.path)}" title="Open enclosing folder" aria-label="Open enclosing folder">${ICON.folder}</button>` +
      `<button class="ch-file-mini ch-file-del" type="button" data-del="${escapeAttr(f.path)}" data-name="${escapeAttr(f.name)}" title="Delete file" aria-label="Delete file">${ICON.trash}</button>` +
      `</span></div>`;
  }
  // basenames that appear more than once in a file list → need a parent-dir hint.
  const dupBasenames = (files) => { const seen = new Set(), dup = new Set(); for (const f of (files || [])) { if (seen.has(f.name)) dup.add(f.name); seen.add(f.name); } return dup; };

  // Open the whole workspace (left rail + conversation), focused on a channel.
  function openWorkspace(sessionId) {
    // the founder's own space is its own view — a digest, not a cabin transcript
    if (sessionId === FOUNDER_CABIN) { chSid = FOUNDER_CABIN; chView = FOUNDER_CABIN; showView('founder'); renderChannelList(); renderFounderView(); try { loadFounderChat(); } catch (e) { /* */ } return; }
    showView('channel');
    refreshArchive();
    renderChannelList();
    let view = sessionId;
    if (!view) {  // no target → jump to the first desk that needs you, else #office, else first desk.
      const cubs = (lastOfficeData && lastOfficeData.cubicles) || [];
      const attn = cubs.find((c) => (c.ask && c.ask.question) || (c.blocked && c.blocked.need) || c.status === 'review' || c.status === 'waiting');
      view = attn ? attn.sessionId : (cubs[0] ? cubs[0].sessionId : FOUNDER_CABIN);
    }
    selectChannel(view);
    syncViewToggle();
  }
  // Back-compat: "open this channel" = open the workspace focused on it.
  function openChannel(cabOrSid) {
    const sid = typeof cabOrSid === 'string' ? cabOrSid : (cabOrSid && cabOrSid.sessionId);
    if (sid) { clearPending(sid); openWorkspace(sid); } // opening the channel clears its delivery badge
  }
  function closeChannel() { closePreview(); showView('floor'); chSid = null; chView = null; chData = null; chEchoes = []; liveStripLast = null; liveStripSig = ''; if (typeof pollLiveStrip === 'function') pollLiveStrip(false); actSuppressIds = new Set(); chWorkspace.classList.remove('show-main'); syncViewToggle(); }

  // Switch which channel the right pane shows. view = 'office' | a sessionId.
  function selectChannel(view) {
    if (view === FOUNDER_CABIN) { openWorkspace(FOUNDER_CABIN); return; }
    if (view !== chSid) { chEchoes = []; chData = null; pendingAttachments = []; renderAttachChips(); closeMention(); chQuickExpanded = false; qtSeen = new Map(); qtHandoff = []; qtCancelled = new Set(); if (qtHandoffTimer) { clearTimeout(qtHandoffTimer); qtHandoffTimer = null; } liveStripLast = null; liveStripSig = ''; if (typeof pollLiveStrip === 'function') pollLiveStrip(false); actSuppressIds = new Set(); }
    chView = view;
    chWorkspace.classList.add('show-main');       // narrow screens: reveal the conversation
    const composer = document.getElementById('ch-composer');
    const boardBar = document.getElementById('ch-board-bar'); if (boardBar) boardBar.classList.add('hidden');
    if (view === 'office') {
      chSid = null;
      composer.classList.add('hidden');
      chQuickExpanded = false;
      const qs = document.getElementById('ch-quick-settings'); qs.classList.add('hidden'); qs.classList.remove('open'); qs.innerHTML = '';
      renderOfficeFeed();
    } else {
      chSid = view;
      renderChannelBoard(view); // pinned whiteboard strip (part 3)
      composer.classList.remove('hidden');
      try { setAskMode(loadChatMode(view)); } catch (e) { /* toggle not wired yet */ }  // restore per-channel chat mode
      markSeen(view);
      const known = cubById.get(view);
      document.getElementById('ch-name').textContent = (known && known.name) || 'channel';
      const cached = chState.get(view);
      if (cached && cached.meta) renderChannelFull(cached.meta); // instant paint from cache
      else { chStream.innerHTML = '<div class="ch-empty">Opening the channel…</div>'; renderPending(null); }
      fetchChannelFull(view); // reconcile with the server (fills in anything new)
      setTimeout(() => { try { chInput.focus(); } catch (e) { /* */ } }, 60);
    }
    if (window.ChannelLife) window.ChannelLife.onEvent('open');   // sidebar Claude: settle-in wave
    updateChStatusPill();   // top-bar pill reflects the opened channel (hidden on office/founder)
    renderChannelList();
    if (typeof renderShellHead === 'function') renderShellHead();
  }

  function isUnread(c) { return (c.lastActivityMs || 0) > (chSeen.get(c.sessionId) || 0); }
  function markSeen(sid) { const c = cubById.get(sid); chSeen.set(sid, (c && c.lastActivityMs) || Date.now()); }
  const chSlug = (n) => String(n || 'desk').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 26) || 'desk';
  const attnOf = (c) => !!(c.blocked && c.blocked.need) || !!(c.ask && c.ask.question) || c.status === 'review' || c.status === 'waiting';

  // The left rail: #office (public), a private channel per desk, and a DM per lead.
  function renderChannelList() {
    const listEl = document.getElementById('ch-list');
    if (!listEl) return;
    const cubs = (lastOfficeData && lastOfficeData.cubicles) || [];
    // A rail row carries who is in the room and how the room is doing: up to three
    // faces, then the live pip, then an unread count. Exactly as the design draws it.
    const cabItem = (c) => {
      const active = chView === c.sessionId ? ' active' : '';
      const unread = !active && isUnread(c) ? ' unread' : '';
      const live = liveOf(c);
      const faces = (c.people || []).slice(0, 3)
        .map((p, i) => `<span class="ch-face">${avatar(p, 18, i * 1.1)}</span>`).join('');
      const dot = liveDot(live);
      const count = unread ? `<span class="ch-item-count">1</span>` : '';
      // Sidebar rows are name + click-to-open only. Rename lives in the roomy channel
      // topbar and the Activity card — NOT here (rows are too tight to edit inline).
      return `<button class="ch-item${active}${unread}" data-sid="${escapeAttr(c.sessionId)}" type="button">` +
        `<span class="ch-item-pre">#</span><span class="ch-item-name">${escapeHtml(chSlug(c.name))}</span>` +
        `<span class="ch-faces">${faces}</span>${dot}${count}</button>`;
    };
    let html = '';   // the rail already prints the CHANNELS heading
    // Activity is the FIRST item in Channels — a top-level view row (not a real channel).
    html += `<button class="ch-item ch-activity${curView === 'activity' ? ' active' : ''}" data-activity="1" type="button">` +
      `<span class="ch-item-pre" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 8h2.4l1.6-4.4 2.6 9L11 6.4l1.1 1.6h2.1"/></svg></span>` +
      `<span class="ch-item-name">Projects</span></button>`;
    // Founder cabin row is hidden from the channel list (founder space stays functional
    // under the hood — showView('founder')/selectChannel(FOUNDER_CABIN) still route to it).
    // One row per channel. The old "Direct messages" section re-listed every channel with the
    // SAME data-sid, so selecting either row highlighted both and showed the same stream —
    // an IA lie (there is no DM). Removed until DMs are a real, distinct surface.
    html += cubs.length ? cubs.map(cabItem).join('') : '<div class="ch-list-empty">No channels yet — hit ＋ New to start one.</div>';
    html += '<button class="ch-item ch-add" data-addtask="1" type="button"><span class="ch-item-pre">＋</span><span class="ch-item-name">New</span></button>';
    // Archive section removed: channels are now permanently deleted, nothing archives.
    // refreshArchive()/archivedCabins remain dormant (harmless) but the section never renders.
    listEl.innerHTML = html;
    // The list lives in the app rail now, so a click has to OPEN the workspace when
    // it's closed — it used to be reachable only from inside an already-open one.
    const goChannel = (view) => {
      if (channelOverlay.classList.contains('hidden')) openWorkspace(view);
      else selectChannel(view);
    };
    listEl.querySelectorAll('[data-activity]').forEach((b) => { b.onclick = () => closeChannel(); }); // Activity row → top-level Activity view
    listEl.querySelectorAll('[data-founder]').forEach((b) => { b.onclick = () => goChannel(FOUNDER_CABIN); });
    listEl.querySelectorAll('[data-sid]').forEach((b) => { b.onclick = () => goChannel(b.getAttribute('data-sid')); });
    listEl.querySelectorAll('[data-addtask]').forEach((b) => { b.onclick = () => { resetModal(); openModal(); }; }); // ＋ New → the New Task flow
    listEl.querySelectorAll('[data-archtoggle]').forEach((b) => { b.onclick = () => { archivedOpen = !archivedOpen; renderChannelList(); }; });
    listEl.querySelectorAll('[data-archclear]').forEach((b) => { b.onclick = () => {
      askConfirm({ title: 'Remove all archived channels?', body: 'This permanently clears everything in Archive and resets this desk’s milestone log. Your delivered files are NOT deleted — they stay in their channels. Can’t be undone.', confirmLabel: '🗑 Clear all', danger: true,
        onConfirm: () => api('/api/archive/clear', {}).then(() => { archivedCabins = []; refreshArchive(); renderChannelList(); }).catch(() => {}) });
    }; });
  }
  let archivedOpen = false;
  let archivedCabins = [];
  function refreshArchive() {
    fetch('/api/archive', { cache: 'no-store' }).then((r) => r.json()).then((d) => {
      const next = d.desks || d.cabins || [];
      if (next.length !== archivedCabins.length || next.some((a, i) => a.sessionId !== (archivedCabins[i] && archivedCabins[i].sessionId))) { archivedCabins = next; if (!channelOverlay.classList.contains('hidden')) renderChannelList(); }
      else archivedCabins = next;
    }).catch(() => {});
  }

  // #office — the company-wide feed: one clickable line per team, attention first.
  function renderOfficeFeed() {
    document.getElementById('ch-name').textContent = 'office';
    { const rb = document.getElementById('ch-rename'); if (rb) rb.classList.add('hidden'); } // office feed isn't renamable
    document.getElementById('ch-priv').textContent = '# public · everyone';
    document.getElementById('ch-members').innerHTML = '<span class="ch-x">The whole company can see this feed.</span>';
    renderPending(null);
    const cubs = ((lastOfficeData && lastOfficeData.cubicles) || []).slice();
    const rank = (c) => (c.blocked ? 0 : c.ask ? 1 : c.status === 'failed' ? 1 : c.status === 'review' ? 2 : c.status === 'busy' ? 3 : c.status === 'reviewing' ? 3 : c.status === 'done' ? 4 : 5);
    cubs.sort((a, b) => rank(a) - rank(b) || (b.lastActivityMs || 0) - (a.lastActivityMs || 0));
    const line = (c) => {
      if (c.blocked && c.blocked.need) return { ic: '🚫', sub: 'is blocked — ' + c.blocked.need };
      if (c.ask && c.ask.question) return { ic: '🙋', sub: 'needs a decision — ' + c.ask.question };
      if (c.status === 'failed') return { ic: '⚠️', sub: 'hit a snag — open to see what happened' };
      if (c.status === 'review') return { ic: '📝', sub: 'has a draft ready for your sign-off' };
      if (c.status === 'busy') return { ic: '🔧', sub: 'is working now' };
      if (c.status === 'done') return { ic: '✅', sub: 'delivered — open to see the work' };
      return { ic: '🟡', sub: 'idle, waiting for the next thing' };
    };
    const rows = cubs.map((c) => { const L = line(c); return `<button class="ch-feed-row" data-sid="${escapeAttr(c.sessionId)}" type="button">` +
      `<span class="ch-feed-ic">${L.ic}</span><span class="ch-feed-main"><span class="ch-feed-name">${escapeHtml(c.name)}</span> <span class="ch-feed-sub">${escapeHtml(L.sub)}</span></span>` +
      `<span class="ch-feed-time">${chTime(c.lastActivityMs)}</span></button>`; }).join('');
    const nowSection = rows ? `<div class="ch-sec office-sec">Right now</div>${rows}` : '';
    chStream.innerHTML = nowSection + '<div class="ch-sec office-sec">Recent</div><div id="office-ledger"><div class="ch-empty">Loading…</div></div>';
    // Persistent milestone ledger (launch / delivery / snag) — survives restarts.
    const seq = ++officeFeedSeq;
    fetch('/api/channel?sessionId=office&after=0&limit=100', { cache: 'no-store' }).then((r) => r.json()).then((d) => {
      if (chView !== 'office' || seq !== officeFeedSeq) return;
      const box = document.getElementById('office-ledger'); if (!box) return;
      const events = (d.messages || []).slice().reverse(); // newest first
      const EV = { launch: '🚀', delivery: '✅', snag: '⚠️' };
      box.innerHTML = events.length ? events.map((m) => {
        const sid = m.meta && m.meta.sessionId;
        return `<button class="ch-feed-row" ${sid ? `data-sid="${escapeAttr(sid)}"` : ''} type="button">` +
          `<span class="ch-feed-ic">${EV[m.meta && m.meta.event] || '•'}</span>` +
          `<span class="ch-feed-main"><span class="ch-feed-sub">${escapeHtml(m.text || '')}</span></span>` +
          `<span class="ch-feed-time">${chTime(m.ts)}</span></button>`;
      }).join('') : '<div class="ch-empty">Nothing yet — assign a task to get the office going.</div>';
      box.querySelectorAll('[data-sid]').forEach((b) => { b.onclick = () => selectChannel(b.getAttribute('data-sid')); });
    }).catch(() => { const box = document.getElementById('office-ledger'); if (box) box.innerHTML = ''; });
    chStream.querySelectorAll('[data-sid]').forEach((b) => { b.onclick = () => selectChannel(b.getAttribute('data-sid')); });
    chStream.scrollTop = 0;
  }
  let officeFeedSeq = 0;

  // Per-channel view state, keyed by sessionId — so switching channels can't bleed
  // one channel's cursor/echoes into another, and an SSE delta only ever appends.
  const chState = new Map();
  function chSt(sid) {
    if (!chState.has(sid)) chState.set(sid, { latestSeq: 0, oldestSeq: 0, hasMore: false, ids: new Set(), meta: null, paging: false, inflight: false, dirty: false });
    return chState.get(sid);
  }
  let jumpNew = 0; // unseen messages below the fold → drives the "↓ New" pill

  // Wire the per-node handlers a freshly-inserted message needs (file open, option reply).
  function wireMsgNode(node) {
    node.querySelectorAll('[data-open]').forEach((b) => { b.onclick = () => openFileSmart(b.getAttribute('data-open')); });
    node.querySelectorAll('[data-artifull]').forEach((b) => { b.onclick = (ev) => { ev.stopPropagation(); openArtifactFull(b.getAttribute('data-artifull')); }; });
    node.querySelectorAll('[data-reveal]').forEach((b) => { b.onclick = (ev) => { ev.stopPropagation(); revealFile(b.getAttribute('data-reveal')); }; });
    node.querySelectorAll('[data-del]').forEach((b) => { b.onclick = (ev) => { ev.stopPropagation(); deleteFileChip(b); }; });
    node.querySelectorAll('[data-opt]').forEach((b) => { b.onclick = () => chSend(b.getAttribute('data-opt'), true); });
    node.querySelectorAll('[data-more]').forEach((b) => { b.onclick = () => { const full = node.querySelector('.ch-fulltext'); if (full) { full.classList.remove('hidden'); b.remove(); } }; });
    // Failure card (Fix 3c): Retry re-runs the task; "Have someone look" hands it to the team via chat.
    node.querySelectorAll('[data-retry]').forEach((b) => { b.onclick = () => { b.disabled = true; b.textContent = 'Trying again…'; api('/api/task/restart', { id: b.getAttribute('data-retry') }).then(() => tick()).catch(() => { b.disabled = false; b.textContent = 'Try again'; }); }; });
    node.querySelectorAll('[data-handoff]').forEach((b) => { b.onclick = () => { try { chInput.focus(); } catch (e) { /* */ } }; });
  }

  // Header / members / pending — cheap, only when values actually changed.
  // Top-bar status pill: reuse the office-floor badge for the OPEN channel's cubicle.
  // Hidden on office / founder overview (no single cubicle).
  function updateChStatusPill() {
    const el = document.getElementById('ch-status');
    if (!el) return;
    const cub = ((lastOfficeData && lastOfficeData.cubicles) || []).find((c) => c.sessionId === chView);
    const b = cubBadge(cub);
    el.className = 'status-pill ' + b.cls;
    // The top pill is roomy — show the fuller "{lead} is reviewing {task}…" line when we have it.
    el.innerHTML = '<span class="dot"></span>' + escapeHtml(b.full || b.label);
    if (b.tip) el.title = b.tip; else el.removeAttribute('title');
    el.classList.toggle('hidden', !cub);
  }
  // ---------- Waiting tray: the work stacked BEHIND what the team's doing now ----------
  // Driven by chData.queued (server truth, survives refresh). Distinct from the busy/in-progress
  // state: these are parked, muted, cancellable. When an item leaves the queue AND the team is
  // now busy (it got picked up), we flash an "▶ On it now" handoff so it doesn't silently vanish.
  let qtSeen = new Map();           // id -> title we last saw queued (for handoff detection)
  let qtCancelled = new Set();      // ids WE cancelled — suppress their handoff
  let qtHandoff = [];               // [{ title, until }] transient "on it now" rows
  let qtHandoffTimer = null;
  function channelIsBusy() {
    if (!chData) return false;
    if (chData.live) return true;
    const cub = cubById.get(chSid);
    if (cub && (cub.status === 'busy' || cub.live)) return true;
    return !!(chData.status && !['idle', 'done', 'review', 'chat', 'archived'].includes(chData.status));
  }
  // Stop CTA in the composer (beside Send): visible ONLY while this channel's task is
  // actually running, so one click halts it — no need to type "stop". Hidden otherwise,
  // and never shown on the founder feed / terminal channels (nothing to stop there).
  function stopBtnTaskId() {
    const cub = cubById.get(chSid);
    return (cub && cub.taskId) || (chData && chData.taskId) || '';
  }
  function syncStopBtn() {
    const btn = document.getElementById('ch-stop');
    if (!btn) return;
    const show = !!chSid && chView !== 'office' && !(chData && chData.terminal)
      && channelIsBusy() && !!stopBtnTaskId();
    btn.classList.toggle('hidden', !show);
    if (show) { btn.disabled = false; btn.dataset.taskId = stopBtnTaskId(); }
    else btn.dataset.taskId = '';
  }
  {
    const sb = document.getElementById('ch-stop');
    if (sb) sb.onclick = () => {
      const id = sb.dataset.taskId; if (!id) return;
      sb.disabled = true; sb.textContent = 'Stopping…';
      api('/api/task/stop', { id }).then((r) => {
        if (r && r.error) { sb.disabled = false; sb.title = friendlyError(r.error); }
        else { infoToast('■', 'Stopping', 'Halting the task now — the team will wind down.'); }
      }).catch(() => { sb.disabled = false; })
        .finally(() => { sb.textContent = '■ Stop'; tick(); });
    };
  }
  function renderQueueTray() {
    const tray = document.getElementById('ch-queue-tray');
    if (!tray) return;
    const queued = (chData && Array.isArray(chData.queued)) ? chData.queued : [];
    const curIds = new Set(queued.map((q) => q.id));
    // Handoff: an id we saw queued is gone now. If the team is busy, it got picked up → flash it.
    if (chSid) {
      const busy = channelIsBusy();
      qtSeen.forEach((title, id) => {
        if (curIds.has(id)) return;
        if (qtCancelled.has(id)) { qtCancelled.delete(id); return; }
        if (busy) qtHandoff.push({ title, until: Date.now() + 3800 });
      });
    }
    qtSeen = new Map(queued.map((q) => [q.id, q.title]));
    const now = Date.now();
    qtHandoff = qtHandoff.filter((h) => h.until > now);
    if (!queued.length && !qtHandoff.length) { tray.classList.add('hidden'); tray.innerHTML = ''; if (qtHandoffTimer) { clearTimeout(qtHandoffTimer); qtHandoffTimer = null; } return; }
    const n = queued.length;
    const headTxt = n === 0 ? 'Starting the next one…'
      : n === 1 ? '⏳ Waiting to start · 1 lined up'
      : '⏳ Waiting to start · ' + n + ' lined up, in order';
    const clean = (s) => String(s || 'Queued task').replace(/^💬\s*/, '').trim();
    const handoffRows = qtHandoff.map((h) =>
      '<div class="qt-row qt-started"><span class="qt-ic">▶</span><span class="qt-txt">' + escapeHtml(clean(h.title)) + '</span><span class="qt-nowtag">On it now</span></div>'
    ).join('');
    const rows = queued.map((q) =>
      '<div class="qt-row"><span class="qt-ic">⏳</span><span class="qt-txt">' + escapeHtml(clean(q.title)) +
      '</span><button class="qt-x" type="button" title="Cancel this queued task" data-qid="' + escapeAttr(q.id) + '">✕</button></div>'
    ).join('');
    tray.innerHTML = '<div class="qt-head">' + escapeHtml(headTxt) + '</div>' + handoffRows + rows;
    tray.classList.remove('hidden');
    // Wire cancels → existing dequeue endpoint, then repaint from server.
    tray.querySelectorAll('.qt-x').forEach((btn) => {
      btn.onclick = () => {
        const qid = btn.dataset.qid; if (!qid || !chSid) return;
        btn.disabled = true; btn.textContent = '…'; qtCancelled.add(qid);
        api('/api/task/dequeue', { sessionId: chSid, queueId: qid })
          .then(() => { if (chData && Array.isArray(chData.queued)) chData.queued = chData.queued.filter((x) => x.id !== qid); renderQueueTray(); fetchChannelDelta(chSid); })
          .catch(() => { btn.disabled = false; btn.textContent = '✕'; qtCancelled.delete(qid); });
      };
    });
    // Keep the transient handoff rows expiring even without another repaint.
    if (qtHandoff.length && !qtHandoffTimer) { qtHandoffTimer = setTimeout(() => { qtHandoffTimer = null; renderQueueTray(); }, 900); }
  }
  // Inline-rename a channel/cabin — the ONE reusable primitive behind every rename
  // affordance (channel header, sidebar row, Activity card). Turns `labelEl` into a text
  // field; Enter saves, Esc/blank cancels. Persisted server-side by sessionId via
  // /api/channel/rename (founder-names.json) so the new name sticks EVERYWHERE and never
  // touches the underlying sessionId. `cls` picks the input styling per surface.
  function inlineRenameChannel(sid, labelEl, currentName, opts) {
    opts = opts || {};
    if (!sid || sid === FOUNDER_CABIN || !labelEl || labelEl.querySelector('input')) return;
    const current = currentName != null ? String(currentName) : (labelEl.textContent || '');
    const input = document.createElement('input');
    input.type = 'text'; input.className = opts.cls || 'ch-name-edit'; input.value = current; input.maxLength = 60;
    input.setAttribute('aria-label', 'Channel name');
    labelEl.textContent = ''; labelEl.appendChild(input);
    input.focus(); input.select();
    let done = false;
    const finish = (save) => {
      if (done) return; done = true;
      const val = input.value.trim();
      labelEl.textContent = (save && val) ? val : current;
      if (save && val && val !== current) {
        api('/api/channel/rename', { sessionId: sid, name: val })
          .then(() => tick()).catch(() => { labelEl.textContent = current; });
      }
      if (typeof opts.onEnd === 'function') opts.onEnd();
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    // A row/card may itself be clickable (opens the channel) — don't let the edit bubble to it.
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('mousedown', (e) => e.stopPropagation());
    input.addEventListener('blur', () => finish(true));
  }
  // Header rename: the ✎ next to the open channel's title in the ROOMY topbar (#tb-title).
  // Pre-fills the real channel name (not the slug shown at rest), saves via inlineRenameChannel.
  function startRenameChannel() {
    if (!chSid || chSid === FOUNDER_CABIN || chView === 'office') return;
    const c = cubById.get(chSid);
    const real = (c && c.name) || document.getElementById('tb-title').textContent || '';
    inlineRenameChannel(chSid, document.getElementById('tb-title'), real, {
      cls: 'tb-name-edit',
      onEnd: () => { try { renderShellHead(); } catch (e) { /* */ } },  // restore the at-rest title/slug
    });
  }
  function patchChannelMeta(d) {
    document.getElementById('ch-name').textContent = (d.channel ? d.channel.replace(/^#/, '') : d.name) || 'channel';
    { const rb = document.getElementById('ch-rename'); if (rb) rb.classList.toggle('hidden', !(chSid && chSid !== FOUNDER_CABIN && chView !== 'office')); }
    updateChStatusPill();
    document.getElementById('ch-priv').textContent = d.private ? '🔒 private' : '# public';
    const mem = document.getElementById('ch-members');
    const memberList = d.members || [];
    const cub = cubById.get(chSid) || {};
    const STATE_TONE = { busy: '#6E7A4E', blocked: '#A8563A', away: '#7A5566', free: '#4F7A52' };
    mem.innerHTML = memberList.map((m, i) => {
      const p = ((cub.people || []).find((x) => x.initials === m.initials || x.name === m.name)) || m;
      const kind = crewKind(cub, p);
      const state = kind === 'blocked' ? 'BLOCKED' : kind === 'busy' ? 'ON IT' : kind === 'away' ? 'DELIVERED' : 'FREE';
      return `<button class="ch-mem${m.isLead ? ' lead' : ''}" tabindex="0" data-mi="${i}" type="button">` +
        avatar(p, 20, i * 0.9) +
        `<span class="ch-mem-name">${escapeHtml(m.name)}${m.isLead ? ' · lead' : ''}</span>` +
        `<span class="ch-mem-state" style="color:${escapeAttr(themeTint(STATE_TONE[kind]))}">` +
        `<i style="background:${escapeAttr(themeTint(STATE_TONE[kind]))}"></i>${state}</span></button>`;
    }).join('') || '<span class="ch-x">Just getting started…</span>';
    // Hover / focus a member chip → the same rich tooltip the office floor uses
    // (who they are + what they're doing). ~120ms delay so a quick pass doesn't flash it.
    mem.querySelectorAll('.ch-mem[data-mi]').forEach((chip) => {
      const m = memberList[+chip.dataset.mi]; if (!m) return;
      let showT = null;
      const open = (e) => { clearTimeout(showT); const ev = { clientX: e.clientX, clientY: e.clientY }; if (ev.clientX == null) { const r = chip.getBoundingClientRect(); ev.clientX = r.left + r.width / 2; ev.clientY = r.bottom; } showT = setTimeout(() => showMemberTip(m, ev), 120); };
      const close = () => { clearTimeout(showT); if (tipNode === 'member') hideTip(); };
      chip.addEventListener('mouseenter', open);
      chip.addEventListener('focus', open);
      chip.addEventListener('mousemove', (e) => { if (tipNode === 'member') moveTip(e); });
      chip.addEventListener('mouseleave', close);
      chip.addEventListener('blur', close);
      chip.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    });
    // Read-only: show where this desk is working. Info only — not a control.
    const fol = document.getElementById('ch-folder');
    if (fol) {
      const p = d.dir || '';
      if (p) {
        fol.innerHTML = '<span class="chf-ic">📁</span><span class="chf-lbl">Project files</span>' +
          '<span class="chf-path">' + escapeHtml(d.dirShort || p) + '</span><span class="chf-lock" title="Set when this channel started — can’t be changed">🔒</span>';
        fol.title = p;
        fol.classList.remove('hidden');
      } else { fol.classList.add('hidden'); fol.textContent = ''; }
    }
    renderChQuickSettings();
    // Work-With-Me "your turn": worker handed back a deliverable and is waiting on the founder.
    // Show a calm bar with "Mark done" so the founder accepts (they never see a self-declared done).
    const ytBar = document.getElementById('ch-yourturn-bar');
    if (ytBar) {
      const cub = cubById.get(d.sessionId);
      const show = !!(cub && cub.taskMode === 'workwithme' && cub.yourTurn && !d.archived);
      ytBar.classList.toggle('hidden', !show);
      ytBar.dataset.taskId = show ? (d.taskId || (cub && cub.taskId) || '') : '';
    }
    renderPending(d.pending);
    renderQueueTray();
    syncStopBtn();
    if (d.terminal) chInput.placeholder = '🖥 Reply in your terminal — the office can’t post here';
    // Archived desk: read-only history with a Rehire button instead of the composer.
    const composer = document.getElementById('ch-composer');
    const archBar = document.getElementById('ch-archived-bar');
    if (composer && archBar) {
      // Keep the composer hidden when a pending banner owns the response surface (4c) —
      // otherwise this archived-toggle would force it back visible right after renderPending hid it.
      composer.classList.toggle('hidden', !!d.archived || !!(d.pending && d.pending.question));
      archBar.classList.toggle('hidden', !d.archived);
      archBar.dataset.taskId = d.archived ? (d.taskId || '') : '';
      archBar.dataset.sid = d.archived ? (d.sessionId || '') : '';
    }
  }
  {
    const rb = document.getElementById('ch-rehire');
    if (rb) rb.onclick = () => { const bar = document.getElementById('ch-archived-bar'); const id = bar && bar.dataset.taskId, sid = bar && bar.dataset.sid; if (!id) return; api('/api/task/rehire', { id }).then(() => { refreshArchive(); tick(); if (sid) { chState.delete(sid); selectChannel(sid); } }); };
    const ytBarEl = document.getElementById('ch-yourturn-bar');
    if (ytBarEl && !ytBarEl.dataset.thumbsWired) {
      ytBarEl.dataset.thumbsWired = '1';
      ytBarEl.addEventListener('click', (e) => {
        const tb = e.target.closest('.cyt-thumb'); if (!tb) return;
        const vote = tb.dataset.vote; const sid = chSid;
        tb.parentElement.querySelectorAll('.cyt-thumb').forEach((b) => b.classList.remove('voted'));
        tb.classList.add('voted');
        learnFetch('/api/learning/feedback', { method: 'POST', body: JSON.stringify({ sessionId: sid, polarity: vote }) }).catch(() => {});
      });
    }
    const md = document.getElementById('ch-markdone');
    if (md) md.onclick = () => {
      const bar = document.getElementById('ch-yourturn-bar'); const id = bar && bar.dataset.taskId; if (!id) return;
      md.disabled = true; md.textContent = 'Marking…';
      api('/api/task/markdone', { id }).then(() => { bar.classList.add('hidden'); tick(); }).catch(() => {})
        .finally(() => { md.disabled = false; md.textContent = '✓ Mark done'; });
    };
    const df = document.getElementById('ch-delete-forever');
    if (df) df.onclick = () => { const bar = document.getElementById('ch-archived-bar'); const id = bar && bar.dataset.taskId; if (!id) return; askConfirm({ title: 'Delete forever?', body: 'This permanently removes the channel and its entire history — it can’t be recovered.', confirmLabel: '🗑 Delete forever', danger: true, onConfirm: () => api('/api/task/close', { id, mode: 'delete' }).then(() => { refreshArchive(); closeChannel(); tick(); }) }); };
  }

  // FULL paint — only on channel open / backfill. One innerHTML; every later change is
  // an incremental append/prepend so scroll position and images are never destroyed.
  function renderChannelFull(d) {
    const sid = d.sessionId;
    const st = chSt(sid);
    st.meta = d; chData = d;
    st.latestSeq = d.latestSeq || 0; st.oldestSeq = d.oldestSeq || 0; st.hasMore = !!d.hasMore;
    st.ids = new Set((d.messages || []).map((m) => m.id));
    patchChannelMeta(d);
    const msgs = d.messages || [];
    // WP-22: a channel is "mixed" only when it carries >1 distinct engine value.
    chMixedEngine = new Set(msgs.map((m) => m && m.engine).filter(Boolean)).size > 1;
    st.lastMsg = msgs.length ? msgs[msgs.length - 1] : null; // for grouping the next append
    // Team Work box: feed it from the REAL channel messages + refresh the suppression set BEFORE the
    // render, so each run's team-progress lines are regrouped into the box and never double-render.
    actSt(sid).msgs = msgs.slice(); actRecompute(sid);
    let html = renderMsgRun(msgs, d, null);
    html += chEchoes.map((e) => echoHtml(e)).join('');
    if (d.terminal) html += '<div class="ch-note">🖥 This is your <b>terminal session</b> — the office can’t post into it. Reply in the terminal window where you started it; its brainpower, effort and rewind are steered there too.</div>';
    chStream.innerHTML = html || '<div class="ch-empty">No messages yet — say hello 👋</div>';
    wireMsgNode(chStream);
    chStream.scrollTop = chStream.scrollHeight; // open at newest
    jumpNew = 0; document.getElementById('ch-jump').classList.add('hidden');
    if (typeof pollLiveStrip === 'function') pollLiveStrip(true); // surface the working strip immediately
    try { actPlaceBoxes(sid); actFetch(sid); } catch (e) { /* activity is best-effort; never block the channel */ }
  }

  // Append only messages not already in the DOM. Preserves scroll: if the founder is
  // reading history (not near bottom), we DON'T yank them down — we bump a "↓ New" pill.
  function appendChannelMessages(sid, msgs, meta) {
    if (sid !== chSid) return;
    const st = chSt(sid);
    // Dedup by id AND guard by seq: never append a message we've shown (id) and never let a
    // DELAYED/replayed response to an OLD turn jump in as new (seq at/below our cursor) —
    // that's the "stale previous response flashes in" bug. Sort ascending so history is
    // always painted in stable seq order even if transport hands us messages out of order.
    const fresh = (msgs || [])
      .filter((m) => !st.ids.has(m.id) && !(typeof m.seq === 'number' && m.seq <= st.latestSeq))
      .sort((a, b) => (a.seq || 0) - (b.seq || 0));
    if (!fresh.length) return;
    const empty = chStream.querySelector('.ch-empty'); if (empty) empty.remove();
    const nearBottom = chStream.scrollHeight - chStream.scrollTop - chStream.clientHeight < 90;
    // Drop optimistic echoes the server has now confirmed — ONE echo per confirmed
    // founder message. Consuming by count (not by set membership) means two identical
    // sends ("ok", "ok") each retire their own echo instead of both vanishing on the first.
    for (const m of fresh) {
      if (m.from !== 'founder') continue;
      const txt = normMsg(m.text);
      const i = chEchoes.findIndex((e) => normMsg(e.text) === txt);
      if (i >= 0) {
        chEchoes.splice(i, 1);
        const node = [...chStream.querySelectorAll('.ch-echo')].find((n) => normMsg(n.getAttribute('data-echo') || '') === txt);
        if (node) node.remove();
      }
    }
    // Pin the founder's un-confirmed optimistic echo(es) to the VERY bottom. A worker
    // message that belongs to an EARLIER turn can arrive on the next delta before the
    // founder's just-typed send is confirmed; appended at beforeend it would land BELOW the
    // echo, looking like an instant reply to a message the founder just typed. So insert
    // fresh messages ABOVE any trailing echo. st.lastMsg is the last REAL message (echoes
    // aren't tracked in it), i.e. the node directly above the echoes — so it stays the
    // correct `prev` for day-separator + continuation grouping at the insertion point. Once
    // the echo retires and the real (higher-seq) founder message paints, chronology
    // self-corrects: earlier worker msg above, founder msg below.
    let anchor = null; // topmost node of the trailing .ch-echo run, or null → append at end
    for (let n = chStream.lastElementChild; n && n.classList && n.classList.contains('ch-echo'); n = n.previousElementSibling) anchor = n;
    const put = (html) => {
      if (anchor) { anchor.insertAdjacentHTML('beforebegin', html); return anchor.previousElementSibling; }
      chStream.insertAdjacentHTML('beforeend', html); return chStream.lastElementChild;
    };
    // Team Work box: add the fresh messages to the box's view of the conversation + recompute runs
    // BEFORE rendering, so any new team-progress line is suppressed here and carried into the box.
    { const ast = actSt(sid); ast.msgs = (ast.msgs || []).concat(fresh); actRecompute(sid); }
    let prev = st.lastMsg;
    for (const m of fresh) {
      st.ids.add(m.id);
      if (typeof m.seq === 'number' && m.seq > st.latestSeq) st.latestSeq = m.seq;
      const html = renderMsg(m, meta || st.meta || {}, isCont(m, prev));
      if (!html) { prev = m; continue; } // suppressed (routed into the Team Work box) → no bubble
      if (!prev || dayKey(m.ts) !== dayKey(prev.ts)) put(daySepHtml(m.ts));
      wireMsgNode(put(html));
      prev = m;
    }
    st.lastMsg = prev;
    // sidebar Claude reacts (calm nod) to a genuinely new inbound worker message.
    if (window.ChannelLife && fresh.some((m) => m.from !== 'founder' && m.kind !== 'heartbeat')) window.ChannelLife.onEvent('reply');
    // Live-activity: a new progress message for a boxed task was just suppressed above — refresh the
    // inline boxes so the box reflects it and any stray bubble is cleaned. No-op when no boxes.
    try { actPlaceBoxes(sid); } catch (e) { /* best-effort */ }
    if (nearBottom) { chStream.scrollTop = chStream.scrollHeight; jumpNew = 0; document.getElementById('ch-jump').classList.add('hidden'); }
    else { jumpNew += fresh.length; const j = document.getElementById('ch-jump'); j.textContent = '↓ ' + jumpNew + ' new'; j.classList.remove('hidden'); }
  }

  // Older-page prepend for scroll-up pagination — keeps the viewport anchored.
  function prependChannelMessages(sid, msgs, meta) {
    if (sid !== chSid || !msgs || !msgs.length) return;
    const st = chSt(sid);
    const h0 = chStream.scrollHeight, top0 = chStream.scrollTop;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]; if (st.ids.has(m.id)) continue;
      st.ids.add(m.id);
      if (typeof m.seq === 'number' && (st.oldestSeq === 0 || m.seq < st.oldestSeq)) st.oldestSeq = m.seq;
      chStream.insertAdjacentHTML('afterbegin', renderMsg(m, meta || st.meta || {}));
      wireMsgNode(chStream.firstElementChild);
    }
    chStream.scrollTop = top0 + (chStream.scrollHeight - h0);
  }

  // Open a channel (or reconcile it): full fetch → full paint.
  function fetchChannelFull(sid) {
    fetch('/api/channel?sessionId=' + encodeURIComponent(sid), { cache: 'no-store' }).then((r) => r.json()).then((d) => {
      if (chSid !== sid) return;
      if (d && d.error) { if (!chSt(sid).meta) chStream.innerHTML = '<div class="ch-empty">' + escapeHtml(d.error) + '</div>'; return; }
      renderChannelFull(d);
    }).catch(() => { /* keep last render */ });
  }

  // Pull ONLY messages newer than our cursor and append them (no repaint, no yank).
  function fetchChannelDelta(sid) {
    sid = sid || chSid; if (!sid) return;
    const st = chSt(sid);
    if (!st.meta) { fetchChannelFull(sid); return; }   // never opened → full first
    if (st.inflight) { st.dirty = true; return; }
    st.inflight = true;
    fetch('/api/channel?sessionId=' + encodeURIComponent(sid) + '&after=' + st.latestSeq, { cache: 'no-store' }).then((r) => r.json()).then((d) => {
      st.inflight = false;
      if (chSid !== sid || !d || d.error) return;
      const got = d.messages || [];
      appendChannelMessages(sid, got, st.meta);
      // A full page means the server capped a bigger forward gap — keep pulling (in order)
      // until it's drained, so no message past the cursor is ever left hidden.
      if (got.length >= 80) { fetchChannelDelta(sid); return; }
      if (st.dirty) { st.dirty = false; fetchChannelDelta(sid); }
    }).catch(() => { st.inflight = false; });
  }

  // Load an older page when the founder scrolls to the top.
  function loadOlder(sid) {
    const st = chSt(sid);
    if (!st.meta || !st.hasMore || st.paging || st.oldestSeq <= 1) return;
    st.paging = true;
    fetch('/api/channel?sessionId=' + encodeURIComponent(sid) + '&before=' + st.oldestSeq + '&limit=40', { cache: 'no-store' }).then((r) => r.json()).then((d) => {
      st.paging = false;
      if (chSid !== sid || !d || d.error) return;
      const older = d.messages || [];
      prependChannelMessages(sid, older, st.meta);
      if (!older.length || (older[0] && older[0].seq <= 1)) st.hasMore = false;
    }).catch(() => { st.paging = false; });
  }

  // Compatibility shim for existing callers: reconcile the open channel via a delta.
  function refreshChannel() { if (chSid) fetchChannelDelta(chSid); }

  /* ==========================================================================
   * LIVE ACTIVITY (inline, per-task) — the activity box is an IN-CHAT message in
   * #ch-stream, ONE PER TASK. It REPLACES that task's agent progress bubbles
   * (update/heartbeat/step from the team are routed INTO the box, segregated by
   * role) and auto-collapses under the Done card on delivery, re-expandable.
   * FAIL-SAFE: when FO_ACTIVITY is off, a task has no events, or any fetch /
   * parse error occurs, NOTHING is suppressed and NO box renders → today's exact
   * chat render with the original bubbles intact. The founder's own messages, the
   * deliverable/Done card, and genuine questions/@@ASK@@/blocked ALWAYS stay in chat.
   * ======================================================================== */
  const ACT = () => (typeof window !== 'undefined' ? window.ActivityLogic : null);
  const actState = new Map(); // sid -> { enabled, inflight, dirty, msgs:[], runs:[], runUI:Map(runKey→{folded}) }
  function actSt(sid) { let s = actState.get(sid); if (!s) { s = { enabled: true, inflight: false, dirty: false, msgs: [], runs: [], runUI: new Map() }; actState.set(sid, s); } return s; }
  function actSkip(sid) { return !sid || sid === FOUNDER_CABIN || chView === 'office'; }
  function cssEsc(s) { return String(s).replace(/["\\]/g, '\\$&'); }
  function actLead() { return (chData && chData.lead) || {}; }
  // A run's stable key: delivered → the Done card it sits above (so the box moves there + collapses);
  // live → its FIRST progress message (stable across polling, so the box updates in place).
  function actRunKey(run) { return 'run:' + (run.doneId || run.firstId || run.lastId || run.firstSeq); }

  // Rebuild the per-run model from the REAL channel messages the client already has, and refresh the
  // suppression set (every team-progress message id now carried by a box). PURE DATA, no DOM — called
  // BEFORE any message render so the regrouped lines are suppressed from the chat flow. No activity
  // stream, no server restart: a plain browser reload is enough. Gated on st.enabled (FO_ACTIVITY).
  function actRecompute(sid) {
    const A = ACT(); const st = actSt(sid);
    if (actSkip(sid) || !A || typeof A.buildRuns !== 'function' || !st.enabled) { st.runs = []; actSuppressIds = new Set(); return; }
    let runs; try { runs = A.buildRuns(st.msgs || [], { lead: actLead() }); } catch (e) { st.runs = []; actSuppressIds = new Set(); return; }
    st.runs = runs;
    const ids = new Set(); runs.forEach((r) => r.ids.forEach((id) => ids.add(id))); actSuppressIds = ids;
  }

  // Render + position every run's Team Work box STRICTLY PER TURN. Each box is a card-aligned sibling
  // (avatar gutter + body, same indentation/width as the Done card) anchored in its OWN turn's slot:
  // delivered run → directly ABOVE that run's Done/delivery card; otherwise → directly AFTER that run's
  // founder query. NEVER floated to the end, never re-anchored below a later query. Only the CURRENT
  // (latest, un-delivered) turn's box is live+expanded; every earlier turn's box is collapsed in place.
  // Removes any suppressed progress bubble still in the DOM + any stale box. Pure DOM.
  function actPlaceBoxes(sid) {
    const A = ACT(); const st = actSt(sid);
    if (!chStream || actSkip(sid) || sid !== chSid || !A || typeof A.surfaceHTML !== 'function') return;
    if (!st.enabled) { chStream.querySelectorAll('.ch-actbox').forEach((b) => b.remove()); return; }
    const liveKeys = new Set();
    const qsMsg = (id) => id ? chStream.querySelector('.ch-msg[data-mid="' + cssEsc(id) + '"]:not(.ch-actbox)') : null;
    (st.runs || []).forEach((run) => {
      if (!run.events.length) return;
      const key = actRunKey(run); liveKeys.add(key);
      // drop any suppressed progress bubble for this run that is still in the DOM (retroactive)
      run.ids.forEach((id) => { const n = qsMsg(id); if (n) n.remove(); });
      const ui = st.runUI.get(key) || { folded: undefined }; st.runUI.set(key, ui);
      // Only the latest, un-delivered turn is live/expanded; all earlier turns collapse (delivered style).
      let r; try { r = A.surfaceHTML(run.events, { delivered: !run.live, folded: ui.folded }); } catch (e) { return; }
      if (!r || !r.html) return;
      let box = chStream.querySelector('.ch-actbox[data-run="' + cssEsc(key) + '"]');
      if (!box) {
        box = document.createElement('div');
        box.className = 'ch-msg kind-teamwork ch-actbox'; box.setAttribute('data-run', key);
        box.innerHTML = '<div class="ch-av teamwork-av" aria-hidden="true">👥</div><div class="ch-msg-main ch-activity"></div>';
      }
      const main = box.querySelector('.ch-msg-main'); if (main) main.innerHTML = r.html;
      // ANCHOR in this turn's chronological slot: before its Done card, else right after its founder query.
      const doneNode = run.doneId ? qsMsg(run.doneId) : null;
      const founderNode = run.founderId ? qsMsg(run.founderId) : null;
      if (doneNode) { if (box.nextSibling !== doneNode) chStream.insertBefore(box, doneNode); }
      else if (founderNode) { if (founderNode.nextElementSibling !== box) founderNode.after(box); }
      else { const echo = chStream.querySelector('.ch-echo'); if (echo) { if (box.nextSibling !== echo) chStream.insertBefore(box, echo); } else if (chStream.lastElementChild !== box) chStream.appendChild(box); }
    });
    chStream.querySelectorAll('.ch-actbox').forEach((b) => { if (!liveKeys.has(b.getAttribute('data-run'))) b.remove(); });
  }

  // /api/activity is consulted ONLY to learn whether the feature flag (FO_ACTIVITY) is on — the box
  // CONTENT comes from the channel messages, so a reload is enough (no server restart). A disabled
  // flag clears boxes + restores the original bubbles (fail-safe to today's render).
  function actFetch(sid) {
    sid = sid || chSid; const A = ACT();
    if (actSkip(sid) || sid !== chSid || !A) return;
    const st = actSt(sid);
    if (st.inflight) { st.dirty = true; return; }
    st.inflight = true;
    fetch('/api/activity?sessionId=' + encodeURIComponent(sid) + '&after=0', { cache: 'no-store' })
      .then((r) => r.json()).then((resp) => {
        st.inflight = false;
        if (sid !== chSid) return;
        const on = !(resp && resp.enabled === false);
        if (on !== st.enabled) { st.enabled = on; actRecompute(sid); fetchChannelFull(sid); return; } // flag flipped → one repaint
        if (st.dirty) { st.dirty = false; actFetch(sid); }
      }).catch(() => { st.inflight = false; }); // never blank the channel on error
  }
  // Channel open/switch + SSE → reconcile. Content is message-driven, so SSE just pulls the delta.
  function actSync(sid) { if (actSkip(sid)) { actSuppressIds = new Set(); return; } actFetch(sid); }
  function actOnSSE(sessionId) { if (sessionId && sessionId === chSid) fetchChannelDelta(chSid); }

  // Interaction (delegated on the stream): clicking a DELIVERED Team Work box's header row collapses /
  // expands its per-role trail. The live box is always expanded (not collapsible).
  chStream.addEventListener('click', (e) => {
    const box = e.target.closest('.ch-actbox'); if (!box || !chSid) return;
    const head = e.target.closest('.box-head'); if (!head) return;
    const inner = box.querySelector('.box'); if (!inner || inner.classList.contains('is-live')) return;
    const key = box.getAttribute('data-run'); const st = actSt(chSid);
    const ui = st.runUI.get(key) || {}; ui.folded = (ui.folded === false); st.runUI.set(key, ui);
    actPlaceBoxes(chSid);
  });

  chStream.addEventListener('scroll', () => {
    if (!chSid) return;
    if (chStream.scrollTop < 200) loadOlder(chSid);
    if (chStream.scrollHeight - chStream.scrollTop - chStream.clientHeight < 90 && jumpNew) { jumpNew = 0; document.getElementById('ch-jump').classList.add('hidden'); }
  });
  document.getElementById('ch-jump').onclick = () => { chStream.scrollTop = chStream.scrollHeight; jumpNew = 0; document.getElementById('ch-jump').classList.add('hidden'); };

  // Render a set of deliverable files (+ links) inline: .html → showcased artifact embed,
  // everything else → a clickable file chip (data-open → openFileSmart). Shared by the
  // delivery card AND any worker chat/update message that references produced files, so a
  // named deliverable is ALWAYS clickable/viewable, never left as plain prose.
  // Mirror of the server's founder-deliverable gate (defense-in-depth): a file the founder
  // can actually open — doc/sheet/deck/pdf/image/html/csv/notes — NEVER code, config,
  // lockfiles, dotfiles or a project README. Heals messages persisted BEFORE the server fix,
  // so no internal file is ever painted as a deliverable, even from old channel history.
  const _CODE_EXT = new Set(['py', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'ipynb', 'sh', 'bash', 'rb', 'go', 'rs', 'java', 'php', 'pl', 'lock', 'json', 'yaml', 'yml', 'xml', 'toml', 'ini', 'cfg']);
  const _DELIVERABLE_EXT = new Set(['html', 'htm', 'pdf', 'doc', 'docx', 'odt', 'pages', 'rtf', 'xls', 'xlsx', 'numbers', 'ppt', 'pptx', 'key', 'csv', 'tsv', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'md', 'markdown', 'txt', 'mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'wmv', 'mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'aiff', 'zip', '7z', 'tar', 'gz', 'rar', 'fig', 'sketch', 'ai', 'psd', 'eps', 'xd', 'indd', 'afdesign', 'afphoto', 'heic', 'heif', 'tiff', 'tif', 'avif', 'ico', 'epub', 'mobi']);
  const _WORKING_BASE = new Set(['package.json', 'package-lock.json', 'tsconfig.json', 'requirements.txt', 'makefile', 'dockerfile']);
  function isDeliverableFile(f) {
    const name = String((f && (f.name || f.path)) || '').split('/').pop().toLowerCase();
    if (!name || name.startsWith('.')) return false;                    // dotfiles: .gitignore, .env
    if (name.startsWith('~$') || name.startsWith('~')) return false;    // Office lock/temp files: ~$Book.xlsx
    if (name === 'readme' || /^readme\.(md|markdown|txt)$/.test(name)) return false;
    if (_WORKING_BASE.has(name)) return false;
    const e = name.split('.').pop() || '';
    if (_CODE_EXT.has(e)) return false;
    return _DELIVERABLE_EXT.has(e);
  }
  function filesEmbedHtml(files, links) {
    const all = (files || []).filter(isDeliverableFile);   // never surface internal/code/config as a deliverable
    // Every deliverable — html included — renders as a compact CHIP (file-type glyph + name).
    // Clicking routes through openFileSmart: html → in-app artifact viewer, md → preview,
    // others → OS open. No inline iframe embed dumped into the message body anymore.
    const dn = dupBasenames(all);
    const chips = all.map((f) => fileCard(f, dn)).join('');
    const linkHtml = (links || []).map((l) => `<a class="ch-link" href="${escapeAttr(l)}" target="_blank" rel="noopener">↗ ${escapeHtml(prettyLink(l))}</a>`).join('');
    return `${chips ? `<div class="ch-files">${chips}</div>` : ''}${linkHtml ? `<div class="ch-links">${linkHtml}</div>` : ''}`;
  }
  // WP-22: a small quiet "answered by" stamp, shown ONLY in channels that span more than
  // one engine (a switch happened mid-thread). Single-engine channels stay pixel-identical.
  var chMixedEngine = false;
  function engineStamp(m) {
    if (!chMixedEngine) return '';
    var e = m && m.engine; if (!e) return '';
    var lbl = e === 'codex' ? 'GPT' : (e === 'claude' ? 'Claude' : '');
    return lbl ? '<span class="ch-engine-stamp">' + lbl + '</span>' : '';
  }
  // Results Gate — proof receipt under a Done card. Shows the contract criteria with their
  // verdicts and the deterministic checks that ran. Collapsed by default behind a one-line
  // summary; honest amber names what could not be proven. Reads m.meta.gate.
  function gateReceiptHtml(gm) {
    if (!gm || !gm.verdict || gm.verdict === 'skip') return '';
    const amber = gm.verdict === 'amber';
    const mark = (p) => p === true ? '<span class="gr-v pass">✓</span>' : p === false ? '<span class="gr-v fail">✕</span>' : '<span class="gr-v amber">!</span>';
    const crit = (gm.criteria || []).map((c) =>
      `<li>${mark(c.pass)}<span class="gr-t">${escapeHtml(c.text || '')}${c.why ? ' <span class="gr-why">— ' + escapeHtml(c.why) + '</span>' : ''}</span></li>`).join('');
    const checks = [];
    (gm.checks || []).forEach((f) => (f.checks || []).forEach((c) => {
      const p = c.pass === true ? 'pass' : c.pass === false ? 'fail' : 'amber';
      checks.push(`<li>${mark(c.pass === true ? true : c.pass === false ? false : null)}<span class="gr-t">${escapeHtml(f.name)} · ${escapeHtml(c.id)}${c.detail ? ' <span class="gr-why">— ' + escapeHtml(c.detail) + '</span>' : ''}</span></li>`);
    }));
    const summary = amber
      ? ('Needs your eye — ' + escapeHtml(gm.headline || 'some checks could not be proven'))
      : ('Verified by the harness · ' + (gm.passed || 0) + '/' + (gm.total || 0) + ' criteria, ' + checks.length + ' checks' + (gm.loops ? ' · fixed on round ' + gm.loops : ''));
    return `<details class="gate-receipt${amber ? ' amber' : ''}">` +
      `<summary><span class="gr-seal">${amber ? '⚠︎' : '✓'}</span>${summary}</summary>` +
      `<div class="gr-body">` +
        (crit ? `<div class="gr-h">Done-criteria</div><ul class="gr-list">${crit}</ul>` : '') +
        (checks.length ? `<div class="gr-h">Machine checks</div><ul class="gr-list">${checks.join('')}</ul>` : '') +
      `</div></details>`;
  }

  function renderMsg(m, d, cont) {
    // Team Work box: this message's progress line is now carried INSIDE the box (regrouped by role),
    // so it must NOT also render as a standalone chat bubble. actSuppressIds holds exactly the ids the
    // box represents; it is empty whenever the flag is off, so this never suppresses in today's render.
    if (actSuppressIds.has(m.id)) return '';
    // Rolled-up duplicate: the worker's final recap now lives inside the terminal green box, so
    // the standalone recap bubble the tailer streamed is superseded — never paint it twice.
    if (m.meta && m.meta.superseded) return '';
    // Last-line guard: a lead 'update'/'chat' body that is a leaked system-prompt/meta
    // preamble is DROPPED at render — the office never paints that to the founder. (Terminal
    // cards — done/delivery/question/blocked — are never leaks and stay exempt.)
    if (m.from !== 'founder' && (m.kind === 'update' || m.kind === 'chat') && chIsSystemLeak(m.text)) return '';
    // Heartbeat (Fix 3b): the worker's own quiet progress line. No avatar, no name header,
    // a leading tick, hover-only time — clearly NOT a deliverable and NOT a chat message.
    if (m.kind === 'heartbeat') {
      return `<div class="ch-msg kind-heartbeat" data-mid="${escapeAttr(m.id || '')}" data-task="${escapeAttr(m.taskId || '')}" data-kind="heartbeat" data-from="${escapeAttr(m.from || '')}" title="${escapeAttr(chTime(m.ts))}">` +
        `<div class="ch-av spacer"></div><div class="ch-msg-main"><div class="ch-body">` +
        `<span class="hb-tick">·</span>${escapeHtml(m.text || '')}</div></div></div>`;
    }
    // System line — a centered, muted note (escalation hand-off, deferral, an error). Not a
    // person's message, so no avatar/name. The silent backfill marker never shows.
    if (m.from === 'system' || m.kind === 'system') {
      if (m.meta && m.meta.backfilled) return '';
      // An interrupted / "got cut off" snag line is RESUMABLE — replying in the channel
      // relaunches the task with its context intact (relaunchRec). A restart button here
      // would call /api/task/restart → launchTask fresh, WIPING that context. So the
      // interrupted case gets NO CTA: it falls through to the plain sysline below and the
      // message text simply asks the founder to reply. (The genuine hard-failure CARD,
      // isFail branch below, keeps its Try again — that one truly restarts a failed task.)
      return `<div class="ch-sysline" data-mid="${escapeAttr(m.id || '')}">${escapeHtml(m.text || '')}</div>`;
    }
    // Failure (Fix 3c): a plain "what went wrong" card + Retry. Never raw stderr/exit codes —
    // the reason is the worker's own plain sentence. Detect a dedicated failure kind or a snag flag.
    const isFail = m.kind === 'failed' || m.kind === 'snag' || !!(m.meta && m.meta.snag);
    const isAsk = !!(m.meta && m.meta.ask);   // "just chatting" — muted bubble; text-only UNLESS state-attached deliverables (m.files) ride it
    const you = m.from === 'founder';
    const lead = d.lead || {};
    // A specialist's own message carries meta.who (name/role/initials) — attribute it to
    // THEM, not the lead, so the founder sees the real team speaking.
    const person = (m.meta && m.meta.who) || null;
    const speaker = you ? { name: 'You' } : (person || lead || {});
    // A continuation (same speaker, <5 min) drops the avatar + name/role header for a
    // quiet, grouped look — just the body with a hover-only timestamp.
    const av = cont ? '<div class="ch-av spacer"></div>'
      : (you ? '<div class="ch-av you">you</div>'
             : `<div class="ch-av pebble-av">${pebbleSVG(personTone(person || lead), null, (person || lead || {}).initials)}</div>`);
    const who = you ? 'You' : (speaker.name || 'Team lead');
    const role = you ? '' : `<span class="ch-role">${escapeHtml(speaker.role || lead.role || 'lead')}</span>`;
    const head = cont ? ''
      : `<div class="ch-msg-head"><span class="ch-who">${escapeHtml(who)}</span>${role}<span class="ch-time">${chTime(m.ts)}</span>${you ? '' : engineStamp(m)}</div>`;
    let body = '';
    let renderKind = m.kind;   // may be downgraded (e.g. a no-deliverable 'done' → 'update') so the row never wears the green completion style
    if (isFail) {
      const reason = m.text || (m.meta && m.meta.snag) || 'Couldn’t finish this one.';
      const tid = escapeAttr(m.taskId || (m.meta && m.meta.taskId) || '');
      body = `<span class="ch-qmark">⚠ Hit a snag</span>${escapeHtml(reason)}<div class="ch-opts">` +
        (tid ? `<button class="ch-opt ch-retry" type="button" data-retry="${tid}">Try again</button>` : '') +
        `<button class="ch-opt" type="button" data-handoff="1">Have someone look</button></div>`;
    } else if (m.kind === 'question') {
      const mark = m.variant === 'blocked' ? '🚫 Blocked — needs you' : '🙋 I need a quick decision';
      const opts = ((m.meta && m.meta.options) || m.options || []).map((o) => `<button class="ch-opt${String(o).length > 40 ? ' is-long' : ''}" type="button" data-opt="${escapeAttr(o)}">${escapeHtml(o)}</button>`).join('');
      body = `<span class="ch-qmark">${mark}</span>${escapeHtml(m.text || m.question || '')}${opts ? `<div class="ch-opts">${opts}</div>` : ''}${m.answered ? '<span class="ch-answered">✓ you answered</span>' : ''}`;
    } else if (m.kind === 'done') {
      // Terminal green deliverables box (matches deliverable-box-mock.html): a ✓ tag pill, the
      // bold outcome line, the worker's "What I did" recap note, then the deliverable chips —
      // all inside ONE green container. Note-only completions render the same box, no chips.
      const line = (m.text && m.text.trim()) ? m.text : 'All done.';
      const realFiles = (m.files || []).filter(isDeliverableFile);
      const hasDeliverable = realFiles.length > 0 || (m.links && m.links.length > 0);
      const recap = (m.meta && m.meta.recap && String(m.meta.recap).trim()) ? String(m.meta.recap).trim() : '';
      // Every COMPLETED task ends in a deliverable box — note-only included. A server-marked
      // completion (m.meta.completion) ALWAYS renders the green box with its outcome line, even
      // with no chips and no recap, so a real finish never renders bare. The downgrade below is
      // reserved for old/mislabelled 'done' data that carries no completion flag, no recap and
      // no files (e.g. a status/chat wrongly persisted as 'done').
      const isCompletion = !!(m.meta && m.meta.completion);
      if (hasDeliverable || recap || isCompletion) {
        const gm = m.meta && m.meta.gate;   // Results Gate proof receipt
        const amber = gm && gm.verdict === 'amber';
        const tag = amber ? 'Needs your eye'
          : (gm && gm.verdict === 'verified') ? ('Verified ' + (gm.passed || 0) + '/' + (gm.total || 0))
          : (hasDeliverable ? 'Delivered' : 'Done');
        const recapHtml = recap
          ? `<div class="ch-recap-h">What I did</div><div class="ch-recap">${mdBody(recap, !you, { neverCollapse: true })}</div>`
          : '';
        body = `<span class="ch-done-tag${amber ? ' amber' : (gm && gm.verdict === 'verified' ? ' verified' : '')}">${amber ? '⚠︎' : ICON.check} ${escapeHtml(tag)}</span>` +
          `<div class="ch-done-outcome">${mdBody(line, !you, { neverCollapse: true })}</div>` +
          recapHtml + gateReceiptHtml(gm) + filesEmbedHtml(realFiles, m.links);
      } else {
        // A persisted 'done' with no real deliverable AND no recap (old data, or a status/chat
        // that was mislabelled) → render as a plain message: no green box, no file cards.
        renderKind = 'update';
        body = mdBody(line, !you, { neverCollapse: true });
      }
    } else if (m.kind === 'delivery') {
      body = `${mdBody(m.text || 'Delivered.', !you, { neverCollapse: true })}${filesEmbedHtml(m.files, m.links)}`;
    } else if (m.kind === 'step') {
      body = `<span class="ch-step-ic">${escapeHtml(m.icon || '•')}</span>${escapeHtml(m.text || '')}${m.n ? ` <span class="ch-x">×${m.n}</span>` : ''}`;
    } else {
      // Chat / update / founder message. Founder image attachments render as thumbs; any
      // OTHER attached file — including deliverables a worker named in this very message
      // (server attaches them as m.files) — renders as a compact CHIP (html included). No
      // inline iframe embed in the body anymore; a chip click opens html in-app via openFileSmart.
      const raw = m.attachments || m.files || [];
      const sidQ = chSid ? '&sessionId=' + encodeURIComponent(chSid) : '';
      const atts = raw.map((a) => a.kind === 'image'
        ? `<a href="/api/file/raw?path=${encodeURIComponent(a.path)}${sidQ}" target="_blank" rel="noopener"><img class="ch-att-thumb" src="/api/file/raw?path=${encodeURIComponent(a.path)}${sidQ}" alt=""></a>`
        : fileCard(a)
      ).join('');
      // Ask turns render muted — just talk — EXCEPT when the reply carries deliverables. A
      // chat-mode reply to "show me the deck here" gets the session's tracked files attached by
      // the server (state-driven, m.files); render those as the canonical deliverable card
      // alongside the ask text, same as any other message. Only a fileless ask stays text-only.
      body = `${mdBody(m.text || '', !you, isAsk ? { neverCollapse: !you } : undefined)}${atts ? `<div class="ch-files">${atts}</div>` : ''}`;
    }
    if (isAsk) {
      body = `<span class="ch-ask-tag">💬 just chatting</span>${body}` +
        // "nothing was built" would contradict a deliverable card, so only show it on a fileless ask.
        (you || (m.files && m.files.length) ? '' : '<div class="ch-ask-note">Just talking — nothing was built or saved.</div>');
    }
    const cls = ['ch-msg', you ? 'you' : '', 'kind-' + renderKind, isFail ? 'ch-fail' : '', isAsk ? 'ask-turn' : '', m.variant === 'blocked' ? 'blocked' : '', m.opening ? 'opening' : '', cont ? 'cont' : ''].filter(Boolean).join(' ');
    return `<div class="${cls}" data-mid="${escapeAttr(m.id || '')}" data-task="${escapeAttr(m.taskId || '')}" data-kind="${escapeAttr(m.kind || '')}" data-from="${escapeAttr(m.from || '')}" title="${escapeAttr(cont ? chTime(m.ts) : '')}">${av}<div class="ch-msg-main">${head}<div class="ch-body">${body}</div></div></div>`;
  }
  // Very long messages render collapsed (display only — the full text is present in a
  // hidden node, so the DATA is never truncated; the founder expands with one click).
  function longText(t) {
    const s = String(t || '');
    if (s.length <= 4000) return escapeHtml(s);
    return `${escapeHtml(s.slice(0, 4000))}<span class="ch-more">…</span>` +
      `<button class="ch-more-btn" type="button" data-more>Show full message</button>` +
      `<span class="ch-fulltext hidden">${escapeHtml(s.slice(4000))}</span>`;
  }
  // A worker writes markdown (its prompt tells it to); render it. Founder-typed text
  // stays plain-escaped (rendering a founder's stray ** as bold would surprise them).
  // mdLite escapes first, so this is XSS-safe. Keep the >4000-char collapse.
  function mdBody(t, useMd, opts) {
    const s = String(t || '');
    if (!useMd) return longText(s);
    const neverCollapse = !!(opts && opts.neverCollapse);
    // If the whole body collapses to the tech-hidden/husk line, render JUST that — never a
    // "Show full message" button (it would only reveal another hidden-line: a dead button).
    // A delivery/completion (neverCollapse) is exempt: it always keeps a readable outcome.
    if (!neverCollapse) {
      const collapsed = chChatCollapse(s);
      if (collapsed) return `<div class="ch-md">${collapsed}</div>`;
    }
    // Wrap in .ch-md so block elements (headings/lists/code) get normal whitespace and
    // compact spacing — the bubble's default pre-wrap is for plain founder text.
    if (s.length <= 4000) return `<div class="ch-md">${mdLite(s, true, opts)}</div>`;
    return `<div class="ch-md">${mdLite(s.slice(0, 4000), true, opts)}</div><span class="ch-more">…</span>` +
      `<button class="ch-more-btn" type="button" data-more>Show full message</button>` +
      `<span class="ch-fulltext hidden"><div class="ch-md">${mdLite(s.slice(4000), true, opts)}</div></span>`;
  }
  function echoHtml(e) {
    const atts = (e.attachments || []).map((a) => a.previewUrl
      ? `<img class="ch-att-thumb" src="${a.previewUrl}" alt="">`
      : `<span class="ch-file"><span class="ch-file-ic">${FILE_IC[a.kind] || '📎'}</span><span class="ch-file-main"><span class="ch-file-name">${escapeHtml(a.name)}</span></span></span>`
    ).join('');
    const tag = e.ask ? '<span class="ch-ask-tag">💬 just chatting</span>' : '';
    // When this send was queued behind busy work, the bubble carries a subtle footer so the
    // founder sees it landed and is waiting its turn — not lost.
    const qtag = e.queued ? '<span class="msg-queued-tag">⏳ Queued · waiting its turn</span>' : '';
    return `<div class="ch-msg you ch-echo${e.ask ? ' ask-turn' : ''}${e.queued ? ' is-queued' : ''}" data-echo="${escapeAttr(normMsg(e.text))}"><div class="ch-av you">you</div><div class="ch-msg-main">` +
      `<div class="ch-msg-head"><span class="ch-who">You</span><span class="ch-time">${e.queued ? 'queued' : 'sending…'}</span></div>` +
      `<div class="ch-body">${tag}${e.text ? escapeHtml(e.text) : ''}${atts ? `<div class="ch-files">${atts}</div>` : ''}${qtag}</div></div></div>`;
  }
  function renderPending(p) {
    const box = document.getElementById('ch-pending');
    const composer = document.getElementById('ch-composer');
    if (!p || !p.question) {
      box.classList.add('hidden'); box.innerHTML = '';
      // Banner gone → the normal composer is the response surface again.
      if (composer) { composer.classList.remove('has-decision'); composer.classList.remove('hidden'); }
      try { syncAskLook(); } catch (e) { chInput.placeholder = 'Message the team…'; }
      return;
    }
    const isDecision = p.kind === 'decision';
    // A decision (review sign-off) resolves ONLY through /api/task/review, so it gets no
    // free-text field. A question|blocked resolves through any answer routed answering=true —
    // so it gets its OWN answer affordances (chips + type-your-own). That is the whole fix:
    // a typed answer here always passes answering=true, so the banner always clears.
    const typeYourOwn = !isDecision;
    const lead = (chData && chData.lead) || {};
    const leadName = lead.name || 'Team lead';
    const leadIcon = lead.initials || '🧭';
    const tid = chData && chData.taskId;
    // REVIEW SIGN-OFF: the DOCUMENT is the hero. Lead with a big clickable "Read the draft"
    // tile (opens the existing review modal), then a calm reassurance, then the two actions.
    // "Approve & send" stays locked until the founder has actually opened the draft once.
    if (isDecision) {
      const docTitle = p.docTitle || (chData && chData.name) || null;
      const tileTitle = docTitle || 'Your draft';
      const modalName = docTitle || (chData && chData.name) || 'draft';
      const opened = !!(tid && reviewOpenedTasks.has(tid));
      box.innerHTML =
        `<div class="dc">` +
          `<div class="dc-head"><span class="dc-av">${escapeHtml(leadIcon)}</span><span class="dc-who">${escapeHtml(leadName)} has a draft for you to review</span></div>` +
          `<button class="dc-doc" type="button" id="dc-doc">` +
            `<span class="dc-doc-ic">📄</span>` +
            `<span class="dc-doc-main"><span class="dc-doc-title">${escapeHtml(tileTitle)}</span>` +
              `<span class="dc-doc-cue">Read the draft</span></span>` +
            `<span class="dc-doc-arrow">→</span></button>` +
          `<div class="dc-reassure">Nothing goes out until you say so.</div>` +
          `<div class="dc-opts">` +
            `<button class="ch-opt dc-approve${opened ? '' : ' dc-locked'}" type="button" id="dc-approve"${opened ? '' : ' disabled title="Read the draft first"'}>Approve &amp; send ✓</button>` +
            `<button class="ch-opt" type="button" id="dc-changes">Ask for changes ▶</button>` +
          `</div>` +
        `</div>`;
      box.classList.remove('hidden');
      // Banner up (any kind) ⇒ hide the normal composer so the banner's own controls
      // are the ONLY response surface (no two competing input paths).
      if (composer) { composer.classList.add('has-decision'); composer.classList.add('hidden'); }
      const openIt = () => { if (tid) openReview(tid, modalName); };   // openReview marks opened + unlocks Approve
      box.querySelector('#dc-doc').onclick = openIt;
      box.querySelector('#dc-changes').onclick = openIt;              // modal carries the notes-for-changes field
      const appr = box.querySelector('#dc-approve');
      appr.onclick = () => {
        if (!tid || appr.disabled) return;
        box.querySelectorAll('button').forEach((x) => (x.disabled = true));
        renderPending(null);
        api('/api/task/review', { taskId: tid, decision: 'approve' })
          .then(() => { tick(); refreshPending(chSid); })
          .catch(() => refreshPending(chSid));
      };
      chInput.placeholder = 'Message the team…';
      return;
    }
    // FOUNDER "add that as task" CONFIRM: the office-derived task is the hero. Front-desk
    // header (not a lead), the task shown big + plain, and one-tap start / edit-in-place.
    if (p.kind === 'confirm-task') {
      box.innerHTML =
        `<div class="dc">` +
          `<div class="dc-head"><span class="dc-av">🛎️</span><span class="dc-who">Front desk — quick check before I start</span></div>` +
          `<div class="dc-tasklabel">📋 Task</div>` +
          `<div class="dc-q">${escapeHtml(p.question)}</div>` +
          `<div class="dc-opts">` +
            `<button class="ch-opt" type="button" id="ct-go">Yes, start it →</button>` +
            `<button class="ch-opt" type="button" id="ct-edit">Edit the task</button>` +
          `</div>` +
          `<div class="dc-or">or reword it yourself</div>` +
          `<div class="dc-other"><input id="dc-input" class="dc-input" placeholder="Reword the task…" /><button id="dc-send" class="dc-send" type="button">➤</button></div>` +
          `<div class="dc-reassure">In a fresh folder · most capable model — say the word to change either.</div>` +
        `</div>`;
      box.classList.remove('hidden');
      // Banner up (any kind) ⇒ hide the normal composer so the banner's own controls
      // are the ONLY response surface (no two competing input paths).
      if (composer) { composer.classList.add('has-decision'); composer.classList.add('hidden'); }
      const input = box.querySelector('#dc-input');
      const send = box.querySelector('#dc-send');
      box.querySelector('#ct-go').onclick = () => { renderPending(null); chSend('go', true); };
      box.querySelector('#ct-edit').onclick = () => {
        if (!input) return;
        input.value = p.question; input.focus();
        const n = input.value.length; try { input.setSelectionRange(n, n); } catch (e) { /* */ }
      };
      const submit = () => { const v = input.value.trim(); if (!v) return; renderPending(null); chSend(v, true); };
      if (send) send.onclick = submit;
      if (input) input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
      chInput.placeholder = 'Type your answer — or just tell me what you’d prefer…';
      return;
    }
    const opts = (p.options || []).map((o) => `<button class="ch-opt${String(o).length > 40 ? ' is-long' : ''}" type="button" data-popt="${escapeAttr(o)}">${escapeHtml(o)}</button>`).join('');
    box.innerHTML =
      `<div class="dc">` +
        `<div class="dc-head"><span class="dc-av">${escapeHtml(leadIcon)}</span><span class="dc-who">${escapeHtml(leadName)} needs your call</span></div>` +
        `<div class="dc-q">${escapeHtml(p.question)}</div>` +
        (opts ? `<div class="dc-opts">${opts}</div>` : '') +
        (typeYourOwn
          ? `<div class="dc-or">or type your answer</div>` +
            `<div class="dc-other"><input id="dc-input" class="dc-input" placeholder="Type your answer…" /><button id="dc-send" class="dc-send" type="button">➤</button></div>`
          : '') +
      `</div>`;
    box.classList.remove('hidden');
    if (composer) { composer.classList.add('has-decision'); composer.classList.add('hidden'); } // banner is the sole response surface
    box.querySelectorAll('[data-popt]').forEach((b) => {
      const label = b.getAttribute('data-popt');
      b.onclick = () => {
        if (isDecision && tid) {
          // A sign-off must RESOLVE the review gate on the server (advance the task's stage).
          // A plain chat reply leaves the gate open, so the banner never clears — the bug.
          if (/change/i.test(label)) { openReview(tid, (chData && chData.name) || 'this channel'); return; }
          box.querySelectorAll('button').forEach((x) => (x.disabled = true));
          renderPending(null);                                     // clear immediately
          api('/api/task/review', { taskId: tid, decision: 'approve' })
            .then(() => { tick(); refreshPending(chSid); })
            .catch(() => refreshPending(chSid));
          return;
        }
        renderPending(null);                                       // question/blocked: clear now; answer routes below
        chSend(label, true);
      };
    });
    if (typeYourOwn) {
      const input = box.querySelector('#dc-input');
      const send = box.querySelector('#dc-send');
      // answering=true → server sets answeredAsks → getChannel suppresses pending → banner clears.
      const submit = () => { const v = input.value.trim(); if (!v) return; renderPending(null); chSend(v, true); };
      if (send) send.onclick = submit;
      if (input) input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
    }
    chInput.placeholder = isDecision ? 'Message the team…' : 'Type your answer — or just tell me what you’d prefer…';
  }
  // Refresh ONLY the channel header + pending banner (no stream repaint) — used after a
  // sign-off/answer and on floor updates so the banner reflects the resolved state
  // without a flicker. Fixes "banner won't clear after I act on it".
  function refreshPending(sid) {
    if (!sid) return;
    fetch('/api/channel?sessionId=' + encodeURIComponent(sid), { cache: 'no-store' }).then((r) => r.json()).then((d) => {
      if (chSid !== sid || !d || d.error) return;
      const st = chSt(sid); st.meta = d; chData = d;
      patchChannelMeta(d); renderPending(d.pending);
    }).catch(() => {});
  }

  /* ---------- composer attachments: 📎 attach, paste a screenshot, @ tag a file ---------- */
  let pendingAttachments = []; // [{ id, name, path, kind, previewUrl, status: 'uploading'|'ready'|'error' }]
  let attachSeq = 0;
  const chAttachChips = document.getElementById('ch-attach-chips');
  const chMentionMenu = document.getElementById('ch-mention-menu');

  function renderAttachChips() {
    chAttachChips.classList.toggle('hidden', !pendingAttachments.length);
    chAttachChips.innerHTML = pendingAttachments.map((a) => {
      const thumb = a.previewUrl ? `<img class="ch-attach-thumb" src="${a.previewUrl}" alt="">` : `<span class="ch-attach-ic">${FILE_IC[a.kind] || '📎'}</span>`;
      const state = a.status === 'uploading' ? '<span class="ch-attach-status">uploading…</span>' : a.status === 'error' ? '<span class="ch-attach-status err">failed</span>' : '';
      return `<span class="ch-attach-chip" data-id="${a.id}">${thumb}<span class="ch-attach-name">${escapeHtml(a.name)}</span>${state}<span class="ch-attach-rm" data-rm="${a.id}">✕</span></span>`;
    }).join('');
    chAttachChips.querySelectorAll('[data-rm]').forEach((b) => {
      b.onclick = () => { const id = b.getAttribute('data-rm'); pendingAttachments = pendingAttachments.filter((a) => a.id !== id); renderAttachChips(); };
    });
  }

  // Upload raw bytes (a native file pick, or a pasted screenshot) into the desk's
  // own folder so its worker can read it — works whether the worker is live,
  // queued, or resumed later. Chip shows "uploading…" then flips to ready.
  function uploadAttachment(blob, name) {
    if (!chSid) return;
    const id = 'att' + (attachSeq++);
    const isImg = /^image\//.test(blob.type || '');
    const item = { id, name, path: null, kind: isImg ? 'image' : 'file', previewUrl: isImg ? URL.createObjectURL(blob) : null, status: 'uploading' };
    pendingAttachments.push(item);
    renderAttachChips();
    fetch('/api/channel/attach?sessionId=' + encodeURIComponent(chSid) + '&name=' + encodeURIComponent(name), {
      method: 'POST', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob,
    }).then((r) => r.json()).then((r) => {
      const it = pendingAttachments.find((a) => a.id === id); if (!it) return;
      if (r && r.ok) { it.path = r.path; it.kind = r.kind || it.kind; it.status = 'ready'; }
      else { it.status = 'error'; }
      renderAttachChips();
    }).catch(() => { const it = pendingAttachments.find((a) => a.id === id); if (it) { it.status = 'error'; renderAttachChips(); } });
  }

  document.getElementById('ch-attach-btn').onclick = () => document.getElementById('ch-attach-input').click();
  document.getElementById('ch-attach-input').addEventListener('change', (e) => {
    [...(e.target.files || [])].forEach((f) => uploadAttachment(f, f.name));
    e.target.value = '';
  });
  chInput.addEventListener('paste', (e) => {
    const items = [...((e.clipboardData && e.clipboardData.items) || [])];
    const imgItem = items.find((it) => it.kind === 'file' && /^image\//.test(it.type));
    if (!imgItem) return; // no image on the clipboard — let normal text paste through
    e.preventDefault();
    const blob = imgItem.getAsFile(); if (!blob) return;
    const ext = (imgItem.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');
    uploadAttachment(blob, 'Screenshot ' + new Date().toLocaleString().replace(/[/,:]/g, '-') + '.' + ext);
  });

  // Drag files onto the chat composer to attach — same pipeline as the icon/paste.
  // Mirrors the New-Task composer's drag-drop; reuses uploadAttachment(). The .drop-hot
  // class gives a drop-target highlight.
  (function enableChatDrop() {
    const composer = document.getElementById('ch-composer');
    if (!composer) return;
    ['dragover', 'dragenter'].forEach((ev) => composer.addEventListener(ev, (e) => {
      if (!(e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files'))) return;
      e.preventDefault(); composer.classList.add('drop-hot');
    }));
    ['dragleave', 'dragend'].forEach((ev) => composer.addEventListener(ev, (e) => {
      if (ev === 'dragleave' && composer.contains(e.relatedTarget)) return; // ignore inner moves
      composer.classList.remove('drop-hot');
    }));
    composer.addEventListener('drop', (e) => {
      const files = [...((e.dataTransfer && e.dataTransfer.files) || [])];
      if (!files.length) return;
      e.preventDefault(); composer.classList.remove('drop-hot');
      files.forEach((f) => uploadAttachment(f, f.name));
    });
  })();

  // @ mention: tag a file already inside this desk's own folder without leaving
  // the keyboard. Deliberately simple — the dropdown sits fixed above the
  // composer rather than chasing the caret's pixel position.
  let mentionActive = false, mentionFrom = -1, mentionSeq = 0, mentionSel = -1, mentionItems = [], mentionTimer = null;
  function mentionRange() {
    const v = chInput.value, pos = chInput.selectionStart;
    const upto = v.slice(0, pos);
    const m = upto.match(/(?:^|\s)@([^\s@]*)$/);
    if (!m) return null;
    return { from: pos - m[1].length - 1, query: m[1] };
  }
  function closeMention() { mentionActive = false; mentionFrom = -1; mentionSel = -1; mentionItems = []; chMentionMenu.classList.add('hidden'); chMentionMenu.innerHTML = ''; }
  function renderMentionMenu() {
    if (!mentionItems.length) { chMentionMenu.classList.add('hidden'); return; }
    chMentionMenu.innerHTML = mentionItems.map((it, i) => {
      const sel = i === mentionSel ? ' sel' : '';
      if (it.type === 'role') {
        // TEAMMATE row: "Name (Position)" so the role is visible (and duplicates distinguishable).
        // The inserted mention token stays "@Name" (see acceptMention) — only the label changes.
        return `<div class="ch-mention-item${sel}" data-i="${i}"><span class="ch-mention-ic">${escapeHtml(it.icon || '👤')}</span>` +
          `<span class="ch-mention-name">${escapeHtml(teammateLabel(it.name, it.title))}</span></div>`;
      }
      return `<div class="ch-mention-item${sel}" data-i="${i}"><span class="ch-mention-ic">${FILE_IC[it.kind] || '📎'}</span>` +
        `<span class="ch-mention-name">${escapeHtml(it.name)}</span><span class="ch-mention-sub">file</span></div>`;
    }).join('');
    chMentionMenu.classList.remove('hidden');
    chMentionMenu.querySelectorAll('[data-i]').forEach((el) => { el.onclick = () => acceptMention(mentionItems[+el.getAttribute('data-i')]); });
  }
  // "Name (Position)" label for a teammate. If the friendly name equals the position
  // (unnamed custom role), show it once — never "Product Strategist (Product Strategist)".
  function teammateLabel(name, title) {
    const n = String(name || '').trim(), t = String(title || '').trim();
    return (t && t.toLowerCase() !== n.toLowerCase()) ? (n + ' (' + t + ')') : n;
  }
  // Teammates from the merged roster (ROLES), filtered live by NAME or role TITLE (or key).
  function roleMentionItems(q) {
    const ql = String(q || '').toLowerCase();
    const out = [];
    for (const [k, r] of Object.entries(ROLES || {})) {
      if (k === 'founder') continue;   // the Founder is the lead on every session — not a "bring in" target
      const name = r.name || r.role || k, title = r.role || '';
      if (!ql || name.toLowerCase().includes(ql) || title.toLowerCase().includes(ql) || k.toLowerCase().includes(ql)) {
        out.push({ type: 'role', key: k, name, title, icon: r.icon || '👤' });
      }
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out.slice(0, 8);
  }
  function queryMention(q) {
    if (!chSid) return;
    // Teammates need the roster — fetch it once, then re-run so the list fills in.
    if (!Object.keys(ROLES || {}).length) { ensureRoles().then(() => { if (mentionActive) queryMention(q); }).catch(() => {}); }
    const seq = ++mentionSeq, sid = chSid;
    const roleItems = roleMentionItems(q);
    // Show teammates immediately (no network wait); files append when they arrive.
    mentionItems = roleItems.slice(); mentionSel = mentionItems.length ? 0 : -1; renderMentionMenu();
    fetch('/api/channel/files?sessionId=' + encodeURIComponent(sid) + '&q=' + encodeURIComponent(q)).then((r) => r.json()).then((r) => {
      if (seq !== mentionSeq || !mentionActive || chSid !== sid) return; // stale channel/query
      const files = (r.files || []).slice(0, 8).map((f) => ({ type: 'file', name: f.name, path: f.path, kind: f.kind }));
      mentionItems = roleItems.concat(files); if (mentionSel < 0 && mentionItems.length) mentionSel = 0;
      renderMentionMenu();
    }).catch(() => { /* teammates already shown */ });
  }
  function acceptMention(it) {
    if (!it || mentionFrom < 0) return;
    const v = chInput.value, pos = chInput.selectionStart;
    const token = '@' + it.name + ' ';
    chInput.value = v.slice(0, mentionFrom) + token + v.slice(pos);
    const caret = mentionFrom + token.length;
    chInput.setSelectionRange(caret, caret);
    // A teammate mention is just text the server resolves + routes to; a file mention also attaches.
    if (it.type === 'file') {
      if (!pendingAttachments.some((a) => a.path === it.path)) pendingAttachments.push({ id: 'att' + (attachSeq++), name: it.name, path: it.path, kind: it.kind, previewUrl: null, status: 'ready' });
      renderAttachChips();
    }
    closeMention();
    autoGrowCh();
    chInput.focus();
  }

  function chSend(text, answering) {
    let t = String(text || '').trim();
    if (pendingAttachments.some((a) => a.status === 'uploading')) { infoToast('⏳', 'Still uploading', 'Wait a moment for your attachment to finish, then send.'); return; }
    const atts = pendingAttachments.filter((a) => a.status === 'ready' && a.path).map((a) => a.path);
    if ((!t && !atts.length) || !chSid || chBusy) return;
    // The founder's own terminal session can't be posted into from here — don't leave
    // a message stuck on "sending…"; tell them where it actually lands.
    if (chData && chData.terminal) { infoToast('🖥', 'Your terminal session', 'Reply in the terminal window where you started this — the office can’t post here.'); return; }
    // Ask-mode: marker prefix OR the toggle → read-only. Answering a pending decision is
    // always do-mode. Strip the marker client-side so the echo matches the stored text.
    const markerAsk = askFeatureEnabled && ASK_MARKER_RE.test(t);
    const askThisSend = askFeatureEnabled && !answering && (chAskMode || markerAsk);
    if (markerAsk) t = t.replace(ASK_MARKER_RE, '').trim();
    const sid = chSid, sendBtn = document.getElementById('ch-send');
    // Chat mode is sacred: while sticky Chat mode is ON, a TYPED message is always chat,
    // never auto-treated as "answering" a pending banner (that silently flipped a chat reply
    // into real work — the "handed to the team" bug). Genuine decisions are still answered by
    // clicking their option buttons, which pass answering=true explicitly and bypass this.
    const answeringFlag = !!answering || (!chAskMode && !!(chData && chData.pending && chData.pending.question));
    // "Chat first" go-moment: a DO send (chat mode OFF) into a cabin that hasn't started
    // work yet IS the founder saying go. Make it dead-obvious that building starts now.
    const cubNow = cubById.get(sid);
    const goingLive = !askThisSend && cubNow && cubNow.status === 'chat';
    const echoAttachments = pendingAttachments.slice();
    // Mirror the server's own placeholder (channelSend does the same substitution) so
    // this optimistic echo's text matches what comes back in the transcript — otherwise
    // an attachment-only send (no typed text) never dedupes against the confirmed
    // message and lingers as a permanent duplicate "sending…" bubble.
    const echoText = t || (atts.length ? 'See the attached file(s).' : '');
    chBusy = true; if (sendBtn) sendBtn.disabled = true;
    if (window.ChannelLife) window.ChannelLife.onEvent('send');   // sidebar Claude: "on it"
    const echo = { text: echoText, attachments: echoAttachments, ask: askThisSend };
    chEchoes.push(echo);
    // Optimistic: drop the echo node in immediately (no repaint) and stick to bottom.
    const empty = chStream.querySelector('.ch-empty'); if (empty) empty.remove();
    chStream.insertAdjacentHTML('beforeend', echoHtml(echo));
    const echoNode = chStream.lastElementChild;
    wireMsgNode(echoNode);
    chStream.scrollTop = chStream.scrollHeight;
    chInput.value = ''; autoGrowCh(); pendingAttachments = []; renderAttachChips(); closeMention();
    syncAskLook();   // chat mode is sticky — stays on after each send until the founder turns it off
    const removeEcho = () => { chEchoes = chEchoes.filter((e) => e !== echo); chStream.querySelectorAll('.ch-echo').forEach((n) => { if (normMsg(n.getAttribute('data-echo') || '') === normMsg(echoText)) n.remove(); }); };
    api('/api/channel/send', { sessionId: sid, text: t, answering: answeringFlag, attachments: atts, ask: askThisSend }).then((r) => {
      chBusy = false; if (sendBtn) sendBtn.disabled = false;
      if (!r || r.ok === false || r.error) {
        removeEcho();
        infoToast('⚠️', 'Message', friendlyError((r && r.error) || 'Couldn’t send — please try again.'));
        return;
      }
      if (goingLive) { resumeGuard.set(sid, Date.now() + 6000); infoToast('▶️', 'The team is on it now', 'You said go — building starts now.'); }
      // Busy team → the send was QUEUED server-side. A queued task belongs ONLY in the
      // "waiting to start" strip, NOT as a published chat bubble (that double-post confused
      // the founder about whether it was queued or being worked on). So REMOVE the optimistic
      // echo, drop the item into chData so the tray shows it immediately, and toast "lined up".
      // The server holds the founder's message back and posts it to the channel the moment the
      // task actually starts — that's when it (correctly) appears as a normal chat message.
      if (r.waiting && r.queued) {
        removeEcho();
        const qt = String(r.queued.title || '').replace(/^💬\s*/, '').trim();
        if (chData) { chData.queued = Array.isArray(chData.queued) ? chData.queued.slice() : []; if (!chData.queued.some((q) => q.id === r.queued.id)) chData.queued.push({ id: r.queued.id, title: r.queued.title, queuedAt: r.queued.queuedAt }); }
        infoToast('⏳', 'Lined up', qt ? '“' + qt + '” — starts the moment the team’s free' : 'Starts the moment the team’s free');
        renderQueueTray();
      }
      fetchChannelDelta(sid); tick(); // the real founder message (+ any reply) will replace the echo
    }).catch(() => {
      chBusy = false; if (sendBtn) sendBtn.disabled = false;
      removeEcho();
      infoToast('⚠️', 'Message', 'Couldn’t send — please try again.');
    });
  }
  function autoGrowCh() { chInput.style.height = 'auto'; chInput.style.height = Math.min(140, chInput.scrollHeight) + 'px'; }

  chInput.addEventListener('input', () => {
    autoGrowCh();
    const r = mentionRange();
    if (r) { mentionActive = true; mentionFrom = r.from; clearTimeout(mentionTimer); mentionTimer = setTimeout(() => queryMention(r.query), 120); }
    else closeMention();
  });
  chInput.addEventListener('keydown', (e) => {
    if (mentionActive) {
      if (e.key === 'Escape') { closeMention(); return; }
      if (e.key === 'ArrowDown') { if (mentionItems.length) { mentionSel = (mentionSel + 1) % mentionItems.length; renderMentionMenu(); } e.preventDefault(); return; }
      if (e.key === 'ArrowUp') { if (mentionItems.length) { mentionSel = (mentionSel - 1 + mentionItems.length) % mentionItems.length; renderMentionMenu(); } e.preventDefault(); return; }
      if ((e.key === 'Enter' || e.key === 'Tab') && mentionSel >= 0) { e.preventDefault(); acceptMention(mentionItems[mentionSel]); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); chSend(chInput.value); }
  });
  document.getElementById('ch-composer').addEventListener('submit', (e) => { e.preventDefault(); chSend(chInput.value); });

  /* ---------- "💬 Just ask" — read-only chat toggle ---------- */
  const chAskToggle = document.getElementById('ch-ask-toggle');
  const CH_PH_DO_HINT = 'Tell the team what to do… (or start with @btw to just ask)';
  const CH_PH_DO_PLAIN = 'Tell the team what to do…';
  const CH_PH_ASK = 'Ask the team anything — nothing gets built…';
  // A typed @btw marker previews the ask look too, so the two ways to ask feel like one thing.
  // When the feature is disabled, the marker is inert — treated as ordinary do-work text.
  function chMarkerAsk() { return askFeatureEnabled && ASK_MARKER_RE.test(chInput.value.trim()); }
  function chAskActive() { return askFeatureEnabled && (chAskMode || chMarkerAsk()); }
  function syncAskLook() {
    if (chData && chData.terminal) return;            // terminal composer keeps its own placeholder
    const on = chAskActive();
    document.getElementById('ch-composer').classList.toggle('asking', on);
    chInput.placeholder = on ? CH_PH_ASK : (askFeatureEnabled ? CH_PH_DO_HINT : CH_PH_DO_PLAIN);
    const bar = document.getElementById('ch-chatmode-bar'); if (bar) bar.classList.toggle('hidden', !chAskMode);
    const s = document.getElementById('ch-send'); if (s) { const lbl = s.querySelector('.chs-label') || s; lbl.textContent = on ? 'Ask' : 'Send'; }
  }
  // Show/hide the composer toggle + placeholder hint based on the office config flag.
  function applyAskFeature() {
    if (chAskToggle) chAskToggle.classList.toggle('hidden', !askFeatureEnabled);
    if (!askFeatureEnabled && chAskMode) setAskMode(false); else syncAskLook();
    const sw = document.getElementById('askmode-switch');
    if (sw) { sw.classList.toggle('on', askFeatureEnabled); sw.setAttribute('aria-checked', askFeatureEnabled ? 'true' : 'false'); }
  }
  function setAskMode(on) {
    chAskMode = !!on;
    chAskToggle.classList.toggle('on', chAskMode);
    chAskToggle.setAttribute('aria-checked', chAskMode ? 'true' : 'false');
    if (chSid) saveChatMode(chSid, chAskMode);
    syncAskLook();
  }
  chAskToggle.addEventListener('click', () => setAskMode(!chAskMode));
  chAskToggle.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setAskMode(!chAskMode); } });
  // Keyboard shortcut: ⌘/ (Ctrl+/) toggles Chat mode for the open channel. Non-conflicting
  // (Enter=send, ⌘N=new task, Esc=close all use other keys). Only fires while a channel is
  // open and the ask feature is on; updates the button state live via setAskMode.
  {
    const isMac = /Mac|iP(hone|ad|od)/.test(navigator.platform || navigator.userAgent || '');
    const kbd = document.getElementById('ch-ask-kbd');
    if (kbd) kbd.textContent = isMac ? '⌘/' : 'Ctrl /';
    document.addEventListener('keydown', (e) => {
      if (e.key !== '/' || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      const inChannel = chSid && document.body.classList.contains('in-channel')
        && chAskToggle && !chAskToggle.classList.contains('hidden');
      if (!inChannel) return;
      e.preventDefault();
      setAskMode(!chAskMode);
    });
  }
  chInput.addEventListener('input', syncAskLook);
  const chChatModeOff = document.getElementById('ch-chatmode-off'); if (chChatModeOff) chChatModeOff.addEventListener('click', () => setAskMode(false));
  document.getElementById('ch-back').onclick = () => chWorkspace.classList.remove('show-main');
  // Office ⟷ Channel view toggle — replaces the ✕ and the old "Channels" button. A direct
  // toggle click to Channel opens the #office channel; a desk click opens that desk's channel.
  function setView(view, sid) {
    if (view === 'channel') openWorkspace(sid || null); // never fall back to the hidden Founder channel
    else closeChannel();
  }
  function syncViewToggle() {
    const inChannel = !channelOverlay.classList.contains('hidden');
    // The rail's "The floor" row IS the office half of this toggle — it lights up
    // whenever the channel workspace is closed.
    document.querySelectorAll('.view-toggle .vt-btn').forEach((b) => b.classList.toggle('active', (b.dataset.view === 'channel') === inChannel));
    if (typeof renderShellHead === 'function') renderShellHead();
  }
  document.querySelectorAll('.view-toggle .vt-btn').forEach((b) => { b.onclick = () => setView(b.dataset.view); });
  syncViewToggle();
  // "Close" = delete this channel and its history (founder's meaning). Office/Founder feeds
  // have no task to delete, so there it just closes the overlay.
  document.getElementById('ch-close').onclick = () => {
    const c = cubById.get(chSid);
    if (!c || !c.taskId || chView === 'office' || chSid === FOUNDER_CABIN) { closeChannel(); return; }
    const nm = document.getElementById('ch-name').textContent || 'this channel';
    askConfirm({
      title: 'Delete this channel?', body: 'Delete “' + nm + '” and its whole history? This can’t be undone.',
      confirmLabel: '🗑 Delete', danger: true,
      onConfirm: () => api('/api/task/close', { id: c.taskId, mode: 'delete' })
        // Land on Activity after closing — NOT the hidden Founder command channel.
        // closeChannel() already routes to Activity (showView('floor')→activity); the old
        // selectChannel(FOUNDER_CABIN) here overrode that and dumped the founder on #founder.
        .then(() => { closeChannel(); refreshArchive(); tick(); }).catch(() => {}),
    });
  };
  document.getElementById('ch-rename').onclick = () => startRenameChannel();
  // Topbar rename: the visible ✎ next to the channel name, and clicking the title itself
  // while a channel is open. Both open the roomy inline editor via startRenameChannel().
  { const tbRen = document.getElementById('tb-rename'); if (tbRen) tbRen.onclick = () => startRenameChannel(); }
  { const tbTitle = document.getElementById('tb-title'); if (tbTitle) tbTitle.addEventListener('click', () => {
      if (curView === 'channel' && chSid && chSid !== FOUNDER_CABIN && chView !== 'office') startRenameChannel();
    }); }
  channelOverlay.addEventListener('click', (e) => { if (e.target === channelOverlay) closeChannel(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || channelOverlay.classList.contains('hidden')) return;
    if (!artifactOverlay.classList.contains('hidden')) return;   // fullscreen modal owns Esc first
    if (!chPreview.classList.contains('hidden')) { closePreview(); return; } // Esc closes the pane before the channel
    closeChannel();
  });

  /* ---------- confirm dialog (destructive actions) ---------- */
  const confirmOverlay = document.getElementById('confirm-overlay');
  function askConfirm({ title, body, confirmLabel, danger, onConfirm }) {
    document.getElementById('confirm-title').textContent = title || 'Are you sure?';
    document.getElementById('confirm-body').textContent = body || '';
    const ok = document.getElementById('confirm-ok');
    ok.textContent = confirmLabel || 'Confirm'; ok.classList.toggle('danger', !!danger);
    confirmOverlay.classList.remove('hidden');
    const close = () => { confirmOverlay.classList.add('hidden'); ok.onclick = null; };
    ok.onclick = () => { close(); try { onConfirm && onConfirm(); } catch (e) { /* */ } };
    document.getElementById('confirm-cancel').onclick = close;
    confirmOverlay.onclick = (e) => { if (e.target === confirmOverlay) close(); };
  }
  // Dismiss now ENDS the session (kills its process + removes the desk) — always confirmed.
  function confirmKill(sessionId, name, busy) {
    askConfirm({
      title: 'End this session?',
      body: '“' + name + '” will be stopped — its process is killed and the channel is removed from the office. ' +
        (busy ? 'It’s working right now, so that work stops. ' : '') + 'This can’t be undone.',
      confirmLabel: '⏹ End session', danger: true,
      onConfirm: () => api('/api/session/dismiss', { sessionId, kill: true }).then(() => tick()).catch(() => tick()),
    });
  }

  /* ---------- desk identity + founder name (ASK 4) ---------- */
  let deskInfo = null;
  function applyFounderName(name) {
    // Branding is fixed — never render a personal name.
    const title = document.getElementById('office-title');
    const ws = document.querySelector('.ws-name');
    if (title) title.innerHTML = 'ANTRIA<span class="wm-dot">.ai</span>';
    if (ws) ws.textContent = 'Antria';
    // The rail footer carries who runs the place — initials, name, and the day.
    const who = String(name || '').trim();
    const meName = document.getElementById('sb-me-name');
    const meMark = document.getElementById('sb-me');
    if (meName) meName.textContent = who || 'Founder';
    if (meMark) meMark.textContent = (who ? who.split(/\s+/).slice(0, 2).map((w) => w[0]).join('') : 'FO').toUpperCase().slice(0, 2);
  }
  function saveFounderName(name, silent) {
    const t = String(name || '').trim().slice(0, 60);
    applyFounderName(t);
    try { if (t) localStorage.setItem('founderName', t); } catch (e) { /* */ }
    api('/api/desk', { founderName: t }).then((r) => { if (r && r.desk) deskInfo = r.desk; }).catch(() => {});
  }
  function promptFounderName() {
    const ov = document.getElementById('name-overlay');
    const input = document.getElementById('name-input');
    if (!ov || !input) return;
    input.value = (deskInfo && deskInfo.founderName) || '';
    ov.classList.remove('hidden');
    setTimeout(() => { try { input.focus(); input.select(); } catch (e) { /* */ } }, 40);
    const close = () => { ov.classList.add('hidden'); };
    const save = () => { const v = input.value.trim(); if (v) saveFounderName(v); close(); };
    document.getElementById('name-save').onclick = save;
    document.getElementById('name-skip').onclick = close;
    input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } if (e.key === 'Escape') close(); };
    ov.onclick = (e) => { if (e.target === ov) close(); };
  }
  function initDesk() {
    fetch('/api/desk', { cache: 'no-store' }).then((r) => r.json()).then((r) => {
      deskInfo = (r && r.desk) || {};
      let name = deskInfo.founderName || '';
      let local = ''; try { local = localStorage.getItem('founderName') || ''; } catch (e) { /* */ }
      if (name) { try { localStorage.setItem('founderName', name); } catch (e) { /* */ } }
      else if (local) { name = local; saveFounderName(local, true); } // client remembered, server lost it → resync
      applyFounderName(name);
      if (!name) setTimeout(promptFounderName, 700); // soft, skippable — not a signup wall
    }).catch(() => {});
    // Click the office title anytime to set / change who runs the show.
    const title = document.getElementById('office-title');
    if (title) { title.style.cursor = 'pointer'; title.title = 'Click to set your name'; title.onclick = promptFounderName; }
  }

  // Never surface prompt plumbing (a leaked system prompt / wrapper) as founder-facing
  // hover copy — return a clean line or '' so the caller can fall back to the role.
  function cleanTipDetail(s) {
    s = String(s || '').trim();
    if (!s) return '';
    if (/^you (are|run)\b/i.test(s) || /founder'?s office/i.test(s.slice(0, 80))
      || /^a (new )?(message|task)\b/i.test(s) || /HOW YOU (WORK|REPORT)/i.test(s)
      || /caveman|non-technical founder|plain english/i.test(s.slice(0, 120))) return '';
    return s;
  }
  function showMemberTip(p, e) {
    tipNode = 'member';
    const stateLabel = p.state === 'active' ? 'Working now' : p.state === 'done' ? 'Finished' : 'Idle';
    tooltip.innerHTML = '';
    const head = el('div', 'tt-head');
    const meta = el('div');
    const nm = el('div', 'tt-name'); nm.textContent = p.name + (p.isLead ? '  ★' : ''); meta.appendChild(nm);
    meta.appendChild(el('div', 'tt-role', (p.icon ? p.icon + ' ' : '') + p.role + (p.ambient ? '' : ' · ' + stateLabel)));
    head.appendChild(meta); tooltip.appendChild(head);
    // Ambient people are a light flavor card (name + what they're doing) — no "last did".
    if (!p.ambient) {
      const detail = cleanTipDetail(p.detail || p.task);
      tooltip.appendChild(el('div', 'tt-label', p.state === 'active' ? 'Working on' : 'Last did'));
      tooltip.appendChild(el('div', 'tt-task', detail || (p.isLead ? 'Leading the team' : p.role)));
    }
    tooltip.classList.remove('hidden');
    requestAnimationFrame(() => tooltip.classList.add('show'));
    moveTip(e);
  }

  /* ---------- first-run setup wizard ---------- */
  const wizardOverlay = document.getElementById('wizard-overlay');
  let wzModel = defaultModelId();
  // Paint the overlay as first-run welcome OR as an on-demand Settings panel, then reveal it.
  function showWizard(firstRun) {
    const title = document.getElementById('wizard-title');
    const sub = document.querySelector('#wizard-overlay .wizard-sub');
    const done = document.getElementById('wz-done');
    if (firstRun) {
      if (title) title.textContent = 'Welcome to Antria';
      if (sub) sub.textContent = 'Set it up once. Your team handles all the technical bits for you — no terminals, no configs.';
      if (done) done.textContent = 'Open my office ▶';
    } else {
      if (title) title.textContent = 'Settings';
      if (sub) sub.textContent = 'Adjust where your team works, how smart they are, and how they reply.';
      if (done) done.textContent = 'Save';
    }
    wizardOverlay.classList.remove('hidden');
  }
  function closeSettings() { wizardOverlay.classList.add('hidden'); }
  function maybeShowWizard() {
    fetch('/api/config', { cache: 'no-store' }).then((r) => r.json()).then((r) => {
      if (r && r.firstRun) {
        const d = document.getElementById('wz-dir'); d.value = r.defaultDir || ''; d.placeholder = '/path/to/your/folder';
        showWizard(true);
      }
    }).catch(() => {});
  }
  // On-demand: prefill from saved config, reflect current model + ask-mode, open as Settings.
  function openSettings() {
    fetch('/api/config', { cache: 'no-store' }).then((r) => r.json()).then((r) => {
      const cfg = (r && r.config) || {};
      const d = document.getElementById('wz-dir');
      d.value = cfg.defaultDir || '';
      d.placeholder = (r && r.defaultDir) || '/path/to/your/folder';
      const cur = tierToId(cfg.models && cfg.models.worker) || wzModel || defaultModelId();
      wzModel = cur;
      document.getElementById('wz-brain').querySelectorAll('.seg-btn').forEach((x) => x.classList.toggle('active', x.dataset.m === cur));
      applyAskFeature();          // reflect the live ask-mode switch state
      showWizard(false);
    }).catch(() => showWizard(false));
  }
  document.getElementById('wz-brain').querySelectorAll('.seg-btn').forEach((b) => { b.onclick = () => { wzModel = b.dataset.m; b.parentElement.querySelectorAll('.seg-btn').forEach((x) => x.classList.toggle('active', x === b)); }; });
  document.getElementById('wz-browse').onclick = () => openFolderPicker(document.getElementById('wz-dir'));
  document.getElementById('wz-done').onclick = () => {
    const el = document.getElementById('wz-dir'); const dir = el.value.trim() || el.placeholder;
    api('/api/config', { setupDone: true, models: { worker: wzModel }, defaultDir: dir || undefined })
      .then(() => { wizardOverlay.classList.add('hidden'); if (dir) dirInput.placeholder = dir; })
      .catch(() => wizardOverlay.classList.add('hidden'));
  };
  // Settings live in ONE place now: the nav "Settings" page. Its "Setup & preferences"
  // button (below the theme picker) opens the setup wizard. The old bottom-left gear
  // entry was removed, so the founder identity footer is display-only.
  // Settings now live INLINE on the Settings page (theme + Folder + Default model).
  // The old "Open setup & preferences" button and its modal indirection were removed.
  { const c = document.getElementById('wz-close'); if (c) c.onclick = closeSettings; }
  wizardOverlay.addEventListener('click', (e) => { if (e.target === wizardOverlay) closeSettings(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !wizardOverlay.classList.contains('hidden')) closeSettings(); });

  /* ---------- office radio (YouTube live · audio only) ---------- */
  {
    const YT_ID = 'tRsQsTMvPNg';
    const rBtn = document.getElementById('radio-toggle');
    const rWrap = document.getElementById('radio');
    const rEmbed = document.getElementById('radio-embed');
    const rLabel = document.getElementById('radio-label');
    let rOn = false, connecting = false, failT = null;
    function paint(on) {
      rWrap.classList.toggle('playing', on);
      rBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      rLabel.textContent = on ? 'ON AIR' : 'RADIO';
      rBtn.title = on ? 'Office radio — playing (click to stop)' : 'Office radio — YouTube live, audio only';
    }
    function stopRadio() {
      connecting = false; clearTimeout(failT);
      rEmbed.innerHTML = ''; rOn = false;
      rWrap.classList.remove('tuning', 'failed'); paint(false);
    }
    function startRadio() {
      connecting = true; rOn = true;
      rWrap.classList.add('playing', 'tuning'); rWrap.classList.remove('failed');
      rBtn.setAttribute('aria-pressed', 'true'); rLabel.textContent = 'TUNING…';
      // Mount the iframe on the user gesture so it can autoplay with sound.
      rEmbed.innerHTML = '<iframe id="radio-if" src="https://www.youtube.com/embed/' + YT_ID + '?autoplay=1&controls=0&playsinline=1&modestbranding=1" title="Office radio" allow="autoplay" referrerpolicy="strict-origin-when-cross-origin"></iframe>';
      const ifr = document.getElementById('radio-if');
      const ready = () => { if (!connecting) return; connecting = false; clearTimeout(failT); rWrap.classList.remove('tuning'); paint(true); };
      if (ifr) ifr.addEventListener('load', ready);
      // Never hang: if the stream frame hasn't loaded in ~5s, reset and say so briefly.
      failT = setTimeout(() => {
        if (!connecting) return;
        connecting = false; rEmbed.innerHTML = ''; rOn = false;
        rWrap.classList.remove('tuning', 'playing'); rWrap.classList.add('failed');
        rBtn.setAttribute('aria-pressed', 'false'); rLabel.textContent = 'NO RADIO';
        setTimeout(() => { if (!rOn) { rWrap.classList.remove('failed'); rLabel.textContent = 'RADIO'; } }, 2600);
      }, 5000);
    }
    if (rBtn) rBtn.onclick = () => {
      if (connecting) { stopRadio(); return; }   // a click while tuning cancels — the bar never sticks
      if (rOn) stopRadio(); else startRadio();
    };
  }

  /* ---------- boot ---------- */
  { const ea = document.querySelector('.empty-art'); if (ea) ea.innerHTML = creatureSVG(); }
  { const wh = document.querySelector('.wizard-hero'); if (wh) wh.innerHTML = creatureSVG(); }
  { const lg = document.querySelector('.logo'); if (lg) lg.innerHTML = creatureSVG(); }
  // --- Login gate comes FIRST ---------------------------------------------------------
  // Before a brand-new founder ever sees office setup, make sure they're signed in to
  // Claude. Ask the server for the real, forced auth status: if it comes back an explicit
  // "signed out", raise the sign-in wall and hold back the setup wizard until they're in
  // (the wall's own login/recheck flow calls maybeShowWizard once sign-in succeeds).
  // Unknown state (claude CLI missing / transient error) is NEVER treated as signed-out —
  // we fall straight through to setup so a broken check can't strand the founder. An
  // already-onboarded, already-signed-in user just lands in the app (wizard no-ops).
  // --- First-run AUTHORIZE / CONSENT gate --------------------------------------
  // When this computer is already signed in to Claude, require ONE explicit
  // "Authorize" click before the office runs on that account. Idempotent: the
  // server records consent per-email, so this only shows until authorized.
  const consentWall = document.getElementById('consent-wall');
  let consentSwitchPollT = null;
  function showConsentWall(email, plan) {
    if (!consentWall) return;
    const idEl = document.getElementById('consent-wall-id');
    if (idEl) idEl.textContent = (email || 'this account') + (plan ? '  ·  ' + plan + ' plan' : '');
    consentWall.classList.remove('hidden');
  }
  function hideConsentWall() { if (consentWall) consentWall.classList.add('hidden'); }
  // Resolves true if the consent card was shown (boot should NOT continue to the
  // wizard), false if consent isn't needed (proceed normally).
  function maybeShowConsent() {
    return fetch('/api/claude/consent', { cache: 'no-store' }).then((r) => r.json()).then((c) => {
      if (c && c.needed === true) { showConsentWall(c.email, c.plan); return true; }
      return false;                              // not needed / unknown → proceed
    }).catch(() => false);                        // probe failed → never strand the founder
  }
  {
    const authBtn = document.getElementById('consent-authorize-btn');
    const switchBtn = document.getElementById('consent-switch-btn');
    if (authBtn) authBtn.onclick = () => {
      authBtn.disabled = true; authBtn.textContent = 'Connecting…';
      api('/api/claude/authorize', {}).then(() => {
        hideConsentWall(); authBtn.disabled = false; authBtn.textContent = 'Authorize & connect this account';
        maybeShowWizard();
      }).catch(() => { authBtn.disabled = false; authBtn.textContent = 'Authorize & connect this account'; });
    };
    // Reveal the copyable/clickable fallback link for the switch-account browser login.
    function showSwitchFallbackLink(u) {
      if (!u) return;
      const a = document.getElementById('consent-switch-link'); if (a) a.href = u;
      const fb = document.getElementById('consent-switch-fallback'); if (fb) fb.classList.remove('hidden');
    }
    { const a = document.getElementById('consent-switch-link'); if (a) a.onclick = (e) => {
        e.preventDefault(); const u = a.href; if (!u || u.endsWith('#')) return;
        api('/api/open-url', { url: u }).catch(() => { try { window.open(u, '_blank'); } catch { /* */ } });
      };
    }
    { const cp = document.getElementById('consent-switch-copy'); if (cp) cp.onclick = () => {
        const a = document.getElementById('consent-switch-link'); const u = a && a.href; if (!u || u.endsWith('#')) return;
        const done = () => infoToast('✓', 'Copied', 'Link copied — paste it into your browser.');
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(u).then(done).catch(done);
        else { try { const t = document.createElement('textarea'); t.value = u; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); done(); } catch { /* */ } }
      };
    }
    let switchLinkPollT = null;
    function pollSwitchLoginLink() {
      if (switchLinkPollT) return;
      let tries = 0;
      switchLinkPollT = setInterval(() => {
        tries++;
        fetch('/api/claude/login/status', { cache: 'no-store' }).then((r) => r.json()).then((s) => {
          if (s && s.loginUrl) { showSwitchFallbackLink(s.loginUrl); clearInterval(switchLinkPollT); switchLinkPollT = null; }
          else if (tries >= 60) { clearInterval(switchLinkPollT); switchLinkPollT = null; }
        }).catch(() => {});
      }, 1000);
    }
    if (switchBtn) switchBtn.onclick = () => {
      switchBtn.disabled = true; switchBtn.textContent = 'Opening login in your browser…';
      const hint = document.getElementById('consent-wall-hint');
      api('/api/claude/switch', {}).then((r) => {
        if (r && r.ok) {
          if (hint) hint.textContent = 'Pick your account in the browser tab that opened. This updates on its own.';
          if (r.loginUrl) showSwitchFallbackLink(r.loginUrl); else pollSwitchLoginLink();
          if (consentSwitchPollT) clearInterval(consentSwitchPollT);
          let n = 0;
          consentSwitchPollT = setInterval(() => {
            n++;
            fetch('/api/claude/consent', { cache: 'no-store' }).then((x) => x.json()).then((c) => {
              // Re-show the card with whatever identity is now signed in.
              if (c && c.loggedIn === true) { showConsentWall(c.email, c.plan); switchBtn.disabled = false; switchBtn.textContent = 'Use a different account'; }
            }).catch(() => {});
            if (n > 120) { clearInterval(consentSwitchPollT); consentSwitchPollT = null; switchBtn.disabled = false; switchBtn.textContent = 'Use a different account'; } // ~6 min
          }, 3000);
        } else { switchBtn.disabled = false; switchBtn.textContent = 'Use a different account'; }
      }).catch(() => { switchBtn.disabled = false; switchBtn.textContent = 'Use a different account'; });
    };
  }
  function bootLoginGate() {
    if (authPreview) return;                    // ?loginwall=1 preview already shows the wall
    // /api/claude/auth forces a FRESH CLI status check. ONE-STEP (founder): if Claude Code is
    // already signed in, use that session directly and land in the app — NO separate "authorize"
    // screen. Only a genuine signed-out state raises the one-click login wall (which re-prompts
    // every time the account lapses). The authorize/consent + switch-account machinery stays wired
    // (endpoints + handlers intact) for any explicit account-switch surface — it's just no longer
    // a forced second step at boot. consentStatus() is the sole reader of authorizedEmail.
    fetch('/api/claude/auth', { cache: 'no-store' }).then((r) => r.json()).then((a) => {
      if (a && a.loggedIn === false) { showAuthWall(a.email, false); return; }  // signed out → one-click login wall
      maybeShowWizard();                         // signed in (or unknown) → straight through, no authorize screen
    }).catch(() => { maybeShowWizard(); });      // network hiccup → don't block the founder
  }
  /* ==========================================================================
     ENGINE CHOOSER + SETUP + SWITCH (WP-19 / WP-21). Ordering: Welcome → SCREEN-1
     (choose) → SCREEN-2 (setup/sign-in) → consent gate → office. The chooser shows
     only when GET /api/engine returns chosen:false; existing engine=claude installs
     skip it silently. All copy is verbatim from DUAL-ENGINE-PLAN Part B.
     ========================================================================== */
  var ENGINE_META = {
    claude: { engine: 'Claude', account: 'Claude', plan: 'Claude Pro or Max', getUrl: 'https://claude.ai' }, // purity-allow: the chooser is the ONE engine-selection surface; it must name both engines + their plan pages
    codex:  { engine: 'OpenAI', account: 'ChatGPT', plan: 'ChatGPT Plus or Pro', getUrl: 'https://chatgpt.com' },
  };
  function emeta(n) { return ENGINE_META[n] || ENGINE_META.claude; }
  var engineChooser = document.getElementById('engine-chooser');
  var engineSetupEl = document.getElementById('engine-setup');
  var setupPollT = null, loginPollT = null, setupStartedAt = 0;
  function stopSetupPolls() { if (setupPollT) { clearInterval(setupPollT); setupPollT = null; } if (loginPollT) { clearInterval(loginPollT); loginPollT = null; } }
  function hideEngineGate() { stopSetupPolls(); if (engineChooser) engineChooser.classList.add('hidden'); if (engineSetupEl) engineSetupEl.classList.add('hidden'); }

  // ---- SCREEN-1 / 1B ----
  function showEngineChooser() {
    if (!engineChooser) { bootLoginGate(); return; }
    document.getElementById('engine-screen-1').classList.remove('hidden');
    document.getElementById('engine-screen-1b').classList.add('hidden');
    engineChooser.classList.remove('hidden');
  }
  function wireEngineChooser() {
    if (!engineChooser || engineChooser.__wired) return; engineChooser.__wired = true;
    engineChooser.querySelectorAll('[data-choose]').forEach(function (b) {
      b.onclick = function () { chooseEngine(b.getAttribute('data-choose'), b); };
    });
    var neither = document.getElementById('engine-neither-link');
    if (neither) neither.onclick = function () { document.getElementById('engine-screen-1').classList.add('hidden'); document.getElementById('engine-screen-1b').classList.remove('hidden'); };
    var back = document.getElementById('engine-1b-back');
    if (back) back.onclick = function () { showEngineChooser(); };
    var quit = document.getElementById('engine-1b-quit');
    if (quit) quit.onclick = function () { window.close(); /* next launch returns to SCREEN-1 */ };
    engineChooser.querySelectorAll('[data-plan]').forEach(function (b) {
      b.onclick = function () { window.open(b.getAttribute('data-plan'), '_blank', 'noopener'); };
    });
  }
  function chooseEngine(name, btn) {
    if (btn) { btn.disabled = true; }
    fetch('/api/engine/choose', { method: 'POST', headers: { 'content-type': 'application/json', 'x-fleetview': '1' }, body: JSON.stringify({ engine: name }) })
      .then(function (r) { return r.json().then(function (j) { return { status: r.status, j: j }; }); })
      .then(function (res) {
        if (btn) btn.disabled = false;
        if (res.status === 409) { alert(res.j && res.j.message ? res.j.message : 'Finish or stop your running tasks first, then switch.'); return; }
        if (!res.j || res.j.ok !== true) { setupState('err-install', name); engineChooser.classList.add('hidden'); engineSetupEl.classList.remove('hidden'); return; }
        engineChooser.classList.add('hidden');
        engineSetupEl.classList.remove('hidden');
        // A first choice that differs from the running engine (e.g. picking OpenAI on a
        // Claude-default fresh boot) requires a full app restart so the Electron wrapper
        // reboots onto — and installs the CLI for — the chosen engine before SCREEN-2
        // polls install-status. Same handoff as the Settings switch (SCREEN-4).
        if (res.j.restartRequired) { setupState('restart', name, { restartRequired: true }); return; }
        showEngineSetup(name, { restartRequired: false });
      })
      .catch(function () { if (btn) btn.disabled = false; showEngineSetup(name, { netErr: true }); });
  }

  // ---- SCREEN-2 renderer ----
  function setSetup(icon, title, sub, actions, hint) {
    if (icon != null) document.getElementById('engine-setup-icon').textContent = icon;
    document.getElementById('engine-setup-title').textContent = title || '';
    document.getElementById('engine-setup-sub').textContent = sub || '';
    document.getElementById('engine-setup-hint').textContent = hint || '';
    var wrap = document.getElementById('engine-setup-actions'); wrap.innerHTML = '';
    (actions || []).forEach(function (a) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = a.kind === 'link' ? 'engine-link' : ('engine-card-btn' + (a.kind === 'ghost' ? ' ghost' : ''));
      b.textContent = a.label; b.onclick = a.onClick;
      wrap.appendChild(b);
    });
  }
  // Named SCREEN-2 states (copy verbatim). `ctx` carries {name, restartRequired}.
  function setupState(state, name, ctx) {
    ctx = ctx || {}; var m = emeta(name);
    if (state === 'checking') setSetup('⏳', 'Checking your computer…', 'Seeing if ' + m.engine + ' is already set up here.', [], '');
    else if (state === 'installing') setSetup('⏳', 'Setting up ' + m.engine + '…', 'Installing what your office needs. This is automatic — nothing for you to do yet.', [], '');
    else if (state === 'signin') setSetup('🔑', 'Almost there — sign in to ' + m.account, 'Your browser will open. Sign in with the ' + m.account + ' account you pay for, approve the connection, then come back here.',
      [{ label: 'Open sign-in', onClick: function () { startEngineLogin(name); } }, { label: 'Choose a different engine', kind: 'ghost', onClick: function () { hideEngineGate(); showEngineChooser(); } }], '');
    else if (state === 'signin-wait') setSetup('🔑', 'Almost there — sign in to ' + m.account, 'Waiting for you to finish signing in… we\'ll notice automatically.',
      [{ label: 'Sign-in page didn\'t open? Try again', kind: 'link', onClick: function () { startEngineLogin(name); } }, { label: 'Choose a different engine', kind: 'ghost', onClick: function () { hideEngineGate(); showEngineChooser(); } }], '');
    else if (state === 'ready') setSetup('✅', 'You\'re all set', 'Your office is powered by ' + m.engine + '. Let\'s get to work.',
      [{ label: 'Enter your office', onClick: function () { enterOfficeAfterSetup(name, ctx); } }], '');
    else if (state === 'err-net') setSetup('📡', 'No internet connection', 'We need the internet to finish setting up. Check your Wi-Fi and try again.',
      [{ label: 'Try again', onClick: function () { showEngineSetup(name, ctx); } }], '');
    else if (state === 'err-install') setSetup('⚠️', 'Setup hit a snag', 'We couldn\'t finish installing ' + m.engine + '. This usually fixes itself — try once more.',
      [{ label: 'Try again', onClick: function () { showEngineSetup(name, ctx); } }, { label: 'Choose a different engine', kind: 'ghost', onClick: function () { hideEngineGate(); showEngineChooser(); } }], '');
    else if (state === 'err-login') setSetup('⚠️', 'Sign-in didn\'t finish', 'Either the sign-in was cancelled or that account doesn\'t have a paid ' + m.plan + ' plan. Make sure you\'re using the account you pay for, then try again.',
      [{ label: 'Try signing in again', onClick: function () { startEngineLogin(name); } }, { label: 'Choose a different engine', kind: 'ghost', onClick: function () { hideEngineGate(); showEngineChooser(); } }, { label: 'I need a plan', kind: 'link', onClick: function () { hideEngineGate(); showEngineChooser(); document.getElementById('engine-screen-1').classList.add('hidden'); document.getElementById('engine-screen-1b').classList.remove('hidden'); } }], '');
    else if (state === 'err-timeout') setSetup('⏱', 'That took longer than expected. Want to try again?', '', [{ label: 'Try again', onClick: function () { showEngineSetup(name, ctx); } }], '');
    else if (state === 'restart') setSetup('🔄', 'Restart to finish', 'One click and your office reopens on ' + m.engine + ' — about two seconds.',
      [{ label: 'Restart now', onClick: function () { doOneClickRestart(name, ctx); } },
       { label: 'I\'ll do it later', kind: 'ghost', onClick: function () { hideEngineGate(); } }], '');
    else if (state === 'restart-busy') setSetup('🔄', 'Restart to finish', 'A task is still running — let it finish or stop it, then restart onto ' + m.engine + '.',
      [{ label: 'Restart now', onClick: function () { doOneClickRestart(name, ctx); } },
       { label: 'I\'ll do it later', kind: 'ghost', onClick: function () { hideEngineGate(); } }], '');
    else if (state === 'restarting') setSetup('🔄', 'Reopening your office…', 'One moment — your office is coming back up on ' + m.engine + '.', [], '');
    else if (state === 'restart-slow') setSetup('⏳', 'Taking longer than usual', 'Your office is still coming back. If nothing happens, reload the page.',
      [{ label: 'Reload the page', onClick: function () { location.reload(); } }], '');
  }
  // One-click restart for the "Restart to finish" screen (after an engine switch).
  // Electron desktop → server replies {mode:'electron'} and we call the wrapper hook
  // window.nimishOffice.relaunchApp(); bare-node dev → server respawns itself and we
  // poll /api/health until a NEW pid answers, then reload. Running task ⇒ 409 → busy copy.
  function doOneClickRestart(name, ctx) {
    setupState('restarting', name, ctx);
    var bridge = window.nimishOffice || {};
    var isElectron = (typeof bridge.relaunchApp === 'function') || /Electron/.test(navigator.userAgent) || !!window.nimishOffice;
    fetch('/api/health', { cache: 'no-store' }).then(function (r) { return r.json(); }).catch(function () { return null; }).then(function (h) {
      var oldPid = h && h.pid;
      var headers = { 'content-type': 'application/json', 'x-fleetview': '1' };
      if (isElectron) headers['x-fo-electron'] = '1';
      fetch('/api/app/restart', { method: 'POST', headers: headers, body: '{}' })
        .then(function (r) { return r.json().then(function (j) { return { status: r.status, j: j }; }); })
        .then(function (res) {
          if (res.status === 409) { setupState('restart-busy', name, ctx); return; }
          var mode = res.j && res.j.mode;
          if (mode === 'electron') {
            if (typeof bridge.relaunchApp === 'function') { try { bridge.relaunchApp(); } catch (e) { /* */ } }
            // Older desktop build without the hook → degrade to the manual ask.
            setTimeout(function () { setupState('restart-slow', name, ctx); }, 8000);
            return;
          }
          pollServerBack(oldPid, name, ctx); // mode:'server' (bare-node dev)
        })
        .catch(function () { setupState('restart-slow', name, ctx); });
    });
  }
  function pollServerBack(oldPid, name, ctx) {
    var startedAt = Date.now();
    var t = setInterval(function () {
      if (Date.now() - startedAt > 12000) { clearInterval(t); setupState('restart-slow', name, ctx); return; }
      fetch('/api/health', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (h) {
        if (h && h.ok && (!oldPid || h.pid !== oldPid)) { clearInterval(t); location.reload(); }
      }).catch(function () { /* down during hand-off — keep polling */ });
    }, 600);
  }
  function showEngineSetup(name, ctx) {
    ctx = ctx || {}; stopSetupPolls(); setupStartedAt = Date.now();
    engineSetupEl.classList.remove('hidden');
    if (ctx.netErr) { setupState('err-net', name, ctx); return; }
    setupState('checking', name, ctx);
    pollInstall(name, ctx);
    setupPollT = setInterval(function () { pollInstall(name, ctx); }, 2500);
  }
  function pollInstall(name, ctx) {
    if (Date.now() - setupStartedAt > 5 * 60 * 1000) { stopSetupPolls(); setupState('err-timeout', name, ctx); return; }
    fetch('/api/engine/install-status?engine=' + encodeURIComponent(name), { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (s) {
        if (!s) return;
        if (s.status === 'ready') { stopSetupPolls(); setupState('ready', name, ctx); }
        else if (s.status === 'needs-install') { setupState('err-install', name, ctx); stopSetupPolls(); }
        else if (s.status === 'needs-login') { stopSetupPolls(); setupState('signin', name, ctx); }
        else if (s.status === 'signing-in') { setupState('signin-wait', name, ctx); }
        else { setupState('checking', name, ctx); }
      })
      .catch(function () { stopSetupPolls(); setupState('err-net', name, ctx); });
  }
  function startEngineLogin(name) {
    setupState('signin-wait', name);
    fetch('/api/engine/login/start', { method: 'POST', headers: { 'content-type': 'application/json', 'x-fleetview': '1' }, body: JSON.stringify({ headless: false }) })
      .then(function (r) { return r.json(); }).catch(function () { return null; });
    stopSetupPolls(); setupStartedAt = Date.now();
    loginPollT = setInterval(function () {
      if (Date.now() - setupStartedAt > 5 * 60 * 1000) { stopSetupPolls(); setupState('err-timeout', name); return; }
      fetch('/api/engine/login/status', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (st) {
        if (st && st.authed) { stopSetupPolls(); setupState('ready', name); }
      }).catch(function () {});
    }, 2500);
  }
  function enterOfficeAfterSetup(name, ctx) {
    if (ctx && ctx.restartRequired) { setupState('restart', name, ctx); return; }
    // Persist "setup complete": clear pendingEngineSetup (and sync MCP for the now-active
    // engine) so STATE-2d "You're all set" NEVER re-shows on later reloads. Without this
    // the flag stuck true and the completion modal reappeared on every refresh.
    fetch('/api/engine/setup-complete', { method: 'POST', headers: { 'content-type': 'application/json', 'x-fleetview': '1' }, body: '{}' }).catch(function () { /* non-fatal; boot still proceeds */ });
    hideEngineGate();
    // Engine is now the active one (or already was, for claude) → run the normal
    // consent gate + setup wizard.
    bootLoginGate();
  }

  // ---- Boot gate: choose → setup → login/consent → office ----
  function bootEngineGate() {
    if (authPreview) { bootLoginGate(); return; }
    // Dev trigger to preview the chooser regardless of config: ?chooser=1
    if (/[?&]chooser=1/.test(location.search)) { wireEngineChooser(); showEngineChooser(); return; }
    fetch('/api/engine', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (e) {
      if (e && e.displayName) { window.ENGINE = e; applyEngineBoot(); updateEngineSettingsRow(); }
      if (e && e.chosen === false) { wireEngineChooser(); showEngineChooser(); return; }
      if (e && e.pendingSetup === true) { showEngineSetup(e.name, { switching: true }); return; } // SCREEN-2 for the new engine after a switch restart
      bootLoginGate();
    }).catch(function () { bootLoginGate(); }); // probe failed → never strand the founder
  }

  // ---- WP-21 switch (Settings → SCREEN-4) ----
  function updateEngineSettingsRow() {
    var m = emeta((window.ENGINE && window.ENGINE.name) || 'claude'); // purity-allow: default engine fallback in the engine-selection UI
    var val = document.getElementById('set-engine-val');
    if (val) val.textContent = 'Your office runs on ' + m.engine + '.';
    var sw = document.getElementById('set-engine-switch');
    var other = (window.ENGINE && window.ENGINE.name === 'codex') ? 'claude' : 'codex';
    if (sw) sw.textContent = 'Switch to ' + emeta(other).engine;
    // "Switch Claude account" row — Claude engine only; shows the signed-in identity.
    var acctRow = document.getElementById('set-acct-row');
    if (acctRow) {
      var isClaude = ((window.ENGINE && window.ENGINE.name) || 'claude') === 'claude'; // purity-allow: default engine fallback
      acctRow.style.display = isClaude ? '' : 'none';
      if (isClaude) {
        var av = document.getElementById('set-acct-val');
        fetch('/api/claude/auth', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (a) {
          if (av) av.textContent = (a && a.loggedIn === true && a.email)
            ? ('Signed in as ' + a.email + (a.plan ? ' · ' + a.plan + ' plan' : '') + '.')
            : 'Signed in to Claude.';
        }).catch(function () { /* leave default copy */ });
      }
    }
  }
  (function wireSwitch() {
    var sw = document.getElementById('set-engine-switch');
    var modal = document.getElementById('engine-switch-modal');
    if (!sw || !modal) return;
    var cur = function () { return (window.ENGINE && window.ENGINE.name) || 'claude'; }; // purity-allow: default engine fallback in the engine-selection UI
    var other = function () { return cur() === 'codex' ? 'claude' : 'codex'; };
    function closeModal() { modal.classList.add('hidden'); }
    sw.onclick = function () {
      var om = emeta(other());
      document.getElementById('engine-switch-body').textContent = 'Your team, files, and history all stay exactly as they are. Two things to know:';
      var pts = document.getElementById('engine-switch-points'); pts.innerHTML = '';
      [['You\'ll need a paid ' + om.plan + ' plan.'], ['You\'ll sign in to ' + om.account + ' — a quick browser step, about 2 minutes.']].forEach(function (t) { var li = document.createElement('li'); li.textContent = t[0]; pts.appendChild(li); });
      document.getElementById('engine-switch-note').textContent = 'Any task running right now will be stopped and can be restarted after the switch.';
      var err = document.getElementById('engine-switch-err'); err.classList.add('hidden'); err.textContent = '';
      document.getElementById('engine-switch-go').textContent = 'Switch and sign in';
      document.getElementById('engine-switch-keep').textContent = 'Keep ' + emeta(cur()).engine;
      modal.classList.remove('hidden');
    };
    document.getElementById('engine-switch-keep').onclick = closeModal;
    document.getElementById('engine-switch-close').onclick = closeModal;
    document.getElementById('engine-switch-go').onclick = function () {
      var go = document.getElementById('engine-switch-go'); go.disabled = true;
      fetch('/api/engine/choose', { method: 'POST', headers: { 'content-type': 'application/json', 'x-fleetview': '1' }, body: JSON.stringify({ engine: other() }) })
        .then(function (r) { return r.json().then(function (j) { return { status: r.status, j: j }; }); })
        .then(function (res) {
          go.disabled = false;
          var err = document.getElementById('engine-switch-err');
          if (res.status === 409) { err.textContent = (res.j && res.j.message) || 'Finish or stop your running tasks first, then switch.'; err.classList.remove('hidden'); return; }
          if (res.j && res.j.ok) { closeModal(); setupState('restart', other(), { restartRequired: true }); engineSetupEl.classList.remove('hidden'); }
          else { err.textContent = (res.j && res.j.message) || 'We couldn\'t start the switch. Nothing changed.'; err.classList.remove('hidden'); }
        })
        .catch(function () { go.disabled = false; var err = document.getElementById('engine-switch-err'); err.textContent = 'We couldn\'t start the switch. Nothing changed.'; err.classList.remove('hidden'); });
    };
  })();
  // On-demand "Switch Claude account": the ONLY entry to the account/authorize card now that it's
  // off the sign-in happy path. Opens the existing #consent-wall (showConsentWall) populated with
  // the current identity; its "Use a different account" button runs the already-wired switch flow
  // (/api/claude/switch + re-poll). Never auto-shows — founder-initiated only.
  (function wireAcctSwitch() {
    var btn = document.getElementById('set-acct-switch');
    if (!btn) return;
    btn.onclick = function () {
      fetch('/api/claude/auth', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (a) {
        showConsentWall((a && a.email) || null, (a && a.plan) || null);
      }).catch(function () { showConsentWall(null, null); });
    };
  })();

  bootEngineGate();
  /* ---------- ask-mode feature flag (Setup toggle + composer visibility) ---------- */
  function loadAskFeature() {
    fetch('/api/config', { cache: 'no-store' }).then((r) => r.json()).then((r) => {
      askFeatureEnabled = !(r && r.config && r.config.askModeEnabled === false);
      applyAskFeature();
    }).catch(() => { applyAskFeature(); });
  }
  {
    const sw = document.getElementById('askmode-switch');
    const flip = () => {
      const next = !askFeatureEnabled;
      askFeatureEnabled = next; applyAskFeature();               // optimistic
      api('/api/config', { askModeEnabled: next }).catch(() => { askFeatureEnabled = !next; applyAskFeature(); });
    };
    if (sw) {
      sw.addEventListener('click', flip);
      sw.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); } });
    }
  }
  loadAskFeature();

  /* ==========================================================================
     THE OFFICE SHELL — the rail, the working column's header, and the router.
     Every destination in the rail is a VIEW in .view-host, per the design:
     Team, Connectors, Scheduled, Inbox, Founder First and Settings are pages.
     ========================================================================== */

  function setText(id, v) { const el = document.getElementById(id); if (el) el.textContent = v; }
  function founderMark() { const e = document.getElementById('sb-me'); return (e && e.textContent) || 'FO'; }
  var shellConnectorsNeedingAttention = 0;   // var, not let: render() may run before this line
  var lastNeedsYou = [];                     // filled by render(), read by the founder view

  var VIEWS = {
    activity:   'activity-view',
    floor:      'floor-view',
    founder:    'founder-view',
    newtask:    'newtask-view',
    channel:    'channel-overlay',
    tasks:      'myday-overlay',
    scheduled:  'auto-overlay',
    team:       'kyt-overlay',
    skills:     'skm-overlay',
    connectors: 'mcp-overlay',
    usage:      'usage-overlay',
    settings:   'settings-overlay',
    workingStyle: 'learn-overlay',
  };
  var curView = 'activity';

  function showView(name) {
    // "The floor" is retired: every legacy navigation to it (close-outs from Usage,
    // Connectors, Tasks, etc. and the boot default) lands on the new Activity view in
    // ONE place, so the canvas floor is never shown and its RAF loop never starts.
    if (name === 'floor') name = 'activity';
    if (!VIEWS || !VIEWS[name]) name = 'activity';
    if (!VIEWS) return;
    curView = name;
    const host = document.getElementById('view-host');
    if (host) Array.prototype.forEach.call(host.children, (el) => el.classList.toggle('hidden', el.id !== VIEWS[name]));
    if (name === 'activity') { try { renderActivity(true); } catch (e) { /* not primed yet */ } }
    document.body.classList.toggle('in-channel', name === 'channel');
    // The founder's command channel has NO close/delete affordance — it is a standing
    // channel, not a disposable cabin. Hide the overlay's ✕ Close whenever the founder
    // space is active (belt-and-suspenders: the channel-overlay itself is hidden here too).
    { const cx = document.getElementById('ch-close'); if (cx) cx.hidden = (name === 'founder' || chSid === FOUNDER_CABIN); }
    if (name === 'floor' && liveFloor) liveFloor.resize();
    // Floor-only attention strip: re-evaluate on every view change so switching to a
    // channel/connectors instantly removes it (and returning to the floor restores it).
    try { renderNeedsYouBar(); } catch (e) { /* */ }
    renderShellHead();
    syncRailActive();
  }

  // Exactly one "where am I" lit in the rail at a time.
  function syncRailActive() {
    if (!curView) return;
    const map = { tasks: 'myday-btn', scheduled: 'scheduled-btn',
      team: 'kyt-btn', connectors: 'connectors-btn', usage: 'usage-btn', settings: 'settings-btn',
      workingStyle: 'learn-btn' };
    document.querySelectorAll('.sb-item').forEach((b) => b.classList.remove('active'));
    const id = map[curView];
    if (id) { const el = document.getElementById(id); if (el) el.classList.add('active'); }
    const floorBtn = document.querySelector('.vt-btn[data-view="office"]');
    if (floorBtn) floorBtn.classList.toggle('active', curView === 'activity');
    // the channel list lights its own row
    document.querySelectorAll('#ch-list .ch-item').forEach((b) => {
      const isFounder = b.hasAttribute('data-founder');
      const on = (curView === 'founder' && isFounder) || (curView === 'channel' && b.getAttribute('data-sid') === chSid);
      b.classList.toggle('active', !!on);
    });
  }

  /* ---------- the working column's header ---------- */
  var HEADS = {
    activity:   ['Projects', "Every running channel, live — who's on it and what they're doing right now"],
    floor:      ['The floor', 'Your office, live — one cabin per running channel, each with a cross-functional crew'],
    founder:    ['The Founder', "Sees every channel, task, and update across your office. Ask what's moving, what shipped last week or today — or spin up new work right here."],
    newtask:    ['New Tasks..', 'Tell the team what you need — they pick it up like any coworker would'],
    tasks:      ['Tasks', 'Your northstar — the one thing that matters, first.'],
    scheduled:  ['Scheduled', 'Recurring tasks the office runs on its own'],
    team:       ['Team', 'Your specialists — you are on every team by default'],
    skills:     ['Skills', 'Manage this teammate’s skills'],
    connectors: ['Connectors', 'The office reaches your tools through these'],
    usage:      ['Usage', 'How much of your Claude subscription you’ve used'],
    settings:   ['Settings', 'How your office looks and behaves'],
    workingStyle: [WORKING_STYLE.label, WORKING_STYLE.sub],
  };

  function renderShellHead() {
    if (!HEADS) return;          // called during boot, before the shell block has run
    const cubs = (lastOfficeData && lastOfficeData.cubicles) || [];
    const chip = document.getElementById('tb-chip');
    let title, sub, chipText = '', chipCls = '', chipTip = '';

    if (curView === 'channel') {
      const c = cubById.get(chSid);
      title = chView === 'office' ? 'office' : (c ? chSlug(c.name) : 'channel');
      sub = chView === 'office'
        ? 'The company-wide feed — every team, attention first.'
        : 'A working cabin — every message here becomes work the crew picks up.';
      if (c) {
        const b = cubBadge(c);
        chipText = String(b.label || '').toUpperCase();
        if (c.status === 'reviewing') {
          // Pre-handover gate: the chip NAMES the lead ("ALEX REVIEWING"); the sub carries the
          // full impactful line ("Alex is reviewing <task> before handing it over") + a tooltip.
          chipCls = 'reviewing';
          if (b.full) sub = b.full;
          chipTip = b.tip || '';
        } else {
          chipCls = attnOf(c) ? 'needs' : c.status === 'busy' ? 'working' : '';
        }
      }
    } else {
      const h = HEADS[curView] || HEADS.floor;
      title = h[0]; sub = h[1];
      if (curView === 'founder') { chipText = 'COMMAND · ALWAYS ON'; chipCls = 'founder'; }
      if (curView === 'floor' || curView === 'activity') {
        const busy = cubs.filter((c) => c.status === 'busy').length;
        const needs = cubs.filter(attnOf).length;
        sub = cubs.length
          ? cubs.length + ' channel' + (cubs.length === 1 ? '' : 's') + ' open · ' + busy + ' working'
            + (needs ? ' · ' + needs + ' needing you' : '')
          : 'Nothing running — hit ＋ New task and say what you need in plain words.';
      }
      if (curView === 'tasks') {
        const day = document.getElementById('myday-daycount');
        const date = document.getElementById('ff-datechip');
        const bits = [day && day.textContent, date && date.textContent].filter(Boolean).join(' · ');
        sub = 'Your northstar — the one thing that matters, first.' + (bits ? '  ' + bits : '');
      }
      if (curView === 'connectors') {
        const t = (document.getElementById('mcp-count') || {}).textContent || '';
        const n = (t.match(/\d+/) || [''])[0];
        sub = (n ? n + ' set up' : 'Your tools') + (shellConnectorsNeedingAttention ? ' · ' + shellConnectorsNeedingAttention + ' need attention' : '')
          + ' · the office reaches your tools through these';
      }
      if (curView === 'team') { const p = (lastOfficeData && lastOfficeData.counts && lastOfficeData.counts.agents); sub = (p ? p + ' specialists on the floor · ' : '') + 'you are on every team by default'; }
    }

    const titleEl = document.getElementById('tb-title');
    // Don't clobber an open topbar rename: the poll re-runs this every tick, and setText
    // would wipe the input the founder is typing in. Restored by onEnd → renderShellHead.
    if (!(titleEl && titleEl.querySelector('input'))) setText('tb-title', title);
    setText('tb-sub', sub);
    // Topbar rename pencil: only for a real, open channel (not office/founder overview).
    const tbRen = document.getElementById('tb-rename');
    if (tbRen) tbRen.classList.toggle('hidden', !(curView === 'channel' && chSid && chSid !== FOUNDER_CABIN && chView !== 'office'));
    if (chip) {
      chip.hidden = !chipText;
      chip.className = 'tb-chip' + (chipCls ? ' ' + chipCls : '');
      if (chipTip) chip.title = chipTip; else chip.removeAttribute('title');
      const t = chip.querySelector('.tb-chip-text'); if (t) t.textContent = chipText;
    }
  }

  /* ---------- the rail's live counters ---------- */
  function renderShell(office) {
    office = office || lastOfficeData || {};
    const cubs = office.cubicles || [];

    try { setText('sb-open-count', myDay.items.length ? String(ffOpen().length) : ''); } catch (e) { /* not primed yet */ }

    const needs = cubs.filter(attnOf).length;
    const liveEl = document.getElementById('sb-floor-live');
    if (liveEl) { liveEl.classList.toggle('needs', needs > 0); liveEl.title = needs ? needs + ' waiting on you' : cubs.length + ' channels running'; }
    setText('sb-floor-count', String(cubs.length));

    const agents = office.counts && office.counts.agents;
    setText('sb-team-count', agents != null ? String(agents) : '');

    const conn = document.getElementById('sb-conn-count');
    if (conn) {
      const bad = shellConnectorsNeedingAttention || 0;
      conn.hidden = !bad;
      const em = conn.querySelector('em'); if (em) em.textContent = String(bad);
      conn.title = bad + ' connector' + (bad === 1 ? '' : 's') + ' need attention';
    }

    syncFloor(office);
    if (curView === 'founder') renderFounderView(office);
    renderShellHead();
    syncRailActive();
  }

  /* ==========================  ACTIVITY  ==========================
   * The lightweight replacement for "The floor". Reads ONLY the office snapshot the
   * app already fetches (lastOfficeData.cubicles) — no new endpoint, no polling of its
   * own, no requestAnimationFrame, no canvas. render() calls renderActivity() when the
   * Activity view is open; showView() calls it once on entry. It patches the DOM only
   * when a card's content actually changes (per-card signature), rebuilding groups only
   * when the folder→channel structure changes — so a steady tick with no real change
   * touches nothing. Cards are grouped (segregated) by working folder. */
  var actGroupSig = '';                 // structural signature: folders + channel ids per folder
  var actCardSig = Object.create(null); // sessionId -> last-rendered card content signature

  // "What they're doing right now" for one channel, from the same fields the floor used.
  function activityNow(c) {
    if (c.blocked && c.blocked.need) return { txt: 'Blocked — ' + c.blocked.need, live: 'help' };
    if (c.ask && c.ask.question) return { txt: 'Needs a decision — ' + c.ask.question, live: 'help' };
    if (c.rawStatus === 'failed' || c.status === 'snag') return { txt: 'Hit a snag — open to see what happened', live: 'help' };
    if (c.rawStatus === 'review') return { txt: 'Draft ready for your sign-off', live: 'help' };
    if (c.status === 'done' || c.rawStatus === 'done') return { txt: 'Delivered — open to see the work', live: 'delivered' };
    // Working: prefer the most descriptive active teammate's current step, else the lead's.
    const ppl = c.people || [];
    const active = ppl.filter((p) => p.state === 'active');
    const src = active.find((p) => !p.isLead) || active[0] || ppl.find((p) => p.isLead);
    const line = src && (src.detail || src.task);
    return { txt: line || 'Working…', live: 'working' };
  }

  // De-duplicated crew faces for a channel (leads first), capped for a calm card.
  function activityCrew(c) {
    const seen = {}; const out = [];
    (c.people || []).forEach((p) => {
      const k = p.initials || p.name || p.id; if (!k || seen[k]) return; seen[k] = 1; out.push(p);
    });
    out.sort((a, b) => (b.isLead ? 1 : 0) - (a.isLead ? 1 : 0));
    return out;
  }

  function activityCardHTML(c) {
    const now = activityNow(c);
    const crew = activityCrew(c);
    const faces = crew.slice(0, 4).map((p, i) => `<span class="act-face">${avatar(p, 22, i * 1.1)}</span>`).join('');
    const moreN = crew.length - 4;
    const more = moreN > 0 ? `<span class="act-more">+${moreN}</span>` : '';
    // The lead + count reads as a plain "who's involved" line under the faces.
    const lead = crew.find((p) => p.isLead);
    const names = [lead && lead.name].concat(crew.filter((p) => !p.isLead).slice(0, 2).map((p) => p.name)).filter(Boolean);
    const who = escapeHtml(names.join(', ')) + (crew.length > names.length ? ' +' + (crew.length - names.length) : '');
    return `<span class="act-dot ${now.live}" aria-hidden="true"></span>` +
      `<div class="act-card-head">` +
        `<span class="act-name">${escapeHtml(c.name)}</span>` +
        `<span class="act-rename" role="button" tabindex="-1" data-rename="${escapeAttr(c.sessionId)}" title="Rename this channel" aria-label="Rename this channel">✎</span>` +
      `</div>` +
      `<div class="act-crew"><span class="act-faces">${faces}${more}</span><span class="act-who">${who || 'Team lead'}</span></div>` +
      `<div class="act-now">${escapeHtml(now.txt)}</div>`;
  }

  // Signature of one card's rendered content — cheap change detector (skip no-op repaints).
  function activityCardSig(c) {
    const now = activityNow(c);
    return [c.name, now.live, now.txt, activityCrew(c).map((p) => p.initials + p.state).join('|')].join('~');
  }

  function wireActivityCard(card) {
    const sid = card.getAttribute('data-sid'); if (!sid) return;
    card.onclick = () => openWorkspace(sid);
    const r = card.querySelector('[data-rename]');
    const start = (e) => {
      e.preventDefault(); e.stopPropagation();
      inlineRenameChannel(sid, card.querySelector('.act-name'), card.getAttribute('data-name'), { cls: 'act-name-edit' });
    };
    if (r) r.onclick = start;
    card.oncontextmenu = start;
  }

  function renderActivity(force) {
    const host = document.getElementById('act-groups');
    if (!host) return;
    const cubs = (lastOfficeData && lastOfficeData.cubicles) || [];
    const emptyEl2 = document.getElementById('act-empty');
    if (emptyEl2) emptyEl2.classList.toggle('hidden', cubs.length > 0);
    host.classList.toggle('hidden', cubs.length === 0);
    if (!cubs.length) { host.innerHTML = ''; actGroupSig = ''; actCardSig = Object.create(null); return; }

    // Group by working folder (segregate by folder). Preserve first-seen order.
    const groups = []; const byKey = {};
    cubs.forEach((c) => {
      const key = c.cwd || '__none';
      if (!byKey[key]) { byKey[key] = { key, label: c.folder || 'No folder', cubs: [] }; groups.push(byKey[key]); }
      byKey[key].cubs.push(c);
    });

    // Structural signature: which folders, and which channels sit in each. Rebuild the
    // group scaffold only when THIS changes; otherwise we just patch card innards below.
    const structSig = groups.map((g) => g.key + '#' + g.label + ':' + g.cubs.map((c) => c.sessionId).join(',')).join('||');
    if (force || structSig !== actGroupSig) {
      actGroupSig = structSig; actCardSig = Object.create(null);
      host.innerHTML = groups.map((g) => {
        const cards = g.cubs.map((c) => {
          actCardSig[c.sessionId] = activityCardSig(c);
          return `<div class="act-card" data-sid="${escapeAttr(c.sessionId)}" data-name="${escapeAttr(c.name)}" role="button" tabindex="0">${activityCardHTML(c)}</div>`;
        }).join('');
        return `<section class="act-group">` +
          `<div class="act-group-head"><span class="act-group-name">${escapeHtml(g.label)}</span>` +
          `<span class="act-group-count">${g.cubs.length}</span></div>` +
          `<div class="act-cards">${cards}</div></section>`;
      }).join('');
      host.querySelectorAll('.act-card').forEach(wireActivityCard);
      return;
    }
    // Same structure → patch ONLY the cards whose content changed (never a full re-render).
    cubs.forEach((c) => {
      const sig = activityCardSig(c);
      if (sig === actCardSig[c.sessionId]) return;
      actCardSig[c.sessionId] = sig;
      const card = host.querySelector('.act-card[data-sid="' + (window.CSS && CSS.escape ? CSS.escape(c.sessionId) : c.sessionId) + '"]');
      if (!card || card.querySelector('.act-name input')) return; // don't clobber an open rename
      card.setAttribute('data-name', c.name);
      card.innerHTML = activityCardHTML(c);
      wireActivityCard(card);
    });
  }

  /* ==========================  THE FLOOR  ========================== */
  var liveFloor = null;
  function initFloor() {
    // RETIRED: "The floor" has been replaced by the Activity view. We no longer mount
    // LiveFloor, so its requestAnimationFrame render loop (live-floor.js) never starts —
    // this is the whole point of the swap: zero canvas/GPU cost at rest. liveFloor stays
    // null, so syncFloor() and showView()'s resize call are already guarded no-ops.
    // NOTE: live-floor.js is now dead code — kept in the tree, not deleted (see report).
    return;
  }

  // One cabin per channel, its crew drawn from the same people the channel lists.
  function syncFloor(office) {
    if (!liveFloor) return;
    const cubs = (office && office.cubicles) || [];
    const cabins = cubs.map((c) => {
      const live = liveOf(c);
      return {
        id: c.sessionId,
        label: chSlug(c.name),
        color: themeTint(LIVE_TONE[live]),
        status: live === 'help' ? 'WAITING ON YOU' : live === 'delivered' ? 'DELIVERED' : 'RUNNING',
        live,
        crew: (c.people || []).slice(0, 4).map((p) => ({ initials: p.initials || '', kind: crewKind(c, p), fg: personTone(p) })),
      };
    });
    liveFloor.setData(cabins, chSid);
    setText('floor-count', cubs.length
      ? cubs.length + ' cabins running · ' + cubs.reduce((n, c) => n + ((c.people || []).length), 0) + ' people in · '
        + cubs.filter(attnOf).length + ' waiting on you'
      : 'nobody in yet');
    const empty = document.getElementById('empty');
    if (empty) empty.classList.toggle('hidden', cubs.length > 0);
    const fc = document.getElementById('floor-card');
    if (fc) fc.classList.toggle('hidden', cubs.length === 0);
  }

  /* ==========================  THE FOUNDER  ========================== */
  function renderFounderView(office) {
    office = office || lastOfficeData || {};
    const cubs = (office.cubicles || []).slice();
    const now = Date.now();
    const when = (ms) => (ms ? timeAgo(ms) : '');
    const clock = (ms) => { const d = new Date(ms || now); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };

    const busy = cubs.filter((c) => c.status === 'busy').length;
    const needs = lastNeedsYou.length;
    const parts = [cubs.length + ' cabin' + (cubs.length === 1 ? '' : 's') + ' open', busy + ' working'];
    if (needs) parts.push(needs + ' needing you');
    setText('fv-pulse', cubs.length
      ? parts.join(' · ') + '. ' + (needs ? 'They have stopped and are waiting on your call.' : 'Nothing is waiting on you right now.')
      : 'The floor is quiet — hit ＋ New task and say what you need in plain words.');

    // WHISPERS — only BIG moments whisper ONE muted line into the chat. Diff each cabin's
    // status against the last snapshot: a new busy cabin = kicked off, →done = delivered,
    // →blocked = snag. The first snapshot only SEEDS (no whisper spam on load); routine
    // progress ticks never enter the chat — the full ledger lives in the rail.
    try {
      cubs.forEach((c) => {
        const st = normStatus(c.status);
        const before = fvCubPrev.get(c.sessionId);
        const slug = chSlug(c.name);
        const lead = ((c.people || []).find((p) => p.isLead) || {}).name || '';
        if (fvMilestonesSeeded) {
          if (before === undefined && st === 'busy') pushWhisper('kick', `<b>#${escapeHtml(slug)}</b> team kicked off${lead ? ' — ' + escapeHtml(lead) + ' on it' : ''}`);
          else if (before && before !== 'done' && st === 'done') pushWhisper('ship', `<b>#${escapeHtml(slug)}</b> delivered`);
          else if (before && before !== 'blocked' && st === 'blocked') pushWhisper('snag', `<b>#${escapeHtml(slug)}</b> hit a snag`);
        }
      });
      fvCubPrev = new Map(cubs.map((c) => [c.sessionId, normStatus(c.status)]));
      fvMilestonesSeeded = true;
    } catch (e) { /* whispers are best-effort */ }

    // NEEDS YOU — the same list the Inbox shows, as decision cards.
    const nEl = document.getElementById('fv-needs');
    setText('fv-needs-count', needs ? needs + ' OPEN' : '');
    const sec = document.getElementById('fv-needs-sec');
    if (sec) sec.classList.toggle('hidden', !needs);
    if (nEl) {
      nEl.innerHTML = lastNeedsYou.map((n) => {
        const c = cubById.get(n.sessionId) || {};
        const lead = ((c.people || []).find((p) => p.isLead) || {});
        const label = n.kind === 'review' ? 'Review it' : n.kind === 'blocked' ? 'Unblock it' : 'Make the call';
        return `<div class="fv-need"><div class="fv-need-main">` +
          `<span class="fv-need-title">${escapeHtml(n.name || 'A channel')}</span>` +
          `<span class="fv-need-detail">${escapeHtml(n.summary || '')}</span>` +
          `<span class="fv-need-meta">${escapeHtml([lead.name, lead.role, when(c.lastActivityMs)].filter(Boolean).join(' · '))}</span>` +
          `</div><button class="fv-need-cta" type="button" data-go="${escapeAttr(n.sessionId)}">${label}</button></div>`;
      }).join('');
      nEl.querySelectorAll('[data-go]').forEach((b) => { b.onclick = () => openWorkspace(b.dataset.go); });
    }

    // RIGHT NOW — who is doing what, newest first.
    const nowEl = document.getElementById('fv-now');
    if (nowEl) {
      const lines = [];
      cubs.slice().sort((a, b) => (b.lastActivityMs || 0) - (a.lastActivityMs || 0)).forEach((c) => {
        (c.people || []).filter((p) => p.state === 'busy' || p.isLead === false).slice(0, 2).forEach((p) => {
          if (!p.task || p.task === 'Idle') return;
          lines.push({ at: clock(c.lastActivityMs), tone: themeTint(LIVE_TONE[liveOf(c)]), sid: c.sessionId,
            text: p.name + ' — ' + p.task + ' in #' + chSlug(c.name) });
        });
      });
      nowEl.innerHTML = lines.slice(0, 6).map((l) =>
        `<button class="fv-line" type="button" data-go="${escapeAttr(l.sid)}"><span class="fv-at">${escapeHtml(l.at)}</span>` +
        `<span class="fv-dot" style="background:${escapeAttr(l.tone)}"></span>` +
        `<span class="fv-text">${escapeHtml(l.text)}</span></button>`).join('')
        || `<div class="fv-line quiet"><span class="fv-at"></span><span class="fv-text">Nobody is mid-task right now.</span></div>`;
      nowEl.querySelectorAll('[data-go]').forEach((b) => { b.onclick = () => openWorkspace(b.dataset.go); });
    }

    // TODAY SO FAR / EARLIER — every channel, split on midnight.
    const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
    const line = (c, past) => `<div class="fv-line quiet${past ? ' past' : ''}"><span class="fv-at">${escapeHtml(past ? when(c.lastActivityMs) : clock(c.lastActivityMs))}</span>` +
      `<span class="fv-text">#${escapeHtml(chSlug(c.name))} — ${escapeHtml(cubBadge(c).label || c.status || '')}</span></div>`;
    const today = cubs.filter((c) => (c.lastActivityMs || 0) >= midnight.getTime()).sort((a, b) => b.lastActivityMs - a.lastActivityMs);
    const past = cubs.filter((c) => (c.lastActivityMs || 0) < midnight.getTime()).sort((a, b) => b.lastActivityMs - a.lastActivityMs);
    const tEl = document.getElementById('fv-today');
    if (tEl) tEl.innerHTML = today.map((c) => line(c, false)).join('') || `<div class="fv-line quiet"><span class="fv-at"></span><span class="fv-text">Nothing yet today.</span></div>`;
    const pEl = document.getElementById('fv-past');
    if (pEl) pEl.innerHTML = past.map((c) => line(c, true)).join('') || `<div class="fv-line quiet past"><span class="fv-at"></span><span class="fv-text">Nothing older to show.</span></div>`;

    // ACTIVITY RAIL — glanceable summary + "N new" badge (wired to the SAME cub data above,
    // just relocated out of the chat column). Badge counts activity newer than the last time
    // the rail was opened; it clears on open (handled in the toggle wiring).
    const shippedToday = today.filter((c) => normStatus(c.status) === 'done').length;
    setText('fv-rail-summary', busy + ' working · ' + shippedToday + ' shipped today');
    const chip = document.getElementById('fv-rail-chip');
    if (chip) chip.innerHTML = busy + '<small>working</small>';
    const rail = document.getElementById('fv-rail');
    const railOpen = rail && rail.classList.contains('open');
    const newCount = cubs.filter((c) => (c.lastActivityMs || 0) > fvRailSeenAt).length
      + fvWhispers.filter((w) => w.ts > fvRailSeenAt).length;
    const badge = document.getElementById('fv-rail-badge');
    if (badge) {
      if (!railOpen && newCount > 0) { badge.hidden = false; badge.textContent = newCount > 9 ? '9+' : String(newCount); }
      else badge.hidden = true;
    }
  }

  /* ---------- activity rail: collapse/expand + clear the "N new" badge ---------- */
  {
    const rail = document.getElementById('fv-rail');
    const head = document.getElementById('fv-rail-head');
    const toggle = document.getElementById('fv-rail-toggle');
    const openClose = (e) => {
      if (e) e.stopPropagation();
      if (!rail) return;
      const nowOpen = rail.classList.toggle('open');
      if (toggle) toggle.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
      if (nowOpen) { fvRailSeenAt = Date.now(); const b = document.getElementById('fv-rail-badge'); if (b) b.hidden = true; }
    };
    if (head) head.addEventListener('click', openClose);
    if (toggle) toggle.addEventListener('click', openClose); // stopPropagation above prevents a double-fire via head
  }

  /* ---------- the rail's destinations ---------- */
  { const peek = document.getElementById('sb-peek'); if (peek) peek.onclick = () => showView('floor'); }
  { const b = document.getElementById('fv-see-floor'); if (b) b.onclick = () => showView('floor'); }
  { const b = document.getElementById('fv-board-btn'); if (b) { b.innerHTML = boardBtnHTML('Whiteboard'); b.onclick = () => openBoard(FOUNDER_CABIN); applyBoardBtnHighlight(b, FOUNDER_CABIN); } }

  // The founder channel's ask box posts straight to the founder cabin and shows the
  // office's reply inline in the CONVERSATION feed above. (The dashboard-only refactor
  // had this inject into the hidden channel overlay, so the founder saw nothing back —
  // the message posted and the office answered, but the reply was never visible.)
  let fvChatBusy = false;
  // Redesign state: the chat is the spine; big-moment whispers are merged into it by time.
  let fvWhispers = [];        // ephemeral muted milestone lines shown inline in the chat
  let fvLastChatMsgs = [];    // last chat messages, so a new whisper re-renders in place
  let fvPending = null;       // the office's live confirm-task / question (kept visible in chat, not just the rail)
  let fvCubPrev = new Map();  // sessionId -> last status, to detect kickoff/ship/snag
  let fvMilestonesSeeded = false; // skip whisper spam on the very first office snapshot
  let fvRailSeenAt = Date.now();  // activity newer than this counts toward the rail's "N new" badge
  // The scroll region is the CONTAINER (.fv-chat-scroll = #fv-chat-sec), not the inner .fv-chat —
  // so a new ask always lands at the bottom, flush above the composer.
  function fvScrollBottom() { const s = document.getElementById('fv-chat-sec'); if (s) s.scrollTop = s.scrollHeight; }
  function pushWhisper(tone, html) {
    fvWhispers.push({ ts: Date.now(), tone, html });
    if (fvWhispers.length > 24) fvWhispers = fvWhispers.slice(-24);
    renderFounderChat(fvLastChatMsgs); // appear immediately if the founder view is open
  }
  function renderFounderChat(msgs) {
    const feed = document.getElementById('fv-chat');
    if (!feed) return;
    const chat = (msgs || []).filter((m) => m.kind === 'chat');
    fvLastChatMsgs = chat;
    // Chat is the conversation. The activity ledger lives in the rail (RIGHT NOW / TODAY / EARLIER),
    // so only the SINGLE latest big moment whispers ONE muted line here — never the whole backlog.
    const items = chat.slice(-40).map((m) => ({ ts: m.ts || 0, type: 'chat', m }));
    const lastWhisper = fvWhispers.length ? fvWhispers[fvWhispers.length - 1] : null;
    if (lastWhisper) items.push({ ts: lastWhisper.ts, type: 'whisper', w: lastWhisper });
    items.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    let html = items.map((it) => {
      if (it.type === 'whisper') {
        return `<div class="fv-whisper ${it.w.tone}"><span class="fv-whisper-dot"></span>` +
          `<span class="fv-whisper-txt">${it.w.html}</span></div>`;
      }
      const m = it.m, you = m.from === 'founder';
      const body = you ? escapeHtml(m.text) : `<div class="ch-md">${mdLite(m.text || '')}</div>`;
      return `<div class="chat-msg ${you ? 'you' : 'office'}">${body}</div>`;
    }).join('');
    // The office's live response (a task confirm or a clarifying question) arrives as `pending`,
    // not a stored chat message — render it as an office bubble so the founder actually SEES the
    // answer and knows to reply (e.g. "go"), instead of the ask ending in silence.
    if (fvPending) {
      const q = fvPending.kind === 'confirm-task'
        ? `I can put a team on this: “${escapeHtml(fvPending.question || '')}”. Reply <b>go</b> to start, or tell me what to change.`
        : escapeHtml(fvPending.question || '');
      if (q) html += `<div class="chat-msg office"><div class="ch-md">${q}</div></div>`;
    }
    feed.innerHTML = html + (fvChatBusy ? '<div class="chat-msg office typing"><span></span><span></span><span></span></div>' : '');
    fvScrollBottom();
  }
  function loadFounderChat() {
    fetch('/api/channel?sessionId=' + encodeURIComponent(FOUNDER_CABIN), { cache: 'no-store' })
      .then((r) => r.json()).then((d) => { fvPending = (d && d.pending) || null; renderFounderChat((d && d.messages) || []); })
      .catch(() => { /* leave whatever is shown */ });
  }
  {
    const ta = document.getElementById('fv-ask-input');
    const send = document.getElementById('fv-ask-send');
    // Slim single line at rest → grows line-by-line to ~6 lines, then scrolls.
    const growAsk = () => { if (!ta) return; ta.style.height = 'auto'; ta.style.height = Math.min(138, ta.scrollHeight) + 'px'; };
    if (ta) { ta.addEventListener('input', growAsk); growAsk(); }
    const go = () => {
      const text = (ta.value || '').trim(); if (!text || fvChatBusy) return;
      ta.value = ''; ta.style.height = 'auto'; growAsk();
      const feed = document.getElementById('fv-chat');
      // The new ask lands at the BOTTOM of the chat spine, directly above the composer.
      if (feed) { feed.insertAdjacentHTML('beforeend', `<div class="chat-msg you">${escapeHtml(text)}</div>`); fvScrollBottom(); }
      fvChatBusy = true;
      if (feed) { feed.insertAdjacentHTML('beforeend', '<div class="chat-msg office typing"><span></span><span></span><span></span></div>'); fvScrollBottom(); }
      if (send) send.disabled = true;
      api('/api/channel/send', { sessionId: FOUNDER_CABIN, text }).then(() => {
        fvChatBusy = false; if (send) send.disabled = false; loadFounderChat();
      }).catch(() => {
        fvChatBusy = false; if (send) send.disabled = false;
        const f = document.getElementById('fv-chat');
        if (f) { const t = f.querySelector('.typing'); if (t) t.remove(); f.insertAdjacentHTML('beforeend', '<div class="chat-msg office">Couldn’t reach the office — please try again.</div>'); fvScrollBottom(); }
      });
    };
    if (send) send.onclick = go;
    if (ta) ta.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); go(); } };
  }
  window.__loadFounderChat = loadFounderChat;

  /* ---------- Composer: model pill + voice dictation (shared: founder + channel) ---------- */
  function composerModelLabel() {
    try {
      var map = modelLabelMap();
      var cands = [officeDefaultModel, tierToId(officeDefaultModel), defaultModelId(), modelIdByTier('deep')];
      for (var i = 0; i < cands.length; i++) { if (cands[i] && map[cands[i]]) return String(map[cands[i]]); }
      return tierLabel('deep', 'Default');   // friendly name of the tier that runs the work
    } catch (e) { return 'Default'; }
  }
  function paintComposerModel() {
    var t = composerModelLabel();
    document.querySelectorAll('[data-model-pill]').forEach(function (el) {
      el.textContent = t; el.title = 'Runs on your Default Model (' + t + ') — change it in Settings';
    });
  }
  window.__paintComposerModel = paintComposerModel;
  paintComposerModel();
  (function initComposerMic() {
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    document.querySelectorAll('[data-mic]').forEach(function (btn) {
      if (!SR) { btn.style.display = 'none'; return; }
      var rec = null, on = false;
      btn.addEventListener('click', function () {
        var ta = document.getElementById(btn.dataset.mic); if (!ta) return;
        if (on && rec) { try { rec.stop(); } catch (e) { /* */ } return; }
        rec = new SR(); rec.lang = 'en-US'; rec.interimResults = false; rec.continuous = false;
        rec.onresult = function (e) {
          var s = ''; for (var i = e.resultIndex; i < e.results.length; i++) s += e.results[i][0].transcript;
          s = s.trim(); if (!s) return;
          ta.value = (ta.value ? ta.value.replace(/\s*$/, '') + ' ' : '') + s;
          ta.dispatchEvent(new Event('input', { bubbles: true })); ta.focus();
        };
        rec.onend = function () { on = false; btn.classList.remove('rec'); };
        rec.onerror = function () { on = false; btn.classList.remove('rec'); };
        try { rec.start(); on = true; btn.classList.add('rec'); } catch (e) { on = false; btn.classList.remove('rec'); }
      });
    });
  })();

  /* ---------- Settings: appearance ---------- */
  var THEME_KEY = 'fo_theme';
  var DEFAULT_THEME = 'warm-paper';  // new users default to Warm Paper; a saved choice always wins
  function applyTheme(name) {
    name = name || DEFAULT_THEME;
    if (window.FOTheme) window.FOTheme.apply(name);   // retints the CSS ramp AND the floor
    document.querySelectorAll('#thm-grid .thm').forEach((b) => b.classList.toggle('on', b.dataset.theme === name));
  }
  function savedTheme() { try { return localStorage.getItem(THEME_KEY) || DEFAULT_THEME; } catch (e) { return DEFAULT_THEME; } }
  applyTheme(savedTheme());
  {
    const grid = document.getElementById('thm-grid');
    if (grid) grid.addEventListener('click', (e) => {
      const b = e.target.closest('.thm'); if (!b) return;
      try { localStorage.setItem(THEME_KEY, b.dataset.theme); } catch (err) { /* private mode */ }
      applyTheme(b.dataset.theme);
    });
    const sBtn = document.getElementById('settings-btn');
    if (sBtn) sBtn.onclick = () => { applyTheme(savedTheme()); loadSettingsPage(); showView('settings'); };
  }

  /* ---------- Settings: workspace (Folder + Default model), all inline ---------- */
  function paintSettingsModel(model) {
    const seg = document.getElementById('set-model'); if (!seg) return;
    seg.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.m === model));
  }
  function paintSettingsDir(dir) {
    const val = document.getElementById('set-dir-val');
    const inp = document.getElementById('set-dir-input');
    if (inp) inp.value = dir || '';
    if (val) val.textContent = dir ? dir : 'Not set yet';
  }
  // Pull the live config and reflect it into the inline controls every time Settings opens.
  function loadSettingsPage() {
    fetch('/api/config', { cache: 'no-store' }).then((r) => r.json()).then((r) => {
      const cfg = (r && r.config) || {};
      const dir = cfg.defaultDir || (r && r.defaultDir) || '';
      paintSettingsDir(dir);
      const model = tierToId(cfg.models && cfg.models.worker) || defaultModelId();
      paintSettingsModel(model);
    }).catch(() => {});
    try { loadImageEngine(); } catch { /* */ }
  }
  {
    const changeBtn = document.getElementById('set-dir-change');
    const inp = document.getElementById('set-dir-input');
    if (changeBtn && inp) changeBtn.onclick = () => openFolderPicker(inp, (picked) => {
      paintSettingsDir(picked);
      api('/api/config', { defaultDir: picked }).then(() => { if (picked) dirInput.placeholder = picked; }).catch(() => {});
    });
    const seg = document.getElementById('set-model');
    if (seg) seg.addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn'); if (!b) return;
      paintSettingsModel(b.dataset.m);
      api('/api/config', { models: { worker: b.dataset.m } }).catch(() => {});
    });
  }

  // Prime the rail so its counters are honest before any view has been opened.
  fetch('/api/myday', { cache: 'no-store' }).then((r) => r.json()).then((d) => { ffLoad(d); ffRender(); renderShell(); }).catch(() => {});
  setTimeout(() => { try { loadConnectors(false); loadVercel(false); loadDesign(); } catch (e) { /* connectors offline */ } }, 1200);
  // The "Relaunch to update" card. The Electron main process downloads updates in
  // the background and, when one is ready, pushes it here through the preload bridge
  // (window.nimishOffice). In a plain browser the bridge is absent, so the card stays
  // hidden and this is a harmless no-op. Click = relaunch the app to apply the update.
  function wireUpdateCard() {
    var card = document.getElementById('sb-update');
    if (!card) return;
    var bridge = window.nimishOffice || {};
    function reveal(info) {
      var v = document.getElementById('sb-update-ver');
      if (v) {
        // Prefer the short "what's new" one-liner from the release notes; fall back
        // to a generic line so the subline is never empty. Kept to a single line by
        // CSS (ellipsis); we also hard-cap here as a belt-and-braces guard.
        var note = info && info.note ? String(info.note).replace(/\s+/g, ' ').trim() : '';
        if (note.length > 120) note = note.slice(0, 119).replace(/\s+\S*$/, '') + '…';
        v.textContent = note || 'New version ready — relaunch to update.';
        v.title = note || '';
      }
      card.classList.remove('hidden');
    }
    card.onclick = function () {
      card.disabled = true;
      var t = card.querySelector('.sb-update-title'); if (t) t.textContent = 'Relaunching…';
      try { if (typeof bridge.relaunchToUpdate === 'function') bridge.relaunchToUpdate(); } catch (e) { /* not in desktop */ }
    };
    try { if (typeof bridge.onUpdateReady === 'function') bridge.onUpdateReady(function (info) { reveal(info); }); } catch (e) { /* */ }
    // Also catch an update that finished downloading BEFORE the UI loaded.
    try {
      if (typeof bridge.getUpdateState === 'function') {
        Promise.resolve(bridge.getUpdateState()).then(function (s) { if (s && s.ready) reveal(s); }).catch(function () {});
      }
    } catch (e) { /* */ }
  }

  initFloor();
  closeChannel(); // LANDING = Projects (Activity view), never the hidden Founder channel
  wireUpdateCard();  // "Relaunch to update" card — lights up when a new version is downloaded

  initDesk(); // ASK 4: learn / ask who runs this office, greet them, title the place after them
  tick();
  connectEvents();
  ensureRoles(); // prime roles + the office-repo/default-work-dir paths before the first New Task
  // (Fix 5) The dev-only "restart the server" alarm is gone entirely — a non-technical
  // founder can't act on it. Code changes are picked up silently on the next server restart.
})();
