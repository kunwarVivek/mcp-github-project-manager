#!/usr/bin/env bash
# PostToolUse(Edit|Write|MultiEdit): apply Biome safe fixes to the edited file.
# Exit 2 feeds remaining diagnostics back to Claude; `pnpm run lint` must exit 0.
set -uo pipefail
file=$(jq -r '.tool_input.file_path // empty')
case "$file" in *.ts | *.tsx | *.js | *.mjs | *.cjs | *.json) ;; *) exit 0 ;; esac
[ -f "$file" ] || exit 0
biome="${CLAUDE_PROJECT_DIR:-.}/node_modules/.bin/biome"
[ -x "$biome" ] || exit 0 # deps not installed: stay silent, the gate still runs lint
if ! out=$("$biome" check --write --no-errors-on-unmatched --error-on-warnings "$file" 2>&1); then
  printf 'Biome found problems it cannot fix in %s:\n%s\n' "$file" "$out" >&2
  exit 2
fi
