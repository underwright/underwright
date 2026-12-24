import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, platform, arch } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { nodeCredentialSchema, nodeHash, nodeSecret, NODE_CREDENTIAL_RENEW_SECONDS, type NodeCredential } from './node-protocol.js';

export const nodeStateDirectory = () => join(homedir(), '.local', 'state', 'underwright', 'node');
export function secureDirectory(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(dir) !== resolve(dir)) throw new Error('node state directory must be a real user directory');
  if (process.getuid && stat.uid !== process.getuid()) throw new Error('node state directory belongs to another user');
  chmodSync(dir, 0o700);
}
export function saveNodeCredential(credential: NodeCredential, dir = nodeStateDirectory()) {
  secureDirectory(dir);
  const data = nodeCredentialSchema.parse(credential);
  const temp = join(dir, '.credential-' + nodeSecret());
  let fd: number | undefined;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeFileSync(fd, JSON.stringify(data) + '\n'); fsyncSync(fd); closeSync(fd); fd = undefined;
    renameSync(temp, join(dir, 'credential.json'));
    const directory = openSync(dir, 'r'); try { fsyncSync(directory); } finally { closeSync(directory); }
  } finally { if (fd !== undefined) closeSync(fd); try { unlinkSync(temp); } catch {} }
}
export function readNodeCredential(dir = nodeStateDirectory()): NodeCredential {
  secureDirectory(dir);
  const path = join(dir, 'credential.json');
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new Error('node credential requires a user-owned 0600 regular file');
  return nodeCredentialSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}
export function nodeOrigin(value: string, insecure = false) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || !['http:', 'https:'].includes(url.protocol)) throw new Error('node URL must be a control-plane origin without credentials');
  if (url.protocol !== 'https:' && !insecure) throw new Error('HTTPS required; --allow-insecure explicitly enables local/tailnet development');
  return url.origin;
}
export async function nodeRequest(url: string, path: string, body: unknown, token?: string) {
  const res = await fetch(url + path, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(35000) });
  const result = await res.json() as any;
  if (!res.ok || result.error) throw new Error(`node request denied (${res.status}); check approval/expiry; revoke and reenroll after a lost exchange`);
  return result;
}
/** gh-657: parse an enrollment string — `<origin>#<uw_enroll_token>` (what
 *  the fleet pane renders into UW_ENROLL) or `<origin> <token>`. The token
 *  rides in the fragment so it never lands in a request line or proxy log. */
export function parseEnrollString(value: string): { url: string; token: string } {
  const v = value.trim();
  const m = v.match(/^(\S+?)(?:#|\s+)(uw_enroll_[a-f0-9]{64})$/);
  if (!m) throw new Error('UW_ENROLL must be "<control-plane origin>#<uw_enroll_ token>" (copy it from the board\'s Add a worker pane)');
  return { url: m[1], token: m[2] };
}

/** Plain http is allowed without --allow-insecure only for loopback planes. */
export function enrollInsecureAllowed(url: string, explicit: boolean) {
  if (explicit) return true;
  try { const u = new URL(url); return u.protocol === 'https:' || /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(u.hostname); } catch { return false; }
}

export async function enrollNode(url: string, name: string, insecure = false, dir?: string, display: (s: string) => void = console.log, enrollToken?: string) {
  url = nodeOrigin(url, insecure);
  // Never print/persist the device proof; losing an exchange requires revoke + reenroll.
  const secret = nodeSecret();
  const e = await nodeRequest(url, '/nodes/v1/enrollments', { version: 1, name, platform: platform(), arch: arch(), device_secret_hash: nodeHash(secret), insecure_transport: insecure, ...(enrollToken ? { enroll_token: enrollToken } : {}) });
  display(enrollToken
    ? `Enrollment ${e.id} for ${e.label ?? name} is pending — approve it in the board's Fleet pane. Waiting until ${e.expires_at}.`
    : `Enrollment ${e.id}\nCompare code ${e.code} on the administrator board, then approve_node_enrollment. Expires ${e.expires_at}.`);
  while (Date.now() < Date.parse(e.expires_at)) {
    const result = await nodeRequest(url, `/nodes/v1/enrollments/${e.id}/exchange`, { device_secret: secret });
    if (result.token) {
      saveNodeCredential({ version: 1, url, node_id: result.node_id, token: result.token, expires_at: result.expires_at, insecure_transport: insecure }, dir);
      display(`Enrolled ${result.node_id}; credential expires ${result.expires_at}`); return;
    }
    await delay(Math.max(1, Math.min(30, result.retry_after ?? 3)) * 1000);
  }
  throw new Error('enrollment expired; enroll again');
}
/** Kernel start-time of a pid from /proc — the identity check that prevents
 *  signalling a PID recycled after a reboot. Undefined when the pid is gone. */
export function processStart(pid: number): string | undefined {
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[19]; } catch { return undefined; }
}
/** Live 'started' attempt records under an attempts directory. A record with
 *  a pid counts only when /proc still shows the same process identity; one
 *  without a pid counts while it is unresolved. Missing/unreadable dir → [].
 *  Read-only — used by `node status` and the self-update drain check (gh-333). */
export function liveAttempts(dir: string): Array<{ job_id: string; attempt_id: string; phase: string; pid?: number; process_start?: string }> {
  const live: Array<{ job_id: string; attempt_id: string; phase: string; pid?: number; process_start?: string }> = [];
  let names: string[];
  try { names = readdirSync(dir).filter(n => /^[a-f0-9]{64}\.json$/.test(n)); } catch { return live; }
  for (const name of names) {
    let record: (typeof live)[number];
    try { record = JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { continue; }
    if (record.phase !== 'started') continue;
    if (record.pid && processStart(record.pid) !== record.process_start) continue;
    live.push(record);
  }
  return live;
}
export function nodeStatus(dir?: string) {
  const stateDir = dir ?? nodeStateDirectory();
  const { token: _token, ...status } = readNodeCredential(stateDir);
  // gh-470: surface the expiry clock — the daemon auto-rotates inside the
  // renewal window, but an operator should see it coming.
  const remaining_ms = Date.parse(status.expires_at) - Date.now();
  // gh-333: the self-update drains on this — live attempt receipts mean a
  // restart would SIGTERM in-flight children.
  let active_attempts = 0;
  try { active_attempts = liveAttempts(join(stateDir, 'attempts')).length; } catch { /* attempts dir optional */ }
  return { ...status, active_attempts, expired: remaining_ms <= 0, expires_in_days: Math.round(remaining_ms / 86400) / 1000, renewal_due: remaining_ms < NODE_CREDENTIAL_RENEW_SECONDS * 1000 };
}
