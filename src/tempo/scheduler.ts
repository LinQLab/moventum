/**
 * Moventum Tempo — trigger scheduler (design: docs/design/triggers.md, M-T1 cron).
 *
 * Lives inside the `moventum serve` process (D-T1: no separate daemon). One setInterval tick per
 * second compares `next_due_at` (SQLite datetime strings compare lexicographically = chronologically)
 * and fires due cron triggers through the exact same engine path as manual runs (D-T6: triggered
 * instances are first-class — HITL, audit, retry all inherit).
 *
 * Missed-run semantics (D-T3): on startup, an enabled trigger whose next_due_at is already in the
 * past gets a `missed` ledger record — a debt for a human to act on (WebUI banner: Run now /
 * Dismiss). The scheduler NEVER auto-replays missed schedules.
 */

import {
  getDefinition,
  getTrigger,
  insertTriggerRun,
  listEnabledTriggers,
  listOpenMissedRuns,
  newTriggerRunId,
  updateTriggerSchedule,
  updateTriggerState,
} from "../barrel/repository.ts";
import { fromSqliteTs, nextDue, parseCron, toSqliteTs } from "./cron.ts";
import { statSync } from "node:fs";

type DB = ReturnType<typeof import("../barrel/repository.ts").initBarrel>;
type Engine = Awaited<ReturnType<typeof import("../runtime.ts").createCliEngine>>;

export interface SchedulerHandle {
  stop: () => void;
}

interface SchedulerDeps {
  db: DB;
  engine: Engine;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Tick interval ms (tests use small values). */
  intervalMs?: number;
  onEvent?: (msg: string) => void;
}

/**
 * Fire one trigger now: same path as POST /api/run — register definition from the Barrel,
 * create the instance with trigger metadata in inputs, run in the background.
 * Returns the instance id; throws on definition problems (caller records the error).
 */
export function fireTrigger(
  deps: SchedulerDeps,
  trg: Record<string, unknown>,
  extraMeta?: Record<string, unknown>,
  overrideInputs?: Record<string, unknown>,
): string {
  const now = deps.now ?? Date.now;
  const workflowId = String(trg.workflow_id);
  const defRow = getDefinition(deps.db, workflowId);
  if (!defRow) throw new Error(`workflow definition not found: ${workflowId}`);
  deps.engine.registerDefinition(JSON.parse(defRow.definition));

  let inputs: Record<string, unknown> = {};
  if (typeof trg.inputs === "string" && trg.inputs.trim()) {
    inputs = JSON.parse(trg.inputs) as Record<string, unknown>;
  }
  const inputsWithMeta = {
    ...inputs,
    ...(overrideInputs ?? {}),
    trigger: { id: String(trg.id), kind: String(trg.kind), firedAt: toSqliteTs(now()), ...extraMeta },
  };

  const instanceId = deps.engine.createInstance(workflowId, inputsWithMeta);
  void deps.engine.run(instanceId).catch((err: unknown) => {
    // Background run failure is already visible via the instance's error state + /api/events;
    // only the console gets it here (never silent, never thrown into the tick loop).
    (deps.onEvent ?? ((m: string) => console.error(`[tempo] ${m}`)))(
      `instance ${instanceId} (trigger ${String(trg.id)}) crashed: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
  return instanceId;
}

/**
 * Advance a cron trigger's schedule: bookkeeping row + last_fired/next_due update.
 * status: fired (instance launched) | error (fire failed) | missed (debt only, no run).
 */
export function recordTriggerTick(
  deps: SchedulerDeps,
  trg: Record<string, unknown>,
  status: "fired" | "error" | "missed",
  detail?: string,
  instanceId?: string,
): void {
  const now = deps.now ?? Date.now;
  const nowTs = toSqliteTs(now());
  let nextDueTs: string | null = null;
  if (String(trg.kind) === "cron") {
    // only cron triggers carry a schedule; webhook/file-watch stay due-never by design
    try {
      const spec = JSON.parse(String(trg.spec)) as { expr: string; tz?: string };
      const parsed = parseCron(spec.expr);
      const due = nextDue(parsed, now(), spec.tz ?? "UTC");
      nextDueTs = due !== null ? toSqliteTs(due) : null;
    } catch {
      nextDueTs = null; // unparseable spec: stay due-never until a human fixes the trigger
    }
  }
  insertTriggerRun(deps.db, {
    id: newTriggerRunId(),
    trigger_id: String(trg.id),
    workflow_id: String(trg.workflow_id),
    status,
    detail,
    instance_id: instanceId,
  });
  updateTriggerSchedule(deps.db, String(trg.id), {
    last_fired_at: status === "missed" ? undefined : nowTs,
    next_due_at: nextDueTs,
  });
}

/**
 * Startup debt scan (D-T3): enabled cron triggers with next_due_at in the past get ONE `missed`
 * record each (never auto-replayed), then their schedule advances to the next future slot.
 */
export function scanMissed(deps: SchedulerDeps): number {
  const now = deps.now ?? (() => Date.now());
  const nowTs = toSqliteTs(now());
  let count = 0;
  for (const trg of listEnabledTriggers(deps.db)) {
    if (trg.kind !== "cron") continue;
    const dueAt = trg.next_due_at ? fromSqliteTs(String(trg.next_due_at)) : NaN;
    if (!Number.isFinite(dueAt) || dueAt > now()) continue;
    recordTriggerTick(deps, trg as unknown as Record<string, unknown>, "missed", `missed schedule due ${trg.next_due_at}`);
    count++;
  }
  return count;
}

/**
 * file-watch scan (M-T3): poll stat() fingerprints per enabled file trigger inside the same tick.
 * Design (docs/design/triggers.md): stat polling, never fs.watch (native watcher crashes take the
 * process down; a stat read cannot). First sight of a path only records the fingerprint (a serve
 * restart must not replay an old change); changes after that fire after debounceMs of stability.
 * State lives in triggers.state (scheduler-private, not exposed via the API).
 */
export function scanFileTriggers(deps: SchedulerDeps): number {
  const now = deps.now ?? Date.now;
  let fired = 0;
  for (const trg of listEnabledTriggers(deps.db)) {
    if (trg.kind !== "file") continue;
    let spec: { path?: string; debounceMs?: number };
    let state: { fp?: string; pendingSince?: number; pendingFp?: string } = {};
    try { spec = JSON.parse(String(trg.spec)); } catch { continue; }
    try { state = JSON.parse(String(trg.state ?? "{}")); } catch { state = {}; }
    if (!spec.path) continue;

    let fp: string;
    try {
      const st = statSync(spec.path);
      fp = `${st.mtimeMs}:${st.size}`;
    } catch {
      fp = "missing"; // path gone → also a state change (e.g. a build artifact removed)
    }

    if (state.fp === undefined) {
      // first observation after arming/restart: baseline only, never fire
      updateTriggerState(deps.db, String(trg.id), { fp });
      continue;
    }

    if (fp === state.fp) {
      if (state.pendingSince === undefined) continue; // quiet, nothing pending
      // fingerprint matches the confirmed baseline again before the window elapsed (change
      // reverted, or editor wrote identical content): cancel the pending window
      updateTriggerState(deps.db, String(trg.id), { fp });
      continue;
    }

    // fp differs from the confirmed baseline
    if (state.pendingFp === fp && state.pendingSince !== undefined) {
      // same pending change still visible: fire once the debounce window has elapsed
      const debounceMs = Math.max(0, spec.debounceMs ?? 500);
      if (now() - state.pendingSince < debounceMs) continue;
      try {
        const instanceId = fireTrigger(deps, trg as unknown as Record<string, unknown>, { file: { path: spec.path, fingerprint: fp } });
        recordTriggerTick(deps, trg as unknown as Record<string, unknown>, "fired", `file changed: ${spec.path}`, instanceId);
        updateTriggerState(deps.db, String(trg.id), { fp });
        fired++;
      } catch (err) {
        recordTriggerTick(deps, trg as unknown as Record<string, unknown>, "error", err instanceof Error ? err.message : String(err));
        updateTriggerState(deps.db, String(trg.id), { fp }); // do not loop on a broken workflow: same fingerprint
      }
      continue;
    }

    // brand-new change: (re)start the debounce window with the new fingerprint pending
    updateTriggerState(deps.db, String(trg.id), { fp: state.fp, pendingSince: now(), pendingFp: fp });
  }
  return fired;
}

/** Start the 1s scheduler loop inside the serve process. Returns a stop handle. */
export function startScheduler(deps: SchedulerDeps): SchedulerHandle {
  const now = deps.now ?? Date.now;
  const intervalMs = deps.intervalMs ?? 1000;
  const log = deps.onEvent ?? ((m: string) => console.log(`[tempo] ${m}`));

  const missed = scanMissed(deps);
  if (missed > 0) log(`${missed} trigger schedule(s) missed while serve was closed — recorded as debts, not auto-replayed`);

  // Re-entrancy guard: a tick that is still working must never overlap the next one (fire is
  // synchronous up to instance creation; engine.run is backgrounded, so ticks stay fast).
  let ticking = false;
  const timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    try {
      const nowTs = toSqliteTs(now());
      for (const trg of listEnabledTriggers(deps.db)) {
        if (trg.kind !== "cron") continue;
        if (!trg.next_due_at || String(trg.next_due_at) > nowTs) continue;
        try {
          const instanceId = fireTrigger(deps, trg as unknown as Record<string, unknown>);
          recordTriggerTick(deps, trg as unknown as Record<string, unknown>, "fired", undefined, instanceId);
          log(`trigger ${String(trg.id)} fired → instance ${instanceId}`);
        } catch (err) {
          recordTriggerTick(deps, trg as unknown as Record<string, unknown>, "error", err instanceof Error ? err.message : String(err));
          log(`trigger ${String(trg.id)} fire failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // M-T3: file-watch triggers share the tick (stat polling, debounced, never fs.watch)
      const fileFired = scanFileTriggers(deps);
      if (fileFired > 0) log(`${fileFired} file-watch trigger(s) fired`);
    } finally {
      ticking = false;
    }
  }, intervalMs);

  return {
    stop: () => clearInterval(timer),
  };
}

/** Immediate manual fire (API "Run now" / debt resolution): fire + bookkeeping, error-safe. */
export function fireTriggerNow(deps: SchedulerDeps, triggerId: string): { instanceId?: string; error?: string } {
  const trg = getTrigger(deps.db, triggerId);
  if (!trg) throw new Error(`trigger not found: ${triggerId}`);
  try {
    const instanceId = fireTrigger(deps, trg as unknown as Record<string, unknown>);
    recordTriggerTick(deps, trg as unknown as Record<string, unknown>, "fired", "manual", instanceId);
    return { instanceId };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    recordTriggerTick(deps, trg as unknown as Record<string, unknown>, "error", msg);
    return { error: msg };
  }
}
