'use strict';
/*
 * Connector Hub — offline unit tests (WP-1 six-marker parse + WP-3 URL capture).
 * Plain-node, no framework (repo has none). Run: `node test/connector-hub.test.js`.
 * The `claude mcp login --no-browser` URL-capture is the CEO-flagged riskiest piece
 * (CLI output drift breaks Connect) — its fixtures come first.
 */
const assert = require('assert');
const claude = require('../lib/engine/claude');

let passed = 0;
function ok(name, fn) { try { fn(); passed++; console.log('  ok  ' + name); } catch (e) { console.error('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; } }

// ---------------------------------------------------------------------------
// WP-1: six-marker status parse (research B.5). One fixture per marker + a
// multi-line failure reason + a claude.ai first-party line + a stdio server.
// ---------------------------------------------------------------------------
const LIST_FIXTURE = [
  'Checking MCP server health...',
  '',
  'notion: https://mcp.notion.com/mcp (HTTP) - ✔ Connected',
  'linear: https://mcp.linear.app/mcp (HTTP) - ! Needs authentication',
  'stripe: https://mcp.stripe.com (HTTP) - ✘ Failed to connect — 500 upstream error',
  'github: https://api.githubcopilot.com/mcp (HTTP) - ⏸ Pending approval',
  'zapier: https://mcp.zapier.com/api/mcp/mcp (HTTP) - ⊘ Disabled',
  'oldone: https://example.com/mcp (HTTP) - - Not configured',
  'claude.ai Slack: https://mcp.slack.com/mcp (HTTP) - ✔ Connected',
  'localfs: npx -y @modelcontextprotocol/server-filesystem ~/Documents - ✔ Connected',
].join('\n');

ok('parse: all six markers classify correctly', () => {
  const rows = claude.parseMcpList(LIST_FIXTURE);
  const by = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.strictEqual(by['notion'].status, 'connected');
  assert.strictEqual(by['linear'].status, 'needs-auth');
  assert.strictEqual(by['stripe'].status, 'error');
  assert.strictEqual(by['github'].status, 'pending');
  assert.strictEqual(by['zapier'].status, 'disabled');
  assert.strictEqual(by['oldone'].status, 'not-configured');
});
ok('parse: failure reason captured', () => {
  const r = claude.parseMcpList(LIST_FIXTURE).find((x) => x.name === 'stripe');
  assert.ok(/500 upstream error/.test(r.reason), 'reason was: ' + JSON.stringify(r.reason));
});
ok('parse: endpoint isolated from status + transport annotation', () => {
  const r = claude.parseMcpList(LIST_FIXTURE).find((x) => x.name === 'notion');
  assert.strictEqual(r.endpoint, 'https://mcp.notion.com/mcp');
  assert.strictEqual(r.transport, 'http');
});
ok('parse: claude.ai first-party flagged', () => {
  const r = claude.parseMcpList(LIST_FIXTURE).find((x) => x.name === 'claude.ai Slack');
  assert.strictEqual(r.claudeAi, true);
  assert.strictEqual(r.status, 'connected');
});
ok('parse: stdio server transport', () => {
  const r = claude.parseMcpList(LIST_FIXTURE).find((x) => x.name === 'localfs');
  assert.strictEqual(r.transport, 'stdio');
});
ok('parse: skips health-check banner + blanks, no phantom rows', () => {
  const rows = claude.parseMcpList(LIST_FIXTURE);
  assert.strictEqual(rows.length, 8);
});

// ---------------------------------------------------------------------------
// WP-3: URL capture from `mcp login --no-browser` transcripts (the risk).
// ---------------------------------------------------------------------------
ok('authurl: plain-text consent URL', () => {
  const t = 'Please open the following URL to authorize:\nhttps://mcp.notion.com/oauth/authorize?response_type=code&client_id=abc&scope=read\n\nPaste the redirect URL here:';
  assert.strictEqual(claude.extractMcpAuthUrl(t), 'https://mcp.notion.com/oauth/authorize?response_type=code&client_id=abc&scope=read');
});
ok('authurl: OSC-8 hyperlink survives line-wrap truncation', () => {
  const url = 'https://auth.linear.app/oauth/authorize?client_id=xyz&scope=read&state=longstatevalue123';
  const t = 'Open this link:\n\x1b]8;;' + url + '\x07https://auth.linear.app/oauth/aut…\x1b]8;;\x07\nWaiting for browser authorization...';
  assert.strictEqual(claude.extractMcpAuthUrl(t), url);
});
ok('authurl: skips the interactive banner link, picks the consent URL', () => {
  const t = 'Welcome to Claude Code\nhttps://claude.ai/code\nAuthorize:\nhttps://mcp.stripe.com/oauth/authorize?scope=all';
  assert.strictEqual(claude.extractMcpAuthUrl(t), 'https://mcp.stripe.com/oauth/authorize?scope=all');
});
ok('authurl: no URL yet → null (drives detached fallback)', () => {
  assert.strictEqual(claude.extractMcpAuthUrl('Starting sign-in...\n'), null);
});

// ---------------------------------------------------------------------------
// Adapter surface exists + degrades gracefully (deferred ops).
// ---------------------------------------------------------------------------
ok('adapter: enable/disable declared as unsupported (WP-10 deferred)', () => {
  const eng = require('../lib/engine/claude');
  assert.strictEqual(eng.mcp.enable('x').supported, false);
  assert.strictEqual(eng.mcp.disable('x').supported, false);
  assert.strictEqual(typeof eng.mcp.login, 'function');
  assert.strictEqual(typeof eng.mcp.logout, 'function');
  assert.strictEqual(typeof eng.mcp.get, 'function');
  assert.strictEqual(typeof eng.mcp.cancelLogin, 'function');
});

// ---------------------------------------------------------------------------
// WP-8: Codex `mcp list --json` auth_status mapping (research B.10) + WP-7 URL capture.
// ---------------------------------------------------------------------------
const codex = require('../lib/engine/codex');
ok('codex: auth_status not_logged_in → needs-auth', () => {
  assert.strictEqual(codex.mapCodexAuthStatus({ name: 'notion', auth_status: 'not_logged_in' }).status, 'needs-auth');
});
ok('codex: enabled=false → disabled (+reason)', () => {
  const r = codex.mapCodexAuthStatus({ name: 'x', enabled: false, disabled_reason: 'startup error' });
  assert.strictEqual(r.status, 'disabled');
  assert.ok(/startup error/.test(r.reason));
});
ok('codex: authed/enabled → connected', () => {
  assert.strictEqual(codex.mapCodexAuthStatus({ name: 'x', enabled: true, auth_status: 'authorized' }).status, 'connected');
});
ok('codex: unknown/unsupported auth = connected (no login needed)', () => {
  assert.strictEqual(codex.mapCodexAuthStatus({ name: 'x', auth_status: 'unsupported' }).status, 'connected');
});
ok('codex authurl: captures authorize URL from add --url stdout', () => {
  const t = 'Added notion. Authorize this server:\nhttps://mcp.notion.com/authorize?client_id=cx&response_type=code\nWaiting for authorization...';
  assert.strictEqual(codex.extractMcpAuthUrl(t), 'https://mcp.notion.com/authorize?client_id=cx&response_type=code');
});
ok('codex adapter: full lifecycle surface present', () => {
  for (const m of ['list', 'connect', 'login', 'logout', 'remove', 'get', 'enable', 'disable', 'cancelLogin']) assert.strictEqual(typeof codex.mcp[m], 'function', 'missing codex.mcp.' + m);
});

// ---------------------------------------------------------------------------
// WP-6: shared catalog JSON integrity (every entry usable by both engines/UI).
// ---------------------------------------------------------------------------
const catalog = require('../lib/connector-catalog.json').connectors;
ok('catalog: every entry has id, name, keywords, an engine flag, and a valid endpoint-or-firstParty', () => {
  for (const c of catalog) {
    assert.ok(c.id && c.name, 'id/name: ' + JSON.stringify(c));
    assert.ok(Array.isArray(c.keywords) && c.keywords.length, 'keywords missing for ' + c.id);
    assert.ok(c.worksOnClaude || c.worksOnCodex, 'no engine flag for ' + c.id);
    assert.ok(c.firstParty ? c.endpoint === null : /^https?:\/\//.test(c.endpoint || ''), 'endpoint invalid for ' + c.id);
  }
});
ok('catalog: ids unique', () => {
  const ids = catalog.map((c) => c.id); assert.strictEqual(ids.length, new Set(ids).size);
});

// ---------------------------------------------------------------------------
// REGRESSION — symptom #2: a connector shows "not connected" in the app while
// claude.ai shows it Connected. Root cause was an EXACT-string match against the
// claude.ai display name, which drifts (Anthropic renamed "Zoom" →
// "Zoom for Claude"). The real `claude mcp list` claude.ai channel also prints NO
// "(HTTP)" transport tag. This fixture is the REAL current format; the tolerant
// matcher must still resolve the catalog "zoom" card to Connected.
// ---------------------------------------------------------------------------
const match = require('../lib/connector-match');
const LIVE_CLAUDEAI_FIXTURE = [
  'Checking MCP server health…',
  '',
  'claude.ai Zoom for Claude: https://mcp.zoom.us/mcp/zoom/streamable - ✔ Connected',
  'claude.ai Microsoft 365: https://microsoft365.mcp.claude.com/mcp - ✔ Connected',
  'claude.ai Box: https://mcp.box.com - ! Needs authentication',
  'claude.ai Figma: https://mcp.figma.com/mcp - ✔ Connected',
  'plugin:design:figma: https://mcp.figma.com/mcp (HTTP) - ! Needs authentication',
].join('\n');
const CATALOG_BY_ID = Object.fromEntries(catalog.map((c) => [c.id, c]));

ok('status: renamed claude.ai connector ("Zoom for Claude") still maps to the Zoom card', () => {
  const rows = claude.parseMcpList(LIVE_CLAUDEAI_FIXTURE);
  const hit = match.findCatalogServer(CATALOG_BY_ID['zoom'], rows);
  assert.ok(hit, 'zoom catalog item matched no live row');
  assert.strictEqual(hit.status, 'connected');
  assert.strictEqual(hit.name, 'claude.ai Zoom for Claude');
});
ok('status: claude.ai live format (no "(HTTP)" tag) parses as connected', () => {
  const r = claude.parseMcpList(LIVE_CLAUDEAI_FIXTURE).find((x) => x.name === 'claude.ai Microsoft 365');
  assert.strictEqual(r.status, 'connected');
  assert.strictEqual(r.claudeAi, true);
});
ok('status: connected claude.ai row wins over a needs-auth plugin duplicate', () => {
  const rows = claude.parseMcpList(LIVE_CLAUDEAI_FIXTURE);
  const hit = match.findCatalogServer(CATALOG_BY_ID['figma'], rows);
  assert.ok(hit && hit.status === 'connected', 'figma should resolve to the connected claude.ai row');
  assert.strictEqual(hit.name, 'claude.ai Figma');
});
ok('status: token matcher does NOT cross-match different connectors', () => {
  // A live "Google Calendar" row must never satisfy the "Google Drive" card.
  const rows = claude.parseMcpList('claude.ai Google Calendar: https://calendarmcp.googleapis.com/mcp/v1 - ✔ Connected');
  assert.strictEqual(match.findCatalogServer(CATALOG_BY_ID['gdrive'], rows), null);
});

// ---------------------------------------------------------------------------
// REGRESSION — symptom #1: the Claude Design card fell back to the GENERIC
// https://claude.ai/customize/connectors link instead of the real sign-in URL.
// Fix uses the first-party headless `claude design-login --json` JSON-line stream.
// These assert the parser pulls the REAL claude.com consent URL (so the generic
// fallback never fires on a healthy flow) and reads the headless status JSON.
// ---------------------------------------------------------------------------
const PAGES_LINE = '{"event":"pages","url":"https://claude.com/cai/oauth/authorize?code=true&client_id=59637612&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A59161%2Fcallback&scope=user%3Adesign%3Aread&code_challenge=abc&code_challenge_method=S256&state=xyz","manual_url":"https://claude.com/cai/oauth/authorize?redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=xyz","manual_first":false}';

ok('design: parseLoginLine extracts the REAL claude.com sign-in URL (not the generic page)', () => {
  const ev = claude.design.parseLoginLine(PAGES_LINE);
  assert.strictEqual(ev.event, 'pages');
  assert.ok(/^https:\/\/claude\.com\/cai\/oauth\/authorize\?/.test(ev.url), 'url was: ' + ev.url);
  assert.ok(/localhost%3A59161%2Fcallback/.test(ev.url), 'localhost callback URL expected for seamless flow');
  assert.ok(/platform\.claude\.com/.test(ev.manualUrl), 'manual (code-paste) URL expected');
  assert.ok(!/customize\/connectors/.test(ev.url), 'must NOT be the generic connectors page');
});
ok('design: parseLoginLine reads the success + cancel done events', () => {
  const okEv = claude.design.parseLoginLine('{"event":"done","ok":true}');
  assert.ok(okEv.done && okEv.ok === true);
  const noEv = claude.design.parseLoginLine('{"event":"done","ok":false,"message":"The sign-in was cancelled."}');
  assert.ok(noEv.done && noEv.ok === false && /cancelled/i.test(noEv.message));
});
ok('design: parseLoginLine ignores non-JSON / banner noise', () => {
  assert.strictEqual(claude.design.parseLoginLine('Opening browser…'), null);
  assert.strictEqual(claude.design.parseLoginLine(''), null);
});
ok('design: parseStatusJson maps signed_in → authorized boolean, unknown → null', () => {
  assert.strictEqual(claude.design.parseStatusJson('{"available":true,"signed_in":false,"can_sign_in_here":true}').authorized, false);
  assert.strictEqual(claude.design.parseStatusJson('{"available":true,"signed_in":true}').authorized, true);
  assert.strictEqual(claude.design.parseStatusJson('Claude Design cannot be signed in from inside a Claude Code session.').authorized, null);
});

console.log('\n' + passed + ' assertions passed.');
