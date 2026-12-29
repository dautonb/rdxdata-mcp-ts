import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isRdxSubdomain } from '../src/hosts.js';
import { usdcToAtomic } from '../src/money.js';
import { RDX_ENDPOINTS } from '../src/registry/endpoints.js';
import { PACKAGE_NAME, VERSION } from '../src/version.js';
import { fakeNetwork, startSession, testConfig } from './helpers.js';

const SERVICES = [
  'alpha', 'coffee', 'commodity', 'compute', 'deps', 'dex', 'doc-parse', 'domain-trust', 'domains', 'funding', 'gas', 'llm-router',
  'macro-fx', 'predict', 'price-watch', 'pulse', 'reader', 'rwa', 'sandbox', 'security', 'sentiment', 'travel', 'verify',
  'wallet-intel',
];

/** The smallest valid arguments of the tools that need any. */
const REQUIRED_ARGUMENTS: Record<string, Record<string, unknown>> = {
  convert_fiat_currency_pair: { from_currency: 'USD', to_currency: 'VND' },
  score_web3_wallet_intelligence: { address: '0xA0f3bab8f298766610005F2BCcDef6964b40b5e6' },
  extract_clean_web_markdown: { url: 'https://example.com' },
  audit_package_dependency: { ecosystem: 'npm', package: 'zod' },
  evaluate_math_or_quant_expression: { expression: '1+1' },
  calculate_quant_finance_model: { calc_type: 'impermanent_loss', params: { price_ratio: 2 } },
  verify_citation_or_url: { doi: '10.1038/nature14539' },
  check_product_price_and_stock: { url: 'https://example.com/p/1' },
  audit_domain_trust_and_ssl: { domain: 'example.com' },
  parse_remote_pdf_document: { url: 'https://example.com/a.pdf' },
};

describe('static registry', () => {
  it('covers all 24 services', () => {
    const hosts = [...new Set(RDX_ENDPOINTS.map((e) => e.subdomain))].sort();
    expect(hosts).toEqual(SERVICES.map((s) => `${s}.rdxdata.xyz`).sort());
    expect(hosts).toHaveLength(24);
  });

  it('has 26 tools with unique, valid names', () => {
    const names = RDX_ENDPOINTS.map((e) => e.tool);
    expect(new Set(names).size).toBe(26);
    for (const name of names) expect(name).toMatch(/^[a-z][a-z0-9_]{2,63}$/);
  });

  it.each(RDX_ENDPOINTS.map((e) => [e.tool, e] as const))('%s is complete', (_, endpoint) => {
    expect(isRdxSubdomain(endpoint.subdomain)).toBe(true);
    expect(['GET', 'POST']).toContain(endpoint.method);
    expect(usdcToAtomic(endpoint.priceUsdc)).toBeGreaterThan(0n);
    expect(endpoint.description.length).toBeGreaterThan(80);
    expect(endpoint.summary.length).toBeGreaterThan(20);

    const args = endpoint.input.parse(REQUIRED_ARGUMENTS[endpoint.tool] ?? {});
    const request = endpoint.request(args);
    const template = endpoint.paths.find((p) =>
      new RegExp(`^${p.replace(/[.]/g, '\\.').replace(/\{[^}]+\}/g, '[^/]+')}$`).test(request.path),
    );
    expect(template, `${request.path} is not one of the declared paths`).toBeDefined();
    expect(request.body !== undefined).toBe(endpoint.method === 'POST');
  });

  it('has the version of package.json', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect({ name: manifest.name, version: manifest.version }).toEqual({ name: PACKAGE_NAME, version: VERSION });
  });
});

describe('MCP registration', () => {
  it('offers every tool with a schema, a price and honest annotations', async () => {
    const { mcp } = await startSession({ config: testConfig(), fetch: fakeNetwork([]).fetch });
    const { tools } = await mcp.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [...RDX_ENDPOINTS.map((e) => e.tool), 'list_rdx_catalog', 'read_rdx_result'].sort(),
    );
    for (const endpoint of RDX_ENDPOINTS) {
      const tool = tools.find((t) => t.name === endpoint.tool);
      expect(tool?.description).toContain(`Cost: $${endpoint.priceUsdc} USDC per call`);
      expect(tool?.inputSchema.type).toBe('object');
      expect(tool?.inputSchema.additionalProperties).toBe(false);
      expect(tool?.annotations?.readOnlyHint).toBe(false); // it spends money
      for (const [name, property] of Object.entries(tool?.inputSchema.properties ?? {})) {
        expect((property as { description?: string }).description, `${endpoint.tool}.${name}`).toBeTruthy();
      }
    }
  });

  it('lists the catalog for free and without a request', async () => {
    const network = fakeNetwork([]);
    const { call } = await startSession({ config: testConfig(), fetch: network.fetch });
    const all = await call('list_rdx_catalog');
    expect(all.body.tools).toHaveLength(26);
    expect(all.body.payment).toEqual({ ready: false, methods: [], max_usdc_per_call: '0.25' });
    const some = await call('list_rdx_catalog', { category: 'commodities' });
    expect(some.body.tools.map((t: { tool: string }) => t.tool)).toEqual([
      'get_global_coffee_commodities', 'get_commodity_prices_and_spreads', 'get_travel_flash_deals',
    ]);
    expect(network.seen).toHaveLength(0);
  });
});
