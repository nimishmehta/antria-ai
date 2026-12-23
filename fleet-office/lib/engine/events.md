# Normalized worker event schema

Nothing OUTSIDE `lib/engine/` may parse an engine's native stream. Each engine file
translates its native stream into exactly these objects (verbatim from the spec):

```ts
// Session established. Claude: from system/init message. Codex: from thread.started.
{ type: 'init', sessionId: string, model: string }

// Assistant text. Engines that stream deltas set delta; engines that deliver whole
// blocks set full. Consumers must handle both.
{ type: 'text', delta?: string, full?: string }

// A tool ran. badge is a short human label for the activity strip
// (e.g. 'Bash', 'Edit', 'command', 'file change', 'mcp:linear').
{ type: 'toolUse', badge: string, name: string, detail?: string }

// Turn finished. Claude: from result message. Codex: from turn.completed / turn.failed.
{ type: 'result', subtype: 'success' | 'error',
  usage: { inputTokens: number, outputTokens: number, cacheReadTokens?: number } | null }

// Classified failure. kind drives app behavior
// (limit -> lapse handling, context -> compaction message, auth -> re-login, crash -> restart/resume).
{ type: 'error', kind: 'limit' | 'context' | 'auth' | 'crash', message: string }

// Informational: a deferred control action or engine quirk the UI should surface honestly.
{ type: 'notice', message: string }

// Process ended. (Claude engine also carries a small stderr tail for finish-detection.)
{ type: 'exit', code: number | null, signal: string | null, stderr?: string }
```

The `@@ASK@@` / `@@BLOCKED@@` / `@@STATUS@@` / `@@HANDBACK@@` marker protocol is
prompt-injected and engine-neutral. It stays as-is on both engines, arrives inside
`text` events, and is parsed where it is parsed today (liveworker.js / server.js).
Marker parsing is NEVER moved into the engine layer.
