/**
 * Dynamic discovery: finds endpoints that were added to https://rdxdata.xyz after this package was released.
 *
 * The site publishes its registry as JSON at /v1/services. It is read at most once per 24 hours and kept in a small
 * cache file. The order is: fresh cache, network, stale cache, static registry. Start-up never waits for the network.
 *
 * The document is treated as untrusted input. It can add tools, but only for https://*.rdxdata.xyz and only with short,
 * cleaned text; it can never change what a built-in tool does, or raise the payment limit.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isRdxSubdomain } from '../hosts.js';
import { usdcToAtomic } from '../money.js';
import { PACKAGE_NAME, VERSION } from '../version.js';
import { RDX_ENDPOINTS } from './endpoints.js';
import type { RdxEndpoint } from './types.js';

export const CATALOG_URL = 'https://rdxdata.xyz/v1/services';
export const CACHE_TTL_MS = 24 * 60 * 60_000;
export const FETCH_TIMEOUT_MS = 4_000;
/** After a failed look-up the site is left alone for this long. */
const RETRY_AFTER_FAILURE_MS = 10 * 60_000;
const MAX_DOCUMENT_CHARS = 1_000_000;
const MAX_NEW_TOOLS = 40;

export interface RemoteParam {
  name: string;
  in: 'query' | 'path' | 'body';
  description: string;
  example?: unknown;
}

export interface RemoteEndpoint {
  method: 'GET' | 'POST';
  path: string;
  summary: string;
  params: RemoteParam[];
}

export interface RemoteService {
  slug: string;
  subdomain: string;
  name: string;
  description: string;
  live: boolean;
  priceUsdc: string | null;
  toolNames: string[];
  endpoints: RemoteEndpoint[];
}

export type CatalogSource = 'network' | 'cache' | 'stale_cache' | 'static';

export interface CatalogSnapshot {
  source: CatalogSource;
  /** When the document was read from the site, or null for the static registry. */
  fetchedAt: number | null;
  services: RemoteService[];
}

const STATIC_SNAPSHOT: CatalogSnapshot = { source: 'static', fetchedAt: null, services: [] };

// ------------------------------------------------------------------ reading the document

/** One line of plain text: no control or invisible characters, limited length. */
function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Co}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, max - 3).trimEnd()}...`;
}

const PATH_TEMPLATE = /^\/v1(?:\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}|\{[a-z][a-z0-9_]{0,31}\})){1,8}$/;
const PARAM_NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const TOOL_NAME = /^[a-z][a-z0-9_]{2,63}$/;

// Descriptive fields are optional: one that is missing must not make a whole service disappear.
const paramSchema = z.object({
  name: z.string().regex(PARAM_NAME),
  in: z.enum(['query', 'path', 'body']),
  description: z.unknown().optional(),
  example: z.unknown().optional(),
});
const endpointSchema = z.object({
  method: z.enum(['GET', 'POST']),
  path: z.string().max(300).regex(PATH_TEMPLATE),
  summary: z.unknown().optional(),
  params: z.array(z.unknown()).max(30).default([]),
});
const serviceSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  subdomain: z.string().refine(isRdxSubdomain),
  name: z.unknown().optional(),
  description: z.unknown().optional(),
  status: z.unknown().optional(),
  price_per_call: z.unknown().optional(),
  mcp_tools: z.unknown().optional(),
  endpoints: z.array(z.unknown()).max(50).default([]),
});
const documentSchema = z.object({ services: z.array(z.unknown()).min(1).max(500) });

function parseEndpoint(value: unknown): RemoteEndpoint | null {
  const endpoint = endpointSchema.safeParse(value);
  if (!endpoint.success) return null;
  const params: RemoteParam[] = [];
  for (const entry of endpoint.data.params) {
    const param = paramSchema.safeParse(entry);
    // One unreadable parameter makes the whole endpoint unusable: a call without it could be a paid mistake.
    if (!param.success) return null;
    const { name, in: place, description, example } = param.data;
    params.push({
      name,
      in: place,
      description: cleanText(description, 200),
      ...(example === undefined || example === null ? {} : { example }),
    });
  }
  const { method, path: route, summary } = endpoint.data;
  const names = new Set(params.map((p) => p.name));
  const placeholders = [...route.matchAll(/\{([^}]+)\}/g)].map((m) => m[1] as string);
  const consistent =
    names.size === params.length &&
    placeholders.every((name) => params.some((p) => p.name === name && p.in === 'path')) &&
    params.every((p) => p.in !== 'path' || placeholders.includes(p.name)) &&
    (method === 'POST' || params.every((p) => p.in !== 'body'));
  return consistent ? { method, path: route, summary: cleanText(summary, 300), params } : null;
}

/** Reads the site's document. Entries that are not understood are skipped; returns null if nothing is usable. */
export function parseCatalog(document: unknown): RemoteService[] | null {
  const parsed = documentSchema.safeParse(document);
  if (!parsed.success) return null;
  const services: RemoteService[] = [];
  for (const entry of parsed.data.services) {
    const service = serviceSchema.safeParse(entry);
    if (!service.success) continue;
    const s = service.data;
    const price = typeof s.price_per_call === 'string' || typeof s.price_per_call === 'number' ? String(s.price_per_call) : '';
    const atomic = usdcToAtomic(price);
    services.push({
      slug: s.slug,
      subdomain: s.subdomain,
      name: cleanText(s.name, 80) || s.slug,
      description: cleanText(s.description, 400),
      live: s.status === 'live',
      priceUsdc: atomic !== null && atomic > 0n ? price.trim() : null,
      toolNames: Array.isArray(s.mcp_tools) ? s.mcp_tools.filter((t): t is string => typeof t === 'string' && TOOL_NAME.test(t)) : [],
      endpoints: s.endpoints.map(parseEndpoint).filter((e): e is RemoteEndpoint => e !== null),
    });
  }
  return services.length > 0 ? services : null;
}

// ------------------------------------------------------------------ turning new endpoints into tools

/** Two paths are the same endpoint when they differ only in the names of their placeholders. */
const routeKey = (host: string, method: string, route: string): string =>
  `${method} ${host}${route.replace(/\{[^}]+\}/g, '{}')}`;

const scalar = z.union([z.string().max(2_048), z.number(), z.boolean()]);

function buildInput(endpoint: RemoteEndpoint): z.ZodObject {
  const shape: Record<string, z.ZodType> = {};
  for (const param of endpoint.params) {
    const example = param.example === undefined ? '' : cleanText(JSON.stringify(param.example), 120);
    const text = [param.description, example ? `Example: ${example}` : ''].filter(Boolean).join(' ');
    const type: z.ZodType =
      param.in === 'path' ? z.string().trim().min(1).max(200) : param.in === 'body' ? z.unknown() : scalar.optional();
    shape[param.name] = (param.in === 'body' ? type.optional() : type).describe(text || param.name);
  }
  return z.strictObject(shape);
}

function toolName(service: RemoteService, endpoint: RemoteEndpoint, onlyOne: boolean, taken: ReadonlySet<string>): string {
  const free = service.toolNames.find((name) => !taken.has(name));
  if (free && onlyOne) return free;
  const tail = endpoint.path.replace(/^\/v1\//, '').replace(/\{([^}]+)\}/g, 'by_$1');
  const base = `rdx_${service.subdomain.split('.')[0]}_${tail}`.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 56).replace(/_+$/, '');
  let name = base;
  for (let i = 2; taken.has(name); i += 1) name = `${base}_${i}`;
  return name;
}

/** Tools for live endpoints of the site that no known tool covers. */
export function discoverEndpoints(
  services: readonly RemoteService[],
  known: readonly RdxEndpoint[] = RDX_ENDPOINTS,
): RdxEndpoint[] {
  const covered = new Set(known.flatMap((e) => e.paths.map((p) => routeKey(e.subdomain, e.method, p))));
  const taken = new Set(['list_rdx_catalog', 'read_rdx_result', ...known.map((e) => e.tool)]);
  const found: RdxEndpoint[] = [];
  for (const service of services) {
    // Without a price nobody could decide whether to call it.
    if (!service.live || service.priceUsdc === null) continue;
    const fresh = service.endpoints.filter((e) => !covered.has(routeKey(service.subdomain, e.method, e.path)));
    for (const endpoint of fresh) {
      if (found.length >= MAX_NEW_TOOLS) return found;
      const key = routeKey(service.subdomain, endpoint.method, endpoint.path);
      if (covered.has(key)) continue;
      covered.add(key);
      const name = toolName(service, endpoint, fresh.length === 1, taken);
      taken.add(name);
      const summary = endpoint.summary || service.name;
      found.push({
        tool: name,
        title: service.name,
        category: 'new',
        subdomain: service.subdomain,
        method: endpoint.method,
        paths: [endpoint.path],
        priceUsdc: service.priceUsdc,
        summary,
        description: [summary, service.description].filter(Boolean).join(' '),
        input: buildInput(endpoint),
        request: (args) => {
          const query: Record<string, string | number | boolean> = {};
          const body: Record<string, unknown> = {};
          let route = endpoint.path;
          for (const param of endpoint.params) {
            const value = args[param.name];
            if (value === undefined) continue;
            if (param.in === 'path') route = route.replace(`{${param.name}}`, () => encodeURIComponent(String(value)));
            else if (param.in === 'body') body[param.name] = value;
            else query[param.name] = value as string | number | boolean;
          }
          return { path: route, query, ...(endpoint.method === 'POST' ? { body } : {}) };
        },
      });
    }
  }
  return found;
}

/** Current prices of the site by host. */
export function remotePrices(services: readonly RemoteService[]): Map<string, string> {
  const prices = new Map<string, string>();
  for (const service of services) if (service.priceUsdc !== null) prices.set(service.subdomain, service.priceUsdc);
  return prices;
}

// ------------------------------------------------------------------ cache and network

export interface CatalogSyncOptions {
  cacheDir: string;
  fetch?: typeof fetch;
  now?: () => number;
  ttlMs?: number;
  timeoutMs?: number;
  log?: (message: string) => void;
}

export class CatalogSync {
  readonly #cacheFile: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #timeoutMs: number;
  readonly #log: (message: string) => void;
  #running: Promise<CatalogSnapshot | null> | undefined;
  #failedAt: number | undefined;

  constructor(options: CatalogSyncOptions) {
    this.#cacheFile = path.join(options.cacheDir, 'catalog.json');
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? CACHE_TTL_MS;
    this.#timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
    this.#log = options.log ?? (() => {});
  }

  /** The cached catalog of any age, or null. Reads one small local file. */
  async cached(): Promise<CatalogSnapshot | null> {
    try {
      const file = JSON.parse(await readFile(this.#cacheFile, 'utf8')) as { fetched_at?: unknown; document?: unknown };
      const services = parseCatalog(file.document);
      if (!services || typeof file.fetched_at !== 'number') return null;
      const age = this.#now() - file.fetched_at;
      return { source: age >= 0 && age < this.#ttlMs ? 'cache' : 'stale_cache', fetchedAt: file.fetched_at, services };
    } catch {
      return null; // no cache yet, or not readable
    }
  }

  /** Reads the site now. Returns null when it is slow, unreachable or answers with something unusable. */
  refresh(): Promise<CatalogSnapshot | null> {
    this.#running ??= this.#download()
      .then((snapshot) => {
        this.#failedAt = snapshot ? undefined : this.#now();
        return snapshot;
      })
      .finally(() => {
        this.#running = undefined;
      });
    return this.#running;
  }

  /** Fresh cache, else the site, else an old cache, else the static registry. Never throws. */
  async resolve(): Promise<CatalogSnapshot> {
    const cached = await this.cached();
    if (cached?.source === 'cache') return cached;
    return (await this.refresh()) ?? cached ?? STATIC_SNAPSHOT;
  }

  /** True when the snapshot is older than 24 hours (or static) and the last failure is not too recent. */
  isDue(snapshot: CatalogSnapshot): boolean {
    if (snapshot.fetchedAt !== null && this.#now() - snapshot.fetchedAt < this.#ttlMs) return false;
    return this.#failedAt === undefined || this.#now() - this.#failedAt >= RETRY_AFTER_FAILURE_MS;
  }

  async #download(): Promise<CatalogSnapshot | null> {
    let document: unknown;
    try {
      const response = await this.#fetch(CATALOG_URL, {
        headers: { accept: 'application/json', 'user-agent': `${PACKAGE_NAME}/${VERSION}` },
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      if (text.length > MAX_DOCUMENT_CHARS) throw new Error('document too large');
      document = JSON.parse(text);
    } catch (error) {
      this.#log(`catalog sync skipped: ${error instanceof Error ? error.message : 'failed'}`);
      return null;
    }
    const services = parseCatalog(document);
    if (!services) {
      this.#log('catalog sync skipped: the document was not understood');
      return null;
    }
    const fetchedAt = this.#now();
    await this.#store({ fetched_at: fetchedAt, document });
    return { source: 'network', fetchedAt, services };
  }

  async #store(content: unknown): Promise<void> {
    const temporary = `${this.#cacheFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await mkdir(path.dirname(this.#cacheFile), { recursive: true });
      await writeFile(temporary, JSON.stringify(content), 'utf8');
      await rename(temporary, this.#cacheFile);
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
      this.#log('the catalog cache could not be written; the site is read again at the next start');
    }
  }
}
