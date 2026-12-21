#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/opt/node@22/bin:$HOME/.local/bin:$PATH"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

mkdir -p runs .nightshift/state .nightshift/worktrees

echo "Running preflight checks..."
node scripts/preflight.mjs

if [[ ! -f dist/index.js ]]; then
  echo "Building TypeScript output..."
  npm run build
fi

STAMP="$(date -u +%Y-%m-%dT%H%M%SZ)"
LOG_FILE="runs/launcher-${STAMP}.log"

echo "Starting unattended Night Shift run (keeping Mac awake via caffeinate)..."
echo "Launcher log: $LOG_FILE"
echo "TIP: Keep your Mac plugged in to power and lid open (or clamshell with external power/display)."
echo ""

if command -v caffeinate >/dev/null 2>&1; then
  caffeinate -i npm run shift 2>&1 | tee -a "$LOG_FILE"
else
  npm run shift 2>&1 | tee -a "$LOG_FILE"
fi
