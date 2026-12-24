import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RDX_ENDPOINTS } from '../src/registry/endpoints.js';
import { CatalogSync, CATALOG_URL, discoverEndpoints, parseCatalog, type RemoteService } from '../src/registry/sync.js';
import { fakeNetwork, hang, json, startSession, testConfig, type Handler } from './helpers.js';

const newService = (overrides: Record<string, unknown> = {}) => ({
  slug: 'macro-commodities-energy',
  subdomain: 'commodity.rdxdata.xyz',
  name: 'Macro Commodities & Energy',
  description: 'Crude oil, natural gas and power spreads.',
  status: 'live',
  price_per_call: '0.02',
  mcp_tools: ['get_energy_commodity_spreads'],
  endpoints: [
    {
      method: 'GET',
      path: '/v1/commodity/{market}',
      summary: 'Spreads of one energy market.',
      params: [
        { name: 'market', in: 'path', example: 'crude', description: 'Market slug.' },
        { name: 'days', in: 'query', example: 30, description: 'Days of history.' },
      ],
    },
  ],
  ...overrides,
});
/** The site's document: a known service, a service that is not live yet, and what the test adds. */
const document = (...services: unknown[]) => ({
  network: 'rdxdata.xyz',
  services: [
    {
      slug: 'gas', subdomain: 'gas.rdxdata.xyz', name: 'Gas', status: 'live', price_per_call: '0.01', mcp_tools: ['get_cross_chain_gas_and_mev_oracle'],
      endpoints: [
        { method: 'GET', path: '/v1/gas/oracle', summary: 'All', params: [] },
        { method: 'GET', path: '/v1/gas/chain/{chain_name}', summary: 'One', params: [{ name: 'chain_name', in: 'path', example: 'base', description: 'Chain' }] },
      ],
    },
    { slug: 'soon', subdomain: 'soon.rdxdata.xyz', name: 'Soon', status: 'coming_soon', price_per_call: null, mcp_tools: [], endpoints: [] },
    ...services,
  ],
});
const services = (...extra: unknown[]): RemoteService[] => parseCatalog(document(...extra)) ?? [];
const tempDir = () => mkdtempSync(path.join(os.tmpdir(), 'rdx-sync-'));
const DAY = 24 * 60 * 60_000;

function catalog(handler: Handler | Handler[], cacheDir = tempDir(), timeoutMs = 500) {
  const network = fakeNetwork(handler);
  const clock = { ms: 1_790_000_000_000 };
  return { sync: new CatalogSync({ cacheDir, fetch: network.fetch, now: () => clock.ms, timeoutMs }), seen: network.seen, clock, cacheDir };
}

describe('discovery', () => {
  it('finds nothing new in what the package already knows', () => {
    expect(discoverEndpoints(services())).toEqual([]);
  });

  it('turns a new endpoint into a tool with inputs, price and request', () => {
    const [tool, ...others] = discoverEndpoints(services(newService()));
    expect(others).toEqual([]);
    expect(tool).toMatchObject({
      tool: 'get_energy_commodity_spreads', subdomain: 'commodity.rdxdata.xyz', method: 'GET', priceUsdc: '0.02', category: 'new',
    });
    expect(tool?.description).toContain('Crude oil, natural gas and power spreads.');
    expect(tool?.input.safeParse({}).success).toBe(false); // the path parameter is required
    expect(tool?.input.safeParse({ market: 'crude', dayz: 3 }).success).toBe(false);
    expect(tool?.request(tool.input.parse({ market: '../a b', days: 7 }))).toEqual({
      path: '/v1/commodity/..%2Fa%20b',
      query: { days: 7 },
    });
  });

  it('also finds a new endpoint of a known service', () => {
    const extended = document();
    (extended.services[0] as { endpoints: unknown[] }).endpoints.push({ method: 'POST', path: '/v1/gas/estimate', summary: 'Estimate', params: [{ name: 'tx', in: 'body', example: {}, description: 'Transaction' }] });
    const [tool] = discoverEndpoints(parseCatalog(extended) ?? []);
    expect(tool?.tool).toBe('rdx_gas_gas_estimate');
    expect(tool?.request({ tx: { to: '0x1' } })).toEqual({ path: '/v1/gas/estimate', query: {}, body: { tx: { to: '0x1' } } });
  });

  it('ignores services that are not live or have no price', () => {
    expect(discoverEndpoints(services(newService({ status: 'coming_soon' })))).toEqual([]);
    expect(discoverEndpoints(services(newService({ price_per_call: null })))).toEqual([]);
  });

  it.each([
    ['a foreign host', { subdomain: 'evil.com' }],
    ['a look-alike host', { subdomain: 'x.rdxdata.xyz.evil.com' }],
    ['a path outside /v1', { endpoints: [{ method: 'GET', path: '/admin', summary: '', params: [] }] }],
    ['a path that climbs up', { endpoints: [{ method: 'GET', path: '/v1/../admin', summary: '', params: [] }] }],
    ['another method', { endpoints: [{ method: 'DELETE', path: '/v1/x', summary: '', params: [] }] }],
    ['a placeholder without a parameter', { endpoints: [{ method: 'GET', path: '/v1/{x}', summary: '', params: [] }] }],
    ['a strange parameter name', { endpoints: [{ method: 'GET', path: '/v1/x', summary: '', params: [{ name: '__proto__', in: 'query' }] }] }],
  ])('does not make a tool for %s', (_, overrides) => {
    expect(discoverEndpoints(services(newService(overrides)))).toEqual([]);
  });

  it('cannot replace a built-in tool or carry hidden or endless text', () => {
    const [tool] = discoverEndpoints(
      services(newService({ mcp_tools: ['get_crypto_market_pulse'], description: `A\u200b\u202e\nB${'x'.repeat(5000)}` })),
    );
    expect(RDX_ENDPOINTS.some((e) => e.tool === tool?.tool)).toBe(false);
    expect(tool?.description).not.toMatch(/[\u200b\u202e\n]/);
    expect(tool?.description.length).toBeLessThan(750);
  });

  it('refuses a document it does not understand', () => {
    for (const bad of [null, [], {}, { services: 'x' }, { services: [] }, { services: [{ slug: 1 }] }, '<html>']) {
      expect(parseCatalog(bad)).toBeNull();
    }
  });
});

describe('cache and fallback', () => {
  it('asks the site once and then uses the cache for 24 hours', async () => {
    const { sync, seen, clock } = catalog(() => json(document(newService())));
    expect((await sync.resolve()).source).toBe('network');
    expect(seen[0]?.url.href).toBe(CATALOG_URL);
    clock.ms += DAY - 1;
    const cached = await sync.resolve();
    expect(cached.source).toBe('cache');
    expect(discoverEndpoints(cached.services)).toHaveLength(1);
    expect(seen).toHaveLength(1);
    clock.ms += 1;
    expect((await sync.resolve()).source).toBe('network');
    expect(seen).toHaveLength(2);
  });

  it('falls back to the static registry when the site is slow', async () => {
    const { sync, cacheDir } = catalog(hang, tempDir(), 50);
    const started = Date.now();
    expect(await sync.resolve()).toEqual({ source: 'static', fetchedAt: null, services: [] });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(readdirSync(cacheDir)).toEqual([]);
  });

  const failures: [string, Handler][] = [
    ['offline', () => { throw new TypeError('fetch failed'); }],
    ['HTTP 500', () => json({}, 500)],
    ['an HTML page', () => new Response('<html>')],
    ['an empty list', () => json({ services: [] })],
  ];
  it.each(failures)('falls back to the static registry on %s', async (_, handler) => {
    expect((await catalog(handler).sync.resolve()).source).toBe('static');
  });

  it('prefers an old cache to the static registry', async () => {
    const { sync, clock } = catalog([() => json(document(newService())), () => json({}, 503)]);
    await sync.resolve();
    clock.ms += 3 * DAY;
    const snapshot = await sync.resolve();
    expect(snapshot.source).toBe('stale_cache');
    expect(discoverEndpoints(snapshot.services)).toHaveLength(1);
  });

  it('ignores a damaged cache file', async () => {
    const cacheDir = tempDir();
    writeFileSync(path.join(cacheDir, 'catalog.json'), '{"fetched_at": 1, "document"');
    expect((await catalog(() => json(document()), cacheDir).sync.resolve()).source).toBe('network');
  });

  it('works without a writable cache folder', async () => {
    const file = path.join(tempDir(), 'file');
    writeFileSync(file, '');
    expect((await catalog(() => json(document()), file).sync.resolve()).source).toBe('network');
  });
});

describe('server with sync', () => {
  const withSync = (cacheDir = tempDir()) => testConfig({ RDX_SYNC: '1', RDX_CACHE_DIR: cacheDir, RDX_API_KEY: 'k' });
  const site = (doc: unknown): Handler => ({ url }) => (url.href === CATALOG_URL ? json(doc) : json({ called: url.pathname }));

  it('starts at once with the 25 built-in tools while the site hangs', async () => {
    const started = Date.now();
    const session = await startSession({ config: withSync(), fetch: fakeNetwork(hang).fetch });
    expect((await session.mcp.listTools()).tools).toHaveLength(27);
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it('adds a new endpoint while running and tells the client', async () => {
    const session = await startSession({ config: withSync(), fetch: fakeNetwork(site(document(newService()))).fetch });
    await session.synced;
    const { tools } = await session.mcp.listTools();
    expect(tools).toHaveLength(28);
    expect(session.changes()).toBeGreaterThan(0);
    expect(tools.find((t) => t.name === 'get_energy_commodity_spreads')?.description).toContain('Cost: $0.02 USDC per call.');
    const result = await session.call('get_energy_commodity_spreads', { market: 'crude' });
    expect(result.body.data).toEqual({ called: '/v1/commodity/crude' });
    const list = await session.call('list_rdx_catalog', { category: 'new' });
    expect(list.body).toMatchObject({ catalog_source: 'network', coming_soon: ['Soon'], tools: [{ tool: 'get_energy_commodity_spreads', usdc: '0.02' }] });
  });

  it('has the new tool from the first moment at the next start, without a request', async () => {
    const cacheDir = tempDir();
    const first = await startSession({ config: withSync(cacheDir), fetch: fakeNetwork(site(document(newService()))).fetch });
    await first.synced;
    const offline = fakeNetwork([]);
    const second = await startSession({ config: withSync(cacheDir), fetch: offline.fetch });
    expect((await second.mcp.listTools()).tools).toHaveLength(28);
    expect(offline.seen).toHaveLength(0);
  });

  it('shows a changed price of a built-in tool', async () => {
    const doc = document();
    (doc.services[0] as { price_per_call: string }).price_per_call = '0.015';
    const session = await startSession({ config: withSync(), fetch: fakeNetwork(site(doc)).fetch });
    await session.synced;
    const tool = (await session.mcp.listTools()).tools.find((t) => t.name === 'get_cross_chain_gas_and_mev_oracle');
    expect(tool?.description).toContain('Cost: $0.015 USDC per call.');
  });

  it('removes a tool that disappeared from the site', async () => {
    const clock = { ms: Date.now() };
    let doc: unknown = document(newService());
    const session = await startSession({
      config: withSync(),
      now: () => clock.ms,
      fetch: fakeNetwork((request) => site(doc)(request, 0)).fetch,
    });
    await session.synced;
    doc = document();
    clock.ms += DAY + 1;
    await session.call('list_rdx_catalog');
    expect((await session.mcp.listTools()).tools).toHaveLength(27);
  });

  it('makes no request at all with RDX_SYNC=0', async () => {
    const network = fakeNetwork([]);
    const session = await startSession({ config: testConfig(), fetch: network.fetch });
    await session.synced;
    await session.call('list_rdx_catalog');
    expect(network.seen).toHaveLength(0);
  });
});
