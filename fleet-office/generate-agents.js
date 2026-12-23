#!/usr/bin/env node
'use strict';
/*
 * Emit one Claude Code agent definition (.md) per founder role, from the single
 * source of truth in founders.js. Copy these into ~/.claude/agents/ (global) or
 * a project's .claude/agents/ to use them as real sub-agent types anywhere.
 *
 *   node generate-agents.js
 */
const fs = require('fs');
const path = require('path');
// Consume the MERGED roster (bundled founders.js + the user sidecar, user-wins),
// NOT founders.js alone — so user-added / user-edited roles are emitted too.
// See lib/roles.js.
const { loadMergedRoles, renderAgentMarkdown } = require('./lib/roles');
const FOUNDER_ROLES = loadMergedRoles();

// OUTPUT location:
//  - default / packaging: the in-bundle ./agents dir (the shipped default agent files).
//  - a USER machine must NEVER write the bundle — the runtime (server.js) writes merged
//    agent defs to the user agents home (~/.claude/agents) via lib/roles.writeUserAgentDef.
//    FO_AGENTS_OUT overrides the target here for that or for tests.
const OUT = process.env.FO_AGENTS_OUT ? path.resolve(process.env.FO_AGENTS_OUT) : path.join(__dirname, 'agents');
fs.mkdirSync(OUT, { recursive: true });

// ONE renderer (renderAgentMarkdown in lib/roles.js) is shared with the runtime writer
// so the build-time and runtime agent-file formats can never drift.
let n = 0;
for (const [key, r] of Object.entries(FOUNDER_ROLES)) {
  fs.writeFileSync(path.join(OUT, `${key}.md`), renderAgentMarkdown(key, r));
  n++;
}
console.log(`Wrote ${n} founder agent definitions to ${OUT}`);
