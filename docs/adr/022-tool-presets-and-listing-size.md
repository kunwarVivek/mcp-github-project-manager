# ADR-022: Tool presets and the size of `tools/list`

**Status:** Accepted
**Date:** 2026-12-07
**Deciders:** Vivek

## Context

A live walkthrough measured `tools/list` at 248 KB for the 21 tools (about 62k tokens) and an unfiltered `discover_tools` at 54 KB. A model pays that context on every turn whether or not it calls the tools, and a worker needs three of them. `MCP_TOOL_GROUPS` filters by capability group, which does not follow roles. About 40% of the listing was the hybrid schema (ADR-015) stating every parameter twice: once in the flat top-level `properties`, again in each action's `oneOf` variant.

## Decision

- **Role presets** `worker | reviewer | orchestrator | pm | exec | all` (default `all`) are one table, `PRESET_TOOLS` in `src/infrastructure/tools/compound/tool-presets.ts`. `ToolRegistry.getToolsForMCP(preset)` lists a tool only when the preset includes it and its group is enabled by `MCP_TOOL_GROUPS` (intersection). `discover_tools` is in every preset.
- The preset is chosen per connection: `MCP_TOOL_PRESET` for stdio and as the default for remote, `POST /mcp?preset=<name>` per remote request/session (the route keeps one MCP handler per preset). An unknown `?preset=` is a 400 naming the valid names; an unknown `MCP_TOOL_PRESET` stops startup. The `github://tools` resource follows the session's preset. A tool outside the preset is not registered on that server, so calling it is an unknown-tool error; `discover_tools` still describes it.
- **Listing schema trim** (`toListingSchema`, applied by `toMcpTool`): the flat top-level `properties` stay the one full description of every parameter; each `oneOf` variant keeps its action, `required`, summary and the names of the parameters it accepts (values `{}`), with `additionalProperties: false`. Protocol-level required/unknown-argument validation is therefore unchanged, and the strict zod schema still validates every call. `$schema` is dropped. The schema snapshot hashes the full `toJsonSchema`, so the contract version is not bumped by the presentation change.
- **`discover_tools`** with no arguments returns domain, tool, one-line summary and action names (about 7 KB); `domain`, `tool` and `action` return effects and parameters.
- A size-budget test pins `tools/list` bytes: `worker` under 60 KB, `all` under a fixed budget (measured plus about 10%).

## Consequences

- A worker lists about 34 KB (was 248 KB), all tools 148 KB (was 248 KB).
- Adding an action grows the budget; the test fails when a change regresses the size, and the budget is raised deliberately.
- pm and exec list the AI tools even without a provider key; those answer `meta.degraded` (listing depends on the preset, not on runtime provider state, so `tools/list` stays stable).
- A client that read parameter types from a `oneOf` variant must read them from the top-level `properties`.
