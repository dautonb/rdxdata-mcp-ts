/**
 * x402 "exact" payments in USDC on Base: reading a 402 answer, refusing unsafe offers, building the payment header.
 */
import { randomBytes } from 'node:crypto';
import { atomicToUsdc, usdcToAtomic } from '../money.js';
import { isRdxUrl } from '../hosts.js';
import {
  BASE_USDC_ADDRESS,
  isAddress,
  parsePrivateKey,
  signAuthorization,
  toChecksumAddress,
  type Authorization,
} from './eip3009.js';
import { RdxError } from './errors.js';

type Json = Record<string, unknown>;

const BASE_NETWORKS = new Set(['base', 'base-mainnet', 'eip155:8453', '8453']);
const CLOCK_SKEW_SECONDS = 600;
const DEFAULT_VALIDITY_SECONDS = 300;
const MIN_VALIDITY_SECONDS = 30;
const MAX_VALIDITY_SECONDS = 900;

export interface Offer {
  version: number;
  scheme: string;
  network: string;
  asset: string;
  /** Integer atomic USDC. */
  amount: bigint;
  payTo: string;
  validitySeconds: number;
  /** The chosen entry of `accepts`, echoed back to the seller. */
  requirement: Json;
  /** The whole 402 document. */
  document: Json;
}

export interface SignedPayment {
  headerName: string;
  headerValue: string;
  payer: string;
  payTo: string;
  amount: bigint;
  /** Unix seconds after which the authorization can no longer be settled. */
  validBefore: number;
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON, or Base64 (standard or URL-safe) of JSON. */
export function decodeJsonHeader(value: string | null): unknown {
  const text = value?.trim();
  if (!text) return undefined;
  for (const candidate of [text, Buffer.from(text, 'base64').toString('utf8')]) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next form
    }
  }
  return undefined;
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isBase(network: unknown): boolean {
  return BASE_NETWORKS.has(String(network ?? '').trim().toLowerCase());
}

function isUsdc(asset: unknown): boolean {
  const text = String(asset ?? '').trim().toLowerCase();
  return text === 'usdc' || text === BASE_USDC_ADDRESS.toLowerCase();
}

/** x402 amounts are integer atomic units: "0.01", "1e4" or "+5" are refused, not guessed. */
function parseAmount(entry: Json): bigint | null {
  if (entry.amount_usdc !== undefined && entry.amount === undefined) return usdcToAtomic(String(entry.amount_usdc));
  const text = String(entry.amount ?? entry.maxAmountRequired ?? '').trim();
  return /^\d{1,30}$/.test(text) ? BigInt(text) : null;
}

function toOffer(entry: Json, document: Json): Offer | null {
  const amount = parseAmount(entry);
  const payTo = entry.payTo ?? entry.pay_to;
  if (amount === null || !isAddress(payTo)) return null;
  const version = Number(document.x402Version ?? (entry.maxAmountRequired !== undefined ? 1 : 2));
  const validity = Math.trunc(Number(entry.maxTimeoutSeconds ?? DEFAULT_VALIDITY_SECONDS));
  return {
    version: Number.isInteger(version) ? version : 2,
    scheme: String(entry.scheme ?? 'exact').trim().toLowerCase(),
    network: String(entry.network ?? 'base'),
    asset: String(entry.asset ?? 'USDC'),
    amount,
    payTo,
    validitySeconds: Number.isFinite(validity)
      ? Math.min(Math.max(validity, MIN_VALIDITY_SECONDS), MAX_VALIDITY_SECONDS)
      : DEFAULT_VALIDITY_SECONDS,
    requirement: entry,
    document,
  };
}

/** Reads the offers of a 402 answer: the `PAYMENT-REQUIRED` header first, then the JSON body. */
export function parseOffer(headers: Headers, bodyText: string): Offer | null {
  for (const document of [decodeJsonHeader(headers.get('payment-required')), parseJson(bodyText)]) {
    if (!isObject(document)) continue;
    const accepts = document.accepts ?? document.paymentRequirements;
    const entries = (Array.isArray(accepts) ? accepts : [accepts ?? document]).filter(isObject);
    const offers = entries.map((entry) => toOffer(entry, document)).filter((o): o is Offer => o !== null);
    const payable = offers.filter((o) => o.scheme === 'exact' && isBase(o.network) && isUsdc(o.asset));
    // The cheapest payable offer; otherwise the first one, so that the caller can say why it was refused.
    const best = payable.reduce<Offer | undefined>((a, b) => (a === undefined || b.amount < a.amount ? b : a), undefined);
    const chosen = best ?? offers[0];
    if (chosen) return chosen;
  }
  return null;
}

/** True for an answer that asks for money: a 402 with offers, or a 2xx that is really a paywall. */
export function isPaymentRequest(headers: Headers, bodyText: string): boolean {
  if (headers.get('payment-required')) return true;
  if (!bodyText.includes('x402Version') && !bodyText.includes('accepts')) return false;
  const body = parseJson(bodyText);
  return isObject(body) && 'x402Version' in body && Array.isArray(body.accepts);
}

function resourceUrl(offer: Offer): string | undefined {
  const resource = offer.document.resource ?? offer.requirement.resource;
  const url = isObject(resource) ? resource.url : resource;
  return typeof url === 'string' && url.trim() ? url.trim() : undefined;
}

/** Refuses anything other than a capped USDC payment on Base for the address that was called. */
export function checkOffer(offer: Offer, requested: URL, maxAtomic: bigint): void {
  const summary = {
    offer: { usdc: atomicToUsdc(offer.amount), network: offer.network, asset: offer.asset, pay_to: offer.payTo },
  };
  if (offer.scheme !== 'exact') {
    throw new RdxError('unsupported_offer', `Payment scheme "${offer.scheme}" is not supported. Nothing was paid.`, summary);
  }
  if (!isBase(offer.network)) {
    throw new RdxError('unsupported_offer', `The service asks for network "${offer.network}"; only Base mainnet is paid. Nothing was paid.`, summary);
  }
  if (!isUsdc(offer.asset)) {
    throw new RdxError('unsupported_offer', `The service asks for asset "${offer.asset}"; only USDC on Base is paid. Nothing was paid.`, summary);
  }
  if (offer.amount <= 0n) throw new RdxError('unsupported_offer', 'The offered amount is zero. Nothing was paid.', summary);

  const resource = resourceUrl(offer);
  if (resource !== undefined) {
    let offered: URL | undefined;
    try {
      offered = new URL(resource);
    } catch {
      // handled below
    }
    const trim = (p: string): string => p.replace(/\/+$/, '') || '/';
    // Hosts under rdxdata.xyz may serve each other (compute is served by depin); the path must always match.
    const matches =
      offered !== undefined && isRdxUrl(offered) && isRdxUrl(requested) && trim(offered.pathname) === trim(requested.pathname);
    if (!matches) {
      throw new RdxError('resource_mismatch', 'The payment offer is for another address than the one called. Nothing was paid.', {
        offered_resource: resource.slice(0, 300),
      });
    }
  }

  if (offer.amount > maxAtomic) {
    throw new RdxError(
      'amount_exceeds_cap',
      `This call costs ${atomicToUsdc(offer.amount)} USDC, above the limit of ${atomicToUsdc(maxAtomic)} USDC per call. ` +
        'Nothing was paid. Only the user may raise RDX_MAX_PAYMENT_USDC.',
      summary,
    );
  }
}

export function signPayment(
  privateKeyText: string,
  offer: Offer,
  nowSeconds: number,
  nonce: Uint8Array = randomBytes(32),
): SignedPayment {
  const wallet = parsePrivateKey(privateKeyText);
  if (!wallet) {
    throw new RdxError('invalid_private_key', 'X402_PRIVATE_KEY is not a valid 32-byte hex private key. Nothing was paid.');
  }
  const extra = isObject(offer.requirement.extra) ? offer.requirement.extra : {};
  const validBefore = nowSeconds + offer.validitySeconds;
  const authorization: Authorization = {
    from: wallet.address,
    to: toChecksumAddress(offer.payTo),
    value: offer.amount.toString(),
    validAfter: String(nowSeconds - CLOCK_SKEW_SECONDS),
    validBefore: String(validBefore),
    nonce: `0x${Buffer.from(nonce).toString('hex')}`,
  };
  const signature = signAuthorization(wallet.key, authorization, {
    name: typeof extra.name === 'string' ? extra.name : 'USD Coin',
    version: typeof extra.version === 'string' ? extra.version : '2',
  });

  const payload = { signature, authorization };
  let message: Json;
  if (offer.version >= 2) {
    message = { x402Version: 2 };
    if (offer.document.resource !== undefined) message.resource = offer.document.resource;
    message.accepted = offer.requirement;
    message.payload = payload;
    if (isObject(offer.document.extensions) && Object.keys(offer.document.extensions).length > 0) {
      message.extensions = offer.document.extensions;
    }
  } else {
    message = { x402Version: 1, scheme: offer.scheme, network: offer.network, payload };
  }
  return {
    headerName: offer.version >= 2 ? 'PAYMENT-SIGNATURE' : 'X-PAYMENT',
    headerValue: Buffer.from(JSON.stringify(message), 'utf8').toString('base64'),
    payer: wallet.address,
    payTo: authorization.to,
    amount: offer.amount,
    validBefore,
  };
}

/** The settlement transaction from the `PAYMENT-RESPONSE` header, if the seller returned one. */
export function settlementTransaction(headers: Headers): string | undefined {
  for (const name of ['payment-response', 'x-payment-response']) {
    const raw = headers.get(name);
    if (!raw) continue;
    const receipt = decodeJsonHeader(raw);
    const candidates = isObject(receipt)
      ? [receipt.transaction, receipt.txHash, receipt.transactionHash, receipt.tx_hash]
      : [raw.trim()];
    const found = candidates.find((c): c is string => typeof c === 'string' && /^0x[0-9a-fA-F]{64}$/.test(c));
    if (found) return found;
  }
  return undefined;
}
