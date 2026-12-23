// Fig 4. A letter scale. Left: the instructions sent with a first message. Right: with every one after.
// Measured from the source: 25,308 characters against 1,236, so 20.5 sheets against one.
import { k, machine } from "./common.mjs";

const FIRST = 25308, LATER = 1236, SHEET = 2.6;
const PL = { x: -150, y: -70, w: 300, d: 140, r: 9 };
const m = machine({ height: 440, azimuth: 55, pad: 34, headroom: 30, points: [...k.boxCorners(PL, -15, 0), [-80, -20, 96], [84, -20, 70]] });
const { P, L, D, box, cyl, front, byDepth, move, plate, tag, knob, above } = m;

const BODY = { x: -112, y: -30, w: 224, d: 46, r: 6 };
const TOP = 20;
const vents = [0, 1, 2, 3, 4].map((i) => { const x = 62 + i * 7, y = BODY.y + BODY.d; return k.pathOf([m.at(x, y, 6), m.at(x + 3, y, 6), m.at(x + 3, y, 14), m.at(x, y, 14)], true); }).join("");
const body = [
  box(BODY.x, BODY.y, 0, BODY.w, BODY.d, TOP, { tone: "mid", inner: L(k.sideSeam(BODY, 4, P, 4), "faint") }, 6, 1.2), L(k.planOutline(k.insetPlan(BODY, 4), TOP, P), "faint"),
  D(k.corners(BODY, 9).map(([x, y]) => [x, y, TOP]), 0.9), L(vents), front(-22, BODY.y + BODY.d, 7.4, "ANTRIA", 7, "mid"),
].join("");

// The dial between the pans.
const DX = 0, DY = -7;
const t = k.radialTicks(DX, DY, 17, 40, 5, TOP + 8, [1.8, 3.8], P);
const dial = cyl(DX, DY, TOP, 22, 2, { tone: "lo" }) + cyl(DX, DY, TOP + 2, 20, 6, { tone: "hi" }, 0.8) + L(k.knurl(DX, DY, 20, TOP + 2.6, TOP + 5.4, 84, P)) + L(k.ring(DX, DY, 18, TOP + 8, P, 56)) + L(t.minor) + L(t.major, "mid")
  + `<g transform="${k.topMatrix([DX, DY], TOP + 8, P)}"><path class="needle" d="M0 4L-12 -8"/></g>` + cyl(DX, DY, TOP + 8, 2.4, 1.6, { tone: "hi", crease: "none" });

const PR = 33, HEAVY = -76, LIGHT = 76, PY = -7;
function pan(cx, z, sheets, cls) {
  const collar = cyl(cx, PY, TOP, 8, 3, { tone: "mid" }, 0.5) + L(k.ring(cx, PY, 4.4, TOP + 3, P, 24));
  const parts = [cyl(cx, PY, TOP - 6, 3.4, z - TOP + 6, { crease: "none" }), cyl(cx, PY, z - 2.6, 10, 2.6, { tone: "mid" }), cyl(cx, PY, z, PR, 3, { tone: "hi" }, 0.8), L(k.ring(cx, PY, PR - 3, z + 3, P, 64), "lo")];
  const whole = Math.floor(sheets), part = sheets - whole;
  const w = 38, d = 30;
  for (let i = 0; i < whole; i++) { const j = [0, 0.9, -0.6, 0.4, -0.9, 0.2][i % 6]; parts.push(box(cx - w / 2 + j, PY - d / 2 + j * 0.6, z + 3 + i * SHEET, w, d, SHEET, { tone: cls === "one" || i === whole - 1 ? "hi" : "mid", crease: "none", lit: cls === "one" }, 0.8, 0)); }
  if (part > 0.05) parts.push(box(cx - w / 2, PY - d / 2, z + 3 + whole * SHEET, w, d * part, SHEET, { tone: "hi", crease: "none" }, 0.8, 0));
  const zt = z + 3 + whole * SHEET, x0 = cx - w / 2 + 5, y0 = PY - d / 2 + (part > 0.05 ? d * part + 3 : 6);
  parts.push(L([0, 4, 8].map((q, i) => k.lineOnTop([x0, y0 + q], [x0 + (i === 2 ? 14 : 27), y0 + q], zt, P)).join(""), cls === "one" ? "lit" : "mid", { free: true }));
  // Only the stem slides through the collar; the pan and its load ride above it.
  return `${collar}${above(`c-${cls}`, cx, PY, TOP + 3, 4.4, `<g class="${cls}">${parts.shift()}</g>`)}<g class="${cls}">${parts.join("")}</g>`;
}
// The outgoing tray: later messages, one light sheet each.
const later = box(74, 30, 0, 58, 32, 2, { tone: "mid" }, 2, 0) + [0, 1, 2].map((i) => box(80 + i * 3, 34 + i * 1.6, 2 + i * SHEET, 38, 24, SHEET, { tone: i === 2 ? "hi" : "mid", crease: "none" }, 0.8, 0)).join("") + L([40, 44, 48].map((y, i) => k.lineOnTop([91, y + 1.6], [i === 2 ? 104 : 116, y + 1.6], 2 + 3 * SHEET, P)).join(""), "mid", { free: true });
// Brass weights in a block, small to large.
const weights = box(-134, 30, 0, 84, 26, 5, { tone: "mid" }, 2.4) + [3.4, 4.6, 6, 7.6].map((r, i) => { const x = -122 + [0, 14, 31, 52][i]; return L(k.ring(x, 43, r + 1.4, 5, P, 28)) + cyl(x, 43, 5, r, 4 + r * 1.3, { tone: "mid" }, 0.6) + cyl(x, 43, 9 + r * 1.3, r * 0.34, 1.6, { crease: "none" }) + cyl(x, 43, 10.6 + r * 1.3, r * 0.58, 1.8, { tone: "hi" }, 0.4); }).join("");

export default {
  name: "token-scale",
  render: m.card({
    fig: "Fig 4", title: "Say it once", left: "first message 25,308 characters", right: "every one after 1,236",
    label: "A two-pan letter scale. The left pan is pressed down by a stack of twenty and a half sheets, the instructions sent with a first message. The right pan is up, holding a single sheet, the reminder sent with each later message.",
    css: `
.needle{fill:none;stroke:var(--anatomy-lit);stroke-width:2px;stroke-linecap:round}
.many{animation:many 7s ease-in-out infinite}.one{animation:one 7s ease-in-out infinite}
@keyframes many{0%,100%{transform:none}50%{transform:${move(0, 0, 1.6)}}}
@keyframes one{0%,100%{transform:none}50%{transform:${move(0, 0, -1.6)}}}`,
    body: [plate(PL), body, byDepth([[[HEAVY, PY, 0], pan(HEAVY, 28, FIRST / LATER, "many")], [[DX, DY, 0], dial], [[LIGHT, PY, 0], pan(LIGHT, 50, 1, "one")]]), weights, later, tag(-2, 52, "20.5 : 1", 58, 7.4)],
  }),
};
