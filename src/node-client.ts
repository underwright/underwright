import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, platform, arch } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { nodeCredentialSchema, nodeHash, nodeSecret, type NodeCredential } from './node-protocol.js';
import { OriginPool, parseOrigins } from './node-origins.js';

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
/**
 * gh-271: the ordered control-plane origins a credential may talk to. An
 * explicit override (CLI --url or UNDERWRIGHT_NODE_URLS) wins over the
 * persisted list; a pre-gh-271 credential with only `url` yields [url], so
 * existing enrolled nodes need no migration. Every origin is re-checked with
 * the credential's own transport policy: an HTTPS-enrolled node cannot be
 * pointed at plain HTTP by an override.
 */
export function nodeOrigins(cred: Pick<NodeCredential, 'url' | 'urls' | 'insecure_transport'>, override?: string | readonly string[]) {
  const hasOverride = typeof override === 'string' ? override.trim() !== '' : Boolean(override?.length);
  const source = hasOverride ? override : (cred.urls?.length ? cred.urls : [cred.url]);
  return parseOrigins(source, (v) => nodeOrigin(v, cred.insecure_transport));
}
/** Credential with its origin list persisted; `url` stays the primary for older daemons. */
function withOrigins(cred: NodeCredential, origins: string[]): NodeCredential {
  const { urls: _urls, ...rest } = cred;
  return origins.length > 1 ? { ...rest, url: origins[0], urls: origins } : { ...rest, url: origins[0] };
}
/** Replace the persisted origin list of an enrolled node (no re-enrollment; same token). */
export function setNodeOrigins(value: string | readonly string[], dir?: string) {
  const cred = readNodeCredential(dir);
  const origins = nodeOrigins(cred, value);
  saveNodeCredential(withOrigins(cred, origins), dir);
  return origins;
}
export async function enrollNode(url: string | readonly string[], name: string, insecure = false, dir?: string, display: (s: string) => void = console.log) {
  const origins = parseOrigins(url, (v) => nodeOrigin(v, insecure));
  const pool = new OriginPool(origins);
  // Enrollment state lives in the shared store, so any origin can start it;
  // try them in order and stick to the one that answered for the exchange.
  const secret = nodeSecret();
  const body = { version: 1, name, platform: platform(), arch: arch(), device_secret_hash: nodeHash(secret), insecure_transport: insecure };
  let e: any;
  for (let i = 0; ; i++) {
    const origin = pool.current();
    try { e = await nodeRequest(origin, '/nodes/v1/enrollments', body); break; }
    catch (error) {
      if (i + 1 >= origins.length || !(error instanceof TypeError || (error as any)?.name === 'TimeoutError')) throw error;
      pool.fail(origin);
    }
  }
  const origin = pool.current();
  // Never print/persist the device proof; losing an exchange requires revoke + reenroll.
  display(`Enrollment ${e.id}\nCompare code ${e.code} on the administrator board, then approve_node_enrollment. Expires ${e.expires_at}.`);
  while (Date.now() < Date.parse(e.expires_at)) {
    const result = await nodeRequest(origin, `/nodes/v1/enrollments/${e.id}/exchange`, { device_secret: secret });
    if (result.token) {
      saveNodeCredential(withOrigins({ version: 1, url: origins[0], node_id: result.node_id, token: result.token, expires_at: result.expires_at, insecure_transport: insecure }, origins), dir);
      display(`Enrolled ${result.node_id}; credential expires ${result.expires_at}`); return;
    }
    await delay(Math.max(1, Math.min(30, result.retry_after ?? 3)) * 1000);
  }
  throw new Error('enrollment expired; enroll again');
}
export function nodeStatus(dir?: string) {
  const { token: _token, ...status } = readNodeCredential(dir);
  return { ...status, expired: Date.now() >= Date.parse(status.expires_at) };
}
