#!/bin/bash
# Stage the capability skills into desktop/skills-bundle/ so electron-builder can copy
# them into the app. They land in Resources/skills and are seeded into ~/.claude/skills
# on first run (anything already there is backed up first).
#
# Everything comes from this repo. Two skills whose authors publish no licence are not
# redistributed here; run scripts/fetch-optional-skills.sh to pull them from upstream.
# A missing skill warns and is skipped — it never fails the build.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/../fleet-office/bundled-skills"
DEST="$HERE/skills-bundle"

SKILL_MANIFEST="
  xlsx pptx docx
  sow-kit brand-guidelines mcp-builder skill-creator
  email-drafts meeting-kit investor-update hiring-kit weekly-review
  nimish-honest-take graphify
  diagram excalidraw-diagram
  design-taste-frontend minimalist-ui redesign-existing-projects remotion-best-practices
  caveman caveman-commit caveman-compress caveman-help caveman-review caveman-stats
"

rm -rf "$DEST"
mkdir -p "$DEST"
BUNDLED=""; MISSING=""
for skill in $SKILL_MANIFEST; do
  if [ -f "$SRC/$skill/SKILL.md" ]; then
    cp -R "$SRC/$skill" "$DEST/$skill"
    BUNDLED="$BUNDLED $skill"
  else
    MISSING="$MISSING $skill"
  fi
done

echo "Staged capability skills:$BUNDLED"
[ -n "$MISSING" ] && echo "Skipped (optional, see scripts/fetch-optional-skills.sh):$MISSING"
exit 0
