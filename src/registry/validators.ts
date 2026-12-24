/** Input types shared by the tools. Every description is read by the model, so it says what to send. */
import { z } from 'zod';

export const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** EVM, or base58 as used by Solana and Tron. */
export const TOKEN_ADDRESS = /^(?:0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/;

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

export const httpUrl = (description: string) =>
  z
    .string()
    .trim()
    .max(2048)
    .refine(
      (value) => {
        try {
          const url = new URL(value);
          return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.includes('.');
        } catch {
          return false;
        }
      },
      { message: 'must be a full http:// or https:// URL of a public page' },
    )
    .describe(description);

/** Accepts "https://Www.Example.com/x" or "bücher.de" and returns the plain ASCII hostname. */
export const domainName = (description: string) =>
  z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .transform((value, ctx) => {
      try {
        const host = new URL(value.includes('://') ? value : `https://${value}`).hostname.replace(/\.$/, '');
        if (HOSTNAME.test(host)) return host;
      } catch {
        // reported below
      }
      ctx.addIssue({ code: 'custom', message: 'must be a hostname such as example.com (not an IP address or localhost)' });
      return z.NEVER;
    })
    .describe(description);

export const currencyCode = (description: string) =>
  z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/, 'must be a 3-letter ISO 4217 code such as USD, EUR or VND')
    .transform((value) => value.toUpperCase())
    .describe(description);

/** Comma-separated list with a fixed set of allowed values. */
export const csvOf = (allowed: readonly string[], description: string, minItems = 1) =>
  z
    .string()
    .transform((value, ctx) => {
      const items = [...new Set(value.toLowerCase().split(',').map((item) => item.trim()).filter(Boolean))];
      const unknown = items.find((item) => !allowed.includes(item));
      if (unknown !== undefined) {
        ctx.addIssue({ code: 'custom', message: `unknown value "${unknown.slice(0, 40)}"; use any of ${allowed.join(', ')}` });
        return z.NEVER;
      }
      if (items.length < minItems) {
        ctx.addIssue({ code: 'custom', message: `needs at least ${minItems} of ${allowed.join(', ')}` });
        return z.NEVER;
      }
      return items.join(',');
    })
    .describe(`${description} Any of: ${allowed.join(', ')}.`);

/** Comma-separated tickers such as "BTC,ETH,WLD". */
export const tickers = (description: string) =>
  z
    .string()
    .transform((value, ctx) => {
      const items = [...new Set(value.toUpperCase().split(',').map((item) => item.trim()).filter(Boolean))];
      if (items.length === 0 || items.length > 50 || !items.every((item) => /^[A-Z0-9]{1,20}$/.test(item))) {
        ctx.addIssue({ code: 'custom', message: 'use 1 to 50 comma-separated tickers such as BTC,ETH,WLD' });
        return z.NEVER;
      }
      return items.join(',');
    })
    .describe(description);
