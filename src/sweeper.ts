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
  // gh-72: an error reporter that throws must not turn the tick's promise
  // into an unhandled rejection — that kills the hosting process.
  const report = (error: unknown) => { try { onError(error); } catch { /* never let reporting kill the loop */ } };
  const tick = () => {
    if (stopped || running) return;
    running = true;
    pending = (async () => {
      try {
        const subscribers = getWebhookSubscribers(loadPolicy());
        if (subscribers.length) await deliverWebhooks(store, subscribers, { budgetMs: Math.max(1_000, intervalMs * 2) });
      } catch (error) {
        report(error);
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

/** Close-out drain: in_review is the parking lot for delivered work (gh-224
 *  showed nothing exits it on its own). Each tick attempts completeTask on a
 *  bounded slice — evidence-satisfied tasks close; the rest are left for
 *  humans/agents. `scoped` skips dispatchNext so sweep closes don't send
 *  next-task mail to a non-agent actor. */
const IN_REVIEW_SWEEP_BATCH = 5;

async function sweepInReview(store: Partial<Pick<IStore, "listTaskIds" | "completeTask" | "reconcileInReview">>, onError: (e: unknown) => void) {
  // gh-286: undelivered tasks never stay parked — reclassify them to
  // 'blocked' before trying to close what is left.
  try {
    await store.reconcileInReview?.("sweeper");
  } catch (error) {
    onError(error);
  }
  if (!store.listTaskIds || !store.completeTask) return;
  const parked = (await store.listTaskIds("in_review")) ?? [];
  // Random slice: the stable-ordered head would retry the same unclosable
  // tasks forever and never reach the rest of the pile.
  const batch = parked.sort(() => Math.random() - 0.5).slice(0, IN_REVIEW_SWEEP_BATCH);
  for (const id of batch) {
    try {
      // Error objects (unproven ac_ids, foreign claim) mean "not closable
      // yet" — the store already logs completions, nothing else to do.
      await store.completeTask(id, "sweeper", true);
    } catch (error) {
      onError(error);
    }
  }
}

/** One sweep at startup, then every minute. Stop waits for in-flight work. */
export function startLeaseSweeper(
  store: Pick<IStore, "sweepExpiredClaims"> & Partial<Pick<IStore, "sweepIdleDispatches" | "sweepExpiredNodeJobs" | "listTaskIds" | "completeTask" | "reconcileInReview">>,
  intervalMs = 60_000,
  onError: (error: unknown) => void = error => console.error("[underwright] lease sweep failed:", error),
) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError("lease sweep interval must be positive and finite");
  }
  let stopped = false;
  let running = false;
  let pending = Promise.resolve();
  // gh-72: every per-tick failure routes to onError and reporting itself can
  // never throw, so `pending` never rejects — a transient SQLITE_BUSY must not
  // take the stdio server down with an unhandled rejection.
  const report = (error: unknown) => { try { onError(error); } catch { /* never let reporting kill the loop */ } };
  const tick = () => {
    if (stopped || running) return;
    running = true;
    pending = (async () => {
      try {
        try {
          await store.sweepExpiredClaims();
        } catch (error) {
          report(error);
        }
        try {
          await store.sweepIdleDispatches?.();
        } catch (error) {
          report(error);
        }
        try {
          await store.sweepExpiredNodeJobs?.();
        } catch (error) {
          report(error);
        }
        try {
          await sweepInReview(store, report);
        } catch (error) {
          report(error);
        }
      } catch (error) {
        report(error);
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
