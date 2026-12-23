# Contributing to Antria

Antria's code is open, and pull requests are welcome.

## Set up

Node.js 20 or newer.

```bash
cd fleet-office && npm ci && npm test
```

`npm start` opens the office at `http://localhost:4517`. Tests run in a throwaway
home folder. A normal `npm start` uses your real `~/.claude` and
`~/.founders-office`, the same ones the installed app uses.

To build the desktop app, run `npm ci && npm run dist:local` in `desktop/`. That
build is unsigned. It reinstalls `fleet-office` without development packages, so
run `npm ci` there again before you go back to working on it.

## Before you open a pull request

- `npm test` passes, and `npm run lint:engine` passes. The second one keeps every
  Claude- or Codex-specific detail inside `lib/engine/`.
- One change per pull request, with a test when behaviour changes.
- Say what a person using the app would notice.
- For anything large, open an issue first.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how the parts fit. Two files,
`fleet-office/server.js` and `fleet-office/public/app.js`, are much larger than they
should be. Pull requests that move a self-contained piece into `lib/` are especially
welcome.

## What else helps

- **Bug reports.** Antria works with real files on real machines, and that finds
  things tests never will. Use the template.
- **The job you were trying to do.** "I needed a weekly client summary and had to do
  X by hand" beats "add a summary button".
- **What confused you.** That is a bug too.

Search existing issues first, and never paste confidential work into one: issues are
public.

To change the team as a plugin for Claude, without the app, see
[antria-office](https://github.com/nimishmehta/antria-office).

## Security

Do not report a vulnerability in a public issue. See [SECURITY.md](SECURITY.md).

## Licence of contributions

By contributing you agree that your work is released under the [MIT licence](LICENSE).
