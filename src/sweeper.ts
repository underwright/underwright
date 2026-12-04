import type { IStore } from "./istore.js";
import { deliverWebhooks, getWebhookSubscribers, type OutboxStore } from "./outbox.js";
import { loadPolicy } from "./policy.js";

/** gh-326: push outbox events to policy webhook subscribers on their own
 *  timer, so a slow subscriber never delays lease/dispatch sweeps. Started
 *  only by the shared HTTP control plane (serveHttp) — per-agent stdio
 *  processes must not race each other on subscriber cursors. Runs outside
 *  any Store transaction. */
export function startOutboxDelivery(
  store: OutboxStore,
  intervalMs = 15_000,
  onError: (error: unknown) => void = error => console.error("[underwright] webhook delivery failed:", error),
) {
  let stopped = false;
  let running = false;
  let pending = Promise.resolve();
  const tick = () => {
    if (stopped || running) return;
    running = true;
    pending = (async () => {
      try {
        const subscribers = getWebhookSubscribers(loadPolicy());
        if (subscribers.length) await deliverWebhooks(store, subscribers, { budgetMs: Math.max(1_000, intervalMs * 2) });
      } catch (error) {
        onError(error);
      } finally {
        running = false;
      }
    })();
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await pending;
  };
}

/** In-review hygiene (gh-286): undelivered tasks never stay parked — the
 *  reconciler reclassifies them to 'blocked' every tick. The sweeper never
 *  marks a task complete (gh-282): completion requires an explicit
 *  complete_task call carrying report_evidence for every ac_id, so a timer
 *  must not close work — delivered tasks exit in_review through the
 *  closer/reviewer path, not through a sweep. */
async function sweepInReview(store: Partial<Pick<IStore, "listTaskIds" | "completeTask" | "reconcileInReview">>, onError: (e: unknown) => void) {
  try {
    await store.reconcileInReview?.("sweeper");
  } catch (error) {
    onError(error);
  }
}

/** One sweep at startup, then every minute. Stop waits for in-flight work. */
export function startLeaseSweeper(
  store: Pick<IStore, "sweepExpiredClaims"> & Partial<Pick<IStore, "sweepIdleDispatches" | "sweepExpiredNodeJobs" | "sweepClosedTaskJobs" | "listTaskIds" | "completeTask" | "reconcileInReview">>,
  intervalMs = 60_000,
  onError: (error: unknown) => void = error => console.error("[underwright] lease sweep failed:", error),
) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError("lease sweep interval must be positive and finite");
  }
  let stopped = false;
  let running = false;
  let pending = Promise.resolve();
  const tick = () => {
    if (stopped || running) return;
    running = true;
    pending = (async () => {
      try {
        try {
          await store.sweepExpiredClaims();
        } catch (error) {
          onError(error);
        }
        try {
          await store.sweepIdleDispatches?.();
        } catch (error) {
          onError(error);
        }
        try {
          await store.sweepExpiredNodeJobs?.();
        } catch (error) {
          onError(error);
        }
        try {
          await store.sweepClosedTaskJobs?.();
        } catch (error) {
          onError(error);
        }
        try {
          await sweepInReview(store, onError);
        } catch (error) {
          onError(error);
        }
      } finally {
        running = false;
      }
    })();
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await pending;
  };
}
