#!/bin/bash
# Fetch the two optional skills this repo does not redistribute, because their upstream
# repositories publish no licence. Review their terms before shipping a build with them.
#
#   remotion-best-practices  github.com/remotion-dev/skills   (Designer: motion video)
#   excalidraw-diagram       github.com/coleam00/excalidraw-diagram-skill
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/fleet-office/bundled-skills"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

git clone --quiet --depth 1 https://github.com/remotion-dev/skills "$TMP/remotion"
git clone --quiet --depth 1 https://github.com/coleam00/excalidraw-diagram-skill "$TMP/excalidraw"

SRC="$(find "$TMP/remotion/skills" -name SKILL.md -path '*remotion-best-practices*' -maxdepth 4 | head -1)"
[ -n "$SRC" ] || { echo "remotion-best-practices has moved upstream; copy it by hand." >&2; exit 1; }
rm -rf "$OUT/remotion-best-practices" "$OUT/excalidraw-diagram"
cp -R "$(dirname "$SRC")" "$OUT/remotion-best-practices"
rm -rf "$TMP/excalidraw/.git"
cp -R "$TMP/excalidraw" "$OUT/excalidraw-diagram"
echo "Added remotion-best-practices and excalidraw-diagram to $OUT"
