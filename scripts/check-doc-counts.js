#!/usr/bin/env tsx

/**
 * Fail when the docs publish a different tool/action count than the code serves.
 *
 * The truth is derived at runtime from the ToolRegistry (the same source the
 * MCP `tools/list` response uses): every tool counts as a tool; every member of
 * a tool's `action` enum counts as an action.
 *
 * Docs state the numbers in marker spans so the check never guesses at prose:
 *
 *   <!-- count:tools -->21<!-- /count -->
 *   <!-- count:actions -->175<!-- /count -->
 *   <!-- count:actions:ai_plan -->7<!-- /count -->   (one tool's action count)
 *
 * TOOLS.md additionally checks each tool's "Action enum" line against the registry and lists `[name](#name) (N actions)` per tool; those are
 * checked against the registry too. package.json cannot hold comments, so its
 * `description` is checked against the "N tools (M actions)" phrase.
 *
 * Usage: npm run check:docs
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
await import("reflect-metadata");
// Building the registry loads config, which requires these; no GitHub call is made.
process.env.GITHUB_TOKEN ??= "check-doc-counts";
process.env.GITHUB_OWNER ??= "check-doc-counts";
process.env.GITHUB_REPO ??= "check-doc-counts";

const registryUrl = pathToFileURL(path.join(root, "src/infrastructure/tools/ToolRegistry.ts")).href;
const { ToolRegistry } = await import(registryUrl);

const tools = ToolRegistry.getInstance()
  .getToolsForMCP()
  .map((tool) => {
    const actions = tool.inputSchema?.properties?.action?.enum;
    return {
      name: tool.name,
      actions: Array.isArray(actions) ? actions.length : 0,
      enum: Array.isArray(actions) ? actions : [],
    };
  });

const expected = {
  tools: tools.length,
  actions: tools.reduce((sum, tool) => sum + tool.actions, 0),
};

/** Files that must carry marker spans, with the marker kinds each must have. */
const MARKED_DOCS = [
  { file: "README.md", kinds: ["tools", "actions"] },
  { file: "docs/TOOLS.md", kinds: ["tools", "actions"] },
  { file: "docs/architecture.md", kinds: ["tools", "actions"] },
  { file: "CONTRIBUTING.md", kinds: ["tools", "actions"] },
  {
    file: "docs/ai-features.md",
    kinds: ["actions:ai_generate", "actions:ai_analyze", "actions:ai_plan"],
  },
  { file: "AGENTS.md", kinds: ["tools", "actions"] },
  { file: "CLAUDE.md", kinds: ["tools", "actions"] },
];

const errors = [];
const MARKER = /<!-- count:(tools|actions)(?::(\w+))? -->(\d+)<!-- \/count -->/g;
const toolActions = new Map(tools.map((tool) => [tool.name, tool.actions]));

// Markers are checked wherever they appear, not only in the files that must carry them.
// docs/remediation/ is a dated history and keeps the counts of its time.
const required = new Map(MARKED_DOCS.map(({ file, kinds }) => [file, kinds]));
const trackedDocs = execFileSync("git", ["ls-files", "*.md"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter((file) => file && !file.startsWith("docs/remediation/") && file !== "CHANGELOG.md")
  .filter((file) => existsSync(path.join(root, file)));
const docsToCheck = [...new Set([...required.keys(), ...trackedDocs])].map((file) => ({
  file,
  kinds: required.get(file) ?? [],
}));

for (const { file, kinds } of docsToCheck) {
  const text = readFileSync(path.join(root, file), "utf8");
  const found = new Set();
  for (const match of text.matchAll(MARKER)) {
    const [, base, tool, value] = match;
    const kind = tool ? `${base}:${tool}` : base;
    const truth = tool ? toolActions.get(tool) : expected[base];
    found.add(kind);
    if (truth === undefined) {
      errors.push(`${file}: count:${kind} names a tool the registry does not have`);
    } else if (Number(value) !== truth) {
      errors.push(`${file}: count:${kind} says ${value}, registry has ${truth}`);
    }
  }
  for (const kind of kinds) {
    if (!found.has(kind)) errors.push(`${file}: no <!-- count:${kind} --> marker found`);
  }
}

// docs/TOOLS.md per-tool action counts.
const toolsDoc = readFileSync(path.join(root, "docs/TOOLS.md"), "utf8");
const byName = toolActions;
for (const match of toolsDoc.matchAll(/^\d+\. \[(\w+)\]\(#\w+\) \((\d+) actions\)/gm)) {
  const [, name, value] = match;
  if (!byName.has(name)) {
    errors.push(`docs/TOOLS.md: lists unknown tool ${name}`);
  } else if (Number(value) !== byName.get(name)) {
    errors.push(`docs/TOOLS.md: ${name} says ${value} actions, registry has ${byName.get(name)}`);
  }
}

// docs/TOOLS.md "Action enum" lines, per tool section, against the registry enum.
const enumsByName = new Map(tools.map((tool) => [tool.name, tool.enum]));
let section = null;
for (const line of toolsDoc.split("\n")) {
  const heading = /^#{2,4} `?(\w+)`?\s*$/.exec(line);
  if (heading) section = heading[1];
  const enumLine = /^\*\*Action enum:\*\*(.*)$/.exec(line);
  if (!enumLine) continue;
  if (!section || !enumsByName.has(section)) {
    errors.push(`docs/TOOLS.md: Action enum line outside a known tool section (${section})`);
    continue;
  }
  const documented = [...enumLine[1].matchAll(/`(\w+)`/g)].map((m) => m[1]);
  const actual = enumsByName.get(section);
  const missing = actual.filter((a) => !documented.includes(a));
  const extra = documented.filter((a) => !actual.includes(a));
  if (missing.length > 0 || extra.length > 0) {
    errors.push(
      `docs/TOOLS.md: ${section} Action enum differs from registry (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`
    );
  }
}

// package.json description.
const description = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).description;
const phrase = /(\d+) tools \((\d+) actions\)/.exec(description);
if (!phrase) {
  errors.push('package.json: description has no "N tools (M actions)" phrase');
} else {
  if (Number(phrase[1]) !== expected.tools) {
    errors.push(
      `package.json: description says ${phrase[1]} tools, registry has ${expected.tools}`
    );
  }
  if (Number(phrase[2]) !== expected.actions) {
    errors.push(
      `package.json: description says ${phrase[2]} actions, registry has ${expected.actions}`
    );
  }
}

if (errors.length > 0) {
  console.error(
    `Doc counts are out of sync (registry: ${expected.tools} tools, ${expected.actions} actions):`
  );
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log(`Doc counts match the registry: ${expected.tools} tools, ${expected.actions} actions.`);
