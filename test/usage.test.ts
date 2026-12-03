import { describe, expect, it } from 'vitest';
import { extractUsage, sumUsage } from '../src/usage.js';

describe('usage normalization detail', () => {
  it('preserves cache token detail and per-model breakdown', () => {
    const u = extractUsage({ usage: {
      input_tokens: 10, output_tokens: 2,
      cache_read_input_tokens: 8, cache_creation_input_tokens: 3,
      by_model: { m: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 8 } },
    } });
    expect(u).toMatchObject({ cache_read_input_tokens: 8, cache_creation_input_tokens: 3 });
    expect(u?.by_model?.m).toMatchObject({ input_tokens: 10, cache_read_input_tokens: 8 });
  });

  it('rolls cache detail across jobs and union per-model names', () => {
    const sum = sumUsage([
      { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 4, model: 'a' },
      { input_tokens: 5, output_tokens: 1, cache_creation_input_tokens: 3, by_model: { b: { input_tokens: 5 } } },
    ]);
    expect(sum).toMatchObject({ input_tokens: 15, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 3 });
    expect(sum.models).toEqual(['a', 'b']);
  });
});
