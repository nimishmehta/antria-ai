'use strict';
/*
 * WP-12..17 + WP-23 unit harness for the Codex engine. Runs WITHOUT a live Codex
 * login: it exercises the pure/parsing/config surface against recorded fixtures.
 * Uses a throwaway HOME so it never touches your real ~/.founders-office or ~/.codex.
 *
 *   node test/codex-engine.test.js
 * Exit 0 = all pass; exit 1 = a failure (printed).
 */
const os = require('os');
const fs = require('fs');
const path = require('path');

// Redirect HOME to a temp dir BEFORE requiring the engine (its paths are homedir-derived).
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-codex-test-'));
process.env.HOME = TMP_HOME;
process.env.CODEX_HOME = path.join(TMP_HOME, '.codex');
delete process.env.CODEX_BIN;

const codex = require('../lib/engine/codex.js');
const claude = require('../lib/engine/claude.js');

let pass = 0, fail = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; fails.push(name + (detail ? ' — ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

console.log('\n== WP-12: permission map → flag arrays ==');
ok('safe → read-only', eq(codex.permissionModeMap.safe, ['--sandbox', 'read-only']));
ok('default → workspace-write', eq(codex.permissionModeMap.default, ['--sandbox', 'workspace-write']));
ok('power → danger-full-access', eq(codex.permissionModeMap.power, ['--sandbox', 'danger-full-access']));
ok('map plan → safe flags', eq(codex.sandboxArgs('plan'), codex.permissionModeMap.safe));
ok('map bypassPermissions → power flags', eq(codex.sandboxArgs('bypassPermissions'), codex.permissionModeMap.power));
ok('map default → default flags', eq(codex.sandboxArgs('default'), codex.permissionModeMap.default));
ok('map acceptEdits → default flags', eq(codex.sandboxArgs('acceptEdits'), codex.permissionModeMap.default));

console.log('\n== WP-12: model map ==');
ok('worker → gpt-5.6-terra', codex.modelMap.worker === 'gpt-5.6-terra');
ok('deep → gpt-5.6-terra', codex.modelMap.deep === 'gpt-5.6-terra');
ok('chat → gpt-5.6-terra', codex.modelMap.chat === 'gpt-5.6-terra');
ok('fast → gpt-5.6-luna', codex.modelMap.fast === 'gpt-5.6-luna');
ok('modelIdToTier reverse', codex.modelIdToTier('gpt-5.6-terra') === 'chat');
ok('parseModelMention "use astra" → deep tier', codex.parseModelMention('please use astra') === codex.modelMap.deep);
ok('parseModelMention raw id', codex.parseModelMention('gpt-5.6-luna now') === 'gpt-5.6-luna');

console.log('\n== WP-12: JSONL event parser → normalized events ==');
// A recorded/mocked Codex --json stream (per spec event names).
const stream = [
  { type: 'thread.started', thread_id: 'th_ABC123', model: 'gpt-6-astra' },
  { type: 'turn.started' },
  { type: 'item.completed', item: { type: 'agent_message', text: 'Hello founder.' } },
  { type: 'item.started', item: { type: 'command_execution', command: 'ls -la' } },
  { type: 'item.completed', item: { type: 'file_change', path: '/tmp/proj/index.js' } },
  { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'linear', tool: 'linear.create_issue' } },
  { type: 'item.completed', item: { type: 'reasoning', text: 'secret thinking' } },
  { type: 'turn.completed', usage: { input_tokens: 120, output_tokens: 45, cache_read_input_tokens: 10 } },
];
const state = {};
const events = [];
for (const o of stream) for (const ev of codex.parseCodexEvent(o, state)) events.push(ev);
ok('thread.started → init w/ threadId captured', state.threadId === 'th_ABC123' && events[0].type === 'init' && events[0].sessionId === 'th_ABC123');
ok('agent_message → text full', events.some((e) => e.type === 'text' && e.full === 'Hello founder.'));
ok('command_execution → toolUse badge "command"', events.some((e) => e.type === 'toolUse' && e.badge === 'command'));
ok('file_change → toolUse badge "file change" + path', events.some((e) => e.type === 'toolUse' && e.badge === 'file change' && e.detail === '/tmp/proj/index.js'));
ok('mcp_tool_call → toolUse badge "mcp:linear"', events.some((e) => e.type === 'toolUse' && e.badge === 'mcp:linear'));
ok('reasoning → ignored (no event)', !events.some((e) => (e.full || '') === 'secret thinking'));
ok('turn.completed → result success + usage tokens', events.some((e) => e.type === 'result' && e.subtype === 'success' && e.usage && e.usage.inputTokens === 120 && e.usage.outputTokens === 45 && e.usage.cacheReadTokens === 10));

console.log('\n== WP-15/23: turn.failed classification ==');
const failLimit = codex.parseCodexEvent({ type: 'turn.failed', error: { code: 'rate_limit_exceeded', message: 'You have hit your usage limit' } }, {});
ok('turn.failed(rate_limit) → error kind limit', failLimit.some((e) => e.type === 'error' && e.kind === 'limit'));
ok('turn.failed → also emits result:error (finish-detection)', failLimit.some((e) => e.type === 'result' && e.subtype === 'error'));
const failAuth = codex.parseCodexEvent({ type: 'turn.failed', error: { code: 'unauthorized', message: 'please log in' } }, {});
ok('turn.failed(unauthorized) → error kind auth', failAuth.some((e) => e.type === 'error' && e.kind === 'auth'));
const failCtx = codex.parseCodexEvent({ type: 'turn.failed', error: { message: 'context window exceeded' } }, {});
ok('turn.failed(context) → error kind context', failCtx.some((e) => e.type === 'error' && e.kind === 'context'));
ok('classifyError connection-drop → crash not limit', codex.limitDetection.classifyError({ message: 'socket hang up' }) === 'crash');
ok('classifyError null on empty', codex.limitDetection.classifyError({}) === null);

console.log('\n== WP-13: normalized events → Claude-shaped transcript lines ==');
const tl = codex.normalizedEventToTranscriptLines({ type: 'text', full: 'Done.', model: 'gpt-6-astra' });
ok('text → assistant line w/ content[text]', tl[0].type === 'assistant' && tl[0].message.content[0].type === 'text' && tl[0].message.content[0].text === 'Done.');
const tlf = codex.normalizedEventToTranscriptLines({ type: 'toolUse', badge: 'file change', name: 'file change', detail: '/tmp/x.md' });
ok('file change → Write tool_use w/ file_path (file evidence)', tlf[0].message.content[0].type === 'tool_use' && tlf[0].message.content[0].name === 'Write' && tlf[0].message.content[0].input.file_path === '/tmp/x.md');
const tlr = codex.normalizedEventToTranscriptLines({ type: 'result', subtype: 'success', usage: { inputTokens: 5, outputTokens: 7 } });
ok('result → usage-carrying assistant line + result line', tlr.some((l) => l.type === 'assistant' && l.message.usage && l.message.usage.input_tokens === 5) && tlr.some((l) => l.type === 'result' && l.subtype === 'success'));
const tle = codex.normalizedEventToTranscriptLines({ type: 'error', kind: 'limit', message: 'x' });
ok('error(limit) → transcript sentence matching usageLimitTranscriptRegex', tle[0].message.content[0].text && codex.limitDetection.usageLimitTranscriptRegex.test(tle[0].message.content[0].text));

console.log('\n== WP-12/16: session-map read/write + resume arg construction ==');
codex.setThreadFor('app-ref-1', 'th_XYZ', '/work/proj');
ok('setThreadFor persists threadId', codex.threadFor('app-ref-1') === 'th_XYZ');
ok('setThreadFor persists cwd', codex.cwdFor('app-ref-1') === '/work/proj');
const freshArgs = codex.buildExecArgs({ prompt: 'do it', model: 'gpt-6-astra', permissionMode: 'default', cwd: '/work/proj', json: true });
ok('fresh exec args: exec + prompt + -m + sandbox + -C + --json', freshArgs[0] === 'exec' && freshArgs.includes('do it') && freshArgs.includes('-m') && freshArgs.includes('gpt-6-astra') && freshArgs.includes('--sandbox') && freshArgs.includes('-C') && freshArgs.includes('/work/proj') && freshArgs.includes('--json'));
ok('fresh exec args: NOT a resume', !freshArgs.includes('resume'));
const resumeArgs = codex.buildExecArgs({ prompt: 'continue', resume: 'app-ref-1', model: 'gpt-6-astra', permissionMode: 'default', cwd: '/work/proj', json: true });
ok('resume path 1 (relaunch): exec resume <threadId>', resumeArgs[0] === 'exec' && resumeArgs[1] === 'resume' && resumeArgs[2] === 'th_XYZ');
ok('resume path 2 (addTaskToSession): resolves same thread by ref', codex.buildExecArgs({ prompt: 'more', resume: 'app-ref-1', permissionMode: 'default', cwd: '/work/proj' })[2] === 'th_XYZ');
ok('resume path 3 (side-chat oneShot): unknown ref → fresh exec (no orphan)', codex.buildExecArgs({ prompt: 'aside', resume: 'never-seen', permissionMode: 'plan', cwd: '/work/proj' })[1] !== 'resume');

console.log('\n== WP-14: MCP registry → config.toml ==');
codex.writeRegistry({ servers: [] });
codex.mcp.add({ name: 'everything', transport: 'stdio', endpoint: 'npx -y @modelcontextprotocol/server-everything', env: ['API_KEY=abc'] });
codex.mcp.add({ name: 'linear', transport: 'http', endpoint: 'https://mcp.linear.app/sse' });
const reg = codex.readRegistry();
ok('registry holds both servers', reg.servers.length === 2 && reg.servers.find((s) => s.name === 'everything') && reg.servers.find((s) => s.name === 'linear'));
const cfg = codex.readConfigToml();
ok('config.toml [mcp_servers.everything] command+args', cfg.mcp_servers && cfg.mcp_servers.everything && cfg.mcp_servers.everything.command === 'npx' && Array.isArray(cfg.mcp_servers.everything.args));
ok('config.toml [mcp_servers.everything] env', cfg.mcp_servers.everything.env && cfg.mcp_servers.everything.env.API_KEY === 'abc');
ok('config.toml [mcp_servers.linear] url (http)', cfg.mcp_servers.linear && cfg.mcp_servers.linear.url === 'https://mcp.linear.app/sse');
codex.mcp.remove('linear');
ok('remove drops from config.toml', !codex.readConfigToml().mcp_servers.linear && codex.readConfigToml().mcp_servers.everything);
// Preserve unrelated keys.
const raw = fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
fs.writeFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'model = "gpt-6-astra"\n' + raw);
codex.syncConfigTomlFromRegistry();
ok('syncConfigTomlFromRegistry preserves other keys', codex.readConfigToml().model === 'gpt-6-astra');

console.log('\n== WP-15: local usage ledger ==');
codex.appendUsageLedger({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 5 });
codex.appendUsageLedger({ inputTokens: 200, outputTokens: 60 });
const s5 = codex.sumLedger(Date.now() - 5 * 60 * 60 * 1000);
ok('ledger sums tokens in 5h window', s5.inputTokens === 300 && s5.outputTokens === 110 && s5.totalTokens === 415 && s5.turns === 2);

console.log('\n== WP-15: usage() shape (local, honest caption) ==');
(async () => {
  const u = await codex.usage();
  ok('usage source local', u.source === 'local');
  ok('usage honest caption', /Estimated locally/.test(u.caption));
  ok('usage windows 5h + weekly, usedPct null', u.windows.length === 2 && u.windows[0].usedPct === null && /5-hour/.test(u.windows[0].label) && /Weekly/.test(u.windows[1].label));

  console.log('\n== WP-17: capability gate (codex OFF, claude ON) ==');
  ok('codex remoteControl false', codex.capabilities.remoteControl === false);
  ok('codex designSync false', codex.capabilities.designSync === false);
  ok('codex liveControlChannel false', codex.capabilities.liveControlChannel === false);
  ok('codex providerUsageApi false', codex.capabilities.providerUsageApi === false);
  ok('claude remoteControl true', claude.capabilities.remoteControl === true);
  ok('claude designSync true', claude.capabilities.designSync === true);
  ok('claude providerUsageApi true', claude.capabilities.providerUsageApi === true);
  const rc = await codex.remoteControlStart({ cwd: '/x' });
  ok('codex remoteControlStart → engine-unsupported', rc.error === 'engine-unsupported');
  const ds = await codex.design.status();
  ok('codex design.status → unsupported + honest message', ds.unsupported === true && /Claude Design/.test(ds.message));

  console.log('\n== WP-17: URL allowlist per engine ==');
  ok('codex allows chatgpt.com', codex.urlAllowRegex.test('https://chatgpt.com/auth'));
  ok('codex allows auth.openai.com', codex.urlAllowRegex.test('https://auth.openai.com/x'));
  ok('claude allows claude.ai', claude.urlAllowRegex.test('https://claude.ai/x'));

  console.log('\n== WP-6: materializeRoles → AGENTS.md + profiles ==');
  const wsDir = path.join(TMP_HOME, 'ws'); fs.mkdirSync(wsDir, { recursive: true });
  codex.materializeRoles(wsDir, { engineer: { description: 'Builds', prompt: 'You build.' }, designer: { description: 'Designs', prompt: 'You design.' } });
  const agentsMd = fs.readFileSync(path.join(wsDir, 'AGENTS.md'), 'utf8');
  ok('AGENTS.md has role sections', /## Role: engineer/.test(agentsMd) && /## Role: designer/.test(agentsMd));
  ok('config.toml has [profiles.engineer]', codex.readConfigToml().profiles && codex.readConfigToml().profiles.engineer);

  console.log('\n== interface parity with claude.js (server/liveworker consumers) ==');
  const need = ['name', 'displayName', 'binaryName', 'bin', 'version', 'spawn', 'execFile', 'spawnWorker', 'spawnTaskProcess', 'oneShot', 'usage', 'mcp', 'auth', 'paths', 'materializeRoles', 'installSkill', 'founderReadArgs', 'modelMap', 'modelIdToTier', 'modelDisplayNames', 'pickerModels', 'defaultModelId', 'parseModelMention', 'MODEL_RE', 'limitDetection', 'remoteControlStart', 'urlAllowRegex', 'design', 'capabilities'];
  const missing = need.filter((k) => typeof codex[k] === 'undefined');
  ok('codex exports every key claude exports (server consumers)', missing.length === 0, missing.join(','));
  ok('auth.status is a function', typeof codex.auth.status === 'function');
  ok('mcp.list/add/remove/authAction present', ['list', 'add', 'remove', 'authAction'].every((k) => typeof codex.mcp[k] === 'function'));

  // Summary
  console.log('\n==== RESULT: ' + pass + ' pass, ' + fail + ' fail ====');
  if (fail) { console.log('FAILURES:\n - ' + fails.join('\n - ')); }
  try { fs.rmSync(TMP_HOME, { recursive: true, force: true }); } catch { /* */ }
  process.exit(fail ? 1 : 0);
})();
