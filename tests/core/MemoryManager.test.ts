import { promises as fs } from 'fs';
import path from 'path';
import { Bucket } from '../../src/core/Bucket.js';
import { MemoryManager } from '../../src/core/MemoryManager.js';
import { Chunk, RetentionPolicy, StorageTier } from '../../src/core/types.js';
import { REDACTED_TEXT } from '../../src/utils/MemorySafety.js';
import { embedWords, FakeProvider, filesContaining, withTempDir } from './helpers.js';

const PAST = '2020-01-01T00:00:00.000Z';

function createManager(basePath: string, ...providers: FakeProvider[]): MemoryManager {
  const manager = new MemoryManager({ basePath, embeddingFunction: embedWords });
  providers.forEach(provider => manager.addStorageProvider(provider));
  return manager;
}

async function open(basePath: string, ...providers: FakeProvider[]): Promise<MemoryManager> {
  const manager = createManager(basePath, ...providers);
  await manager.initialize();
  return manager;
}

async function remember(
  manager: MemoryManager,
  content: string,
  metadata: Partial<Chunk['metadata']> = {},
  options: { bucket?: Bucket; tier?: StorageTier } = {}
): Promise<Chunk> {
  const bucket = options.bucket
    ?? Array.from(manager.getBuckets().values())[0]
    ?? manager.createBucket({ name: 'notes', domain: 'general' });
  return manager.addAndStoreChunk(bucket, await manager.createChunk(content, metadata), options.tier);
}

const contentsOf = (manager: MemoryManager): string[] =>
  manager.listMemories({ includeDeleted: true, includeExpired: true }).chunks.map(({ content }) => content);

const readManifest = async (dir: string) => JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));

// Background failures are also logged; here they are provoked on purpose.
beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); });

describe('storing and restoring', () => {
  it('restores chunks, hierarchy and feedback after a restart', () => withTempDir(async dir => {
    const first = await open(dir);
    const root = first.createBucket({ name: 'notes', domain: 'general' });
    const child = root.addSubBucket({ name: 'child', domain: 'general' });
    const chunk = await remember(first, 'alpha note', { userId: 'u1' }, { bucket: child });
    first.recordMemoryFeedback(chunk.id, 'approve');
    const weight = first.findChunk(chunk.id)!.chunk.memory!.weight;
    await first.shutdown();

    const second = await open(dir);
    const found = second.findChunk(chunk.id)!;
    expect(found.bucket.getId()).toBe(child.getId());
    expect(found.chunk.content).toBe('alpha note');
    expect(found.chunk.memory!.weight).toBeCloseTo(weight);
    expect(weight).toBeGreaterThan(1);
    await second.shutdown();
  }));

  it('refuses to store before initialize and to change anything after shutdown', () => withTempDir(async dir => {
    const manager = createManager(dir);
    const chunk = await manager.createChunk('alpha', {});
    await expect(manager.storeChunk(chunk)).rejects.toThrow(/not initialized/);
    await manager.initialize();
    await manager.shutdown();
    expect(() => manager.createBucket({ name: 'late', domain: 'general' })).toThrow(/shut down/);
    expect(() => manager.deleteMemories({})).toThrow(/shut down/);
    await expect(manager.storeChunk(chunk)).rejects.toThrow(/shut down/);
  }));

  it('merges what was added before initialize into the stored state', () => withTempDir(async dir => {
    const first = await open(dir);
    await remember(first, 'alpha stored earlier');
    await first.shutdown();

    const second = createManager(dir);
    second.createBucket({ name: 'early', domain: 'general' });
    second.upsertProfileMemory({ userId: 'u1', domain: 'general', key: 'k', value: 'v', tags: [] });
    await second.initialize();
    expect(contentsOf(second)).toEqual(['alpha stored earlier']);
    await second.shutdown();

    const third = await open(dir);
    expect(Array.from(third.getBuckets().values(), bucket => bucket.getName()).sort()).toEqual(['early', 'notes']);
    expect(third.listMemories().profileMemories).toHaveLength(1);
    await third.shutdown();
  }));

  it('leaves nothing in the bucket when storing fails', () => withTempDir(async dir => {
    const manager = await open(dir);
    const bucket = manager.createBucket({ name: 'notes', domain: 'general' });
    const local = manager.getStorageProvider('local')!;
    const store = jest.spyOn(local, 'store').mockRejectedValue(new Error('disk failure'));
    await expect(remember(manager, 'alpha')).rejects.toThrow(/disk failure/);
    expect(bucket.getChunkCount(true, true)).toBe(0);
    store.mockRestore();
    await manager.shutdown();
  }));

  it('updates a chunk in place when it is stored again', () => withTempDir(async dir => {
    const manager = await open(dir);
    const chunk = await remember(manager, 'alpha original wording');
    const before = await manager.storeChunk(chunk);
    Object.assign(chunk, { content: 'alpha revised wording', summaries: [] });
    expect(await manager.storeChunk(chunk)).toEqual(before);
    expect(await filesContaining(dir, 'original wording')).toEqual([]);
    expect((await manager.retrieveChunk(chunk.id)).content).toBe('alpha revised wording');
    expect(contentsOf(manager)).toEqual(['alpha revised wording']);
    await manager.shutdown();
  }));

  it('moves a chunk between tiers and buckets without leaving a copy', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const manager = await open(dir, cloud);
    const chunk = await remember(manager, 'alpha movable');
    const target = manager.createBucket({ name: 'target', domain: 'other' });
    await manager.addAndStoreChunk(target, chunk, StorageTier.CLOUD);
    await manager.flush();

    expect(cloud.contents()).toContain('alpha movable');
    expect(await filesContaining(path.join(dir, 'storage'), 'movable')).toEqual([]);
    expect(contentsOf(manager)).toEqual(['alpha movable']);
    expect(manager.findChunk(chunk.id)!.bucket.getName()).toBe('target');

    const old = Array.from(manager.getBuckets().values()).find(bucket => bucket.getName() === 'notes')!;
    manager.removeBucket(old.getId());
    await manager.flush();
    expect((await manager.retrieveChunk(chunk.id)).content).toBe('alpha movable');
    await manager.shutdown();
  }));

  it('refuses a damaged or newer manifest and does not touch it', () => withTempDir(async dir => {
    const file = path.join(dir, 'manifest.json');
    for (const text of ['{"version": 1, "buckets": [', JSON.stringify({ version: 99 })]) {
      await fs.writeFile(file, text);
      await expect(open(dir)).rejects.toThrow();
      expect(await fs.readFile(file, 'utf8')).toBe(text);
    }
  }));

  it('does not overwrite the changes of another process', () => withTempDir(async dir => {
    const first = await open(dir);
    const second = await open(dir);
    await remember(first, 'alpha from the first');
    await expect(remember(second, 'beta from the second')).rejects.toThrow(/another process/);
    expect(contentsOf(second)).toEqual([]);
    await first.shutdown();
    await second.shutdown().catch(() => {});

    const third = await open(dir);
    expect(contentsOf(third)).toEqual(['alpha from the first']);
    await third.shutdown();
  }));

  it('keeps private files private', () => withTempDir(async dir => {
    const base = path.join(dir, 'store');
    const manager = await open(base);
    await remember(manager, 'alpha');
    await manager.shutdown();
    expect((await fs.stat(base)).mode & 0o077).toBe(0);
    expect((await fs.stat(path.join(base, 'manifest.json'))).mode & 0o077).toBe(0);
    for (const name of await fs.readdir(path.join(base, 'storage'))) {
      expect((await fs.stat(path.join(base, 'storage', name))).mode & 0o077).toBe(0);
    }
  }));

  it('finds its storage after the whole store was moved', () => withTempDir(async dir => {
    const first = await open(path.join(dir, 'old'));
    await remember(first, 'alpha');
    await first.shutdown();
    await fs.rename(path.join(dir, 'old'), path.join(dir, 'new'));
    const second = await open(path.join(dir, 'new'));
    expect(contentsOf(second)).toEqual(['alpha']);
    await second.shutdown();
  }));
});

describe('storage providers', () => {
  it('keeps chunks of an absent provider and restores them when it is added later', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const first = await open(dir, cloud);
    const chunk = await remember(first, 'alpha in the cloud', {}, { tier: StorageTier.CLOUD });
    await first.shutdown();

    const second = await open(dir);
    expect(contentsOf(second)).toEqual([]);
    expect(second.getUnhealthyChunks()).toEqual([
      expect.objectContaining({ id: chunk.id, reason: expect.stringMatching(/provider not found/) }),
    ]);
    await second.shutdown();

    const third = await open(dir);
    await third.attachStorageProvider(cloud);
    expect(contentsOf(third)).toEqual(['alpha in the cloud']);
    expect(third.getUnhealthyChunks()).toEqual([]);
    await third.shutdown();
  }));

  it('fails to initialize when a provider cannot connect, and can be retried', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    cloud.connected = cloud.canConnect = false;
    const manager = createManager(dir, cloud);
    await expect(manager.initialize()).rejects.toThrow(/service unreachable/);
    cloud.canConnect = true;
    await manager.initialize();
    await manager.shutdown();
  }));

  it('reports a damaged chunk and keeps its bucket for when it is repaired', () => withTempDir(async dir => {
    const first = await open(dir);
    const chunk = await remember(first, 'alpha');
    const { key } = await first.storeChunk(chunk);
    await first.shutdown();
    const file = path.join(dir, 'storage', key);
    const original = await fs.readFile(file, 'utf8');

    await fs.writeFile(file, original.replace('"alpha"', '"forged"'));
    const second = await open(dir);
    expect(contentsOf(second)).toEqual([]);
    await expect(second.retrieveChunk(chunk.id)).rejects.toThrow(/integrity/);
    second.createBucket({ name: 'unrelated', domain: 'general' });
    await second.shutdown();

    await fs.writeFile(file, original);
    const third = await open(dir);
    expect(contentsOf(third)).toEqual(['alpha']);
    await third.shutdown();
  }));
});

describe('erasure', () => {
  const SECRET = 'fictional-secret-value';

  it('leaves no trace of the content in any file', () => withTempDir(async dir => {
    const manager = await open(dir);
    const root = manager.createBucket({ name: 'general', domain: 'general' });
    const trace = root.addSubBucket({
      name: SECRET, domain: 'general', description: `Memory trace: ${SECRET}`, nameIsDerived: true,
    });
    await remember(manager, `alpha ${SECRET}`, {
      userId: 'u1',
      prompt: SECRET,
      extractedMemory: { category: 'general', memoryTrace: SECRET, episodeText: SECRET },
      tags: [SECRET, 'kept'],
    }, { bucket: trace });
    await manager.flush();
    expect(await filesContaining(dir, SECRET)).not.toEqual([]);

    expect(manager.redactMemories({ userId: 'u1' })).toEqual({ matched: 1, changed: 1 });
    await manager.flush();
    expect(await filesContaining(dir, SECRET)).toEqual([]);
    const [tombstone] = manager.listMemories({ userId: 'u1' }).chunks;
    expect(tombstone.content).toBe(REDACTED_TEXT);
    expect(tombstone.metadata.tags).toEqual(['kept']);
    await manager.shutdown();
  }));

  it('is completed after a restart when the provider was unavailable', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const first = await open(dir, cloud);
    const chunk = await remember(first, SECRET, { userId: 'u1' }, { tier: StorageTier.CLOUD });
    cloud.failWrites = true;
    first.deleteMemories({ userId: 'u1' });
    await expect(first.flush()).rejects.toThrow(/still pending/);
    await expect(first.shutdown()).rejects.toThrow(/still pending/);
    expect(cloud.contents()).toContain(SECRET);

    // Still unavailable: the original must not come back.
    const second = await open(dir, cloud);
    expect(contentsOf(second)).toEqual([REDACTED_TEXT]);
    await expect(second.retrieveChunk(chunk.id)).rejects.toThrow(/not retrievable/);
    cloud.failWrites = false;
    await second.flush();
    expect(cloud.contents()).not.toContain(SECRET);
    expect((await readManifest(dir)).pendingErasures).toEqual([]);
    await second.shutdown();
  }));

  it('does not report success while the superseded copy still exists', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const manager = await open(dir, cloud);
    await remember(manager, SECRET, {}, { tier: StorageTier.CLOUD });
    cloud.failDeletes = true;
    manager.redactMemories({});
    await expect(manager.flush()).rejects.toThrow(/delete refused/);
    cloud.failDeletes = false;
    await manager.flush();
    expect(cloud.contents()).not.toContain(SECRET);
    await manager.shutdown();
  }));

  it('reaches chunks whose provider is absent', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const first = await open(dir, cloud);
    await remember(first, SECRET, { userId: 'u1' }, { tier: StorageTier.CLOUD });
    await remember(first, 'beta other user', { userId: 'u2' }, { tier: StorageTier.CLOUD });
    await first.shutdown();

    const second = await open(dir);
    expect(second.deleteMemories({ userId: 'u1' })).toEqual({ matched: 1, changed: 1 });
    expect(second.deleteMemories({ userId: 'u1' })).toEqual({ matched: 1, changed: 0 });
    await expect(second.shutdown()).rejects.toThrow(/still pending/);

    const third = await open(dir, cloud);
    await third.flush();
    expect(cloud.contents()).not.toContain(SECRET);
    expect(contentsOf(third).sort()).toEqual([REDACTED_TEXT, 'beta other user'].sort());
    await third.shutdown();
  }));

  it('wins over a store that is in progress', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const manager = await open(dir, cloud);
    const chunk = await remember(manager, SECRET, {}, { tier: StorageTier.CLOUD });
    cloud.beforeWrite = async () => {
      cloud.beforeWrite = undefined;
      manager.deleteMemories({});
    };
    await expect(manager.storeChunk(chunk)).rejects.toThrow(/erased/);
    await manager.flush();
    expect(cloud.contents()).not.toContain(SECRET);
    await expect(manager.storeChunk(chunk)).rejects.toThrow(/erased/);
    await manager.shutdown();
  }));

  it('leaves no blob behind when a bucket is removed during a store', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const manager = await open(dir, cloud);
    const bucket = manager.createBucket({ name: 'notes', domain: 'general' });
    cloud.beforeWrite = async () => { manager.removeBucket(bucket.getId()); };
    await expect(remember(manager, SECRET, {}, { bucket, tier: StorageTier.CLOUD })).rejects.toThrow(/removed/);
    await manager.flush();
    expect(cloud.blobs.size).toBe(0);
    await manager.shutdown();
  }));

  it('does not update in place where the service keeps the previous version', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    cloud.retainsPreviousVersions = true;
    cloud.update = jest.fn(async (location, data) => {
      cloud.blobs.set(location.key, data.toString());
      return location;
    });
    const manager = await open(dir, cloud);
    const chunk = await remember(manager, SECRET, {}, { tier: StorageTier.CLOUD });
    const before = await manager.storeChunk(chunk);
    expect(cloud.update).toHaveBeenCalledTimes(1);
    manager.redactMemories({});
    await manager.flush();
    expect(cloud.update).toHaveBeenCalledTimes(1);
    expect(cloud.blobs.has(before.key)).toBe(false);
    expect(cloud.contents()).not.toContain(SECRET);
    await manager.shutdown();
  }));

  it('covers expired memories and can purge them', () => withTempDir(async dir => {
    const manager = await open(dir);
    await remember(manager, `one ${SECRET}`, { expiresAt: PAST, userId: 'u1' });
    await remember(manager, `two ${SECRET}`, { expiresAt: PAST });
    await remember(manager, 'alpha current');
    expect(manager.deleteMemories({ userId: 'u1' })).toEqual({ matched: 1, changed: 1 });
    expect(manager.purgeExpired().changed).toBe(1);
    await manager.flush();
    expect(await filesContaining(dir, SECRET)).toEqual([]);
    expect(contentsOf(manager)).toContain('alpha current');
    await manager.shutdown();
  }));

  it('respects a legal hold unless told otherwise', () => withTempDir(async dir => {
    const manager = await open(dir);
    const bucket = manager.createBucket({ name: 'notes', domain: 'general' });
    const chunk = await remember(manager, 'alpha held', { retentionPolicy: RetentionPolicy.LEGAL_HOLD });
    expect(manager.deleteMemories({})).toEqual({ matched: 1, changed: 0, held: 1 });
    expect(manager.getGovernanceReceipts()).toEqual([]);
    expect(() => manager.removeBucket(bucket.getId())).toThrow(/legal hold/);
    expect(() => bucket.removeChunk(chunk.id)).toThrow(/legal hold/);
    expect(manager.deleteMemories({}, 'court order', { overrideLegalHold: true })).toEqual({ matched: 1, changed: 1 });
    expect(manager.getGovernanceReceipts()[0].payload).toMatchObject({ legalHoldOverridden: true });
    await manager.shutdown();
  }));

  it('rejects a filter that was meant to restrict but is empty', () => withTempDir(async dir => {
    const manager = await open(dir);
    await remember(manager, 'alpha');
    for (const query of [{ userId: undefined }, { userId: '' }, { tags: [] }]) {
      expect(() => manager.deleteMemories(query)).toThrow();
    }
    await expect(manager.deleteUserProfileMemory({ userId: undefined })).rejects.toThrow();
    await expect(manager.deleteUserProfileMemory({ profileId: 'p', userId: '' })).rejects.toThrow();
    expect(contentsOf(manager)).toEqual(['alpha']);
    await manager.shutdown();
  }));

  it('removes the stored content of a removed bucket and leaves a receipt', () => withTempDir(async dir => {
    const manager = await open(dir);
    const root = manager.createBucket({ name: 'root', domain: 'general' });
    const child = root.addSubBucket({ name: 'child', domain: 'general' });
    await remember(manager, `alpha ${SECRET}`, {}, { bucket: root });
    await remember(manager, `beta ${SECRET}`, {}, { bucket: child });
    expect(manager.removeBucket(child.getId())).toBe(true);
    expect(manager.removeBucket(root.getId())).toBe(true);
    expect(manager.removeBucket(root.getId())).toBe(false);
    await manager.flush();
    expect(await filesContaining(dir, SECRET)).toEqual([]);
    expect(await fs.readdir(path.join(dir, 'storage'))).toEqual([]);
    expect(manager.getGovernanceReceipts().map(({ payload }) => payload.reason)).toEqual(['removed', 'removed']);
    expect(manager.verifyGovernanceReceiptChain()).toBe(-1);
    await manager.shutdown();
  }));

  it('matches a bucket filter against parent buckets', () => withTempDir(async dir => {
    const manager = await open(dir);
    const root = manager.createBucket({ name: 'root', domain: 'general' });
    await remember(manager, 'alpha', {}, { bucket: root.addSubBucket({ name: 'child', domain: 'general' }) });
    await remember(manager, 'beta', {}, { bucket: manager.createBucket({ name: 'other', domain: 'general' }) });
    expect(manager.listMemories({ bucketName: 'root' }).chunks).toHaveLength(1);
    expect(manager.listMemories({ bucketId: root.getId() }).chunks).toHaveLength(1);
    expect(manager.deleteMemories({ bucket: 'root' })).toEqual({ matched: 1, changed: 1 });
    await manager.shutdown();
  }));

  it('scrubs content that an older version left in a tombstone', () => withTempDir(async dir => {
    const first = await open(dir);
    const chunk = await remember(first, 'alpha');
    const { key } = await first.storeChunk(chunk);
    await first.shutdown();
    const legacy = { ...chunk, content: REDACTED_TEXT, embedding: [], summaries: [] };
    legacy.metadata = { ...chunk.metadata, deletionStatus: 'redacted', prompt: SECRET };
    delete legacy.metadata.hash;
    await fs.writeFile(path.join(dir, 'storage', key), JSON.stringify(legacy));

    const second = await open(dir);
    await second.flush();
    expect(await filesContaining(dir, SECRET)).toEqual([]);
    await second.shutdown();
  }));

  it('lets a receipt prove what was erased without revealing it', () => withTempDir(async dir => {
    const manager = await open(dir);
    const chunk = await remember(manager, SECRET);
    manager.redactMemories({}, 'request');
    const [receipt] = manager.getGovernanceReceipts();
    expect(manager.matchesErasedContent(receipt, chunk.id, SECRET)).toBe(true);
    expect(manager.matchesErasedContent(receipt, chunk.id, 'a guess')).toBe(false);
    await manager.shutdown();
  }));
});

describe('searching', () => {
  it('never returns erased or expired memories, nor lets them use up results', () => withTempDir(async dir => {
    const manager = await open(dir);
    await remember(manager, 'alpha expired', { expiresAt: PAST });
    const erased = await remember(manager, 'alpha erased', { tags: ['erase'] });
    await remember(manager, 'alpha beta live');
    await manager.searchMemory('alpha');
    manager.redactMemories({ tag: 'erase' });
    for (const mode of ['flat', 'hierarchical'] as const) {
      const { results } = await manager.searchMemory('alpha', { mode, k: 1 });
      expect(results.map(({ chunk }) => chunk.content)).toEqual(['alpha beta live']);
    }
    expect(manager.findChunk(erased.id)!.chunk.content).toBe(REDACTED_TEXT);
    await manager.shutdown();
  }));

  it('returns copies and applies feedback in every mode', () => withTempDir(async dir => {
    const manager = await open(dir);
    const rebutted = await remember(manager, 'alpha');
    await remember(manager, 'alpha beta');
    manager.recordMemoryFeedback(rebutted.id, 'rebut');
    for (const mode of ['flat', 'hierarchical'] as const) {
      const { results } = await manager.searchMemory('alpha', { mode });
      expect(results[0].chunk.content).toBe('alpha beta');
      results[0].chunk.content = 'tampered';
    }
    const buckets = Array.from(manager.getBuckets().values());
    expect((await manager.searchBuckets(buckets, 'alpha'))[0].chunk.content).toBe('alpha beta');
    await manager.shutdown();
  }));

  it('counts only returned chunks as accessed', () => withTempDir(async dir => {
    const manager = await open(dir);
    const near = await remember(manager, 'alpha');
    const far = await remember(manager, 'beta');
    await manager.findRelevantBuckets('alpha');
    await manager.searchMemory('alpha', { mode: 'flat', minScore: 0.5 });
    expect(manager.findChunk(near.id)!.chunk.memory!.accessCount).toBe(1);
    expect(manager.findChunk(far.id)!.chunk.memory!.accessCount).toBe(0);
    await manager.shutdown();
  }));

  it('reports a query of the wrong dimension', () => withTempDir(async dir => {
    const manager = await open(dir);
    await remember(manager, 'alpha');
    await expect(manager.searchMemory([1, 2])).rejects.toThrow(/dimension/);
    await manager.shutdown();
  }));
});

describe('profiles', () => {
  it('persists privacy settings', () => withTempDir(async dir => {
    const first = await open(dir);
    first.setProfilePrivacy({ enabled: false });
    await first.shutdown();
    const second = await open(dir);
    expect(second.getProfilePrivacy().enabled).toBe(false);
    await second.shutdown();
  }));

  it('makes an erased fact active again when it is stated anew', () => withTempDir(async dir => {
    const manager = await open(dir);
    const input = { userId: 'u1', domain: 'general', key: 'city', value: 'Atlantis', tags: [] };
    const { id } = manager.upsertProfileMemory(input);
    manager.deleteMemories({ userId: 'u1' });
    const revived = manager.upsertProfileMemory({ ...input, id, value: 'El Dorado' });
    expect(revived).toMatchObject({ deletionStatus: 'active', value: 'El Dorado' });
    expect(revived.deletedAt).toBeUndefined();
    await manager.shutdown();
  }));
});
