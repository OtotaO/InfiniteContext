import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import ts from 'typescript';
import { InfiniteContext, LocalStorageProvider, StorageTier } from '../../src/index.js';

const root = path.resolve(__dirname, '../..');

/** The executable entry point, which only runs as a process of its own. */
describe('src/cli.ts', () => {
  let directory: string;
  let base: string;

  beforeAll(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), 'ic-process-'));
    base = path.join(directory, 'data');
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ type: 'module', version: '1.2.3' }));
    symlinkSync(path.join(root, 'node_modules'), path.join(directory, 'node_modules'));
    for (const file of (readdirSync(path.join(root, 'src'), { recursive: true }) as string[]).filter((name) => name.endsWith('.ts'))) {
      const { outputText } = ts.transpileModule(readFileSync(path.join(root, 'src', file), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      const output = path.join(directory, 'dist', file.replace(/\.ts$/, '.js'));
      mkdirSync(path.dirname(output), { recursive: true });
      writeFileSync(output, outputText);
    }
  });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  const run = (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [path.join(directory, 'dist/cli.js'), '--base-path', base, ...args],
      { cwd: directory, encoding: 'utf8' }
    );
    return { status, stdout, stderr };
  };

  it('prints problems that a command gets past as warnings, on standard error', async () => {
    const context = new InfiniteContext({ basePath: base, embeddingFunction: async (text) => [text.length, 1] });
    await context.initialize({ initializeCategorizer: false });
    await context.storeContent('first', { summarize: false });
    const older = await context.createBackup();
    await context.storeContent('second', { summarize: false });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const newer = await context.createBackup();
    await context.shutdown();
    expect(run('list')).toMatchObject({ status: 0, stderr: '' });
    writeFileSync(path.join(base, 'backups', newer.id, 'metadata.json'), '{');

    const problem = `Backup ${newer.id} has damaged metadata\n`;
    expect(run('backups')).toMatchObject({ status: 0, stdout: expect.stringContaining('1 backup found.'), stderr: `Warning: A backup was left out of the list: ${problem}` });
    expect(run('restore', '--overwrite')).toEqual({
      status: 0,
      stdout: `Backup restored: ${older.id}\n`,
      stderr: `Warning: Recovering from ${older.id}, because the newer ${newer.id} cannot be used: ${problem}`,
    });
    // An error that ends the command is printed once, by the command.
    expect(run('restore', newer.id, '--overwrite')).toEqual({
      status: 1, stdout: '', stderr: `Error: Recovery failed: Backup ${newer.id} has damaged metadata\n`,
    });
  });

  it('restores a damaged index without a second copy of memories that are on another disk', async () => {
    const store = path.join(directory, 'damaged');
    const disk = path.join(directory, 'disk');
    // Memories meant for the cloud go to the second provider.
    const archive = Object.assign(new LocalStorageProvider(disk, { id: 'archive' }), { getTier: () => StorageTier.CLOUD });
    const open = async () => {
      const context = new InfiniteContext({
        basePath: store, embeddingFunction: async (text) => [text.length, 1], storageProviders: [archive],
      });
      await context.initialize({ initializeCategorizer: false });
      return context;
    };
    const first = await open();
    await first.storeContent('archived memory', { summarize: false, preferredTier: StorageTier.CLOUD });
    const { id } = await first.createBackup();
    await first.storeContent('stored later', { summarize: false, preferredTier: StorageTier.CLOUD });
    await first.shutdown();
    writeFileSync(path.join(store, 'manifest.json'), '{');

    expect(run('--base-path', store, 'restore', '--overwrite')).toEqual({
      status: 0,
      stdout: `Backup restored: ${id}\n`,
      stderr: expect.stringContaining(`Warning: Files in ${disk} were left alone: 1 of them`),
    });
    const second = await open();
    expect(second.listMemories().chunks.map(({ content }) => content)).toEqual(['archived memory']);
    expect(second.deleteMemories({}).changed).toBe(1);
    await second.shutdown();
    rmSync(path.join(store, 'backups'), { recursive: true });
    const copies = [store, disk]
      .flatMap((dir) => readdirSync(dir, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile() && readFileSync(path.join(entry.parentPath, entry.name), 'utf8').includes('archived memory'));
    expect(copies).toEqual([]);
  });
});
