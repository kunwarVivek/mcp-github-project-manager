#!/usr/bin/env bash
# PreToolUse(Edit|Write|MultiEdit): refuse hand edits to files that a command
# must produce, or that may hold secrets. Exit 2 blocks the edit and tells
# Claude which command to run instead.
set -uo pipefail
file=$(jq -r '.tool_input.file_path // empty')
[ -n "$file" ] || exit 0
name=$(basename "$file")
case "$name" in
  pnpm-lock.yaml | package-lock.json)
    echo "Do not hand-edit $name. Change package.json, then run 'pnpm install' AND 'npm install' so both lockfiles move together; verify with 'pnpm run check:lockfiles'." >&2
    exit 2 ;;
  compound-schema-snapshot.json)
    echo "Do not hand-edit $name. Bump the tool in src/infrastructure/tools/compound/schema-version.ts, then run 'pnpm run schema:snapshot'." >&2
    exit 2 ;;
  .env.example | .env.test)
    exit 0 ;; # tracked on purpose, hold no secrets
  .env | .env.*)
    echo "Do not edit $name: it may hold real credentials. Ask the user to change it, or edit .env.example." >&2
    exit 2 ;;
esac
exit 0
