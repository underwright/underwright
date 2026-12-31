import type { IStore } from "./istore.js";
import { NODE_STALE_MS } from "./node-protocol.js";
import { deliverWebhooks, getWebhookSubscribers, type OutboxStore } from "./outbox.js";
import { loadPolicy } from "./policy.js";
import { SWEEPER_ACTOR } from "./delivery.js";
import { withPgOperation } from "./pg-ops.js";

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
    pending = withPgOperation("outbox", async () => {
      try {
        const subscribers = getWebhookSubscribers(loadPolicy());
        if (subscribers.length) await deliverWebhooks(store, subscribers, { budgetMs: Math.max(1_000, intervalMs * 2) });
      } catch (error) {
        onError(error);
      } finally {
        running = false;
      }
    });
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
    await store.reconcileInReview?.(SWEEPER_ACTOR);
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
      await store.completeTask(id, SWEEPER_ACTOR, true);
    } catch (error) {
      onError(error);
    }
  }
}

/** gh-651: a node that stops polling used to vanish silently — alandesktop
 *  sat wedged on a fenced standby for ~2h, alive-but-useless, invisible on
 *  the board. Each tick emits one `poll_stale` event per node per
 *  continuous-stale episode (cleared when the node polls again), so the
 *  outage is a board-visible fact rather than a telemetry-file footnote. */
const staleNodeAlerts = new Map<string, number>();

export async function sweepStaleNodes(store: Partial<Pick<IStore, "listNodes" | "log">>, onError: (e: unknown) => void) {
  if (typeof store.listNodes !== "function" || typeof store.log !== "function") return;
  let nodes: any[];
  try { nodes = await store.listNodes(); } catch (error) { onError(error); return; }
  const now = Date.now();
  for (const node of nodes) {
    const lastPoll = node.last_poll_at ? Date.parse(node.last_poll_at) : NaN;
    const silentMs = Number.isFinite(lastPoll) ? now - lastPoll : NaN;
    if (node.state !== "approved" || !Number.isFinite(silentMs) || silentMs <= NODE_STALE_MS) {
      staleNodeAlerts.delete(node.id);
      continue;
    }
    if (staleNodeAlerts.has(node.id)) continue;
    staleNodeAlerts.set(node.id, now);
    try {
      await store.log("node", node.id, "poll_stale", SWEEPER_ACTOR, { name: node.name, last_poll_at: node.last_poll_at, silent_ms: Math.round(silentMs), liveness: node.liveness });
    } catch (error) { onError(error); }
  }
}

/** One sweep at startup, then every minute. Stop waits for in-flight work. */
export function startLeaseSweeper(
  store: Pick<IStore, "sweepExpiredClaims"> & Partial<Pick<IStore, "sweepIdleDispatches" | "sweepExpiredNodeJobs" | "sweepClosedTaskJobs" | "sweepTransientBlocks" | "listTaskIds" | "completeTask" | "reconcileInReview" | "listNodes" | "log">>,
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
    pending = withPgOperation("sweep", async () => {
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
          // gh-796: transient auto-blocks reopen once the cause clears.
          // needs-human and spec-gap artifacts are left parked.
          await store.sweepTransientBlocks?.();
        } catch (error) {
          onError(error);
        }
        try {
          await sweepInReview(store, onError);
        } catch (error) {
          onError(error);
        }
        try {
          await sweepStaleNodes(store, onError);
        } catch (error) {
          onError(error);
        }
      } finally {
        running = false;
      }
    });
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
