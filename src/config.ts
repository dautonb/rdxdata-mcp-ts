import os from 'node:os';
import path from 'node:path';
import { atomicToUsdc, usdcToAtomic } from './money.js';

export type SkyfireTokenType = 'kya' | 'pay' | 'kya-pay';

export interface RdxConfig {
  /** Prepaid RDX key (`rdx_live_...`), sent as `X-API-Key`. */
  apiKey?: string;
  /** Skyfire Buyer agent key. Only ever sent to api.skyfire.xyz, which returns a one-time token for each call. */
  skyfireApiKey?: string;
  /** Private key of a dedicated Base wallet. Signs locally and never leaves this process. */
  walletPrivateKey?: string;
  /** Overrides the Skyfire token type of every tool. */
  skyfireTokenType?: SkyfireTokenType;
  /** Highest price a single call may cost, in atomic USDC. */
  maxPaymentAtomic: bigint;
  /** Time limit of a request that carries no payment. */
  timeoutMs: number;
  /** Time limit of a request that carries a payment (giving up early may cost money without an answer). */
  paidTimeoutMs: number;
  /** Extra attempts after a 502, 503 or 504. */
  maxRetries: number;
  /** Longest tool answer handed to the model in one piece, in characters. */
  maxResultChars: number;
  /** Look for new endpoints on rdxdata.xyz. */
  syncEnabled: boolean;
  cacheDir: string;
}

export const DEFAULT_MAX_PAYMENT_USDC = '0.25';
export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_PAID_TIMEOUT_MS = 55_000;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_MAX_RESULT_CHARS = 50_000;

type Env = Record<string, string | undefined>;

function read(env: Env, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function readInteger(
  env: Env,
  name: string,
  fallback: number,
  min: number,
  max: number,
  warn: (message: string) => void,
): number {
  const raw = read(env, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    warn(`Ignoring ${name}: not a whole number. Using ${fallback}.`);
    return fallback;
  }
  return Math.min(Math.max(value, min), max);
}

export function defaultCacheDir(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  const custom = read(env, 'RDX_CACHE_DIR');
  if (custom) return custom;
  if (platform === 'win32') {
    return path.join(read(env, 'LOCALAPPDATA') ?? path.join(os.homedir(), 'AppData', 'Local'), 'rdxdata-mcp');
  }
  return path.join(read(env, 'XDG_CACHE_HOME') ?? path.join(os.homedir(), '.cache'), 'rdxdata-mcp');
}

/** Reads the settings from environment variables. Blank values count as unset. Values are never logged. */
export function loadConfig(env: Env = process.env, warn: (message: string) => void = () => {}): RdxConfig {
  const config: RdxConfig = {
    maxPaymentAtomic: usdcToAtomic(DEFAULT_MAX_PAYMENT_USDC) as bigint,
    timeoutMs: readInteger(env, 'RDX_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, 1_000, 120_000, warn),
    paidTimeoutMs: readInteger(env, 'RDX_PAID_TIMEOUT_MS', DEFAULT_PAID_TIMEOUT_MS, 1_000, 300_000, warn),
    maxRetries: DEFAULT_MAX_RETRIES,
    maxResultChars: readInteger(env, 'RDX_MAX_RESULT_CHARS', DEFAULT_MAX_RESULT_CHARS, 2_000, 1_000_000, warn),
    syncEnabled: !/^(0|false|no|off)$/i.test(read(env, 'RDX_SYNC') ?? ''),
    cacheDir: defaultCacheDir(env),
  };

  const apiKey = read(env, 'RDX_API_KEY');
  if (apiKey) config.apiKey = apiKey;
  const skyfireApiKey = read(env, 'SKYFIRE_API_KEY');
  if (skyfireApiKey) config.skyfireApiKey = skyfireApiKey;
  // BUYER_PRIVATE_KEY is the name used by the Python server (rdx-data-mcp).
  const walletPrivateKey = read(env, 'X402_PRIVATE_KEY', 'BUYER_PRIVATE_KEY');
  if (walletPrivateKey) config.walletPrivateKey = walletPrivateKey;

  const cap = read(env, 'RDX_MAX_PAYMENT_USDC');
  if (cap !== undefined) {
    const atomic = usdcToAtomic(cap);
    if (atomic !== null && atomic > 0n) config.maxPaymentAtomic = atomic;
    else warn(`Ignoring RDX_MAX_PAYMENT_USDC: not a positive amount. Using ${atomicToUsdc(config.maxPaymentAtomic)}.`);
  }

  const tokenType = read(env, 'RDX_SKYFIRE_TOKEN_TYPE')?.toLowerCase();
  if (tokenType === 'kya' || tokenType === 'pay' || tokenType === 'kya-pay') config.skyfireTokenType = tokenType;
  else if (tokenType) warn('Ignoring RDX_SKYFIRE_TOKEN_TYPE: use kya, pay or kya-pay.');

  return config;
}
