import type { z } from 'zod';
import type { RdxRequest } from '../client/rdx_client.js';

export const CATEGORIES = {
  trading: 'Market & trading alpha',
  onchain: 'Web3 security & infrastructure',
  utilities: 'AI & web utilities',
  commodities: 'Commodities & travel',
} as const;

export type Category = keyof typeof CATEGORIES;

/** One MCP tool and the endpoint behind it. */
export interface RdxEndpoint {
  /** MCP tool name, the same as in the Python server (rdx-data-mcp). */
  tool: string;
  title: string;
  category: Category | 'new';
  /** Host that serves the endpoint, e.g. `funding.rdxdata.xyz`. */
  subdomain: string;
  method: 'GET' | 'POST';
  /** Every path the tool can call; the first one is the default. */
  paths: readonly [string, ...string[]];
  /** Price per call in USDC, e.g. `0.05`. */
  priceUsdc: string;
  /** One line for the catalog. */
  summary: string;
  /** Text the model reads when it chooses a tool. The price is added by the server. */
  description: string;
  /** Validates the arguments before anything is sent or paid. Unknown arguments are refused. */
  input: z.ZodObject;
  /** Free with a Skyfire `kya` token. */
  freeWithKya?: boolean;
  /** Turns validated arguments into the path, query and body of the request. */
  request: (args: Record<string, unknown>) => Pick<RdxRequest, 'path' | 'query' | 'body'>;
}
