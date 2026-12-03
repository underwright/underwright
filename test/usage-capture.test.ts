import { describe, expect, it } from 'vitest';
import {
  compactUsage,
  extractHarnessOutput,
  extractOmnigentSessionRef,
  fetchOmnigentUsage,
  usageFromSessionSnapshot,
} from '../src/usage-capture.js';

describe('usage capture helpers', () => {
  it('parses a Claude JSON result envelope with cost, cache, model, and human result text', () => {
    const envelope = {
      type: 'result', subtype: 'success', result: 'implemented the change',
      total_cost_usd: 0.0123, model: 'claude-sonnet-4-5',
      usage: { input_tokens: 1200, output_tokens: 300, cache_creation_input_tokens: 100, cache_read_input_tokens: 800 },
    };
    const out = extractHarnessOutput(`${JSON.stringify(envelope)}\n`, 'claude');
    expect(out?.resultText).toBe('implemented the change');
    expect(out?.usage).toMatchObject({
      input_tokens: 1200, output_tokens: 300, total_tokens: 1500,
      cache_creation_input_tokens: 100, cache_read_input_tokens: 800,
      cost_usd: 0.0123, model: 'claude-sonnet-4-5', backend: 'claude',
    });
  });

  it('parses a JSON line even when stderr noise surrounds it', () => {
    const envelope = { result: 'ok', total_cost_usd: 0.1, usage: { input_tokens: 10, output_tokens: 2 } };
    const out = extractHarnessOutput(`warning noise\n${JSON.stringify(envelope)}\nmore noise\n`, 'claude');
    expect(out?.usage?.input_tokens).toBe(10);
    expect(out?.resultText).toContain('warning noise');
    expect(out?.resultText).toContain('ok');
    expect(out?.resultText).toContain('more noise');
  });

  it('extracts Omnigent session ids and server origins from markers, URLs, and argv', () => {
    expect(extractOmnigentSessionRef('Omnigent session: conv_abc123\n', ['run', '--server', 'http://omni:8000', '-p']))
      .toEqual({ sessionId: 'conv_abc123', server: 'http://omni:8000' });
    expect(extractOmnigentSessionRef('open http://omni:8000/c/conv_xyz789\n', ['run']))
      .toEqual({ sessionId: 'conv_xyz789', server: 'http://omni:8000' });
  });

  it('normalizes an Omnigent usage-only session snapshot without transcript items', () => {
    const usage = usageFromSessionSnapshot({
      total_cost_usd: 0.25,
      usage_by_model: {
        'gpt-5': { input_tokens: 100, output_tokens: 20, total_tokens: 170, total_cost_usd: 0.10, cache_read_input_tokens: 40 },
        'claude-sonnet': { input_tokens: 200, output_tokens: 30, total_tokens: 290, total_cost_usd: 0.15, cache_creation_input_tokens: 50 },
      },
    });
    expect(usage).toMatchObject({
      backend: 'omnigent', input_tokens: 300, output_tokens: 50, total_tokens: 350,
      cache_read_input_tokens: 40, cache_creation_input_tokens: 50, cost_usd: 0.25, total_tokens: 460,
    });
    expect(Object.keys(usage?.by_model ?? {})).toEqual(['claude-sonnet', 'gpt-5']);
  });

  it('times out a hung usage read instead of stranding job completion', async () => {
    const pending = new Promise(() => {}) as any;
    const r = await fetchOmnigentUsage({ sessionId: 'conv_hung', server: 'http://omni.test' }, { fetchImpl: () => pending, timeoutMs: 5 });
    expect(r.error).toContain('timed out');
  });

  it('bounds per-model usage detail so result_metadata stays compact', () => {
    const by_model = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [
      `${'m'.repeat(120)}-${i}`, { input_tokens: 1, output_tokens: 1, total_cost_usd: 0.01 },
    ]));
    const usage = compactUsage({ backend: 'omnigent', input_tokens: 30, output_tokens: 30, total_tokens: 60, cost_usd: 0.3, by_model });
    expect(JSON.stringify(usage).length).toBeLessThan(1200);
    expect(usage.input_tokens).toBe(30);
    expect(Object.keys(usage.by_model ?? {}).length).toBeLessThan(30);
  });

  it('fetches usage through the thin session API and sends a bearer when available', async () => {
    const calls: any[] = [];
    const fetchImpl = async (url: any, init: any) => {
      calls.push([String(url), init]);
      return { ok: true, json: async () => ({ total_cost_usd: 0.5, usage_by_model: { m: { input_tokens: 5, output_tokens: 1 } } }) } as any;
    };
    const r = await fetchOmnigentUsage({ sessionId: 'conv_1', server: 'http://omni:8000' }, { fetchImpl, token: 'tok' });
    expect(r.usage).toMatchObject({ input_tokens: 5, output_tokens: 1, cost_usd: 0.5 });
    expect(calls[0][0]).toContain('/v1/sessions/conv_1?');
    expect(calls[0][0]).toContain('include_items=false');
    expect(calls[0][1].headers.Authorization).toBe('Bearer tok');
  });
});
