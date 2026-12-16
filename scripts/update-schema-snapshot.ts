/**
 * Regenerate the committed compound-tool schema snapshot.
 *
 * Run after intentionally changing a tool's input schema AND bumping its
 * version in src/infrastructure/tools/compound/schema-version.ts.
 *
 * Usage: npm run schema:snapshot
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// Schemas do not depend on the target repo, but importing the tool registry
// validates the server config: give it placeholders when none are set. The
// import is dynamic because a static one would be evaluated before these lines.
process.env.GITHUB_OWNER ??= "schema-snapshot";
process.env.GITHUB_REPO ??= "schema-snapshot";
process.env.GITHUB_TOKEN ??= "schema-snapshot";
const { buildSchemaSnapshot } = await import(
  "../src/infrastructure/tools/compound/schema-snapshot"
);

const OUTPUT_PATH =
  "./src/__tests__/unit/infrastructure/tools/fixtures/compound-schema-snapshot.json";

const snapshot = buildSchemaSnapshot();
mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
writeFileSync(OUTPUT_PATH, `${JSON.stringify(snapshot, null, 2)}\n`);
console.log(`Wrote ${Object.keys(snapshot).length} tool schema entries to ${OUTPUT_PATH}`);
