import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { Chunk, DeletionStatus } from '../../src/core/types.js';
import { errorHandler, InfiniteContextError } from '../../src/utils/ErrorHandler.js';
import { loadHnsw } from '../../src/utils/HnswLoader.js';
import { indexManager, IndexParams, IndexType } from '../../src/utils/IndexManager.js';
import { itWithHnsw } from '../hnsw.js';

jest.mock('../../src/utils/HnswLoader.js', () => {
  const actual = jest.requireActual('../../src/utils/HnswLoader');
  return { ...actual, loadHnsw: jest.fn(actual.loadHnsw) };
});
const mockLoad = loadHnsw as jest.MockedFunction<typeof loadHnsw>;
const actualLoad = jest.requireActual<typeof import('../../src/utils/HnswLoader.js')>('../../src/utils/HnswLoader').loadHnsw;

function chunk(id: string, embedding: number[], deletionStatus?: DeletionStatus): Chunk {
  return {
    id,
    content: `content of ${id}`,
    embedding,
    metadata: { id, domain: 'd', timestamp: '2024-01-01T00:00:00.000Z', source: 'test', tags: [], deletionStatus },
    summaries: [],
  };
}

/** Deterministic pseudo-random numbers in [-0.5, 0.5). */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648 - 0.5;
  };
}

describe('IndexManager', () => {
  let dir: string;
  let file: string;
  let reported: InfiniteContextError[];
  const listener = (error: InfiniteContextError) => void reported.push(error);

  const hnsw = (dimension = 2, metric: IndexParams['metric'] = 'cosine'): IndexParams => ({ type: IndexType.HNSW, dimension, metric });
  const flat = (dimension = 2, metric: IndexParams['metric'] = 'cosine'): IndexParams => ({ type: IndexType.FLAT, dimension, metric });
  const read = async (target: string) => JSON.parse(await fs.readFile(target, 'utf-8'));
  const search = async (query: number[], k = 10, target = file) =>
    (await indexManager.searchHnswIndex(target, query, k)).map(({ chunk: { id }, score }) => [id, score] as const);

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(tmpdir(), 'ic-index-'));
    file = path.join(dir, 'out', 'index.json');
    reported = [];
    errorHandler.configure({ level: 'silent' });
    errorHandler.addErrorListener(listener);
  });

  afterEach(async () => {
    errorHandler.removeErrorListener(listener);
    errorHandler.configure({ level: 'warn' });
    mockLoad.mockImplementation(actualLoad);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('leaves tombstones out of the artifact, whatever their embedding', async () => {
    const chunks = [
      chunk('gone', []),
      chunk('live', [1, 0]),
      chunk('redacted', [1, 0], DeletionStatus.REDACTED),
      chunk('deleted', [1, 0], DeletionStatus.DELETED),
    ];
    for (const params of [flat(), hnsw()]) {
      expect(await indexManager.rebuildIndex(chunks, params, file)).toBe(true);
      expect((await read(file)).chunks.map((entry: Chunk) => entry.id)).toEqual(['live']);
      expect((await search([1, 0])).map(([id]) => id)).toEqual(['live']);
    }
  });

  itWithHnsw('writes private files and keeps only the current graph', async () => {
    await indexManager.rebuildIndex([chunk('a', [1, 0])], hnsw(), file);
    await fs.writeFile(`${file}.hnsw`, 'graph of an earlier version');
    await fs.writeFile(path.join(path.dirname(file), 'index.json.other'), 'unrelated');
    await indexManager.rebuildIndex([chunk('b', [0, 1])], hnsw(), file);

    const { binary } = await read(file);
    expect((await fs.readdir(path.dirname(file))).sort()).toEqual(['index.json', 'index.json.other', binary].sort());
    for (const name of ['index.json', binary]) {
      expect((await fs.stat(path.join(path.dirname(file), name))).mode & 0o777).toBe(0o600);
    }
    await indexManager.rebuildIndex([chunk('b', [0, 1])], flat(), file);
    expect((await fs.readdir(path.dirname(file))).sort()).toEqual(['index.json', 'index.json.other']);
  });

  it.each(['cosine', 'dot', 'euclidean'] as const)('scores %s the same with and without hnswlib', async metric => {
    const chunks = [chunk('a', [1, 0]), chunk('b', [2, 2]), chunk('c', [0, 0.5]), chunk('d', [-1, 0.1])];
    await indexManager.rebuildIndex(chunks, hnsw(2, metric), file);
    const native = await search([1, 0.4]);

    mockLoad.mockResolvedValue(null);
    const scanned = await search([1, 0.4]);
    expect(await indexManager.rebuildIndex(chunks, hnsw(2, metric), file)).toBe(true);
    expect((await read(file)).backend).toBe(IndexType.FLAT);
    const fallback = await search([1, 0.4]);

    expect(native).toHaveLength(4);
    for (const hits of [scanned, fallback]) {
      expect(hits.map(([id]) => id)).toEqual(native.map(([id]) => id));
      hits.forEach(([, score], i) => expect(score).toBeCloseTo(native[i][1], 5));
    }
  });

  it('finds nearly all true neighbours without an explicit efSearch', async () => {
    const random = generator(7);
    const vector = () => Array.from({ length: 32 }, random);
    const chunks = Array.from({ length: 2000 }, (_, i) => chunk(`c${i}`, vector()));
    await indexManager.rebuildIndex(chunks, hnsw(32), file);
    const flatFile = path.join(dir, 'flat.json');
    await indexManager.rebuildIndex(chunks, flat(32), flatFile);
    let found = 0;
    for (let i = 0; i < 10; i++) {
      const query = vector();
      const exact = new Set((await search(query, 10, flatFile)).map(([id]) => id));
      found += (await search(query, 10)).filter(([id]) => exact.has(id)).length;
    }
    expect(found).toBeGreaterThanOrEqual(95);
  }, 30_000);

  itWithHnsw('scans exactly when the graph is missing or belongs to another index', async () => {
    const chunks = [chunk('a', [1, 0]), chunk('b', [0, 1])];
    await indexManager.rebuildIndex(chunks, hnsw(), file);
    const binary = path.join(path.dirname(file), (await read(file)).binary);

    const other = path.join(dir, 'other.json');
    await indexManager.rebuildIndex([chunk('x', [1, 1])], hnsw(), other);
    await fs.copyFile(path.join(dir, (await read(other)).binary), binary);
    expect((await search([0, 1])).map(([id]) => id)).toEqual(['b', 'a']);
    await fs.rm(binary);
    expect((await search([0, 1])).map(([id]) => id)).toEqual(['b', 'a']);
    expect(reported).toHaveLength(2);
    expect(reported.every(error => error.recoverable)).toBe(true);
  });

  itWithHnsw('refuses a sidecar that points outside its directory, and invalid queries', async () => {
    await indexManager.rebuildIndex([chunk('a', [1, 0])], hnsw(), file);
    const sidecar = await read(file);
    await expect(search([1])).rejects.toThrow(/dimension/);
    await expect(search([NaN, 1])).rejects.toThrow(/finite/);
    await expect(indexManager.searchHnswIndex(file, [1, 0], 1, 0)).rejects.toThrow(/efSearch/);
    expect(await search([1, 0], 0)).toEqual([]);
    for (const binary of ['../x.hnsw', '/tmp/x.hnsw', 'sub/x.hnsw', undefined]) {
      await fs.writeFile(file, JSON.stringify({ ...sidecar, binary }));
      await expect(search([1, 0])).rejects.toThrow(/Invalid/);
    }
  });

  it('handles an index without any live chunk', async () => {
    for (const params of [flat(), hnsw()]) {
      expect(await indexManager.rebuildIndex([chunk('gone', [])], params, file)).toBe(true);
      expect(await search([1, 0])).toEqual([]);
    }
  });

  it('keeps the previous artifact when a rebuild fails', async () => {
    await indexManager.rebuildIndex([chunk('a', [1, 0])], hnsw(), file);
    const before = (await fs.readdir(path.dirname(file))).sort();
    for (const params of [flat(), hnsw()]) {
      expect(await indexManager.rebuildIndex([chunk('b', [1])], params, file)).toBe(false);
      expect(await indexManager.rebuildIndex([chunk('b', [1, NaN])], params, file)).toBe(false);
    }
    expect(await indexManager.rebuildIndex([], { type: IndexType.IVF, dimension: 2 }, file)).toBe(false);
    expect((await search([1, 0])).map(([id]) => id)).toEqual(['a']);
    expect((await fs.readdir(path.dirname(file))).sort()).toEqual(before);
  });

  itWithHnsw('keeps the graph of the last of several overlapping rebuilds', async () => {
    const rebuilds = ['a', 'b', 'c'].map(id => indexManager.rebuildIndex([chunk(id, [1, 0])], hnsw(), file));
    expect(await Promise.all(rebuilds)).toEqual([true, true, true]);
    const { binary } = await read(file);
    expect((await fs.readdir(path.dirname(file))).sort()).toEqual(['index.json', binary].sort());
    expect((await search([1, 0])).map(([id]) => id)).toEqual(['c']);
    expect(reported).toEqual([]);
  });

  it('does not let a slow rebuild bring back a memory that a later one leaves out', async () => {
    mockLoad.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 200));
      return null;
    });
    const rebuilds = [
      indexManager.rebuildIndex([chunk('kept', [1, 0]), chunk('erased', [0, 1])], hnsw(), file),
      indexManager.rebuildIndex([chunk('invalid', [1])], flat(), file),
      indexManager.rebuildIndex([chunk('kept', [1, 0])], flat(), file),
    ];
    expect(await Promise.all(rebuilds)).toEqual([true, false, true]);
    expect(await fs.readFile(file, 'utf-8')).not.toContain('erased');
  });

  it('does not let a merge bring back a memory that a rebuild started during it leaves out', async () => {
    const source = path.join(dir, 'source.json');
    await indexManager.rebuildIndex([chunk('kept', [1, 0]), chunk('erased', [0, 1])], flat(), source);
    expect(await Promise.all([
      indexManager.mergeIndices([source], file, flat()),
      indexManager.rebuildIndex([chunk('kept', [1, 0])], flat(), file),
    ])).toEqual([true, true]);
    expect((await read(file)).chunks.map((entry: Chunk) => entry.id)).toEqual(['kept']);
  });

  it('splits what a rebuild that is still running makes of the source', async () => {
    await indexManager.rebuildIndex([chunk('kept', [1, 0]), chunk('erased', [0, 1])], flat(), file);
    mockLoad.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 200));
      return null;
    });
    const shards = path.join(dir, 'shards');
    expect(await Promise.all([
      indexManager.rebuildIndex([chunk('kept', [1, 0])], hnsw(), file),
      indexManager.splitIndex(file, shards, 1, flat()),
    ])).toEqual([true, true]);
    const shard = await read(path.join(shards, 'shard-0.flat-index.json'));
    expect(shard.chunks.map((entry: Chunk) => entry.id)).toEqual(['kept']);
  });

  it('indexes the chunks as they were when the rebuild was called', async () => {
    for (const params of [flat(), hnsw()]) {
      const batch = [chunk('a', [1, 0])];
      const rebuild = indexManager.rebuildIndex(batch, params, file);
      batch.length = 0;
      expect(await rebuild).toBe(true);
      expect((await search([1, 0])).map(([id]) => id)).toEqual(['a']);
    }
  });

  itWithHnsw('merges and splits HNSW indexes into real HNSW indexes', async () => {
    const [first, second, merged] = ['first', 'second', 'merged'].map(name => path.join(dir, `${name}.json`));
    await indexManager.rebuildIndex([chunk('a', [1, 0]), chunk('b', [0, 1])], hnsw(), first);
    await indexManager.rebuildIndex([chunk('b', [-1, 0]), chunk('c', [0, -1])], flat(), second);
    expect(await indexManager.mergeIndices([first, second], merged, hnsw())).toBe(true);
    const artifact = await read(merged);
    expect(artifact.backend).toBe(IndexType.HNSW);
    expect(artifact.chunks.map((entry: Chunk) => [entry.id, entry.embedding])).toEqual([
      ['a', [1, 0]],
      ['b', [-1, 0]],
      ['c', [0, -1]],
    ]);

    const shards = path.join(dir, 'shards');
    expect(await indexManager.splitIndex(merged, shards, 2, hnsw())).toBe(true);
    const files = [0, 1].map(shard => path.join(shards, `shard-${shard}.hnsw-index.json`));
    expect((await Promise.all(files.map(read))).map(shard => shard.backend)).toEqual([IndexType.HNSW, IndexType.HNSW]);
    expect((await search([0, -1], 5, files[1])).map(([id]) => id)).toEqual(['c']);

    expect(await indexManager.mergeIndices([first], merged, hnsw(2, 'dot'))).toBe(false);
    expect(await indexManager.splitIndex(merged, shards, 0, hnsw())).toBe(false);
    await expect(indexManager.loadFlatIndex(first)).rejects.toThrow(/Not a flat index/);
  });

  it('preserves metric and dimension when optimizing, and respects the budget', () => {
    const chunks = [chunk('gone', []), chunk('a', [1, 0]), chunk('b', [0, 1])];
    const params = flat(2, 'euclidean');
    expect(indexManager.optimizeIndex(chunks, params, { targetMemoryUsage: 1 })).toEqual(params);

    const many = Array.from({ length: 10_000 }, () => chunks[1]);
    expect(indexManager.optimizeIndex(many, params, { maxIndexSize: 5 })).toMatchObject({ type: IndexType.HNSW, dimension: 2, metric: 'euclidean' });
    expect(indexManager.optimizeIndex(many, params, { targetMemoryUsage: 1 })).toEqual(params);
    const tuned = { ...hnsw(), M: 32 };
    expect(indexManager.optimizeIndex(many, tuned, { maxIndexSize: 5 })).toEqual(tuned);
    expect(indexManager.getOptimalIndexParams(20_000, 2, 1).type).toBe(IndexType.FLAT);
  });

  it('counts deleted vectors against the rebuild threshold', () => {
    const tuned = { ...hnsw(), M: 32 };
    const chunks = [chunk('a', [1, 0]), chunk('gone', [])];
    // An HNSW index this small is only replaced if the threshold is exceeded.
    expect(indexManager.optimizeIndex(chunks, tuned, { rebuildThreshold: 0.6 })).toBe(tuned);
    expect(indexManager.optimizeIndex(chunks, tuned, { rebuildThreshold: 0.4 }).type).toBe(IndexType.FLAT);
  });
});
