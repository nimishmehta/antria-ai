// Shared bench for the README figures: Antria's palette on the Anatomy kit, the framed
// card, and the parts every machine here is built from (plate, belt, posts, sheets).
import * as k from "./kit/iso-kit.mjs";
export { k };

const LIGHT = `
--anatomy-card:#FCFBFA;--anatomy-paper:#FCFBFA;--anatomy-face:#FFFFFF;--anatomy-top:#FFFFFF;
--anatomy-shade-0:#DDD8CE;--anatomy-shade-1:#E7E3DA;--anatomy-shade-2:#EFECE4;--anatomy-shade-3:#F5F3ED;
--anatomy-hi:#2A2723;--anatomy-mid:#857E73;--anatomy-lo:#B3AC9F;--anatomy-faint:#D6D0C4;--anatomy-dot:#3A3631;
--anatomy-lit:#A8563A;--anatomy-lit-top:#F6E3D9;--anatomy-lit-shade:#E9C9B9;--anatomy-halo:#8A8172;--anatomy-halo-opacity:.3;
--ink:#141311;--soft:#6B655D;--eyebrow:#A8563A;--frame:#E4DFD5;
--olive:#4F5838;--olive-top:#E7EADF;--olive-shade:#D3D9C5;--amber:#97691A;--amber-top:#F7E9C9;--amber-shade:#EAD6A8`;
const DARK = `
--anatomy-card:#17160F;--anatomy-paper:#17160F;--anatomy-face:#24221A;--anatomy-top:#26241B;
--anatomy-shade-0:#121109;--anatomy-shade-1:#171610;--anatomy-shade-2:#1B1A13;--anatomy-shade-3:#201E16;
--anatomy-hi:#D8D3C6;--anatomy-mid:#8A8475;--anatomy-lo:#5A5548;--anatomy-faint:#3A372D;--anatomy-dot:#E8E4D8;
--anatomy-lit:#E08E6C;--anatomy-lit-top:#5A3324;--anatomy-lit-shade:#41261B;--anatomy-halo:#000000;--anatomy-halo-opacity:.6;
--ink:#EFECE3;--soft:#A7A08F;--eyebrow:#E08E6C;--frame:#302E24;
--olive:#B4BF98;--olive-top:#363C27;--olive-shade:#282D1D;--amber:#DDB05A;--amber-top:#4A3915;--amber-shade:#382B10`;

const CARD_CSS = `
.iso{--anatomy-weight:.85px}
.card-text{font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;letter-spacing:.05em}
.fig{fill:var(--eyebrow)}.ttl{fill:var(--ink);font-weight:600}.sub{fill:var(--soft)}
.iso-face-text{font-weight:600}
.t-olive>.iso-top{fill:var(--olive-top)}.t-olive>.iso-shade{fill:var(--olive-shade)}.t-olive>.iso-edge{stroke:var(--olive)}
.t-amber>.iso-top{fill:var(--amber-top)}.t-amber>.iso-shade{fill:var(--amber-shade)}.t-amber>.iso-edge{stroke:var(--amber)}
.t-ink>.iso-fill,.t-ink>.iso-top{fill:#2C2923}.t-ink>.iso-shade{fill:#1D1B17}.t-ink>.iso-edge{stroke:var(--anatomy-hi)}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}
`;

export function machine({ width = 760, height = 430, points, azimuth = 57, elevation = 30, pad = 40, headroom = 26 }) {
  const P = k.fitProjection(points, width, height - 22, { pad, headroom, azimuth, elevation });
  const at = (x, y, z = 0) => k.iso([x, y, z], P);
  const S = (paths, style) => k.solidSvg(paths, style);
  const L = (d, tone = "lo", more = {}) => k.lineSvg(d, { tone, ...more });
  const D = (pts, size = 0.8, tone = "mid") => k.dotsSvg(pts.map((p) => at(...p)), { size, tone });
  const box = (x, y, z, w, d, h, style = {}, r = 1.2, bevel = 0.4) => S(k.slabOf({ x, y, w, d, r }, z, h, P, 4, bevel), { tone: "mid", ...style });
  const cyl = (x, y, z, r, h, style = {}, bevel = 0) => S(k.cylinder(x, y, r, z, h, P, r > 14 ? 72 : 32, bevel), { tone: "mid", ...style });
  const text = (x, y, z, words, size, tone = "hi", anchor = "middle") => k.faceTextSvg(k.topMatrix([x, y], z, P, "x"), words, { size, tone, anchor });
  const front = (x, y, z, words, size, tone = "hi", anchor = "middle") => k.faceTextSvg(k.sideMatrix([x, y], z, P, "left"), words, { size, tone, anchor });
  const byDepth = (items) => items.map(([p, svg]) => [k.depthOf(p, P), svg]).sort((a, b) => a[0] - b[0]).map(([, svg]) => svg).join("");
  /** A screen-space offset for a move in world units, for CSS keyframes. */
  const move = (dx, dy, dz) => { const [x, y] = k.axisVector(P, [dx, dy, dz]); return `translate(${x.toFixed(2)}px,${y.toFixed(2)}px)`; };

  function plate(PL, { h = 9, foot = 6, screws = true } = {}) {
    const out = [`<path class="iso-halo" d="${k.haloOf(PL, -h - foot, h, P)}"/>`];
    out.push(byDepth(k.corners(PL, 18).map(([x, y]) => [[x, y, 0], cyl(x, y, -h - foot, 6.5, 1.6, { tone: "lo" }) + cyl(x, y, -h - foot + 1.6, 5, foot - 1.6)])));
    out.push(S(k.slabOf(PL, -h, h, P, 8, 1.4), { tone: "mid", inner: L(k.sideSeam(PL, -h * 0.55, P, 8), "faint") }));
    out.push(L(k.planOutline(k.insetPlan(PL, 4.5), 0, P)));
    if (screws) for (const [x, y] of k.corners(PL, 10.5)) out.push(L(k.ring(x, y, 2.2, 0, P, 16)) + D([[x, y, 0]], 0.7));
    return out.join("");
  }
  /** An engraved name plate lying on the base. */
  function tag(cx, y, words, w = 44, size = 6.4, tone = "hi") {
    return box(cx - w / 2, y, 0, w, 11, 1, { tone: "lo", crease: "none" }, 1.4, 0) + D([[cx - w / 2 + 3, y + 5.5, 1], [cx + w / 2 - 3, y + 5.5, 1]], 0.6) + text(cx, y + 7.8, 1, words, size, tone);
  }
  /** A belt conveyor along x. Returned in two halves so work can ride between them. */
  function belt(x0, x1, y, w, z, { pitch = 9, legs = 4 } = {}) {
    const back = [], front = [];
    const n = Array.from({ length: legs }, (_, i) => x0 + 9 + ((x1 - x0 - 18) * i) / (legs - 1));
    for (const x of n) back.push(cyl(x, y + 2, 0, 3.4, 1.4, { tone: "lo" }) + cyl(x, y + 2, 1.4, 2, z - 5));
    for (const x of n) back.push(cyl(x, y + w - 2, 0, 3.4, 1.4, { tone: "lo" }) + cyl(x, y + w - 2, 1.4, 2, z - 5));
    back.push(box(x0, y - 2.4, z - 5, x1 - x0, 3, 6.4, {}, 0.8));
    const slats = [];
    for (let x = x0 + pitch; x < x1 - 2; x += pitch) slats.push(k.lineOnTop([x, y + 0.6], [x, y + w - 0.6], z, P));
    back.push(box(x0, y + 0.6, z - 4, x1 - x0, w - 1.2, 4, { tone: "lo", inner: "" }, 0.6, 0) + L(slats.join(""), "faint"));
    front.push(box(x0, y + w - 0.6, z - 5, x1 - x0, 3, 6.4, {}, 0.8));
    const bolts = [];
    for (let x = x0 + 8; x < x1 - 4; x += 16) bolts.push([x, y + w + 2.4, z - 1.8]);
    front.push(D(bolts, 0.75));
    return { back: back.join(""), front: front.join("") };
  }
  /** A finished file: a sheet on a carrier with a folded corner and ruled lines. */
  function file(x, y, z, style = {}, w = 20, d = 16) {
    const rows = [4.4, 7.2, 10].map((dy, i) => k.lineOnTop([x + 3.4, y + dy], [x + w - (i === 2 ? 8 : 3.4), y + dy], z + 5, P)).join("");
    return box(x - 1.5, y - 1.5, z, w + 3, d + 3, 1.6, { tone: "mid" }, 1.4, 0) + box(x, y, z + 1.6, w, d, 3.4, { tone: "hi", ...style }, 1, 0.3) + L(rows, style.lit ? "lit" : "mid", { free: true });
  }
  /** An open tray with a rim. */
  function tray(x, y, z, w, d, h, style = {}) {
    return box(x, y, z, w, d, 1.6, { tone: "mid", ...style }, 1.6, 0) + box(x, y, z + 1.6, w, 1.8, h, style, 0.5, 0) + box(x, y + 1.8, z + 1.6, 1.8, d - 3.6, h, style, 0.4, 0);
  }
  function trayFront(x, y, z, w, d, h, style = {}) {
    return box(x + w - 1.8, y + 1.8, z + 1.6, 1.8, d - 3.6, h, style, 0.4, 0) + box(x, y + d - 1.8, z + 1.6, w, 1.8, h, style, 0.5, 0);
  }
  /** Keep a sliding stem hidden below the hole it runs in: clips to everything above the hole's near rim. */
  function above(id, x, y, z, r, svg) {
    const [hx, hy] = at(x, y, z), R = P.scale * r * 1.265;
    return `<clipPath id="${id}"><path d="M0 -400H${width}V${hy.toFixed(1)}H${(hx + R).toFixed(1)}A${R.toFixed(1)} ${(R / 2).toFixed(1)} 0 0 1 ${(hx - R).toFixed(1)} ${hy.toFixed(1)}H0Z"/></clipPath><g clip-path="url(#${id})">${svg}</g>`;
  }
  /** A round knob with a knurled edge and a pointer line. */
  function knob(x, y, z, r, h, style = {}) {
    return cyl(x, y, z, r, h, { tone: "mid", ...style }, 0.4) + L(k.knurl(x, y, r, z + 0.4, z + h - 0.6, Math.round(r * 6), P)) + L(k.lineOnTop([x, y], [x + r * 0.8, y], z + h, P), style.lit ? "lit" : "hi", { free: true }) + D([[x, y, z + h]], 0.6);
  }

  function card({ fig, title, left, right, label, body, css = "" }) {
    return (theme) => {
      const t = (x, y, cls, words, anchor = "start", size = 12) => `<text class="card-text ${cls}" x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}">${words}</text>`;
      const frame = `<rect x=".5" y=".5" width="${width - 1}" height="${height - 1}" rx="14" style="fill:var(--anatomy-card);stroke:var(--frame)"/>`;
      const words = t(24, 33, "fig", fig) + t(width - 24, 33, "ttl", title, "end", 13) + t(24, height - 21, "sub", left) + t(width - 24, height - 21, "sub", right, "end");
      const svg = k.figureSvg({ width, height, label, standalone: theme, body: [frame, words, ...body] });
      const tokens = `.iso,.iso[data-theme="light"]{${theme === "light" ? LIGHT : DARK}}`;
      return svg.replace("</style>", `${tokens}${CARD_CSS}${css}</style>`).replace("<svg ", `<svg width="${width}" height="${height}" `);
    };
  }
  return { P, at, S, L, D, box, cyl, text, front, byDepth, move, plate, tag, belt, file, tray, trayFront, knob, above, card };
}
