// Fig 3. The supervisor: a watchman's time switch. One sweep every 20 seconds, one patience per kind
// of trouble, and never more than five restarts.
import { k, machine } from "./common.mjs";

const PL = { x: -156, y: -78, w: 312, d: 156, r: 9 };
const m = machine({ height: 430, azimuth: 52, pad: 34, headroom: 26, points: [...k.boxCorners(PL, -15, 0), [-70, -30, 40], [110, -40, 70]] });
const { P, L, D, box, cyl, front, byDepth, move, plate, tag, knob, above } = m;

// The clock: 20 divisions, one per second.
const CX = -82, CY = -8, R = 47;
const ticks = k.radialTicks(CX, CY, R - 5, 20, 5, 24, [2.8, 4.2], P), fine = k.radialTicks(CX, CY, R - 5, 100, 5, 24, [1.8, 1.8], P);
const clock = [
  cyl(CX, CY, 0, R + 6, 4, { tone: "mid" }, 0.8), D([20, 70, 110, 160, 200, 250, 290, 340].map((a) => [CX + Math.sin((a * Math.PI) / 180) * (R + 3), CY - Math.cos((a * Math.PI) / 180) * (R + 3), 4]), 0.8),
  cyl(CX, CY, 4, R, 20, { tone: "hi" }, 1), L(k.sideArc(CX, CY, R, 9, P, 64), "faint"), L(k.knurl(CX, CY, R, 17, 22, 150, P)), L(k.sideArc(CX, CY, R, 17, P, 64) + k.sideArc(CX, CY, R, 22, P, 64), "faint"),
  L(k.ring(CX, CY, R - 5, 24, P, 72), "mid"), L(fine.minor + fine.major), L(ticks.minor, "mid"), L(ticks.major, "hi"),
  L(k.ring(CX, CY, 17, 24, P, 48), "faint"),
  m.text(CX, CY - 24, 24, "20", 8), m.text(CX + 27, CY + 3, 24, "5", 8), m.text(CX, CY + 31, 24, "10", 8), m.text(CX - 27, CY + 3, 24, "15", 8),
  `<g transform="${k.topMatrix([CX, CY], 24, P)}"><g class="hand"><path class="wedge" d="M0 0L-8.4 -32.9A34 34 0 0 1 0 -34Z"/><path class="needle" d="M0 10V-34"/><circle class="needle dot" cx="0" cy="10" r="3"/></g></g>`,
  cyl(CX, CY, 24, 4.4, 3, { tone: "hi" }, 0.6), D([[CX, CY, 27]], 0.8),
].join("");

// Four plungers, one per trouble, each as tall as its wait (log scale):
// interrupted 5 s, held 2 min, stopped halfway 2 min, frozen 20 min.
const waits = [["5S", 5], ["2M", 120], ["2M", 120], ["20M", 1200]];
const RACK = { x: 14, y: -62, w: 122, d: 40, r: 3 };
const tall = (s) => 8 + (Math.log(s / 5) / Math.log(240)) * 32;
const rack = [
  box(RACK.x, RACK.y, 0, RACK.w, RACK.d, 12, { tone: "mid", inner: L(k.sideSeam(RACK, 3.4, P, 4), "faint") }, 3, 0.8), L(k.planOutline(k.insetPlan(RACK, 3), 12, P), "faint"), D(k.corners(RACK, 6).map(([x, y]) => [x, y, 12]), 0.8),
  ...waits.map(([name, s], i) => {
    const x = RACK.x + 18 + i * 28.6, y = RACK.y + 17, h = tall(s);
    const rings = []; for (let z = 18; z < 14 + h; z += 4) rings.push(k.sideArc(x, y, 5, z, P, 20));
    return cyl(x, y, 12, 9, 2, { tone: "lo" }) + cyl(x, y, 14, 5, h, { tone: "mid" }) + L(rings.join(""), "lo")
      + above(`gland-${i}`, x, y, 14 + h, 2.2, `<g class="wait" style="animation-delay:${i * 5}s">${cyl(x, y, 9 + h, 2, 12, { crease: "none" }) + cyl(x, y, 21 + h, 7, 4, { tone: "hi" }, 0.8) + L(k.ring(x, y, 4.6, 25 + h, P, 24), "faint")}</g>`)
      + m.text(x, RACK.y + 34, 12, name, 6.4);
  }),
].join("");

// Five lamps: no task is ever restarted more than five times.
const LB = { x: 26, y: 8, w: 98, d: 24, r: 3 };
const lamps = box(LB.x, LB.y, 0, LB.w, LB.d, 9, { tone: "mid" }, 3, 0.8) + D(k.corners(LB, 4).map(([x, y]) => [x, y, 9]), 0.7)
  + [0, 1, 2, 3, 4].map((i) => { const x = LB.x + 15 + i * 17, y = LB.y + 12; return cyl(x, y, 9, 5.6, 1.8, { tone: "lo" }) + cyl(x, y, 10.8, 4, 5, { tone: "hi" }, 1.2) + `<g class="lamp" style="animation-delay:${i * 5}s">${cyl(x, y, 10.8, 4, 5, { tone: "hi", lit: true }, 1.2)}</g>`; }).join("");
const wire = (pts) => k.wireSvg(m.at(...pts[0]), m.at(...pts.at(-1)), { via: pts.slice(1, -1).map((p) => m.at(...p)), tone: "mid", size: 1.6 });
const wires = wire([[CX + 50, -30, 2], [4, -30, 0.3], [4, -42, 0.3], [RACK.x, -42, 2]]) + wire([[74, RACK.y + RACK.d, 2], [74, -8, 0.3], [74, LB.y, 2]]) + wire([[CX + 46, 20, 2], [LB.x, 20, 2]]) + wire([[CX + 30, 42, 2], [CX + 30, 54, 0.3], [40, 54, 0.3], [44, 54, 2]]);
// The founder's stop.
const stop = box(44, 42, 0, 34, 28, 10, { tone: "mid" }, 2.4, 0.8) + D(k.corners({ x: 44, y: 42, w: 34, d: 28 }, 4).map(([x, y]) => [x, y, 10]), 0.8) + cyl(61, 56, 10, 9, 1.8, { tone: "lo" }) + cyl(61, 56, 11.8, 5, 4, { crease: "none" }) + cyl(61, 56, 15.8, 10.4, 5, { tone: "hi", className: "t-ink" }, 1.4) + front(61, 70, 2.6, "STOP", 5, "mid");

export default {
  name: "supervisor",
  render: m.card({
    fig: "Fig 3", title: "The supervisor", left: "one sweep every 20 s", right: "four kinds of trouble, four waits",
    label: "A watchman's time switch. A large dial marked to 20 seconds has a sweeping hand. Beside it stand four plungers whose heights follow the waits of 5 seconds, 2 minutes, 2 minutes and 20 minutes, a strip of five lamps for the five allowed restarts, and a stop button.",
    css: `
.hand{animation:sweep 20s linear infinite}
@keyframes sweep{from{transform:rotate(40deg)}to{transform:rotate(400deg)}}
.needle{fill:none;stroke:var(--anatomy-lit);stroke-width:2.2px;stroke-linecap:round}.dot{fill:var(--anatomy-lit-top)}
.wedge{fill:var(--anatomy-lit);opacity:.14}
.wait{animation:wait 20s ease-in-out infinite both}
@keyframes wait{0%,2%{transform:none}6%,10%{transform:${move(0, 0, -5)}}15%,100%{transform:none}}
.lamp{animation:lamp 25s ease-in-out infinite both}
@keyframes lamp{0%,8%{opacity:0}12%,30%{opacity:1}40%,100%{opacity:0}}`,
    body: [plate(PL), wires, byDepth([[[CX, CY, 0], clock], [[75, -42, 0], rack]]), lamps, stop, tag(-82, 60, "SWEEP", 48, 7), tag(110, 52, "RESTART", 52, 7)],
  }),
};
