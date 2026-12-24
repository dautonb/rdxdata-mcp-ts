import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { RdxClient } from '../src/client/rdx_client.js';
import { loadConfig, type RdxConfig } from '../src/config.js';
import { createRdxServer, type RdxServerOptions } from '../src/server.js';

/** A made-up key that holds nothing. */
export const TEST_KEY = `0x${'11'.repeat(32)}`;
export const TEST_WALLET = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A';
export const PAY_TO = '0xA0f3bab8f298766610005F2BCcDef6964b40b5e6';
export const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const TX = `0x${'ab'.repeat(32)}`;

export interface Seen {
  url: URL;
  method: string;
  headers: Headers;
  body: unknown;
  signal: AbortSignal | undefined;
  redirect: RequestInit['redirect'];
}

export type Handler = (request: Seen, index: number) => Response | Promise<Response>;

/** Answers requests from a script and records them. */
export function fakeNetwork(handler: Handler | Handler[]): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fake = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const request: Seen = {
      url: new URL(String(input)),
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      signal: init.signal ?? undefined,
      redirect: init.redirect,
    };
    const index = seen.push(request) - 1;
    const chosen = Array.isArray(handler) ? handler[index] : handler;
    if (!chosen) throw new Error(`unexpected request number ${index + 1}: ${request.url.href}`);
    return chosen(request, index);
  };
  return { fetch: fake as typeof fetch, seen };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** Never answers; ends only when the caller gives up. */
export const hang: Handler = ({ signal }) =>
  new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });

export const base64 = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
export const fromBase64 = (value: string | null): any => JSON.parse(Buffer.from(value ?? '', 'base64').toString('utf8'));

export interface ChallengeOptions {
  amount?: string;
  offer?: Record<string, unknown>;
  resource?: string;
  error?: string;
  headerOnly?: boolean;
  bodyOnly?: boolean;
}

/** The HTTP 402 answer of an RDX service (x402 v2). */
export function challenge(request: Seen, options: ChallengeOptions = {}): Response {
  const document = {
    x402Version: 2,
    error: options.error ?? 'Payment required.',
    resource: { url: options.resource ?? `https://${request.url.hostname}${request.url.pathname}` },
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:8453',
        asset: USDC,
        amount: options.amount ?? '10000',
        payTo: PAY_TO,
        maxTimeoutSeconds: 300,
        extra: { name: 'USD Coin', version: '2' },
        ...options.offer,
      },
    ],
    extensions: { bazaar: { info: 'echoed back' } },
  };
  return json(options.headerOnly ? {} : document, 402, options.bodyOnly ? {} : { 'payment-required': base64(document) });
}

export const paid = (body: unknown): Response =>
  json(body, 200, { 'payment-response': base64({ success: true, transaction: TX, network: 'eip155:8453' }) });

export function testConfig(env: Record<string, string> = {}, overrides: Partial<RdxConfig> = {}): RdxConfig {
  const cacheDir = mkdtempSync(path.join(os.tmpdir(), 'rdx-test-'));
  return { ...loadConfig({ RDX_CACHE_DIR: cacheDir, RDX_SYNC: '0', ...env }), ...overrides };
}

export interface TestClient {
  client: RdxClient;
  seen: Seen[];
  /** Pauses the client asked for between attempts, in ms. */
  pauses: number[];
  clock: { ms: number };
}

/** A client on a fake network and a clock that only moves when told to. */
export function testClient(
  env: Record<string, string>,
  handler: Handler | Handler[],
  overrides: Partial<RdxConfig> = {},
): TestClient {
  const network = fakeNetwork(handler);
  const pauses: number[] = [];
  const clock = { ms: 1_790_000_000_000 };
  const client = new RdxClient({
    config: testConfig(env, overrides),
    fetch: network.fetch,
    now: () => clock.ms,
    sleep: async (ms) => {
      pauses.push(ms);
      clock.ms += ms;
    },
  });
  return { client, seen: network.seen, pauses, clock };
}

export interface Session {
  mcp: Client;
  synced: Promise<void>;
  /** Number of `tools/list_changed` notifications received. */
  changes: () => number;
  call: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; texts: string[]; body: any }>;
}

/** Starts the real server and connects the official MCP client to it, in memory. */
export async function startSession(options: RdxServerOptions): Promise<Session> {
  const server = await createRdxServer(options);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'test', version: '1.0.0' });
  let changes = 0;
  mcp.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    changes += 1;
  });
  await Promise.all([server.mcp.connect(serverSide), mcp.connect(clientSide)]);
  return {
    mcp,
    synced: server.synced,
    changes: () => changes,
    call: async (name, args = {}) => {
      const result = await mcp.callTool({ name, arguments: args });
      const texts = (result.content as { text: string }[]).map((part) => part.text);
      let body: unknown;
      try {
        body = JSON.parse(texts[0] ?? '');
      } catch {
        body = undefined;
      }
      return { isError: result.isError === true, texts, body };
    },
  };
}
