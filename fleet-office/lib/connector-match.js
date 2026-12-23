'use strict';
/*
 * Connector name matching — the ONE place a catalog card is cross-referenced
 * against a live `claude mcp list` row. Extracted from server.js so it is unit
 * testable (the claude.ai-channel rename that broke "Zoom" → "Zoom for Claude"
 * had no test because the matcher was buried inline).
 *
 * WHY tolerant matching: connectors flow in under a claude.ai DISPLAY name the
 * app does not control, and Anthropic renames them (e.g. "Zoom" became
 * "claude.ai Zoom for Claude"). An exact-string match silently flips a truly
 * Connected connector to "not connected" the moment the display name drifts —
 * the reported bug. We instead match on a normalized token PREFIX so a catalog
 * "Zoom" still maps to a live "Zoom for Claude", while staying strict enough
 * (whole-token equality, in order) to never cross-match two different
 * connectors (e.g. "Google Drive" never matches "Google Calendar").
 */

// Lowercase, drop the "claude.ai " channel prefix, strip punctuation, collapse
// whitespace. "claude.ai Zoom for Claude" -> "zoom for claude".
function norm(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/^claude\.ai\s+/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
function tokens(s) { return norm(s).split(' ').filter(Boolean); }

// The mcp-list name a connector shows under when it flows in via the claude.ai
// channel. (Mirror of the old server.js catalogMcpName — single source now.)
function catalogMcpName(item) { return (item && item.claudeAiName) || ('claude.ai ' + (item && item.name)); } // purity-allow: connector naming

// Catalog tokens are an in-order prefix of the live-row tokens.
// e.g. catalog ["zoom"] is a prefix of live ["zoom","for","claude"] -> match.
function tokenPrefix(catalogName, liveName) {
  const ct = tokens(catalogName);
  const st = tokens(liveName);
  if (!ct.length || ct.length > st.length) return false;
  return ct.every((t, i) => st[i] === t);
}

// Does a live `mcp list` row (as produced by parseMcpList: {name,status,claudeAi,...})
// correspond to this catalog item?
function serverMatchesItem(item, s) {
  if (!item || !s) return false;
  const sName = String(s.name || '');
  const nn = norm(sName);
  const want = norm(catalogMcpName(item));
  const bare = norm(item.name);
  const id = String(item.id || '').toLowerCase();
  const isClaudeAi = /^claude\.ai\s/i.test(sName) || !!s.claudeAi;
  if (isClaudeAi) {
    // claude.ai channel: exact (after prefix strip) OR tolerant token-prefix so a
    // renamed display name ("Zoom for Claude") still maps to the "Zoom" card.
    if (nn === want || nn === bare) return true;
    if (tokenPrefix(item.name, sName)) return true;
    return false;
  }
  // A plain remote MCP row (added locally, not via claude.ai): match the bare
  // id or name exactly. Also honor a claude.ai-prefixed alias if one slipped in.
  if (!item.firstParty && (nn === id || nn === bare)) return true;
  if (nn === want) return true;
  return false;
}

// First live row that corresponds to the catalog item, or null. Order matters
// only when two rows both match (e.g. a connected "claude.ai Slack" and a
// needs-auth "plugin:design:slack") — the normalized matcher only accepts the
// claude.ai row, so the connected state wins regardless of list order.
function findCatalogServer(item, servers) {
  return (servers || []).find((s) => serverMatchesItem(item, s)) || null;
}

module.exports = { norm, tokens, tokenPrefix, catalogMcpName, serverMatchesItem, findCatalogServer };
