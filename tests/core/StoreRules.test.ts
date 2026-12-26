import { promises as fs } from 'fs';
import path from 'path';
import { Bucket } from '../../src/core/Bucket.js';
import { MemoryManager } from '../../src/core/MemoryManager.js';
import { Chunk, RetentionPolicy, StorageTier } from '../../src/core/types.js';
import { LocalStorageProvider } from '../../src/providers/LocalStorageProvider.js';
import * as files from '../../src/utils/FileUtils.js';
import { deleteChunkMarker } from '../../src/utils/MemorySafety.js';
import { createManager, embedWords, FakeProvider, filesContaining, open, remember, withTempDir } from './helpers.js';

const { CLOUD } = StorageTier;
const HELD = { retentionPolicy: RetentionPolicy.LEGAL_HOLD };
const manifestPath = (dir: string) => path.join(dir, 'manifest.json');
const readManifest = async (dir: string) => JSON.parse(await fs.readFile(manifestPath(dir), 'utf8'));
const texts = (manager: MemoryManager) => manager.getAllChunks().map(({ content }) => content);
const failManifest = () => {
  const original = files.writeFileAtomic;
  return jest.spyOn(files, 'writeFileAtomic').mockImplementation((file, ...rest) =>
    (file.endsWith('manifest.json') ? Promise.reject(new Error('disk full')) : original(file, ...rest)));
};
/** Attach a bucket built outside the store, with the chunk in a sub-bucket. */
const attachCopy = (bucket: Bucket, copy: Chunk) => {
  const imported = new Bucket({ id: `import-${copy.id}`, name: 'import', domain: 'general' });
  imported.addSubBucket({ name: 'nested', domain: 'general' }).addChunk(copy);
  bucket.addExistingSubBucket(imported);
};

// Background failures are also logged; here they are provoked on purpose.
beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); });

describe('chunks added to a bucket directly', () => {
  it('are stored, also with later edits', () => withTempDir(async dir => {
    const first = await open(dir);
    const bucket = first.createBucket({ name: 'notes', domain: 'general' });
    const [one, two] = [await first.createChunk('alpha', {}), await first.createChunk('beta', {})];
    bucket.addChunks([one, two]);
    await first.flush();
    bucket.updateChunk({ ...two, content: 'gamma' });
    await first.shutdown();

    const second = await open(dir);
    expect(texts(second).sort()).toEqual(['alpha', 'gamma']);
    expect(second.getUnhealthyChunks()).toEqual([]);
    await second.shutdown();
  }));

  it('are stored when they were added before the store was opened', () => withTempDir(async dir => {
    await (await open(dir)).shutdown();
    const early = createManager(dir);
    early.createBucket({ name: 'notes', domain: 'general' }).addChunk(await early.createChunk('alpha', {}));
    await early.initialize();
    await early.shutdown();

    const later = await open(dir);
    expect(texts(later)).toEqual(['alpha']);
    await later.shutdown();
  }));

  it('make flush() reject while they cannot be stored', () => withTempDir(async dir => {
    const manager = await open(dir);
    const bucket = manager.createBucket({ name: 'notes', domain: 'general' });
    const store = jest.spyOn(LocalStorageProvider.prototype, 'store').mockRejectedValue(new Error('disk full'));
    bucket.addChunk(await manager.createChunk('alpha', {}));
    await expect(manager.flush()).rejects.toThrow(/disk full/);
    store.mockRestore();
    await manager.flush();
    expect(await filesContaining(path.join(dir, 'storage'), 'alpha')).toHaveLength(1);
    await manager.shutdown();
  }));

  it('leave nothing behind when they are removed or erased again at once', () => withTempDir(async dir => {
    const manager = await open(dir);
    const bucket = manager.createBucket({ name: 'notes', domain: 'general' });
    const [removed, erased] = [await manager.createChunk('alpha', {}), await manager.createChunk('beta', { userId: 'u1' })];
    bucket.addChunks([removed, erased]);
    const flushing = manager.flush();
    bucket.removeChunk(removed.id);
    manager.deleteMemories({ userId: 'u1' });
    await flushing;
    await manager.flush();
    expect(await filesContaining(dir, 'alpha')).toEqual([]);
    expect(await filesContaining(dir, 'beta')).toEqual([]);
    await manager.shutdown();
  }));
});

describe('erased content does not come back', () => {
  const attempts: Array<[string, (manager: MemoryManager, bucket: Bucket, copy: Chunk) => unknown]> = [
    ['updateChunk', (_manager, bucket, copy) => bucket.updateChunk(copy)],
    ['addChunk', (_manager, bucket, copy) => bucket.addChunk(copy)],
    ['addChunk on another bucket', (manager, _bucket, copy) => manager.createBucket({ name: 'other', domain: 'x' }).addChunk(copy)],
    ['addExistingSubBucket', (_manager, bucket, copy) => attachCopy(bucket, copy)],
    ['storeChunk', (manager, _bucket, copy) => manager.storeChunk(copy)],
    ['addAndStoreChunk', (manager, bucket, copy) => manager.addAndStoreChunk(bucket, copy)],
  ];

  it.each(attempts)('through %s', (_name, attempt) => withTempDir(async dir => {
    const manager = await open(dir);
    const { id } = await remember(manager, 'alpha secret');
    const { bucket, chunk } = manager.findChunk(id)!;
    manager.deleteMemories({});
    await expect((async () => attempt(manager, bucket, chunk))()).rejects.toThrow(/has been erased/);
    await manager.shutdown();
    expect(await filesContaining(dir, 'secret')).toEqual([]);
  }));

  it('as new text for its marker', () => withTempDir(async dir => {
    const manager = await open(dir);
    const { id } = await remember(manager, 'alpha');
    manager.redactMemories({});
    const { bucket, chunk } = manager.findChunk(id)!;
    expect(() => bucket.updateChunk({ ...chunk, content: 'alpha secret' })).toThrow(/has been erased/);
    await manager.shutdown();
    expect(await filesContaining(dir, 'secret')).toEqual([]);
  }));

  it.each(attempts)('with a marker that has text of its own, through %s', (_name, attempt) => withTempDir(async dir => {
    const manager = await open(dir);
    const { id } = await remember(manager, 'alpha');
    manager.redactMemories({});
    const { bucket, chunk } = manager.findChunk(id)!;
    await attempt(manager, bucket, { ...chunk, summaries: [{ level: 1, content: 'alpha secret', concepts: [] }] });
    await attempt(manager, bucket, { ...chunk, id: 'new', content: chunk.content, summaries: [{ level: 1, content: 'beta secret', concepts: [] }] });
    await manager.shutdown();
    expect(await filesContaining(dir, 'secret')).toEqual([]);
  }));

  // updateChunk() has nothing to update then.
  it.each(attempts.slice(1))('through %s while its provider is absent', (_name, attempt) => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const first = await open(dir, cloud);
    const chunk = await remember(first, 'alpha secret', {}, { tier: CLOUD });
    await first.shutdown();

    const second = await open(dir);
    second.deleteMemories({});
    const bucket = Array.from(second.getBuckets().values())[0];
    await expect((async () => attempt(second, bucket, chunk))()).rejects.toThrow(/has been erased/);
    expect(texts(second)).toEqual([]);
    await second.attachStorageProvider(cloud);
    await second.shutdown();
    expect(cloud.contents()).not.toContain('secret');
    expect(await filesContaining(dir, 'secret')).toEqual([]);
  }));

  it('through a copy added before the store was opened', () => withTempDir(async dir => {
    const first = await open(dir);
    const chunk = await remember(first, 'alpha secret');
    first.deleteMemories({});
    await first.shutdown();

    const early = createManager(dir);
    early.createBucket({ name: 'seed', domain: 'general' }).addChunks([chunk, await early.createChunk('beta', {})]);
    await early.initialize();
    expect(texts(early)).toEqual(['beta']);
    await early.shutdown();
    expect(await filesContaining(dir, 'secret')).toEqual([]);
  }));

  it('through a store that was requested before the memory was removed', () => withTempDir(async dir => {
    const manager = await open(dir);
    for (const remove of [
      ({ bucket, id }: { bucket: Bucket; id: string }) => bucket.removeChunk(id),
      ({ bucket }: { bucket: Bucket }) => manager.removeBucket(bucket.getId()),
    ]) {
      const bucket = manager.createBucket({ name: 'notes', domain: 'general' });
      const chunk = await remember(manager, 'alpha', {}, { bucket });
      const storing = [manager.storeChunk({ ...chunk, content: 'beta' }), manager.addAndStoreChunk(bucket, chunk)];
      remove({ bucket, id: chunk.id });
      for (const result of await Promise.allSettled(storing)) expect(result.status).toBe('rejected');
    }
    await manager.flush();
    expect(await fs.readdir(path.join(dir, 'storage'))).toEqual([]);
    await manager.shutdown();
  }));
});

describe('legal hold', () => {
  const attempts: Array<[string, (manager: MemoryManager, bucket: Bucket, next: Chunk) => unknown]> = [
    ['updateChunk', (_manager, bucket, next) => bucket.updateChunk(next)],
    ['addChunk', (_manager, bucket, next) => bucket.addChunk(next)],
    ['addChunk on another bucket', (manager, _bucket, next) => manager.createBucket({ name: 'other', domain: 'x' }).addChunk(next)],
    ['addExistingSubBucket', (_manager, bucket, next) => attachCopy(bucket, next)],
    ['storeChunk', (manager, _bucket, next) => manager.storeChunk(next)],
    ['addAndStoreChunk', (manager, bucket, next) => manager.addAndStoreChunk(bucket, next)],
  ];

  it.each(attempts)('keeps the content from being replaced through %s', (_name, attempt) => withTempDir(async dir => {
    const manager = await open(dir);
    const chunk = await remember(manager, 'alpha evidence', HELD);
    const { bucket } = manager.findChunk(chunk.id)!;
    const next = { ...chunk, content: 'beta', metadata: { ...chunk.metadata, retentionPolicy: RetentionPolicy.STANDARD } };
    await expect((async () => attempt(manager, bucket, next))()).rejects.toThrow(/legal hold/);
    await manager.flush();
    expect(manager.findChunk(chunk.id)!.chunk.content).toBe('alpha evidence');
    expect(await filesContaining(path.join(dir, 'storage'), 'alpha evidence')).toHaveLength(1);
    await manager.shutdown();
  }));

  it('keeps the content from being replaced by a copy added before the store was opened', () => withTempDir(async dir => {
    const first = await open(dir);
    const chunk = await remember(first, 'alpha evidence', HELD);
    await first.shutdown();

    const early = createManager(dir);
    const metadata = { ...chunk.metadata, retentionPolicy: RetentionPolicy.STANDARD };
    early.createBucket({ name: 'seed', domain: 'general' }).addChunk({ ...chunk, content: 'beta', metadata });
    await early.initialize();
    expect(texts(early)).toEqual(['alpha evidence']);
    expect(early.deleteMemories({})).toEqual({ matched: 1, changed: 0, held: 1 });
    await early.shutdown();
    expect(await filesContaining(path.join(dir, 'storage'), 'alpha evidence')).toHaveLength(1);
  }));

  it('lets metadata change, the hold included', () => withTempDir(async dir => {
    const manager = await open(dir);
    const chunk = await remember(manager, 'alpha', HELD);
    const { bucket } = manager.findChunk(chunk.id)!;
    bucket.updateChunk({ ...chunk, metadata: { ...chunk.metadata, retentionPolicy: RetentionPolicy.STANDARD } });
    expect(manager.deleteMemories({})).toEqual({ matched: 1, changed: 1 });
    await manager.shutdown();
  }));

  it('covers chunks that are in no bucket', () => withTempDir(async dir => {
    const manager = await open(dir);
    const chunk = await manager.createChunk('alpha', HELD);
    await manager.storeChunk(chunk);
    await manager.storeChunk({ ...chunk, metadata: { ...chunk.metadata, source: 'reviewed' } });
    await expect(manager.storeChunk({ ...chunk, content: 'beta' })).rejects.toThrow(/legal hold/);
    expect((await manager.retrieveChunk(chunk.id)).content).toBe('alpha');
    await manager.shutdown();
  }));

  it('covers profile facts', () => {
    const manager = new MemoryManager();
    const fact = manager.upsertProfileMemory({ userId: 'u1', domain: 'home', key: 'city', value: 'Oslo', tags: [], ...HELD });
    expect(() => manager.upsertProfileMemory({ ...fact, value: 'Bergen' })).toThrow(/legal hold/);
    expect(manager.upsertProfileMemory({ ...fact, tags: ['checked'] }).tags).toEqual(['checked']);
  });

  it('keeps a profile fact from being replaced by one given before the store was opened', () => withTempDir(async dir => {
    const fact = { id: 'f1', userId: 'u1', domain: 'home', key: 'city', tags: [] };
    const first = await open(dir);
    first.upsertProfileMemory({ ...fact, value: 'Oslo', ...HELD });
    await first.shutdown();

    const early = createManager(dir);
    early.upsertProfileMemory({ ...fact, value: 'Bergen' });
    await early.initialize();
    expect(early.listMemories().profileMemories).toMatchObject([{ value: 'Oslo', ...HELD }]);
    await early.shutdown();
  }));

  it('is assumed for a chunk about which an older version recorded nothing', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const first = await open(dir, cloud);
    const { id } = await remember(first, 'alpha evidence', HELD, { tier: CLOUD });
    await first.shutdown();
    const manifest = await readManifest(dir);
    delete manifest.chunks[0].metadata;
    await fs.writeFile(manifestPath(dir), JSON.stringify(manifest));

    const second = await open(dir);
    expect(second.deleteMemories({})).toEqual({ matched: 1, changed: 0, held: 1 });
    second.removeBucket(Array.from(second.getBuckets().keys())[0]);
    await second.attachStorageProvider(cloud);
    await second.flush();
    expect(cloud.contents()).toContain('alpha evidence');
    expect((await second.retrieveChunk(id)).content).toBe('alpha evidence');
    await second.shutdown();
  }));
});

describe('erasing', () => {
  const rememberInCloud = async (dir: string, cloud: FakeProvider, content: string, metadata: Partial<Chunk['metadata']>) => {
    const manager = await open(dir, cloud);
    await remember(manager, content, metadata, { tier: CLOUD });
    await manager.shutdown();
  };

  it('finds a memory by any of its tags while its provider is absent', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    await rememberInCloud(dir, cloud, 'alpha secret', {
      tags: ['medical', 'mine'], extractedMemory: { category: 'medical', memoryTrace: 'checkup' },
    });
    const manager = await open(dir);
    expect(manager.deleteMemories({ tags: ['medical'] })).toEqual({ matched: 1, changed: 1 });
    await manager.attachStorageProvider(cloud);
    await manager.flush();
    expect(manager.listMemories({ includeDeleted: true }).chunks.map(({ metadata }) => metadata.tags)).toEqual([['mine']]);
    expect(cloud.contents()).not.toMatch(/secret|medical|checkup/);
    await manager.shutdown();
    expect(await filesContaining(dir, 'medical')).toEqual([]);
  }));

  it('reports a memory that may match, but of which an older version recorded nothing', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    await rememberInCloud(dir, cloud, 'alpha', { userId: 'u1' });
    const manifest = await readManifest(dir);
    delete manifest.chunks[0].metadata;
    await fs.writeFile(manifestPath(dir), JSON.stringify(manifest));

    const manager = await open(dir);
    expect(manager.deleteMemories({ userId: 'u1' })).toEqual({ matched: 1, changed: 0, held: 1 });
    // It could belong to anyone, so not even the override erases it.
    expect(manager.deleteMemories({ userId: 'u2' }, undefined, { overrideLegalHold: true })).toEqual({ matched: 1, changed: 0, held: 1 });
    await manager.attachStorageProvider(cloud);
    expect(texts(manager)).toEqual(['alpha']);
    await manager.shutdown();
  }));

  it('reports such a memory also when it is in no bucket', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const first = await open(dir, cloud);
    await first.storeChunk(await first.createChunk('alpha', { userId: 'u1' }), CLOUD);
    await first.shutdown();
    const manifest = await readManifest(dir);
    delete manifest.chunks[0].metadata;
    await fs.writeFile(manifestPath(dir), JSON.stringify(manifest));

    const second = await open(dir);
    expect(second.deleteMemories({ userId: 'u1' })).toEqual({ matched: 1, changed: 0, held: 1 });
    await second.shutdown();
  }));

  it('is recorded for a redacted memory that is being stored for the first time', () => withTempDir(async dir => {
    const first = await open(dir);
    first.createBucket({ name: 'notes', domain: 'general' }).addChunk(await first.createChunk('alpha', {}));
    first.redactMemories({});
    const original = LocalStorageProvider.prototype.store;
    jest.spyOn(LocalStorageProvider.prototype, 'store').mockImplementationOnce(function (this: LocalStorageProvider, ...args) {
      expect(first.deleteMemories({}).changed).toBe(1);
      return original.apply(this, args);
    });
    await first.flush();
    await first.shutdown();

    const second = await open(dir);
    expect(second.listMemories().chunks).toEqual([]);
    expect(second.listMemories({ includeDeleted: true }).chunks).toHaveLength(1);
    await second.shutdown();
  }));

  describe('takes the bucket name inferred from a memory with it', () => {
    const labels = { extractedMemory: { category: 'secret-plans', memoryTrace: 'trip' } };
    const inferred = { name: 'secret-plans', domain: 'general', nameIsDerived: true };

    it('when the sub-bucket with the memory was moved out before', () => withTempDir(async dir => {
      const manager = await open(dir);
      const archive = manager.createBucket({ name: 'archive', domain: 'general' });
      const trip = manager.createBucket(inferred).addSubBucket({ name: 'trip', domain: 'general', nameIsDerived: true });
      await remember(manager, 'alpha', labels, { bucket: trip });
      archive.addExistingSubBucket(trip);
      manager.deleteMemories({});
      await manager.shutdown();
      expect(await filesContaining(dir, 'secret-plans')).toEqual([]);
    }));

    it('also from the marker of an erased memory that was moved to another bucket', () => withTempDir(async dir => {
      const manager = await open(dir);
      const bucket = manager.createBucket(inferred);
      const { id } = await remember(manager, 'alpha', { userId: 'u1', ...labels }, { bucket });
      await remember(manager, 'beta', { userId: 'u2', ...labels }, { bucket });
      manager.deleteMemories({ userId: 'u1' });
      await manager.flush();
      manager.createBucket({ name: 'other', domain: 'general' }).addChunk(manager.findChunk(id)!.chunk);
      manager.deleteMemories({ userId: 'u2' });
      await manager.shutdown();
      expect(await filesContaining(dir, 'secret-plans')).toEqual([]);
    }));

    it('also when a copy taken before is stored for another memory in the bucket', () => withTempDir(async dir => {
      const manager = await open(dir);
      const bucket = manager.createBucket(inferred);
      await remember(manager, 'alpha', { userId: 'u1', ...labels }, { bucket });
      const copy = await remember(manager, 'beta', { userId: 'u2' }, { bucket });
      manager.deleteMemories({ userId: 'u1' });
      await manager.flush();
      await manager.storeChunk({ ...copy, content: 'gamma', summaries: [] });
      await manager.flush();
      expect(await filesContaining(dir, 'secret-plans')).toEqual([]);
      expect(texts(manager)).toContain('gamma');
      await manager.shutdown();
    }));

    it.each<[string, (manager: MemoryManager, bucket: Bucket, marker: Chunk) => unknown]>([
      ['updateChunk', (_manager, bucket, marker) => bucket.updateChunk(marker)],
      ['addChunk', (_manager, bucket, marker) => bucket.addChunk(marker)],
      ['addAndStoreChunk', (manager, bucket, marker) => manager.addAndStoreChunk(bucket, marker)],
      ['storeChunk', (manager, _bucket, marker) => manager.storeChunk(marker)],
    ])('when %s puts the marker of a copy in its place', (_name, replace) => withTempDir(async dir => {
      const manager = await open(dir);
      const bucket = manager.createBucket(inferred);
      const chunk = await remember(manager, 'alpha', { userId: 'u1', ...labels }, { bucket });
      const other = await remember(manager, 'beta', { userId: 'u2' }, { bucket });
      const marker = deleteChunkMarker(other);
      await replace(manager, bucket, marker);
      expect(bucket.getName()).toBe('secret-plans');
      await replace(manager, bucket, deleteChunkMarker(chunk));
      // Taken before the bucket was renamed.
      await replace(manager, bucket, marker);
      await manager.shutdown();
      expect(await filesContaining(dir, 'secret-plans')).toEqual([]);
    }));

    it.each(['marker', 'copy'])('when a %s is stored for it while it is not loaded', what => withTempDir(async dir => {
      const cloud = new FakeProvider();
      const first = await open(dir, cloud);
      const [from, to] = [inferred, { name: 'other', domain: 'general' }].map(config => first.createBucket(config));
      const chunk = await remember(first, 'alpha', { userId: 'u1', ...labels }, { bucket: from, tier: CLOUD });
      await remember(first, 'beta', { userId: 'u2' }, { bucket: from });
      await first.shutdown();

      const second = await open(dir);
      if (what === 'marker') await second.addAndStoreChunk(second.getBucket(from.getId())!, deleteChunkMarker(chunk));
      else await second.addAndStoreChunk(second.getBucket(to.getId())!, chunk);
      second.deleteMemories({ userId: 'u1' });
      await second.attachStorageProvider(cloud);
      await second.shutdown();
      expect(await filesContaining(dir, 'secret-plans')).toEqual([]);
      expect(cloud.contents()).toBe('');
    }));
  });
});

describe('the manifest is written before anything it replaces is erased', () => {
  it('keeps the old copy of a chunk whose move could not be recorded', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const first = await open(dir, cloud);
    const chunk = await remember(first, 'alpha');
    const { bucket } = first.findChunk(chunk.id)!;
    failManifest();
    await expect(first.addAndStoreChunk(bucket, chunk, CLOUD)).rejects.toThrow(/disk full/);
    await expect(first.shutdown()).rejects.toThrow(/disk full/);
    jest.restoreAllMocks();

    const second = await open(dir, cloud);
    expect(texts(second)).toEqual(['alpha']);
    await second.shutdown();
  }));

  it('keeps a chunk that was in its bucket before a store that could not be recorded', () => withTempDir(async dir => {
    const first = await open(dir);
    const bucket = first.createBucket({ name: 'notes', domain: 'general' });
    const chunk = await first.createChunk('alpha', {});
    bucket.addChunk(chunk);
    failManifest();
    await expect(first.addAndStoreChunk(bucket, chunk)).rejects.toThrow(/disk full/);
    expect(texts(first)).toEqual(['alpha']);
    jest.restoreAllMocks();
    await first.shutdown();

    const second = await open(dir);
    expect(texts(second)).toEqual(['alpha']);
    await second.shutdown();
  }));

  it('keeps a stored chunk when an overlapping store of it could not be recorded', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const manager = await open(dir, cloud);
    const bucket = manager.createBucket({ name: 'notes', domain: 'general' });
    const chunk = await manager.createChunk('alpha', {});
    const confirmed = manager.addAndStoreChunk(bucket, chunk, CLOUD);
    const overlapping = manager.addAndStoreChunk(bucket, chunk, CLOUD);
    cloud.beforeWrite = async () => {
      cloud.beforeWrite = async () => {
        await confirmed;
        failManifest();
      };
    };
    await expect(overlapping).rejects.toThrow(/disk full/);
    jest.restoreAllMocks();
    await manager.shutdown();

    const later = await open(dir, cloud);
    expect(texts(later)).toEqual(['alpha']);
    await later.shutdown();
  }));

  it('opens an existing store even if it cannot be written yet', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const first = await open(dir, cloud);
    await remember(first, 'alpha', { userId: 'u1' }, { tier: CLOUD });
    await remember(first, 'beta', { userId: 'u2' });
    first.deleteMemories({ userId: 'u1' });
    cloud.failWrites = true;
    await expect(first.shutdown()).rejects.toThrow(/pending/);

    failManifest();
    const second = await open(dir, cloud);
    expect(texts(second)).toEqual(['beta']);
    await expect(second.flush()).rejects.toThrow(/disk full/);
    jest.restoreAllMocks();
    cloud.failWrites = false;
    expect(second.deleteMemories({ userId: 'u2' }).changed).toBe(1);
    await second.shutdown();
    expect(await filesContaining(dir, 'beta')).toEqual([]);
    expect(cloud.contents()).not.toContain('alpha');
  }));

  it('does not let an outdated instance overwrite stored content', () => withTempDir(async dir => {
    const first = await open(dir);
    const chunk = await remember(first, 'alpha');
    const outdated = await open(dir);
    await remember(first, 'beta');
    await expect(outdated.storeChunk({ ...chunk, content: 'gamma' })).rejects.toThrow(/another process/);
    outdated.deleteMemories({});
    await expect(outdated.shutdown()).rejects.toThrow(/another process/);
    await first.shutdown();

    const later = await open(dir);
    expect(texts(later)).toEqual(['alpha', 'beta']);
    await later.shutdown();
  }));

  it('recognises its own manifest after an error that followed the replacement', () => withTempDir(async dir => {
    const manager = await open(dir);
    manager.createBucket({ name: 'notes', domain: 'general' });
    await manager.flush();
    const original = files.writeFileAtomic;
    let failed = false;
    jest.spyOn(files, 'writeFileAtomic').mockImplementation(async (...args) => {
      await original(...args);
      if (!failed && args[0].endsWith('manifest.json')) {
        failed = true;
        throw new Error('EIO');
      }
    });
    await expect(remember(manager, 'alpha')).rejects.toThrow('EIO');
    await remember(manager, 'beta');
    await manager.shutdown();
    const later = await open(dir);
    expect(texts(later)).toEqual(['beta']);
    expect(later.getUnhealthyChunks()).toEqual([]);
    await later.shutdown();
  }));

  it('removes copies of the manifest that a crash left, but not beside a damaged one', () => withTempDir(async dir => {
    await (await open(dir)).shutdown();
    const good = await fs.readFile(manifestPath(dir), 'utf8');
    const leftovers = ['manifest.json.ic-tmp-1', 'manifest.json.tmp'];
    for (const name of leftovers) await fs.writeFile(path.join(dir, name), good);
    await fs.writeFile(manifestPath(dir), '{');
    await expect(open(dir)).rejects.toThrow(/damaged/);
    expect(await fs.readdir(dir)).toEqual(expect.arrayContaining(leftovers));

    await fs.writeFile(manifestPath(dir), good);
    await (await open(dir)).shutdown();
    expect((await fs.readdir(dir)).filter(name => name.startsWith('manifest'))).toEqual(['manifest.json']);
  }));
});

describe('storing an edited chunk', () => {
  it('keeps the original when the edit does not fit its bucket, but can move it to one it fits', () => withTempDir(async dir => {
    const first = await open(dir);
    const chunk = await remember(first, 'alpha');
    await remember(first, 'beta');
    const resized = { ...chunk, content: 'gamma', summaries: [], embedding: [1, 2] };
    await expect(first.storeChunk(resized)).rejects.toThrow(/dimension/);
    await first.shutdown();

    const second = await open(dir);
    expect(texts(second)).toEqual(['alpha', 'beta']);
    await second.addAndStoreChunk(second.createBucket({ name: 'small', domain: 'general' }), resized);
    expect(texts(second)).toEqual(['beta', 'gamma']);
    await second.shutdown();
    expect(await filesContaining(dir, 'alpha')).toEqual([]);
  }));

  it('makes it readable at once when the original is out of reach', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const first = await open(dir, cloud);
    const chunk = await remember(first, 'alpha', {}, { tier: CLOUD });
    await first.shutdown();

    const second = await open(dir);
    await second.storeChunk({ ...chunk, content: 'beta', summaries: [] });
    expect(second.getUnhealthyChunks()).toEqual([]);
    expect(texts(second)).toEqual(['beta']);
    await second.attachStorageProvider(cloud);
    await second.shutdown();
    expect(cloud.contents()).not.toContain('alpha');
  }));

  it('restores the original when a failed update arrived all the same', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const first = await open(dir, cloud);
    const chunk = await remember(first, 'alpha', {}, { tier: CLOUD });
    cloud.update = async (location, data) => {
      cloud.update = undefined;
      cloud.blobs.set(location.key, data.toString());
      throw new Error('connection lost');
    };
    await expect(first.storeChunk({ ...chunk, content: 'beta', summaries: [] })).rejects.toThrow(/connection lost/);
    await first.shutdown();

    const second = await open(dir, cloud);
    expect(texts(second)).toEqual(['alpha']);
    expect(cloud.contents()).not.toContain('beta');
    await second.shutdown();
  }));
});

describe('the bucket tree', () => {
  it('has each bucket in one place', () => withTempDir(async dir => {
    const first = await open(dir);
    const [a, c] = ['a', 'c'].map(name => first.createBucket({ name, domain: 'general' }));
    const b = c.addSubBucket({ name: 'b', domain: 'general' });
    await remember(first, 'alpha', {}, { bucket: b });
    a.addExistingSubBucket(b);
    expect(c.getSubBuckets().size).toBe(0);
    expect(texts(first)).toEqual(['alpha']);
    first.removeBucket(c.getId());
    await first.shutdown();

    const second = await open(dir);
    expect(second.findChunk(second.getAllChunks()[0].id)!.bucket.getParentId()).toBe(a.getId());
    await second.shutdown();
  }));

  it.each([
    ['a chunk on hold', true, HELD, 'alpha'],
    ['a chunk that was to be edited', true, {}, 'beta'],
    ['a chunk that is not loaded', false, {}, 'beta'],
  ])('keeps %s as it was when its new bucket is removed meanwhile', (_name, loaded, metadata, content) =>
    withTempDir(async dir => {
      const cloud = new FakeProvider();
      const first = await open(dir, cloud);
      const [from, to] = ['from', 'to'].map(name => first.createBucket({ name, domain: 'general' }));
      const chunk = await remember(first, 'alpha', metadata, { bucket: from, tier: CLOUD });
      await first.shutdown();

      const second = await open(dir, ...(loaded ? [cloud] : []));
      const moving = second.addAndStoreChunk(second.getBucket(to.getId())!, { ...chunk, content });
      second.removeBucket(to.getId());
      await expect(moving).rejects.toThrow(/was removed while/);
      if (!loaded) {
        expect(second.getUnhealthyChunks().map(({ id }) => id)).toEqual([chunk.id]);
        await second.attachStorageProvider(cloud);
      }
      expect(second.findChunk(chunk.id)).toMatchObject({ bucket: second.getBucket(from.getId()), chunk: { content: 'alpha' } });
      await second.shutdown();

      const third = await open(dir, cloud);
      expect(third.findChunk(chunk.id)).toMatchObject({ chunk: { content: 'alpha', metadata: { bucketName: 'from' } } });
      await third.shutdown();
    }));

  it('does not let a bucket leave its store, where erasures would no longer reach it', () => withTempDir(async dir => {
    const manager = await open(dir);
    const chunk = await remember(manager, 'alpha');
    const { bucket } = manager.findChunk(chunk.id)!;
    for (const outside of [new Bucket({ id: 'x', name: 'x', domain: 'x' }), new MemoryManager().createBucket({ name: 'x', domain: 'x' })]) {
      expect(() => outside.addExistingSubBucket(bucket)).toThrow(/belongs to a memory store/);
      expect(outside.getSubBuckets().size).toBe(0);
    }
    manager.deleteMemories({});
    await manager.shutdown();
    expect(await filesContaining(dir, 'alpha')).toEqual([]);
  }));

  it('refuses an ID that is in use, instead of hiding what is stored under it', () => withTempDir(async dir => {
    const manager = await open(dir);
    const [a, b] = ['a', 'b'].map(name => manager.createBucket({ name, domain: 'general' }));
    const notes = a.addSubBucket({ id: 'notes', name: 'notes', domain: 'general' });
    for (const add of [
      () => a.addSubBucket({ id: 'notes', name: 'again', domain: 'general' }),
      () => b.addSubBucket({ id: 'notes', name: 'again', domain: 'general' }),
      () => b.addExistingSubBucket(new Bucket({ id: 'notes', name: 'again', domain: 'general' })),
    ]) expect(add).toThrow(/already exists/);
    expect(b.getSubBuckets().size).toBe(0);
    expect(manager.getBucket('notes')).toBe(notes);
    a.addExistingSubBucket(notes);
    await manager.shutdown();
  }));
});

describe('local storage that is not there', () => {
  it('is not replaced with an empty folder', () => withTempDir(async dir => {
    const first = await open(dir);
    await remember(first, 'alpha');
    await first.shutdown();
    const storage = path.join(dir, 'storage');
    await fs.rename(storage, `${storage}-away`);
    await expect(open(dir)).rejects.toThrow(/is missing/);
    await expect(fs.stat(storage)).rejects.toThrow('ENOENT');

    await fs.mkdir(storage);
    const second = await open(dir);
    expect(second.getUnhealthyChunks()).toHaveLength(1);
    await second.shutdown();
  }));

  it('stays known when it belongs to a further provider', () => withTempDir(async dir => {
    const base = path.join(dir, 'store');
    const disk = path.join(dir, 'disk');
    const first = await open(base);
    await first.attachStorageProvider(Object.assign(new LocalStorageProvider(disk, { id: 'disk' }), { getTier: () => CLOUD }));
    await remember(first, 'alpha', {}, { tier: CLOUD });
    await first.shutdown();

    await fs.rename(disk, `${disk}-away`);
    const second = await open(base);
    expect(second.getUnhealthyChunks()).toHaveLength(1);
    second.createBucket({ name: 'other', domain: 'general' });
    await second.shutdown();
    await expect(fs.stat(disk)).rejects.toThrow('ENOENT');

    await fs.rename(`${disk}-away`, disk);
    const third = await open(base);
    expect(texts(third)).toEqual(['alpha']);
    await third.shutdown();

    await fs.rename(disk, `${disk}-away`);
    const fourth = await open(base);
    expect(fourth.removeStorageProvider('disk')).toBe(true);
    await fourth.shutdown();
    expect((await readManifest(base)).providers.map(({ id }: { id: string }) => id)).toEqual(['local']);
  }));
});

describe('opening and closing', () => {
  it('ends closed when shutdown() is called while the store is opening', () => withTempDir(async dir => {
    const manager = createManager(dir);
    const opening = manager.initialize();
    await manager.shutdown();
    await opening;
    expect(() => manager.createBucket({ name: 'notes', domain: 'general' })).toThrow(/shut down/);
    await expect(manager.initialize()).rejects.toThrow(/shut down/);
    expect(await manager.getStorageProvider('local')!.isConnected()).toBe(false);
  }));

  it('finishes what was begun before shutdown(), and refuses later changes to a bucket', () => withTempDir(async dir => {
    const first = await open(dir);
    const chunk = await remember(first, 'alpha');
    const added = await first.createChunk('gamma', {});
    const { bucket } = first.findChunk(chunk.id)!;
    const storing = first.storeChunk({ ...chunk, content: 'beta', summaries: [] });
    await Promise.all([storing, first.shutdown()]);
    for (const change of [
      () => bucket.addChunk(added),
      () => bucket.removeChunk(chunk.id),
      () => bucket.rename('later'),
      () => bucket.addSubBucket({ name: 'sub', domain: 'general' }),
    ]) expect(change).toThrow(/shut down/);

    const second = await open(dir);
    expect(texts(second)).toEqual(['beta']);
    await second.shutdown();
  }));

  it('restores a chunk whose bucket an older version forgot, but not one it had removed', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const first = await open(dir, cloud);
    const lost = await remember(first, 'alpha', { userId: 'u1' }, { tier: CLOUD });
    const removed = await remember(first, 'beta', { userId: 'u1' }, { tier: CLOUD });
    await first.shutdown();
    const manifest = await readManifest(dir);
    manifest.buckets[0].chunkIds = [];
    for (const entry of manifest.chunks) {
      delete entry.bucketId;
      delete entry.metadata;
      entry.healthy = entry.id === removed.id;
    }
    await fs.writeFile(manifestPath(dir), JSON.stringify(manifest));

    const second = await open(dir, cloud);
    expect(second.getAllChunks().map(({ id }) => id)).toEqual([lost.id]);
    expect(second.deleteMemories({ userId: 'u1' }).changed).toBe(2);
    await second.shutdown();
    expect(cloud.contents()).not.toMatch(/alpha|beta/);
  }));

  it('finishes a pending erasure without being asked', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const first = await open(dir, cloud);
    await remember(first, 'alpha secret', {}, { tier: CLOUD });
    cloud.failWrites = true;
    first.deleteMemories({});
    await expect(first.shutdown()).rejects.toThrow(/pending/);

    cloud.failWrites = false;
    const second = await open(dir, cloud);
    for (let i = 0; i < 200 && cloud.contents().includes('secret'); i++) await new Promise(resolve => setTimeout(resolve, 5));
    expect(cloud.contents()).not.toContain('secret');
    await second.shutdown();
  }));

  it('remembers privacy settings given before the store was opened', () => withTempDir(async dir => {
    await (await open(dir)).shutdown();
    const early = createManager(dir);
    early.setProfilePrivacy({ enabled: false });
    await early.initialize();
    await early.shutdown();
    const later = await open(dir);
    expect(later.getProfilePrivacy().enabled).toBe(false);
    await later.shutdown();
  }));
});

describe('searching', () => {
  it('returns a memory once when the given buckets overlap', async () => {
    const manager = new MemoryManager({ embeddingFunction: embedWords });
    const parent = manager.createBucket({ name: 'parent', domain: 'general' });
    const child = parent.addSubBucket({ name: 'child', domain: 'general' });
    parent.addChunk(await manager.createChunk('alpha alpha beta', {}));
    child.addChunk(await manager.createChunk('alpha', {}));
    const results = await manager.searchBuckets([parent, child, child], 'alpha', { k: 2 });
    expect(results.map(({ chunk }) => chunk.content)).toEqual(['alpha', 'alpha alpha beta']);
    expect(results[0].chunk.memory!.accessCount).toBe(1);
  });

  it('gives finalK precedence in every mode', async () => {
    const manager = new MemoryManager({ embeddingFunction: embedWords });
    const bucket = manager.createBucket({ name: 'notes', domain: 'general' });
    for (let i = 0; i < 5; i++) bucket.addChunk(await manager.createChunk('alpha', {}));
    for (const mode of ['flat', 'hierarchical'] as const) {
      expect((await manager.searchMemory('alpha', { mode, k: 4, finalK: 2 })).results).toHaveLength(2);
    }
  });

  it('does not find a chunk after it was removed', async () => {
    const manager = new MemoryManager({ embeddingFunction: embedWords });
    const bucket = manager.createBucket({ name: 'notes', domain: 'general' });
    const chunk = await manager.createChunk('alpha', {});
    bucket.addChunk(chunk);
    expect((await manager.searchMemory('alpha')).results).toHaveLength(1);
    bucket.removeChunk(chunk.id);
    expect((await manager.searchMemory('alpha')).results).toEqual([]);
  });
});

it('survives an alert handler that rejects', async () => {
  const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
  const manager = new MemoryManager({ embeddingFunction: embedWords, monitoringConfig: { bucketSizeThresholdMB: 0.000001 } });
  manager.createBucket({ name: 'notes', domain: 'general' }).addChunk(await manager.createChunk('alpha', {}));
  manager.addAlertHandler((() => Promise.reject(new Error('webhook down'))) as () => void);
  await manager.checkMemory();
  await new Promise(resolve => setImmediate(resolve));
  expect(logged).toHaveBeenCalledWith(expect.any(String), 'webhook down');
});
