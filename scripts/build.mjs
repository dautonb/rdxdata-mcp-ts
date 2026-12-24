/**
 * Builds dist/:
 *   cli.js          the program that `npx @rdxdata/mcp-server` runs (one ESM file)
 *   index.js        library entry for `import`
 *   cjs/index.js    library entry for `require`
 *   *.d.ts          type declarations for both
 *
 * All dependencies are bundled. `npx` therefore downloads one small package instead of the ~90 packages behind the MCP
 * SDK, which makes the first start fast and leaves no third-party install step on the user's machine.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const require = createRequire(import.meta.url);
process.chdir(root);
rmSync(dist, { recursive: true, force: true });

const shared = {
  bundle: true,
  platform: 'node',
  target: 'node18',
  legalComments: 'none', // full licence texts are written to THIRD_PARTY_LICENSES.txt below
  metafile: true,
  logLevel: 'warning',
};
const esm = await build({
  ...shared,
  entryPoints: { cli: 'src/cli.ts', index: 'src/index.ts' },
  outdir: 'dist',
  format: 'esm',
  splitting: true,
  chunkNames: 'chunk-[hash]',
});
const cjs = await build({ ...shared, entryPoints: ['src/index.ts'], outfile: 'dist/cjs/index.js', format: 'cjs' });
writeFileSync('dist/cjs/package.json', '{"type":"commonjs"}\n');

const cli = path.join(dist, 'cli.js');
writeFileSync(cli, `#!/usr/bin/env node\n${readFileSync(cli, 'utf8')}`);
chmodSync(cli, 0o755);

// Type declarations: only the files that index.d.ts needs, so that no type of a bundled package is referenced.
const types = path.join(root, 'node_modules', '.cache', 'rdx-types');
rmSync(types, { recursive: true, force: true });
execFileSync(
  process.execPath,
  [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json', '--declaration', '--emitDeclarationOnly', '--outDir', types],
  { stdio: 'inherit' },
);
const queue = ['index.d.ts'];
const done = new Set();
while (queue.length > 0) {
  const file = queue.pop();
  if (done.has(file)) continue;
  done.add(file);
  const source = path.join(types, 'src', file);
  for (const [, specifier] of readFileSync(source, 'utf8').matchAll(/from ['"]([^'"]+)['"]/g)) {
    if (!specifier.startsWith('.')) throw new Error(`${file} exposes a type of the bundled package "${specifier}"`);
    queue.push(path.posix.join(path.posix.dirname(file), specifier.replace(/\.js$/, '.d.ts')));
  }
  for (const target of [path.join(dist, file), path.join(dist, 'cjs', file)]) {
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
}

// Licences of everything that ended up in the bundles.
const packages = new Map();
for (const input of [...Object.keys(esm.metafile.inputs), ...Object.keys(cjs.metafile.inputs)]) {
  const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
  if (match) packages.set(match[1], JSON.parse(readFileSync(path.join(match[1], 'package.json'), 'utf8')));
}
const notices = [...packages.entries()]
  .sort(([, a], [, b]) => a.name.localeCompare(b.name))
  .map(([directory, info]) => {
    const file = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license', 'LICENCE'].map((n) => path.join(directory, n)).find(existsSync);
    if (!file) throw new Error(`no licence file found for ${info.name}`);
    return `${info.name} ${info.version} (${info.license})\n\n${readFileSync(file, 'utf8').trim()}\n`;
  });
writeFileSync('dist/THIRD_PARTY_LICENSES.txt', `This package contains code of the following projects.\n\n${notices.join(`\n${'-'.repeat(80)}\n\n`)}`);

const size = (file) => `${Math.round(readFileSync(path.join(dist, file)).length / 1024)} KB`;
console.log(`dist/ ready: ${packages.size} packages bundled, cjs/index.js ${size('cjs/index.js')}`);
