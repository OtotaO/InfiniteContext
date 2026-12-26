import { spawn, spawnSync } from 'child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { builtinModules } from 'module';
import os from 'os';
import path from 'path';

const root = path.resolve(__dirname, '../..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const manifest = JSON.parse(read('package.json'));

function filesUnder(directory: string, extensions: string[]): string[] {
  return (readdirSync(path.join(root, directory), { recursive: true }) as string[])
    .filter((file) => extensions.includes(path.extname(file)))
    .map((file) => path.join(directory, file));
}

function importedPackages(source: string): string[] {
  const specifiers = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]|^import\s+['"]([^'"]+)['"]/gm)]
    .map((match) => match[1] ?? match[2] ?? match[3]);
  return specifiers
    .filter((name) => !name.startsWith('.') && !name.startsWith('node:'))
    .map((name) => name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/'))
    .filter((name) => !builtinModules.includes(name));
}

describe('package.json', () => {
  it('declares exactly the packages that src imports', () => {
    const imported = new Set(filesUnder('src', ['.ts']).flatMap((file) => importedPackages(read(file))));
    const declared = Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies });
    expect(declared.sort()).toEqual([...imported].sort());
  });

  it('agrees with the lockfile', () => {
    const locked = JSON.parse(read('package-lock.json')).packages[''];
    for (const field of ['name', 'version', 'dependencies', 'optionalDependencies', 'devDependencies', 'bin', 'engines']) {
      expect(locked[field]).toEqual(manifest[field]);
    }
  });

  it('publishes only build output, compiled from sources that exist', () => {
    expect(manifest.files).toEqual(['dist']);
    for (const file of [manifest.main, manifest.types, manifest.bin['infinite-context'], ...Object.values(manifest.exports['.'])]) {
      const source = path.normalize(file as string).replace(/^dist/, 'src').replace(/(\.d\.ts|\.js)$/, '.ts');
      expect(read(source)).toBeTruthy();
    }
    expect(read('src/cli.ts').startsWith('#!/usr/bin/env node\n')).toBe(true);
  });

  it('defines every npm script that the documentation, examples, hooks and CI use', () => {
    const files = [
      'README.md', 'lefthook.yml', '.github/workflows/ci.yml', 'package.json',
      ...filesUnder('docs', ['.md']), ...filesUnder('examples', ['.ts']), ...filesUnder('scripts', ['.js', '.mjs']),
    ];
    const missing = files.flatMap((file) =>
      [...read(file).matchAll(/\bnpm run ([a-z][\w:-]*)/g)]
        .filter(([, script]) => !(script in manifest.scripts))
        .map(([, script]) => `${file}: ${script}`)
    );
    expect(missing).toEqual([]);
  });
});

describe('the prepare script', () => {
  let checkout: string;

  beforeEach(() => {
    checkout = mkdtempSync(path.join(os.tmpdir(), 'ic-prepare-'));
    mkdirSync(path.join(checkout, 'scripts'));
    cpSync(path.join(root, 'scripts/prepare.mjs'), path.join(checkout, 'scripts/prepare.mjs'));
  });
  afterEach(() => rmSync(checkout, { recursive: true, force: true }));

  const prepare = () => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.CI;
    return spawnSync(process.execPath, ['scripts/prepare.mjs'], { cwd: checkout, env, encoding: 'utf8' });
  };
  const installLefthook = (source: string) => {
    mkdirSync(path.join(checkout, 'node_modules/lefthook/bin'), { recursive: true });
    writeFileSync(path.join(checkout, 'node_modules/lefthook/bin/index.js'), source);
  };

  it('does nothing without git or without lefthook', () => {
    expect(prepare().status).toBe(0);
    installLefthook('console.log("installed")');
    expect(prepare()).toMatchObject({ status: 0, stdout: '' });
    rmSync(path.join(checkout, 'node_modules'), { recursive: true });
    mkdirSync(path.join(checkout, '.git'));
    expect(prepare()).toMatchObject({ status: 0, stdout: '' });
  });

  it('installs the hooks in a checkout, and survives a failure', () => {
    mkdirSync(path.join(checkout, '.git'));
    installLefthook('console.log(process.argv[2])');
    expect(prepare()).toMatchObject({ status: 0, stdout: 'install\n' });
    installLefthook('process.exit(1)');
    expect(prepare().status).toBe(0);
  });
});

describe('the single-file executable', () => {
  let checkout: string;
  let executable: string;
  let digest: string;

  /** Runs the executable with its own cache and some commands replaced by scripts. */
  const run = (cache: string, delay = 0) =>
    new Promise<{ status: number | null; output: string }>((resolve) => {
      const child = spawn(executable, ['--version'], {
        env: {
          ...process.env,
          XDG_CACHE_HOME: path.join(checkout, cache),
          PATH: `${path.join(checkout, 'bin')}:${process.env.PATH}`,
          RM_DELAY: String(delay),
        },
      });
      let output = '';
      for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (output += data));
      child.on('close', (status) => resolve({ status, output }));
    });
  const replaceCommand = (name: string, script: string) =>
    writeFileSync(path.join(checkout, 'bin', name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });

  beforeAll(() => {
    checkout = mkdtempSync(path.join(os.tmpdir(), 'ic-executable-'));
    for (const name of ['scripts', 'dist', 'bin']) mkdirSync(path.join(checkout, name));
    for (const name of ['scripts/build-llamafile.js', 'package.json', 'package-lock.json']) {
      cpSync(path.join(root, name), path.join(checkout, name));
    }
    // Loads a part of itself late, as the command line does.
    writeFileSync(path.join(checkout, 'dist/late.js'), `export default ${JSON.stringify(manifest.version)};`);
    writeFileSync(
      path.join(checkout, 'dist/cli.js'),
      'await new Promise((resolve) => setTimeout(resolve, 100)); console.log((await import("./late.js")).default);'
    );
    replaceCommand('npm', 'exit 0');
    const built = spawnSync(process.execPath, ['scripts/build-llamafile.js'], {
      cwd: checkout,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${path.join(checkout, 'bin')}:${process.env.PATH}` },
    });
    expect(built).toMatchObject({ status: 0, stderr: '' });
    executable = path.join(checkout, 'build/infinite-context');
    [digest] = /(?<=infinite-context"\napp="\$cache\/)\w+/.exec(readFileSync(executable, 'latin1'))!;
    // Slow and out of step, so that a run that removes the copy of another is caught.
    replaceCommand('rm', 'sleep "$RM_DELAY"; PATH=/bin:/usr/bin rm "$@"; sleep 0.3');
  });
  afterAll(() => rmSync(checkout, { recursive: true, force: true }));

  const ok = { status: 0, output: `${manifest.version}\n` };

  it('survives several first runs at the same time', async () => {
    // The second one would still remove files when the first one starts.
    const delays = [0, 0.45];
    expect(await Promise.all(delays.map((delay) => run('new', delay)))).toEqual(delays.map(() => ok));
    expect(readdirSync(path.join(checkout, 'new/infinite-context'))).toEqual([digest]);
  });

  it('replaces an incomplete copy', async () => {
    const cache = path.join(checkout, 'damaged/infinite-context');
    mkdirSync(path.join(cache, digest, 'dist'), { recursive: true });
    writeFileSync(path.join(cache, digest, 'dist/late.js'), '');
    expect(await run('damaged')).toEqual(ok);
    expect(readdirSync(cache)).toEqual([digest]);
  });
});
