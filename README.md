<p align="center">
  <img src=".github/antria-logo.png" alt="Antria" width="104" height="104">
</p>

<h1 align="center">Antria</h1>

<p align="center"><strong>Run your own AI team.</strong></p>

<p align="center">
  Twenty AI specialists at one desk. Ask in plain words, get the finished file.<br>
  On the Claude or ChatGPT plan you already pay for. Open source.
</p>

<p align="center">
  <a href="https://github.com/nimishmehta/antria-ai/releases/latest/download/Antria-universal.dmg"><img src="assets/figures/download-mac.svg" alt="Download for Mac" height="52"></a>
  &nbsp;
  <a href="https://github.com/nimishmehta/antria-ai/releases/download/v0.2.10/Antria-Setup.exe"><img src="assets/figures/download-windows.svg" alt="Download for Windows" height="52"></a>
</p>

<p align="center">
  <a href="https://www.antria.ai">antria.ai</a> &nbsp;·&nbsp;
  <a href="docs/ARCHITECTURE.md">Architecture</a> &nbsp;·&nbsp;
  <a href="#run-it-from-source">Run from source</a> &nbsp;·&nbsp;
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

<p align="center">
  <img src="assets/hero-live-run.gif" alt="Antria working on a task live" width="620">
</p>

---

## How a task moves through the office

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/figures/office-line-dark.svg">
    <img src="assets/figures/office-line-light.svg" alt="An assembly line: a request leaves the in-tray, four of twenty role cards are raised, four benches build, an inspection gate checks, and finished files land in the out-tray" width="760">
  </picture>
</p>

1. **Ask.** One plain sentence. Your exact words are carried to every specialist, never paraphrased away.
2. **Staff.** The right people are picked from 20 roles in an instant, then refined while work has already begun.
3. **Build.** Specialists work at the same time and hand their parts to one lead, who keeps the job on your actual problem.
4. **Check.** Files pass the Results Gate before you see them. Failures go back on the return belt.
5. **Yours.** The real spreadsheet, document, deck or site. Not a description of one.

Three things stand beside the line the whole time: a **memory** of how you like things done, a **supervisor's clock**, and a **stop button** that always wins.

The same path as a plan, with the files that do each job:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/figures/blueprint-dark.svg">
    <img src="assets/figures/blueprint-light.svg" alt="Blueprint of how the interface, staffing, engine layer, supervisor, Results Gate and learning connect to the agent and your folder" width="760">
  </picture>
</p>

---

## What we built differently

### It checks its own work before you do

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/figures/results-gate-dark.svg">
    <img src="assets/figures/results-gate-light.svg" alt="An inspection bench: a file passes under nine probes, then one lens, then goes to one of three trays" width="760">
  </picture>
</p>

Most AI tools say "done" and leave the checking to you. Antria opens the file first.

- **Machine checks, zero tokens.** Does the file open? Do the spreadsheet's formulas recompute to the numbers shown? Any leftover placeholder text? Dead links, broken images, empty slides?
- **Then one fresh reviewer.** The cheapest model available, which never saw the work being made, compares the file with what you asked for. It cannot overrule a failed machine check.
- **Three honest endings.** Verified, sent back (two rounds at most), or *needs your eye*. A check that could not run is never counted as a pass.

[`lib/gate`](fleet-office/lib/gate)

### It gets back up on its own

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/figures/supervisor-dark.svg">
    <img src="assets/figures/supervisor-light.svg" alt="A time switch with a 20-second dial, four plungers of different heights, five lamps and a stop button" width="760">
  </picture>
</p>

Long AI jobs stall quietly. Every 20 seconds a supervisor checks each running task for four kinds of trouble: interrupted, waiting on a background job, stopped halfway, or frozen.

Each has its own patience, from 5 seconds for a crash to 20 minutes for silence, because a big build is allowed to be quiet. Then it picks the work up where it stopped. A task that keeps crashing is handed back to you after two failed restarts, and nothing is ever restarted more than five times. If you pressed stop, it stays stopped.

[`lib/supervisor.js`](fleet-office/lib/supervisor.js) is one pure function, so every decision it makes can be tested without running an AI.

### It says things once

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/figures/token-scale-dark.svg">
    <img src="assets/figures/token-scale-light.svg" alt="A letter scale: a stack of twenty and a half sheets outweighs a single sheet" width="760">
  </picture>
</p>

You pay for what an AI reads, so Antria is careful about what it sends.

- **Full instructions go once.** The first message carries about 25,300 characters of office rules. Every later message adds about 1,200.
- **Roles are read only when called.** Twenty playbooks sit in twenty small files. The lead sees the names; a playbook opens when that specialist is needed.
- **The same bytes every time.** Those files are rebuilt identically on every turn, so the provider's prompt cache can keep working.
- **Checking is mostly free.** Code does what code can. The AI reviewer reads at most 24,000 characters of any extract.

<sub>Sizes measured from this source with a one-line task in "Just handle it" mode. They count instructions Antria adds, not your files or the conversation.</sub>

### It learns you, cheaply and in the open

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/figures/learning-press-dark.svg">
    <img src="assets/figures/learning-press-light.svg" alt="A press turns five loose notes into one stamped rule card, filed in a small card box" width="760">
  </picture>
</p>

- **Noticing costs nothing.** Your edits and corrections are noted in a local file with no AI involved.
- **Five notes, one call.** Notes are batched, then a small model distils them into a few short rules.
- **Proof before use.** A rule the office inferred needs two pieces of evidence and enough confidence before it touches your work.
- **It stays small.** At most 120 rules on file, and about 550 tokens in any task.
- **It stays yours.** Everything is on your computer. Read, edit or delete any of it in the app.

[`lib/learnlog.js`](fleet-office/lib/learnlog.js) · [`lib/distiller.js`](fleet-office/lib/distiller.js) · [`lib/prefstore.js`](fleet-office/lib/prefstore.js)

---

## Skills made for a founder's week

General assistants know a little about everything. These know one founder job each, down to the template.

| When you need to… | Skill |
| --- | --- |
| Hear the truth about an idea, from a buyer *and* a seller | [`nimish-honest-take`](fleet-office/bundled-skills/nimish-honest-take) |
| Tell investors how the month went | [`investor-update`](fleet-office/bundled-skills/investor-update) |
| Scope and deliver client work | [`sow-kit`](fleet-office/bundled-skills/sow-kit) |
| Hire someone, start to finish | [`hiring-kit`](fleet-office/bundled-skills/hiring-kit) |
| Walk into a meeting ready, leave with owners | [`meeting-kit`](fleet-office/bundled-skills/meeting-kit) |
| Decide what matters this week | [`weekly-review`](fleet-office/bundled-skills/weekly-review) |
| Write the email in your own voice | [`email-drafts`](fleet-office/bundled-skills/email-drafts) |
| Keep everything on brand | [`brand-guidelines`](fleet-office/bundled-skills/brand-guidelines) |
| Get real Office files, not text | [`xlsx`](fleet-office/bundled-skills/xlsx) · [`docx`](fleet-office/bundled-skills/docx) · [`pptx`](fleet-office/bundled-skills/pptx) |

Antria also ships excellent open-source skills by other people. They are credited in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). A skill you add from GitHub is scanned on your computer first and pinned to the exact version that was scanned.

---

## Your work, your computer

There is no Antria server. The app runs on your machine and talks to your own Claude or ChatGPT plan, the same way that provider's own tool would. Close the window and running tasks keep going. [SECURITY.md](SECURITY.md) explains exactly what the app can touch.

## Run it from source

You need Node.js 20 or newer (22 for the OpenAI engine), and a Claude or ChatGPT plan.

```bash
git clone https://github.com/nimishmehta/antria-ai.git && cd antria-ai/fleet-office && npm ci && npm start
```

Then open `http://localhost:4517`. For the desktop app, run `npm ci && npm start` inside `desktop/` as well.

```bash
npm test
```

| Folder | What lives there |
| --- | --- |
| [`fleet-office/`](fleet-office) | The office: local server, interface, roles, gate, supervisor, learning |
| [`fleet-office/lib/engine/`](fleet-office/lib/engine) | Claude and Codex behind one interface |
| [`fleet-office/bundled-skills/`](fleet-office/bundled-skills) | Everything the team knows how to do |
| [`desktop/`](desktop) | The Mac and Windows app around it |
| [`docs/`](docs) | [Architecture](docs/ARCHITECTURE.md), and the source of the drawings on this page |

Only want the team, inside Claude itself? That is **[antria-office](https://github.com/nimishmehta/antria-office)**, the same twenty specialists as a plugin.

## Licence

The code is [MIT](LICENSE). The Antria name and logo are not; see [TRADEMARKS.md](TRADEMARKS.md).

<p align="center"><sub>Drawings built with <a href="https://github.com/wheresryan22/anatomy">Anatomy</a> (<a href="docs/figures">source</a>) · © 2026 Nimish Mehta</sub></p>
