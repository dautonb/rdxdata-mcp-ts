import { describe, expect, it } from 'vitest';
import { parsePrivateKey, signAuthorization, toChecksumAddress } from '../src/client/eip3009.js';
import type { RdxRequest } from '../src/client/rdx_client.js';
import { parseOffer } from '../src/client/x402.js';
import { atomicToUsdc, usdcToAtomic } from '../src/money.js';
import {
  base64, challenge, fromBase64, hang, json, paid, PAY_TO, TEST_KEY, TEST_WALLET, testClient, TX, USDC, type Handler,
} from './helpers.js';

const GAS: RdxRequest = { host: 'gas.rdxdata.xyz', path: '/v1/gas/oracle', method: 'GET', priceUsdc: '0.01' };
const WALLET = { X402_PRIVATE_KEY: TEST_KEY };
const signatureOf = (request: { headers: Headers } | undefined): string | null => request?.headers.get('payment-signature') ?? null;

describe('money', () => {
  it('converts without floating point', () => {
    expect(usdcToAtomic('0.05')).toBe(50_000n);
    expect(usdcToAtomic('0.000001')).toBe(1n);
    expect(usdcToAtomic('1')).toBe(1_000_000n);
    for (const bad of ['', '-1', '1e3', '0.0000001', 'abc', '.5', '1,5']) expect(usdcToAtomic(bad)).toBeNull();
    expect([0n, 1n, 50_000n, 1_250_000n, 2_000_000n].map(atomicToUsdc)).toEqual(['0', '0.000001', '0.05', '1.25', '2']);
  });
});

describe('signature', () => {
  it('equals the one made by eth-account for the same authorization', () => {
    const wallet = parsePrivateKey(TEST_KEY);
    expect(wallet?.address).toBe(TEST_WALLET);
    const signature = signAuthorization(
      wallet?.key as Uint8Array,
      { from: TEST_WALLET, to: PAY_TO, value: '10000', validAfter: '1789999400', validBefore: '1790000300', nonce: `0x${'22'.repeat(32)}` },
      { name: 'USD Coin', version: '2' },
    );
    expect(signature).toBe('0x19a03261bf229a3bdc88f516d7670b4ce1e38d8f604a8b7b5c22c24b496c9ce01aadb00d10a28ba471da5015f5cc292351ded65953c28fa6bbe450640d6852971c');
  });

  it('refuses what is not a private key', () => {
    for (const bad of ['', '0x12', 'g'.repeat(64), '0'.repeat(64), 'f'.repeat(64)]) expect(parsePrivateKey(bad)).toBeNull();
    expect(toChecksumAddress(PAY_TO.toLowerCase())).toBe(PAY_TO);
  });
});

describe('402 without a wallet', () => {
  it('returns the price and setup instructions instead of data', async () => {
    const { client, seen } = testClient({}, (request) => challenge(request, { amount: '50000' }));
    const result = await client.call(GAS);
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'payment_required', status: 402, offer: { usdc: '0.05', network: 'Base', pay_to: PAY_TO } },
    });
    const text = JSON.stringify(result);
    for (const name of ['X402_PRIVATE_KEY', 'SKYFIRE_API_KEY', 'RDX_API_KEY']) expect(text).toContain(name);
    expect(text).toContain('Do not retry');
    expect(text.length).toBeLessThan(1_200);
    expect(seen).toHaveLength(1);
  });
});

describe('402 with a wallet', () => {
  it('signs the exact amount, sends the request again and returns the data', async () => {
    const { client, seen, clock } = testClient(WALLET, [(request) => challenge(request), () => paid({ gas: 1 })]);
    expect(await client.call({ ...GAS, query: { x: 1 } })).toEqual({
      ok: true,
      data: { gas: 1 },
      payment: { via: 'x402', usdc: '0.01', tx: TX },
    });
    expect(signatureOf(seen[0])).toBeNull();
    expect(seen[1]?.url.href).toBe(seen[0]?.url.href);

    const message = fromBase64(signatureOf(seen[1]));
    const now = clock.ms / 1000;
    expect(message).toMatchObject({
      x402Version: 2,
      resource: { url: 'https://gas.rdxdata.xyz/v1/gas/oracle' },
      accepted: { scheme: 'exact', network: 'eip155:8453', asset: USDC, amount: '10000', payTo: PAY_TO },
      extensions: { bazaar: { info: 'echoed back' } },
      payload: {
        authorization: {
          from: TEST_WALLET, to: PAY_TO, value: '10000', validAfter: String(now - 600), validBefore: String(now + 300),
        },
      },
    });
    expect(message.payload.signature).toMatch(/^0x[0-9a-f]{130}$/);
    expect(message.payload.authorization.nonce).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it.each([{ 'x-charged': '0' }, { 'x-billable': 'false' }])('reports 0 USDC when the service took nothing: %o', async (headers) => {
    const { client } = testClient(WALLET, [(request) => challenge(request), () => json({ billable: false }, 200, headers)]);
    expect(await client.call(GAS)).toEqual({
      ok: true,
      data: { billable: false },
      payment: { via: 'x402', usdc: '0', charged: false },
    });
  });

  it('believes a settled transaction more than the header', async () => {
    const receipt = Buffer.from(JSON.stringify({ success: true, transaction: TX })).toString('base64');
    const { client } = testClient(WALLET, [
      (request) => challenge(request),
      () => json({}, 200, { 'x-charged': '0', 'payment-response': receipt }),
    ]);
    expect(await client.call(GAS)).toMatchObject({ payment: { usdc: '0.01', tx: TX } });
  });

  it.each([{ headerOnly: true }, { bodyOnly: true }])('reads the offer from %o', async (options) => {
    const { client } = testClient(WALLET, [(request) => challenge(request, options), () => paid({})]);
    expect(await client.call(GAS)).toMatchObject({ ok: true, payment: { usdc: '0.01' } });
  });

  it('answers an x402 v1 offer with X-PAYMENT', async () => {
    const v1 = {
      x402Version: 1,
      accepts: [{ scheme: 'exact', network: 'base', asset: USDC, maxAmountRequired: '5000', payTo: PAY_TO, resource: 'https://gas.rdxdata.xyz/v1/gas/oracle' }],
    };
    const { client, seen } = testClient(WALLET, [() => json(v1, 402), () => json({})]);
    expect(await client.call(GAS)).toMatchObject({ ok: true, payment: { usdc: '0.005' } });
    expect(fromBase64(seen[1]?.headers.get('x-payment') ?? null)).toMatchObject({ x402Version: 1, network: 'base' });
  });

  it('picks the cheapest offer it can pay', () => {
    const entry = (amount: string, extra = {}) => ({ scheme: 'exact', network: 'eip155:8453', asset: USDC, amount, payTo: PAY_TO, ...extra });
    const document = { x402Version: 2, accepts: [entry('9', { network: 'eip155:1' }), entry('500'), entry('300'), entry('1', { asset: '0x0' })] };
    expect(parseOffer(new Headers(), JSON.stringify(document))?.amount).toBe(300n);
  });

  const refused: [string, Parameters<typeof challenge>[1], string][] = [
    ['a price above the limit', { amount: '250001' }, 'amount_exceeds_cap'],
    ['another network', { offer: { network: 'eip155:1' } }, 'unsupported_offer'],
    ['another token', { offer: { asset: '0x0000000000000000000000000000000000000001' } }, 'unsupported_offer'],
    ['another scheme', { offer: { scheme: 'upto' } }, 'unsupported_offer'],
    ['a zero amount', { amount: '0' }, 'unsupported_offer'],
    ['an amount that is no integer', { amount: '0.01' }, 'offer_unreadable'],
    ['a recipient that is no address', { offer: { payTo: 'me' } }, 'offer_unreadable'],
    ['an offer for another path', { resource: 'https://gas.rdxdata.xyz/v1/other' }, 'resource_mismatch'],
    ['an offer for another site', { resource: 'https://evil.com/v1/gas/oracle' }, 'resource_mismatch'],
  ];
  it.each(refused)('signs nothing for %s', async (_, options, code) => {
    const { client, seen } = testClient(WALLET, (request) => challenge(request, options));
    expect(await client.call(GAS)).toMatchObject({ ok: false, error: { code } });
    expect(seen).toHaveLength(1);
  });

  it('accepts an offer made in the name of a sister host', async () => {
    const { client } = testClient(WALLET, [
      (request) => challenge(request, { resource: 'https://depin.rdxdata.xyz/v1/gas/oracle' }),
      () => paid({}),
    ]);
    expect(await client.call(GAS)).toMatchObject({ ok: true });
  });

  it('explains a refused payment without signing again', async () => {
    const { client, seen } = testClient(WALLET, (request) => challenge(request, { error: 'insufficient_funds' }));
    expect(await client.call(GAS)).toMatchObject({
      ok: false,
      error: { code: 'payment_refused', reason: 'insufficient_funds', wallet: TEST_WALLET },
    });
    expect(seen).toHaveLength(2);
  });

  it('never shows the private key', async () => {
    const secret = 'ab'.repeat(31); // too short, so it is refused
    const { client } = testClient({ X402_PRIVATE_KEY: secret }, (request) => challenge(request));
    const result = await client.call(GAS);
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_private_key' } });
    expect(JSON.stringify([result, client.paymentStatus()])).not.toContain(secret);
  });
});

describe('a payment is never made twice', () => {
  it('sends the same authorization again after a 502', async () => {
    const { client, seen } = testClient(WALLET, [(request) => challenge(request), () => json({}, 502), () => paid({ ok: 1 })]);
    expect(await client.call(GAS)).toMatchObject({ ok: true });
    expect(signatureOf(seen[2])).toBe(signatureOf(seen[1]));
  });

  it('sends the same authorization when the call is repeated after a timeout', async () => {
    const { client, seen } = testClient(WALLET, [(request) => challenge(request), hang, () => paid({ ok: 1 })], { paidTimeoutMs: 1_000 });
    expect(await client.call(GAS)).toMatchObject({ ok: false, error: { code: 'timeout', message: expect.stringContaining('cannot be charged twice') } });
    expect(await client.call(GAS)).toMatchObject({ ok: true });
    expect(signatureOf(seen[2])).toBe(signatureOf(seen[1]));
  });

  it('signs a new one only after the old one has expired', async () => {
    const answers: Handler[] = [(r) => challenge(r), () => json({}, 500), (r) => challenge(r), () => paid({})];
    const { client, seen, clock } = testClient(WALLET, answers);
    await client.call(GAS);
    clock.ms += 301_000;
    expect(await client.call(GAS)).toMatchObject({ ok: true });
    expect(signatureOf(seen[3])).not.toBe(signatureOf(seen[1]));
  });

  it('stops when the service says the authorization was already used', async () => {
    const { client, seen, clock } = testClient(WALLET, [
      (r) => challenge(r), () => json({}, 500), (r) => challenge(r, { error: 'nonce already used' }), (r) => challenge(r), () => paid({}),
    ]);
    await client.call(GAS);
    expect(await client.call(GAS)).toMatchObject({ ok: false, error: { code: 'payment_outcome_unknown' } });
    expect(await client.call(GAS)).toMatchObject({ ok: false, error: { code: 'payment_outcome_unknown' } });
    expect(seen).toHaveLength(3);
    clock.ms += 601_000;
    expect(await client.call(GAS)).toMatchObject({ ok: true });
  });

  it('shares one payment between identical calls that run at the same time', async () => {
    const { client, seen } = testClient(WALLET, [(request) => challenge(request), () => paid({ ok: 1 })]);
    const results = await Promise.all([client.call(GAS), client.call(GAS), client.call(GAS)]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(seen).toHaveLength(2);
  });

  it('does not start a payment that could not be answered in time', async () => {
    const test = testClient(WALLET, (request) => {
      test.clock.ms += 52_000;
      return challenge(request);
    });
    expect(await test.client.call(GAS)).toMatchObject({ ok: false, error: { code: 'service_slow' } });
    expect(test.seen).toHaveLength(1);
  });
});

describe('unusual headers', () => {
  it('survives garbage in payment headers', () => {
    for (const value of ['%%%', base64([1]), base64({ accepts: 5 }), base64({ accepts: [null] }), '[[[']) {
      expect(parseOffer(new Headers({ 'payment-required': value }), 'not json')).toBeNull();
    }
  });
});
