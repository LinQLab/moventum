# Security Policy

## Supported versions

Moventum is pre-1.0. Only the latest commit on `main` is supported.

## Reporting a vulnerability

Email **security@linqlab.dev** (or open a GitHub security advisory on this repository).
Please include: affected component (engine / serve / triggers / cli), a minimal reproduction,
and the storage schema version if relevant.

You will get an acknowledgment within 72 hours. Please keep details private until a fix ships.

## Scope notes

Moventum is a **local** automation engine: it executes shell commands and file operations on
the machine it runs on, gated by human approval. Of particular interest:

- Anything that lets a workflow reach a dangerous node **without** the approval gate.
- Webhook trigger URL forgery (secret-token guessing, timing attacks on token compare).
- Path traversal in serve routes (UI, vendor, brand assets must stay allow-listed).
- Recovery/replay duplicating a non-idempotent side effect (double delete, double transfer).
- Missed-schedule "debts" being auto-replayed — replay is always a human decision.
