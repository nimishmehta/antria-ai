// The blueprint: how the parts in this repository connect. A flat plan, in the figures' palette.
const W = 860, H = 500;
const LIGHT = "--card:#FCFBFA;--box:#FFFFFF;--zone:#F7F4EE;--frame:#E4DFD5;--line:#857E73;--edge:#2A2723;--ink:#141311;--soft:#6B655D;--rust:#A8563A;--rust-tint:#F6E3D9;--olive:#4F5838;--olive-tint:#E7EADF";
const DARK = "--card:#17160F;--box:#24221A;--zone:#1C1B14;--frame:#302E24;--line:#8A8475;--edge:#D8D3C6;--ink:#EFECE3;--soft:#A7A08F;--rust:#E08E6C;--rust-tint:#41261B;--olive:#B4BF98;--olive-tint:#282D1D";
const box = (x, y, w, h, title, files, cls = "") => `<g class="${cls}"><rect class="b" x="${x}" y="${y}" width="${w}" height="${h}" rx="7"/><text class="t" x="${x + 14}" y="${y + 26}">${title}</text>${files.map((f, i) => `<text class="f" x="${x + 14}" y="${y + 44 + i * 15}">${f}</text>`).join("")}</g>`;
const wire = (d, cls = "") => `<path class="w ${cls}" d="${d}" marker-end="url(#${cls === "r" ? "ar" : "a"})"/>`;
const note = (x, y, words, anchor = "start", cls = "") => `<text class="n ${cls}" x="${x}" y="${y}" text-anchor="${anchor}">${words}</text>`;
const head = (id, color) => `<marker id="${id}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 .8 7 4 0 7.2Z" style="fill:var(${color})"/></marker>`;

const render = (theme) => `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Blueprint. Inside the local office, the interface sends a request to staffing, staffing sends team files to the engine layer, which drives Claude Code or Codex outside the office. The agent works in your folder. Finished turns and files go to the Results Gate, which returns rework to the engine layer or a verdict to the interface. The supervisor watches the engine layer. Learning takes corrections from the interface and gives short rules to staffing."><style>
svg{${theme === "light" ? LIGHT : DARK}}
text{font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace}
.b{fill:var(--box);stroke:var(--edge);stroke-width:1}.t{font-size:13.5px;font-weight:600;fill:var(--ink)}.f{font-size:11px;fill:var(--soft)}
.w{fill:none;stroke:var(--line);stroke-width:1.2;stroke-linejoin:round}.w.r{stroke:var(--rust)}.n{font-size:11px;fill:var(--soft)}.n.r{fill:var(--rust)}
.lit .b{fill:var(--rust-tint);stroke:var(--rust)}.ok .b{fill:var(--olive-tint);stroke:var(--olive)}.z{fill:var(--zone);stroke:var(--frame)}.e{font-size:11.5px;fill:var(--rust)}
</style><defs>${head("a", "--line")}${head("ar", "--rust")}</defs>
<rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="14" style="fill:var(--card);stroke:var(--frame)"/>
<text class="e" x="24" y="33">Blueprint</text><text class="t" x="${W - 24}" y="33" text-anchor="end">How the parts connect</text>
<rect class="z" x="24" y="54" width="610" height="424" rx="10"/>
${note(40, 76, "The office · desktop/ wraps fleet-office/ · 127.0.0.1:4517")}
${box(44, 194, 150, 66, "Interface", ["public/app.js"])}
${box(256, 194, 150, 80, "Staffing", ["founders.js", "lib/roles.js"])}
${box(468, 194, 150, 80, "Engine layer", ["claude.js", "codex.js"])}
${box(468, 94, 150, 58, "Supervisor", ["lib/supervisor.js"])}
${box(256, 344, 150, 80, "Learning", ["learnlog.js", "distiller.js", "prefstore.js"])}
${box(468, 344, 150, 80, "Results Gate", ["battery, then", "verifier"], "lit")}
${box(690, 194, 146, 80, "The agent", ["Claude Code", "or Codex"])}
${box(690, 344, 146, 80, "Your folder", ["your files, and", "the finished work"], "ok")}
${wire("M194 227H254")}${note(225, 184, "your exact words", "middle")}
${wire("M406 234H466")}${note(437, 184, "team files", "middle")}
${wire("M618 234H688")}${note(661, 184, "your own plan", "middle")}
${wire("M543 152V192")}${note(552, 170, "every 20 s")}
${wire("M763 274V342")}${note(754, 312, "reads, writes", "end")}
${wire("M690 384H620")}${note(655, 376, "files", "middle")}
${wire("M588 274V342")}${note(596, 312, "done")}
${wire("M498 344V276", "r")}${note(490, 306, "rework,", "end", "r")}${note(490, 320, "2 at most", "end", "r")}
${wire("M160 260V384H254")}${note(168, 376, "corrections")}
${wire("M331 344V276")}${note(323, 314, "short rules", "end")}
${wire("M543 424V452H84V262")}${note(100, 444, "verified, or needs your eye")}
</svg>`;
export default { name: "blueprint", render };
