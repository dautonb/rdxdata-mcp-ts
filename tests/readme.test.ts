import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { RDX_ENDPOINTS } from '../src/registry/endpoints.js';

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

describe('README', () => {
  it('lists every tool with its price', () => {
    for (const e of RDX_ENDPOINTS) {
      expect(readme).toContain(`| \`${e.tool}\` | ${e.summary} | ${e.priceUsdc} | ${e.subdomain.split('.')[0]} |`);
    }
  });

  it('has only valid JSON in its configuration blocks', () => {
    const blocks = [...readme.matchAll(/```json\r?\n([\s\S]*?)```/g)].map((m) => JSON.parse(m[1] as string));
    const configs = blocks.filter((b) => b.mcpServers);
    expect(configs).toHaveLength(4);
    for (const config of configs) expect(config.mcpServers.rdxdata.args.at(-1)).toBe('@rdxdata/mcp-server');
  });
});
