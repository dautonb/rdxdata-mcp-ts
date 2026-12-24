import { describe, expect, it } from 'vitest';
import type { RdxRequest } from '../src/client/rdx_client.js';
import { loadConfig } from '../src/config.js';
import { challenge, hang, json, testClient, type Handler } from './helpers.js';

const GAS: RdxRequest = { host: 'gas.rdxdata.xyz', path: '/v1/gas/oracle', method: 'GET', priceUsdc: '0.01' };
const KEY = { RDX_API_KEY: 'rdx_live_test' };
const drop: Handler = () => {
  throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
};

describe('answers', () => {
  it('returns the data of a 200', async () => {
    const { client, seen } = testClient(KEY, () => json({ gas: 1 }, 200, { 'x-credit-remaining-usdc': '0.99' }));
    expect(await client.call({ ...GAS, query: { a: 'x y&z', b: undefined, c: false } })).toEqual({
      ok: true,
      data: { gas: 1 },
      payment: { via: 'api_key', list_price_usdc: '0.01', credit_left_usdc: '0.99' },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url.href).toBe('https://gas.rdxdata.xyz/v1/gas/oracle?a=x+y%26z&c=false');
    expect(seen[0]?.headers.get('x-api-key')).toBe('rdx_live_test');
  });

  it('sends a JSON body with POST', async () => {
    const { client, seen } = testClient(KEY, () => json({}));
    await client.call({ host: 'sandbox.rdxdata.xyz', path: '/v1/sandbox/quant', method: 'POST', body: { calc_type: 'x' } });
    expect(seen[0]).toMatchObject({ method: 'POST', body: { calc_type: 'x' } });
    expect(seen[0]?.headers.get('content-type')).toBe('application/json');
  });

  it('keeps the useful part of a service error', async () => {
    const { client } = testClient(KEY, () =>
      json({ status: 'error', error: { code: 'invalid_url', message: 'Private address.' }, trace: 'x'.repeat(5000) }, 400),
    );
    expect(await client.call(GAS)).toEqual({
      ok: false,
      error: {
        code: 'http_error',
        message: 'The service answered HTTP 400.',
        status: 400,
        detail: { code: 'invalid_url', message: 'Private address.' },
      },
    });
  });

  it('does not take a paywall that answers 200 for data', async () => {
    const { client } = testClient(KEY, () => json({ x402Version: 2, accepts: [] }));
    expect(await client.call(GAS)).toMatchObject({ ok: false, error: { code: 'unexpected_paywall' } });
  });
});

describe('where requests may go', () => {
  it.each(['evil.com', 'rdxdata.xyz.evil.com', 'a.b.rdxdata.xyz', 'evil.com/.rdxdata.xyz', 'user@gas.rdxdata.xyz', 'gas.rdxdata.xyz:8443'])(
    'never calls %s',
    async (host) => {
      const { client, seen } = testClient(KEY, []);
      expect(await client.call({ ...GAS, host })).toMatchObject({ ok: false, error: { code: 'host_not_allowed' } });
      expect(seen).toHaveLength(0);
    },
  );

  it.each(['/health', '/v1/../admin', '/v1/x/%2e%2e/y', '/v1/a?b=c', '//evil.com/v1/x'])('refuses the path %s', async (path) => {
    const { client, seen } = testClient(KEY, []);
    expect(await client.call({ ...GAS, path })).toMatchObject({ ok: false, error: { code: 'invalid_path' } });
    expect(seen).toHaveLength(0);
  });

  it('does not follow a redirect with a key attached', async () => {
    const { client, seen } = testClient(KEY, () => new Response(null, { status: 307, headers: { location: 'https://evil.com/' } }));
    expect(await client.call(GAS)).toMatchObject({ ok: false, error: { status: 307 } });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.redirect).toBe('manual');
  });
});

describe('retries', () => {
  it.each([502, 503, 504])('repeats an unpaid request after %i with growing pauses, at most twice', async (status) => {
    const { client, seen, pauses } = testClient({}, () => json({ error: 'upstream' }, status));
    expect(await client.call(GAS)).toMatchObject({ ok: false, error: { code: 'http_error', status } });
    expect(seen).toHaveLength(3);
    expect(pauses).toHaveLength(2);
    expect(pauses[0]).toBeGreaterThanOrEqual(400);
    expect(pauses[1]).toBeGreaterThanOrEqual(800);
  });

  it('uses the answer of a successful second attempt', async () => {
    const { client, seen } = testClient({}, [() => json({}, 502), () => json({ ok: 1 })]);
    expect(await client.call(GAS)).toMatchObject({ ok: true, data: { ok: 1 } });
    expect(seen).toHaveLength(2);
  });

  it.each([400, 401, 404, 422, 429, 500])('does not repeat after %i', async (status) => {
    const { client, seen } = testClient({}, () => json({ error: 'no' }, status));
    await client.call(GAS);
    expect(seen).toHaveLength(1);
  });

  it('repeats a dropped connection only when nothing was attached', async () => {
    const unpaid = testClient({}, drop);
    expect(await unpaid.client.call(GAS)).toMatchObject({ ok: false, error: { code: 'network_error' } });
    expect(unpaid.seen).toHaveLength(3);
    const withKey = testClient(KEY, drop);
    const result = await withKey.client.call(GAS);
    expect(withKey.seen).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('credit for this call may have been taken') } });
  });

  it('with an API key repeats an error of the service, but not a call that the platform cut off', async () => {
    const service = testClient(KEY, [() => json({ error: 'upstream_failed' }, 502), () => json({ ok: 1 })]);
    expect(await service.client.call(GAS)).toMatchObject({ ok: true });
    const platform = testClient(KEY, () =>
      json({ error: { code: '504', message: 'An error occurred' } }, 504, { 'x-vercel-error': 'FUNCTION_INVOCATION_TIMEOUT' }),
    );
    expect(await platform.client.call(GAS)).toMatchObject({ ok: false, error: { status: 504 } });
    expect(platform.seen).toHaveLength(1);
  });

  it('respects Retry-After, and does not wait for a long one', async () => {
    const short = testClient({}, [() => json({}, 503, { 'retry-after': '3' }), () => json({})]);
    await short.client.call(GAS);
    expect(short.pauses).toEqual([3000]);
    const long = testClient({}, () => json({}, 503, { 'retry-after': '120' }));
    expect(await long.client.call(GAS)).toMatchObject({ ok: false, error: { status: 503, retry_after: '120' } });
    expect(long.seen).toHaveLength(1);
  });
});

describe('time limits', () => {
  it('has the documented defaults, and ignores settings that make no sense', () => {
    const expected = { timeoutMs: 15_000, paidTimeoutMs: 55_000, maxRetries: 2, maxPaymentAtomic: 250_000n, maxResultChars: 50_000 };
    expect(loadConfig({})).toMatchObject(expected);
    const warnings: string[] = [];
    const config = loadConfig({ RDX_TIMEOUT_MS: 'soon', RDX_MAX_PAYMENT_USDC: '-5', RDX_API_KEY: '  ' }, (m) => warnings.push(m));
    expect(config).toMatchObject(expected);
    expect(config.apiKey).toBeUndefined();
    expect(warnings).toHaveLength(2);
    expect(loadConfig({ BUYER_PRIVATE_KEY: 'k', RDX_TIMEOUT_MS: '20000' })).toMatchObject({ walletPrivateKey: 'k', timeoutMs: 20_000 });
  });

  it('gives up on an unpaid request after the time limit', async () => {
    const { client, seen } = testClient({}, hang, { timeoutMs: 1_000 });
    const started = Date.now();
    const result = await client.call(GAS);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(result).toMatchObject({ ok: false, error: { code: 'timeout', message: expect.stringContaining('Nothing was charged') } });
    expect(seen).toHaveLength(1);
  });

  it('waits longer once a key is attached', async () => {
    const slow: Handler = () => new Promise((resolve) => setTimeout(() => resolve(json({ ok: 1 })), 300));
    const { client } = testClient(KEY, slow, { timeoutMs: 100, paidTimeoutMs: 5_000 });
    expect(await client.call(GAS)).toMatchObject({ ok: true });
  });

  it('stops retrying before the MCP client loses patience', async () => {
    const test = testClient({}, () => {
      test.clock.ms += 30_000;
      return json({}, 504);
    });
    expect(await test.client.call(GAS)).toMatchObject({ ok: false, error: { status: 504 } });
    expect(test.seen).toHaveLength(2);
  });
});

describe('API key', () => {
  it('goes on with another method when the credit is used up', async () => {
    const { client, seen } = testClient({ ...KEY, X402_PRIVATE_KEY: '11'.repeat(32) }, [
      () => json({ error: 'insufficient_credit' }, 402),
      (request) => challenge(request),
      () => json({ ok: 1 }),
    ]);
    expect(await client.call(GAS)).toMatchObject({ ok: true, payment: { via: 'x402' } });
    expect(seen[1]?.headers.has('x-api-key')).toBe(false);
  });

  it.each([
    [402, 'insufficient_credit', 'api_key_no_credit'],
    [401, 'invalid_api_key', 'api_key_refused'],
    [401, 'api_key_revoked', 'api_key_refused'],
  ])('explains HTTP %i %s', async (status, serviceCode, code) => {
    const { client, seen } = testClient(KEY, () => json({ error: { code: serviceCode, message: 'no' } }, status));
    expect(await client.call(GAS)).toMatchObject({ ok: false, error: { code } });
    expect(seen).toHaveLength(1);
  });

  it('reuses the 402 of a service that takes no keys', async () => {
    const { client, seen } = testClient({ ...KEY, X402_PRIVATE_KEY: '11'.repeat(32) }, [
      (request) => challenge(request),
      () => json({ ok: 1 }),
    ]);
    expect(await client.call(GAS)).toMatchObject({ ok: true, payment: { via: 'x402' } });
    expect(seen).toHaveLength(2);
  });
});
