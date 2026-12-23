# Architecture

Antria is a small local server with a web interface, wrapped in a desktop app. It does
not contain an AI model. It drives one of two command-line agents, Claude Code or Codex,
that run under the user's own subscription.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/figures/office-line-dark.svg">
    <img src="../assets/figures/office-line-light.svg" alt="The office line: ask, staff, build, check, yours" width="760">
  </picture>
</p>

## Blueprint

```mermaid
flowchart TB
  subgraph shell["Desktop shell · desktop/main.js"]
    win["Window, updates, keep-awake"]
  end
  subgraph office["Local office · fleet-office/server.js · 127.0.0.1:4517"]
    ui["Interface<br/>public/app.js"]
    staff["Staffing<br/>founders.js · lib/roles.js"]
    gate["Results Gate<br/>lib/gate"]
    sup["Supervisor<br/>lib/supervisor.js"]
    learn["Learning<br/>lib/learnlog · distiller · prefstore"]
  end
  subgraph engine["One interface, two engines · lib/engine"]
    claude["claude.js"]
    codex["codex.js"]
  end
  files[("Your folder")]
  win --> ui
  ui -- "plain request" --> staff
  learn -- "short rules" --> staff
  staff -- "team files + your exact words" --> engine
  engine -- "reads and writes" --> files
  engine -- "finished turn" --> gate
  files --> gate
  gate -- "rework, 2 rounds at most" --> engine
  gate -- "verified, or needs your eye" --> ui
  sup -- "checks every 20 s, resumes" --> engine
  ui -- "edits and corrections" --> learn
```

## 1. Staffing

`classifyTeam` picks a team from keywords, so work starts at once. A model call refines the
team and the task name in the background. A task gets one to four specialists; the Founder is
always present, and multi-part work also gets a Chief of Staff. Roles a user creates are
eligible too.

`buildRoleAgents` writes one small agent file per role into the task's folder. Assigned roles
get their full playbook, the rest a short job line plus the shared office rules. Two properties
matter:

- **Your words travel.** Every file carries the original request verbatim, so an instruction
  such as "use our brand document" survives even if the lead summarises it badly.
- **The files are stable.** They are rebuilt byte for byte the same on every turn, which keeps
  the provider's prompt cache useful.

A worker talks to the office through a few plain markers in its text:

| Marker | Meaning |
| --- | --- |
| `@@STATUS@@` | One line of progress |
| `@@ASK@@` | A decision only the user can make. Work stops |
| `@@BLOCKED@@` | Something is missing, such as a connection |
| `@@HANDBACK@@` | "Your turn", used in *Check with me* mode |

There are two modes. *Just handle it* runs to a finished result. *Check with me* pauses after
each unit of work.

## 2. The Results Gate

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/figures/results-gate-dark.svg">
    <img src="../assets/figures/results-gate-light.svg" alt="The Results Gate" width="760">
  </picture>
</p>

`lib/gate/battery.js` runs first and uses no tokens. There are nine kinds of check; each file
gets the ones that suit its type.

| Check | What it proves |
| --- | --- |
| `exists` | The file is there and not empty |
| `opens` | A Word, Excel or PowerPoint file is a valid container |
| `text` | The document has text and no leftover placeholders |
| `totals` | Formulas recompute to the values stored in the sheet |
| `slides` | The deck has slides |
| `render`, `images` | A page renders without console errors and its images load |
| `links` | External links resolve |
| `image` | An image decodes and has real dimensions |

`lib/gate/verifier.js` then makes one bounded call to the cheapest model tier, in a fresh
context, with at most 24,000 characters of extract. `lib/gate/index.js` combines the two.

- A hard failure from the battery cannot be overruled by the verifier.
- A check that could not run is amber, never a pass.
- Rework goes back to the team at most twice. After that the user sees what is still wrong.

## 3. The supervisor

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/figures/supervisor-dark.svg">
    <img src="../assets/figures/supervisor-light.svg" alt="The supervisor" width="760">
  </picture>
</p>

`lib/supervisor.js` is a pure function: facts about a task in, one decision out. The server calls
it every 20 seconds.

| Case | Noticed when |
| --- | --- |
| Interrupted | The process died before a finished result. Retried after 5 s, then 30 s |
| Held | It ended its turn on a background job, 2 minutes ago |
| Open yield | It stopped without finishing, asking or handing back, 2 minutes ago |
| Frozen | Alive, but silent for 20 minutes. Longer than any normal single step |

A task interrupted again after two resumes is left for the user to restart. Five resumes of any kind
is the ceiling. A usage limit parks the task instead of burning tries, and a user's Stop is final.

`lib/task-liveness.js` holds a stronger design, a heartbeat on disk that would survive a crash of
the server itself. It is tested but **not connected yet**.

## 4. Token discipline

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/figures/token-scale-dark.svg">
    <img src="../assets/figures/token-scale-light.svg" alt="Instructions sent first against instructions sent after" width="760">
  </picture>
</p>

- The launch prompt adds 25,308 characters of instructions. A follow-up adds 1,236. This was
  measured with a one-line task in *Just handle it* mode, and excludes the task text, files,
  learned preferences and conversation history.
- The learning instruction is sent once per task.
- Learned preferences are capped at an estimated 400 tokens of core rules plus 150 on topic.
- Long code questions go through a graph index (`graphify`) rather than whole folders.

We do not publish a percentage saved, because we have not run a controlled comparison.

## 5. Learning

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/figures/learning-press-dark.svg">
    <img src="../assets/figures/learning-press-light.svg" alt="The learning press" width="760">
  </picture>
</p>

1. **Capture**, `learnlog.js`. Follow-ups, edits and outcomes are appended to a local file. No
   model is involved and nothing waits for it.
2. **Distil**, `distiller.js`. With five or more notes pending, or when the office
   is idle overnight, one call to a small model returns zero to five rules.
3. **Store**, `prefstore.js`. At most 30 rules per category and 120 in all. An inferred rule is
   used only with two pieces of evidence and a confidence of 0.7. A rule the user writes is used
   straight away.

Everything lives under `~/.founders-office`. The user can read, change or delete any rule.

## 6. Engines

Everything specific to Claude Code or Codex lives in `lib/engine/`, which turns both into the
same stream of events. `npm run lint:engine` fails if a provider's name or flags leak into the
rest of the code.

## 7. Skills

Bundled skills are copied to `~/.claude/skills` on first run. Anything already there is backed up
first. For a skill added from GitHub, `lib/antria-vet.js` scans the files locally and rates them
green, yellow or red, and `lib/skill-ledger.js` records the exact commit that was scanned.

## Where data lives

| Path | Contents |
| --- | --- |
| `~/.founders-office` | Settings, tasks, channels, learned rules |
| `~/.claude`, `~/.codex` | The engine's own sessions, sign-in and skills |
| The folder you pick | Your files, and what the team makes |

The server listens on `127.0.0.1` only.
