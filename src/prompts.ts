/** gh-117: prompts are versioned data behind an interface, not inline code.
 *
 *  Code asks for a prompt by name and the version whose placeholders it
 *  fills (`getPrompt("launch", { version: 1, vars })`). It never holds the
 *  prompt text itself.
 *
 *  `FilePromptProvider` is the default. It reads `prompts/*.md` files:
 *
 *      ---
 *      name: launch
 *      version: 1
 *      vars: [agent_id, host, task_id]
 *      description: one line
 *      ---
 *      template body with {{agent_id}} placeholders
 *
 *  Override directories (env `UNDERWRIGHT_PROMPTS_DIR`, or policy
 *  `prompts.dir`) are searched before the shipped `prompts/` dir. An override
 *  is used only when its `version` matches the version the code asks for. A
 *  changed version means a changed placeholder contract, so a stale override
 *  falls back to the shipped default instead of rendering with missing
 *  variables. Other backends (MLflow prompt registry, UC volume, HTTP) can
 *  implement `PromptProvider` and be installed with `setPromptProvider`. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPolicy, type Policy } from "./policy.js";

export interface PromptTemplate {
  name: string;
  version: number;
  /** Placeholders the template declares. Only these are substituted. */
  vars: string[];
  description?: string;
  template: string;
  /** File the template came from (diagnostics). */
  source: string;
}

export interface GetPromptOptions {
  /** Version the caller's placeholder set matches. Omitted = whatever resolves first. */
  version?: number;
  vars?: Record<string, string | number>;
}

export interface PromptProvider {
  /** Rendered prompt text. Throws when no source has `name` at `version`. */
  getPrompt(name: string, opts?: GetPromptOptions): string;
  /** Raw template without rendering. */
  getTemplate(name: string, version?: number): PromptTemplate;
  /** Every resolvable prompt (overrides shadow shipped ones of the same name+version). */
  list(): PromptTemplate[];
}

export class PromptNotFoundError extends Error {}

/** Directory of the prompts shipped with the package (`<pkg>/prompts`), from src/ or dist/. */
export const BUNDLED_PROMPTS_DIR = fileURLToPath(new URL("../prompts/", import.meta.url));

/** Parse one prompt file. Front matter is a flat `key: value` block. `vars` takes `[a, b]` or `a, b`. */
export function parsePromptFile(text: string, source = "<inline>"): PromptTemplate {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`${source}: missing front matter (--- name/version ---)`);
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^\s*([a-zA-Z_][\w-]*)\s*:\s*(.*?)\s*$/.exec(line);
    if (kv) meta[kv[1]] = kv[2];
  }
  const name = meta.name?.replace(/^["']|["']$/g, "");
  const version = Number(meta.version);
  if (!name) throw new Error(`${source}: front matter needs a name`);
  if (!Number.isInteger(version) || version < 1) throw new Error(`${source}: front matter needs an integer version >= 1`);
  const vars = (meta.vars ?? "").replace(/^\[|\]$/g, "").split(",").map(v => v.trim()).filter(Boolean);
  return {
    name, version, vars,
    ...(meta.description ? { description: meta.description } : {}),
    // One trailing newline is file formatting, not prompt text.
    template: m[2].replace(/\s+$/, ""),
    source,
  };
}

/** Replace the declared `{{var}}` placeholders. Others are left alone
 *  (the node runner fills a few of its own later). A declared var with no
 *  value is an error, so a prompt is never sent with a hole in it. */
export function renderPrompt(t: PromptTemplate, vars: Record<string, string | number> = {}): string {
  const missing = t.vars.filter(v => vars[v] === undefined);
  if (missing.length) throw new Error(`prompt ${t.name}@v${t.version}: missing vars ${missing.join(", ")}`);
  return t.template.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (whole, key: string) =>
    t.vars.includes(key) ? String(vars[key]) : whole);
}

function loadDir(dir: string): PromptTemplate[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => f.endsWith(".md")).sort()
    .map(f => parsePromptFile(readFileSync(join(dir, f), "utf8"), join(dir, f)));
}

export class FilePromptProvider implements PromptProvider {
  private readonly layers: PromptTemplate[][];

  /** `dirs` are searched in order, most specific first. The shipped dir is always last. */
  constructor(dirs: string[] = [], bundledDir = BUNDLED_PROMPTS_DIR) {
    const all = [...dirs, bundledDir].map(d => resolve(d));
    this.layers = [...new Set(all)].map(loadDir);
  }

  getTemplate(name: string, version?: number): PromptTemplate {
    for (const layer of this.layers) {
      const hits = layer.filter(t => t.name === name);
      const hit = version === undefined
        ? hits.sort((a, b) => b.version - a.version)[0]
        : hits.find(t => t.version === version);
      if (hit) return hit;
    }
    throw new PromptNotFoundError(`prompt ${name}${version === undefined ? "" : `@v${version}`} not found`);
  }

  getPrompt(name: string, opts: GetPromptOptions = {}): string {
    return renderPrompt(this.getTemplate(name, opts.version), opts.vars);
  }

  list(): PromptTemplate[] {
    const seen = new Set<string>();
    const out: PromptTemplate[] = [];
    for (const layer of this.layers) {
      for (const t of layer) {
        const key = `${t.name}@${t.version}`;
        if (!seen.has(key)) { seen.add(key); out.push(t); }
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name) || a.version - b.version);
  }
}

/** Override dirs from env and policy (`prompts.dir`: string or string[]; relative to cwd). */
export function promptOverrideDirs(policy?: Pick<Policy, "prompts"> | null, env = process.env): string[] {
  const out: string[] = [];
  const add = (d: unknown) => {
    if (typeof d === "string" && d.trim()) out.push(isAbsolute(d) ? d : resolve(process.cwd(), d));
  };
  for (const d of (env.UNDERWRIGHT_PROMPTS_DIR ?? "").split(":")) add(d);
  const dir = policy?.prompts?.dir;
  if (Array.isArray(dir)) dir.forEach(add); else add(dir);
  return out;
}

let active: PromptProvider | null = null;

/** Process-wide provider. Built lazily from the env/policy override dirs plus the shipped prompts. */
export function getPromptProvider(): PromptProvider {
  if (!active) {
    let policy: Policy | null = null;
    try { policy = loadPolicy(); } catch { /* a broken policy file is reported by its own loader */ }
    active = new FilePromptProvider(promptOverrideDirs(policy));
  }
  return active;
}

/** Install a provider (a registry backend, or a FilePromptProvider built from policy). `null` resets to the default. */
export function setPromptProvider(provider: PromptProvider | null): void {
  active = provider;
}

/** Shorthand for `getPromptProvider().getPrompt(...)`. */
export function prompt(name: string, version: number, vars: Record<string, string | number> = {}): string {
  return getPromptProvider().getPrompt(name, { version, vars });
}
