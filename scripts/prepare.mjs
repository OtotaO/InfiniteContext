/**
 * Install the git hooks after `npm install` in a development checkout.
 *
 * Hooks are a convenience: an install from a source archive, in a container
 * without git or without dev dependencies must succeed without them.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const lefthook = fileURLToPath(new URL('../node_modules/lefthook/bin/index.js', import.meta.url));

if (!process.env.CI && existsSync(`${root}/.git`) && existsSync(lefthook)) {
  const { status } = spawnSync(process.execPath, [lefthook, 'install'], { cwd: root, stdio: 'inherit' });
  if (status !== 0) console.warn('Git hooks were not installed. Run "npx lefthook install" to retry.');
}
