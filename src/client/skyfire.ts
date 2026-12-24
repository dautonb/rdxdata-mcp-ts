/**
 * Skyfire KYAPay: exchanges the Buyer agent's API key for a one-time token that is good for one seller and one amount.
 * The API key goes to api.skyfire.xyz only; the RDX service only sees the token, in the `kyapay-token` header.
 */
import type { SkyfireTokenType } from '../config.js';
import { atomicToUsdc } from '../money.js';
import { RdxError } from './errors.js';
import { parseJson } from './x402.js';

export const SKYFIRE_TOKENS_URL = 'https://api.skyfire.xyz/api/v1/tokens';
export const SKYFIRE_TOKEN_HEADER = 'kyapay-token';
const TOKEN_LIFETIME_SECONDS = 300;

export interface MintRequest {
  apiKey: string;
  type: SkyfireTokenType;
  sellerHost: string;
  amount: bigint;
  nowSeconds: number;
  timeoutMs: number;
}

export async function mintSkyfireToken(fetchFn: typeof fetch, request: MintRequest): Promise<string> {
  const body: Record<string, unknown> = {
    type: request.type,
    buyerTag: 'rdxdata-mcp-server',
    expiresAt: request.nowSeconds + TOKEN_LIFETIME_SECONDS,
    sellerDomainOrUrl: request.sellerHost,
  };
  if (request.type !== 'kya') body.tokenAmount = atomicToUsdc(request.amount);

  let status: number;
  let text: string;
  try {
    const response = await fetchFn(SKYFIRE_TOKENS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'skyfire-api-key': request.apiKey },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(request.timeoutMs),
    });
    status = response.status;
    text = await response.text();
  } catch {
    throw new RdxError('skyfire_unreachable', 'Skyfire did not answer, so no token was created. Nothing was paid.');
  }

  const data = parseJson(text) as Record<string, unknown> | null | undefined;
  const token = data?.token;
  if (status < 200 || status >= 300 || typeof token !== 'string' || !token) {
    const reason = typeof data?.message === 'string' ? data.message : text;
    throw new RdxError(
      'skyfire_token_refused',
      `Skyfire did not create a ${request.type} token (HTTP ${status}). Nothing was paid. ` +
        'Check SKYFIRE_API_KEY and the balance of the Buyer agent.',
      { status, detail: reason.slice(0, 300) },
    );
  }
  return token;
}
