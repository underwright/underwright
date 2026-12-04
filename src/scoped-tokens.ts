/**
 * Underwright scoped credentials — `uw_worker_` (per-job worker bearer) and
 * `uw_node_` (node enrollment token) followed by 64 lowercase hex characters.
 * These are secrets that live only in the control plane and a job's ephemeral
 * environment; any occurrence in versioned content is a leak.
 */

export type ScopedTokenKind = 'worker' | 'node';

/** A location, never the secret itself — findings must be log-safe. */
export interface ScopedTokenHit {
  line: number;
  kind: ScopedTokenKind;
}

const SCOPED_TOKEN_RE = /uw_(worker|node)_[a-f0-9]{64}(?![a-f0-9])/g;

/** Find scoped-credential patterns without returning their values. */
export function findScopedTokens(text: string): ScopedTokenHit[] {
  const hits: ScopedTokenHit[] = [];
  const seen = new Set<string>();
  let line = 1;
  let consumed = 0;
  for (let m = SCOPED_TOKEN_RE.exec(text); m; m = SCOPED_TOKEN_RE.exec(text)) {
    for (let i = consumed; i < m.index; i++) if (text.charCodeAt(i) === 10) line++;
    consumed = m.index;
    const kind = m[1] as ScopedTokenKind;
    const key = `${line}:${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    hits.push({ line, kind });
  }
  return hits;
}

/** The one tracked file whose contents are a deliberately realistic dummy. */
export const DEFAULT_SCAN_ALLOWLIST: readonly RegExp[] = [/^test\/fixtures\/scoped-tokens\/allowed\.sample$/];

export function isAllowlisted(path: string, allowlist: readonly RegExp[]): boolean {
  return allowlist.some((re) => re.test(path));
}
