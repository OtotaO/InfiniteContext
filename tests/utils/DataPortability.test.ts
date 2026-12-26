import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import { MemoryManager } from '../../src/core/MemoryManager.js';
import { Chunk, DeletionStatus, RetentionPolicy, StorageTier } from '../../src/core/types.js';
import { SummarizationEngine } from '../../src/summarization/SummarizationEngine.js';
import {
  ExportFormat,
  exportChunks,
  importChunks,
  ImportOptions,
  ImportProgress,
} from '../../src/utils/DataPortability.js';
import { errorHandler } from '../../src/utils/ErrorHandler.js';
import { calculateChunkHash, matchesHash, verifyChunk } from '../../src/utils/IntegrityVerifier.js';
import { deleteChunkMarker, redactChunk } from '../../src/utils/MemorySafety.js';
import { FakeProvider, filesContaining } from '../core/helpers.js';

let dir: string;
let manager: MemoryManager;
const embeddingFunction = async (text: string) => [text.length, 1];

async function openStore(name: string): Promise<MemoryManager> {
  const store = new MemoryManager({ basePath: path.join(dir, name), embeddingFunction });
  await store.initialize();
  return store;
}

beforeAll(() => { errorHandler.configure({ console: false }); });
afterAll(() => { errorHandler.configure({ console: true }); });
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ic-port-'));
  manager = await openStore('store');
});
afterEach(async () => {
  jest.restoreAllMocks();
  await manager.shutdown().catch(() => {});
  await fs.rm(dir, { recursive: true, force: true });
});

function chunk(id: string, content = `content of ${id}`, metadata: Record<string, unknown> = {}): Chunk {
  return {
    id,
    content,
    embedding: [0.25, -1.5e-7],
    metadata: {
      id, timestamp: '2026-01-02T03:04:05.000Z', domain: 'notes', source: 'test', tags: ['t'], bucketName: 'inbox', ...metadata,
    },
    summaries: [{ level: 1, content: `summary of ${id}`, concepts: ['x'] }],
    memory: { weight: 1.5, lastAccessedAt: '2026-01-03T00:00:00.000Z', accessCount: 4, decayRate: 0.02 },
  };
}

const file = (name: string) => path.join(dir, name);
const importInto = (inputPath: string, options: Partial<ImportOptions> = {}) =>
  importChunks({ inputPath, memoryManager: manager, ...options });
const reasons = (result: { skippedInvalidChunks: Array<{ reason: string }> }) =>
  result.skippedInvalidChunks.map(({ reason }) => reason);
const blobText = async () => {
  const storage = path.join(dir, 'store', 'storage');
  return (await Promise.all((await fs.readdir(storage)).map(name => fs.readFile(path.join(storage, name), 'utf-8')))).join('\n');
};

const awkward = [
  chunk('plain'),
  chunk('commas, "quotes"', 'a, "b"\r\nline two\n\n"", |pipes| and: colons\r', {
    domain: 'a,b', source: '=1+1', tags: ['x|y', 'p,q', '"'], userId: 'u1', expiresAt: '2999-01-01T00:00:00.000Z',
    sensitivity: 'restricted', nested: { deep: ['\n', null, 1.5] },
  }),
  { ...chunk('unicode', '\u{1F600} \u05E9\u05DC\u05D5\u05DD \u2028', { source: '' }),
    summaries: [{ level: 1, content: 'time: 10:30 a||b', concepts: ['c,d'] }, { level: 2, content: 'half \ud83d', concepts: [] }] },
];

describe('round trip', () => {
  const formats = Object.values(ExportFormat).flatMap(format => [[format, false], [format, true]] as const);

  it.each(formats)('keeps every field in %s (compressed: %s)', async (format, compress) => {
    const before = structuredClone(awkward);
    const exported = await exportChunks(awkward, { outputPath: file(`out.${format}`), compress });
    expect(awkward).toEqual(before);
    expect(exported).toMatchObject({ format, count: 3, compressed: compress, path: file(`out.${format}${compress ? '.gz' : ''}`) });
    const stat = await fs.stat(exported.path);
    expect(stat.size).toBe(exported.size);
    expect(stat.mode & 0o777).toBe(0o600);

    const options = { inputPath: exported.path };
    const { chunks, ...result } = await importChunks({ ...options, dryRun: true });
    expect(result).toMatchObject({ total: 3, succeeded: 3, skipped: 0, failed: 0, insertedChunkIds: [] });
    expect(chunks!.map(({ metadata: { source, ...metadata }, ...rest }) => ({ ...rest, metadata: { ...metadata, source: source === 'import' ? '' : source } })))
      .toEqual(before);
    expect((await fs.readdir(dir)).sort()).toEqual([path.basename(exported.path), 'store']);
  });

  it('imports the default export into a store that survives a restart', async () => {
    const { path: inputPath } = await exportChunks([chunk('a'), chunk('b')], { outputPath: file('out.jsonl') });
    const result = await importInto(inputPath);
    expect(result).toMatchObject({ succeeded: 2, insertedChunkIds: ['a', 'b'], errors: [] });
    await manager.shutdown();
    manager = await openStore('store');
    const found = manager.findChunk('b')!;
    expect(found.bucket.getName()).toBe('inbox');
    expect(found.chunk.memory?.weight).toBe(1.5);
    expect(verifyChunk(await manager.retrieveChunk('b')).isValid).toBe(true);
  });

  it('exports a hash that verifies even when parts are left out, and can rebuild them', async () => {
    const { path: inputPath } = await exportChunks([chunk('a')], {
      outputPath: file('out.json'), includeEmbeddings: false, includeSummaries: false,
    });
    const [exported] = JSON.parse(await fs.readFile(inputPath, 'utf-8')) as Chunk[];
    expect(exported).toMatchObject({ embedding: [], summaries: [] });
    expect(matchesHash(exported, exported.metadata.hash as string)).toBe(true);

    expect(reasons(await importInto(inputPath))).toEqual([expect.stringContaining('missing a valid embedding')]);
    const result = await importInto(inputPath, {
      generateEmbeddings: true, embeddingFunction, generateSummaries: true, summarizationEngine: new SummarizationEngine(),
    });
    expect(result).toMatchObject({ succeeded: 1, errors: [] });
    expect(manager.findChunk('a')!.chunk.embedding).toEqual([chunk('a').content.length, 1]);
    expect(manager.findChunk('a')!.chunk.summaries.length).toBeGreaterThan(0);
  });

  it('replaces lone surrogates that CSV cannot hold before hashing', async () => {
    const { path: inputPath } = await exportChunks([chunk('a', 'cut \ud83d', { source: 'cut \ud83d' })], { outputPath: file('out.csv') });
    const { chunks, skipped } = await importChunks({ inputPath, dryRun: true });
    expect(skipped).toBe(0);
    expect(chunks![0]).toMatchObject({ content: 'cut \uFFFD', metadata: { source: 'cut \ud83d' } });
  });
});

describe('export', () => {
  it('filters by bucket and domain, and leaves out deleted chunks by default', async () => {
    const chunks = [chunk('a'), chunk('b', 'b', { bucketName: 'other' }), chunk('c', 'c', { domain: 'else' }),
      deleteChunkMarker(chunk('d')), redactChunk(chunk('e'))];
    const ids = async (options: object) => {
      const { path: out } = await exportChunks(chunks, { outputPath: file('out.json'), ...options });
      return (JSON.parse(await fs.readFile(out, 'utf-8')) as Chunk[]).map(({ id }) => id);
    };
    expect(await ids({ bucketName: 'inbox', bucketDomain: 'notes' })).toEqual(['a', 'e']);
    expect(await ids({ bucketName: 'inbox', bucketDomain: 'notes', includeDeleted: true })).toEqual(['a', 'd', 'e']);
    expect(await ids({ filter: ({ id }: Chunk) => id === 'zzz' })).toEqual([]);
  });

  it('compresses a file named .gz unless told not to, so that it can be imported', async () => {
    const outputPath = file('out.json.gz');
    expect(await exportChunks([chunk('a')], { outputPath })).toMatchObject({ path: outputPath, format: 'json', compressed: true });
    expect((await importInto(outputPath)).insertedChunkIds).toEqual(['a']);
    expect(await exportChunks([chunk('a')], { outputPath, compress: false })).toMatchObject({ path: outputPath, compressed: false });
    expect(JSON.parse(await fs.readFile(outputPath, 'utf-8'))).toHaveLength(1);
  });

  it('leaves an existing file alone when it fails', async () => {
    await fs.writeFile(file('out.json'), 'earlier export');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(exportChunks([chunk('a', 'a', { circular })], { outputPath: file('out.json') })).rejects.toThrow();
    await expect(exportChunks([], { outputPath: file('out.json'), format: 'xml' as ExportFormat })).rejects.toThrow('Unsupported');
    expect(await fs.readFile(file('out.json'), 'utf-8')).toBe('earlier export');
  });
});

describe('reading files', () => {
  it('requires a store or an explicit dry run', async () => {
    await fs.writeFile(file('in.json'), '[]');
    await expect(importChunks({ inputPath: file('in.json') })).rejects.toThrow('memoryManager is required');
  });

  it('reads the CSV of earlier versions', async () => {
    await fs.writeFile(file('old.csv'), [
      'id,content,domain,timestamp,source,tags,embedding,summaries',
      'a,"one, ""two""\nthree",notes,2026-01-02T03:04:05.000Z,cli,x|y,0.5|1,1:time: 10:30||0:short',
      'b,plain,notes,2026-01-02T03:04:05.000Z,,,1|2,',
      'c,shifted,no,tes,2026-01-02T03:04:05.000Z,,,1|2,',
    ].join('\n'));
    const { chunks, skippedInvalidChunks } = await importChunks({ inputPath: file('old.csv'), dryRun: true });
    expect(chunks).toMatchObject([
      {
        id: 'a', content: 'one, "two"\nthree', embedding: [0.5, 1], metadata: { source: 'cli', tags: ['x', 'y'] },
        summaries: [{ level: 1, content: 'time: 10:30' }, { level: 0, content: 'short' }],
      },
      { id: 'b', content: 'plain', metadata: { source: 'import', tags: [] }, summaries: [] },
    ]);
    expect(skippedInvalidChunks).toEqual([{ chunkId: undefined, index: 2, line: 5, reason: 'Row has 9 fields, expected 8' }]);
  });

  it('maps CSV columns by name and accepts a byte order mark and blank lines', async () => {
    await fs.writeFile(file('in.csv'), '\uFEFFcontent,embedding,id,metadata\r\n"hello","[1,2]","a","{}"\r\n\r\nx,[1],b,not json\r\n"open');
    const result = await importChunks({ inputPath: file('in.csv'), dryRun: true });
    expect(result.chunks).toMatchObject([{ id: 'a', content: 'hello', embedding: [1, 2] }]);
    expect(result.skippedInvalidChunks.map(({ line, reason }) => [line, reason])).toEqual([
      [4, 'Column "metadata" is not valid JSON'],
      [5, 'A quoted field is never closed'],
    ]);
    await fs.writeFile(file('in.csv'), 'name,text\na,b');
    await expect(importChunks({ inputPath: file('in.csv'), dryRun: true })).rejects.toThrow('no id or content column');
  });

  it('reports a bad JSONL line without quoting it, and imports the others', async () => {
    await fs.writeFile(file('in.jsonl'), [JSON.stringify(chunk('a')), 'private text', '', JSON.stringify(chunk('b'))].join('\r\n'));
    const result = await importInto(file('in.jsonl'));
    expect(result).toMatchObject({ total: 3, succeeded: 2, insertedChunkIds: ['a', 'b'] });
    expect(result.skippedInvalidChunks).toEqual([{ chunkId: undefined, index: 1, line: 2, reason: 'The line is not valid JSON' }]);
  });

  it.each([
    ['in.json', '{"chunks":[]}', 'must contain a JSON array'],
    ['in.json', '["private text"', 'not valid JSON'],
    ['in.json', Buffer.from([0x22, 0xff, 0x22]), 'not valid UTF-8'],
    ['in.txt', '[]', 'Unsupported import format'],
    ['missing/in.json', undefined, 'not found'],
  ])('rejects %s holding %s', async (name, data, message) => {
    if (data !== undefined) await fs.writeFile(file(name), data);
    const error = await importInto(file(name)).catch(e => e);
    expect(error.message).toContain(message);
    expect(error.message).not.toContain('private');
  });

  it('decompresses in memory: no temporary file, and nothing imported from a truncated one', async () => {
    await fs.writeFile(file('in.jsonl.gz.temp'), 'user file');
    const data = gzipSync(JSON.stringify(chunk('a')) + '\n' + JSON.stringify(chunk('b')));
    await fs.writeFile(file('in.jsonl.gz'), data.subarray(0, data.length - 12));
    await expect(importInto(file('in.jsonl.gz'))).rejects.toThrow('unexpected end of file');
    expect(manager.findChunk('a')).toBeUndefined();
    const options = { inputPath: file('in.jsonl.gz'), memoryManager: manager };
    await fs.writeFile(file('in.jsonl.gz'), data);
    await importChunks(options);
    expect(options).toEqual({ inputPath: file('in.jsonl.gz'), memoryManager: manager });
    expect(await fs.readFile(file('in.jsonl.gz.temp'), 'utf-8')).toBe('user file');
    expect(gunzipSync(await fs.readFile(file('in.jsonl.gz'))).length).toBeGreaterThan(0);
  });
});

describe('import', () => {
  const write = async (chunks: unknown[], name = 'in.json') => {
    await fs.writeFile(file(name), JSON.stringify(chunks));
    return file(name);
  };
  const seed = async (seeded: Chunk) =>
    manager.addAndStoreChunk(manager.createBucket({ name: 'seeded', domain: 'notes' }), seeded);

  it('skips chunks that do not match their exported hash, unless told otherwise', async () => {
    const { path: inputPath } = await exportChunks([chunk('a'), chunk('b')], { outputPath: file('out.json') });
    await fs.writeFile(inputPath, (await fs.readFile(inputPath, 'utf-8')).replace('content of a', 'TAMPERED'));
    const result = await importInto(inputPath);
    expect(result.insertedChunkIds).toEqual(['b']);
    expect(result.skippedInvalidChunks[0]).toMatchObject({ chunkId: 'a', reason: expect.stringContaining('does not match its hash') });
    expect((await importInto(inputPath, { allowHashMismatch: true })).insertedChunkIds).toEqual(['a']);
  });

  it('skips records that are not usable chunks', async () => {
    const result = await importInto(await write([
      null, 'text', { ...chunk('a'), id: 7 }, { ...chunk('b'), content: '' }, { ...chunk('c'), metadata: [] },
      { ...chunk('d'), summaries: [null] }, chunk('e', 'e', { expiresAt: 'soon' }), { ...chunk('f'), embedding: [1, null] },
      { id: 'g', content: 'minimal', metadata: {}, embedding: [1, 1] },
    ]));
    expect(result).toMatchObject({ total: 9, succeeded: 1, skipped: 8, failed: 0, insertedChunkIds: ['g'] });
    expect(result.skippedInvalidChunks.map(({ index }) => index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('skips known ids by default, so that importing twice changes nothing', async () => {
    const inputPath = await write([chunk('a'), chunk('b'), chunk('a', 'again')]);
    expect(reasons(await importInto(inputPath))).toEqual(['The file contains another chunk with this id']);
    const result = await importInto(inputPath);
    expect(result).toMatchObject({ succeeded: 0, skipped: 3 });
    expect(manager.getAllChunks()).toHaveLength(2);
    expect(await fs.readdir(path.join(dir, 'store', 'storage'))).toHaveLength(2);
  });

  it('replaces a stored chunk in place, leaving no copy of the old content', async () => {
    await seed(chunk('a', 'old text'));
    const result = await importInto(await write([chunk('a', 'new text')]), { onConflict: 'replace' });
    expect(result).toMatchObject({ succeeded: 1, renamedChunkIds: [] });
    expect(manager.findChunk('a')).toMatchObject({ chunk: { content: 'new text' } });
    expect(manager.findChunk('a')!.bucket.getName()).toBe('seeded');
    expect(manager.getAllChunks()).toHaveLength(1);
    await manager.flush();
    expect(await blobText()).not.toContain('old text');
  });

  it('does not replace a chunk on legal hold', async () => {
    await seed(chunk('a', 'held', { retentionPolicy: RetentionPolicy.LEGAL_HOLD }));
    const result = await importInto(await write([chunk('a')]), { onConflict: 'replace' });
    expect(reasons(result)).toEqual([expect.stringContaining('legal hold')]);
    expect(manager.findChunk('a')!.chunk.content).toBe('held');
  });

  it('imports conflicting and repeated ids under new ones on request', async () => {
    await seed(chunk('a', 'stored'));
    const result = await importInto(await write([chunk('a', 'one'), chunk('b', 'two'), chunk('b', 'three')]), { onConflict: 'new-id' });
    expect(result.succeeded).toBe(3);
    expect(result.renamedChunkIds.map(({ from }) => from).sort()).toEqual(['a', 'b']);
    expect(result.insertedChunkIds).toContain('b');
    expect(manager.getAllChunks().map(({ content }) => content).sort()).toEqual(['one', 'stored', 'three', 'two']);
    for (const { to } of result.renamedChunkIds) expect(manager.findChunk(to)!.chunk.metadata.id).toBe(to);
  });

  it('never brings back an erased memory unless asked, and then keeps the marker', async () => {
    const { path: inputPath } = await exportChunks([await seed(chunk('a', 'erased text'))], { outputPath: file('out.json') });
    manager.deleteMemories({ domain: 'notes' });
    await manager.flush();
    for (const onConflict of ['skip', 'replace', 'new-id'] as const) {
      expect(reasons(await importInto(inputPath, { onConflict }))).toEqual([expect.stringContaining('was erased')]);
    }
    expect(await blobText()).not.toContain('erased text');

    const { renamedChunkIds: [{ to }] } = await importInto(inputPath, { reviveErased: true });
    expect(manager.findChunk('a')!.chunk.metadata.deletionStatus).toBe(DeletionStatus.DELETED);
    expect(manager.findChunk(to)!.chunk.content).toBe('erased text');
  });

  it('notices an erasure that happens while an embedding is generated', async () => {
    await seed(chunk('a', 'stored'));
    const inputPath = await write([{ ...chunk('a', 'imported'), embedding: [] }]);
    const result = await importInto(inputPath, {
      onConflict: 'replace',
      generateEmbeddings: true,
      embeddingFunction: async () => {
        manager.deleteMemories({ domain: 'notes' });
        return [1, 1];
      },
    });
    expect(result).toMatchObject({ succeeded: 0, skipped: 1 });
    expect(manager.findChunk('a')!.chunk.metadata.deletionStatus).toBe(DeletionStatus.DELETED);
  });

  it('imports erasure markers without embedding them, and strips content they still carry', async () => {
    const embed = jest.fn(embeddingFunction);
    const { path: inputPath } = await exportChunks([redactChunk(chunk('r')), deleteChunkMarker(chunk('d'))], {
      outputPath: file('out.csv'), includeDeleted: true,
    });
    const options = { generateEmbeddings: true, embeddingFunction: embed };
    expect((await importInto(inputPath, options)).insertedChunkIds).toEqual(['r', 'd']);
    expect(manager.findChunk('d')!.chunk.metadata.deletionStatus).toBe(DeletionStatus.DELETED);
    expect(manager.findChunk('d')!.chunk.metadata.deletedAt).toBeDefined();

    await importInto(await write([chunk('x', 'leftover text', { deletionStatus: DeletionStatus.REDACTED })]), options);
    expect(manager.findChunk('x')!.chunk.content).not.toContain('leftover');
    expect(embed).not.toHaveBeenCalled();
  });

  describe('while the storage of known chunks is offline', () => {
    let remote: FakeProvider;
    let inputPath: string;
    const contents = () => Array.from(remote.blobs.values(), blob => (JSON.parse(blob) as Chunk).content).sort();
    const goOffline = async (editManifest?: (manifest: { chunks: Array<Partial<Chunk>> }) => void) => {
      await manager.shutdown();
      if (editManifest) {
        const manifestPath = path.join(dir, 'store', 'manifest.json');
        const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf-8'));
        editManifest(manifest);
        await fs.writeFile(manifestPath, JSON.stringify(manifest));
      }
      manager = await openStore('store');
    };
    const comeBack = async () => {
      await manager.attachStorageProvider(remote);
      await manager.flush();
    };

    beforeEach(async () => {
      remote = new FakeProvider('remote');
      await manager.attachStorageProvider(remote);
      const bucket = manager.createBucket({ name: 'inbox', domain: 'notes' });
      const chunks = [
        chunk('erased', 'erased text', { userId: 'gone' }),
        chunk('held', 'held text', { retentionPolicy: RetentionPolicy.LEGAL_HOLD }),
        chunk('edited', 'first version'),
      ];
      for (const each of chunks) await manager.addAndStoreChunk(bucket, each, StorageTier.CLOUD);
      ({ path: inputPath } = await exportChunks(chunks, { outputPath: file('out.json') }));
      manager.deleteMemories({ userId: 'gone' });
      await manager.addAndStoreChunk(bucket, chunk('edited', 'second version'));
      await manager.flush();
      expect(contents()).toEqual(['[REDACTED]', 'held text', 'second version']);
    });

    it('skips them, saying why, and changes nothing', async () => {
      await goOffline();
      const result = await importInto(inputPath);
      expect(reasons(result)).toEqual([
        expect.stringContaining('was erased'),
        expect.stringContaining('legal hold'),
        expect.stringMatching(/not loaded.*'replace' overwrites it/),
      ]);
      expect(result).toMatchObject({ succeeded: 0, errors: [] });
      await comeBack();
      expect(contents()).toEqual(['[REDACTED]', 'held text', 'second version']);
      expect(manager.findChunk('edited')!.chunk.content).toBe('second version');
    });

    it('replaces only what is neither erased nor held', async () => {
      await goOffline();
      const result = await importInto(inputPath, { onConflict: 'replace' });
      expect(result.insertedChunkIds).toEqual(['edited']);
      expect(reasons(result)).toEqual([expect.stringContaining('was erased'), expect.stringContaining('legal hold')]);
      expect(manager.findChunk('edited')).toMatchObject({ chunk: { content: 'first version' } });
      expect(manager.findChunk('edited')!.bucket.getName()).toBe('inbox');
      await comeBack();
      expect(contents()).toEqual(['[REDACTED]', 'held text']);
    });

    it('imports them under new ids on request, but erased ones only when these may be revived', async () => {
      await goOffline();
      expect((await importInto(inputPath, { onConflict: 'new-id' })).renamedChunkIds.map(({ from }) => from).sort())
        .toEqual(['edited', 'held']);
      expect((await importInto(inputPath, { reviveErased: true })).renamedChunkIds.map(({ from }) => from)).toEqual(['erased']);
      await comeBack();
      expect(contents()).toEqual(['[REDACTED]', 'held text', 'second version']);
    });

    it('does not touch records of earlier versions, which do not say what is held or erased', async () => {
      await goOffline(manifest => manifest.chunks.forEach(entry => { delete entry.metadata; }));
      for (const onConflict of ['skip', 'replace', 'new-id'] as const) {
        const result = await importInto(inputPath, { onConflict });
        expect(reasons(result)).toEqual(Array(3).fill(expect.stringContaining('may be erased or on legal hold')));
      }
      expect((await importInto(inputPath, { onConflict: 'new-id', reviveErased: true })).renamedChunkIds).toHaveLength(3);
      await comeBack();
      expect(contents()).toEqual(['[REDACTED]', 'held text', 'second version']);
    });
  });

  it('does not bring back an erased memory whose marker is damaged', async () => {
    const { path: inputPath } = await exportChunks([await seed(chunk('a', 'erased text'))], { outputPath: file('out.json') });
    manager.deleteMemories({ domain: 'notes' });
    await manager.shutdown();
    const storage = path.join(dir, 'store', 'storage');
    for (const name of await fs.readdir(storage)) await fs.writeFile(path.join(storage, name), '{');
    manager = await openStore('store');
    expect(reasons(await importInto(inputPath))).toEqual([expect.stringContaining('was erased')]);
    expect(await blobText()).not.toContain('erased text');
  });

  it('leaves nothing behind when a chunk cannot be stored', async () => {
    jest.spyOn(manager, 'addAndStoreChunk').mockRejectedValue(new Error('disk full'));
    const result = await importInto(await write([chunk('a'), chunk('b')]));
    expect(result).toMatchObject({ succeeded: 0, failed: 2, insertedChunkIds: [] });
    expect(result.storageFailures.map(({ chunkId, error }) => [chunkId, error.message])).toEqual([['a', 'disk full'], ['b', 'disk full']]);
    expect(manager.getBuckets().size).toBe(0);
  });

  it('reports progress once per record, whatever its outcome', async () => {
    await seed(chunk('known'));
    const progress: ImportProgress[] = [];
    await importInto(await write([chunk('a'), null, chunk('known'), chunk('b')]), {
      filter: ({ id }) => id !== 'b',
      onProgress: update => progress.push(update),
    });
    expect(progress.map(({ processed }) => processed)).toEqual([1, 2, 3, 4]);
    expect(progress[3]).toEqual({ total: 4, processed: 4, succeeded: 1, failed: 0, skipped: 3 });
  });

  it('checks conflicts in a dry run but stores nothing and calls no model', async () => {
    await seed(chunk('a'));
    const embed = jest.fn(embeddingFunction);
    const result = await importInto(await write([chunk('a'), { ...chunk('b'), embedding: [] }]), {
      dryRun: true, generateEmbeddings: true, embeddingFunction: embed,
    });
    expect(result).toMatchObject({ succeeded: 1, skipped: 1, chunks: [{ id: 'b' }] });
    expect(embed).not.toHaveBeenCalled();
    expect(manager.getAllChunks()).toHaveLength(1);
  });

  describe('of stored prompts', () => {
    const prompt = (id: string, category: string, trace: string, inferred?: string[]) => chunk(id, `content of ${id}`, {
      userId: 'u1', bucketName: trace, bucketId: 'gone', memoryHierarchy: { domain: 'notes', category, trace },
      extractedMemory: { category, memoryTrace: trace }, categorization: { inferred },
    });

    it('files them under their category and trace again', async () => {
      const garden = manager.createBucket({ name: 'garden', domain: 'notes' });
      await importInto(await write([
        prompt('a', 'meetings', 'launch', []), prompt('b', 'meetings', 'monday-sync', ['trace']), prompt('c', 'garden', 'roses', []),
      ]));
      const [launch, sync, roses] = ['a', 'b', 'c'].map(id => manager.findChunk(id)!.bucket);
      const meetings = manager.getBucket(launch.getParentId()!)!;
      expect([meetings, launch, sync, roses].map(bucket => [bucket.getName(), bucket.isTrace(), bucket.hasDerivedName()])).toEqual([
        ['meetings', false, false], ['launch', true, false], ['monday-sync', true, true], ['roses', true, false],
      ]);
      expect(sync.getParentId()).toBe(meetings.getId());
      expect(roses.getParentId()).toBe(garden.getId());
      expect(manager.deleteMemories({ bucket: 'meetings' }).changed).toBe(2);
    });

    it('erases labels that may come from their content, even while their storage is offline', async () => {
      const remote = new FakeProvider('remote');
      await manager.attachStorageProvider(remote);
      await importInto(await write([prompt('a', 'zebulon', 'zebulon-alpha')]), { preferredTier: StorageTier.CLOUD });
      await manager.shutdown();

      manager = await openStore('store');
      expect(manager.deleteMemories({ userId: 'u1' }).changed).toBe(1);
      await manager.attachStorageProvider(remote);
      await manager.flush();
      expect(remote.contents()).not.toContain('zebulon');
      expect(await fs.readFile(path.join(dir, 'store', 'manifest.json'), 'utf-8')).not.toContain('zebulon');
    });

    it.each([['before', 0], ['after', 1]])('does not keep the words of an erased one that comes %s another in its bucket', async (_case, index) => {
      const chunks = [prompt('b', 'garden', 'zebulon-alpha', ['trace'])];
      chunks.splice(index, 0, redactChunk(prompt('a', 'garden', 'zebulon-alpha', ['trace'])));
      expect((await importInto(await write(chunks))).succeeded).toBe(2);
      manager.deleteMemories({ userId: 'u1' });
      await manager.flush();
      expect(await filesContaining(path.join(dir, 'store'), 'zebulon')).toEqual([]);
    });
  });

  it('puts chunks into the requested bucket, or back into the one they came from', async () => {
    const parent = manager.createBucket({ name: 'parent', domain: 'notes' });
    const child = parent.addSubBucket({ name: 'child', domain: 'notes' });
    const inputPath = await write([chunk('a', 'a', { bucketName: 'child', bucketId: child.getId() })]);
    await importInto(inputPath);
    expect(manager.findChunk('a')!.bucket).toBe(child);
    await importInto(inputPath, { onConflict: 'replace', bucketName: 'target' });
    expect(manager.findChunk('a')!.bucket.getName()).toBe('target');
    expect(manager.getAllChunks()).toHaveLength(1);
    expect(calculateChunkHash(await manager.retrieveChunk('a'))).toBe(manager.findChunk('a')!.chunk.metadata.hash);
  });
});
