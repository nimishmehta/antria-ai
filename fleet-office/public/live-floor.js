/* Live Floor — ported from "Live Floor.dc.html".
 *
 * One cabin per channel, laid out on an even grid. Each cabin has a whiteboard on
 * its left wall and a desk per crew member; the crew walk between desk and board,
 * two of them occasionally meet at it, and whoever is blocked stands still with a
 * "!" over their head. Nobody ever leaves their cabin.
 *
 *   const floor = new LiveFloor(rootEl, canvasEl);
 *   floor.onOpen = (id) => openChannel(id);
 *   floor.setData(cabins, selectedId);
 */
(function () {
  'use strict';

  const T = (hex) => (window.FOTheme ? window.FOTheme.tint(hex) : hex);

  class LiveFloor {
    constructor(root, canvas) {
      this._root = root; this._canvas = canvas;
      this.cabins = []; this.selected = null; this.onOpen = null;
      this.speed = 1;
      this._t = 0; this._scale = 1; this._hover = null; this._hoverKey = null;
      this.W = 1000; this.H = 520;
      this.agents = []; this.rooms = []; this.clickables = []; this.cabinRooms = [];
    }

    mount() {
      if (this._world) return;
      this.buildPalette(); this.buildRooms(); this.buildAgents(); this.buildBg();
      this._onResize = () => this.resize();
      window.addEventListener('resize', this._onResize);
      if (window.ResizeObserver && this._root) { this._ro = new ResizeObserver(this._onResize); this._ro.observe(this._root); }
      if (window.FOTheme) window.FOTheme.onChange(() => { this.buildPalette(); this.buildBg(); });
      if (document.fonts) document.fonts.ready.then(() => { this.buildBg(); }).catch(() => {});
      this._world = true;
      this.bindCanvas();
      this.resize();
      this.startLoop();
    }

    destroy() { cancelAnimationFrame(this._raf); this._raf = null; if (this._ro) this._ro.disconnect(); window.removeEventListener('resize', this._onResize); }

    setData(cabins, selected) {
      this.selected = selected == null ? this.selected : selected;
      const a = JSON.stringify(this.cabins || []), b = JSON.stringify(cabins || []);
      this.cabins = cabins || [];
      if (!this._world) return;
      if (a !== b) { this.buildRooms(); this.buildAgents(); this.buildBg(); }
    }
    select(id) { this.selected = id; }

    buildPalette() {
      this.C = { cream: T('#F1EEE8'), floor: T('#FAF8F5'), floor2: T('#FFFFFF'), wall: T('#D8D2C8'),
        ink: T('#1C1A18'), body: T('#6E7A4E'), eye: T('#1C1A18'), wb: T('#FFFFFF') };
    }

    startLoop() {
      if (this._raf) return;
      this._last = performance.now();
      const loop = (now) => {
        const c = this._canvas;
        if (!c || !c.isConnected) { this._raf = null; return; }
        this._raf = requestAnimationFrame(loop);
        if (document.hidden || (this._root && !this._root.offsetParent)) return;   // window or floor view hidden — idle
        let dt = (now - this._last) / 1000; this._last = now; if (dt > 0.05) dt = 0.05;
        this.update(dt * this.speed); this.render();
      };
      this._raf = requestAnimationFrame(loop);
    }

    bindCanvas() {
      const canvas = this._canvas;
      if (!canvas || canvas.__lfWired) return;
      canvas.__lfWired = true;
      canvas.addEventListener('mousemove', (e) => {
        const r = this.pick(e); const id = r ? r.key : null;
        if (id !== this._hoverKey) { this._hoverKey = id; this._hover = r; canvas.style.cursor = r ? 'pointer' : 'default'; }
      });
      canvas.addEventListener('mouseleave', () => { this._hoverKey = null; this._hover = null; });
      canvas.addEventListener('click', (e) => {
        const r = this.pick(e); if (!r) return;
        if (this.onOpen) this.onOpen(r.cabin.id);
      });
    }

    resize() {
      const canvas = this._canvas; if (!canvas) return;
      const c = this._root || canvas.parentElement; if (!c) return;
      const cw = Math.max(320, c.clientWidth - 16);
      // World width follows the container so the floor is never downscaled — at scale 1
      // the cabin nameplate and status line are drawn at their real, readable size.
      if (this._world && !this._resizing) {
        const target = Math.round(Math.max(620, Math.min(1500, cw)));
        if (Math.abs(target - this.W) > 8) {
          this._resizing = true; this.W = target;
          this.buildRooms(); this.remapAgents(); this.buildBg();
          this._resizing = false;
        }
      }
      const s = Math.max(0.12, Math.min(cw / this.W, 1));
      this._scale = s;
      canvas.style.width = (this.W * s) + 'px'; canvas.style.height = (this.H * s) + 'px';
      const dpr = Math.min(2.5, window.devicePixelRatio || 1);
      const px = Math.max(1, Math.round(this.W * s * dpr)), py = Math.max(1, Math.round(this.H * s * dpr));
      if (canvas.width !== px || canvas.height !== py) { canvas.width = px; canvas.height = py; }
      const ctx = canvas.getContext('2d');
      ctx.setTransform(px / this.W, 0, 0, py / this.H, 0, 0);
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
      this.ctx = ctx;
      const ss = Math.max(2, Math.min(4, Math.ceil(s * dpr * 1.05)));
      if (this._world && ss !== this._bgSS) { this._bgSS = ss; this.buildBg(); }
    }

    pick(e) {
      const b = this._canvas.getBoundingClientRect();
      const x = (e.clientX - b.left) / this._scale, y = (e.clientY - b.top) / this._scale;
      return this.clickables.find((r) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) || null;
    }

    cabinList() {
      const list = this.cabins;
      return (Array.isArray(list) && list.length) ? list : [
        { id: '__none', label: 'no channels yet', color: T('#6E7A4E'), status: 'HIT ＋ NEW TASK', crew: [] },
      ];
    }

    // One cabin per channel, all the same size, laid out on an even grid.
    buildRooms() {
      const W = this.W, pad = 22, gap = 13, headY = 42;
      const cabins = this.cabinList(), n = cabins.length;
      // Columns come from available width, not cabin count: a cabin narrower than
      // ~250px cannot show its channel name, so drop to fewer columns instead.
      const fits = (c) => (W - pad * 2 - gap * (c - 1)) / c >= 250;
      let cols = Math.min(n, 3);
      while (cols > 1 && !fits(cols)) cols--;
      const rows = Math.ceil(n / cols);
      const cw = (W - pad * 2 - gap * (cols - 1)) / cols;

      // Seats live in a fixed band below the label, sized for the people — not for the
      // room's width — so cabins never squeeze heads into the nameplate.
      const LABEL = 48, FIRST = 106, PITCH = 60;
      const crewOf = (cb) => Math.max(1, Math.min(4, (cb.crew || []).length));
      const deskCols = (cb) => (crewOf(cb) >= 3 ? 2 : 1);
      const rowsOf = (cb) => Math.ceil(crewOf(cb) / deskCols(cb));
      const maxRows = Math.max.apply(null, cabins.map(rowsOf));
      const rh = Math.max(152, FIRST + (maxRows - 1) * PITCH + 38);
      const prevH = this.H;
      this.H = headY + rows * rh + (rows - 1) * gap + pad;

      const rooms = [], clickables = [];
      cabins.forEach((cb, i) => {
        const col = i % cols, row = Math.floor(i / cols);
        const x = pad + col * (cw + gap), y = headY + row * (rh + gap);
        const r = { key: 'cab' + i, kind: 'cabin', cabin: cb, name: cb.label, c: cb.color || T('#6E7A4E'),
          x, y, w: cw, h: rh, cx: x + cw / 2, cy: y + rh / 2 };
        r.board = { x: x + 18, y: y + LABEL + 10, w: 11, h: Math.max(56, rh - LABEL - 46) };

        const crewN = crewOf(cb), dcols = deskCols(cb), drows = Math.ceil(crewN / dcols);
        const dw = dcols === 2 ? Math.min(70, (cw - 50) / 2 - 5) : Math.min(74, cw - 52);
        const xs = dcols === 2 ? [x + 34 + dw / 2, x + 34 + dw + 10 + dw / 2] : [x + 34 + (cw - 44 - dw) / 2 + dw / 2];
        const startY = y + FIRST + (drows === 1 ? 12 : 0);
        const desks = [];
        for (let k = 0; k < crewN; k++) {
          const rr = Math.floor(k / dcols), cc = k % dcols;
          desks.push({ w: dw, seat: { x: xs[cc], feetY: startY + rr * PITCH } });
        }
        r.desks = desks;
        r.boardSpots = [
          { x: x + Math.min(56, cw * 0.26), feetY: y + FIRST - 14, look: { x: x, y: y + rh * 0.5 } },
          { x: x + Math.min(56, cw * 0.26) + 26, feetY: y + rh - 32, look: { x: x, y: y + rh * 0.5 } },
        ].map((s) => Object.assign({}, s, { taken: null }));
        rooms.push(r); clickables.push(r);
      });

      this.rooms = rooms; this.clickables = clickables; this.cabinRooms = rooms;
      if (prevH !== this.H) this.resize();
    }

    buildAgents() {
      const agents = []; let id = 0;
      this.cabinRooms.forEach((room) => {
        const crew = (room.cabin.crew || []).slice(0, 4);
        crew.forEach((m, i) => {
          const desk = room.desks[i % room.desks.length];
          const ini = String(m.initials || 'XX').toUpperCase();
          agents.push({ id: id++, initials: m.initials || '', kind: m.kind || 'busy', teamColor: room.c, ownColor: m.fg || null,
            home: room, homeDesk: desk, room, pos: { x: desk.seat.x, y: desk.seat.feetY },
            path: [], walking: false, walkT: Math.random() * 4, face: 1,
            activity: 'desk', dwell: 4 + Math.random() * 10, pendingDwell: 8,
            mark: (ini.charCodeAt(0) + (ini.charCodeAt(1) || 65) * 3) % 8,
            spot: null, lookAt: null, event: false, seated: true });
        });
      });
      this.agents = agents;
      this.meeting = null; this.nextMeeting = this._t + 18 + Math.random() * 14;
      // whoever is presenting or waiting stands at their own cabin whiteboard
      agents.filter((a) => a.kind === 'away').forEach((a) => {
        const b = a.home.boardSpots.find((s) => !s.taken);
        if (b) { b.taken = 1; a.spot = b; a.activity = 'board'; a.lookAt = b.look; a.pendingDwell = 20 + Math.random() * 10;
          a.pos = { x: b.x, y: b.feetY }; a.seated = false; }
      });
    }

    // A width change rebuilds the rooms; people keep their identity and re-seat.
    remapAgents() {
      if (!this.agents || !this.agents.length) return this.buildAgents();
      let i = 0, ok = true;
      this.cabinRooms.forEach((room) => {
        (room.cabin.crew || []).slice(0, 4).forEach((m, j) => {
          const a = this.agents[i++]; if (!a) { ok = false; return; }
          const desk = room.desks[j % room.desks.length];
          a.home = room; a.homeDesk = desk; a.room = room; a.teamColor = room.c;
          a.spot = null; a.event = false; a.path = []; a.lookAt = null;
          a.activity = 'desk'; a.seated = true; a.face = 1;
          a.pos = { x: desk.seat.x, y: desk.seat.feetY };
          a.dwell = 4 + Math.random() * 9;
        });
      });
      if (!ok || i !== this.agents.length) return this.buildAgents();
      this.meeting = null; this.nextMeeting = this._t + 18 + Math.random() * 12;
    }

    free(a) { if (a.spot) { a.spot.taken = null; a.spot = null; } }

    // Nobody leaves their cabin: the only move is desk to whiteboard and back.
    routeTo(a, target) {
      a.path = [{ x: target.x, y: target.feetY !== undefined ? target.feetY : target.y }];
      a.seated = false;
    }

    chooseNext(a) {
      if (a.event) return;
      if (a.kind === 'blocked') { a.dwell = 10; return; }
      if (a.activity === 'desk') {
        const stay = a.kind === 'busy' ? 0.82 : 0.6;
        if (Math.random() < stay) { a.dwell = 10 + Math.random() * 12; return; }
        const b = a.home.boardSpots.find((s) => !s.taken);
        if (!b) { a.dwell = 8; return; }
        b.taken = 1; a.spot = b; a.activity = 'board'; a.lookAt = b.look;
        a.pendingDwell = 9 + Math.random() * 9; this.routeTo(a, b);
      } else {
        this.free(a);
        a.activity = 'desk'; a.lookAt = null; a.pendingDwell = 12 + Math.random() * 12;
        this.routeTo(a, a.homeDesk.seat);
      }
    }

    startMeeting() {
      const rooms = this.cabinRooms.filter((r) => (r.cabin.crew || []).length > 1);
      if (!rooms.length) return;
      const room = rooms[(Math.random() * rooms.length) | 0];
      const members = this.agents.filter((a) => a.home === room && a.kind !== 'blocked').slice(0, 2);
      if (members.length < 2) return;
      members.forEach((m, i) => {
        this.free(m); m.event = true;
        const s = room.boardSpots[i % room.boardSpots.length];
        s.taken = 1; m.spot = s; m.activity = 'board'; m.lookAt = s.look; m.pendingDwell = 9999;
        this.routeTo(m, s);
      });
      this.meeting = { until: this._t + 12 + Math.random() * 8, members, room };
    }
    endMeeting() {
      if (!this.meeting) return;
      this.meeting.members.forEach((m) => {
        m.event = false; this.free(m);
        m.activity = 'desk'; m.lookAt = null; m.pendingDwell = 10 + Math.random() * 10;
        this.routeTo(m, m.homeDesk.seat);
      });
      this.meeting = null; this.nextMeeting = this._t + 26 + Math.random() * 20;
    }

    update(dt) {
      this._t += dt; const t = this._t;
      if (!this.meeting && t > this.nextMeeting) this.startMeeting();
      if (this.meeting && t > this.meeting.until) this.endMeeting();
      const spd = 62;
      for (const a of this.agents) {
        if (a.path.length) {
          a.walking = true; a.seated = false;
          const tp = a.path[0]; const dx = tp.x - a.pos.x, dy = tp.y - a.pos.y; const d = Math.hypot(dx, dy) || 1;
          const step = spd * dt;
          if (d <= step) { a.pos.x = tp.x; a.pos.y = tp.y; a.path.shift(); if (!a.path.length) this.arrive(a); }
          else { a.pos.x += dx / d * step; a.pos.y += dy / d * step; if (dx > 1) a.face = 1; else if (dx < -1) a.face = -1; a.walkT += dt; }
        } else {
          a.walking = false;
          if (a.lookAt) a.face = a.lookAt.x >= a.pos.x ? 1 : -1;
          if (!a.event) { a.dwell -= dt; if (a.dwell <= 0) this.chooseNext(a); }
        }
      }
    }
    arrive(a) {
      a.walking = false; a.dwell = a.pendingDwell;
      if (a.lookAt) a.face = a.lookAt.x >= a.pos.x ? 1 : -1;
      if (a.activity === 'desk') { a.seated = true; a.face = 1; }
    }

    buildBg() {
      if (!this.C) return;
      const W = this.W, H = this.H, ss = this._bgSS || 2, C = this.C;
      const bg = document.createElement('canvas'); bg.width = Math.round(W * ss); bg.height = Math.round(H * ss);
      const g = bg.getContext('2d'); g.scale(ss, ss);
      g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
      g.textBaseline = 'middle';
      g.fillStyle = C.cream; g.fillRect(0, 0, W, H);
      this.rooms.forEach((r) => this.drawRoom(g, r));
      g.font = '700 13px "IBM Plex Mono",monospace'; g.fillStyle = 'rgba(28,26,24,.42)';
      g.fillText('ONE CABIN PER CHANNEL', 24, 24);
      g.font = '500 12px "IBM Plex Mono",monospace'; g.fillStyle = 'rgba(28,26,24,.28)';
      g.textAlign = 'right'; g.fillText('click a cabin to walk in', W - 24, 24); g.textAlign = 'left';
      this._bg = bg;
    }

    drawRoom(g, r) {
      const C = this.C;
      g.fillStyle = C.floor2; this.rr(g, r.x, r.y, r.w, r.h, 6); g.fill();
      g.strokeStyle = C.wall; g.lineWidth = 1.6; this.rr(g, r.x + 0.8, r.y + 0.8, r.w - 1.6, r.h - 1.6, 6); g.stroke();

      // whiteboard on the left wall
      g.fillStyle = C.wb; g.fillRect(r.board.x - 5, r.board.y, r.board.w + 5, r.board.h);
      g.strokeStyle = C.wall; g.lineWidth = 1.4; g.strokeRect(r.board.x - 5, r.board.y, r.board.w + 5, r.board.h);
      g.strokeStyle = r.c; g.lineWidth = 1.6; g.beginPath();
      g.moveTo(r.board.x - 1, r.board.y + r.board.h * 0.26); g.lineTo(r.board.x + r.board.w - 3, r.board.y + r.board.h * 0.32);
      g.moveTo(r.board.x - 1, r.board.y + r.board.h * 0.62); g.lineTo(r.board.x + r.board.w - 5, r.board.y + r.board.h * 0.58);
      g.stroke();

      // nameplate: a dot in the cabin colour, the channel in ink, status beneath
      g.fillStyle = r.c; g.beginPath(); g.arc(r.x + 20, r.y + 22, 4, 0, 7); g.fill();
      // step the name down two sizes before ever cutting it
      const nm = '#' + r.name, room = r.w - 62;
      let size = 14;
      g.font = '700 14px "IBM Plex Mono",monospace';
      while (size > 11 && g.measureText(nm).width > room) { size--; g.font = '700 ' + size + 'px "IBM Plex Mono",monospace'; }
      let out = nm;
      while (out.length > 4 && g.measureText(out).width > room) out = out.slice(0, -2) + '…';
      g.fillStyle = 'rgba(28,26,24,.82)';
      g.fillText(out, r.x + 31, r.y + 22.5);
      if (r.cabin.status) {
        g.font = '700 11px "IBM Plex Mono",monospace';
        g.fillStyle = r.cabin.live === 'help' ? T('#A8563A') : 'rgba(28,26,24,.38)';
        g.fillText(r.cabin.status, r.x + 31, r.y + 40);
      }
    }

    rr(g, x, y, w, h, r) { r = Math.min(r, w / 2, h / 2); g.beginPath();
      g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
      g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath(); }

    render() {
      const g = this.ctx; if (!g) return;
      const W = this.W, H = this.H;
      g.clearRect(0, 0, W, H);
      if (this._bg) g.drawImage(this._bg, 0, 0, W, H);

      const sel = this.selected;
      this.cabinRooms.forEach((r) => {
        if (r.cabin.id !== sel) return;
        g.strokeStyle = r.c; g.lineWidth = 2.4; this.rr(g, r.x + 2, r.y + 2, r.w - 4, r.h - 4, 6); g.stroke();
      });
      this.cabinRooms.forEach((r) => this.drawLive(g, r));
      const hv = this._hover;
      if (hv) {
        g.fillStyle = 'rgba(28,26,24,.035)'; this.rr(g, hv.x, hv.y, hv.w, hv.h, 6); g.fill();
        g.strokeStyle = hv.c || T('#1C1A18'); g.lineWidth = 2.4; this.rr(g, hv.x + 2, hv.y + 2, hv.w - 4, hv.h - 4, 6); g.stroke();
      }

      const list = this.agents.slice().sort((a, b) => a.pos.y - b.pos.y);
      for (const a of list) this.drawPerson(g, a);
      for (const r of this.cabinRooms) for (const d of r.desks) this.drawDesk(g, d);
      for (const a of list) this.drawAlert(g, a);
      for (const a of list) this.drawTag(g, a);
    }

    drawDesk(g, d) {
      const w = Math.max(44, d.w || 72);
      const tb = { x: d.seat.x - w / 2, y: d.seat.feetY - 10, w, h: 21 };
      g.fillStyle = T('#DAD3C6'); g.fillRect(tb.x, tb.y, tb.w, tb.h);
      g.fillStyle = T('#CBC3B4'); g.fillRect(tb.x, tb.y + tb.h - 5, tb.w, 5);
      const lw = Math.min(28, w * 0.44), lx = tb.x + tb.w / 2 - lw / 2, ly = tb.y + 3;
      g.fillStyle = T('#2A2724'); g.fillRect(lx, ly, lw, 15);
      g.fillStyle = T('#A8B194'); g.fillRect(lx + 3, ly + 3, lw * 0.32, 3);
      g.fillStyle = T('#D8D2C8'); g.fillRect(lx + lw * 0.54, ly + 3, lw * 0.32, 2); g.fillRect(lx + 3, ly + 8, lw * 0.64, 2);
      g.fillStyle = T('#8A857D'); g.fillRect(lx - 3, ly + 15, lw + 6, 3);
    }

    liveColor(st) {
      return st === 'help' ? T('#A8563A') : st === 'delivered' ? T('#4F7A52') : st === 'working' ? T('#6E7A4E') : null;
    }

    // Only the cabin that needs the founder pulses. Everything else sits still.
    drawLive(g, r) {
      const st = r.cabin.live, col = this.liveColor(st);
      if (!col) return;
      const x = r.x + r.w - 22, y = r.y + 22;
      if (st === 'help') {
        const p = (this._t % 1.9) / 1.9;
        g.globalAlpha = (1 - p) * 0.32; g.fillStyle = col;
        g.beginPath(); g.arc(x, y, 4.5 + p * 10, 0, 7); g.fill(); g.globalAlpha = 1;
      }
      g.fillStyle = col; g.beginPath(); g.arc(x, y, 4.6, 0, 7); g.fill();
      if (st === 'delivered') {
        g.strokeStyle = T('#FFFFFF'); g.lineWidth = 1.5; g.lineCap = 'round'; g.beginPath();
        g.moveTo(x - 2.1, y + 0.2); g.lineTo(x - 0.6, y + 1.8); g.lineTo(x + 2.3, y - 1.9); g.stroke();
      }
    }

    drawTag(g, a) {
      if (!a.initials) return;
      // the "!" bubble is the actionable signal; never crowd it with the chip
      if (a.kind === 'blocked' && !a.walking) return;
      // initials only where the founder is looking, so cabins stay quiet
      const hv = this._hover;
      if (!(a.kind === 'blocked' || (hv && hv.cabin === a.home.cabin) || a.home.cabin.id === this.selected)) return;
      g.font = '700 10px "IBM Plex Mono",monospace'; g.textAlign = 'center'; g.textBaseline = 'middle';
      const w = g.measureText(a.initials).width + 9, cy = a.pos.y + 27;
      g.fillStyle = 'rgba(255,255,255,.66)'; this.rr(g, a.pos.x - w / 2, cy - 7, w, 14, 4); g.fill();
      g.fillStyle = 'rgba(28,26,24,.5)'; g.fillText(a.initials, a.pos.x, cy + 0.5);
      g.textAlign = 'left';
    }

    mixHex(a, b, t) {
      const p = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
      const A = p(a), B = p(b);
      return '#' + A.map((v, i) => Math.round(v + (B[i] - v) * t).toString(16).padStart(2, '0')).join('');
    }

    drawPerson(g, a) {
      const x = a.pos.x, feetY = a.pos.y, walking = a.walking, seated = a.seated;
      const tone = a.teamColor || T('#6E7A4E');
      const headTone = a.ownColor || tone;
      const tt = this._t + a.id * 1.7;
      const rest = seated ? 23 : 27;
      const lift = Math.sin(tt * 0.9) * 1.4 + (walking ? Math.sin(tt * 4.6) * 0.6 : 0);
      const hcy = feetY - rest + lift;
      const rx = 12.4, ry = 13.2, dir = a.face >= 0 ? 1 : -1;

      const h = feetY - hcy;
      const sw = 11.6 - (h - rest) * 0.14, sa = 0.105 - (h - rest) * 0.004;
      g.fillStyle = `rgba(28,26,24,${Math.max(0.05, sa).toFixed(3)})`;
      g.beginPath(); g.ellipse(x, feetY + 3, Math.max(7, sw), Math.max(2, sw * 0.29), 0, 0, 7); g.fill();

      const k = a.mark % 8;
      const body = this.mixHex(headTone, '#FFFFFF', .56), hiC = this.mixHex(body, '#FFFFFF', .34),
        shadeC = this.mixHex(body, headTone, .34), deep = this.mixHex(body, headTone, .72),
        midC = this.mixHex(body, headTone, .52), ink = this.mixHex(headTone, '#141210', .62);
      const hcx = x, S = rx / 9.6;

      if (k === 4) { g.strokeStyle = ink; g.lineWidth = 2.4 * S; g.beginPath();
        g.arc(hcx, hcy, rx + 2 * S, Math.PI * 1.06, Math.PI * 1.94); g.stroke(); }

      // Flat solid head with a crisp shade crescent (no cloudy gradient), firm ink ring.
      g.fillStyle = body; g.beginPath(); g.ellipse(hcx, hcy, rx, ry, 0, 0, 7); g.fill();
      g.save(); g.beginPath(); g.ellipse(hcx, hcy, rx, ry, 0, 0, 7); g.clip();
      g.fillStyle = shadeC; g.beginPath(); g.ellipse(hcx + rx * 0.34, hcy + ry * 0.4, rx, ry, 0, 0, 7); g.fill();
      g.restore();
      g.strokeStyle = 'rgba(28,26,24,.65)'; g.lineWidth = 1.4; g.beginPath(); g.ellipse(hcx, hcy, rx, ry, 0, 0, 7); g.stroke();

      if (k === 3 || k === 6) {
        g.fillStyle = deep; g.beginPath(); g.ellipse(hcx, hcy - 1 * S, rx * 0.99, ry * 0.84, 0, Math.PI, 0); g.fill();
        if (k === 3) { g.beginPath(); g.ellipse(hcx - rx * 0.78, hcy + 2.2 * S, 2.5 * S, 5 * S, 0, 0, 7); g.fill();
          g.beginPath(); g.ellipse(hcx + rx * 0.78, hcy + 2.2 * S, 2.5 * S, 5 * S, 0, 0, 7); g.fill(); }
        else { g.beginPath(); g.arc(hcx, hcy - ry * 0.94, 3.2 * S, 0, 7); g.fill(); }
      }
      if (k === 2) {
        g.fillStyle = deep; g.beginPath(); g.ellipse(hcx, hcy - 0.4 * S, rx * 0.99, ry * 0.78, 0, Math.PI, 0); g.fill();
        g.beginPath(); g.ellipse(hcx + dir * rx * 0.74, hcy - 1.6 * S, rx * 0.6, 2.1 * S, 0, 0, 7); g.fill();
        g.beginPath(); g.arc(hcx, hcy - ry * 0.74, 1.4 * S, 0, 7); g.fill();
      }
      if (k === 5) {
        g.save(); g.beginPath(); g.ellipse(hcx, hcy, rx, ry, 0, 0, 7); g.clip();
        g.fillStyle = midC; g.beginPath(); g.ellipse(hcx, hcy + ry * 0.6, rx * 0.88, ry * 0.6, 0, 0, 7); g.fill(); g.restore();
      }

      const cyc = 5.2 + k * 0.55, ph = tt % cyc, open = ph <= cyc - 0.16;
      const gz = Math.sin(tt * 0.42) * 1.1 * S + (walking ? dir * 1.2 * S : 0);
      const eyeY = hcy + 1.6 * S, ex = 3.7 * S;
      g.fillStyle = ink;
      for (const sgn of [-1, 1]) {
        g.beginPath(); g.ellipse(hcx + sgn * ex + gz, eyeY, 1.7 * S, open ? 1.85 * S : 0.32, 0, 0, 7); g.fill();
      }

      if (k === 1) {
        g.strokeStyle = ink; g.lineWidth = 1.1 * S;
        for (const sgn of [-1, 1]) { g.beginPath(); g.arc(hcx + sgn * ex + gz * 0.4, eyeY, 3.1 * S, 0, 7); g.stroke(); }
        g.beginPath(); g.moveTo(hcx - 1.1 * S + gz * 0.4, eyeY); g.lineTo(hcx + 1.1 * S + gz * 0.4, eyeY); g.stroke();
      }
      if (k === 4) {
        g.fillStyle = ink;
        this.rr(g, hcx - rx - 2.2 * S, hcy - 1.8 * S, 4.6 * S, 7.2 * S, 2.1 * S); g.fill();
        this.rr(g, hcx + rx - 2.4 * S, hcy - 1.8 * S, 4.6 * S, 7.2 * S, 2.1 * S); g.fill();
        g.strokeStyle = ink; g.lineWidth = 1.1 * S; g.beginPath();
        g.moveTo(hcx + dir * (rx - 0.6 * S), hcy + 3.2 * S);
        g.quadraticCurveTo(hcx + dir * (rx + 3.2 * S), hcy + 6.6 * S, hcx + dir * 4.4 * S, hcy + 7.6 * S); g.stroke();
        g.beginPath(); g.arc(hcx + dir * 4.2 * S, hcy + 7.8 * S, 1.3 * S, 0, 7); g.fill();
      }
    }

    // Own pass, drawn after the desks so the founder's one actionable signal is never occluded.
    drawAlert(g, a) {
      if (a.kind !== 'blocked' || a.walking) return;
      const bx = a.pos.x + a.face * 16, by = a.pos.y - 40;
      g.fillStyle = T('#FFFFFF'); this.rr(g, bx - 8.5, by - 8.5, 17, 14, 6.5); g.fill();
      g.strokeStyle = T('#A8563A'); g.lineWidth = 1.5; g.stroke();
      g.fillStyle = T('#A8563A');
      g.fillRect(bx - 1.3, by - 4.6, 2.6, 5.2); g.fillRect(bx - 1.3, by + 2.2, 2.6, 2.6);
    }
  }

  window.LiveFloor = LiveFloor;
})();
