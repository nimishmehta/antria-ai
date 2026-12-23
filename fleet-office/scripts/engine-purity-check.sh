#!/usr/bin/env bash
# Engine-purity guard.
#
# Nothing OUTSIDE lib/engine/ may reference an engine binary/spawn target, an engine
# home directory, a model-id literal, or an engine's native event-schema field/event
# names. This greps every tracked .js/.html file (minus lib/engine/, node_modules,
# vendor, build output) for the forbidden patterns and exits non-zero with the
# offending lines. Runs from the build/release script (the repo has no CI).
#
# Allowed and therefore NOT flagged:
#   - comment lines (// or * ...) — engine names in prose are fine
#   - the plain word "Claude"/"OpenAI" in UI text (rendered via engine.displayName)
#   - MCP tool ids like mcp__claude_ai_* (connector tool names, not engine coupling)
#   - any line carrying a `purity-allow` marker (a documented, legitimate reference —
#     e.g. the one-time migration's legacy ~/.claude source path, or a Phase-2 feature
#     UI string that WP-17 will gate). Grep for `purity-allow` to review every exception.
set -u
cd "$(dirname "$0")/.." || exit 2

# Forbidden regexes (extended). Each is a genuine engine-coupling leak.
PATTERNS=(
  "spawn\(['\"]claude['\"]"            # spawn the claude binary
  "spawn\(process\.env\.CLAUDE_BIN"    # spawn claude via env override
  "execFile[A-Za-z]*\(['\"]claude['\"]" # exec the claude binary
  "\|\| ['\"]claude['\"]"               # `process.env.CLAUDE_BIN || 'claude'`
  "process\.env\.CLAUDE_BIN"           # the claude binary env override
  "['\"/]\.claude['\"/]"               # ~/.claude / '.claude' / .claude/ home path
  "\.claude\.json"                     # engine home config file
  "\.codex['\"/]"                      # codex home path
  "claude-opus"                        # model id literal
  "claude-sonnet"                      # model id literal
  "claude-haiku"                       # model id literal
  "claude-[0-9]"                       # any claude-<n> model id
  "gpt-[0-9]"                          # codex model id literal
  "control_request"                    # claude stream-json control field
  "stream-json"                        # claude stream-json format name
  "thread\.started"                    # codex event name
  "turn\.completed"                    # codex event name
  "turn\.failed"                       # codex event name
  "claude\.ai"                         # engine web URL (allowlist belongs in the engine)
)

# Files to scan: js + html, excluding the engine layer and third-party/build trees.
# public/.pre-redesign is an untracked, dead pre-redesign backup (not shipped) — pruned.
# test/ is the engine layer's OWN unit test (it must reference
# engine internals/fixtures to test them) — it belongs with lib/engine/ for this guard.
FILES=$(find . \
  \( -path ./node_modules -o -path ./lib/engine -o -path ./.git -o -path ./graphify-out -o -path ./public/vendor -o -path ./public/.pre-redesign -o -path ./build -o -path ./self-improve -o -path ./agents -o -path ./test \) -prune \
  -o \( -name '*.js' -o -name '*.html' \) -print)

fail=0
for pat in "${PATTERNS[@]}"; do
  while IFS= read -r hit; do
    [ -z "$hit" ] && continue
    file="${hit%%:*}"; rest="${hit#*:}"; lineno="${rest%%:*}"; text="${rest#*:}"
    # Skip comment lines (leading // or * or /*) — engine names in prose are allowed.
    trimmed="$(printf '%s' "$text" | sed -e 's/^[[:space:]]*//')"
    case "$trimmed" in
      //*|\**|/\**) continue ;;
    esac
    # Skip MCP connector tool ids (not engine coupling).
    case "$text" in *mcp__claude_ai*) continue ;; esac
    # Skip any line explicitly marked purity-allow (documented legitimate reference).
    case "$text" in *purity-allow*) continue ;; esac
    echo "PURITY VIOLATION [$pat] $file:$lineno: $trimmed"
    fail=1
  done <<< "$(printf '%s\n' "$FILES" | xargs grep -anE "$pat" 2>/dev/null)"
done

if [ "$fail" -ne 0 ]; then
  echo ""
  echo "engine-purity-check: FAIL — engine literals found outside lib/engine/."
  exit 1
fi
echo "engine-purity-check: PASS — no engine literals outside lib/engine/."
exit 0
