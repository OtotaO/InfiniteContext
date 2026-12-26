import { EventEmitter } from 'events';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { spawnSync } from 'child_process';
import {
  appendFileSync, existsSync, mkdtempSync, promises, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'fs';
import { InfiniteContext } from '../../src/index.js';
import { lockDirectory } from '../../src/cli/lock.js';
import {
  buildProgram,
  resolveDirectory,
  runCli,
  type CliContext,
  type CliContextSettings,
  type CliDependencies,
} from '../../src/cli/program.js';

type Fake = { [K in keyof CliContext]: jest.Mock };

function fakeContext(overrides: Partial<Fake> = {}): Fake {
  return {
    initialize: jest.fn(async () => {}),
    shutdown: jest.fn(async () => {}),
    flush: jest.fn(async () => {}),
    storeContent: jest.fn(async () => 'chunk-1'),
    retrieveContent: jest.fn(async () => []),
    summarize: jest.fn(async () => ['Brief.']),
    getMemoryStats: jest.fn(async () => ({
      totalStats: { chunkCount: 2, estimatedSizeMB: 0.5, availableStorageMB: Number.MAX_SAFE_INTEGER / (1024 * 1024) },
      domainStats: [],
      bucketStats: [],
      providerStats: [],
      unavailableProviders: [],
    })),
    checkMemory: jest.fn(async () => []),
    listMemories: jest.fn(() => ({ chunks: [], profileMemories: [], userProfiles: [] })),
    redactMemories: jest.fn(() => ({ matched: 1, changed: 1 })),
    deleteMemories: jest.fn(() => ({ matched: 1, changed: 1 })),
    exportMemories: jest.fn(() => ({ chunks: [], profileMemories: [], userProfiles: [] })),
    exportChunks: jest.fn(async (_chunks, options) => ({ path: options.outputPath, count: 0 })),
    importChunks: jest.fn(async () => ({ total: 1, succeeded: 1, failed: 0, skipped: 0, errors: [], skippedInvalidChunks: [] })),
    createBackup: jest.fn(async () => ({ id: 'backup-1', stats: { missingChunkCount: 0 } })),
    listBackups: jest.fn(async () => []),
    findLatestBackup: jest.fn(async () => ({ id: 'backup-1' })),
    recoverFromBackup: jest.fn(async () => true),
    verifyGovernanceReceipts: jest.fn(() => ({ valid: true, brokenIndex: -1, count: 3 })),
    getUnhealthyChunks: jest.fn(() => []),
    ...overrides,
  };
}

function chunk(id: string, content: string) {
  return { id, content, embedding: [], summaries: [], metadata: { id, domain: 'notes', bucketName: 'daily', tags: ['a'] } };
}

function harness(options: {
  context?: Partial<Fake>;
  env?: Record<string, string>;
  input?: string;
} = {}) {
  const context = fakeContext(options.context);
  const settings: CliContextSettings[] = [];
  const locks: string[] = [];
  const output = { out: '', err: '' };
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on('data', (data) => (output.out += data));
  stderr.on('data', (data) => (output.err += data));
  const stdin = new PassThrough();
  if (options.input !== undefined) stdin.end(options.input);
  const signals = new EventEmitter();
  const deps: CliDependencies = {
    version: '1.2.3',
    env: { OPENAI_API_KEY: 'test-key', ...options.env },
    stdin,
    stdout,
    stderr,
    signals,
    lock: async (directory) => {
      locks.push(directory);
      return async () => { locks.splice(locks.indexOf(directory), 1); };
    },
    createContext: (given) => {
      settings.push(given);
      return context as unknown as CliContext;
    },
  };
  return { context, settings, locks, output, signals, stdin, deps, run: (...args: string[]) => runCli(args, deps) };
}

describe('exit codes', () => {
  it('prints its version and help successfully', async () => {
    const version = harness();
    expect(await version.run('--version')).toBe(0);
    expect(version.output.out.trim()).toBe('1.2.3');

    const help = harness();
    expect(await help.run()).toBe(0);
    expect(help.output.out).toContain('Usage: infinite-context');
    expect(help.settings).toHaveLength(0);
  });

  it.each([
    ['store', ['store', 'x'], { storeContent: jest.fn(async () => { throw new Error('unreachable'); }) }],
    ['retrieve', ['retrieve', 'x'], { retrieveContent: jest.fn(async () => { throw new Error('unreachable'); }) }],
    ['summarize', ['summarize', 'x'], { summarize: jest.fn(async () => { throw new Error('unreachable'); }) }],
    ['stats', ['stats'], { getMemoryStats: jest.fn(async () => { throw new Error('unreachable'); }) }],
    ['alerts', ['alerts'], { checkMemory: jest.fn(async () => { throw new Error('unreachable'); }) }],
    ['verify', ['verify'], { verifyGovernanceReceipts: jest.fn(() => { throw new Error('unreachable'); }) }],
  ])('fails when %s fails, and still closes the store', async (_name, args, context) => {
    const cli = harness({ context });
    expect(await cli.run(...args)).toBe(1);
    expect(cli.output.err).toContain('Error: unreachable');
    expect(cli.context.shutdown).toHaveBeenCalledTimes(1);
  });

  it('fails when pending writes cannot be saved', async () => {
    const cli = harness({ context: { shutdown: jest.fn(async () => { throw new Error('disk full'); }) } });
    expect(await cli.run('stats')).toBe(1);
    expect(cli.output.err).toContain('not everything was saved: disk full');
    expect(cli.locks).toEqual([]);
  });

  it('does not flush a store that failed to load', async () => {
    const cli = harness({ context: { initialize: jest.fn(async () => { throw new Error('unreadable manifest'); }) } });
    expect(await cli.run('stats')).toBe(1);
    expect(cli.context.shutdown).not.toHaveBeenCalled();
    expect(cli.locks).toEqual([]);
  });

  it('rejects unknown commands and options', async () => {
    expect(await harness().run('nonsense')).toBe(1);
    expect(await harness().run('stats', '--nonsense')).toBe(1);
  });

  it.each([
    [['store', 'The', 'meeting', 'moved']],
    [['delete', '--tags', 'work,', 'old', '--yes']],
    [['export', 'a.json', 'b.json']],
    [['i', 'stats']],
  ])('refuses the surplus words of %j instead of ignoring them', async (args) => {
    const cli = harness();
    expect(await cli.run(...args)).toBe(1);
    expect(cli.output.err).toContain('too many arguments');
    expect(cli.settings).toHaveLength(0);
  });

  it('still explains a single command', async () => {
    const cli = harness();
    expect(await cli.run('help', 'list')).toBe(0);
    expect(cli.output.out).toContain('--include-expired');
  });
});

describe('option values', () => {
  it.each([
    [['store', 'x', '--tier', 'abc']],
    [['store', 'x', '--tier', '9']],
    [['store', 'x', '--tier', '1.5']],
    [['store', '']],
    [['retrieve', 'x', '-n', 'abc']],
    [['retrieve', 'x', '-n', '0']],
    [['retrieve', 'x', '-n', '5abc']],
    [['retrieve', 'x', '-s', 'abc']],
    [['retrieve', 'x', '-s', '1.5']],
    [['retrieve', 'x', '-s', '']],
    [['summarize', 'x', '--levels', 'abc']],
    [['summarize', 'x', '--levels', '4']],
    [['backup', '--max-backups', '0']],
    [['--base-path', '', 'stats']],
  ])('refuses %j before touching the store', async (args) => {
    const cli = harness();
    expect(await cli.run(...args)).toBe(1);
    expect(cli.output.err).toMatch(/Expected/);
    expect(cli.settings).toHaveLength(0);
  });

  it('passes valid values on, including zero', async () => {
    const store = harness();
    await store.run('store', 'text', '--tier', '0', '-b', 'b', '-d', 'd', '-t', ' x, y ,', '--no-summarize');
    expect(store.context.storeContent).toHaveBeenCalledWith('text', {
      bucketName: 'b',
      bucketDomain: 'd',
      metadata: { source: 'cli', tags: ['x', 'y'] },
      summarize: false,
      preferredTier: 0,
    });

    const retrieve = harness();
    await retrieve.run('retrieve', 'text', '-s', '0', '-n', '3');
    expect(retrieve.context.retrieveContent).toHaveBeenCalledWith('text', expect.objectContaining({ minScore: 0, maxResults: 3 }));
  });

  it('retrieves from a bucket name alone', async () => {
    const cli = harness({ context: { retrieveContent: jest.fn(async () => [{ chunk: chunk('c1', 'hello'), score: 0.9 }]) } });
    expect(await cli.run('retrieve', 'text', '--bucket', 'daily')).toBe(0);
    expect(cli.context.retrieveContent).toHaveBeenCalledWith(
      'text',
      expect.objectContaining({ bucketName: 'daily', bucketDomain: undefined })
    );
    expect(cli.output.out).toContain('Found 1 result.');
    expect(cli.output.out).toContain('Bucket: daily (notes)');
  });

  it('labels each summary with its level', async () => {
    const cli = harness({ context: { summarize: jest.fn(async () => ['Brief.', 'Longer.']) } });
    await cli.run('summarize', 'text', '-l', '2');
    expect(cli.context.summarize).toHaveBeenCalledWith('text', { levels: 2 });
    expect(cli.output.out).toBe('Level 1:\nBrief.\n\nLevel 2:\nLonger.\n');
  });
});

describe('configuration', () => {
  it('takes the data directory from the option, then its own variable, then STORAGE_BASE_PATH', async () => {
    const env = { INFINITE_CONTEXT_BASE_PATH: '/own', STORAGE_BASE_PATH: '/shared' };
    const base = async (given: Record<string, string>, ...args: string[]) => {
      const cli = harness({ env: given });
      await cli.run(...args, 'stats');
      return cli.settings[0].basePath;
    };
    expect(await base(env, '--base-path', '/flag')).toBe(path.resolve('/flag'));
    expect(await base(env)).toBe(path.resolve('/own'));
    expect(await base({ STORAGE_BASE_PATH: '~/data' })).toBe(path.join(os.homedir(), 'data'));
    expect(await base({})).toBe(path.join(os.homedir(), '.infinite-context'));
  });

  it('accepts global options after the command', async () => {
    const cli = harness();
    expect(await cli.run('stats', '--base-path', '/flag')).toBe(0);
    expect(cli.settings[0].basePath).toBe(path.resolve('/flag'));
  });

  it('expands only a leading ~ that stands alone', () => {
    expect(resolveDirectory('~')).toBe(os.homedir());
    expect(resolveDirectory('/a/~/b')).toBe(path.resolve('/a/~/b'));
    expect(resolveDirectory('~other')).toBe(path.resolve('~other'));
  });

  it('takes the models from options or the environment', async () => {
    const fromEnv = harness({ env: { INFINITE_CONTEXT_EMBEDDING_MODEL: 'e-env', INFINITE_CONTEXT_LLM_MODEL: 'l-env' } });
    await fromEnv.run('store', 'x');
    expect(fromEnv.settings[0]).toMatchObject({ embeddingModel: 'e-env', llmModel: 'l-env', apiKey: 'test-key' });

    const fromOptions = harness({ env: { INFINITE_CONTEXT_EMBEDDING_MODEL: 'e-env' } });
    await fromOptions.run('--embedding-model', 'e', '--llm-model', 'l', 'store', 'x');
    expect(fromOptions.settings[0]).toMatchObject({ embeddingModel: 'e', llmModel: 'l' });
  });

  it('needs an API key only where one is used', async () => {
    for (const args of [['store', 'x'], ['retrieve', 'x'], ['summarize', 'x'], ['import', 'x.json', '--embed']]) {
      const cli = harness({ env: { OPENAI_API_KEY: '' } });
      expect(await cli.run(...args)).toBe(1);
      expect(cli.output.err).toContain('OPENAI_API_KEY');
      expect(cli.settings).toHaveLength(0);
    }
    for (const args of [
      ['stats'], ['alerts'], ['list'], ['backup'], ['backups'], ['restore'], ['verify'],
      ['export', 'x.json'], ['import', 'x.json'], ['delete', '-d', 'x', '--yes'], ['redact', '-d', 'x', '--yes'],
    ]) {
      const cli = harness({ env: { OPENAI_API_KEY: '', INFINITE_CONTEXT_BASE_PATH: os.tmpdir() } });
      expect(await cli.run(...args)).toBe(0);
    }
  });
});

describe('erasure', () => {
  it.each(['redact', 'delete'])('%s needs a filter and a confirmation', async (command) => {
    const unfiltered = harness();
    expect(await unfiltered.run(command, '--yes')).toBe(1);
    expect(unfiltered.settings).toHaveLength(0);

    const unconfirmed = harness({
      context: { listMemories: jest.fn(() => ({ chunks: [chunk('c', 'x')], profileMemories: [], userProfiles: [] })) },
    });
    expect(await unconfirmed.run(command, '--domain', 'notes')).toBe(1);
    expect(unconfirmed.output.err).toContain('1 memory');
    expect(unconfirmed.output.err).toContain('--yes');
    expect(unconfirmed.context.redactMemories).not.toHaveBeenCalled();
    expect(unconfirmed.context.deleteMemories).not.toHaveBeenCalled();
  });

  it('reaches expired memories and records the reason', async () => {
    const cli = harness();
    expect(await cli.run('delete', '--user', 'u1', '--tags', 'a,b', '--reason', 'request', '--yes')).toBe(0);
    // Exactly these: the library rejects a filter that is present without a value.
    const [query, reason] = cli.context.deleteMemories.mock.calls[0];
    expect(Object.keys(query).sort()).toEqual(['includeExpired', 'tags', 'userId']);
    expect(query).toEqual({ userId: 'u1', tags: ['a', 'b'], includeExpired: true });
    expect(reason).toBe('request');
  });

  it('fails when a legal hold kept some memories', async () => {
    const cli = harness({ context: { deleteMemories: jest.fn(() => ({ matched: 3, changed: 2, held: 1 })) } });
    expect(await cli.run('delete', '--user', 'u1', '--yes')).toBe(1);
    expect(cli.output.out).toContain('Deleted 2 memories (3 matched)');
    expect(cli.output.err).toContain('1 memory on legal hold');
  });

  it('does not claim an erasure that did not reach the disk', async () => {
    const cli = harness({ context: { flush: jest.fn(async () => { throw new Error('read-only'); }) } });
    expect(await cli.run('delete', '--user', 'u1', '--yes')).toBe(1);
    expect(cli.output.out).toBe('');
  });
});

describe('data commands', () => {
  it('lists memories without letting their text control the terminal', async () => {
    const cli = harness({
      context: {
        listMemories: jest.fn(() => ({ chunks: [chunk('c1', 'red\u001b[31m\nline\u0007')], profileMemories: [], userProfiles: [] })),
      },
    });
    expect(await cli.run('list')).toBe(0);
    expect(cli.output.out).toBe('1 chunk:\n  c1  daily (notes)  red[31m line\n');
  });

  it('works out the export format and compression from the file name', async () => {
    const cli = harness();
    expect(await cli.run('export', '/tmp/memories.jsonl.gz', '--no-embeddings')).toBe(0);
    expect(cli.context.exportChunks).toHaveBeenCalledWith([], {
      outputPath: path.resolve('/tmp/memories.jsonl'),
      format: 'jsonl',
      compress: true,
      includeEmbeddings: false,
      includeSummaries: true,
    });
    expect(await harness().run('export', 'memories.txt')).toBe(1);
    expect(await harness().run('export', 'memories.csv', '--format', 'json')).toBe(1);
    expect(await harness().run('export', 'memories.json', '--format', 'xml')).toBe(1);
  });

  it('fails when an import is incomplete or a restore is refused', async () => {
    const partial = harness({
      context: { importChunks: jest.fn(async () => ({ total: 2, succeeded: 1, failed: 1, skipped: 0, errors: [new Error('bad row')], skippedInvalidChunks: [] })) },
    });
    expect(await partial.run('import', 'x.json')).toBe(1);
    expect(partial.output.err).toContain('bad row');

    const nothing = harness({
      context: {
        importChunks: jest.fn(async () => ({
          total: 1, succeeded: 0, failed: 0, skipped: 1, errors: [],
          skippedInvalidChunks: [{ index: 0, reason: 'Chunk has no string id' }],
        })),
      },
    });
    expect(await nothing.run('import', 'x.json')).toBe(1);
    expect(nothing.output.err).toContain('Skipped record 1: Chunk has no string id');

    const refused = harness({ context: { recoverFromBackup: jest.fn(async () => false) } });
    expect(await refused.run('restore', 'backup-1')).toBe(1);
    expect(refused.context.recoverFromBackup).toHaveBeenCalledWith({ backupId: 'backup-1', overwriteExisting: false });
    // Restoring must work on a store that no longer loads.
    expect(refused.context.initialize).not.toHaveBeenCalled();
  });

  it('names the backup it restores when none is given', async () => {
    const findLatestBackup = jest.fn(async () => ({ id: 'backup-7' }));
    const cli = harness({ context: { findLatestBackup } });
    expect(await cli.run('restore', '--from', '/copies', '--overwrite')).toBe(0);
    expect(cli.output).toMatchObject({ out: 'Backup restored: backup-7\n', err: '' });
    expect(findLatestBackup).toHaveBeenCalledWith(path.resolve('/copies'));
    expect(cli.context.recoverFromBackup).toHaveBeenCalledWith({
      backupId: 'backup-7', backupPath: path.resolve('/copies'), overwriteExisting: true,
    });

    const none = harness({ context: { findLatestBackup: jest.fn(async () => { throw new Error('No backup found'); }) } });
    expect(await none.run('restore')).toBe(1);
    expect(none.output.err).toContain('No backup found');
    expect(none.context.recoverFromBackup).not.toHaveBeenCalled();
  });

  it('warns about memories that cannot be read, on standard error', async () => {
    const getUnhealthyChunks = jest.fn(() => ['one', 'two', 'three', 'fo\u001bur', 'five'].map((id) => ({ id, reason: `${id} is damaged` })));
    for (const args of [['list'], ['stats'], ['backup'], ['i']]) {
      const cli = harness({ context: { getUnhealthyChunks }, input: '' });
      expect(await cli.run(...args)).toBe(0);
      expect(cli.output.err).toBe(
        'Warning: 5 memories cannot be read:\n' +
          '  one is damaged\n  two is damaged\n  three is damaged\n  and 2 more\n'
      );
      expect(cli.output.out).not.toContain('damaged');
    }

    const exported = harness({ context: { getUnhealthyChunks } });
    expect(await exported.run('export', 'x.json')).toBe(1);
    expect(exported.output.out).toContain('Exported 0 chunks');
    expect(exported.output.err).toContain('Error: The export may be incomplete: 5 memories could not be read.');
  });

  it('says what a backup lacks', async () => {
    const cli = harness({
      context: { createBackup: jest.fn(async () => ({ id: 'backup-1', stats: { missingChunkCount: 2 } })) },
    });
    expect(await cli.run('backup')).toBe(0);
    expect(cli.output).toEqual({
      out: 'Backup created: backup-1\n',
      err: 'Warning: the backup lacks 2 memories whose files are missing.\n',
    });
  });

  it('reports a broken receipt chain as a failure', async () => {
    const cli = harness({ context: { verifyGovernanceReceipts: jest.fn(() => ({ valid: false, brokenIndex: 1, count: 3 })) } });
    expect(await cli.run('verify')).toBe(1);
    expect(cli.output.err).toContain('receipt 2 of 3');
  });

  it('shows storage without a limit as unlimited', async () => {
    const cli = harness();
    await cli.run('stats');
    expect(cli.output.out).toContain('Available storage: unlimited');
  });

  it('checks memory now instead of reading alerts nobody raised yet', async () => {
    const alert = { id: 'a', type: 'bucket-size', severity: 'warning', message: 'Large bucket', details: {}, timestamp: '', acknowledged: false };
    const cli = harness({ context: { checkMemory: jest.fn(async () => [alert]) } });
    expect(await cli.run('alerts')).toBe(0);
    expect(cli.output.out).toContain('[WARNING] bucket-size: Large bucket');
  });
});

describe('interactive mode', () => {
  it('runs every piped line in order, one at a time', async () => {
    const calls: string[] = [];
    let running = 0;
    const cli = harness({
      input: 'store first\nstore "  second  "\nstore don\'t forget\nstats\n\nexit\nstore never\n',
      context: {
        storeContent: jest.fn(async (text: string) => {
          expect(++running).toBe(1);
          await new Promise((resolve) => setTimeout(resolve, 5));
          running--;
          calls.push(text);
          return 'id';
        }),
      },
    });
    expect(await cli.run('i')).toBe(0);
    expect(calls).toEqual(['first', '  second  ', "don't forget"]);
    expect(cli.output.out).toContain('Chunks: 2');
    expect(cli.context.shutdown).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['"whole text"', 'whole text'],
    ['"say "hi" now"', 'say "hi" now'],
    ['"she said "hi""', 'she said "hi"'],
    ["'it's fine'", "it's fine"],
    ['" padded "', ' padded '],
    ['"Yes" means "no"', '"Yes" means "no"'],
    ['"A", "B"', '"A", "B"'],
    ['"on"/"off"', '"on"/"off"'],
    ['"open', '"open'],
  ])('stores %s as %s', async (typed, stored) => {
    const cli = harness({ input: `store ${typed}\n` });
    expect(await cli.run('i')).toBe(0);
    expect(cli.context.storeContent).toHaveBeenCalledWith(stored, expect.anything());
  });

  it('ends at the end of the input, running a last line without a newline', async () => {
    const cli = harness({ input: 'store last' });
    expect(await cli.run('interactive')).toBe(0);
    expect(cli.context.storeContent).toHaveBeenCalledWith('last', expect.anything());
  });

  it('continues after an error and fails a piped session at the end', async () => {
    const cli = harness({ input: 'nonsense\nstore\nalerts\n' });
    expect(await cli.run('interactive')).toBe(1);
    expect(cli.output.err).toContain('Unknown command: nonsense');
    expect(cli.output.err).toContain('"store" needs some text');
    expect(cli.context.checkMemory).toHaveBeenCalled();
    expect(cli.output.err).toContain('2 commands failed');
  });
});

describe('signals', () => {
  it('saves pending writes before leaving', async () => {
    const saved: string[] = [];
    const cli = harness({
      context: {
        storeContent: jest.fn(() => {
          setImmediate(() => cli.signals.emit('SIGINT'));
          return new Promise(() => {});
        }),
        shutdown: jest.fn(async () => { saved.push('saved'); }),
      },
    });
    expect(await cli.run('store', 'x')).toBe(130);
    expect(saved).toEqual(['saved']);
    // The next one must reach the default handler, which ends the process.
    expect(cli.signals.listenerCount('SIGINT')).toBe(0);
    expect(cli.signals.listenerCount('SIGTERM')).toBe(0);
  });

  it.each([
    ['restore', ['restore', 'backup-1', '--overwrite'], 'recoverFromBackup', true],
    ['backup', ['backup'], 'createBackup', { id: 'backup-1', stats: { missingChunkCount: 0 } }],
    ['export', ['export', 'x.json'], 'exportChunks', { path: 'x.json', count: 0 }],
  ] as const)('finishes a %s before it releases the store', async (what, args, method, result) => {
    let finish = (_result: unknown) => {};
    const cli = harness({ context: { [method]: jest.fn(() => new Promise((resolve) => { finish = resolve; })) } });
    let ended = false;
    const exitCode = cli.run(...args).finally(() => { ended = true; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    cli.signals.emit('SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ended).toBe(false);
    expect(cli.locks).toHaveLength(1);
    expect(cli.context.shutdown).not.toHaveBeenCalled();
    expect(cli.output.err).toContain(`Finishing the ${what} first`);

    finish(result);
    expect(await exitCode).toBe(130);
    expect(cli.locks).toEqual([]);
  });

  it('reports a restore that fails after an interruption, and still releases the store first', async () => {
    let fail = (_error: Error) => {};
    const cli = harness({ context: { recoverFromBackup: jest.fn(() => new Promise((_, reject) => { fail = reject; })) } });
    cli.deps.lock = async (directory) => {
      cli.locks.push(directory);
      return async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        cli.locks.pop();
      };
    };
    const exitCode = cli.run('restore', 'backup-1');
    await new Promise((resolve) => setTimeout(resolve, 10));
    cli.signals.emit('SIGTERM');
    fail(new Error('disk full'));
    expect(await exitCode).toBe(143);
    expect(cli.output.err.match(/Error: disk full/g)).toHaveLength(1);
    expect(cli.locks).toEqual([]);
  });

  it('does not start a restore that was interrupted before', async () => {
    const cli = harness({
      env: { INFINITE_CONTEXT_BASE_PATH: os.tmpdir() },
      context: {
        findLatestBackup: jest.fn(async () => {
          cli.signals.emit('SIGINT');
          return { id: 'backup-1' };
        }),
      },
    });
    cli.deps.lock = async () => () => new Promise((resolve) => setTimeout(resolve, 20));
    expect(await cli.run('restore', '--overwrite')).toBe(130);
    expect(cli.context.recoverFromBackup).not.toHaveBeenCalled();
  });

  it('reports Ctrl-C at the prompt, which a terminal delivers as input', async () => {
    const cli = harness();
    Object.assign(cli.deps.stdin, { isTTY: true });
    Object.assign(cli.deps.stdout, { isTTY: true });
    const exitCode = cli.run('interactive');
    setTimeout(() => cli.stdin.write('\u0003'), 10);
    expect(await exitCode).toBe(130);
    expect(cli.context.shutdown).toHaveBeenCalledTimes(1);
  });

  it('ends an interactive session that is waiting for input', async () => {
    const cli = harness();
    const exitCode = cli.run('interactive');
    setTimeout(() => cli.signals.emit('SIGTERM'), 10);
    expect(await exitCode).toBe(143);
    expect(cli.context.shutdown).toHaveBeenCalledTimes(1);
  });
});

describe('with a real store', () => {
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(path.join(os.tmpdir(), 'ic-cli-')); });
  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  /** Runs one command the way a separate process would. */
  async function command(...args: string[]) {
    const cli = harness();
    const base = path.join(directory, 'data');
    cli.deps.lock = lockDirectory;
    cli.deps.createContext = ({ basePath }) =>
      new InfiniteContext({
        basePath,
        // Counts letters: enough for a text to match itself.
        embeddingFunction: async (text) =>
          Array.from({ length: 26 }, (_, i) => text.toLowerCase().split(String.fromCharCode(97 + i)).length),
      });
    const exitCode = await cli.run('--base-path', base, ...args);
    return { exitCode, ...cli.output };
  }

  it('stores, finds, exports, erases, backs up and restores across runs', async () => {
    const text = 'The harbour lights are blue';
    expect(await command('store', text, '-b', 'port', '-d', 'places', '-u', 'u1')).toMatchObject({ exitCode: 0, err: '' });
    expect((await command('retrieve', text, '--bucket', 'port')).out).toContain(text);
    expect((await command('list', '--user', 'u1')).out).toContain('port (places)');
    expect((await command('stats')).out).toContain('Chunks: 1');
    expect((await command('alerts')).exitCode).toBe(0);
    expect(await command('backup')).toMatchObject({ exitCode: 0, err: '' });

    const file = path.join(directory, 'out.jsonl');
    expect(await command('export', file)).toMatchObject({ exitCode: 0, err: '' });
    expect(readFileSync(file, 'utf8')).toContain(text);

    expect((await command('delete', '--user', 'u1')).exitCode).toBe(1);
    expect((await command('list')).out).toContain(text);
    expect(await command('delete', '--user', 'u1', '--yes')).toMatchObject({ exitCode: 0, out: 'Deleted 1 memory (1 matched).\n' });
    expect((await command('list')).out).toBe('0 chunks:\n');
    expect(await command('verify')).toMatchObject({ exitCode: 0, out: '2 governance receipts verified.\n' });

    expect((await command('backups')).out).toContain('1 backup found.');
    expect(await command('restore')).toMatchObject({ exitCode: 1, err: expect.stringContaining('Use --overwrite') });
    const [backup] = readdirSync(path.join(directory, 'data', 'backups'));
    expect(await command('restore', '--overwrite')).toMatchObject({ exitCode: 0, out: `Backup restored: ${backup}\n` });
    expect((await command('list')).out).toContain(text);
  });

  it('restores a store whose index is damaged', async () => {
    await command('store', 'kept');
    await command('backup');
    writeFileSync(path.join(directory, 'data', 'manifest.json'), '{');
    expect((await command('list')).exitCode).toBe(1);
    expect(await command('restore', '--overwrite')).toMatchObject({ exitCode: 0 });
    expect((await command('list')).out).toContain('kept');
  });

  it('restores a store whose memories are outside the data directory once told where', async () => {
    await command('store', 'kept elsewhere');
    const [storage, disk] = [path.join(directory, 'data', 'storage'), path.join(directory, 'disk')];
    renameSync(storage, disk);
    symlinkSync(disk, storage);
    await command('backup');
    await command('store', 'stored later');
    const refused = await command('restore', '--overwrite');
    expect(refused).toMatchObject({ exitCode: 1, err: expect.stringContaining('use --storage <dir>') });
    expect(refused.err).not.toContain('localStoragePath');
    expect(await command('restore', '--overwrite', '--storage', disk)).toMatchObject({ exitCode: 0, err: '' });
    const { out } = await command('list');
    expect(out).toContain('kept elsewhere');
    expect(out).not.toContain('stored later');
    expect(readdirSync(disk)).toHaveLength(1);
  });

  it('refuses to restore memories to a folder that it would not read them from', async () => {
    await command('store', 'kept');
    await command('backup');
    await command('store', 'stored later');
    const disk = path.join(directory, 'disk');
    expect(await command('restore', '--overwrite', '--storage', disk))
      .toMatchObject({ exitCode: 1, out: '', err: expect.stringContaining('Leave out --storage') });
    expect(existsSync(disk)).toBe(false);
    expect((await command('list')).out).toContain('stored later');
  });

  it('does not suggest an option it lacks when the folder of another provider is missing', async () => {
    await command('store', 'kept');
    const [index, archive] = [path.join(directory, 'data', 'manifest.json'), path.join(directory, 'archive')];
    const manifest = JSON.parse(readFileSync(index, 'utf8'));
    manifest.providers.push({ id: 'archive', name: 'Archive', tier: 1, type: 'local', basePath: archive });
    writeFileSync(index, JSON.stringify(manifest));
    await command('backup');
    writeFileSync(index, '{');
    rmSync(archive, { recursive: true });
    const { exitCode, err } = await command('restore', '--overwrite');
    expect(exitCode).toBe(1);
    expect(err).toContain(`The folder ${archive} of storage provider "archive" is missing. Make it available again`);
    expect(err).not.toContain('localStoragePath');
  });

  it('does not pass over a damaged memory in silence', async () => {
    await command('store', 'intact');
    await command('store', 'damaged');
    const storage = path.join(directory, 'data', 'storage');
    const [file] = readdirSync(storage).filter((name) => readFileSync(path.join(storage, name), 'utf8').includes('damaged'));
    appendFileSync(path.join(storage, file), 'x');

    const listed = await command('list');
    expect(listed).toMatchObject({ exitCode: 0, out: expect.stringContaining('1 chunk:') });
    expect(listed.err).toMatch(/^Warning: 1 memory cannot be read/);
    expect((await command('export', path.join(directory, 'out.json'))).exitCode).toBe(1);
    rmSync(path.join(storage, file));
    expect((await command('backup')).err).toContain('the backup lacks 1 memory');
  });

  it('keeps every memory when commands run at the same time', async () => {
    const results = await Promise.all(['one', 'two', 'three', 'four'].map((text) => command('store', text)));
    expect(results.map(({ exitCode }) => exitCode)).toEqual([0, 0, 0, 0]);
    expect((await command('list')).out).toContain('4 chunks:');
  });

  it('refuses a directory in use, and takes over from a process that was killed', async () => {
    const release = await lockDirectory(directory, 0);
    const lockPath = path.join(directory, 'cli.lock');
    await expect(lockDirectory(directory, 0)).rejects.toThrow(lockPath);
    await release();
    expect(existsSync(lockPath)).toBe(false);

    const { pid } = spawnSync(process.execPath, ['-e', '']);
    writeFileSync(lockPath, JSON.stringify({ pid, host: os.hostname(), id: 'gone' }));
    const releaseAgain = await lockDirectory(directory, 0);
    expect(JSON.parse(readFileSync(lockPath, 'utf8')).pid).toBe(process.pid);
    await releaseAgain();
    expect(readdirSync(directory)).toEqual([]);
  });

  it('takes over from a killed process that had the same number, as in a restarted container', async () => {
    writeFileSync(path.join(directory, 'cli.lock'), JSON.stringify({ pid: process.pid, host: os.hostname(), id: 'gone' }));
    const release = await lockDirectory(directory, 0);
    await expect(lockDirectory(directory, 0)).rejects.toThrow('Another infinite-context command');
    await release();
    expect(readdirSync(directory)).toEqual([]);
  });

  it('can be used again after the disk was full when a run wanted the lock', async () => {
    jest.spyOn(promises, 'writeFile').mockImplementationOnce(async (file) => {
      writeFileSync(file as string, '');
      throw new Error('no space left');
    });
    await expect(lockDirectory(directory, 0)).rejects.toThrow('no space left');
    const release = await lockDirectory(directory, 0);
    await release();
    expect(readdirSync(directory)).toEqual([]);
  });

  it('can be used again after a run was killed while it wrote the lock', async () => {
    const killed = new Promise<void>((resolve) => {
      jest.spyOn(promises, 'writeFile').mockImplementationOnce((file) => {
        writeFileSync(file as string, '');
        resolve();
        return new Promise(() => { /* It gets no further. */ });
      });
    });
    void lockDirectory(directory, 0);
    await killed;
    const release = await lockDirectory(directory, 0);
    await release();
    expect(existsSync(path.join(directory, 'cli.lock'))).toBe(false);
  });

  it('gives a stale lock to one of several runs that want it', async () => {
    const { pid } = spawnSync(process.execPath, ['-e', '']);
    for (let round = 0; round < 10; round++) {
      writeFileSync(path.join(directory, 'cli.lock'), JSON.stringify({ pid, host: os.hostname(), id: 'gone' }));
      let holders = 0;
      await Promise.all(Array.from({ length: 8 }, async () => {
        const release = await lockDirectory(directory);
        expect(++holders).toBe(1);
        await new Promise((resolve) => setTimeout(resolve, 1));
        holders--;
        await release();
      }));
    }
    expect(readdirSync(directory)).toEqual([]);
  });

  it('names both files when a run was killed while it removed a stale lock', async () => {
    const { pid } = spawnSync(process.execPath, ['-e', '']);
    const lockPath = path.join(directory, 'cli.lock');
    for (const file of [lockPath, `${lockPath}.takeover`]) {
      writeFileSync(file, JSON.stringify({ pid, host: os.hostname(), id: 'gone' }));
    }
    await expect(lockDirectory(directory, 0)).rejects.toThrow(`delete ${lockPath} and ${lockPath}.takeover.`);
  });
});

it('documents every command in its help', () => {
  const names = buildProgram(harness().deps).commands.map((command) => command.name());
  expect(names).toEqual([
    'store', 'retrieve', 'summarize', 'stats', 'alerts', 'list', 'redact', 'delete', 'backup', 'backups',
    'restore', 'export', 'import', 'verify', 'interactive',
  ]);
  for (const command of buildProgram(harness().deps).commands) expect(command.description()).not.toBe('');
});
