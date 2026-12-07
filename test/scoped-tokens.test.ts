import { describe, expect, it } from 'vitest';
import { ALLOWLISTED_FIXTURE, findScopedTokens, isAllowlisted } from '../src/scoped-tokens.js';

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

  it('allowlists the dummy fixture only while its content is the known dummy', () => {
    expect(isAllowlisted(ALLOWLISTED_FIXTURE, `uw_worker_${'a'.repeat(64)}\n`)).toBe(true);
    // A real token pasted into the fixture path is still detected.
    expect(isAllowlisted(ALLOWLISTED_FIXTURE, 'uw_worker_' + 'b'.repeat(64))).toBe(false);
    expect(isAllowlisted('test/fixtures/scoped-tokens/real.sample', worker)).toBe(false);
    expect(isAllowlisted('src/scoped-tokens.ts', worker)).toBe(false);
    expect(isAllowlisted('docs/security.md', worker)).toBe(false);
    expect(findScopedTokens(worker)).toHaveLength(1);
  });
});
