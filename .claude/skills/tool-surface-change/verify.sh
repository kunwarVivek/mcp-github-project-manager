#!/usr/bin/env bash
# Run every check that pins the MCP tool surface; name the step each failure maps to.
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"
fail=0
check() { # <label> <hint> <command...>
  local label=$1 hint=$2; shift 2
  if out=$("$@" 2>&1); then echo "PASS  $label"
  else echo "FAIL  $label -> $hint"; echo "$out" | tail -15 | sed 's/^/      /'; fail=1; fi
}
check "schema snapshot + version" "steps 4-5: bump schema-version.ts, run pnpm run schema:snapshot" \
  npx vitest run src/__tests__/unit/infrastructure/tools/schema-snapshot.test.ts
check "registration + catalog" "steps 3/7: TOOL_CATALOG, register-executors.ts, toBe(N)" \
  npx vitest run src/__tests__/unit/infrastructure/tools/tool-registration.test.ts src/__tests__/unit/infrastructure/tools/schema-generation.test.ts
check "doc counts" "step 6: count markers, docs/TOOLS.md, package.json description" \
  env -u MCP_TOOL_GROUPS npx tsx scripts/check-doc-counts.js
if [ "${1:-}" = "--sweep" ]; then
  check "action sweep" "step 2: missing case or need() guard (unrouted / crash-before-request)" \
    sh -c 'npx vitest run src/__tests__/e2e/tools/action-sweep.e2e.ts && node scripts/e2e-action-coverage.js'
fi
exit $fail
