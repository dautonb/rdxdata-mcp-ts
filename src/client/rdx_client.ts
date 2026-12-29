/**
 * HTTP client of the RDX Data Network: authentication, automatic payment, time limits and retries.
 *
 * Order of payment methods for one call:
 *   1. RDX_API_KEY       `X-API-Key`, prepaid credit, nothing to sign.
 *   2. X402_PRIVATE_KEY  the service answers 402, the wallet signs the exact USDC amount, the request is sent again.
 *   3. SKYFIRE_API_KEY   a one-time token in `kyapay-token` (also the fallback when 2 failed and nothing was settled).
 * With none of them the call returns `payment_required` with setup instructions.
 *
 * Rules that protect the money:
 *   - only https://*.rdxdata.xyz is called, only USDC on Base is signed, never above RDX_MAX_PAYMENT_USDC per call;
 *   - an authorization whose outcome is unknown is kept and sent again for the identical call. It can be settled only
 *     once, so repeating a call after a timeout cannot pay twice;
 *   - identical calls that run at the same time share one request and one payment.
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { RdxConfig, SkyfireTokenType } from '../config.js';
import { isRdxSubdomain } from '../hosts.js';
import { atomicToUsdc, usdcToAtomic } from '../money.js';
import { PACKAGE_NAME, VERSION } from '../version.js';
import { parsePrivateKey } from './eip3009.js';
import { RdxError, type RdxErrorBody } from './errors.js';
import { mintSkyfireToken, SKYFIRE_TOKEN_HEADER } from './skyfire.js';
import {
  checkOffer,
  isPaymentRequest,
  parseJson,
  parseOffer,
  settlementTransaction,
  signPayment,
  type Offer,
  type SignedPayment,
} from './x402.js';

const PATH = /^\/v1\/[A-Za-z0-9_\-.~%/:]+$/;
const RETRY_STATUSES = new Set([502, 503, 504]);
const BACKOFF_BASE_MS = 400;
const MAX_RETRY_AFTER_MS = 5_000;
const MAX_BODY_BYTES = 5_000_000;
/** MCP clients usually give up on a tool call after 60 s. */
const CLIENT_LIMIT_MS = 58_000;
/** A payment is not started with less time than this left: its answer could not be received. */
const MIN_TIME_TO_PAY_MS = 8_000;
const BLOCK_AFTER_ALREADY_USED_MS = 600_000;
const ALREADY_USED = /already[\s_-]*(?:been[\s_-]*)?used|nonce[^.]{0,24}used|replay/i;

export interface RdxRequest {
  host: string;
  path: string;
  method: 'GET' | 'POST';
  query?: Record<string, string | number | boolean | undefined>;
  body?: Record<string, unknown>;
  /** Known price in USDC; sizes the Skyfire token. */
  priceUsdc?: string;
  /** Token type to ask Skyfire for (default `kya-pay`). */
  skyfireTokenType?: SkyfireTokenType;
}

export interface PaymentInfo {
  via: 'api_key' | 'x402' | 'skyfire';
  /** x402: exactly the amount that was signed; '0' when the service did not take it. */
  usdc?: string;
  /** Set when the service answered without charging, for example because its data was incomplete. */
  charged?: false;
  /** API key and Skyfire: the listed price. The service takes the amount itself and does not report it back. */
  list_price_usdc?: string;
  tx?: string;
  credit_left_usdc?: string;
  /** Set when a free Skyfire identity token was used. */
  free?: true;
}

/** The service says it took nothing: `X-Charged: 0` or `X-Billable: false`. A settled transaction overrules both. */
function notCharged(reply: Reply): boolean {
  if (settlementTransaction(reply.headers)) return false;
  const charged = reply.headers.get('x-charged')?.trim();
  return (
    (charged !== undefined && charged !== '' && Number(charged) === 0) ||
    reply.headers.get('x-billable')?.trim().toLowerCase() === 'false'
  );
}

export type RdxResult =
  | { ok: true; data: unknown; payment?: PaymentInfo }
  | { ok: false; error: RdxErrorBody; payment?: PaymentInfo };

export interface RdxClientOptions {
  config: RdxConfig;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
  log?: (message: string) => void;
}

type Attachment = 'none' | 'api_key' | 'x402' | 'skyfire';

interface Reply {
  status: number;
  headers: Headers;
  text: string;
}

interface Call {
  url: URL;
  method: 'GET' | 'POST';
  body: string | undefined;
  priceAtomic: bigint | null;
  skyfireTokenType: SkyfireTokenType;
  fingerprint: string;
  deadline: number;
}

const AFTER_NO_ANSWER: Record<Attachment, string> = {
  none: 'Nothing was charged.',
  api_key: 'The credit for this call may have been taken; a repeated call is charged again.',
  x402: 'Repeating the identical call sends the same signed payment, which cannot be charged twice.',
  skyfire: 'The Skyfire token of this call may have been charged; a repeated call uses a new token.',
};

/** No answer arrived. */
class TransportError extends Error {
  readonly kind: 'timeout' | 'network' | 'too_large';
  /** What the request carried, which decides whether something may have been charged. */
  attachment: Attachment = 'none';

  constructor(kind: 'timeout' | 'network' | 'too_large', message: string) {
    super(message);
    this.kind = kind;
  }
}

async function readBody(response: Response): Promise<string> {
  if (!response.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new TransportError('too_large', `the answer is larger than ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Services answer `{"error": "code"}` or `{"error": {"code", "message"}}`. */
function errorCode(reply: Reply): string {
  const error = asObject(parseJson(reply.text))?.error;
  const code = asObject(error)?.code ?? error;
  return typeof code === 'string' ? code : '';
}

/** True for an error the service wrote itself, false for one from the hosting platform (function killed or crashed). */
function isServiceError(reply: Reply): boolean {
  return !reply.headers.has('x-vercel-error') && /^[a-z][a-z0-9_]*$/.test(errorCode(reply));
}

function errorDetail(reply: Reply): unknown {
  const body = asObject(parseJson(reply.text));
  if (!body) return reply.text.replace(/\s+/g, ' ').trim().slice(0, 300) || undefined;
  const nested = asObject(body.error);
  const detail: Record<string, unknown> = {};
  for (const source of [body, nested ?? {}]) {
    for (const key of ['code', 'message', 'detail', 'reason', 'hint', 'field', 'allowed', 'parameters', 'retry_after_seconds']) {
      if (source[key] !== undefined && source[key] !== null) detail[key] = source[key];
    }
  }
  if (typeof body.error === 'string') detail.code = body.error;
  const text = JSON.stringify(Object.keys(detail).length > 0 ? detail : body);
  return text.length <= 1_500 ? JSON.parse(text) : `${text.slice(0, 1_500)}...`;
}

function rejectionReason(reply: Reply): string {
  const fromHeader = parseOffer(reply.headers, '')?.document.error;
  const body = asObject(parseJson(reply.text));
  const value = fromHeader ?? body?.error ?? body?.message ?? body?.reason;
  const text = typeof value === 'string' ? value : (asObject(value)?.message ?? asObject(value)?.code);
  return typeof text === 'string' && text ? text.slice(0, 200) : 'no reason given';
}

export class RdxClient {
  readonly #config: RdxConfig;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<unknown>;
  readonly #log: (message: string) => void;
  readonly #pending = new Map<string, SignedPayment>();
  readonly #blocked = new Map<string, number>();
  readonly #inFlight = new Map<string, Promise<RdxResult>>();

  constructor(options: RdxClientOptions) {
    this.#config = options.config;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((ms) => delay(ms));
    this.#log = options.log ?? (() => {});
  }

  /** Which payment methods are set up. Contains no secrets. */
  paymentStatus(): Record<string, unknown> {
    const { apiKey, walletPrivateKey, skyfireApiKey, maxPaymentAtomic } = this.#config;
    const wallet = walletPrivateKey ? parsePrivateKey(walletPrivateKey) : undefined;
    const methods = [
      apiKey ? 'api_key' : undefined,
      wallet ? 'x402' : undefined,
      skyfireApiKey ? 'skyfire' : undefined,
    ].filter(Boolean);
    return {
      ready: methods.length > 0,
      methods,
      ...(wallet ? { wallet: wallet.address } : {}),
      ...(wallet === null ? { problem: 'X402_PRIVATE_KEY is not a valid private key' } : {}),
      max_usdc_per_call: atomicToUsdc(maxPaymentAtomic),
    };
  }

  /** Calls an endpoint and pays for it when needed. Never throws: problems come back as `ok: false`. */
  call(request: RdxRequest): Promise<RdxResult> {
    let call: Call;
    try {
      call = this.#prepare(request);
    } catch (error) {
      return Promise.resolve(this.#failure(error, request.host));
    }
    const running = this.#inFlight.get(call.fingerprint);
    if (running) return running;
    const promise = this.#route(call)
      .catch((error: unknown) => this.#failure(error, call.url.hostname))
      .finally(() => this.#inFlight.delete(call.fingerprint));
    this.#inFlight.set(call.fingerprint, promise);
    return promise;
  }

  // ------------------------------------------------------------------ request

  #prepare(request: RdxRequest): Call {
    if (!isRdxSubdomain(request.host)) {
      throw new RdxError('host_not_allowed', 'Only https://*.rdxdata.xyz endpoints are called.');
    }
    if (!PATH.test(request.path) || request.path.split('/').some((part) => /^(?:\.|%2e){1,2}$/i.test(part))) {
      throw new RdxError('invalid_path', 'Not a valid endpoint path.');
    }
    const url = new URL(`https://${request.host}${request.path}`);
    for (const [name, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    const body = request.method === 'POST' ? JSON.stringify(request.body ?? {}) : undefined;
    return {
      url,
      method: request.method,
      body,
      priceAtomic: request.priceUsdc === undefined ? null : usdcToAtomic(request.priceUsdc),
      skyfireTokenType: this.#config.skyfireTokenType ?? request.skyfireTokenType ?? 'kya-pay',
      fingerprint: JSON.stringify([request.method, url.href, body ?? null]),
      deadline: this.#now() + Math.max(CLIENT_LIMIT_MS, this.#config.paidTimeoutMs + 3_000),
    };
  }

  async #attempt(call: Call, extraHeaders: Record<string, string>, timeoutMs: number): Promise<Reply> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        accept: 'application/json',
        'user-agent': `${PACKAGE_NAME}/${VERSION}`,
        ...extraHeaders,
      };
      if (call.body !== undefined) headers['content-type'] = 'application/json';
      const response = await this.#fetch(call.url.href, {
        method: call.method,
        headers,
        ...(call.body !== undefined ? { body: call.body } : {}),
        redirect: 'manual', // a key or a payment never follows a redirect to another address
        signal: controller.signal,
      });
      return { status: response.status, headers: response.headers, text: await readBody(response) };
    } catch (error) {
      if (error instanceof TransportError) throw error;
      if (controller.signal.aborted) {
        throw new TransportError('timeout', `no answer within ${Math.round(timeoutMs / 1000)} s`);
      }
      const cause = (error as { cause?: { code?: unknown } }).cause?.code;
      throw new TransportError('network', typeof cause === 'string' ? cause : 'connection failed');
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Sends one request, with at most `maxRetries` more attempts after a 502, 503 or 504 (exponential backoff).
   * What is sent again is always the same payment: an x402 authorization or a Skyfire token works only once.
   * An API key is different, every attempt may take credit. It is repeated only after an error written by the service
   * itself, which has then returned the credit, and not when the hosting platform cut the call off.
   */
  async #send(call: Call, attachment: Attachment, headers: Record<string, string> = {}): Promise<Reply> {
    const limit = attachment === 'none' ? this.#config.timeoutMs : this.#config.paidTimeoutMs;
    for (let attempt = 0; ; attempt += 1) {
      const left = call.deadline - this.#now();
      if (left < 1_000) throw new TransportError('timeout', 'the time for this tool call is used up');

      let reply: Reply | undefined;
      let wait = BACKOFF_BASE_MS * 2 ** attempt + Math.floor(Math.random() * 200);
      try {
        reply = await this.#attempt(call, headers, Math.min(limit, left));
        if (!RETRY_STATUSES.has(reply.status)) return reply;
        if (attachment === 'api_key' && !isServiceError(reply)) return reply;
        const retryAfter = Number(reply.headers.get('retry-after') ?? 0) * 1000;
        if (retryAfter > MAX_RETRY_AFTER_MS) return reply;
        if (retryAfter > wait) wait = retryAfter;
      } catch (error) {
        if (error instanceof TransportError) error.attachment = attachment;
        // A dropped connection is repeated only when nothing was attached that could have been charged.
        const repeatable = error instanceof TransportError && error.kind === 'network' && attachment === 'none';
        if (!repeatable || attempt >= this.#config.maxRetries) throw error;
      }
      if (attempt >= this.#config.maxRetries || this.#now() + wait + 1_000 > call.deadline) {
        if (reply) return reply;
        throw new TransportError('network', 'connection failed');
      }
      this.#log(`${call.url.hostname}: ${reply ? `HTTP ${reply.status}` : 'connection failed'}, attempt ${attempt + 2} in ${wait} ms`);
      await this.#sleep(wait);
    }
  }

  // ------------------------------------------------------------------ payment methods

  async #route(call: Call): Promise<RdxResult> {
    const { apiKey, walletPrivateKey, skyfireApiKey } = this.#config;
    let challenge: Reply | undefined;
    let keyProblem: string | undefined;

    if (apiKey) {
      const reply = await this.#send(call, 'api_key', { 'x-api-key': apiKey });
      const code = errorCode(reply);
      const refused =
        (reply.status === 402 && code === 'insufficient_credit') ||
        ((reply.status === 401 || reply.status === 403) && (code === 'invalid_api_key' || code === 'api_key_revoked'));
      const ignored = !refused && reply.status === 402 && isPaymentRequest(reply.headers, reply.text);
      if (!refused && !ignored) return this.#finish(reply, this.#apiKeyPayment(call, reply));
      keyProblem =
        code === 'insufficient_credit'
          ? 'RDX_API_KEY has no credit left.'
          : refused
            ? 'RDX_API_KEY was refused.'
            : 'This service does not take API keys yet.';
      this.#log(`${call.url.hostname}: ${keyProblem}`);
      if (ignored) challenge = reply;
      if (refused && !walletPrivateKey && !skyfireApiKey) {
        throw new RdxError(
          code === 'insufficient_credit' ? 'api_key_no_credit' : 'api_key_refused',
          `${keyProblem} Nothing was charged. Do not retry: ask the user to top up or replace the key, ` +
            'or to set X402_PRIVATE_KEY or SKYFIRE_API_KEY.',
          { status: reply.status },
        );
      }
    }

    // A `kya` token only identifies the agent and is free, so it goes before a wallet payment.
    if (skyfireApiKey && (!walletPrivateKey || call.skyfireTokenType === 'kya')) {
      const outcome = await this.#paySkyfire(call, skyfireApiKey);
      if (outcome.result) return outcome.result;
      if (!walletPrivateKey) throw new RdxError(outcome.problem.code, outcome.problem.message, outcome.problem);
    }

    if (walletPrivateKey) {
      try {
        return await this.#payX402(call, walletPrivateKey, challenge);
      } catch (error) {
        const nothingSettled =
          error instanceof RdxError &&
          ['invalid_private_key', 'unsupported_offer', 'resource_mismatch', 'offer_unreadable', 'payment_refused'].includes(error.body.code);
        if (!skyfireApiKey || call.skyfireTokenType === 'kya' || !nothingSettled) throw error;
        this.#log(`${call.url.hostname}: x402 failed (${error.body.code}), trying Skyfire`);
        const outcome = await this.#paySkyfire(call, skyfireApiKey);
        if (outcome.result) return outcome.result;
        throw new RdxError(error.body.code, error.body.message, { ...error.body, skyfire: outcome.problem });
      }
    }

    const reply = challenge ?? (await this.#send(call, 'none'));
    if (reply.status !== 402) return this.#finish(reply, undefined);
    return { ok: false, error: this.#setupGuide(parseOffer(reply.headers, reply.text), keyProblem) };
  }

  #apiKeyPayment(call: Call, reply: Reply): PaymentInfo | undefined {
    if (reply.status < 200 || reply.status >= 300) return undefined;
    const credit = reply.headers.get('x-credit-remaining-usdc');
    return {
      via: 'api_key',
      ...(call.priceAtomic === null ? {} : { list_price_usdc: atomicToUsdc(call.priceAtomic) }),
      ...(credit ? { credit_left_usdc: credit } : {}),
    };
  }

  async #paySkyfire(
    call: Call,
    apiKey: string,
  ): Promise<{ result: RdxResult; problem?: never } | { result?: never; problem: RdxErrorBody }> {
    const type = call.skyfireTokenType;
    const cap = this.#config.maxPaymentAtomic;
    // Without a known price the token is made out for the cap; the service only charges its price.
    const amount = call.priceAtomic ?? cap;
    if (type !== 'kya' && amount > cap) {
      throw new RdxError(
        'amount_exceeds_cap',
        `This call costs ${atomicToUsdc(amount)} USDC, above the limit of ${atomicToUsdc(cap)} USDC per call. ` +
          'Nothing was paid. Only the user may raise RDX_MAX_PAYMENT_USDC.',
      );
    }
    let token: string;
    try {
      token = await mintSkyfireToken(this.#fetch, {
        apiKey,
        type,
        sellerHost: call.url.hostname,
        amount,
        nowSeconds: Math.floor(this.#now() / 1000),
        timeoutMs: this.#config.timeoutMs,
      });
    } catch (error) {
      if (error instanceof RdxError) return { problem: error.body };
      throw error;
    }
    const reply = await this.#send(call, 'skyfire', { [SKYFIRE_TOKEN_HEADER]: token });
    if (reply.status === 401 || reply.status === 402) {
      return {
        problem: {
          code: 'skyfire_token_not_accepted',
          message: `The service did not accept the Skyfire ${type} token.`,
          status: reply.status,
          reason: rejectionReason(reply),
        },
      };
    }
    const paid = reply.status >= 200 && reply.status < 300;
    const payment: PaymentInfo | undefined = !paid
      ? undefined
      : type === 'kya'
        ? { via: 'skyfire', free: true }
        : { via: 'skyfire', ...(call.priceAtomic === null ? {} : { list_price_usdc: atomicToUsdc(call.priceAtomic) }) };
    return { result: this.#finish(reply, payment) };
  }

  async #payX402(call: Call, privateKey: string, challenge: Reply | undefined): Promise<RdxResult> {
    const nowMs = this.#now();
    const blockedUntil = this.#blocked.get(call.fingerprint);
    if (blockedUntil !== undefined) {
      if (nowMs < blockedUntil) throw this.#outcomeUnknown();
      this.#blocked.delete(call.fingerprint);
    }

    let payment = this.#pending.get(call.fingerprint);
    if (payment && payment.validBefore <= nowMs / 1000) {
      this.#pending.delete(call.fingerprint);
      payment = undefined;
    }

    if (!payment) {
      const reply = challenge ?? (await this.#send(call, 'none'));
      if (reply.status !== 402) return this.#finish(reply, undefined);
      const offer = parseOffer(reply.headers, reply.text);
      if (!offer) {
        throw new RdxError('offer_unreadable', 'The service answered HTTP 402 without a readable x402 offer. Nothing was paid.');
      }
      checkOffer(offer, call.url, this.#config.maxPaymentAtomic);
      if (call.deadline - this.#now() < MIN_TIME_TO_PAY_MS) {
        throw new RdxError('service_slow', 'The service was too slow to quote a price, so nothing was paid. Try again later.');
      }
      payment = signPayment(privateKey, offer, Math.floor(this.#now() / 1000));
      this.#pending.set(call.fingerprint, payment);
      this.#log(`${call.url.hostname}: signed ${atomicToUsdc(offer.amount)} USDC for ${payment.payTo}`);
    }

    const reply = await this.#send(call, 'x402', { [payment.headerName]: payment.headerValue });
    const usdc = atomicToUsdc(payment.amount);

    if (reply.status >= 200 && reply.status < 300) {
      this.#pending.delete(call.fingerprint);
      const tx = settlementTransaction(reply.headers);
      return this.#finish(reply, { via: 'x402', usdc, ...(tx ? { tx } : {}) });
    }
    if (reply.status === 402) {
      this.#pending.delete(call.fingerprint);
      const reason = rejectionReason(reply);
      if (ALREADY_USED.test(reason)) {
        this.#blocked.set(call.fingerprint, this.#now() + BLOCK_AFTER_ALREADY_USED_MS);
        throw this.#outcomeUnknown(payment.payer);
      }
      throw new RdxError(
        'payment_refused',
        `The service refused the signed payment of ${usdc} USDC, so nothing was settled. ` +
          'The usual cause is too little USDC on Base in the wallet.',
        { reason, wallet: payment.payer },
      );
    }
    if (reply.status >= 500) {
      const failed = this.#finish(reply, undefined);
      if (!failed.ok) {
        failed.error.message +=
          ' The payment may or may not have gone through. Repeating the identical call sends the same authorization, ' +
          'which cannot be charged twice.';
      }
      return failed;
    }
    // 4xx: the service refused the request itself and did not settle the authorization.
    this.#pending.delete(call.fingerprint);
    return this.#finish(reply, undefined);
  }

  #outcomeUnknown(payer?: string): RdxError {
    return new RdxError(
      'payment_outcome_unknown',
      'An earlier attempt of this identical call was probably charged although its answer never arrived. ' +
        'Do NOT repeat it now: check the latest USDC transfers of the wallet first, and try again after 10 minutes.',
      payer ? { check: `https://basescan.org/address/${payer}#tokentxns` } : {},
    );
  }

  // ------------------------------------------------------------------ answers

  #finish(reply: Reply, payment: PaymentInfo | undefined): RdxResult {
    if (payment && !payment.free && notCharged(reply)) {
      const { list_price_usdc: _price, ...rest } = payment;
      payment = { ...rest, usdc: '0', charged: false };
    }
    const paid = payment ? { payment } : {};
    if (reply.status >= 200 && reply.status < 300) {
      if (isPaymentRequest(reply.headers, reply.text)) {
        return {
          ok: false,
          error: {
            code: 'unexpected_paywall',
            message: 'The service answered with a payment request instead of data although it reported success.',
            status: reply.status,
          },
          ...paid,
        };
      }
      const data = parseJson(reply.text);
      return { ok: true, data: data === undefined ? reply.text : data, ...paid };
    }
    const detail = errorDetail(reply);
    const messages: Record<number, string> = {
      429: 'Too many calls. Wait before calling again.',
      502: 'The service or its data source is not reachable right now.',
      503: 'The service is temporarily unavailable.',
      504: 'The service took too long to answer.',
    };
    const retryAfter = reply.headers.get('retry-after');
    return {
      ok: false,
      error: {
        code: 'http_error',
        message: messages[reply.status] ?? `The service answered HTTP ${reply.status}.`,
        status: reply.status,
        ...(retryAfter ? { retry_after: retryAfter } : {}),
        ...(detail === undefined ? {} : { detail }),
      },
      ...paid,
    };
  }

  #failure(error: unknown, host: string): RdxResult {
    if (error instanceof RdxError) return { ok: false, error: error.body };
    if (error instanceof TransportError) {
      const code = error.kind === 'timeout' ? 'timeout' : error.kind === 'network' ? 'network_error' : 'response_too_large';
      return { ok: false, error: { code, message: `No usable answer from ${host}: ${error.message}. ${AFTER_NO_ANSWER[error.attachment]}` } };
    }
    this.#log(`unexpected ${error instanceof Error ? error.name : 'error'} while calling ${host}`);
    return { ok: false, error: { code: 'internal_error', message: `Unexpected problem while calling ${host}.` } };
  }

  #setupGuide(offer: Offer | null, keyProblem: string | undefined): RdxErrorBody {
    return {
      code: 'payment_required',
      message:
        `${keyProblem ? `${keyProblem} ` : ''}This call costs ${offer ? `${atomicToUsdc(offer.amount)} USDC` : 'USDC'} and ` +
        'no usable payment method is set up. Nothing was charged. Do not retry: show the user how_to_pay.',
      status: 402,
      ...(offer ? { offer: { usdc: atomicToUsdc(offer.amount), network: 'Base', pay_to: offer.payTo } } : {}),
      how_to_pay: {
        setup: 'Set ONE of these in the "env" block of this MCP server, then restart the MCP client.',
        X402_PRIVATE_KEY:
          'Private key of a new wallet used only for this agent, holding a few USDC on Base. No ETH is needed. Never use a main wallet.',
        SKYFIRE_API_KEY: 'API key of a funded Buyer agent from https://app.skyfire.xyz',
        RDX_API_KEY: 'Prepaid key (rdx_live_...) requested at https://rdxdata.xyz',
      },
    };
  }
}
