import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { VERSION } from '../src/version.js';

const read = (name: string) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'));

// The MCP Registry refuses a release whose server.json does not match the published npm package.
test('package.json, server.json and the code name the same release', () => {
  const pkg = read('package.json');
  const server = read('server.json');
  expect(pkg.version).toBe(VERSION);
  expect(server.version).toBe(VERSION);
  expect(server.packages[0]).toMatchObject({ registryType: 'npm', identifier: pkg.name, version: VERSION });
  expect(server.name).toBe(pkg.mcpName);
  expect(server.description.length).toBeLessThanOrEqual(100);
});
