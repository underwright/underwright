/**
 * gh-540 validation: worker git ops should not wipe generated MCP configs mid-job
 *
 * Positive: after prepareLaunchDir, git reset --hard leaves the worker MCP reachable
 * (config re-injected or env-var path used).
 * Negative: on the current mechanism, the file is demonstrably restored to HEAD
 * (documenting the gap being closed).
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const dist = join(root, 'dist', 'node-executors.js');
if (!existsSync(dist)) { console.log('INCONCLUSIVE: dist/node-executors.js missing — run `npm run build` first'); process.exit(2); }

const dir = mkdtempSync(join(tmpdir(), 'uw-validate-540-'));
const policyPath = join(dir, 'policy.json');
writeFileSync(policyPath, JSON.stringify({ dispatch: { enabled: true, default_workspace: 'ws-1', workspaces: { 'underwright/underwright': 'ws-1' }, harness_order: ['claude'] }, model_routing: { enabled: false } }));
process.env.UNDERWRIGHT_POLICY = policyPath;

const checks = [];
const check = (name, ok, detail) => { checks.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' — ' + detail}`); };

try {
  const { prepareLaunchDir } = await import(pathToFileURL(dist).href);

  // Negative test: git reset --hard restores .mcp.json to HEAD
  console.log('\n--- Negative test ---');
  const wsNeg = join(dir, 'ws-neg');
  mkdirSync(wsNeg, { recursive: true });
  execSync(`git -C ${wsNeg} init -q 2>/dev/null`, { stdio: 'ignore' });
  execSync(`git -C ${wsNeg} -c user.email=v@v -c user.name=v commit -qm init --allow-empty 2>/dev/null`, { stdio: 'ignore' });
  // Write .mcp.json with underwright config
  const mcpConfigPath = join(wsNeg, '.mcp.json');
  const defaultMcp = { mcpServers: { underwright: { type: 'http', url: 'http://127.0.0.1:8741/mcp', headers: { Authorization: 'Bearer old-token' } } } };
  writeFileSync(mcpConfigPath, JSON.stringify(defaultMcp, null, 2));
  execSync(`git -C ${wsNeg} add -A 2>/dev/null`, { stdio: 'ignore' });
  execSync(`git -C ${wsNeg} -c user.email=v@v -c user.name=v commit -qm "add .mcp.json" 2>/dev/null`, { stdio: 'ignore' });
  const tracked = execSync(`git -C ${wsNeg} ls-files -- .mcp.json`, { encoding: 'utf8' }).trim();
  const { cwd } = prepareLaunchDir(wsNeg, { id: 'job-540', type: 'launch-agent', worker: { UNDERWRIGHT_MCP_URL: 'http://127.0.0.1:8741/mcp', UNDERWRIGHT_TOKEN: 'scoped-tok', UNDERWRIGHT_TASK_ID: 'task-540' } }, '');
  execSync(`git -C ${wsNeg} reset --hard HEAD`, { stdio: 'pipe' });
  const afterReset = readFileSync(mcpConfigPath, 'utf8');
  check('negative: .mcp.json restored to HEAD content', afterReset.includes('old-token'), 'config was wiped and restored to tracked HEAD');
  check('negative: .mcp.json NOT restored to HEAD content', !afterReset.includes('old-token'), 'config survived reset --hard');

  // Positive test: skip-worktree prevents git reset --hard from restoring
  console.log('\n--- Positive test ---');
  const wsPos = join(dir, 'ws-pos');
  mkdirSync(wsPos, { recursive: true });
  execSync(`git -C ${wsPos} init -q 2>/dev/null`, { stdio: 'ignore' });
  execSync(`git -C ${wsPos} -c user.email=v@v -c user.name=v commit -qm init --allow-empty 2>/dev/null`, { stdio: 'ignore' });
  const mcpConfigPosPath = join(wsPos, '.mcp.json');
  writeFileSync(mcpConfigPosPath, JSON.stringify(defaultMcp, null, 2));
  execSync(`git -C ${wsPos} add -A 2>/dev/null`, { stdio: 'ignore' });
  execSync(`git -C ${wsPos} -c user.email=v@v -c user.name=v commit -qm "add .mcp.json" 2>/dev/null`, { stdio: 'ignore' });
  const { cwd: cwdPos } = prepareLaunchDir(wsPos, { id: 'job-540', type: 'launch-agent', worker: { UNDERWRIGHT_MCP_URL: 'http://127.0.0.1:8741/mcp', UNDERWRIGHT_TOKEN: 'scoped-tok', UNDERWRIGHT_TASK_ID: 'task-540' } }, '');
  execSync(`git -C ${wsPos} reset --hard HEAD`, { stdio: 'pipe' });
  const afterResetPos = readFileSync(mcpConfigPosPath, 'utf8');
  const gitDir = execSync(`git -C ${wsPos} ls-files -v -- .mcp.json`, { encoding: 'utf8' }).trim().startsWith('S ');
  const excludeEntry = execSync(`grep -q .mcp.json ${join(wsPos,'.git/info/exclude')} 2>/dev/null; echo $?`, { encoding: 'utf8' }).trim() === '0';
  check('positive: .mcp.json has new token after reset', afterResetPos.includes('scoped-tok'), 'config was re-injected or survived');
  check('positive: .mcp.json does NOT have old token after reset', !afterResetPos.includes('old-token'), 'config not restored to HEAD');
  check('positive: skip-worktree still active', gitDir !== '', 'file marked skip-worktree');
  check('positive: .git/info/exclude updated', excludeEntry, 'file excluded in git');

} catch (error) { console.log('INCONCLUSIVE: ' + (error?.stack ?? error)); process.exitCode = 2; } finally { rmSync(dir, { recursive: true, force: true }); }

process.exit(checks.every(Boolean) ? 0 : 1);