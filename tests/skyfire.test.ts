import { describe, expect, it } from 'vitest';
import type { RdxRequest } from '../src/client/rdx_client.js';
import { challenge, hang, json, paid, TEST_KEY, testClient } from './helpers.js';

const GAS: RdxRequest = { host: 'gas.rdxdata.xyz', path: '/v1/gas/oracle', method: 'GET', priceUsdc: '0.01' };
const SKYFIRE = { SKYFIRE_API_KEY: 'sky-secret' };

describe('Skyfire', () => {
  it('exchanges the key for a one-time token and sends only the token to the service', async () => {
    const { client, seen, clock } = testClient(SKYFIRE, [() => json({ token: 'jwt-1' }), () => json({ gas: 1 })]);
    expect(await client.call(GAS)).toEqual({ ok: true, data: { gas: 1 }, payment: { via: 'skyfire', list_price_usdc: '0.01' } });
    expect(seen[0]?.url.href).toBe('https://api.skyfire.xyz/api/v1/tokens');
    expect(seen[0]?.headers.get('skyfire-api-key')).toBe('sky-secret');
    expect(seen[0]?.body).toEqual({
      type: 'kya-pay',
      buyerTag: 'rdxdata-mcp-server',
      expiresAt: clock.ms / 1000 + 300,
      sellerDomainOrUrl: 'gas.rdxdata.xyz',
      tokenAmount: '0.01',
    });
    expect(seen[1]?.headers.get('kyapay-token')).toBe('jwt-1');
    expect([...(seen[1]?.headers.values() ?? [])].join()).not.toContain('sky-secret');
  });

  it('uses a free identity token where the service offers one', async () => {
    const { client, seen } = testClient({ ...SKYFIRE, X402_PRIVATE_KEY: TEST_KEY }, [() => json({ token: 'kya-1' }), () => json({ btc: 1 })]);
    const result = await client.call({ host: 'pulse.rdxdata.xyz', path: '/v1/pulse/market', method: 'GET', priceUsdc: '0.001', skyfireTokenType: 'kya' });
    expect(result).toEqual({ ok: true, data: { btc: 1 }, payment: { via: 'skyfire', free: true } });
    expect(seen[0]?.body).not.toHaveProperty('tokenAmount');
  });

  it('is the fallback when the wallet cannot pay', async () => {
    const { client, seen } = testClient({ ...SKYFIRE, X402_PRIVATE_KEY: TEST_KEY }, [
      (r) => challenge(r), (r) => challenge(r, { error: 'insufficient_funds' }), () => json({ token: 'jwt-2' }), () => json({ ok: 1 }),
    ]);
    expect(await client.call(GAS)).toMatchObject({ ok: true, payment: { via: 'skyfire' } });
    expect(seen).toHaveLength(4);
  });

  it('is not used when the outcome of an x402 payment is unknown', async () => {
    const { client, seen } = testClient({ ...SKYFIRE, X402_PRIVATE_KEY: TEST_KEY }, [(r) => challenge(r), () => json({}, 500)]);
    expect(await client.call(GAS)).toMatchObject({ ok: false, error: { status: 500 } });
    expect(seen).toHaveLength(2);

    const silent = testClient({ ...SKYFIRE, X402_PRIVATE_KEY: TEST_KEY }, [(r) => challenge(r), hang], { paidTimeoutMs: 1_000 });
    expect(await silent.client.call(GAS)).toMatchObject({ ok: false, error: { code: 'timeout' } });
    expect(silent.seen).toHaveLength(2);

    const used = testClient({ ...SKYFIRE, X402_PRIVATE_KEY: TEST_KEY }, [(r) => challenge(r), (r) => challenge(r, { error: 'nonce already used' })]);
    expect(await used.client.call(GAS)).toMatchObject({ ok: false, error: { code: 'payment_outcome_unknown' } });
    expect(used.seen).toHaveLength(2);
  });

  it('is not a way around the price limit', async () => {
    const both = testClient({ ...SKYFIRE, X402_PRIVATE_KEY: TEST_KEY, RDX_MAX_PAYMENT_USDC: '0.005' }, [(r) => challenge(r)]);
    expect(await both.client.call(GAS)).toMatchObject({ ok: false, error: { code: 'amount_exceeds_cap' } });
    const alone = testClient({ ...SKYFIRE, RDX_MAX_PAYMENT_USDC: '0.005' }, []);
    expect(await alone.client.call(GAS)).toMatchObject({ ok: false, error: { code: 'amount_exceeds_cap' } });
  });

  it('explains a refused key and an unaccepted token', async () => {
    const refused = testClient(SKYFIRE, [() => json({ message: 'Invalid API key' }, 401)]);
    expect(await refused.client.call(GAS)).toMatchObject({ ok: false, error: { code: 'skyfire_token_refused', detail: 'Invalid API key' } });
    const unaccepted = testClient(SKYFIRE, [() => json({ token: 'jwt' }), (r) => challenge(r, { error: 'token type not supported' })]);
    expect(await unaccepted.client.call(GAS)).toMatchObject({
      ok: false,
      error: { code: 'skyfire_token_not_accepted', reason: 'token type not supported' },
    });
  });

  it('sends the same token again after a 503', async () => {
    const { client, seen } = testClient(SKYFIRE, [() => json({ token: 'jwt' }), () => json({ error: 'busy' }, 503), () => paid({})]);
    expect(await client.call(GAS)).toMatchObject({ ok: true });
    expect(seen[2]?.headers.get('kyapay-token')).toBe('jwt');
  });
});
