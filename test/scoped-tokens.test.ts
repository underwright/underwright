import { describe, expect, it } from 'vitest';
import { DEFAULT_SCAN_ALLOWLIST, findScopedTokens, isAllowlisted } from '../src/scoped-tokens.js';

const worker = 'uw_worker_' + 'a'.repeat(64);
const node = 'uw_node_' + '0123456789abcdef'.repeat(4);

describe('scoped token scanner', () => {
  it('flags worker and node tokens with line numbers and never returns the value', () => {
    const hits = findScopedTokens(`clean\n${worker}\n${node}\n`);
    expect(hits).toEqual([
      { line: 2, kind: 'worker' },
      { line: 3, kind: 'node' },
    ]);
    expect(JSON.stringify(hits)).not.toContain('a'.repeat(64));
    expect(JSON.stringify(hits)).not.toContain('0123456789abcdef');
  });

  it('ignores truncated tokens, non-hex bodies and other prefixes', () => {
    expect(findScopedTokens('uw_worker_' + 'a'.repeat(63))).toHaveLength(0);
    expect(findScopedTokens('uw_worker_' + 'z'.repeat(64))).toHaveLength(0);
    expect(findScopedTokens('xw_worker_' + 'a'.repeat(64))).toHaveLength(0);
    expect(findScopedTokens('uw_node_' + 'a'.repeat(64) + 'extra-hex')).toHaveLength(0);
    expect(findScopedTokens('uw_worker_' + 'a'.repeat(64) + 'g')).toHaveLength(1);
  });

  it('reports one hit per line and kind', () => {
    expect(findScopedTokens(`${worker} ${worker}`)).toEqual([{ line: 1, kind: 'worker' }]);
  });

  it('allowlists only the dummy fixture directory', () => {
    expect(isAllowlisted('test/fixtures/scoped-tokens/allowed.sample', DEFAULT_SCAN_ALLOWLIST)).toBe(true);
    expect(isAllowlisted('test/fixtures/scoped-tokens/real.sample', DEFAULT_SCAN_ALLOWLIST)).toBe(false);
    expect(isAllowlisted('src/scoped-tokens.ts', DEFAULT_SCAN_ALLOWLIST)).toBe(false);
    expect(isAllowlisted('docs/security.md', DEFAULT_SCAN_ALLOWLIST)).toBe(false);
    // Real detection is unchanged for non-allowlisted paths containing the same pattern.
    expect(findScopedTokens(worker)).toHaveLength(1);
  });
});
