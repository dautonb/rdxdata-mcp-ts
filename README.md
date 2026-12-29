# @rdxdata/mcp-server

MCP server for the [RDX Data Network](https://rdxdata.xyz): 24 pay-per-call data APIs that an AI agent can use as tools, from funding-rate arbitrage and rug-pull checks to clean web pages, PDF text and citation checks. Works with Claude Desktop, Cursor, Windsurf, Cline and every other client that starts MCP servers over stdio.

```bash
npx -y @rdxdata/mcp-server
```

- **No subscription.** A call costs between $0.001 and $0.05 in USDC and is paid when it is made.
- **Three ways to pay.** Your own wallet through [x402](https://www.x402.org), a [Skyfire](https://skyfire.xyz) Buyer agent, or a prepaid RDX key.
- **Checked before it is paid.** Arguments are validated locally with Zod; a wrong one never costs anything.
- **Never paid twice.** After a timeout the same signed payment is sent again, and it can be settled only once.
- **Stays up to date.** New endpoints on rdxdata.xyz appear as tools without a new version of this package.

Needs Node.js 18 or newer. The package has no runtime dependencies to install.

## Set up your client

Use **one** of the three `env` entries described under [Payment](#payment). Without any of them the server starts and lists its tools, and each paid tool answers with its price and setup instructions.

### Claude Desktop

Settings → Developer → Edit Config opens `claude_desktop_config.json`:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "rdxdata": {
      "command": "npx",
      "args": ["-y", "@rdxdata/mcp-server"],
      "env": {
        "X402_PRIVATE_KEY": "0xYOUR_AGENT_WALLET_PRIVATE_KEY",
        "RDX_MAX_PAYMENT_USDC": "0.25"
      }
    }
  }
}
```

Restart Claude Desktop afterwards. If the server does not start on Windows (`spawn npx ENOENT`), start it through `cmd`:

```json
{
  "mcpServers": {
    "rdxdata": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "@rdxdata/mcp-server"],
      "env": {
        "X402_PRIVATE_KEY": "0xYOUR_AGENT_WALLET_PRIVATE_KEY"
      }
    }
  }
}
```

### Cursor

`~/.cursor/mcp.json` for all projects, or `.cursor/mcp.json` in one project. Do not commit a file that holds a key; Cursor can read it from an environment variable instead:

```json
{
  "mcpServers": {
    "rdxdata": {
      "command": "npx",
      "args": ["-y", "@rdxdata/mcp-server"],
      "env": {
        "X402_PRIVATE_KEY": "${env:X402_PRIVATE_KEY}"
      }
    }
  }
}
```

### Windsurf

Open the MCP menu of Cascade and choose **Open MCP config file** (`mcp_config.json`; in many versions `~/.codeium/windsurf/mcp_config.json`). Press refresh after saving.

```json
{
  "mcpServers": {
    "rdxdata": {
      "command": "npx",
      "args": ["-y", "@rdxdata/mcp-server"],
      "env": {
        "SKYFIRE_API_KEY": "YOUR_SKYFIRE_BUYER_AGENT_KEY"
      }
    }
  }
}
```

### Cline and other clients

The same block works in every client that takes an `mcpServers` object, including the MCP settings file of Cline.

## Payment

| Variable | What it is | How a call is paid |
| --- | --- | --- |
| `X402_PRIVATE_KEY` | Private key of a wallet with USDC on **Base**. No ETH is needed. | The service answers `402 Payment Required`, the server signs the exact amount locally and sends the request again. |
| `SKYFIRE_API_KEY` | API key of a funded Skyfire Buyer agent. | Exchanged at Skyfire for a one-time token that is valid for one service and one price. |
| `RDX_API_KEY` | Prepaid key (`rdx_live_...`) from [rdxdata.xyz](https://rdxdata.xyz). | Sent as `X-API-Key`; the price is taken from the credit. |

If several are set, the order is: RDX key, wallet, Skyfire. The next one is used only when the one before could not pay and nothing was charged.

**Use a new wallet that belongs only to the agent, with a few dollars in it. Never use your main wallet.** The key stays on your machine: it is used to sign and is never sent or logged.

What the server refuses to pay:

- anything above `RDX_MAX_PAYMENT_USDC` per call (default 0.25; there is no total budget, so the balance of the wallet is your real limit);
- anything other than USDC on Base;
- any host other than `https://*.rdxdata.xyz`, and any offer made out for another address than the one called.

## Tools

26 paid tools cover the 24 services, and two tools are free: `list_rdx_catalog` (all tools with prices, and whether payment is set up) and `read_rdx_result` (the rest of an answer that was too long for one message).

### Market & trading alpha

| Tool | What it returns | USDC per call | Service |
| --- | --- | --- | --- |
| `get_crypto_market_pulse` | BTC, ETH, SOL and top-20 prices, Fear & Greed, dominance, movers and trending coins. | 0.001 | pulse |
| `get_global_fx_and_macro_rates` | Fiat exchange rates (ECB and central banks) with World Bank inflation and GDP growth. | 0.005 | macro-fx |
| `convert_fiat_currency_pair` | Exact cross-rate conversion between two fiat currencies. | 0.005 | macro-fx |
| `get_social_sentiment_velocity` | Which crypto, AI and developer narratives are accelerating, with market mood. | 0.03 | sentiment |
| `get_web3_grants_and_airdrop_alpha` | Airdrop candidates, bug bounties, developer bounties, hackathons and ecosystem grants. | 0.03 | alpha |
| `get_prediction_market_arbitrage` | Matched Polymarket and Kalshi events with price spreads and edge after fees. | 0.05 | predict |
| `get_rwa_premium_analytics` | Premium or discount to NAV, liquidity, de-peg risk and safety score of RWA tokens. | 0.05 | rwa |
| `get_dex_stablecoin_arbitrage` | USDC/USDT peg health and cross-chain swap routes on Base, Arbitrum and Solana. | 0.05 | dex |
| `get_funding_rate_arbitrage` | Ranked funding-rate spreads for ~120 coins on 7 perpetual futures venues. | 0.05 | funding |
| `get_expired_domains_alpha` | Scored expired and pending-delete domain names worth registering. | 0.02 | domains |

### Web3 security & infrastructure

| Tool | What it returns | USDC per call | Service |
| --- | --- | --- | --- |
| `score_web3_wallet_intelligence` | Trust score, persona, Sybil risk and on-chain activity of an EVM wallet. | 0.01 | wallet-intel |
| `get_cross_chain_gas_and_mev_oracle` | Gas price, congestion, transfer cost and MEV risk for 26 blockchains. | 0.01 | gas |
| `audit_smart_contract_security` | Honeypot, rug-pull and contract risk audit of any token on 20 chains. | 0.02 | security |
| `get_depin_gpu_compute_prices` | H100, A100, RTX 4090 and other GPU rental prices across decentralized compute networks. | 0.02 | compute |

### AI & web utilities

| Tool | What it returns | USDC per call | Service |
| --- | --- | --- | --- |
| `extract_clean_web_markdown` | Any public web page as clean Markdown with title, author, dates and links. | 0.005 | reader |
| `audit_package_dependency` | Known CVEs and the latest version of a PyPI, npm, crates.io or Go package. | 0.005 | deps |
| `evaluate_math_or_quant_expression` | Exact symbolic and numeric math: algebra, calculus, matrices, any precision. | 0.002 | sandbox |
| `calculate_quant_finance_model` | 15 calculators: Kelly, Black-Scholes, VaR, impermanent loss, liquidation price and more. | 0.002 | sandbox |
| `verify_citation_or_url` | Checks that a citation, DOI or URL is real, against Crossref, Semantic Scholar and Wikipedia. | 0.01 | verify |
| `check_product_price_and_stock` | Current price, currency, stock status and price history of a product page. | 0.01 | price-watch |
| `get_llm_cost_routing_recommendations` | Best-value LLM by task, with live token prices and context lengths. | 0.01 | llm-router |
| `audit_domain_trust_and_ssl` | Domain age, TLS certificate, SPF/DMARC and phishing status with a trust score. | 0.005 | domain-trust |
| `parse_remote_pdf_document` | Text and metadata of any public PDF, up to 100 pages. | 0.01 | doc-parse |

### Commodities & travel

| Tool | What it returns | USDC per call | Service |
| --- | --- | --- | --- |
| `get_global_coffee_commodities` | Arabica and Robusta futures, soft commodities and Vietnam farm-gate prices. | 0.01 | coffee |
| `get_commodity_prices_and_spreads` | WTI, Brent, natural gas, gold, silver and copper prices, spreads, US inventories and fund positioning. | 0.01 | commodity |
| `get_travel_flash_deals` | Flight error fares, flash sales and hotel discounts with source links. | 0.05 | travel |

## Answers

```json
{"data": {"verdict": "SAFE", "risk_score": 0.08}, "paid": {"via": "x402", "usdc": "0.02", "tx": "0x..."}}
```

Null fields and network-wide boilerplate are dropped to save context. An answer longer than `RDX_MAX_RESULT_CHARS` is cut, and the agent reads the rest for free with `read_rdx_result`. Problems look like this, with `isError` set:

```json
{"error": {"code": "payment_required", "message": "This call costs 0.02 USDC and no usable payment method is set up. ..."}}
```

| `code` | Meaning |
| --- | --- |
| `payment_required` | No payment method is set up; `how_to_pay` explains the options. |
| `payment_refused` | The service refused the payment, usually because the wallet holds too little USDC. |
| `amount_exceeds_cap` | The price is above `RDX_MAX_PAYMENT_USDC`. |
| `payment_outcome_unknown` | An earlier identical call was probably charged. The server signs nothing new for this call for 10 minutes. |
| `api_key_no_credit`, `api_key_refused` | The RDX key is empty or not valid. |
| `timeout`, `network_error`, `http_error` | The service did not answer, or answered with an error; the message says whether something may have been charged. |

## Settings

| Variable | Default | Purpose |
| --- | --- | --- |
| `RDX_MAX_PAYMENT_USDC` | `0.25` | Highest price of a single call. |
| `RDX_TIMEOUT_MS` | `15000` | Time limit of a request without a payment. |
| `RDX_PAID_TIMEOUT_MS` | `55000` | Time limit once a payment is attached. Giving up early could cost money without an answer. |
| `RDX_MAX_RESULT_CHARS` | `50000` | Longest answer in one message. |
| `RDX_SKYFIRE_TOKEN_TYPE` | `kya-pay` | `kya`, `pay` or `kya-pay`. |
| `RDX_SYNC` | `1` | `0` turns the look-up of new endpoints off. |
| `RDX_CACHE_DIR` | user cache folder | Where the catalog is kept. |

A 502, 503 or 504 is retried at most twice with growing pauses. With an RDX key, a call that the hosting platform cut off is not retried, because every attempt may take credit.

## How new endpoints appear

At start the server reads `https://rdxdata.xyz/v1/services` in the background, at most once every 24 hours, and keeps a copy in the cache folder. If the site is slow or offline it uses the last copy, and otherwise the list built into the package. Start-up never waits for the network. New endpoints are announced with `tools/list_changed`; clients that ignore this message show them at their next start. The catalog can add tools and update prices, but only for `*.rdxdata.xyz`, and it cannot change what a built-in tool does or raise your payment limit.

## Use it as a library

```js
import { RdxClient, loadConfig } from '@rdxdata/mcp-server'; // or: const { RdxClient, loadConfig } = require('@rdxdata/mcp-server')

const client = new RdxClient({ config: loadConfig() });
const result = await client.call({ host: 'gas.rdxdata.xyz', path: '/v1/gas/oracle', method: 'GET', priceUsdc: '0.01' });
if (result.ok) console.log(result.data, result.payment);
else console.error(result.error.code, result.error.message);
```

## Development

Needs Node.js 22.12 or newer (Vitest); the built package runs on 18 and newer.

```bash
npm ci
npm run typecheck
npm test            # no network, no real payment
npm run build
npm run smoke       # starts dist/cli.js and speaks MCP to it
```

To try a local build in a client, use `"command": "node"` and `"args": ["/absolute/path/to/rdxdata-mcp-ts/dist/cli.js"]`.

```
src/registry/endpoints.ts   the 26 tools: name, description, host, method, price, Zod schema
src/registry/sync.ts        catalog of rdxdata.xyz, 24 h cache, fallback
src/client/rdx_client.ts    authentication, payment, time limits, retries
src/client/x402.ts          reading 402 answers, checking offers, building the payment header
src/client/eip3009.ts       signing USDC transfers offline
src/client/skyfire.ts       one-time Skyfire tokens
src/server.ts, src/cli.ts   the MCP server and the program behind npx
```

The Python version of this server is [`rdx-data-mcp`](https://pypi.org/project/rdx-data-mcp/); the tools have the same names.

Market data is informational and not financial advice. MIT licensed; licences of the bundled projects are in `dist/THIRD_PARTY_LICENSES.txt`.
