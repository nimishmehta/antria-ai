// Fig 2. The Results Gate: nine free machine checks, one fresh reviewer, three honest exits.
import { k, machine } from "./common.mjs";

const PL = { x: -170, y: -84, w: 340, d: 168, r: 9 };
const m = machine({ height: 460, azimuth: 57, pad: 30, headroom: 34, points: [...k.boxCorners(PL, -15, 0), [-90, -40, 81], [40, -40, 92]] });
const { P, L, D, box, cyl, front, byDepth, move, plate, tag, belt, file, tray, trayFront, knob, above } = m;
const Z = 22, Y = -18, W = 36;
const line = belt(-158, 96, Y, W, Z, { legs: 5, pitch: 8 });

// Station A: a gang of nine probes, one per machine check.
const AX = -100, AW = 58;
const col = (x, y) => cyl(x, y, 0, 5.6, 2.4, { tone: "lo" }) + cyl(x, y, 2.4, 3, 52, { crease: "none" }) + L([14, 40].map((z) => k.sideArc(x, y, 3, z, P, 16)).join(""), "faint");
const aBack = col(AX + 6, Y - 9) + col(AX + AW - 6, Y - 9);
const aFront = col(AX + 6, Y + W + 9) + col(AX + AW - 6, Y + W + 9);
const spots = [0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => [AX + 13 + i * 16, Y + 6 + j * 12]));
const probe = (x, y) => cyl(x, y, 38, 1.5, 18, { crease: "none" }) + cyl(x, y, 36, 3, 2.2, { tone: "hi", crease: "none" }) + L(k.sideArc(x, y, 1.5, 46, P, 12), "faint");
const tips = byDepth(spots.map(([x, y], i) => [[x, y, 0], `<g class="probe" style="animation-delay:${(i * 0.07).toFixed(2)}s">${probe(x, y)}</g>`]));
const caps = byDepth(spots.map(([x, y], i) => [[x, y, 0], above(`hole-${i}`, x, y, 62, 2.2, `<g class="probe" style="animation-delay:${(i * 0.07).toFixed(2)}s">${cyl(x, y, 54, 2, 17, { crease: "none" }) + cyl(x, y, 71, 3.6, 2.6, { tone: "hi" }, 0.4)}</g>`)]));
const HEAD = { x: AX, y: Y - 15, w: AW, d: W + 30, r: 3 };
const head = box(HEAD.x, HEAD.y, 53, HEAD.w, HEAD.d, 9, { tone: "hi", inner: L(k.sideSeam(HEAD, 57, P, 4), "faint") }, 3, 0.8) + L(k.planOutline(k.insetPlan(HEAD, 3), 62, P), "faint")
  + byDepth(spots.map(([x, y]) => [[x, y, 0], L(k.ring(x, y, 4.2, 62, P, 20))])) + D(k.corners(HEAD, 5).map(([x, y]) => [x, y, 62]), 0.8)
  + front(AX + AW / 2, HEAD.y + HEAD.d, 55, "9 CHECKS", 5, "mid");

// Station B: one reviewer, an eye that never saw the work being made.
const BX = 6, EY = Y + W / 2;
const post = cyl(BX, Y - 16, 0, 9, 3, { tone: "mid" }, 0.6) + L(k.ring(BX, Y - 16, 7, 3, P, 32), "faint") + cyl(BX, Y - 16, 3, 3.4, 66, { crease: "none" }) + L([16, 30, 44].map((z) => k.sideArc(BX, Y - 16, 3.4, z, P, 16)).join(""), "faint");
const arm = box(BX - 6, Y - 22, 58, 12, 12, 9, { tone: "mid" }, 2, 0.6) + box(BX - 2.4, Y - 10, 60, 4.8, 18, 5, { tone: "mid" }, 1, 0.3) + knob(BX, Y - 16, 69, 5, 4);
const eye = cyl(BX, EY, 50, 11, 7, { tone: "mid" }, 0.6) + L(k.knurl(BX, EY, 11, 50.6, 53.4, 52, P)) + cyl(BX, EY, 57, 8, 8, { tone: "mid" }, 0.5) + L(k.sideArc(BX, EY, 8, 61, P, 28), "faint") + cyl(BX, EY, 65, 5.4, 3, { tone: "hi" }, 0.5) + L(k.ring(BX, EY, 3.6, 68, P, 24));
const lens = cyl(BX, EY, 47, 9, 3, { tone: "hi", lit: true });

// Station C: the points. The arm swings to one of three trays.
const CX = 78;
const turn = cyl(CX, EY, Z, 13, 2, { tone: "mid" }) + (() => { const t = k.radialTicks(CX, EY, 12, 24, 6, Z + 2, [1.6, 3], P); return L(t.minor) + L(t.major, "mid"); })();
const cardIn = (x, y, z, cls) => box(x, y, z, 30, 24, 3, { tone: "hi", className: cls }, 1, 0.3) + L([6, 10, 14].map((d, i) => k.lineOnTop([x + 5, y + d], [x + (i === 2 ? 17 : 25), y + d], z + 3, P)).join(""), "mid", { free: true });
function exit(x, y, z, cls, n) {
  let svg = tray(x, y, z, 44, 36, 8, { tone: "mid" });
  for (let i = 0; i < n; i++) svg += cardIn(x + 7 + (i % 2), y + 6, z + 1.6 + i * 3, cls);
  return svg + trayFront(x, y, z, 44, 36, 8, { tone: "mid" });
}
const legs = (x, y) => byDepth(k.corners({ x, y, w: 44, d: 36 }, 5).map(([a, b]) => [[a, b, 0], cyl(a, b, 0, 1.8, 10, { crease: "none" })]));
const pass = legs(110, -18) + exit(110, -18, 10, "t-olive", 3);
const amber = exit(56, -76, 0, "t-amber", 1);
const rework = exit(56, 32, 0, "", 2);
// Two pegs: at most two rounds of rework.
const pegs = box(6, 40, 0, 40, 18, 3, { tone: "mid" }, 2) + [17, 35].map((x) => cyl(x, 49, 3, 3.6, 1.4, { tone: "lo" }) + cyl(x, 49, 4.4, 2, 11, { tone: "hi" }, 0.4)).join("") + front(26, 58, 0.5, "", 1).slice(0, 0);

// The control box in front: the cap dial and its two screws.
const dial = box(-150, 34, 0, 58, 26, 12, { tone: "mid" }, 2.4, 0.8) + knob(-134, 47, 12, 7, 5) + L((() => { const t = k.radialTicks(-134, 47, 10.6, 12, 3, 12, [1.4, 2.6], P); return t.minor + t.major + k.ring(-134, 47, 10.6, 12, P, 40); })()) + D([[-146, 38, 12], [-96, 38, 12], [-146, 56, 12], [-96, 56, 12]], 0.8)
  + [0, 1, 2].map((i) => cyl(-114 + i * 8, 47, 12, 2.4, 2, { tone: i === 0 ? "hi" : "lo" }, 0.3)).join("");

const T = 10;
const rider = `<g class="ride">${file(-10, Y + 10, Z, { tone: "hi" })}</g>`;
export default {
  name: "results-gate",
  render: m.card({
    fig: "Fig 2", title: "The Results Gate", left: "machine checks first, AI second", right: "0 tokens until the lens lights",
    label: "An inspection bench. A file rides a belt under a head of nine spring probes, then under one lens, then to a turning point that sends it to one of three trays: verified, needs your eye, or back for rework. Two pegs mark the limit of two rework rounds.",
    css: `
.ride{animation:ride ${T}s cubic-bezier(.45,.05,.35,1) infinite both}
@keyframes ride{0%{transform:${move(-140, 0, 0)};opacity:0}5%{opacity:1}16%,36%{transform:${move(-71, 0, 0)}}50%,68%{transform:${move(6, 0, 0)}}84%{transform:${move(74, 0, 0)};opacity:1}90%,100%{transform:${move(82, 0, 0)};opacity:0}}
.probe{animation:probe ${T}s ease-in-out infinite both}
@keyframes probe{0%,18%{transform:none}23%,29%{transform:${move(0, 0, -8.6)}}34%,100%{transform:none}}
.lens{animation:lens ${T}s ease-in-out infinite both}
@keyframes lens{0%,48%{opacity:.25}54%,66%{opacity:1}72%,100%{opacity:.25}}
.beam{fill:var(--anatomy-lit);animation:beam ${T}s ease-in-out infinite both}
@keyframes beam{0%,48%{opacity:0}54%,66%{opacity:.16}72%,100%{opacity:0}}`,
    body: [
      plate(PL), amber, byDepth([[[AX, 0, 0], aBack], [[BX, 0, 0], post]]),
      line.back, turn, rider,
      (() => { const a = m.at(BX, EY, 47), b = m.at(BX, EY, Z + 5), rx = P.scale * 9 * 1.26, ry = rx / 2; return `<path class="beam" d="M${(a[0] - rx).toFixed(1)} ${a[1].toFixed(1)}L${(b[0] - rx * 1.25).toFixed(1)} ${b[1].toFixed(1)}A${(rx * 1.25).toFixed(1)} ${(ry * 1.25).toFixed(1)} 0 0 0 ${(b[0] + rx * 1.25).toFixed(1)} ${b[1].toFixed(1)}L${(a[0] + rx).toFixed(1)} ${a[1].toFixed(1)}Z"/>`; })(),
      line.front, tips, pass, `<g>${cyl(BX, EY, 47, 9, 3, { tone: "mid" })}</g><g class="lens">${lens}</g>`, arm, eye, aFront, head, caps,
      rework, pegs, dial,
      tag(-71, 68, "MACHINE", 52, 7), tag(8, 68, "REVIEWER", 56, 7), tag(136, 68, "VERDICT", 52, 7),
    ],
  }),
};
