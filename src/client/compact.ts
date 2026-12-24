/** Keeps tool answers small, so that they use as little of the model's context as possible. */

/** Sent by some services in every answer; the agent already has the tool list. */
const NOISE_KEYS = new Set(['rdx_network_directory']);

/** Drops null fields and network-wide boilerplate. Array items are never dropped, so positions stay valid. */
export function compactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactValue);
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === null || entry === undefined || NOISE_KEYS.has(key)) continue;
    out[key] = compactValue(entry);
  }
  return out;
}

export interface Slice {
  text: string;
  /** Offset of the next piece, or null at the end. */
  next: number | null;
}

/** A piece of a long text that never cuts a character (surrogate pair) in half. */
export function sliceText(text: string, offset: number, length: number): Slice {
  let end = Math.min(offset + length, text.length);
  const last = text.charCodeAt(end - 1);
  if (end < text.length && end - 1 > offset && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(offset, end), next: end < text.length ? end : null };
}

interface StoredText {
  text: string;
  expires: number;
}

/**
 * Remembers the last long answers in memory. An answer that was paid for and is too long for one message can then be
 * read to the end for free, instead of being paid for again.
 */
export class ResultStore {
  readonly #entries = new Map<string, StoredText>();
  readonly #now: () => number;
  readonly #maxEntries: number;
  readonly #ttlMs: number;
  #counter = 0;

  constructor(now: () => number = Date.now, maxEntries = 10, ttlMs = 60 * 60_000) {
    this.#now = now;
    this.#maxEntries = maxEntries;
    this.#ttlMs = ttlMs;
  }

  put(text: string): string {
    this.#counter += 1;
    const id = `r${this.#counter}`;
    this.#entries.set(id, { text, expires: this.#now() + this.#ttlMs });
    while (this.#entries.size > this.#maxEntries) {
      this.#entries.delete(this.#entries.keys().next().value as string);
    }
    return id;
  }

  get(id: string): string | undefined {
    const entry = this.#entries.get(id);
    if (!entry) return undefined;
    if (entry.expires <= this.#now()) {
      this.#entries.delete(id);
      return undefined;
    }
    return entry.text;
  }
}
