'use strict';
/*
 * Codex engine — Phase 2 (WP-12+). Not built yet.
 *
 * This stub exists so the selector has a valid target when config says
 * engine:"codex". Every method throws a clear error until Phase 2 implements the
 * real lib/engine/codex.js per the parity map. Phase 1 ships engine=claude only.
 */
const NOT_YET = () => { throw new Error('Codex engine not implemented yet (Phase 2 / WP-12+).'); };

module.exports = {
  name: 'codex',
  displayName: 'OpenAI',
  binaryName: 'codex',
  bin: NOT_YET,
  version: NOT_YET,
  spawnWorker: NOT_YET,
  spawnTask: NOT_YET,
  execFile: NOT_YET,
  auth: { status: NOT_YET, login: NOT_YET, switchAccount: NOT_YET },
  usage: NOT_YET,
  mcp: { list: NOT_YET, add: NOT_YET, remove: NOT_YET, login: NOT_YET },
  paths: { get sessionsDir() { return NOT_YET(); }, get projectsDir() { return NOT_YET(); }, get tasksDir() { return NOT_YET(); }, get skillsHome() { return NOT_YET(); }, get homeDir() { return NOT_YET(); }, transcriptFor: NOT_YET },
  materializeRole: NOT_YET,
  installSkill: NOT_YET,
  founderReadArgs: NOT_YET,
  modelMap: { worker: '', chat: '', deep: '', fast: '' },
  modelDisplayNames: {},
  pickerModels: [],
  defaultModelId: '',
  modelIdToTier: NOT_YET,
  parseModelMention: NOT_YET,
  MODEL_RE: /^[a-zA-Z0-9._-]{1,64}$/,
  limitDetection: { usageLimitRegex: /$^/, contextLimitRegex: /$^/, classifyError: () => null },
  capabilities: { remoteControl: false, designSync: false, liveControlChannel: false, providerUsageApi: false, nativeSubagents: false },
};
