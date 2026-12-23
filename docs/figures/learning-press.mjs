// Fig 5. Self-learning: five rough notes go under the press, one short rule comes out.
import { k, machine } from "./common.mjs";

const PL = { x: -164, y: -72, w: 328, d: 144, r: 9 };
const m = machine({ height: 460, azimuth: 56, pad: 32, headroom: 30, points: [...k.boxCorners(PL, -15, 0), [-30, -30, 112], [30, -30, 112]] });
const { P, L, D, box, cyl, front, byDepth, move, plate, tag, tray, trayFront, knob } = m;

// Notes waiting: captured without any AI call.
const NX = -148, NY = -32;
const notes = tray(NX, NY, 0, 56, 48, 5) + [0, 1, 2, 3, 4].map((i) => { const j = [0, 2, -1.4, 1, -0.6][i]; return box(NX + 9 + j, NY + 8 + j * 0.7, 1.6 + i * 3.4, 36, 30, 1.6, { tone: i === 4 ? "hi" : "mid", crease: "none" }, 0.8, 0); }).join("")
  + L([0, 5, 10, 15].map((q, i) => k.lineOnTop([NX + 14, NY + 14 + q], [NX + (i % 2 ? 31 : 38), NY + 14 + q], 1.6 + 4 * 3.4 + 1.6, P)).join(""), "mid", { free: true }) + trayFront(NX, NY, 0, 56, 48, 5);

// The press.
const BED = { x: -40, y: -40, w: 80, d: 64, r: 4 }, BH = 18, CY = -8;
const bed = box(BED.x, BED.y, 0, BED.w, BED.d, BH, { tone: "mid", inner: L(k.sideSeam(BED, 5, P, 4) + k.sideSeam(BED, 13, P, 4), "faint") }, 4, 1) + L(k.planOutline(k.insetPlan(BED, 4), BH, P), "faint") + front(0, BED.y + BED.d, 6.4, "5 NOTES", 5.4, "mid") + D([[-34, BED.y + BED.d, 9], [34, BED.y + BED.d, 9]], 0.9);
const die = box(-22, CY - 16, BH, 44, 32, 4, { tone: "mid" }, 2, 0.6) + D(k.corners({ x: -22, y: CY - 16, w: 44, d: 32 }, 3.4).map(([x, y]) => [x, y, BH + 4]), 0.8);
const work = box(-15, CY - 11, BH + 4, 30, 22, 2, { tone: "hi", lit: true }, 1, 0) + L([-5, 0, 5].map((q, i) => k.lineOnTop([-10, CY + q], [i === 2 ? 2 : 10, CY + q], BH + 6, P)).join(""), "lit", { free: true });
const column = (x, y) => cyl(x, y, BH, 6, 3, { tone: "lo" }) + cyl(x, y, BH + 3, 3.6, 55, { crease: "none" }) + L([30, 62].map((z) => k.sideArc(x, y, 3.6, z, P, 16)).join(""), "faint");
const cols = k.corners(BED, 9);
const rear = byDepth(cols.filter(([, y]) => y < CY).map(([x, y]) => [[x, y, 0], column(x, y)]));
const fore = byDepth(cols.filter(([, y]) => y > CY).map(([x, y]) => [[x, y, 0], column(x, y)]));
const RAM = { x: -26, y: CY - 19, w: 52, d: 38, r: 2.4 };
const ram = `<g class="ram">${box(-18, CY - 13, 44, 36, 26, 4, { tone: "mid" }, 1.6, 0) + box(RAM.x, RAM.y, 48, RAM.w, RAM.d, 9, { tone: "hi" }, 2.4, 0.8) + D(k.corners(RAM, 5).map(([x, y]) => [x, y, 57]), 0.9) + cyl(0, CY, 57, 5, 42, { crease: "none" }) + L([62, 65, 68, 71, 74, 77, 80, 83, 86, 89, 92].map((z) => k.sideArc(0, CY, 5, z, P, 20)).join(""))}</g>`;
const CROWN = { x: BED.x, y: BED.y, w: BED.w, d: BED.d, r: 4 };
const crown = box(CROWN.x, CROWN.y, 76, CROWN.w, CROWN.d, 11, { tone: "mid", inner: L(k.sideSeam(CROWN, 81.5, P, 4), "faint") }, 4, 1) + byDepth(cols.map(([x, y]) => [[x, y, 0], cyl(x, y, 87, 5, 3.4, { tone: "mid" }, 0.5) + D([[x, y, 90.4]], 0.8)]))
  + cyl(0, CY, 87, 9, 3, { tone: "mid" }, 0.5) + cyl(0, CY, 90, 3.4, 8, { crease: "none" }) + cyl(0, CY, 98, 21, 4, { tone: "hi" }, 0.8) + L(k.knurl(0, CY, 21, 98.6, 101.4, 88, P)) + L(k.ring(0, CY, 16.5, 102, P, 56) + k.ring(0, CY, 6, 102, P, 32)) + `<g transform="${k.topMatrix([0, CY], 102, P)}"><g class="wheel"><path class="iso-line" data-tone="mid" d="M0 -6V-16.5M5.2 3L14.3 8.25M-5.2 3L-14.3 8.25"/></g></g>` + cyl(0, CY, 102, 3, 2, { tone: "hi" }, 0.4);

// The rule file: a short, capped drawer of cards. Two pieces of evidence before a card is used.
const RX = 72, RY = -44;
const rules = box(RX - 3, RY - 3, 0, 84, 40, 3, { tone: "mid" }, 2) + box(RX, RY, 3, 78, 2, 16) + box(RX, RY + 2, 3, 2, 30, 16)
  + Array.from({ length: 12 }, (_, i) => { const lit = i === 7; const c = box(RX + 6 + i * 5.6, RY + 4, 4, 1.6, 26, 19 + (i % 3), { tone: lit ? "hi" : "lo", crease: "none", lit }, 0.4, 0) + box(RX + 6 + i * 5.6, RY + 6 + (i % 4) * 5, 23 + (i % 3), 1.6, 7, 3.6, { tone: lit ? "hi" : "lo", crease: "none", lit }, 0.4, 0); return lit ? `<g class="filed">${c}</g>` : c; }).join("")
  + box(RX + 76, RY + 2, 3, 2, 30, 16) + box(RX, RY + 32, 3, 78, 2, 16) + front(RX + 39, RY + 34, 9, "120 RULES MAX", 5.4, "mid") + D([[RX + 5, RY + 34, 11], [RX + 73, RY + 34, 11]], 0.9);
// Feed rails between the stations.
const rail = (x0, x1) => [-6, 4].map((dy) => box(x0, CY + dy, 0, x1 - x0, 2.4, 3, { tone: "lo" }, 0.6, 0)).join("") + D([[x0 + 5, CY - 4.8, 3], [x1 - 5, CY - 4.8, 3], [x0 + 5, CY + 5.2, 3], [x1 - 5, CY + 5.2, 3]], 0.7);
// The founder can pull any card: an eraser, a pencil and a pulled rule on the front ledge.
const pulled = box(74, 16, 0, 46, 32, 2, { tone: "mid" }, 2, 0) + box(80, 21, 2, 32, 20, 1.6, { tone: "hi", crease: "none" }, 0.8, 0) + L([26, 30.5, 35].map((y, i) => k.lineOnTop([85, y], [i === 2 ? 97 : 107, y], 3.6, P)).join(""), "mid", { free: true }) + box(128, 22, 0, 16, 9, 5, { tone: "mid" }, 1.6, 0.6) + L(k.sideSeam({ x: 128, y: 22, w: 16, d: 9, r: 1.6 }, 2.6, P, 4), "faint");

const T = 8;
export default {
  name: "learning-press",
  render: m.card({
    fig: "Fig 5", title: "Learning, pressed small", left: "five notes in, one AI call", right: "at most 550 tokens per task",
    label: "A four-column press. Five loose notes wait in a tray on the left. Under the ram lies one stamped rule card. On the right a card file holds a capped set of rules with one card raised, and a pulled card lies in front beside an eraser.",
    css: `
.ram{animation:ram ${T}s cubic-bezier(.5,0,.3,1) infinite both}
@keyframes ram{0%,18%{transform:none}34%,44%{transform:${move(0, 0, -19)}}62%,100%{transform:none}}
.wheel{animation:wheel ${T}s cubic-bezier(.5,0,.3,1) infinite both}
@keyframes wheel{0%,18%{transform:none}34%,44%{transform:rotate(240deg)}62%,100%{transform:none}}
.filed{animation:filed ${T}s cubic-bezier(.32,.72,0,1) infinite both}
@keyframes filed{0%,60%{transform:none}72%,90%{transform:${move(0, 0, 9)}}100%{transform:none}}`,
    body: [plate(PL), rail(NX + 56, BED.x), rail(BED.x + BED.w, RX - 3), notes, bed, rear, die, work, ram, fore, crown, rules, pulled, tag(-120, 54, "NOTICE", 50, 7), tag(0, 54, "DISTIL", 50, 7), tag(112, 54, "REUSE", 50, 7)],
  }),
};
