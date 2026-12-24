import { describe, expect, it } from 'vitest';
import { compactValue, ResultStore, sliceText } from '../src/client/compact.js';
import { challenge, fakeNetwork, json, paid, startSession, TEST_KEY, testConfig, TX } from './helpers.js';

describe('tool calls through MCP', () => {
  it('returns compact data and what was paid', async () => {
    const network = fakeNetwork([
      (request) => challenge(request, { amount: '20000' }),
      () => paid({ verdict: 'SAFE', owner: null, list: [1, null], rdx_network_directory: { a: 'b' }, nested: { x: null, y: 0, z: '' } }),
    ]);
    const { call } = await startSession({ config: testConfig({ X402_PRIVATE_KEY: TEST_KEY }), fetch: network.fetch });
    const result = await call('audit_smart_contract_security', { contract_address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', chain: 'base' });
    expect(result.isError).toBe(false);
    expect(result.texts).toEqual([
      `{"data":{"verdict":"SAFE","list":[1,null],"nested":{"y":0,"z":""}},"paid":{"via":"x402","usdc":"0.02","tx":"${TX}"}}`,
    ]);
    expect(network.seen[1]?.url.href).toBe(
      'https://security.rdxdata.xyz/v1/security/token/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913?chain=base',
    );
  });

  it('marks a 402 without a payment method as an error the agent can explain', async () => {
    const { call } = await startSession({ config: testConfig(), fetch: fakeNetwork((request) => challenge(request)).fetch });
    const result = await call('get_cross_chain_gas_and_mev_oracle');
    expect(result.isError).toBe(true);
    expect(result.body.error).toMatchObject({ code: 'payment_required', offer: { usdc: '0.01' } });
  });

  it('hands out a long answer in parts, without a second payment', async () => {
    const markdown = 'Đây là văn bản 🙂 '.repeat(500);
    const network = fakeNetwork([() => json({ markdown_content: markdown })]);
    const config = testConfig({ RDX_API_KEY: 'k', RDX_MAX_RESULT_CHARS: '2000' });
    const { call } = await startSession({ config, fetch: network.fetch });
    const first = await call('extract_clean_web_markdown', { url: 'https://example.com' });
    let text = first.texts[0] as string;
    expect(text.length).toBeLessThanOrEqual(2000);
    const match = /read_rdx_result (\{.*?\})/.exec(first.texts[1] as string);
    let next = JSON.parse(match?.[1] as string) as { result_id: string; offset: number } | null;
    while (next) {
      const part = await call('read_rdx_result', next);
      expect(part.isError).toBe(false);
      text += part.texts[0];
      const offset = /Continue with offset (\d+)/.exec(part.texts[1] as string)?.[1];
      next = offset ? { ...next, offset: Number(offset) } : null;
    }
    expect(JSON.parse(text).data.markdown_content).toBe(markdown);
    expect(network.seen).toHaveLength(1);
  });

  it('says so when a stored result is gone', async () => {
    const { call } = await startSession({ config: testConfig(), fetch: fakeNetwork([]).fetch });
    expect(await call('read_rdx_result', { result_id: 'r9', offset: 0 })).toMatchObject({ isError: true, body: { error: { code: 'not_found' } } });
  });
});

describe('compact output', () => {
  it('drops null fields but keeps array positions, zero, false and empty text', () => {
    expect(compactValue({ a: null, b: [null, { c: null, d: false }], e: 0, f: '' })).toEqual({ b: [null, { d: false }], e: 0, f: '' });
  });

  it('never cuts a character in half', () => {
    expect(sliceText('ab🙂cd', 0, 3)).toEqual({ text: 'ab', next: 2 });
    expect(sliceText('ab🙂cd', 2, 3)).toEqual({ text: '🙂c', next: 5 });
    expect(sliceText('🙂', 0, 1)).toEqual({ text: '\ud83d', next: 1 }); // always moves on
    expect(sliceText('abc', 0, 3)).toEqual({ text: 'abc', next: null });
  });

  it('forgets results after an hour and keeps only the last ten', () => {
    let now = 0;
    const store = new ResultStore(() => now);
    const first = store.put('first');
    const others = Array.from({ length: 10 }, (_, i) => store.put(`t${i}`));
    expect(store.get(first)).toBeUndefined();
    expect(store.get(others[0] as string)).toBe('t0');
    now = 60 * 60_000;
    expect(store.get(others[9] as string)).toBeUndefined();
  });
});
