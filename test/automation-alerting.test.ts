import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTelemetry, telemetry } from "../src/telemetry.js";
import { automationEventsFromOtlpTraces, appendAutomationEvents, writeAutomationState, startOtlpCollector } from "../src/otel-collector.js";
import { evaluateAutomation, runAutomationMonitor, type HealthProbe } from "../src/automation-monitor.js";
import { startLeaseSweeper } from "../src/sweeper.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  initTelemetry({ backend: "off" });
  for (const f of cleanup.splice(0).reverse()) await f();
});

function tmpdir_() {
  const dir = mkdtempSync(join(tmpdir(), "uw-auto-alert-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const healthy: HealthProbe = { ok: true, status: 200, duration_ms: 4 };
const now = Date.parse("2026-12-03T15:00:00Z");
const okEvent = (component: string, offsetMs = 0, extra: Partial<any> = {}) => ({
  ts: new Date(now - offsetMs).toISOString(), name: `${component}.tick`, component, status: "ok" as const, ...extra,
});

describe("OTLP telemetry exporter", () => {
  it("emits OTLP/HTTP JSON spans and metrics without throwing", async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const fetchImpl = (async (url: any, init: any) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    initTelemetry({ backend: "otlp", endpoint: "http://collector.example", resource: { service: "underwright-test" }, fetchImpl });
    telemetry().event("node.heartbeat", { "automation.component": "node-heartbeat", node_id: "n1", status: "ok" });
    telemetry().metric("queue.depth", 3, { node_id: "n1" });
    await telemetry().flush?.();

    expect(calls.map(c => c.url)).toEqual(["http://collector.example/v1/traces", "http://collector.example/v1/metrics"]);
    const span = calls[0].body.resourceSpans[0].scopeSpans[0].spans[0];
    expect(span.name).toBe("node.heartbeat");
    expect(span.traceId).toMatch(/^[a-f0-9]{32}$/);
    expect(span.spanId).toMatch(/^[a-f0-9]{16}$/);
    expect(span.status.code).toBe(1);
    expect(calls[0].body.resourceSpans[0].resource.attributes).toContainEqual({ key: "service.name", value: { stringValue: "underwright-test" } });
    expect(calls[1].body.resourceMetrics[0].scopeMetrics[0].metrics[0].gauge.dataPoints[0].asDouble).toBe(3);
  });
});

describe("automation OTLP collector", () => {
  it("reduces OTLP spans to automation events and persists state", async () => {
    const dir = tmpdir_();
    const stateFile = join(dir, "state.json");
    const body = {
      resourceSpans: [{
        resource: { attributes: [{ key: "service.name", value: { stringValue: "underwright" } }] },
        scopeSpans: [{ scope: { name: "underwright" }, spans: [
          { name: "watch.tick", startTimeUnixNano: "1764772200000000000", endTimeUnixNano: "1764772201000000000", attributes: [{ key: "automation.component", value: { stringValue: "watch" } }], status: { code: 1 } },
          { name: "github_sync", startTimeUnixNano: "1764772200000000000", endTimeUnixNano: "1764772202000000000", attributes: [{ key: "repo", value: { stringValue: "underwright/underwright" } }], status: { code: 2, message: "gh down" } },
        ] }],
      }],
    };
    const events = automationEventsFromOtlpTraces(body);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ component: "watch", status: "ok", duration_ms: 1000 });
    expect(events[1]).toMatchObject({ component: "github-sync", status: "error", error: "gh down", repo: "underwright/underwright" });
    writeAutomationState(stateFile, appendAutomationEvents({ version: 1, updated_at: "", events: [], metrics: [] }, events, now));
    const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
    expect(persisted.events).toHaveLength(2);
  });

  it("accepts POST /v1/traces over HTTP and exposes /state", async () => {
    const dir = tmpdir_();
    const stateFile = join(dir, "state.json");
    const collector = await startOtlpCollector({ host: "127.0.0.1", port: 0, stateFile });
    cleanup.push(() => collector.close());
    initTelemetry({ backend: "otlp", endpoint: `http://127.0.0.1:${collector.port}`, resource: { service: "test" } });
    telemetry().event("watch.tick", { "automation.component": "watch", status: "ok" });
    telemetry().metric("node.active_jobs", 0, { "automation.component": "node-heartbeat", node_id: "n1", status: "ok" });
    await telemetry().flush?.();
    const state = await (await fetch(`http://127.0.0.1:${collector.port}/state`)).json() as any;
    expect(state.events.some((e: any) => e.component === "watch" && e.status === "ok")).toBe(true);
    expect(state.metrics.some((m: any) => m.component === "node-heartbeat" && m.name === "node.active_jobs" && m.node_id === "n1")).toBe(true);
  });

  it("captures dispatcher sweeper ticks as automation telemetry", async () => {
    const dir = tmpdir_();
    const collector = await startOtlpCollector({ host: "127.0.0.1", port: 0, stateFile: join(dir, "state.json") });
    cleanup.push(() => collector.close());
    initTelemetry({ backend: "otlp", endpoint: `http://127.0.0.1:${collector.port}`, resource: { service: "test" } });
    let sweeps = 0;
    const stop = startLeaseSweeper({ sweepExpiredClaims: async () => { sweeps++; } }, 60_000, () => {});
    await stop();
    await telemetry().flush?.();
    const state = await (await fetch(`http://127.0.0.1:${collector.port}/state`)).json() as any;
    expect(sweeps).toBe(1);
    expect(state.events.some((e: any) => e.component === "dispatcher" && e.name === "dispatcher.tick" && e.status === "ok")).toBe(true);
    expect(state.metrics.some((m: any) => m.component === "dispatcher" && m.name === "automation.duration_ms" && m.status === "ok")).toBe(true);
  });
});

describe("automation monitor rules", () => {
  it("passes when watch, sync, node heartbeat, and health signals are fresh", () => {
    const violations = evaluateAutomation({
      now,
      health: healthy,
      events: [
        okEvent("watch"),
        okEvent("node-heartbeat", 0, { node_id: "n1", name: "node.heartbeat" }),
        okEvent("github-sync", 0, { name: "github_sync" }),
        okEvent("dispatcher", 0, { name: "dispatch.match" }),
      ],
    });
    expect(violations).toEqual([]);
  });

  it("fires all four minimum rules on induced bad input", () => {
    const violations = evaluateAutomation({
      now,
      health: { ok: false, status: 500, duration_ms: 3 },
      events: [
        okEvent("watch", 31 * 60_000),
        okEvent("node-heartbeat", 31_000, { node_id: "n1", name: "node.heartbeat" }),
        { ts: new Date(now - 60_000).toISOString(), name: "github_sync", component: "github-sync", status: "error", error: "boom" },
      ],
    });
    expect(violations.map(v => v.rule).sort()).toEqual(["health_endpoint", "node_heartbeat_absent", "sync_failure", "watch_silence"]);
  });

  it("does not suppress retries when alert delivery fails", async () => {
    const dir = tmpdir_();
    const stateFile = join(dir, "automation.json");
    const monitorFile = join(dir, "monitor.json");
    writeAutomationState(stateFile, { version: 1, updated_at: new Date(now).toISOString(), events: [], metrics: [] });
    const fetchImpl = (async (url: any) => new Response("bad", { status: 500 })) as typeof fetch;
    const args = { stateFile, monitorStateFile: monitorFile, healthUrl: "http://cp.example/health", webhookUrl: "http://alerts.example/hook", fetchImpl, now };
    const first = await runAutomationMonitor(args);
    const second = await runAutomationMonitor({ ...args, now: now + 1000 });
    expect(first.action).toBe("alerted");
    expect(first.webhook).toMatchObject({ sent: false, status: 500 });
    expect(second.action).toBe("alerted");
    expect(second.action).not.toBe("suppressed");
  });

  it("posts an alert webhook on violations and recovery on the next healthy pass", async () => {
    const dir = tmpdir_();
    const stateFile = join(dir, "automation.json");
    const monitorFile = join(dir, "monitor.json");
    writeAutomationState(stateFile, {
      version: 1,
      updated_at: new Date(now).toISOString(),
      events: [],
      metrics: [],
    });
    const posts: any[] = [];
    const fetchImpl = (async (url: any, init: any = {}) => {
      if (String(url).includes("/hook")) {
        posts.push(JSON.parse(init.body));
        return new Response("ok", { status: 200 });
      }
      return new Response("bad", { status: 500 });
    }) as typeof fetch;
    const bad = await runAutomationMonitor({
      stateFile, monitorStateFile: monitorFile, healthUrl: "http://cp.example/health", webhookUrl: "http://alerts.example/hook", fetchImpl, now,
    });
    expect(bad.ok).toBe(false);
    expect(bad.action).toBe("alerted");
    expect(posts[0].rules).toContain("watch_silence");
    expect(posts[0].rules).toContain("health_endpoint");

    writeAutomationState(stateFile, {
      version: 1,
      updated_at: new Date(now + 1000).toISOString(),
      events: [okEvent("watch"), okEvent("node-heartbeat", 0, { node_id: "n1", name: "node.heartbeat" })],
      metrics: [],
    });
    const goodHealth = (async (url: any, init: any = {}) => {
      if (String(url).includes("/hook")) {
        posts.push(JSON.parse(init.body));
        return new Response("ok", { status: 200 });
      }
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const good = await runAutomationMonitor({
      stateFile, monitorStateFile: monitorFile, healthUrl: "http://cp.example/health", webhookUrl: "http://alerts.example/hook", fetchImpl: goodHealth, now: now + 1000,
    });
    expect(good.ok).toBe(true);
    expect(good.action).toBe("recovered");
    expect(posts.at(-1).event).toBe("automation_recovered");
  });
});
