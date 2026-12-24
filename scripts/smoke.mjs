/**
 * Starts the built program the way an MCP client does and speaks the protocol to it, without any dependency, so it can
 * run on every supported Node.js version:  node scripts/smoke.mjs [command args...]
 * Default command: node dist/cli.js
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [command = process.execPath, ...args] = process.argv.slice(2);
if (process.argv.length <= 2) args.push(path.join(root, 'dist', 'cli.js'));

const { X402_PRIVATE_KEY, BUYER_PRIVATE_KEY, SKYFIRE_API_KEY, RDX_API_KEY, ...env } = process.env; // never pay in a test
const started = Date.now();
const child = spawn(command, args, {
  env: { ...env, RDX_SYNC: '0', RDX_CACHE_DIR: mkdtempSync(path.join(os.tmpdir(), 'rdx-smoke-')) },
  stdio: ['pipe', 'pipe', 'inherit'],
  shell: process.platform === 'win32' && command !== process.execPath,
});
const exited = new Promise((resolve) => child.on('exit', resolve));
const watchdog = setTimeout(() => {
  console.error('smoke test: no answer within 120 s');
  child.kill();
  process.exit(1);
}, 120_000);

const waiting = new Map();
let buffer = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    const message = JSON.parse(line); // anything on stdout that is not JSON-RPC breaks MCP clients
    assert.equal(message.jsonrpc, '2.0');
    waiting.get(message.id)?.(message);
  }
});
let lastId = 0;
const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const request = (method, params) =>
  new Promise((resolve) => {
    lastId += 1;
    waiting.set(lastId, resolve);
    send({ id: lastId, method, params });
  });

const hello = await request('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'smoke', version: '1.0.0' },
});
const ready = Date.now() - started;
assert.equal(hello.result.serverInfo.name, 'rdxdata');
send({ method: 'notifications/initialized' });

const { tools } = (await request('tools/list', {})).result;
assert.equal(tools.length, 27);
const catalog = (await request('tools/call', { name: 'list_rdx_catalog', arguments: {} })).result;
assert.equal(JSON.parse(catalog.content[0].text).tools.length, 25);
const invalid = (await request('tools/call', { name: 'score_web3_wallet_intelligence', arguments: { address: 'x' } })).result;
assert.equal(invalid.isError, true);

child.stdin.end(); // the client is gone, so the server must end by itself
assert.equal(await exited, 0);
clearTimeout(watchdog);
console.log(`smoke test passed on Node ${process.version}: ready after ${ready} ms, ${tools.length} tools, clean exit`);
