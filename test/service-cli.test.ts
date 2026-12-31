import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// `underwright` is invoked as `node dist/cli.js ...`, and Node parses some of
// its own options (--env-file among them) even after the script path. A CLI
// flag that collides with one dies before any JavaScript runs, so the only
// faithful check is to spawn the real binary.

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = join(root, "dist", "cli.js");

function uw(args: string[]) {
  if (!existsSync(cli)) execFileSync("npm", ["run", "build"], { cwd: root, stdio: "ignore" });
  return execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

describe("service CLI flags survive node option parsing", () => {
  it("renders the serve unit with --environment-file", () => {
    const unit = uw(["service", "print", "serve", "--name", "t-env", "--http", "0.0.0.0:8741",
      "--environment-file", "/etc/underwright/t.env", "--cwd", root]);
    expect(unit).toContain("EnvironmentFile=/etc/underwright/t.env");
    // an explicit env file owns the environment; no baked-in SQLite path
    expect(unit).not.toMatch(/^Environment=/m);
  });

  it("renders the proxy unit with --listen and repeatable --upstream", () => {
    const unit = uw(["service", "print", "proxy", "--listen", "127.0.0.1:8740",
      "--upstream", "a=http://10.0.0.1:8741", "--upstream", "b=http://10.0.0.2:8741", "--cwd", root]);
    expect(unit).toMatch(/proxy --listen 127\.0\.0\.1:8740 --upstream a=http:\/\/10\.0\.0\.1:8741 --upstream b=http:\/\/10\.0\.0\.2:8741/);
  });
});
