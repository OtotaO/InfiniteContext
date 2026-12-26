/**
 * Check the package the way a user gets it: pack it, install the tarball in an
 * empty project, then use the library with native ESM and the command through
 * the link npm creates. Unit tests run transpiled sources, so only this catches
 * a missing file, a missing dependency or an import that Node cannot resolve.
 *
 * Usage: npm run smoke:package
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const { name, version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const windows = process.platform === 'win32';
const work = mkdtempSync(path.join(os.tmpdir(), 'infinite-context-smoke-'));
const consumer = path.join(work, 'consumer');

// The commands must not pick up the key or the data of whoever runs this.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !/^(OPENAI_|INFINITE_CONTEXT_|STORAGE_BASE_PATH$)/.test(key))
);

const npm = (args, cwd) => execFileSync('npm', args, { cwd, env, stdio: ['ignore', 'inherit', 'inherit'], shell: windows });
const node = (file) => execFileSync(process.execPath, [file], { cwd: consumer, env, stdio: 'inherit' });

const LIBRARY_CHECK = `
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { InfiniteContext } from '${name}';

const basePath = mkdtempSync(path.join(os.tmpdir(), 'infinite-context-smoke-data-'));
// Counts letters: enough for a text to match itself.
const embeddingFunction = async (text) =>
  Array.from({ length: 26 }, (_, i) => 1 + text.toLowerCase().split(String.fromCharCode(97 + i)).length);
const open = async () => {
  const context = new InfiniteContext({ basePath, embeddingFunction });
  await context.initialize();
  return context;
};

try {
  const text = 'The harbour lights are blue.';
  const writer = await open();
  const id = await writer.storeContent(text);
  await writer.shutdown();

  const reader = await open();
  const results = await reader.retrieveContent(text);
  assert.equal(results[0]?.chunk.id, id);
  assert.equal(results[0].chunk.content, text);
  await reader.shutdown();
} finally {
  rmSync(basePath, { recursive: true, force: true });
}
`;

try {
  mkdirSync(consumer);
  npm(['pack', '--pack-destination', work], root);
  const tarball = readdirSync(work).find((file) => file.endsWith('.tgz'));
  assert.ok(tarball, 'npm pack produced no tarball');

  writeFileSync(path.join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  writeFileSync(path.join(consumer, 'library.js'), LIBRARY_CHECK);
  npm(['install', '--no-audit', '--no-fund', path.join(work, tarball)], consumer);
  node('library.js');

  const command = path.join(consumer, 'node_modules', '.bin', windows ? 'infinite-context.cmd' : 'infinite-context');
  const run = (...args) =>
    spawnSync(command, ['--base-path', path.join(work, 'data'), ...args], { cwd: consumer, env, encoding: 'utf8', shell: windows });

  const reported = run('--version');
  assert.equal(reported.status, 0, reported.stderr);
  assert.equal(reported.stdout.trim(), version);
  const stats = run('stats');
  assert.equal(stats.status, 0, stats.stderr);
  const keyless = run('store', 'text');
  assert.notEqual(keyless.status, 0, 'a command that cannot do its work must fail');

  // Optional dependencies are optional.
  for (const optional of ['googleapis', 'hnswlib-node']) {
    rmSync(path.join(consumer, 'node_modules', optional), { recursive: true, force: true });
  }
  node('library.js');

  console.log(`${name}@${version} installs, imports and runs.`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
