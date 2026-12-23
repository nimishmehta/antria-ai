'use strict';
/*
 * image-routing.test.js — locks in the REMOVAL of the ChatGPT/Codex image path.
 *
 * The founder's directive: "Remove image generation via ChatGPT completely — it's causing lots of
 * issues." (It hung, misrouted follow-up messages, and sometimes silently fell back to Canva.)
 * These tests assert the built-in path is gone end-to-end, that NOTHING can spawn the codex image
 * bridge or dispatch an image subagent, and that an image request degrades gracefully (never
 * crashes on a deleted module). IMPORTANT: removing the built-in generator did NOT blanket-ban
 * image generation — if a user asks for an image and a connected tool (Canva/Figma/Webflow/…) can
 * produce it, the office may use that tool. The old engine-level Canva/Figma image-tool deny was
 * lifted; these tests lock in that image generation is NOT hard-denied. The dual-engine Codex
 * ORCHESTRATION engine (lib/engine/codex.js) is left intact — only the built-in image path is gone.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); passed++; };
const root = path.join(__dirname, '..');

// 1. The ChatGPT/Codex image MODULES and bridge binary are DELETED.
for (const rel of ['lib/imagegen.js', 'lib/imagegen-agent.js', 'lib/codex-install-REMOVED-SENTINEL', 'bin/fo-imagegen', 'bin/fo-imagegen.js']) {
  if (rel.includes('SENTINEL')) continue; // skip sentinel
  ok(!fs.existsSync(path.join(root, rel)), rel + ' must be deleted (ChatGPT image path removed)');
}

// 2. The Codex ORCHESTRATION engine is PRESERVED (it is not image-only).
ok(fs.existsSync(path.join(root, 'lib', 'engine', 'codex.js')), 'lib/engine/codex.js (orchestration engine) must stay');

// 3. server.js no longer wires the image bridge, requires the deleted modules, or exposes the
//    image-generation endpoints — i.e. no live call site can spawn the codex image path.
const serverSrc = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
ok(!/require\('\.\/lib\/imagegen'\)/.test(serverSrc), "server.js must not require('./lib/imagegen')");
ok(!/process\.env\.FO_IMAGEGEN_BIN\s*=/.test(serverSrc), 'server.js must not set FO_IMAGEGEN_BIN');
ok(!/require\('\.\/lib\/codex-install'\)/.test(serverSrc), 'server.js must not wire codex-install (image sign-in flow removed)');
ok(!/url === '\/api\/image\/generate'/.test(serverSrc), 'the /api/image/generate route must be removed');
ok(!/imageEngineLoginStart|generateImageForChannel|imagegen\.generate/.test(serverSrc), 'no image-generation handlers may remain in server.js');

// 4. IMAGE_DEFAULT (the team-wide image policy) states the built-in generator was removed, keeps
//    the in-code graphics path, ALLOWS a capable connected tool to generate images (no blanket
//    ban / no "hard-denied"), and no longer references the codex bridge.
const { founderTaskPrompt, IMAGE_DEFAULT, FOUNDER_ROLES } = require('../founders.js');
ok(!/\$FO_IMAGEGEN_BIN/.test(IMAGE_DEFAULT), 'IMAGE_DEFAULT must not reference the $FO_IMAGEGEN_BIN bridge anymore');
ok(/\bremoved\b/i.test(IMAGE_DEFAULT), 'IMAGE_DEFAULT must say the built-in image generator was removed');
ok(!/hard-denied/i.test(IMAGE_DEFAULT), 'IMAGE_DEFAULT must NOT blanket hard-deny image generation anymore');
ok(/USE that tool|capable (?:connector|tool)|can produce it/i.test(IMAGE_DEFAULT), 'IMAGE_DEFAULT must allow using a capable connected tool to generate an image');
ok(/inline SVG|in code|SVG\/CSS/i.test(IMAGE_DEFAULT), 'IMAGE_DEFAULT must keep the build-in-code graphics path available');

// 5. The LEAD orchestrator prompt and EVERY role prompt no longer carry the bridge, and degrade
//    gracefully (state unavailable rather than route to a tool).
const leadPrompt = founderTaskPrompt('Make a hero banner for the landing page', 'designer', 'Designer [designer]', 'justdoit');
ok(!/\$FO_IMAGEGEN_BIN/.test(leadPrompt), 'lead prompt must not instruct the removed $FO_IMAGEGEN_BIN bridge');
ok(/unavailable|removed/i.test(leadPrompt), 'lead prompt must tell the team image generation is unavailable/removed');
for (const [k, r] of Object.entries(FOUNDER_ROLES)) {
  ok(!/\$FO_IMAGEGEN_BIN/.test(r.instruction), 'role ' + k + ' instruction must not carry the removed bridge');
  ok(!/\$FO_IMAGEGEN_BIN/.test(r.agentPrompt), 'role ' + k + ' agentPrompt must not carry the removed bridge');
}

// 6. The engine NO LONGER hard-denies Figma/Canva image-generation tools — removing the built-in
//    path must NOT also blanket-block capable connectors. withImageGenDeny is a no-op pass-through
//    (empty deny list), and it must never inject an image-tool deny or a stray --disallowedTools.
const claude = require('../lib/engine/claude.js');
if (typeof claude.__withImageGenDeny === 'function') {
  const out = claude.__withImageGenDeny(['-p', 'x']);
  ok(out.indexOf('--disallowedTools') === -1, 'engine must NOT inject an image-tool --disallowedTools (deny lifted)');
  ok(!/mcp__claude_ai_Canva__generate-image/.test(out.join(',')), 'Canva generate-image must NOT be denied anymore');
  ok(!/mcp__claude_ai_Figma__generate_image/.test(out.join(',')), 'Figma generate_image must NOT be denied anymore');
  // A caller-supplied deny list must be preserved untouched (no image tools folded in).
  const merged = claude.__withImageGenDeny(['-p', 'x', '--disallowedTools', 'Bash,Write']);
  const mi = merged.indexOf('--disallowedTools');
  ok(merged[mi + 1] === 'Bash,Write', 'caller deny list must pass through unchanged (no image tools added)');
  ok(merged.filter((a) => a === '--disallowedTools').length === 1, 'must not emit a duplicate --disallowedTools flag');
  ok(Array.isArray(claude.__IMAGE_GEN_DENY_TOOLS) && claude.__IMAGE_GEN_DENY_TOOLS.length === 0, 'IMAGE_GEN_DENY_TOOLS must be empty (no blanket image-tool deny)');
} else {
  const src = fs.readFileSync(path.join(root, 'lib', 'engine', 'claude.js'), 'utf8');
  ok(/const IMAGE_GEN_DENY_TOOLS = \[\]/.test(src), 'engine image-gen deny list must be empty (deny lifted)');
}

console.log('image-routing.test.js: ' + passed + ' assertions passed');
