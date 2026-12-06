# Safe cleanup with approval (template)

The product's signature scenario: **dangerous steps wait for a human**. The workflow lists what it *would* delete, then stops and waits. The approval reason tells the reviewer exactly where to look for the evidence.

## What it does

1. **list** — dry run: collects files older than 30 days, prints name + size + last write (shown in the drawer output)
2. **hold** — HITL stop: the instance goes `waiting`; the row shows the reason inline, Allow / Deny right there
3. **purge** — runs **only if allowed**; a Deny ends the run as canceled-with-reason

## Why it is safe

- The `purge` command ships as an **echo dry-run** — nothing is deleted until you edit it.
- The reviewer sees the exact file list in the node output *before* deciding — the audit trail records who approved what, when.
- Canceling while `waiting` is always possible (cooperative cancel).

## Edit before running

| Node | Param | Change to |
|------|-------|-----------|
| `list` | `command` | your real target directory and age threshold |
| `purge` | `command` | the real deletion command (keep it as narrow as the approved list) |

## Extension points

- **file trigger**: re-run automatically when new files appear, still gated by the approval.
- **branch**: route to a log-only node when the list comes back empty (needs a `train.control.branch` node).
