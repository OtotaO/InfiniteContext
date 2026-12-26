import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { MemoryManager } from '../../src/core/MemoryManager.js';
import { Chunk } from '../../src/core/types.js';
import {
  BackupMetadata,
  createBackup,
  deleteBackup,
  listBackups,
  recoverFromBackup,
  verifyBackup,
} from '../../src/utils/BackupManager.js';
import { errorHandler, InfiniteContextError } from '../../src/utils/ErrorHandler.js';
import { calculateManifestHash } from '../../src/utils/IntegrityVerifier.js';
import { deleteChunkMarker } from '../../src/utils/MemorySafety.js';

let root: string;
let store: string;
let backups: string;
const reported: InfiniteContextError[] = [];
const listener = (error: InfiniteContextError) => { reported.push(error); };

beforeAll(() => {
  errorHandler.configure({ console: false });
  errorHandler.addErrorListener(listener);
});
afterAll(() => {
  errorHandler.removeErrorListener(listener);
  errorHandler.configure({ console: true });
});
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ic-backup-'));
  store = path.join(root, 'store');
  backups = path.join(store, 'backups');
  reported.length = 0;
});
afterEach(async () => {
  jest.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

const chunk = (id: string, content: string): Chunk => ({
  id,
  content,
  embedding: [1, 0],
  metadata: { id, timestamp: '2026-01-02T03:04:05.000Z', domain: 'd', source: 's', tags: [] },
  summaries: [],
});

const bucket = (name: string, chunkIds: string[], subBuckets: unknown[] = []) =>
  ({ config: { id: `id-${name}`, name, domain: 'd' }, chunkIds, subBuckets });

interface Fixture {
  basePath?: string;
  storageDir?: string;
  /** Chunk id by content. */
  chunks?: Record<string, string>;
  buckets?: unknown[];
  extra?: Record<string, unknown>;
}

/** Write a store as MemoryManager lays it out. Returns the blob path of each chunk. */
async function writeStore(fixture: Fixture = {}): Promise<Record<string, string>> {
  const basePath = fixture.basePath ?? store;
  const storageDir = fixture.storageDir ?? path.join(basePath, 'storage');
  const chunks = fixture.chunks ?? { c1: 'first memory', c2: 'second memory' };
  await fs.mkdir(storageDir, { recursive: true });
  await fs.mkdir(path.join(basePath, 'governance', 'keys'), { recursive: true });
  await fs.writeFile(path.join(basePath, 'governance', 'keyring.json'), '{"kids":["k1"]}');
  await fs.writeFile(path.join(basePath, 'governance', 'keys', 'k1.pem'), 'fictional key');

  const blobs: Record<string, string> = {};
  const locations = [];
  for (const [id, content] of Object.entries(chunks)) {
    const key = randomUUID();
    blobs[id] = path.join(storageDir, key);
    await fs.writeFile(blobs[id], JSON.stringify(chunk(id, content)));
    locations.push({ id, location: { providerId: 'local', key }, healthy: true });
  }
  const { chunks: extraChunks, ...extra } = (fixture.extra ?? {}) as { chunks?: unknown[] };
  await fs.writeFile(path.join(basePath, 'manifest.json'), JSON.stringify({
    version: 1,
    updatedAt: '2026-01-02T03:04:05.000Z',
    providers: [{ id: 'local', name: 'Local', tier: 1, type: 'local', basePath: fixture.storageDir ?? 'storage' }],
    buckets: fixture.buckets ?? [bucket('all', Object.keys(chunks))],
    chunks: [...locations, ...(extraChunks ?? [])],
    ...extra,
  }));
  return blobs;
}

/** Every file below a directory with its content, except backups. */
async function snapshot(dir: string, prefix = ''): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await fs.readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const name = path.join(prefix, entry.name);
    if (name === 'backups') continue;
    if (entry.isDirectory()) Object.assign(files, await snapshot(dir, name));
    else files[name] = await fs.readFile(path.join(dir, name), 'utf-8');
  }
  return files;
}

const contents = async (dir: string) => Object.entries(await snapshot(dir))
  .filter(([name]) => /^storage/.test(name))
  .map(([, text]) => (JSON.parse(text) as Chunk).content)
  .sort();
const readManifest = async (dir: string) => JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf-8'));

describe('createBackup', () => {
  it('copies manifest, blobs and governance, and nothing else', async () => {
    const blobs = await writeStore();
    await fs.writeFile(`${blobs.c1}.meta`, '{"legacy":true}');
    await fs.writeFile(path.join(store, 'storage', randomUUID()), 'orphan');
    await fs.writeFile(path.join(store, 'governance', `keyring.json.ic-tmp-${randomUUID()}`), 'temp');

    const metadata = await createBackup({ basePath: store });

    const key1 = path.basename(blobs.c1);
    expect(metadata.files.map(file => file.path)).toEqual([
      'governance/keyring.json', 'governance/keys/k1.pem', 'manifest.json',
      ...[`storage/0/${key1}`, `storage/0/${key1}.meta`, `storage/0/${path.basename(blobs.c2)}`].sort(),
    ]);
    expect(metadata.stats).toMatchObject({ bucketCount: 1, chunkCount: 2, missingChunkCount: 0, externalChunks: {} });
    expect(metadata.stats.totalSize).toBeGreaterThan(0);
    expect(await listBackups(backups)).toEqual([metadata]);
    await expect(verifyBackup(metadata.id, backups)).resolves.toEqual(metadata);
  });

  it('is readable by its owner only', async () => {
    await writeStore();
    const { id, files } = await createBackup({ basePath: store });
    for (const file of ['metadata.json', ...files.map(entry => entry.path)]) {
      expect((await fs.stat(path.join(backups, id, file))).mode & 0o777).toBe(0o600);
    }
    expect((await fs.stat(path.join(backups, id))).mode & 0o777).toBe(0o700);
  });

  it('finds a custom storage directory through the manifest', async () => {
    const storageDir = path.join(root, 'elsewhere');
    await writeStore({ storageDir });
    expect((await createBackup({ basePath: store })).stats.chunkCount).toBe(2);
  });

  it('backs up the blobs of a copied store, not those of the store it was copied from', async () => {
    const copy = path.join(root, 'copy');
    await writeStore({ storageDir: path.join(store, 'storage') });
    await fs.cp(store, copy, { recursive: true });
    await fs.rm(path.join(store, 'storage'), { recursive: true });
    expect((await createBackup({ basePath: copy })).stats.chunkCount).toBe(2);
  });

  it('counts chunks it does not contain', async () => {
    const blobs = await writeStore({
      extra: { chunks: [{ id: 'c3', location: { providerId: 'gdrive', key: 'remote' }, healthy: true }] },
    });
    await fs.rm(blobs.c2);
    const { stats } = await createBackup({ basePath: store });
    expect(stats).toMatchObject({ chunkCount: 1, missingChunkCount: 1, externalChunks: { gdrive: 1 } });
  });

  it('backs up the tombstone when an erasure has not reached the blob yet', async () => {
    await writeStore({
      extra: { pendingErasures: [{ kind: 'overwrite', chunkId: 'c1', tombstone: deleteChunkMarker(chunk('c1', 'first memory')) }] },
    });
    const { id } = await createBackup({ basePath: store });
    const copy = JSON.stringify(await snapshot(path.join(backups, id)));
    expect(copy).toContain('second memory');
    expect(copy).not.toContain('first memory');
  });

  it('fails without leaving anything behind', async () => {
    await expect(createBackup({ basePath: store })).rejects.toThrow('no memory store');
    await writeStore();
    await fs.rm(path.join(store, 'storage'), { recursive: true });
    await expect(createBackup({ basePath: store })).rejects.toThrow('None of the 2 locally stored chunks');
    await expect(createBackup({ basePath: store, maxBackups: 0 })).rejects.toThrow('maxBackups');
    expect(await fs.readdir(backups)).toEqual([]);
  });

  it('gives every backup its own id and prunes the oldest of the same store only', async () => {
    const shared = path.join(root, 'shared');
    const other = path.join(root, 'other');
    await writeStore();
    await writeStore({ basePath: other });
    const theirs = await createBackup({ basePath: other, backupPath: shared });
    const made = [];
    for (let i = 0; i < 4; i++) made.push(await createBackup({ basePath: store, backupPath: shared, maxBackups: 2 }));
    expect(new Set(made.map(backup => backup.id)).size).toBe(4);
    const left = (await listBackups(shared)).map(backup => backup.id);
    expect(left).toHaveLength(3);
    expect(left).toEqual(expect.arrayContaining([theirs.id, made[3].id]));
  });
});

describe('bucket selection', () => {
  const nested = () => writeStore({
    chunks: { a: 'in a', b: 'in b', b1: 'in b1', c: 'in c' },
    buckets: [bucket('a', ['a']), bucket('b', ['b'], [bucket('b1', ['b1'])]), bucket('c', ['c'])],
    extra: { profileMemories: [{ id: 'p', bucket: 'c' }, { id: 'q' }], userProfiles: [{ profile: { id: 'u' } }] },
  });
  const target = () => path.join(root, 'target');
  const recoverInto = async (selection: object, id: string) => {
    await recoverFromBackup({ backupPath: backups, backupId: id, targetPath: target(), ...selection });
    return { blobs: await contents(target()), manifest: await readManifest(target()) };
  };

  it('includes only the named buckets with their sub-buckets', async () => {
    await nested();
    const { id, stats } = await createBackup({ basePath: store, includeBuckets: ['b'] });
    expect(stats).toMatchObject({ bucketCount: 2, chunkCount: 2 });
    const { blobs, manifest } = await recoverInto({}, id);
    expect(blobs).toEqual(['in b', 'in b1']);
    expect(manifest).toMatchObject({ profileMemories: [], userProfiles: [] });
  });

  it('keeps the parents of a nested bucket as empty containers', async () => {
    await nested();
    const { id } = await createBackup({ basePath: store, includeBuckets: ['id-b1'] });
    const { blobs, manifest } = await recoverInto({}, id);
    expect(blobs).toEqual(['in b1']);
    expect(manifest.buckets).toMatchObject([{ config: { name: 'b' }, chunkIds: [], subBuckets: [{ chunkIds: ['b1'] }] }]);
  });

  it('excludes buckets on recovery as well, keeping everything else', async () => {
    await nested();
    const { id } = await createBackup({ basePath: store });
    const { blobs, manifest } = await recoverInto({ excludeBuckets: ['c', 'b1'] }, id);
    expect(blobs).toEqual(['in a', 'in b']);
    expect(manifest.profileMemories).toEqual([{ id: 'q' }]);
    expect(manifest.userProfiles).toHaveLength(1);
  });

  it('rejects unknown buckets, and partial recovery over existing data', async () => {
    await nested();
    await expect(createBackup({ basePath: store, includeBuckets: ['a', 'typo'] })).rejects.toThrow('No such bucket: typo');
    const { id } = await createBackup({ basePath: store, includeBuckets: ['a'] });
    const before = await snapshot(store);
    await expect(recoverFromBackup({ targetPath: store, backupId: id, overwriteExisting: true }))
      .rejects.toThrow('would delete all others');
    expect(await snapshot(store)).toEqual(before);
  });
});

describe('recoverFromBackup', () => {
  it('replaces newer data with exactly what was backed up', async () => {
    const blobs = await writeStore();
    const before = await snapshot(store);
    await createBackup({ basePath: store });

    await fs.writeFile(blobs.c1, JSON.stringify(chunk('c1', 'newer text')));
    await fs.writeFile(path.join(store, 'storage', randomUUID()), 'stored after the backup');
    await fs.writeFile(path.join(store, 'storage', 'notes.txt'), 'not ours');
    await fs.writeFile(path.join(store, 'governance', 'keys', 'k2.pem'), 'newer key');

    await expect(recoverFromBackup({ targetPath: store, overwriteExisting: true })).resolves.toBe(true);
    expect(await snapshot(store)).toEqual({ ...before, 'storage/notes.txt': 'not ours' });
    expect((await fs.stat(blobs.c1)).mode & 0o777).toBe(0o600);
  });

  it('refuses to touch a store with data unless told to overwrite', async () => {
    await writeStore();
    const { id } = await createBackup({ basePath: store });
    const before = await snapshot(store);
    await expect(recoverFromBackup({ targetPath: store, overwriteExisting: false })).rejects.toThrow('holds data');

    // A damaged or freshly emptied manifest does not mean that the blobs are disposable.
    for (const manifest of ['{"version":1,"chu', '{"version":1}']) {
      await fs.writeFile(path.join(store, 'manifest.json'), manifest);
      await expect(recoverFromBackup({ targetPath: store, backupId: id })).rejects.toThrow('holds data');
    }
    expect(await snapshot(store)).toEqual({ ...before, 'manifest.json': '{"version":1}' });
    await recoverFromBackup({ targetPath: store, backupId: id, overwriteExisting: true });
    expect(await snapshot(store)).toEqual(before);
  });

  it.each(['storage', 'governance'])('changes nothing when a file in %s is damaged', async directory => {
    await writeStore();
    const { id, files } = await createBackup({ basePath: store });
    const damaged = files.find(file => file.path.startsWith(directory))!;
    await fs.writeFile(path.join(backups, id, damaged.path), 'X'.repeat(damaged.size));
    const before = await snapshot(store);
    await expect(recoverFromBackup({ targetPath: store, overwriteExisting: true })).rejects.toThrow('is damaged');
    await expect(verifyBackup(id, backups)).rejects.toThrow('is damaged');
    await fs.rm(path.join(backups, id, damaged.path));
    await expect(recoverFromBackup({ targetPath: store, overwriteExisting: true })).rejects.toThrow('is missing');
    expect(await snapshot(store)).toEqual(before);
  });

  it('undoes a swap that fails halfway', async () => {
    await writeStore();
    await createBackup({ basePath: store });
    const before = await snapshot(store);
    const rename = fs.rename;
    jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('staged') && to === path.join(store, 'manifest.json')) throw new Error('disk failure');
      return rename(from, to);
    });
    await expect(recoverFromBackup({ targetPath: store, overwriteExisting: true })).rejects.toThrow('disk failure');
    expect(await snapshot(store)).toEqual(before);
  });

  it('keeps the original data and says where it is when undoing fails too', async () => {
    await writeStore();
    await createBackup({ basePath: store });
    const original = await fs.readFile(path.join(store, 'manifest.json'), 'utf-8');
    const rename = fs.rename;
    jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === path.join(store, 'manifest.json') && !String(from).includes('.ic-tmp-')) throw new Error('disk failure');
      return rename(from, to);
    });
    const error = await recoverFromBackup({ targetPath: store, overwriteExisting: true }).catch(e => e);
    const [kept] = (await fs.readdir(store)).filter(name => name.startsWith('pre-recovery-'));
    expect(error.message).toContain(path.join(store, kept));
    expect(await fs.readFile(path.join(store, kept, 'previous', 'manifest.json'), 'utf-8')).toBe(original);
  });

  it('keeps the replaced data on request', async () => {
    const blobs = await writeStore();
    await createBackup({ basePath: store });
    await fs.writeFile(blobs.c1, 'newer');
    await recoverFromBackup({ targetPath: store, overwriteExisting: true, keepReplacedData: true });
    const [kept] = (await fs.readdir(path.join(store, 'storage'))).filter(name => name.startsWith('pre-recovery-'));
    expect(await fs.readFile(path.join(store, 'storage', kept, 'previous', path.basename(blobs.c1)), 'utf-8')).toBe('newer');
    expect((await fs.stat(path.join(store, 'storage', kept))).mode & 0o777).toBe(0o700);
  });

  it('writes blobs to the storage directory of the target, never to the one in the backup', async () => {
    const original = path.join(root, 'original-storage');
    const current = path.join(root, 'current-storage');
    const blobs = await writeStore({ storageDir: original });
    const second = { id: 'second', name: 'Second', tier: 1, type: 'local', basePath: path.join(root, 'second') };
    const manifest = await readManifest(store);
    const key = randomUUID();
    await fs.mkdir(second.basePath);
    await fs.writeFile(path.join(second.basePath, key), JSON.stringify(chunk('c3', 'third')));
    manifest.providers.push(second);
    manifest.chunks.push({ id: 'c3', location: { providerId: 'second', key }, healthy: true });
    await fs.writeFile(path.join(store, 'manifest.json'), JSON.stringify(manifest));
    await createBackup({ basePath: store });
    await fs.writeFile(blobs.c1, 'changed later');

    const target = path.join(root, 'target');
    await recoverFromBackup({ backupPath: backups, targetPath: target, localStoragePath: current });
    expect((await fs.readdir(current)).sort()).toEqual([blobs.c1, blobs.c2].map(blob => path.basename(blob)).sort());
    expect(await fs.readFile(blobs.c1, 'utf-8')).toBe('changed later');
    const recovered = await readManifest(target);
    expect(recovered.providers[0].basePath).toBe(current);
    expect(path.isAbsolute(recovered.providers[1].basePath)).toBe(false);
    expect(await fs.readdir(path.join(target, recovered.providers[1].basePath))).toEqual([key]);
  });

  it('asks for the storage directory of a store that uses a custom one', async () => {
    const storageDir = path.join(root, 'custom');
    await writeStore({ storageDir });
    await createBackup({ basePath: store });
    await expect(recoverFromBackup({ targetPath: store, overwriteExisting: true })).rejects.toThrow('pass localStoragePath');
    await expect(recoverFromBackup({ targetPath: store, overwriteExisting: true, localStoragePath: storageDir })).resolves.toBe(true);
  });

  it('does not forget erasures that a remote provider still has to carry out', async () => {
    await writeStore();
    await createBackup({ basePath: store });
    await writeStore({
      extra: {
        chunks: [{ id: 'r1', location: { providerId: 'gdrive', key: 'erased-1' }, healthy: true }],
        pendingErasures: [
          { kind: 'overwrite', chunkId: 'r1', tombstone: deleteChunkMarker(chunk('r1', 'remote')) },
          { kind: 'remove', location: { providerId: 'gdrive', key: 'erased-2' } },
          { kind: 'remove', location: { providerId: 'local', key: 'gone' } },
        ],
      },
    });
    await recoverFromBackup({ targetPath: store, overwriteExisting: true });
    expect((await readManifest(store)).pendingErasures).toEqual(
      ['erased-1', 'erased-2'].map(key => ({ kind: 'remove', location: { providerId: 'gdrive', key } }))
    );
  });

  it('only picks the latest backup when it is clear which store is meant', async () => {
    const shared = path.join(root, 'shared');
    const other = path.join(root, 'other');
    await writeStore({ chunks: { mine: 'mine' } });
    await writeStore({ basePath: other, chunks: { theirs: 'theirs' } });
    await createBackup({ basePath: store, backupPath: shared });
    await createBackup({ basePath: other, backupPath: shared });
    await recoverFromBackup({ targetPath: store, backupPath: shared, overwriteExisting: true });
    expect(await contents(store)).toEqual(['mine']);
    await expect(recoverFromBackup({ targetPath: path.join(root, 'new'), backupPath: shared })).rejects.toThrow('pass a backupId');
  });

  it('explains why a backup of an earlier version cannot be recovered', async () => {
    await writeStore();
    const id = 'backup-2025-01-01T00-00-00-000Z';
    await fs.mkdir(path.join(backups, id), { recursive: true });
    const old: Record<string, unknown> = { id, timestamp: '2025-01-01T00:00:00.000Z', version: '1.0.0', options: {}, stats: {} };
    await fs.writeFile(path.join(backups, id, 'metadata.json'), JSON.stringify({ ...old, integrityHash: calculateManifestHash(old) }));
    await expect(recoverFromBackup({ targetPath: store, backupId: id })).rejects.toThrow('did not contain the stored memories');
    expect(await listBackups(backups)).toEqual([]);
    expect(reported.pop()?.message).toContain(id);
    expect(await deleteBackup(id, backups)).toBe(true);
  });

  it('rejects metadata that points outside the backup', async () => {
    await writeStore();
    const { id } = await createBackup({ basePath: store });
    const file = path.join(backups, id, 'metadata.json');
    const metadata = JSON.parse(await fs.readFile(file, 'utf-8')) as BackupMetadata;
    for (const bad of ['../../secret', 'governance/../../x', 'storage/0/a/b', '/etc/passwd', 'other/file']) {
      const forged = { ...metadata, files: [...metadata.files, { path: bad, size: 0, sha256: '' }] };
      forged.integrityHash = calculateManifestHash(forged);
      await fs.writeFile(file, JSON.stringify(forged));
      await expect(recoverFromBackup({ targetPath: store, backupId: id })).rejects.toThrow('invalid file list');
    }
    await fs.writeFile(file, JSON.stringify({ ...metadata, timestamp: '2030-01-01T00:00:00.000Z' }));
    await expect(recoverFromBackup({ targetPath: store, backupId: id })).rejects.toThrow('integrity hash');
  });
});

describe('deleteBackup and listBackups', () => {
  it('deletes one backup and says whether it existed', async () => {
    await writeStore();
    const { id } = await createBackup({ basePath: store });
    expect(await deleteBackup(id, backups)).toBe(true);
    expect(await deleteBackup(id, backups)).toBe(false);
    expect(await listBackups(path.join(root, 'none'))).toEqual([]);
  });

  it.each(['', '.', '..', '../victim', 'backup-x/../../victim', 'victim'])('refuses the id %j', async id => {
    await writeStore();
    await createBackup({ basePath: store });
    await fs.mkdir(path.join(backups, 'victim'));
    await fs.mkdir(path.join(store, 'victim'));
    await expect(deleteBackup(id, backups)).rejects.toThrow('Invalid backup id');
    await expect(recoverFromBackup({ targetPath: store, backupId: id })).rejects.toThrow('Invalid backup id');
    expect(await fs.readdir(backups)).toHaveLength(2);
    expect(await fs.readdir(store)).toContain('victim');
  });

  it('does not delete links or directories that are not backups', async () => {
    await fs.mkdir(path.join(backups, 'backup-photos'), { recursive: true });
    await expect(deleteBackup('backup-photos', backups)).rejects.toThrow('is not a backup');
    await fs.symlink(root, path.join(backups, 'backup-link'));
    await expect(deleteBackup('backup-link', backups)).rejects.toThrow('is not a directory');
  });
});

it('brings a store back to life after total loss', async () => {
  const embeddingFunction = async (text: string) => [text.length, 1];
  const open = async () => {
    const manager = new MemoryManager({ basePath: store, embeddingFunction });
    await manager.initialize();
    return manager;
  };
  const shared = path.join(root, 'shared');

  const first = await open();
  const work = first.createBucket({ name: 'work', domain: 'office' });
  const stored = await first.addAndStoreChunk(work, await first.createChunk('the printer is on floor two', { domain: 'office' }));
  first.upsertProfileMemory({ userId: 'u', domain: 'office', key: 'desk', value: 'window', tags: [] });
  await first.flush();
  const keys = first.getSigningJwks();
  const { stats } = await createBackup({ basePath: store, backupPath: shared });
  expect(stats.chunkCount).toBe(1);
  await first.shutdown();
  await fs.rm(store, { recursive: true });

  await recoverFromBackup({ targetPath: store, backupPath: shared });
  const second = await open();
  const { results } = await second.searchMemory('the printer is on floor two');
  expect(results.map(result => result.chunk.id)).toEqual([stored.id]);
  expect((await second.retrieveChunk(stored.id)).content).toBe('the printer is on floor two');
  expect(second.listMemories().profileMemories).toHaveLength(1);
  expect(second.getSigningJwks()).toEqual(keys);
  await second.shutdown();
});
