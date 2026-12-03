/** gh-407: the `gh` shell-out primitive shared by the GitHub adapters
 *  (github.ts sync/gate and github-status.ts mirror). Extracted so adapter
 *  modules do not import each other — cli.ts wires the default, tests inject
 *  fakes. */
import { execSync } from "node:child_process";

export type GhRunner = (cmd: string, input?: string) => any;

export const defaultGhRunner: GhRunner = (args: string, input?: string) => {
  const opts = { encoding: "utf8" as const, maxBuffer: 64 * 1024 * 1024 };
  if (input !== undefined) {
    return execSync(`gh ${args}`, { ...opts, input });
  }
  const out = execSync(`gh ${args}`, opts);
  return args.includes("--json") ? JSON.parse(out) : out;
};
