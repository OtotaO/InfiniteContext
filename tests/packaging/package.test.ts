import { spawnSync } from 'child_process';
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
