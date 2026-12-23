// Fig 1. The whole path of a task, as an assembly line: ask, staff, build, check, hand over.
import { k, machine } from "./common.mjs";

const PL = { x: -236, y: -88, w: 472, d: 178, r: 9 };
const m = machine({ height: 440, azimuth: 62, pad: 24, headroom: 8, points: [...k.boxCorners(PL, -15, 0), [-150, -70, 44], [140, -20, 62], [225, -80, 20]] });
const { P, L, D, box, cyl, text, byDepth, move, plate, tag, belt, file, tray, trayFront, knob, front } = m;
const Z = 20, BY = -14, BW = 28;
const main = belt(-184, 172, BY, BW, Z, { legs: 7 });
const back = belt(-84, 120, 30, 14, 12, { legs: 5, pitch: 6 });

// Station 1: the in-tray, one plain request on top.
const inTray = tray(-224, -26, 0, 34, 46, 9) + [0, 1, 2, 3].map((i) => box(-219 + (i % 2), -20 + (i % 3) * 0.6, 1.6 + i * 1.5, 24, 34, 1.4, { tone: "lo", crease: "none" }, 0.8, 0)).join("")
  + L([-12, -7, -2, 3].map((y, i) => k.lineOnTop([-215, y], [i === 3 ? -206 : -199, y], 7.5, P)).join(""), "mid", { free: true }) + trayFront(-224, -26, 0, 34, 46, 9);

// Station 2: the staffing file. Twenty cards, one per role; the picked team stands proud.
const team = new Set([3, 8, 12, 17]);
function roster() {
  const x0 = -176, y = -66, w = 92, d = 30;
  const out = [box(x0 - 3, y - 3, 0, w + 6, d + 6, 3, { tone: "mid" }, 2), box(x0, y, 3, w, 2, 15), box(x0, y + 2, 3, 2, d - 4, 15)];
  for (let i = 0; i < 20; i++) {
    const x = x0 + 5 + i * 4.25, up = team.has(i);
    const card = box(x, y + 3.2, 4, 1.3, d - 6.4, 19, { tone: up ? "hi" : "lo", crease: "none", lit: up }, 0.4, 0) + box(x, y + 5 + (i % 4) * 5, 23, 1.3, 5, 3.4, { tone: up ? "hi" : "lo", crease: "none", lit: up }, 0.4, 0);
    out.push(up ? `<g class="pick" style="animation-delay:${[...team].indexOf(i) * 0.25}s">${card}</g>` : card);
  }
  out.push(box(x0 + w - 2, y + 2, 3, 2, d - 4, 15), box(x0, y + d - 2, 3, w, 2, 15));
  out.push(front(x0 + w / 2, y + d, 11.4, "20 ROLES", 5.6, "mid"), D([[x0 + 5, y + d, 13.4], [x0 + w - 5, y + d, 13.4]], 0.8));
  return out.join("");
}

// Station 3: four benches. Same desk, different specialist.
function bench(x, kind) {
  const y = -70, w = 36, d = 26, out = [];
  for (const [lx, ly] of k.corners({ x, y, w, d }, 3)) out.push(cyl(lx, ly, 0, 1.5, 14, { crease: "none" }));
  out.push(box(x, y, 14, w, d, 2.4, { tone: "mid" }, 1.6));
  out.push(cyl(x + 5, y + 5, 16.4, 2.6, 1, { tone: "lo" }) + cyl(x + 5, y + 5, 17.4, 0.8, 15, { crease: "none" }) + box(x + 3, y + 3.4, 32, 11, 3.2, 2, {}, 1));
  out.push(box(x + 12, y + 4, 16.4, 18, 1.4, 13, { tone: "hi" }, 0.6, 0), box(x + 12, y + 6, 16.4, 18, 10, 1, { tone: "mid" }, 0.8, 0));
  const face = (px, pz) => m.at(x + 12 + px, y + 5.4, 16.4 + pz);
  const line = (a, b, tone = "mid") => L(k.pathOf([face(...a), face(...b)]), tone, { free: true });
  if (kind === "code") out.push(line([3, 10], [9, 10]), line([5, 7.5], [14, 7.5]), line([3, 5], [11, 5]));
  if (kind === "draw") out.push(L(k.pathOf([face(3, 3), face(8, 10), face(13, 3)], true), "mid"), L(k.pathOf([face(11, 7), face(15, 7), face(15, 10.5), face(11, 10.5)], true), "mid"));
  if (kind === "count") out.push(...[4, 7, 5.5, 9].map((h, i) => L(k.pathOf([face(3 + i * 3.4, 2.5), face(3 + i * 3.4, h + 1.5), face(5 + i * 3.4, h + 1.5), face(5 + i * 3.4, 2.5)], true), "mid")));
  if (kind === "write") out.push(line([3, 10.5], [15, 10.5]), line([3, 8], [15, 8]), line([3, 5.5], [15, 5.5]), line([3, 3], [9, 3]));
  out.push(L([8, 10, 12, 14].map((dy) => k.lineOnTop([x + 14, y + dy], [x + 28, y + dy], 17.4, P)).join(""), "faint", { free: true }));
  out.push(cyl(x + 6, y + 19, 16.4, 2.2, 4, { tone: "lo" }));
  out.push(cyl(x + 20, y + 34, 0, 5, 1.4, { tone: "lo" }) + cyl(x + 20, y + 34, 1.4, 1.2, 6, { crease: "none" }) + cyl(x + 20, y + 34, 7.4, 6, 2.4, {}, 0.5));
  return out.join("");
}

// Station 4: the inspection gate over the belt.
const GX = 112;
const gateBack = box(GX, BY - 12, 0, 34, 7, 46) + L([12, 34].map((z) => k.sideSeam({ x: GX, y: BY - 12, w: 34, d: 7, r: 1.2 }, z, P, 4)).join(""), "faint");
const gateFront = box(GX, BY + BW + 5, 0, 34, 7, 46) + L([12, 34].map((z) => k.sideSeam({ x: GX, y: BY + BW + 5, w: 34, d: 7, r: 1.2 }, z, P, 4)).join(""), "faint") + D([[GX + 6, BY + BW + 12, 40], [GX + 28, BY + BW + 12, 40], [GX + 6, BY + BW + 12, 6], [GX + 28, BY + BW + 12, 6]], 0.8);
const probes = [0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => [GX + 7 + i * 10, BY + 5 + j * 9]));
const probeTips = `<g class="dip">${byDepth(probes.map(([x, y]) => [[x, y, 0], cyl(x, y, 31, 1.2, 15, { crease: "none" }) + cyl(x, y, 30, 2.2, 1.6, { tone: "hi", crease: "none" })]))}</g>`;
const gateTop = box(GX - 2, BY - 14, 46, 38, BW + 28, 7, { tone: "hi" }, 2, 0.8) + byDepth(probes.map(([x, y]) => [[x, y, 0], cyl(x, y, 53, 2.4, 2.4, { crease: "none" })]));

// Station 5: the desk. Finished files, squared up.
const outTray = tray(180, -26, 0, 46, 50, 7, { tone: "hi" }) + [0, 1, 2].map((i) => box(187, -18, 1.6 + i * 3.2, 30, 34, 3, { tone: "hi", className: "t-olive" }, 1, 0.3)).join("")
  + L([-11, -6, -1, 4, 9].map((y, i) => k.lineOnTop([192, y], [i === 4 ? 203 : 211, y], 11.2, P)).join(""), "mid", { free: true }) + trayFront(180, -26, 0, 46, 50, 7, { tone: "hi" });

// In front: the supervisor's clock and the memory file.
const CX = 178, CY = 52;
const clock = cyl(CX, CY, 0, 17, 9, { tone: "hi" }, 0.8) + L(k.knurl(CX, CY, 17, 1, 5, 64, P)) + L(k.ring(CX, CY, 14.6, 9, P, 48))
  + (() => { const t = k.radialTicks(CX, CY, 14.6, 20, 5, 9, [1.8, 3.6], P); return L(t.minor) + L(t.major, "mid"); })()
  + `<g transform="${k.topMatrix([CX, CY], 9, P)}"><path class="hand" d="M0 3V-12"/></g>` + cyl(CX, CY, 9, 1.8, 1.4, { tone: "hi", crease: "none" });
const MX = -178, MY = 40;
const memory = box(MX - 3, MY - 3, 0, 52, 32, 3) + box(MX, MY, 3, 46, 2, 13) + box(MX, MY + 2, 3, 2, 22, 13)
  + [0, 1, 2, 3, 4, 5, 6, 7].map((i) => box(MX + 5 + i * 5, MY + 3, 4, 1.4, 20, 15 + (i % 3) * 1.6, { tone: i === 5 ? "hi" : "lo", crease: "none" }, 0.4, 0)).join("")
  + box(MX + 44, MY + 2, 3, 2, 22, 13) + box(MX, MY + 24, 3, 46, 2, 13) + box(MX + 9, MY + 26, 6.4, 28, 0.8, 7, { tone: "mid", crease: "none" }, 0.4, 0) + front(MX + 23, MY + 26.8, 8.6, "MEMORY", 4.4, "mid");

// The founder's stop button: a mushroom head on a box, and it always wins.
const stop = box(40, 50, 0, 26, 22, 9, { tone: "mid" }, 2, 0.6) + D([[43, 53, 9], [63, 53, 9], [43, 69, 9], [63, 69, 9]], 0.7) + cyl(53, 61, 9, 6.4, 1.6, { tone: "lo" }) + cyl(53, 61, 10.6, 4, 3, { crease: "none" }) + cyl(53, 61, 13.6, 7.6, 3.4, { tone: "hi", className: "t-ink" }, 1)
  + front(53, 72, 3, "STOP", 4.6, "mid");

const rider = (cls, svg) => `<g class="ride ${cls}">${svg}</g>`;
const T = 14;
export default {
  name: "office-line",
  render: m.card({
    fig: "Fig 1", title: "The office line", left: "one plain request in", right: "one checked file out",
    label: "An assembly line seen from above. A request leaves an in-tray, passes a card file of twenty roles with four cards raised, passes four specialist benches, goes through an inspection gate and lands in an out-tray. A return belt runs from the gate back to the benches. A clock and a memory file stand in front.",
    css: `
.hand{fill:none;stroke:var(--anatomy-lit);stroke-width:1.8px;stroke-linecap:round;animation:sweep 20s linear infinite}
@keyframes sweep{to{transform:rotate(360deg)}}
.pick{animation:pick ${T}s cubic-bezier(.32,.72,0,1) infinite both;transform:${move(0, 0, 9)}}
@keyframes pick{0%,4%{transform:none}10%,86%{transform:${move(0, 0, 9)}}94%,100%{transform:none}}
.ride{animation:ride ${T}s cubic-bezier(.45,.05,.4,1) infinite both}
@keyframes ride{0%{transform:${move(-180, 0, 0)};opacity:0}4%{opacity:1}14%,20%{transform:${move(-130, 0, 0)}}34%,46%{transform:${move(0, 0, 0)}}62%,76%{transform:${move(118, 0, 0)}}90%{transform:${move(146, 0, 0)};opacity:1}95%,100%{transform:${move(152, 0, 0)};opacity:0}}
.dip{animation:dip ${T}s ease-in-out infinite both}
@keyframes dip{0%,62%{transform:none}66%,72%{transform:${move(0, 0, -5)}}76%,100%{transform:none}}`,
    body: [
      plate(PL),
      byDepth([[[-130, -50, 0], roster()], [[-58, -50, 0], bench(-74, "write")], [[-14, -50, 0], bench(-31, "draw")], [[28, -50, 0], bench(12, "count")], [[70, -50, 0], bench(55, "code")]]),
      gateBack, inTray, main.back, rider("a", file(0, -8, Z, { lit: true })), outTray,
      main.front, probeTips, back.back, box(-40, 32.5, 12, 16, 11, 3, { tone: "mid" }, 0.8, 0.3), back.front, gateFront, gateTop,
      memory, stop, clock,
      [["1 ASK", -203], ["2 STAFF", -122], ["3 BUILD", -4], ["4 CHECK", 122], ["5 YOURS", 203]].map(([w, x]) => tag(x, 74, w, 52, 7.4)).join(""),
    ],
  }),
};
