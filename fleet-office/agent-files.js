'use strict';
/*
 * writeAgentDefs — materialize the office's role sub-agents for the ACTIVE engine.
 *
 * The mechanics of HOW a role is written for the worker to discover (Claude Code:
 * <dir>/.claude/agents/<key>.md; Codex: AGENTS.md + profiles) are engine-specific,
 * so they live in lib/engine/<engine>.js `materializeRoles`. This file is now a thin
 * pass-through kept for its stable call sites in server.js.
 *
 * Shape unchanged: agents = { key: { description, prompt } }. Returns true if written.
 * Idempotent: the same files are overwritten each launch; the engine never deletes
 * files it didn't write, so a founder's own agents survive untouched.
 */
const { getEngine } = require('./lib/engine');

function writeAgentDefs(dir, agents) {
  return getEngine().materializeRoles(dir, agents);
}

module.exports = { writeAgentDefs };
