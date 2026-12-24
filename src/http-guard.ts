import type { IncomingMessage, ServerResponse } from "node:http";
import { isTransientPgError } from "./pg-ops.js";
import { telemetry } from "./telemetry.js";

type Listener = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/** gh-737: node:http never awaits an async request listener, so any error a
 *  route rethrew (e.g. /worker/mcp re-raising a 40P01 from workerTool)
 *  became an unhandled rejection and exited the leader. Every request
 *  promise is now caught here: transient PG errors answer 503 + retry-after,
 *  anything else 500, and the failure is logged with its operation. */
export function guardedListener(handler: Listener): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    let pending: Promise<void>;
    try { pending = Promise.resolve(handler(req, res)); }
    catch (error) { pending = Promise.reject(error); }
    pending.catch(error => requestFailed(req, res, error));
  };
}

function requestFailed(req: IncomingMessage, res: ServerResponse, error: unknown) {
  const transient = isTransientPgError(error);
  const e = error as { code?: string; uwOp?: string; message?: string } | undefined;
  const path = (req.url ?? "").split("?")[0];
  try {
    console.error(`[underwright] request failed: ${req.method} ${path} ${e?.code ?? ""} ${e?.message ?? error}${e?.uwOp ? ` [op=${e.uwOp}]` : ""}`);
    telemetry().event("http.request_error", { method: req.method ?? "", path, code: e?.code ?? "unknown", op: e?.uwOp ?? null, transient });
  } catch { /* logging must never throw */ }
  try {
    if (!res.headersSent) {
      res.writeHead(transient ? 503 : 500, { "content-type": "application/json", ...(transient ? { "retry-after": "1" } : {}) })
        .end(JSON.stringify({ error: transient ? "transient database conflict, retry" : "internal error" }));
    } else if (!res.writableEnded) res.end();
  } catch { /* socket already gone */ }
}
