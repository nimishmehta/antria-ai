// node docs/figures/build.mjs [name]  — writes assets/figures/<name>-{light,dark}.svg
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "..", "..", "assets", "figures");
mkdirSync(OUT, { recursive: true });
const all = ["blueprint", "office-line", "results-gate", "supervisor", "token-scale", "learning-press"];
for (const name of process.argv[2] ? [process.argv[2]] : all) {
  const { default: figure } = await import(`./${name}.mjs`);
  for (const theme of ["light", "dark"]) writeFileSync(join(OUT, `${name}-${theme}.svg`), figure.render(theme));
  console.log("wrote", name);
}
