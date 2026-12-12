#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { enrollNode, nodeStatus } from "./node-client.js";
import { BUILD_INFO } from "./build-info.js";
import { attestHarnesses, attestWithSmoke, DEFAULT_NODE_CONFIG_PATH, initConfig, validateConfig, which } from "./node-config.js";
import type { ExecutorConfig } from "./node-executors.js";
import {
  installService,
  renderUnit,
  serviceStatus,
  uninstallService,
  type ServiceOptions,
  type ServiceResult,
  type ServiceTarget,
} from "./service.js";
import { runNode } from "./node-run.js";
import { hostname } from "node:os";
import { executeLeasedJob } from "./runner.js";
import { openStore, serve, serveHttp, serveHa, statusReport } from "./server.js";
import { migrateHa, readHaFence } from "./ha.js";
import { fetchRemoteStatus } from "./status-client.js";
import { formatStatus, type HaInput, type StatusReport, type StatusThresholds } from "./status.js";
import { startProxy } from "./proxy.js";
import { formatInitResult, initWorkspace } from "./init.js";
import {
  syncIssues,
  syncPRs,
  checkPRGate,
  acceptPR,
  linkPR,
  postEvidenceComment,
  listOpenIssues,
} from "./github.js";
import { intakeDigest } from "./intake.js";
import { execFileSync } from "node:child_process";
import { partylineBridgeTick, type BridgeDeps, type BridgeIssue } from "./partyline-bridge.js";
import type { ScheduleHook } from "./scheduler.js";

/** gh-526: real process runners for the partyline bridge (cli-only — the
 *  bridge module itself never spawns). */
const partylineDeps = (): BridgeDeps => ({
  partyline: (argv) => execFileSync(process.env.UNDERWRIGHT_PARTYLINE_BIN ?? "partyline", argv,
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000 }),
  fetchIssue: (repo, number) => {
    try {
      return JSON.parse(execFileSync("gh", ["issue", "view", String(number), "--repo", repo, "--json", "number,title,body,url,state,labels"],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 60_000 })) as BridgeIssue;
    } catch (e: any) {
      if (/could not resolve|not found/i.test(String(e?.stderr ?? e?.message ?? ""))) return null;
      throw e;
    }
  },
});

/** Policy schedule entry `{ "action": { "type": "hook", "hook": "partyline_feed" } }`. */
const scheduleHooks: Record<string, ScheduleHook> = {
  partyline_feed: async ({ store, entry }) => {
    const r = await partylineBridgeTick(store as any, partylineDeps(), { dryRun: entry.action.dry_run === true });
    return {
      fed: r.feed.fed.map(f => f.id), skipped: r.feed.skipped.length, errors: r.feed.errors,
      events: r.writeback.emitted.length, event_failures: r.writeback.failed.length,
    };
  },
};

const [cmd, ...args] = process.argv.slice(2);
const dbPath = process.env.UNDERWRIGHT_DB ?? "underwright.db";

/** Value of `--name value`, or undefined when the flag is absent. */
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
};
/** Every occurrence of `--name value` — for repeatable flags like --url. */
const flagAll = (name: string) => {
  const out: string[] = [];
  args.forEach((a, i) => { if (a === `--${name}` && args[i + 1] !== undefined) out.push(args[i + 1]); });
  return out;
};

switch (cmd) {
  case "--version":
  case "-v":
  case "version": {
    console.log(args.includes("--json") ? JSON.stringify(BUILD_INFO) : `${BUILD_INFO.version} (built ${BUILD_INFO.build_time ?? "unknown"})`);
    break;
  }

  case "init": {
    // underwright init [--remote http://host:8741] [--force] [--no-seed]
    const remote = flag("remote");
    if (remote !== undefined && !remote) {
      console.error("usage: underwright init [--remote http://host:8741] [--force] [--no-seed]");
      process.exit(1);
    }
    const store = await openStore(dbPath);
    try {
      const result = await initWorkspace(store, {
        cwd: process.cwd(),
        remote,
        force: args.includes("--force"),
        seed: !args.includes("--no-seed"),
      });
      console.log(formatInitResult(result));
    } finally {
      await store.close();
    }
    break;
  }

  case "serve": {
    const httpIdx = args.indexOf("--http");
    if (httpIdx !== -1) {
      const [host, port] = (args[httpIdx + 1] ?? "127.0.0.1:8741").split(":");
      const deps = { githubSync: { issues: syncIssues, prs: syncPRs }, scheduleHooks };
      // gh-266: HA mode — fenced active/passive over the shared Postgres
      // store. Enabled by UNDERWRIGHT_HA_DOMAIN + UNDERWRIGHT_HA_INSTANCE
      // (or the matching --ha-* flags).
      const haDomain = flag("ha-domain") ?? process.env.UNDERWRIGHT_HA_DOMAIN;
      const haInstance = flag("ha-instance") ?? process.env.UNDERWRIGHT_HA_INSTANCE;
      if (haDomain || haInstance) {
        if (!haDomain || !haInstance) throw new Error("HA mode requires both --ha-domain and --ha-instance");
        const adminUrl = process.env.DATABASE_URL;
        if (!adminUrl) throw new Error("HA mode requires DATABASE_URL (admin Postgres URL)");
        const rolePassword = process.env.UNDERWRIGHT_HA_PASSWORD;
        if (!rolePassword) throw new Error("HA mode requires UNDERWRIGHT_HA_PASSWORD (shared member role password)");
        const http = await serveHa({
          domainId: haDomain, instanceId: haInstance, adminUrl, rolePassword,
          host, port: Number(port), token: process.env.UNDERWRIGHT_TOKEN, deps,
          advertiseUrl: flag("ha-advertise") ?? process.env.UNDERWRIGHT_HA_ADVERTISE_URL,
          ttlMs: Number(flag("ha-ttl-ms") ?? process.env.UNDERWRIGHT_HA_TTL_MS) || undefined,
          heartbeatMs: Number(flag("ha-heartbeat-ms") ?? process.env.UNDERWRIGHT_HA_HEARTBEAT_MS) || undefined,
        });
        // Close the listener on SIGTERM so onClose → controller.stop() →
        // release() fences this instance immediately, without waiting a TTL.
        // Node polls hold 25 s; server.close() alone would stall past the unit's
        // TimeoutStopSec and get SIGKILLed before the release runs.
        const shutdown = () => { http.close(); http.closeAllConnections(); };
        process.once("SIGTERM", shutdown);
        process.once("SIGINT", shutdown);
      } else {
        await serveHttp(dbPath, host, Number(port), process.env.UNDERWRIGHT_TOKEN, deps);
      }
    } else {
      await serve(dbPath, { githubSync: { issues: syncIssues, prs: syncPRs }, scheduleHooks });
    }
    break;
  }

  case "proxy": {
    // underwright proxy --listen 0.0.0.0:8740 \
    //   --upstream alandennis=http://100.100.250.70:8741 --upstream yoga=http://127.0.0.1:8741
    const listen = flag("listen") ?? "127.0.0.1:8740";
    const upstreams = flagAll("upstream").map(pair => {
      const at = pair.indexOf("=");
      if (at <= 0) { console.error(`bad --upstream entry: ${pair} (want id=URL)`); process.exit(1); }
      return { id: pair.slice(0, at), url: pair.slice(at + 1) };
    });
    if (!upstreams.length) { console.error("proxy requires at least one --upstream id=URL"); process.exit(1); }
    const proxy = startProxy({ listen, upstreams });
    await proxy.listen();
    const shutdown = () => { void proxy.close().then(() => process.exit(0)); };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    break;
  }

  case "ha": {
    // underwright ha init --domain D --instances a,b [--urls a=http://h1:8741,b=http://h2:8741]
    // DATABASE_URL = admin connection; UNDERWRIGHT_HA_PASSWORD = member role password.
    if (args[0] !== "init") {
      console.error("usage: underwright ha init --domain D --instances a,b [--urls id=ORIGIN,...]");
      process.exit(1);
    }
    const adminUrl = process.env.DATABASE_URL;
    if (!adminUrl) { console.error("ha init requires DATABASE_URL (admin Postgres URL)"); process.exit(1); }
    const rolePassword = process.env.UNDERWRIGHT_HA_PASSWORD;
    if (!rolePassword) { console.error("ha init requires UNDERWRIGHT_HA_PASSWORD (shared member role password)"); process.exit(1); }
    const domainId = flag("domain");
    const instanceIds = (flag("instances") ?? "").split(",").map(s => s.trim()).filter(Boolean);
    if (!domainId || !instanceIds.length) { console.error("ha init requires --domain D --instances a,b"); process.exit(1); }
    const advertiseUrls: Record<string, string> = {};
    for (const pair of (flag("urls") ?? "").split(",").filter(Boolean)) {
      const [id, ...rest] = pair.split("=");
      if (!id || !rest.length) { console.error(`bad --urls entry: ${pair}`); process.exit(1); }
      advertiseUrls[id] = rest.join("=");
    }
    await migrateHa(adminUrl!, { domainId: domainId!, instanceIds, rolePassword: rolePassword!, advertiseUrls });
    console.log(`ha init ok: domain=${domainId} members=${instanceIds.join(",")}`);
    break;
  }

  case "node": {
    try {
      const nodeDir = flag("dir") ?? process.env.UNDERWRIGHT_NODE_DIR;
      if (args[0] === "enroll") {
        // Repeatable --url: first is primary, the rest are HA failover origins.
        const urls = flagAll("url");
        await enrollNode(urls.length ? urls : "", flag("name") ?? hostname(), args.includes("--allow-insecure"), nodeDir);
      } else if (args[0] === "status") console.log(JSON.stringify(nodeStatus(nodeDir), null, 2));
      else if (args[0] === "run") {
        const shutdown = new AbortController();
        process.once("SIGINT", () => shutdown.abort());
        process.once("SIGTERM", () => shutdown.abort());
        const configPath = flag('config');
        if (!configPath) throw new Error('node run requires --config FILE with locally approved resources');
        const config = JSON.parse(readFileSync(configPath, 'utf8'));
        const report = validateConfig(config);
        for (const issue of report.issues) {
          console.error(`[node config ${issue.level}] ${issue.section}${issue.id ? ':' + issue.id : ''} ${issue.message}`);
        }
        if (!report.ok) throw new Error(`node config invalid: ${report.issues.filter(i => i.level === 'error').length} error(s) — fix ${configPath} or run 'underwright node config validate --config ${configPath}'`);
        // gh-151: hand the daemon its config path so configure-node pushes can
        // be persisted (atomic + .bak) and hot-reloaded.
        await runNode({ signal: shutdown.signal, config, configPath: resolve(configPath), dir: nodeDir });
      } else if (args[0] === "config") {
        const sub = args[1];
        const configPath = resolve(flag("config") ?? DEFAULT_NODE_CONFIG_PATH);
        const load = () => JSON.parse(readFileSync(configPath, 'utf8')) as ExecutorConfig;
        const save = (c: ExecutorConfig) => { mkdirSync(dirname(configPath), { recursive: true }); writeFileSync(configPath, JSON.stringify(c, null, 2) + "\n"); };
        if (sub === "validate") {
          const report = validateConfig(load());
          for (const issue of report.issues) {
            console.log(`${issue.level.padEnd(7)} ${issue.section}${issue.id ? ':' + issue.id : ''} ${issue.message}`);
          }
          console.log(report.ok ? "ok: no errors" : `failed: ${report.issues.filter(i => i.level === "error").length} error(s)`);
          if (!report.ok) process.exitCode = 1;
        } else if (sub === "init") {
          if (existsSync(configPath) && !args.includes("--force")) throw new Error(`config already exists: ${configPath} (use --force to overwrite)`);
          const workspaces: Record<string, string> = {};
          for (const w of args.slice(2)) {
            const m = w.match(/^--workspace=(.+)=(.+)$/);
            if (m) workspaces[m[1]] = m[2];
          }
          const config = initConfig({ workspaces: Object.keys(workspaces).length ? workspaces : undefined });
          save(config);
          console.log(`wrote ${configPath}`);
          const report = validateConfig(config);
          for (const issue of report.issues) console.log(`${issue.level.padEnd(7)} ${issue.section}${issue.id ? ':' + issue.id : ''} ${issue.message}`);
        } else if (sub === "set") {
          const [key, value] = args.slice(2);
          if (!["concurrency", "timeoutMs", "maxOutput"].includes(key)) throw new Error("settable keys: concurrency, timeoutMs, maxOutput");
          const config = load();
          (config as unknown as Record<string, unknown>)[key] = Number(value);
          save(config);
          console.log(`${key} = ${value}`);
        } else if (sub === "add" || sub === "remove") {
          const [section, id, ...rest] = args.slice(2);
          const config = load() as Record<string, any>;
          if (sub === "remove") {
            if (!["workspaces", "repositories", "harnesses", "installers", "scripts"].includes(section)) throw new Error("removable sections: workspaces, repositories, harnesses, installers, scripts");
            if (config[section]?.[id] === undefined) throw new Error(`${section}.${id} not present`);
            delete config[section][id];
            save(config as ExecutorConfig);
            console.log(`removed ${section}.${id}`);
          } else {
            if (section === "workspace" || section === "workspaces") {
              const path = rest[0];
              if (!path || !isAbsolute(path)) throw new Error("add workspace ID ABSOLUTE_PATH");
              (config.workspaces ??= {})[id] = path;
            } else if (section === "repository" || section === "repositories") {
              if (!rest[0]) throw new Error("add repository ID CLONE_URL");
              (config.repositories ??= {})[id] = rest[0];
            } else if (section === "harness" || section === "harnesses") {
              const exe = flag("exec") ?? rest[0];
              if (!exe || !which(exe)) throw new Error(`executable not found: ${exe ?? "(none given)"} — pass --exec PATH`);
              (config.harnesses ??= {})[id] = { executable: which(exe)!, args: rest.slice(exe === rest[0] ? 1 : 0) };
            } else if (section === "script" || section === "scripts") {
              const exe = rest[0];
              if (!exe || !which(exe)) throw new Error(`executable not found: ${exe ?? "(none given)"}`);
              (config.scripts ??= {})[id] = { executable: which(exe)!, args: rest.slice(1) };
            } else if (section === "installer" || section === "installers") {
              (config.installers ??= {})[id] = { executable: rest[0] ?? "packaged-install-agents" };
            } else throw new Error("addable sections: workspace, repository, harness, script, installer");
            save(config as ExecutorConfig);
            console.log(`added ${section}.${id}`);
          }
        } else if (sub === "attest") {
          if (args.includes("--smoke")) {
            // gh-288: attestation means proven — run one unattended job per
            // harness through its configured argv; pass → ready, fail → demoted.
            const only = args.flatMap((a, i) => a === "--harness" && args[i + 1] ? [args[i + 1]] : []);
            const timeout = flag("timeout") ? Number(flag("timeout")) * 1000 : undefined;
            let failed = 0;
            const config = await attestWithSmoke(load(), {
              only, timeoutMs: timeout,
              onResult: (id, r) => {
                if (!r.ok) failed++;
                console.log(`${r.ok ? "ok     " : "FAILED "} ${id.padEnd(14)} ${r.ok ? `smoke passed in ${r.duration_ms}ms` : `${r.kind}: ${r.detail}`}`);
              },
            });
            save(config);
            console.log(`attested harnesses in ${configPath} (smoke-verified)`);
            if (failed) process.exitCode = 1;
          } else {
            save(attestHarnesses(load()));
            console.log(`attested harnesses in ${configPath} (auth_status stays operator-set; use --smoke to prove readiness)`);
          }
        } else if (sub === "set-auth") {
          const [id, status] = args.slice(2);
          if (!id || !["ready", "missing", "unknown"].includes(status)) throw new Error("set-auth HARNESS_ID ready|missing|unknown [--unproven] [--quota available|exhausted|unknown] [--resets ISO|+Nm|+Nh|+Nd]");
          const quota = flag("quota");
          if (quota && !["available", "exhausted", "unknown"].includes(quota)) throw new Error("--quota must be available|exhausted|unknown");
          const resets = flag("resets");
          let resetsAt: string | undefined;
          if (resets) {
            const rel = resets.match(/^\+(\d+)(m|h|d)$/);
            const ts = rel
              ? Date.now() + Number(rel[1]) * ({ m: 60_000, h: 3_600_000, d: 86_400_000 } as const)[rel[2] as "m" | "h" | "d"]
              : Date.parse(resets);
            if (!Number.isFinite(ts)) throw new Error("--resets must be an ISO timestamp or relative like +9h, +30m, +2d");
            resetsAt = new Date(ts).toISOString();
          }
          const config = attestHarnesses(load());
          const hs = ((config as any).inventory?.harnesses ?? []) as any[];
          const h = hs.find((x) => x.id === id);
          if (!h) throw new Error(`harness ${id} not configured — 'node config add harness ${id} --exec PATH' first`);
          if (status === "ready" && !h.installed) throw new Error(`harness ${id} does not resolve — fix its executable before marking ready`);
          // Proof is required to *become* ready; quota-only updates on an
          // already-ready harness pass. A quota-kind smoke failure still
          // proves credentials work, so it doesn't block either.
          const quotaFail = h.smoke && !h.smoke.ok && (h.smoke.kind === "billing" || h.smoke.kind === "rate_limit");
          const proofMissing = h.smoke ? (!h.smoke.ok && !quotaFail) : h.auth_status !== "ready";
          if (status === "ready" && proofMissing && !args.includes("--unproven")) {
            throw new Error(h.smoke
              ? `harness ${id} failed its last smoke job (${h.smoke.kind}: ${h.smoke.detail}) — fix it and run 'node config attest --smoke --harness ${id}'`
              : `harness ${id} has no passing smoke job — run 'node config attest --smoke --harness ${id}' (or pass --unproven to mark ready without proof)`);
          }
          h.auth_status = status;
          if (quota || resetsAt) h.quota = { ...(h.quota ?? {}), ...(quota ? { state: quota } : {}), ...(resetsAt ? { resets_at: resetsAt } : {}), observed_at: new Date().toISOString() };
          save(config);
          console.log(`${id} auth_status = ${status}${quota ? ` quota = ${quota}` : ""}${resetsAt ? ` resets_at = ${resetsAt}` : ""}`);
        } else throw new Error("usage: underwright node config validate|init|set|add|remove|attest [--smoke [--harness ID]... [--timeout SECS]]|set-auth [--config FILE]");
      } else throw new Error("usage: underwright node enroll --url ORIGIN --name NAME [--allow-insecure] [--dir STATE_DIR] | node status [--dir] | node run --config FILE [--dir] | node config <cmd>");
    } catch (error) { console.error(error instanceof Error ? error.message : "node command failed"); process.exitCode = 1; }
    break;
  }

  case "service": {
    // underwright service install [serve|node|run|runner|proxy] [--http H:P] [--config FILE]
    //   [--url URL] [--host NAME] [--agent-id ID] [--listen H:P] [--upstream id=URL]...
    //   [--name N] [--system] [--run-as USER] [--environment-file PATH] [--no-start]
    // underwright service status|uninstall|print [target] [--name N] [--system]
    const sub = args[0];
    const target = (args[1] && !args[1].startsWith("--") ? args[1] : "serve") as ServiceTarget;
    if (!["install", "uninstall", "status", "print"].includes(sub ?? "") || !["serve", "node", "run", "runner", "proxy"].includes(target)) {
      console.error("usage: underwright service install [serve|node|run|runner|proxy] [--http H:P] [--config FILE] [--url URL] [--host NAME] [--agent-id ID] [--listen H:P] [--upstream id=URL]... [--name N] [--system] [--run-as USER] [--environment-file PATH] [--entrypoint CLI_JS] [--no-start]\n       underwright service status|uninstall|print [serve|node|run|runner|proxy] [--name N] [--system]");
      process.exit(1);
    }
    const report = (r: ServiceResult) => {
      for (const a of r.actions) console.log(a);
      for (const w of r.warnings) console.error(`warning: ${w}`);
      if (!r.ok) process.exitCode = 1;
    };
    try {
      const base = { target, name: flag("name"), system: args.includes("--system") };
      if (sub === "status") console.log(JSON.stringify(serviceStatus(base), null, 2));
      else if (sub === "uninstall") report(uninstallService(base));
      else {
        const config = flag("config");
        const entrypoint = flag("entrypoint");
        // Node itself parses --env-file (and --env-file=...) even after the
        // script path, so the CLI flag cannot use that name.
        const envFile = flag("environment-file") ?? flag("env-file");
        if (target === "node" && config && !existsSync(config)) throw new Error(`node config not found: ${config}`);
        if (entrypoint && !existsSync(entrypoint)) throw new Error(`entrypoint not found: ${entrypoint}`);
        const opts: ServiceOptions = {
          ...base,
          http: flag("http"),
          listen: flag("listen"),
          upstreams: flagAll("upstream").map(pair => {
            const eq = pair.indexOf("=");
            if (eq <= 0) throw new Error(`bad --upstream entry "${pair}" (want id=URL)`);
            return { id: pair.slice(0, eq), url: pair.slice(eq + 1) };
          }),
          config: config ? resolve(config) : undefined,
          url: flag("url"),
          host: flag("host"),
          agentId: flag("agent-id"),
          runAs: flag("run-as"),
          envFile,
          entrypoint,
          start: !args.includes("--no-start"),
          // An explicit env file owns the whole environment; the default
          // SQLite path would otherwise lurk beside DATABASE_URL.
          environment: target === "node" || target === "runner" || target === "proxy" || envFile ? undefined : { UNDERWRIGHT_DB: resolve(dbPath) },
        };
        if (sub === "print") process.stdout.write(renderUnit(opts));
        else report(installService(opts));
      }
    } catch (error) { console.error(error instanceof Error ? error.message : "service command failed"); process.exitCode = 1; }
    break;
  }

  case "board": {
    const store = await openStore(dbPath);
    console.log(JSON.stringify(await store.board(), null, 2));
    await store.close();
    break;
  }

  case "status": {
    // underwright status [--remote URL] [--json] [--silent-minutes N] [--window-hours N] [--seat-stale-minutes N]
    // Read-only. Exit 1 when any section reports a fault, 2 when status itself could not be read.
    const thresholds: Partial<StatusThresholds> = {};
    for (const [f, k] of [["silent-minutes", "silent_minutes"], ["window-hours", "window_hours"], ["seat-stale-minutes", "seat_stale_minutes"]] as const) {
      const v = flag(f);
      if (v === undefined) continue;
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) { console.error(`--${f} must be a positive number`); process.exit(2); }
      thresholds[k] = n;
    }
    const remote = flag("remote");
    let report: StatusReport;
    try {
      if (remote) report = await fetchRemoteStatus(remote, thresholds, flag("token") ?? process.env.UNDERWRIGHT_TOKEN);
      else {
        const haDomain = flag("ha-domain") ?? process.env.UNDERWRIGHT_HA_DOMAIN;
        const haInstance = flag("ha-instance") ?? process.env.UNDERWRIGHT_HA_INSTANCE;
        const dbUrl = process.env.DATABASE_URL;
        const ha = haDomain && haInstance && dbUrl
          ? async (): Promise<HaInput> => ({ mode: "ha", source: "db", domain_id: haDomain, instance_id: haInstance, ...await readHaFence(dbUrl, haDomain, haInstance) })
          : undefined;
        const store = await openStore(dbPath);
        try { report = await statusReport(store, thresholds, undefined, ha); }
        finally { await store.close(); }
      }
    } catch (error) {
      console.error(`status unavailable: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(2);
    }
    console.log(args.includes("--json") ? JSON.stringify(report, null, 2) : formatStatus(report));
    if (!report.ok) process.exitCode = 1;
    break;
  }

  case "digest": {
    // underwright digest [--since TIMESTAMP] [--to AGENT] [--from AGENT] [--text]
    // underwright digest --intake [--repo OWNER/NAME] [--stale-hours N] [--text]
    const store = await openStore(dbPath);
    if (args.includes("--intake")) {
      const stale = flag("stale-hours");
      const report = await intakeDigest(store, {
        repo: flag("repo"),
        stale_hours: stale !== undefined ? Number(stale) : undefined,
        listIssues: (repo) => listOpenIssues(repo),
      });
      console.log(args.includes("--text") ? report.summary : JSON.stringify(report, null, 2));
      await store.close();
      break;
    }
    const result = await store.digest({
      since: flag("since"),
      to_agent: flag("to") ?? flag("to-agent"),
      from_agent: flag("from") ?? flag("from-agent"),
    });
    console.log(args.includes("--text") ? result.summary : JSON.stringify(result, null, 2));
    await store.close();
    break;
  }

  case "create": {
    // underwright create --template feature --title ... [--type T] [--ac a,b] [--spec REF]
    const title = flag("title");
    if (!title) {
      console.error("usage: underwright create --title TITLE [--template ID] [--type TYPE] [--ac id,id] [--spec REF] [--description TEXT]");
      process.exit(1);
    }
    const ac = flag("ac");
    const store = await openStore(dbPath);
    console.log(JSON.stringify(await store.createTask({
      title,
      template: flag("template"),
      type: flag("type"),
      spec_ref: flag("spec"),
      description: flag("description"),
      ac_ids: ac ? ac.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      created_by: flag("by") ?? "cli",
    }), null, 2));
    await store.close();
    break;
  }

  case "reopen": {
    // underwright reopen TASK_ID [--reason TEXT] [--by ACTOR] — blocked → open (gh-571)
    const id = args[0];
    if (!id || id.startsWith("--")) {
      console.error("usage: underwright reopen TASK_ID [--reason TEXT] [--by ACTOR]");
      process.exit(1);
    }
    const store = await openStore(dbPath);
    const result = await store.reopenTask(id, flag("by") ?? "cli", flag("reason"));
    console.log(JSON.stringify(result, null, 2));
    await store.close();
    if (result?.error) process.exit(1);
    break;
  }

  case "templates": {
    const store = await openStore(dbPath);
    console.log(JSON.stringify(await store.listTemplates(), null, 2));
    await store.close();
    break;
  }

  case "speckit": {
    // underwright speckit [import] --path DIR_OR_FILE [--task ID] [--create-tasks] [--by AGENT]
    const path = flag("path") ?? (args[0] && !args[0].startsWith("--") && args[0] !== "import" ? args[0] : undefined);
    if (!path) {
      console.error("usage: underwright speckit import --path DIR_OR_FILE [--task ID] [--create-tasks] [--by AGENT]");
      process.exit(1);
    }
    const store = await openStore(dbPath);
    console.log(JSON.stringify(await store.importSpecKit({
      path,
      task_id: flag("task"),
      agent_id: flag("by") ?? "cli",
      create_tasks: args.includes("--create-tasks"),
    }), null, 2));
    await store.close();
    break;
  }

  case "run": {
    // Local job runner: executes queued jobs one at a time, records results.
    // This is the "agents wait on processes" half of the loop.
    const store = await openStore(dbPath);
    const shutdown = new AbortController();
    const stop = () => shutdown.abort();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    let ran = 0;
    try {
      let job;
      while (!shutdown.signal.aborted && (job = await store.nextJob("local-runner", hostname()))) {
        ran++;
        console.log(`[underwright] running ${job.id}: ${job.command}`);
        const finished = await executeLeasedJob(job, async (name, a) => name === "renew_job"
          ? store.renewJob(a.job_id as string, a.agent_id as string, a.lease_token as string, a.ttl_seconds as number, a.result as string)
          : store.finishJob(a.job_id as string, a.status as "done" | "failed", a.result as string, a.agent_id as string, a.lease_token as string),
          { agentId: "local-runner", host: hostname(), signal: shutdown.signal, output: chunk => process.stdout.write(chunk) });
        console.log(`[underwright] ${job.id} ${finished?.status ?? "interrupted"}`);
      }
      if (!ran) console.log("[underwright] no queued jobs");
    } finally {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      await store.close();
    }
    break;
  }

  case "github": {
    const sub = args[0];
    const repo = args[args.indexOf("--repo") + 1];
    if (!repo) {
      console.error("usage: underwright github sync|sync-prs|gate|accept|post-evidence|link-pr --repo owner/name [--task ID] [--pr NUM] [--as ACTOR]");
      process.exit(1);
    }
    const store = await openStore(dbPath);
    if (sub === "sync") {
      const wIdx = args.indexOf("--watch");
      const prsFlag = args.includes("--prs");
      if (wIdx !== -1) {
        const interval = Number(args[wIdx + 1] ?? 60) * 1000;
        console.error(`[underwright] watching ${repo} every ${interval / 1000}s`);
        for (;;) {
          try {
            console.error(new Date().toISOString(), JSON.stringify(await syncIssues(store, repo)));
            if (prsFlag) {
              console.error(new Date().toISOString(), JSON.stringify(await syncPRs(store, repo)));
            }
          } catch (e: any) {
            console.error("sync error:", e.message);
          }
          await new Promise((r) => setTimeout(r, interval));
        }
      }
      const issueRes = await syncIssues(store, repo);
      const prRes = prsFlag ? await syncPRs(store, repo) : null;
      console.log(JSON.stringify(prsFlag ? { issues: issueRes, prs: prRes } : issueRes, null, 2));
    } else if (sub === "sync-prs") {
      console.log(JSON.stringify(await syncPRs(store, repo), null, 2));
    } else if (sub === "gate" || sub === "check-gate") {
      const task = args[args.indexOf("--task") + 1];
      console.log(JSON.stringify(await checkPRGate(store, repo, task), null, 2));
    } else if (sub === "accept") {
      // gh-544: the explicit user-acceptance action — the only merge path when
      // automerge is off for the repo. Audit-logged as `accepted` with --as.
      const task = args[args.indexOf("--task") + 1];
      const prIdx = args.indexOf("--pr");
      const asIdx = args.indexOf("--as");
      const res = await acceptPR(store, repo, task, {
        actor: asIdx !== -1 ? args[asIdx + 1] : "human",
        prNumber: prIdx !== -1 ? args[prIdx + 1] : undefined,
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.merged) process.exitCode = 1;
    } else if (sub === "post-evidence") {
      const task = args[args.indexOf("--task") + 1];
      console.log(JSON.stringify(await postEvidenceComment(store, repo, task)));
    } else if (sub === "link-pr") {
      const task = args[args.indexOf("--task") + 1];
      const pr = args[args.indexOf("--pr") + 1];
      console.log(JSON.stringify(await linkPR(store, task, pr, repo)));
    }
    await store.close();
    break;
  }

  case "partyline": {
    // underwright partyline feed [--dry-run] [--repo O/N] [--max N] [--force]
    const sub = args[0];
    if (sub !== "feed") {
      console.error("usage: underwright partyline feed [--dry-run] [--repo owner/name] [--max N] [--force]");
      process.exit(1);
    }
    const store = await openStore(dbPath);
    try {
      const max = flag("max");
      const result = await partylineBridgeTick(store, partylineDeps(), {
        dryRun: args.includes("--dry-run"),
        repos: flagAll("repo"),
        max: max !== undefined ? Number(max) : undefined,
        force: args.includes("--force"),
      });
      console.log(JSON.stringify(result, null, 2));
      if (!result.feed.enabled && !args.includes("--force")) {
        console.error("[underwright] partyline_bridge is disabled in policy (enable it or pass --force)");
      }
    } finally {
      await store.close();
    }
    break;
  }

  default:
    console.log(`underwright — control plane for agentic software development

Usage:
  underwright init               Scaffold AGENTS.md, .mcp.json, policy, .gitignore and the triage task.
                                 [--remote http://host:8741] writes the http client variant; [--force] overwrites.
  underwright serve              MCP server over stdio (local agent config).
  underwright serve --http H:P   MCP over HTTP at host:port (/mcp, POST /github/webhook, GET /board) — shared across machines.
                                 HA mode: --ha-domain D --ha-instance ID [--ha-advertise URL] (or UNDERWRIGHT_HA_*
                                 env) with DATABASE_URL + UNDERWRIGHT_HA_PASSWORD — see docs/ha.md.
  underwright ha init            One-time HA bootstrap: --domain D --instances a,b [--urls id=ORIGIN,...].
  underwright proxy             Stateless leader-aware proxy: --listen H:P --upstream id=URL (repeatable).
                                 Probes each member's /ha/readiness; forwards to the lease holder, GET /ha/state.
  underwright run                Execute queued jobs locally (including agent jobs).
  underwright node enroll        Enroll this machine with a scoped credential; --url ORIGIN --name NAME [--dir STATE_DIR].
                                 Repeat --url to seed HA failover origins.
  underwright node status        Show local credential identity/expiry without secrets. --dir selects the state dir.
  underwright node run           Outbound daemon: session, poll, heartbeat and capability inventory. --dir selects the state dir.
                                   (UNDERWRIGHT_NODE_DIR also selects the state dir — one daemon per board per host.)
  underwright node config        Manage node-executors.json: validate|init|set|add|remove|attest [--smoke]|set-auth
                                 [--config FILE] (default ~/.config/underwright/node-executors.json).
  underwright service install    Install a systemd unit for autostart on reboot:
                                 [serve|node|run|runner|proxy] [--http H:P] [--config FILE]
                                 [--url URL] [--listen H:P] [--upstream id=URL]...
                                 [--system] [--no-start].
                                 status/uninstall/print too.
  underwright board              Print the task board.
  underwright status             Fleet health: nodes, jobs, dispatch pool, seats, schedule, HA fence.
                                 [--remote URL] reads an enrolled board over HTTP; [--json]; exits 1 on any fault.
  underwright digest             Summarize board delta since --since TS [--to AGENT] [--text].
  underwright digest --intake    Intake lanes: unsynced issues (--repo O/N), untriaged and
                                 fossilized tasks (--stale-hours N, default 24) [--text].
  underwright create             Create a task, optionally from a template (--template feature).
  underwright templates          List task templates (builtin + policy-defined).
  underwright speckit import     Import Spec Kit markdown (constitution/spec/plan/tasks) and link ac_ids.
  underwright partyline feed     Feed ranked Partyline queue selections onto the board (deps first,
                                 spec_ref dedupe) and write sprint events back for fed tasks.
                                 [--dry-run] [--repo O/N]... [--max N] [--force]. Policy: partyline_bridge.

Env:
  UNDERWRIGHT_DB      Path to workspace DB (default: ./underwright.db)
  UNDERWRIGHT_GITHUB_WEBHOOK_SECRET
                      HMAC secret for POST /github/webhook.
                      GITHUB_WEBHOOK_SECRET is the fallback. See docs/webhook.md.`);
}
