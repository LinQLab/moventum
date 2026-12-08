# Contributing to Moventum

Thanks for your interest — Moventum is pre-1.0 and moving fast. This guide keeps contributions
aligned with the project's core promise: **dangerous operations behind human approval, every
step on a replayable timeline.**

## Ground rules

1. **Fail closed.** Any change to the engine, triggers, or approval flow must fail closed:
   when unsure, stop and wait for a human — never auto-replay, never guess.
2. **Side effects stay idempotent.** Nodes declare their effect fingerprint; recovery replays
   only work whose fingerprint is unchanged. If your node type writes to the outside world,
   it must participate in this contract.
3. **SQLite is the spine.** All state (definitions, instances, node executions, events,
   trigger debts) lives in SQLite. No in-memory-only state that a crash would lose.
4. **No cloud dependency.** Moventum runs on the user's machine. Features must not require
   an external service to function.

## Dev workflow

```bash
npm install          # Node >= 22.18
npx tsc --noEmit     # typecheck
npm test             # full suite (unit + adapter + e2e)
```

- One logical change per commit; imperative subject lines (`feat:`, `fix:`, `test:`, `docs:`).
- New node types, trigger kinds, or CLI verbs need tests and a CHANGELOG entry under `[Unreleased]`.
- Workflow JSON changes: validate with `node src/cli/cli.ts validate <file>` and run the file
  once end-to-end before submitting.

## Reporting bugs

Open a GitHub issue with: the workflow JSON, the CLI output (`moventum list` + `moventum show
<instanceId>`), and the storage version (`~/.moventum/storage`). Redact anything sensitive —
we shouldn't see your secrets, and you shouldn't show them.

## Security issues

Do **not** open a public issue. See [SECURITY.md](SECURITY.md).
