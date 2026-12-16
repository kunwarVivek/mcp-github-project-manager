# Project Field Values

Field values are written and read through the `manage_project` compound tool
(actions `set_field_value`, `get_field_value`, `clear_field_value`) — see
[TOOLS.md](../TOOLS.md). Run `discover_tools` with `action: "set_field_value"`
for the live parameter schema. This page documents how `value` is shaped per
field type.

## Value shapes

| Field type | `value` | Example |
|------------|---------|---------|
| Text | string | `"Updated description"` |
| Number | number | `42` |
| Date | ISO date string | `"2026-12-31"` |
| Single select | option name or id | `"In Progress"` |
| Multi select | array of option names or ids | `["frontend", "api"]` |
| Iteration | object with `iterationId` | `{ "iterationId": "ITERATION_ID" }` |

## Setting a value

```json
{
  "name": "manage_project",
  "arguments": {
    "action": "set_field_value",
    "projectId": "PVT_...",
    "itemId": "PVTI_...",
    "fieldId": "PVTF_...",
    "value": "In Progress"
  }
}
```

An iteration field takes the iteration object:

```json
{
  "name": "manage_project",
  "arguments": {
    "action": "set_field_value",
    "projectId": "PVT_...",
    "itemId": "PVTI_...",
    "fieldId": "PVTF_...",
    "value": { "iterationId": "ITERATION_ID" }
  }
}
```

## Reading and clearing

```json
{ "name": "manage_project", "arguments": { "action": "get_field_value", "projectId": "PVT_...", "itemId": "PVTI_...", "fieldId": "PVTF_..." } }
```

`value` is `null` when the field is unset. `clear_field_value` takes the same
three ids and unsets the field.

Milestone, assignee and label fields are built-in item properties rather than
project field values: use `manage_issues` (`update`) for them.
