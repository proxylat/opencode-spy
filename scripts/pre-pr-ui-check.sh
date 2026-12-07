#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DESIGN_FILE="${DESIGN_FILE:-$HOME/.agents/DESIGN.md}"

if [ ! -f "$DESIGN_FILE" ]; then
  echo "pre-pr-ui-check: missing design spec: $DESIGN_FILE" >&2
  exit 1
fi

if [ -f "$ROOT/DESIGN.md" ]; then
  echo "pre-pr-ui-check: duplicate local DESIGN.md found; remove or review override" >&2
  exit 1
fi

if grep -rnIE 'neon-glow|cyberpunk|futuristic-hud|light-leak|luminous-led|text-shadow|drop-shadow' \
  "$ROOT/viewer" "$ROOT/plugins"; then
  echo "pre-pr-ui-check: forbidden style or effect from DESIGN.md found" >&2
  exit 1
fi

if ! grep -q '<html[^>]*lang=' "$ROOT/viewer/ui.html"; then
  echo "pre-pr-ui-check: viewer/ui.html must declare <html lang=...>" >&2
  exit 1
fi

(cd "$ROOT" && npm run lint && npm test)
echo "pre-pr-ui-check: PASS (checked against $DESIGN_FILE)"
