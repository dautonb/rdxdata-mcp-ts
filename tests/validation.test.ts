import { describe, expect, it } from 'vitest';
import { RDX_ENDPOINTS } from '../src/registry/endpoints.js';
import { fakeNetwork, startSession, testConfig } from './helpers.js';

const endpoint = (tool: string) => {
  const found = RDX_ENDPOINTS.find((e) => e.tool === tool);
  if (!found) throw new Error(`no tool ${tool}`);
  return found;
};
const request = (tool: string, args: unknown) => {
  const e = endpoint(tool);
  return e.request(e.input.parse(args));
};

const INVALID: [string, Record<string, unknown>, RegExp][] = [
  ['score_web3_wallet_intelligence', {}, /address/],
  ['score_web3_wallet_intelligence', { address: '0x123' }, /EVM address/],
  ['score_web3_wallet_intelligence', { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' }, /EVM address/],
  ['audit_smart_contract_security', { contract_address: 'not-an-address' }, /contract address/],
  ['audit_smart_contract_security', { chain: 'base,mars' }, /unknown value/],
  ['extract_clean_web_markdown', { url: 'example.com' }, /http/],
  ['extract_clean_web_markdown', { url: 'file:///etc/passwd' }, /http/],
  ['extract_clean_web_markdown', { url: 'https://example.com', max_chars: 10 }, /max_chars/],
  ['parse_remote_pdf_document', { url: 'https://example.com/a.pdf', max_pages: 101 }, /max_pages/],
  ['get_funding_rate_arbitrage', { limit: 51 }, /limit/],
  ['get_funding_rate_arbitrage', { venues: 'binance' }, /at least 2/],
  ['get_funding_rate_arbitrage', { venues: 'binance,ftx' }, /ftx/],
  ['get_funding_rate_arbitrage', { coins: 'BTC;DROP' }, /tickers/],
  ['get_cross_chain_gas_and_mev_oracle', { chain: 'dogechain' }, /chain/],
  ['get_travel_flash_deals', { region: 'mars' }, /region/],
  ['convert_fiat_currency_pair', { from_currency: 'US', to_currency: 'VND' }, /3-letter/],
  ['convert_fiat_currency_pair', { from_currency: 'USD', to_currency: 'VND', amount: 0 }, /amount/],
  ['audit_package_dependency', { ecosystem: 'Maven', package: 'junit' }, /ecosystem/],
  ['audit_package_dependency', { ecosystem: 'npm', package: '../../etc' }, /package name/],
  ['verify_citation_or_url', {}, /at least one of url, query or doi/],
  ['verify_citation_or_url', { doi: 'nature14539' }, /10\.1038/],
  ['evaluate_math_or_quant_expression', { expression: '' }, /expression/],
  ['calculate_quant_finance_model', { calc_type: 'kelly_criterion', params: {} }, /inputs of the calculator/],
  ['calculate_quant_finance_model', { calc_type: 'astrology', params: { x: 1 } }, /calc_type/],
  ['audit_domain_trust_and_ssl', { domain: 'localhost' }, /hostname/],
  ['audit_domain_trust_and_ssl', { domain: '10.0.0.1' }, /hostname/],
  // A wrong argument name must not be dropped silently: the call would be paid for and answer something else.
  ['get_dex_stablecoin_arbitrage', { chain_name: 'base' }, /chain_name/],
  ['get_crypto_market_pulse', { coin: 'BTC' }, /coin/],
];

describe('input validation', () => {
  it('refuses invalid input before anything is sent or paid', async () => {
    const network = fakeNetwork([]);
    const { call } = await startSession({ config: testConfig({ X402_PRIVATE_KEY: '11'.repeat(32) }), fetch: network.fetch });
    for (const [tool, args, message] of INVALID) {
      const result = await call(tool, args);
      expect(result.isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
      expect(result.texts[0], `${tool} ${JSON.stringify(args)}`).toMatch(message);
    }
    expect(network.seen).toHaveLength(0);
  });

  it('normalizes what it accepts', () => {
    expect(request('audit_domain_trust_and_ssl', { domain: 'https://Www.Example.com:443/x?y' }).query).toEqual({ domain: 'www.example.com' });
    expect(request('audit_domain_trust_and_ssl', { domain: 'bücher.de' }).query).toEqual({ domain: 'xn--bcher-kva.de' });
    expect(request('convert_fiat_currency_pair', { from_currency: 'usd', to_currency: ' vnd ' }).query).toEqual({
      from_currency: 'USD',
      to_currency: 'VND',
      amount: 1,
    });
    expect(request('get_funding_rate_arbitrage', { coins: 'btc, eth,BTC', venues: 'Binance, OKX' }).query).toEqual({
      coins: 'BTC,ETH',
      venues: 'binance,okx',
    });
  });

  it('chooses the path that fits the arguments', () => {
    expect(request('get_web3_grants_and_airdrop_alpha', { opportunity_type: 'bug-bounty', limit: 5 })).toEqual({
      path: '/v1/alpha/type/bug-bounty',
      query: { limit: 5 },
    });
    expect(request('get_rwa_premium_analytics', { token_id: 'paxos-paxg' }).path).toBe('/v1/rwa/tokens/paxos-paxg');
    expect(request('get_rwa_premium_analytics', { venue_detail: true }).path).toBe('/v1/rwa/tokens');
    expect(request('get_global_coffee_commodities', { region: 'vietnam' }).path).toBe('/v1/coffee/vietnam');
    expect(request('get_commodity_prices_and_spreads', { symbols: ' wti,Brent' })).toMatchObject({
      path: '/v1/commodity/prices',
      query: { symbols: 'WTI,BRENT' },
    });
    expect(request('audit_smart_contract_security', { verdict: 'honeypot', limit: 3 }).query).toMatchObject({ verdict: 'HONEYPOT', limit: 3 });
    expect(request('calculate_quant_finance_model', { calc_type: 'impermanent_loss', params: { price_ratio: 2 } }).body).toEqual({
      calc_type: 'impermanent_loss',
      params: { price_ratio: 2 },
    });
  });
});
