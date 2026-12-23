---
name: vercel
description: Deploy and manage sites on Vercel via the Vercel CLI — login check, link, preview vs production deploy, env vars, logs, rollback. Preview by default; production needs explicit go-ahead.
---

# Vercel Deploy Playbook

Boring, safe, reversible deploys via the Vercel CLI. Preview by default. Production is
outward-facing and irreversible — it is GATED behind explicit founder confirmation.

Run all commands from the project directory (the folder with the app / `package.json`).

## 0. Which `vercel` binary — ALWAYS use the app-managed one

The office ships and auto-installs its own Vercel CLI (no manual setup for the founder).
It is exported as the env var **`VERCEL_BIN`**. In EVERY command below, if `$VERCEL_BIN`
is set, run it in place of bare `vercel` — e.g. `"$VERCEL_BIN" whoami`, `"$VERCEL_BIN"`,
`"$VERCEL_BIN" --prod`. Only fall back to bare `vercel` when `$VERCEL_BIN` is empty.
This is why CONNECT can succeed while a bare-`vercel` DEPLOY says "command not found":
bare `vercel` may not be on PATH, but `$VERCEL_BIN` always points at the managed install.

## 1. Preflight — is the account connected?

```bash
"${VERCEL_BIN:-vercel}" whoami
```

- Prints the username → connected, continue.
- Fails / "not authenticated" → STOP. Tell the founder in plain words: "Vercel isn't
  connected yet — open the office and connect Vercel, then I'll deploy." Do NOT run
  `vercel login` yourself in AUTO (it's an interactive browser OAuth); the office has a
  one-click Connect Vercel button that drives it.
- `command not found` → you ran bare `vercel` but the app-managed CLI wasn't on PATH.
  Retry the command using `"$VERCEL_BIN"` (see section 0). If `$VERCEL_BIN` is unset too,
  the office is still provisioning the CLI in the background — wait a moment and retry
  once; if it still fails, tell the founder "the office is finishing Vercel setup, try the
  deploy again in a minute." Do NOT tell the founder to run `npm i -g vercel` — install is
  automatic and requires no terminal.

## 2. Link the project (bind this folder to a Vercel project)

```bash
vercel projects ls     # see existing projects + their production domains
vercel link            # bind this folder to a project (creates .vercel/)
```

FIRST-LINK SAFETY (do not skip): before you confirm the link, show the founder the
EXACT project name and the production domain it will attach to, in plain words —
"This folder will link to project **acme-web** (live at **app.acme.com**). Yes, that one?"
— and get an explicit "yes, that one" BEFORE proceeding. Linking the wrong project means
a later deploy silently overwrites the wrong live site. Only use `vercel link --yes`
(non-interactive) once the founder has confirmed the exact target. A linked folder has a
`.vercel/` directory; check it if unsure which project you're pointed at.

## 3. Preview deploy — DEFAULT, safe

```bash
vercel
```

Returns a unique **preview URL** (nothing customer-facing changes). This is what you do
for "deploy", "ship it", "put it up so I can see it". Surface the preview URL to the
founder as a clickable link.

## 4. Production deploy — GATED

### 4a. Prod preflight — CHECK ENV VARS FIRST (foot-gun)

A preview can pass green while production is missing env vars — the founder experiences
that as "the office broke my live site." So BEFORE any prod deploy:

```bash
vercel env ls          # list env vars per environment
```

Confirm every env var the app needs (API keys, DB URLs, secrets it reads at runtime) is
present in the **Production** environment. If any required one is missing, STOP — do not
deploy. Tell the founder in plain words: "Before I put this live, [SERVICE] needs its key
set for production or the live site will break. Want me to add it?" Add with
`vercel env add <NAME> production`, then re-check, then proceed.

### 4b. The prod gate — @@ASK@@ before going live

Only after the founder has EXPLICITLY said to go to production/live for real. In office
AUTO mode, raise `@@ASK@@` FIRST, and the ask must name, in plain English:
- **WHAT** is going live (which project / what changed),
- **TO WHOM** — real customers will see it immediately,
- the **exact production URL / domain** it will land on,
- and the safety net: "if anything looks wrong I can undo it in one step with a rollback."

Example ask: "This will put the new pricing page LIVE at **app.acme.com** where all your
real customers will see it right away. If it looks wrong I can roll it back in one step.
Go ahead?"

```bash
vercel --prod
```

Outward-facing and irreversible-in-place (it moves the live domain) — never prod-deploy
unprompted. After it succeeds, report the production URL in plain language, and remind the
founder that `vercel rollback` reverts it instantly if needed.

## 5. Environment variables

```bash
vercel env ls                       # list
vercel env add <NAME> <env>         # add (env = production | preview | development)
vercel env rm <NAME> <env>          # remove
vercel env pull .env.local          # pull into a local file
```

Secrets are sensitive — never echo their values back to the founder or into logs.

## 6. Logs & inspect (when something breaks)

```bash
vercel logs <url|deployment>        # runtime logs for a deployment
vercel inspect <url|deployment>     # details: build, status, URL, aliases
vercel ls                           # recent deployments
```

## 7. Rollback — the one-tap undo (safety net)

If a prod deploy looks wrong, DO NOT hot-patch under pressure. Revert instantly:

```bash
vercel rollback                     # revert production to the previous deployment
vercel rollback <url>               # revert to a specific earlier deployment
```

This is the reason the prod gate can feel safe: going live is reversible in one step.
Lead with it whenever a deploy looks off, and mention it in the prod-gate ask so the
founder knows approving prod isn't a one-way door.

Promote (gated, same risk class as `--prod`):

```bash
vercel promote <url>                # make a specific deployment the live production one
```

## 8. Custom domain — so "live" means THEIR domain, not *.vercel.app

A deploy on `something.vercel.app` isn't really "live" to a founder — they want their own
domain. To attach one:

```bash
vercel domains ls                   # domains already on the account
vercel domains add <domain> <project>   # attach e.g. app.acme.com to the project
vercel domains inspect <domain>     # see verification + DNS status
```

DNS, in plain words for the founder: their domain's DNS (at their registrar — GoDaddy,
Namecheap, Cloudflare, etc.) must point at Vercel. Vercel will show the exact record to
add — usually an **A record** to `76.76.21.21` for a root domain (`acme.com`), or a
**CNAME** to `cname.vercel-dns.com` for a subdomain (`app.acme.com`). Tell the founder the
exact record to add (or offer to walk them through their registrar); changes can take a
few minutes to a few hours to take effect. Confirm it's verified with
`vercel domains inspect` before calling the domain "live."

## Always

- Report the deployment **URL** to the founder as a plain, clickable link — not a wall of
  CLI output.
- Preview is the default. Production, promote, and rollback all touch the live site → gated.
- If `vercel whoami` fails, stop and route the founder to connect Vercel; don't retry blindly.
