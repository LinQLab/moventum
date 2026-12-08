/**
 * Moventum WebUI — the `moventum serve` local server.
 *
 * Zero dependencies (node:http + single-file HTML), binds 127.0.0.1 only by default (local trust model).
 *
 *   GET  /                            Single-file WebUI
 *   GET  /api/instances               Instance list
 *   GET  /api/instances/:id           Instance details + node timeline + definition
 *   POST /api/instances/:id/approve   { decision: "allow" | "deny" }
 *   POST /api/instances/:id/recover   Crash recovery
 *   POST /api/instances/:id/cancel    Cooperative cancel (stops after the current node finishes)
 *   POST /api/instances/:id/retry     { fromNodeId?, overrides? } fork a failed instance and resume at the failed node
 *   GET  /api/definitions             Definition library (list, without the definition body)
 *   GET  /api/definitions/:id         One definition with its parsed workflow JSON
 *   GET  /api/events?limit=N          Global audit trail (instance + node + approval events, newest first)
 *   GET  /api/templates               Scenario template library (bundled .workflow.json files + doc summary)
 *   GET  /api/triggers                Trigger list (with workflow names + open missed debts)
 *   POST /api/triggers                { workflowId, expr, tz?, inputs? } create a cron trigger
 *   POST /api/triggers/:id/fire       Fire immediately (manual run / debt resolution)
 *   POST /api/triggers/:id/enable     Enable (recomputes next due from now)
 *   POST /api/triggers/:id/disable    Disable
 *   POST /api/triggers/debts/:runId/dismiss   Dismiss one missed-run debt
 *   DELETE /api/triggers/:id          Delete a trigger
 *   POST /api/run                     { workflow: <TrainDefinition> } import and execute
 *   POST /api/validate                { workflow: <TrainDefinition> } → { valid, errors, warnings } (no side effects)
 */

import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  initBarrel,
  upsertDefinition,
  listDefinitions,
  listInstancesWithWorkflowName,
  listActiveInstancesWithWorkflowName,
  getNodeExecutions,
  getInstance,
  getDefinition,
  listEvents,
  insertTrigger,
  listTriggers,
  getTrigger,
  deleteTrigger,
  setTriggerEnabled,
  listOpenMissedRuns,
  dismissTriggerRun,
  findEnabledWebhookTriggerByToken,
  listTriggerRuns,
  newTriggerId,
  updateTriggerSchedule,
} from "../barrel/repository.ts";
import { createCliEngine } from "../runtime.ts";
import { validateDefinition } from "../train/validate.ts";
import { parseCron, nextDue, assertValidTz, toSqliteTs } from "../tempo/cron.ts";
import { startScheduler, fireTriggerNow, fireTrigger, recordTriggerTick, type SchedulerHandle } from "../tempo/scheduler.ts";
import type { TrainDefinition, WorkflowInstance } from "../train/types.ts";

const UI_PATH = join(dirname(fileURLToPath(import.meta.url)), "ui.html");
const VENDOR_DIR = join(dirname(fileURLToPath(import.meta.url)), "vendor");
const BRAND_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "assets", "brand");
/** Brand assets served at fixed, traversal-safe paths (name → file under assets/brand). */
const BRAND_FILES: Record<string, { file: string; type: string }> = {
  "favicon.ico": { file: "icon/moventum.ico", type: "image/x-icon" },
  "icon.svg": { file: "icon/moventum-icon-round.svg", type: "image/svg+xml" },
  "icon-192.png": { file: "icon/icon-round-192.png", type: "image/png" },
  "icon-512.png": { file: "icon/icon-round-512.png", type: "image/png" },
  "lockup.svg": { file: "lockup.svg", type: "image/svg+xml" },
  "lockup-dark.svg": { file: "lockup-dark.svg", type: "image/svg+xml" },
};
const TEMPLATES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "templates");

const VENDOR_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
};

export interface ServeOptions {
  port?: number;
  host?: string;
}

export interface ServeHandle {
  port: number;
  close: () => Promise<void>;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(payload);
}

async function readBody(req: IncomingMessage, maxBytes?: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (maxBytes !== undefined && total > maxBytes) {
      throw new BodyTooLargeError(`body exceeds ${maxBytes} bytes`);
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

/** Thrown by readBody when the caller-declared cap is exceeded (mapped to HTTP 413). */
class BodyTooLargeError extends Error {}

export function startServe(options: ServeOptions = {}): Promise<ServeHandle> {
  const host = options.host ?? "127.0.0.1";
  const uiHtml = readFileSync(UI_PATH, "utf-8");

  const db = initBarrel();
  const engine = createCliEngine(db);

  // Trigger scheduler lives in this process (D-T1): fires due cron triggers, records missed debts.
  const scheduler: SchedulerHandle = startScheduler({ db, engine });

  /** Approval reason for waiting instances (from the current node's params.reason; null otherwise) */
  function approvalReason(row: Record<string, unknown>): string | null {
    if (row.status !== "waiting" || !row.current_node_id) return null;
    const defRow = getDefinition(db, String(row.workflow_id));
    if (!defRow) return null;
    try {
      const def = JSON.parse(defRow.definition) as TrainDefinition;
      const node = def.nodes?.find((n) => n.id === row.current_node_id);
      const reason = node?.params?.reason;
      return typeof reason === "string" ? reason : null;
    } catch {
      return null;
    }
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res);
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const path = url.pathname;
    try {
      // ── UI ────────────────────────────────────────
      if (req.method === "GET" && path === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(uiHtml);
        return;
      }

      // ── brand assets (fixed allow-list, no path traversal) ──
      if (req.method === "GET" && path.startsWith("/brand/")) {
        const entry = BRAND_FILES[path.slice("/brand/".length)];
        if (!entry) {
          json(res, 404, { error: "brand asset not found" });
          return;
        }
        try {
          const body = readFileSync(join(BRAND_DIR, entry.file));
          res.writeHead(200, { "Content-Type": entry.type, "Cache-Control": "public, max-age=86400" });
          res.end(body);
        } catch {
          json(res, 404, { error: "brand asset missing on disk" });
        }
        return;
      }
      if (req.method === "GET" && path === "/favicon.ico") {
        try {
          const body = readFileSync(join(BRAND_DIR, "icon", "moventum.ico"));
          res.writeHead(200, { "Content-Type": "image/x-icon", "Cache-Control": "public, max-age=86400" });
          res.end(body);
        } catch {
          res.writeHead(404);
          res.end();
        }
        return;
      }

      // ── vendored frontend assets (no path traversal) ──
      if (req.method === "GET" && path.startsWith("/vendor/")) {
        const name = path.slice("/vendor/".length);
        const safe = join(VENDOR_DIR, name);
        if (!safe.startsWith(VENDOR_DIR) || name.includes("..") || name.includes("/") || name.includes("\\")) {
          json(res, 404, { error: "not found" });
          return;
        }
        const type = VENDOR_TYPES[name.slice(name.lastIndexOf("."))] ?? "application/octet-stream";
        try {
          const body = readFileSync(safe);
          res.writeHead(200, { "Content-Type": type });
          res.end(body);
        } catch {
          json(res, 404, { error: `vendor asset not found: ${name}` });
        }
        return;
      }

      // ── GET /api/instances ────────────────────────
      // Active instances (waiting/running etc.) are always kept in full, never pushed out by old terminal ones; terminal takes the most recent 50.
      if (req.method === "GET" && path === "/api/instances") {
        const byId = new Map<string, Record<string, unknown>>();
        for (const r of listActiveInstancesWithWorkflowName(db, 500)) {
          byId.set(String(r.id), r as Record<string, unknown>);
        }
        for (const r of listInstancesWithWorkflowName(db, 50)) {
          if (!byId.has(String(r.id))) byId.set(String(r.id), r as Record<string, unknown>);
        }
        const rows = [...byId.values()]
          .sort((a, b) => String(b.started_at ?? "").localeCompare(String(a.started_at ?? "")))
          .map((r) => {
            const reason = approvalReason(r);
            return reason ? { ...r, approval_reason: reason } : r;
          });
        json(res, 200, { instances: rows });
        return;
      }

      // ── /api/instances/:id[...] ───────────────────
      const m = path.match(/^\/api\/instances\/([^/]+)(\/(approve|recover|cancel|retry))?$/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        const action = m[3];

        if (req.method === "GET" && !action) {
          const row = getInstance(db, id);
          if (!row) { json(res, 404, { error: `instance not found: ${id}` }); return; }
          const defRow = getDefinition(db, String(row.workflow_id));
          const execs = getNodeExecutions(db, id);
          const def = defRow ? (JSON.parse(defRow.definition) as TrainDefinition) : null;
          const nodeName = (nodeId: unknown): string | null => {
            if (!def || typeof nodeId !== "string") return null;
            const node = def.nodes.find((n) => n.id === nodeId);
            return node ? node.name : null;
          };
          json(res, 200, {
            instance: row,
            definition: def,
            executions: execs.map((e) => ({ ...e, node_name: nodeName(e.node_id) })),
          });
          return;
        }

        if (req.method === "POST" && action === "approve") {
          const body = JSON.parse((await readBody(req)) || "{}") as { decision?: string };
          if (body.decision !== "allow" && body.decision !== "deny") {
            json(res, 400, { error: "decision must be allow or deny" });
            return;
          }
          const defRow = getDefinition(db, String(getInstance(db, id)?.workflow_id ?? ""));
          if (!defRow) { json(res, 404, { error: `instance not found: ${id}` }); return; }
          engine.registerDefinition(JSON.parse(defRow.definition) as TrainDefinition);
          const instance: WorkflowInstance = await engine.resume(id, body.decision);
          json(res, 200, { status: instance.status });
          return;
        }

        if (req.method === "POST" && action === "recover") {
          const defRow = getDefinition(db, String(getInstance(db, id)?.workflow_id ?? ""));
          if (!defRow) { json(res, 404, { error: `instance not found: ${id}` }); return; }
          engine.registerDefinition(JSON.parse(defRow.definition) as TrainDefinition);
          const instance: WorkflowInstance = await engine.recover(id);
          json(res, 200, { status: instance.status });
          return;
        }

        // Cooperative cancel: set canceled immediately; the run loop stops once the in-flight node completes
        if (req.method === "POST" && action === "cancel") {
          const instance: WorkflowInstance = await engine.cancel(id);
          json(res, 200, { status: instance.status });
          return;
        }

        // Retry-from-failure: fork (parent stays terminal), inherit completed nodes, resume at the failed node
        if (req.method === "POST" && action === "retry") {
          const parent = getInstance(db, id);
          if (!parent) { json(res, 404, { error: `instance not found: ${id}` }); return; }
          const body = JSON.parse((await readBody(req)) || "{}") as {
            fromNodeId?: string;
            overrides?: Record<string, { params?: Record<string, unknown> }>;
          };
          const instance: WorkflowInstance = await engine.retryFrom(id, {
            fromNodeId: typeof body.fromNodeId === "string" ? body.fromNodeId : undefined,
            overrides: body.overrides && typeof body.overrides === "object" ? body.overrides : undefined,
          });
          json(res, 200, { instanceId: instance.id, status: instance.status });
          return;
        }
      }

      // ── GET /api/definitions ──────────────────────
      if (req.method === "GET" && path === "/api/definitions") {
        const rows = listDefinitions(db).map((d) => ({
          id: d.id,
          name: d.name,
          version: d.version,
          created_at: d.created_at,
        }));
        json(res, 200, { definitions: rows });
        return;
      }

      // ── GET /api/definitions/:id ──────────────────
      const dm = path.match(/^\/api\/definitions\/([^/]+)$/);
      if (req.method === "GET" && dm) {
        const id = decodeURIComponent(dm[1]);
        const row = getDefinition(db, id);
        if (!row) { json(res, 404, { error: `definition not found: ${id}` }); return; }
        json(res, 200, {
          id: row.id,
          name: row.name,
          version: row.version,
          workflow: JSON.parse(row.definition),
        });
        return;
      }

      // ── GET /api/events ───────────────────────────
      // Global audit trail, newest first. limit: default 100, hard-capped at 500 (fail-closed on nonsense).
      if (req.method === "GET" && path === "/api/events") {
        const rawLimit = Number(url.searchParams.get("limit") ?? 100);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 500) : 100;
        json(res, 200, { events: listEvents(db, limit) });
        return;
      }

      // ── GET /api/templates ────────────────────────
      // Scenario template library: scans templates/*.workflow.json (lazily, so edits need no restart).
      // Summary comes from the sibling .md — first paragraph after the "# title" line. Fail-open per
      // file: a broken template is skipped (never breaks the endpoint), missing dir → empty list.
      if (req.method === "GET" && path === "/api/templates") {
        const templates: Array<{ id: string; name: string; summary: string; workflow: unknown }> = [];
        let files: string[] = [];
        try {
          files = readdirSync(TEMPLATES_DIR).filter((f) => f.endsWith(".workflow.json")).sort();
        } catch {
          files = [];
        }
        for (const file of files) {
          try {
            const workflow = JSON.parse(readFileSync(join(TEMPLATES_DIR, file), "utf-8")) as TrainDefinition & {
              id?: string;
              name?: string;
            };
            let summary = "";
            try {
              const md = readFileSync(join(TEMPLATES_DIR, file.replace(/\.workflow\.json$/, ".md")), "utf-8");
              const m = md.match(/^# .+\n+([^#][^\n]+)/m);
              if (m) summary = m[1].trim();
            } catch {
              summary = "";
            }
            templates.push({ id: workflow.id ?? file, name: workflow.name ?? file, summary, workflow });
          } catch {
            // unreadable/unparseable template — skip it, endpoint stays healthy
          }
        }
        json(res, 200, { templates });
        return;
      }

      // ── /api/triggers ─────────────────────────────
      // Trigger management (M-T1 cron). Creation validates the expression and tz up front and
      // precomputes next_due_at; the scheduler loop in this process does the actual firing.
      if (req.method === "GET" && path === "/api/triggers") {
        const nameById = new Map(listDefinitions(db).map((d) => [String(d.id), String(d.name)]));
        const triggers = listTriggers(db).map((t) => ({
          ...t,
          workflow_name: nameById.get(String(t.workflow_id)) ?? String(t.workflow_id),
          runs: listTriggerRuns(db, String(t.id), 5),
        }));
        json(res, 200, { triggers, debts: listOpenMissedRuns(db) });
        return;
      }

      if (req.method === "POST" && path === "/api/triggers") {
        const body = JSON.parse((await readBody(req)) || "{}") as {
          workflowId?: string;
          kind?: string; // 'cron' (default) | 'webhook' | 'file'
          expr?: string; // cron
          tz?: string; // cron
          path?: string; // file
          debounceMs?: number; // file
          inputs?: Record<string, unknown>;
        };
        const workflowId = body.workflowId;
        const kind = body.kind ?? "cron";
        if (!workflowId || !["cron", "webhook", "file"].includes(kind)) {
          json(res, 400, { error: "body must be { workflowId, kind?: cron|webhook|file, ...kind params }" });
          return;
        }
        if (!getDefinition(db, workflowId)) {
          json(res, 404, { error: `workflow definition not found: ${workflowId}` });
          return;
        }

        const id = newTriggerId();
        let spec: Record<string, unknown>;
        let nextDueTs: string | null = null;

        if (kind === "cron") {
          if (typeof body.expr !== "string") {
            json(res, 400, { error: "expr (5-field cron) is required" });
            return;
          }
          let parsed;
          try {
            parsed = parseCron(body.expr);
          } catch (err) {
            json(res, 400, { error: err instanceof Error ? err.message : String(err) });
            return;
          }
          const tz = body.tz ?? "UTC";
          try {
            assertValidTz(tz);
          } catch {
            json(res, 400, { error: `unknown timezone: ${tz}` });
            return;
          }
          const due = nextDue(parsed, Date.now(), tz);
          if (due === null) {
            json(res, 400, { error: "expression never fires within 366 days (check day-of-month/month combination)" });
            return;
          }
          spec = { expr: body.expr, tz };
          nextDueTs = toSqliteTs(due);
        } else if (kind === "webhook") {
          // server-generated token (secrets module keeps ids unguessable); shown once in the UI
          spec = { token: `whk-${randomBytes(18).toString("base64url")}` };
        } else {
          // file-watch
          if (typeof body.path !== "string" || !body.path.trim()) {
            json(res, 400, { error: "path (file or directory to watch) is required" });
            return;
          }
          const debounceMs = Number(body.debounceMs ?? 500);
          if (!Number.isFinite(debounceMs) || debounceMs < 0) {
            json(res, 400, { error: "debounceMs must be a non-negative number" });
            return;
          }
          spec = { path: body.path, debounceMs: Math.round(debounceMs) };
        }

        insertTrigger(db, {
          id,
          kind,
          workflow_id: workflowId,
          spec: JSON.stringify(spec),
          inputs: body.inputs && typeof body.inputs === "object" ? JSON.stringify(body.inputs) : null,
          next_due_at: nextDueTs ?? undefined,
        });
        json(res, 200, { id, ...spec, next_due_at: nextDueTs });
        return;
      }

      // ── POST /api/hooks/<token> (M-T2 webhook) ─────────────
      // Fail-closed discovery: an unknown or disabled token is indistinguishable from no route (404).
      // Body (JSON, ≤1 MiB) becomes the instance inputs; 204-style minimal ack on success.
      const hm = path.match(/^\/api\/hooks\/([A-Za-z0-9_-]+)$/);
      if (req.method === "POST" && hm) {
        const token = decodeURIComponent(hm[1]);
        const trg = findEnabledWebhookTriggerByToken(db, token);
        if (!trg) { json(res, 404, { error: "not found" }); return; }
        let raw: string;
        try {
          raw = await readBody(req, 1024 * 1024); // 1 MiB cap
        } catch (err) {
          if (err instanceof BodyTooLargeError) { json(res, 413, { error: err.message }); return; }
          throw err;
        }
        let inputs: Record<string, unknown> = {};
        if (raw && raw.trim()) {
          try {
            const parsedBody = JSON.parse(raw) as unknown;
            if (parsedBody === null || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
              json(res, 400, { error: "webhook body must be a JSON object" });
              return;
            }
            inputs = parsedBody as Record<string, unknown>;
          } catch {
            json(res, 400, { error: "webhook body must be valid JSON" });
            return;
          }
        }
        try {
          const instanceId = fireTrigger({ db, engine }, trg as unknown as Record<string, unknown>, undefined, inputs);
          recordTriggerTick({ db, engine }, trg as unknown as Record<string, unknown>, "fired", "webhook", instanceId);
          json(res, 200, { instanceId });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          recordTriggerTick({ db, engine }, trg as unknown as Record<string, unknown>, "error", msg);
          json(res, 400, { error: msg });
        }
        return;
      }

      // /api/triggers/:id[/fire|/enable|/disable] and /api/triggers/debts/:runId/dismiss
      const tm = path.match(/^\/api\/triggers\/(debts\/)?([^/]+)(\/(fire|enable|disable|dismiss))?$/);
      if (req.method === "POST" && tm) {
        const isDebt = tm[1] === "debts/";
        const id = decodeURIComponent(tm[2]);
        const action = tm[4];

        if (isDebt) {
          if (action !== "dismiss") { json(res, 404, { error: "not found" }); return; }
          dismissTriggerRun(db, id);
          json(res, 200, { dismissed: id });
          return;
        }

        if (action === "fire") {
          const result = fireTriggerNow({ db, engine }, id);
          if (result.error) { json(res, 400, { error: result.error }); return; }
          json(res, 200, { instanceId: result.instanceId });
          return;
        }
        if (action === "enable" || action === "disable") {
          const trg = getTrigger(db, id);
          if (!trg) { json(res, 404, { error: `trigger not found: ${id}` }); return; }
          const enabling = action === "enable";
          setTriggerEnabled(db, id, enabling);
          if (enabling) {
            // Re-arm from now on enable: a stale past next_due_at would fire immediately on the
            // next tick (or record a debt after restart) — the human pressing "enable" means "from now".
            try {
              const spec = JSON.parse(String(trg.spec)) as { expr: string; tz?: string };
              const due = nextDue(parseCron(spec.expr), Date.now(), spec.tz ?? "UTC");
              updateTriggerSchedule(db, id, { next_due_at: due !== null ? toSqliteTs(due) : null });
            } catch {
              updateTriggerSchedule(db, id, { next_due_at: null });
            }
          }
          json(res, 200, { id, enabled: enabling });
          return;
        }
        json(res, 404, { error: "not found" });
        return;
      }

      const tdm = path.match(/^\/api\/triggers\/([^/]+)$/);
      if (req.method === "DELETE" && tdm) {
        const id = decodeURIComponent(tdm[1]);
        if (!getTrigger(db, id)) { json(res, 404, { error: `trigger not found: ${id}` }); return; }
        deleteTrigger(db, id);
        json(res, 200, { deleted: id });
        return;
      }

      // ── POST /api/validate ────────────────────────
      // Side-effect-free validation for the editor: same validator as /api/run, structured errors back.
      if (req.method === "POST" && path === "/api/validate") {
        const body = JSON.parse((await readBody(req)) || "{}") as { workflow?: unknown };
        const raw = body.workflow;
        if (!raw || typeof raw !== "object") {
          json(res, 400, { error: "body must be { workflow: <definition object> }" });
          return;
        }
        const check = validateDefinition(raw as TrainDefinition);
        json(res, 200, { valid: check.ok, errors: check.errors, warnings: check.warnings });
        return;
      }

      // ── POST /api/run ─────────────────────────────
      if (req.method === "POST" && path === "/api/run") {
        const body = JSON.parse((await readBody(req)) || "{}") as { workflow?: unknown };
        const raw = body.workflow;
        if (!raw || typeof raw !== "object") {
          json(res, 400, { error: "body must be { workflow: <definition object> }" });
          return;
        }
        const check = validateDefinition(raw as TrainDefinition);
        if (!check.ok) {
          const detail = check.errors.map((e) => `${e.path}: ${e.message}`).join("; ");
          json(res, 400, { error: `workflow definition invalid: ${detail}` });
          return;
        }
        const def = raw as TrainDefinition;
        engine.registerDefinition(def);
        upsertDefinition(db, {
          id: def.id,
          name: def.name,
          version: def.version,
          definition: JSON.stringify(def),
        });
        const instanceId = engine.createInstance(def.id, {});
        // Background execution: returns the instanceId immediately; the frontend polls for status
        void engine.run(instanceId).catch((err: unknown) => {
          console.error(`[serve] instance ${instanceId} crashed:`, err);
        });
        json(res, 200, { instanceId });
        return;
      }

      json(res, 404, { error: `not found: ${req.method} ${path}` });
    } catch (err) {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  return new Promise((resolve) => {
    server.listen(options.port ?? 0, host, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : (options.port ?? 0);
      resolve({
        port,
        close: () =>
          new Promise<void>((resolveClose) => {
            scheduler.stop();
            db.close();
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

// Direct execution entry: node src/serve/server.ts [--port 7788]
const isDirectRun =
  process.argv[1] && /server\.(ts|js)$/.test(process.argv[1].replace(/\\/g, "/"));
if (isDirectRun) {
  const portArg = process.argv.indexOf("--port");
  const port = portArg >= 0 ? Number(process.argv[portArg + 1] ?? 7788) : 7788;
  const handle = await startServe({ port });
  console.log(`moventum webui  →  http://127.0.0.1:${handle.port}  (ctrl+c to stop)`);
}
