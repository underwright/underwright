// gh-117: versioned prompt registry behind PromptProvider.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUNDLED_PROMPTS_DIR, FilePromptProvider, PromptNotFoundError, getPromptProvider, parsePromptFile,
  promptOverrideDirs, renderPrompt, setPromptProvider, type PromptProvider,
} from "../src/prompts.js";
import { LAUNCH_PROMPT, LAUNCH_PROMPT_VERSION, renderLaunchPrompt } from "../src/dispatcher.js";
import { buildLaunchSpec } from "../src/node-dispatch.js";

/** LAUNCH_PROMPT exactly as it was inlined in src/dispatcher.ts before gh-117. */
const PRE_REGISTRY_LAUNCH_PROMPT = "You are {{agent_id}} on {{host}}. Task {{task_id}} is checked out for you on branch uw/{{task_id}} in an isolated git worktree — work there, commit early and often to that branch. An `underwright` MCP server is preconfigured in this workspace with tools scoped to this task (if your client did not load it, the endpoint is $UNDERWRIGHT_MCP_URL with bearer $UNDERWRIGHT_TOKEN). Flow: get_task for the spec and ac_ids, claim_task {{task_id}}, implement the acceptance criteria, run the repo's build/tests, record_progress at transitions, report_evidence citing commits and test output for every ac_id, then complete_task. If the git remote is reachable, push the branch and open a PR (gh pr create) referencing {{task_id}} and include the URL in your evidence. Before escalating, search_context for helpers and check artifacts and handoffs on the task. If the underwright tools are unavailable or the task is still blocked, post_artifact kind=blocked with what you tried, send_message to the human, and exit — do not idle and do not touch other tasks. End your output with one line: UW-RESULT branch=<branch> head=<sha> pr=<url|none> tests=<summary>. Job: {{job_id}}.";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "uw-prompts-")); dirs.push(d); return d; };
afterEach(() => {
  setPromptProvider(null);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("PromptProvider + FilePromptProvider (prompt-provider)", () => {
  it("serves every shipped prompt by name and version", () => {
    const p = new FilePromptProvider([]);
    const names = p.list().map(t => `${t.name}@${t.version}`);
    expect(names).toEqual(expect.arrayContaining(["launch@1", "launch-resume@1", "groom-task@1", "groom-escalation@1"]));
    for (const t of p.list()) {
      expect(t.source.startsWith(BUNDLED_PROMPTS_DIR)).toBe(true);
      expect(p.getTemplate(t.name, t.version)).toBe(t);
    }
  });

  it("parses front matter and renders only declared vars", () => {
    const t = parsePromptFile("---\nname: x\nversion: 2\nvars: [a, b]\n---\nhi {{a}} {{b}} {{other}}\n");
    expect(t).toMatchObject({ name: "x", version: 2, vars: ["a", "b"], template: "hi {{a}} {{b}} {{other}}" });
    expect(renderPrompt(t, { a: "A", b: 3 })).toBe("hi A 3 {{other}}");
    // substituted text is not re-scanned
    expect(renderPrompt(t, { a: "{{b}}", b: "B" })).toBe("hi {{b}} B {{other}}");
  });

  it("rejects malformed files, missing vars, and unknown name/version (negative)", () => {
    expect(() => parsePromptFile("no front matter")).toThrow(/front matter/);
    expect(() => parsePromptFile("---\nname: x\n---\nbody")).toThrow(/version/);
    expect(() => parsePromptFile("---\nversion: 1\n---\nbody")).toThrow(/name/);
    const p = new FilePromptProvider([]);
    expect(() => p.getPrompt("launch", { version: 1, vars: { agent_id: "a" } })).toThrow(/missing vars host, task_id, job_id/);
    expect(() => p.getTemplate("launch", 99)).toThrow(PromptNotFoundError);
    expect(() => p.getTemplate("no-such-prompt")).toThrow(PromptNotFoundError);
  });

  it("override dirs win at the same version; a stale-version override falls back to the shipped prompt", () => {
    const d = tmp();
    writeFileSync(join(d, "launch.md"), "---\nname: launch\nversion: 1\nvars: [task_id, agent_id, host, job_id]\n---\nCUSTOM {{task_id}} for {{agent_id}}\n");
    writeFileSync(join(d, "launch-resume.md"), "---\nname: launch-resume\nversion: 7\nvars: [resume]\n---\nNEW CONTRACT {{resume}}\n");
    const p = new FilePromptProvider([d]);
    expect(p.getPrompt("launch", { version: 1, vars: { task_id: "t1", agent_id: "a", host: "h", job_id: "j" } })).toBe("CUSTOM t1 for a");
    expect(p.getPrompt("launch-resume", { version: 1, vars: { resume: "r" } })).toBe("RESUMING AFTER BLOCKER RESOLVED: r");
    expect(p.getTemplate("launch-resume").version).toBe(7); // unversioned lookup takes the newest in the first layer
  });

  it("reads override dirs from UNDERWRIGHT_PROMPTS_DIR and policy prompts.dir", () => {
    expect(promptOverrideDirs({ prompts: { dir: ["/a", "/b"] } }, { UNDERWRIGHT_PROMPTS_DIR: "/env1:/env2" } as any))
      .toEqual(["/env1", "/env2", "/a", "/b"]);
    expect(promptOverrideDirs(null, {} as any)).toEqual([]);
  });

  it("accepts any PromptProvider implementation (registry-swappable)", () => {
    const fake: PromptProvider = {
      getPrompt: (name) => `from-registry:${name}`,
      getTemplate: () => { throw new Error("unused"); },
      list: () => [],
    };
    setPromptProvider(fake);
    expect(getPromptProvider()).toBe(fake);
    expect(renderLaunchPrompt({ agent_id: "a", host: "h", task_id: "t", job_id: "j" })).toBe("from-registry:launch");
  });
});

describe("LAUNCH_PROMPT through the provider (launch-prompt)", () => {
  const input = { workspace: "w", harness: "claude", agentId: "claude@h", host: "h", taskId: "gh-1", jobId: "job-1" } as any;

  it("is byte-identical to the pre-registry constant with no overrides", () => {
    expect(LAUNCH_PROMPT).toBe(PRE_REGISTRY_LAUNCH_PROMPT);
    expect(LAUNCH_PROMPT_VERSION).toBe(1);
    const expected = PRE_REGISTRY_LAUNCH_PROMPT
      .replaceAll("{{agent_id}}", "claude@h").replaceAll("{{host}}", "h")
      .replaceAll("{{task_id}}", "gh-1").replaceAll("{{job_id}}", "job-1");
    expect(buildLaunchSpec(input).payload.prompt).toBe(expected);
    expect(buildLaunchSpec({ ...input, promptExtra: "RUBRIC", resumeContext: "blocker gone" }).payload.prompt)
      .toBe(`${expected} RUBRIC RESUMING AFTER BLOCKER RESOLVED: blocker gone`);
  });

  it("uses an override launch prompt when one is installed", () => {
    const d = tmp();
    writeFileSync(join(d, "launch.md"), "---\nname: launch\nversion: 1\nvars: [task_id, agent_id, host, job_id]\n---\nOrg prompt for {{task_id}}\n");
    setPromptProvider(new FilePromptProvider([d]));
    expect(buildLaunchSpec(input).payload.prompt).toBe("Org prompt for gh-1");
  });
});
