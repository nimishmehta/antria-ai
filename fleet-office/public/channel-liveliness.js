/* The rail's resident follows the office theme too — see /theme.js. */
function TT(hex) { return (window.FOTheme && window.FOTheme.tint(hex)) || hex; }
/* Channel liveliness — a quiet pixel-Claude "resident" in the channel sidebar.
 * Seated Claude (desk + laptop + plant) lives at the bottom of `.ch-sidebar` and
 * reacts calmly to real channel events. Faithful port of the verified mockup
 * (channel-liveliness-mockup.html).
 *
 * - Single requestAnimationFrame loop; skips all drawing when reduced-motion is on.
 * - Whole nook is pointer-events:none (CSS) so it never blocks a sidebar click.
 * - HiDPI canvas, re-fit via ResizeObserver (handles the overlay show/hide 0->real size).
 * - Public API: window.ChannelLife.onEvent('send'|'reply'|'needs-you'|'open'|'preview')
 *   and .setReduced(bool). app.js calls onEvent at the real event points. */
(function () {
  "use strict";

  /* ---------- palette (exact office-scene values) ---------- */
  var C = { floor: TT('#E7EDF1'), body: TT('#2E7D8A'), eye: TT('#131A1F'), wb: TT('#F2F9FA'),
            plant: TT('#6A7F78'), plantDk: TT('#5C7068'), wood: TT('#B3A88C'), woodDk: TT('#877C63'),
            desk: TT('#8A99A2'), coffee: TT('#6A5B44') };
  var U = 2.6;            // pixel unit
  var NOOK_H = 96;       // fixed nook height (matches CSS)

  var reduced = false;
  var mq = window.matchMedia('(prefers-reduced-motion: reduce)');
  reduced = mq.matches;

  /* ---------- persistent resident state + transient reaction ---------- */
  var S = {
    face: 1,                         // +1 toward chat (right)
    breatheT: Math.random() * 6,
    nextBlink: 1.5 + Math.random() * 3, blink: 0,
    nextSip: 22 + Math.random() * 20, sip: 0,
    react: null,                     // {type,t0,dur,bubble}
    lookUp: 0, _lookTarget: 0
  };

  function rr(g, x, y, w, h, r) {
    g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r);
    g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }

  /* ---------- nook scene: floor + plant + seated Claude + desk ---------- */
  function drawScene(g, w, h, t) {
    g.clearRect(0, 0, w, h);
    var u = U;
    g.fillStyle = C.floor; g.fillRect(0, h - 16, w, 16);
    g.fillStyle = 'rgba(19,26,31,.05)'; g.fillRect(0, h - 16, w, 1);
    // plant, right corner
    var px = w - 26, py = h - 20;
    g.fillStyle = C.wood; g.fillRect(px - 6, py + 11, 12, 11);
    g.fillStyle = C.plant; g.beginPath(); g.arc(px, py + 3, 11, 0, 7); g.fill();
    g.fillStyle = C.plantDk; g.beginPath(); g.arc(px - 6, py, 6, 0, 7); g.arc(px + 6, py + 2, 6, 0, 7); g.fill();

    var cx = Math.round(w * 0.40), feetY = h - 16;
    drawClaude(g, cx, feetY, t, u);

    // desk in FRONT of Claude → reads seated
    var dw = 20 * u, dx = cx - dw / 2, dy = feetY - 5.4 * u;
    g.fillStyle = C.desk; rr(g, dx, dy, dw, 3.2 * u, 3); g.fill();
    g.fillStyle = C.woodDk; g.fillRect(dx, dy + 3.0 * u, dw, 0.7 * u);
    var lx = cx - 3 * u, ly = dy - 2.0 * u;
    g.fillStyle = TT('#212C33'); g.fillRect(lx, ly, 6 * u, 2.0 * u);
    var typing = (S.react && S.react.type === 'send');
    g.fillStyle = typing ? ((Math.floor(t * 3) % 2) ? TT('#7FB3BC') : TT('#9FCBD1')) : TT('#5F6D76');
    g.fillRect(lx + 0.5 * u, ly + 0.4 * u, 5 * u, 1.3 * u);
  }

  /* ---------- seated Claude (faithful office-scene look) ---------- */
  function drawClaude(g, x, feetY, t, u) {
    var body = C.body;
    var breathe = reduced ? 0 : Math.sin(S.breatheT * 1.05) * 0.5;
    var react = S.react, dip = 0;
    if (react) {
      var e = (performance.now() - react.t0) / 1000;
      if (react.type === 'reply' && e < 0.7) { dip = Math.sin(Math.min(e, 0.6) / 0.6 * Math.PI) * 2; }   // quick nod
      if (react.type === 'open' && e < 0.9) { dip = -Math.sin(e / 0.9 * Math.PI) * 1.5; }                // settle-in rise
    }
    var lift = 8 * u, y = feetY - lift + breathe + dip;
    g.fillStyle = 'rgba(19,26,31,.13)'; g.beginPath(); g.ellipse(x, feetY + 1, 6.4 * u, 2.0 * u, 0, 0, 7); g.fill();
    var bw = 11 * u, bh = 8 * u, left = x - bw / 2, top = y - 9 * u;
    g.fillStyle = body; g.fillRect(left + u, top, bw - 2 * u, bh); g.fillRect(left, top + u, bw, bh - 2 * u);
    // arm (waves during 'open')
    var armY = top + 3.6 * u, armLen = 1.6 * u, armAng = 0;
    if (react && react.type === 'open') {
      var we = (performance.now() - react.t0) / 1000;
      if (we < 1.2) { armAng = Math.sin(we * 14) * 0.5; armY = top + 1.2 * u; armLen = 2.2 * u; }
    }
    g.save(); g.translate(x + S.face * (bw / 2 - 0.5 * u), armY); g.rotate(-armAng * S.face);
    g.fillStyle = body; g.fillRect(0, 0, S.face * armLen, 2.3 * u); g.restore();
    // eyes — offset by facing; lookUp shifts up; blink squashes
    var es = 1.7 * u, ey = top + 2.6 * u - S.lookUp * 1.2 * u, sh = S.face * 0.9 * u;
    var eh = (S.blink > 0) ? 0.4 * u : es * 1.15, edy = (S.blink > 0) ? es * 0.5 : 0;
    g.fillStyle = C.eye;
    g.fillRect(x - 3.4 * u + sh, ey + edy, es, eh);
    g.fillRect(x + 1.7 * u + sh, ey + edy, es, eh);
    // coffee cup — resting; raised during sip
    var sipRaise = S.sip > 0 ? (2.4 * u * Math.sin(Math.min(S.sip, 1) * Math.PI)) : 0;
    var cx2 = x + S.face * 4.5 * u, cyy = y - 3.4 * u - sipRaise;
    g.fillStyle = TT('#E9EFF3'); g.fillRect(cx2 - 1.2 * u, cyy, 2.4 * u, 2.4 * u);
    g.fillStyle = C.coffee; g.fillRect(cx2 - 1.2 * u, cyy, 2.4 * u, 0.8 * u);
    // speech bubble
    if (react && react.bubble) {
      var be = (performance.now() - react.t0) / 1000, bAlpha = 1;
      if (be < 0.18) bAlpha = be / 0.18; else if (be > react.dur - 0.4) bAlpha = Math.max(0, (react.dur - be) / 0.4);
      g.globalAlpha = bAlpha;
      var bx = x + S.face * 4.6 * u, by = top - 3.6 * u, label = react.bubble.text;
      if (label) {
        g.font = '600 ' + (3.2 * u) + 'px ui-monospace,Menlo,monospace'; g.textBaseline = 'middle';
        var tw = g.measureText(label).width, padx = 1.6 * u, bwid = tw + padx * 2, bhei = 4.4 * u;
        var bxx = (S.face > 0) ? bx - 1.2 * u : bx - bwid + 1.2 * u;
        rr(g, bxx, by - bhei, bwid, bhei, 2.2 * u); g.fillStyle = C.wb; g.fill();
        g.strokeStyle = 'rgba(19,26,31,.28)'; g.lineWidth = 1; g.stroke();
        g.fillStyle = 'rgba(19,26,31,.72)'; g.textAlign = 'left'; g.fillText(label, bxx + padx, by - bhei / 2);
      } else {
        rr(g, bx - 3.6 * u, by - 2.6 * u, 7.4 * u, 4.2 * u, 2.1 * u); g.fillStyle = C.wb; g.fill();
        g.strokeStyle = 'rgba(19,26,31,.28)'; g.lineWidth = 1; g.stroke();
        var on = Math.floor(be * 6) % 3;
        for (var i = 0; i < 3; i++) {
          g.fillStyle = (i <= on) ? 'rgba(19,26,31,.6)' : 'rgba(19,26,31,.22)';
          g.fillRect(bx - 2.2 * u + i * 1.9 * u, by - 0.6 * u, 1.1 * u, 1.1 * u);
        }
      }
      g.globalAlpha = 1;
    }
  }

  /* ---------- event → reaction table ---------- */
  var REACTIONS = {
    send: { dur: 1.8, face: 1, bubble: { text: 'on it' }, status: TT('#2E7D8A'), label: 'typing…' },
    reply: { dur: 2.4, face: 1, bubble: { dots: true }, status: TT('#6A7F78'), label: 'listening' },
    'needs-you': { dur: 2.6, face: 1, lookUp: 1, bubble: { text: '?' }, status: TT('#4FA0AC'), label: 'looking up' },
    open: { dur: 1.4, face: 1, status: TT('#6A7F78'), label: 'settling in' },
    preview: { dur: 1.8, face: 1, lookUp: 0.4, status: TT('#6A7F78'), label: 'glancing over' }
  };
  function setCap(status, label) {
    var cap = document.querySelector('.ch-nook .cap');
    if (cap) cap.innerHTML = '<span class="st" style="background:' + (status || TT('#6A7F78')) + '"></span><b>claude</b> · ' + (label || 'around');
  }
  function onEvent(type) {
    var r = REACTIONS[type]; if (!r) return;
    setCap(r.status, r.label);                     // caption/dot update always (even reduced-motion)
    if (reduced) return;                           // no animation under reduced-motion
    S.react = { type: type, t0: performance.now(), dur: r.dur, bubble: r.bubble };
    if (r.face !== undefined) S.face = r.face;
    S._lookTarget = r.lookUp || 0;
  }

  /* ---------- HiDPI canvas + auto re-fit ---------- */
  var cv = document.getElementById('nookCv'), g = null, cw = 0, chh = 0;
  function fit() {
    if (!cv) return;
    var d = window.devicePixelRatio || 1, rect = cv.getBoundingClientRect();
    cw = rect.width; chh = rect.height;
    if (cw < 1 || chh < 1) { g = null; return; }   // hidden overlay → 0 size, skip
    cv.width = Math.round(cw * d); cv.height = Math.round(chh * d);
    g = cv.getContext('2d'); g.setTransform(d, 0, 0, d, 0, 0); g.imageSmoothingEnabled = false;
    if (reduced) drawScene(g, cw, chh, 0);         // reduced: repaint the single static frame on resize
  }
  if (cv) {
    fit();
    // ResizeObserver catches the overlay show/hide (0 -> real size) without per-frame layout reads.
    if (window.ResizeObserver) { try { new ResizeObserver(fit).observe(cv); } catch (e) { /* */ } }
    window.addEventListener('resize', fit);
  }

  /* ---------- single rAF loop ---------- */
  var last = performance.now();
  function loop(now) {
    var dt = Math.min(0.05, (now - last) / 1000); last = now;
    if (!reduced && g) {
      S.breatheT += dt;
      S.nextBlink -= dt; if (S.blink > 0) { S.blink -= dt; } else if (S.nextBlink <= 0) { S.blink = 0.12; S.nextBlink = 2.5 + Math.random() * 4.5; }
      S.nextSip -= dt; if (S.sip > 0) { S.sip -= dt / 1.5; } else if (S.nextSip <= 0) { S.sip = 1.5; S.nextSip = 26 + Math.random() * 22; }
      S.lookUp += ((S._lookTarget || 0) - S.lookUp) * Math.min(1, dt * 6);
      if (S.react) { var e = (now - S.react.t0) / 1000; if (e >= S.react.dur) { S.react = null; S._lookTarget = 0; setCap(TT('#6A7F78'), 'around'); } }
      drawScene(g, cw, chh, now / 1000);
    }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);

  /* ---------- reduced-motion: static seated Claude ---------- */
  function setReduced(on) {
    reduced = on;
    if (on) { S.react = null; S.blink = 0; S.sip = 0; S.lookUp = 0; S.breatheT = 0; setCap(TT('#6A7F78'), 'around'); if (g) drawScene(g, cw, chh, 0); }
  }
  if (mq.addEventListener) mq.addEventListener('change', function (e) { setReduced(e.matches); });
  else if (mq.addListener) mq.addListener(function (e) { setReduced(e.matches); });

  window.ChannelLife = { onEvent: onEvent, setReduced: setReduced };
  if (reduced) setReduced(true);
})();
