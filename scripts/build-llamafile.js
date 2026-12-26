#!/usr/bin/env node

/**
 * Package the command line and its dependencies as one executable file.
 *
 * The result is a POSIX shell script followed by a compressed archive. On its
 * first run it unpacks the archive into the user's cache directory, then hands
 * over to the Node.js that is installed on the machine. It contains no Node.js
 * and no language model. See docs/LLAMAFILE.md.
 *
 * Usage: npm run build:llamafile   (compiles first, then runs this script)
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = path.join(root, 'build', 'infinite-context');
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

if (process.platform === 'win32') {
  throw new Error('The executable is a POSIX shell script: build it on Linux, macOS or WSL.');
}
if (!existsSync(path.join(root, 'dist', 'cli.js'))) {
  throw new Error('dist/cli.js is missing. Run "npm run build" first.');
}

/** The script in front of the archive. The archive starts right after it. */
function launcher(digest) {
  const script = (archiveLine) => `#!/bin/sh
# InfiniteContext ${manifest.version}: a shell script followed by a gzipped tar archive.
set -eu

if ! command -v node >/dev/null 2>&1; then
  echo "infinite-context: Node.js 20 or newer is required." >&2
  exit 127
fi
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)'; then
  echo "infinite-context: Node.js 20 or newer is required, found $(node --version)." >&2
  exit 1
fi

cache="\${XDG_CACHE_HOME:-$HOME/.cache}/infinite-context"
app="$cache/${digest}"
if [ ! -f "$app/dist/cli.js" ]; then
  (umask 077 && mkdir -p "$cache")
  # Unpack beside the final location, so that an interrupted run never leaves
  # a half-unpacked application in it.
  unpacked="$(mktemp -d "$cache/unpack.XXXXXX")"
  trap 'rm -rf "$unpacked" "$unpacked.old"' EXIT
  tail -n +${archiveLine} "$0" | tar -xzf - -C "$unpacked"
  # Another run may have finished first and be using its copy. That one stays:
  # a rename, unlike mv, fails if the target is a directory with content.
  node -e '
    const fs = require("fs");
    const [unpacked, app] = process.argv.slice(1);
    const install = () => {
      try {
        fs.renameSync(unpacked, app);
      } catch (error) {
        if (!fs.existsSync(app + "/dist/cli.js")) throw error;
      }
    };
    try {
      install();
    } catch {
      // What is there is incomplete, unless another run has just moved it away.
      try { fs.renameSync(app, unpacked + ".old"); } catch {}
      install();
    }
  ' "$unpacked" "$app"
  rm -rf "$unpacked" "$unpacked.old"
  trap - EXIT
fi

exec node "$app/dist/cli.js" "$@"
`;
  return script(script('0').split('\n').length);
}

const work = mkdtempSync(path.join(os.tmpdir(), 'infinite-context-build-'));
try {
  const stage = path.join(work, 'app');
  mkdirSync(stage);
  cpSync(path.join(root, 'dist'), path.join(stage, 'dist'), { recursive: true });
  cpSync(path.join(root, 'package-lock.json'), path.join(stage, 'package-lock.json'));

  // Development scripts do not apply inside the bundle, and the command line
  // has no Google Drive support, whose client is far larger than all the rest.
  const { scripts: _scripts, ...bundled } = manifest;
  const { googleapis: _googleapis, ...optionalDependencies } = manifest.optionalDependencies;
  writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ ...bundled, optionalDependencies }, null, 2));

  console.log('Installing the locked runtime dependencies...');
  execFileSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: stage, stdio: 'inherit' });

  console.log('Packing...');
  const archive = path.join(work, 'app.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', stage, '.'], {
    stdio: 'inherit',
    // Keeps macOS from adding its resource-fork files.
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  });
  const payload = readFileSync(archive);
  const digest = createHash('sha256').update(payload).digest('hex').slice(0, 16);

  mkdirSync(path.dirname(output), { recursive: true });
  // Replaced rather than overwritten: a running copy keeps its own file.
  rmSync(output, { force: true });
  writeFileSync(output, Buffer.concat([Buffer.from(launcher(digest)), payload]), { mode: 0o755 });

  const reported = execFileSync(output, ['--version'], {
    encoding: 'utf8',
    env: { ...process.env, XDG_CACHE_HOME: path.join(work, 'cache') },
  }).trim();
  if (reported !== manifest.version) {
    throw new Error(`The executable reports version ${reported} instead of ${manifest.version}.`);
  }

  console.log(`Built and checked ${output} (${(payload.length / (1024 * 1024)).toFixed(1)} MB)`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
