import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { InfiniteContext } from '../../src/index.js';
import { MemoryManager } from '../../src/core/MemoryManager.js';
import { Chunk } from '../../src/core/types.js';
import { LocalStorageProvider } from '../../src/providers/LocalStorageProvider.js';
import {
  BackupMetadata,
  createBackup, findLatestBackup,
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

  it('leaves chunks that are in no bucket out of an inclusion only', async () => {
    await writeStore({ chunks: { a: 'in a', b: 'in b', u: 'unfiled' }, buckets: [bucket('a', ['a']), bucket('b', ['b'])] });
    const kept = async (selection: object) => {
      const { id } = await createBackup({ basePath: store, ...selection });
      return (await readManifest(path.join(backups, id))).chunks.map((entry: { id: string }) => entry.id);
    };
    expect(await kept({ excludeBuckets: ['b'] })).toEqual(['a', 'u']);
    expect(await kept({ excludeBuckets: ['no such bucket'] })).toEqual(['a', 'b', 'u']);
    expect(await kept({ includeBuckets: ['a'] })).toEqual(['a']);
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

  it('puts the blobs of each local provider where the caller says', async () => {
    const key = randomUUID();
    const second = path.join(root, 'second');
    await writeStore({
      extra: {
        providers: [{ id: 'second', name: 'Second', tier: 1, type: 'local', basePath: second }],
        chunks: [{ id: 'c3', location: { providerId: 'second', key }, healthy: true }],
      },
    });
    await fs.mkdir(second);
    await fs.writeFile(path.join(second, key), JSON.stringify(chunk('c3', 'third')));
    await createBackup({ basePath: store });

    const target = path.join(root, 'target');
    const configured = path.join(root, 'configured');
    await recoverFromBackup({ backupPath: backups, targetPath: target, localStoragePaths: { second: configured } });
    expect(await fs.readdir(configured)).toEqual([key]);
    expect((await readManifest(target)).providers).toMatchObject([{ id: 'second', basePath: configured }]);
    expect(await fs.readdir(target)).not.toContain('storage-0');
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

  describe('with a local provider added after the backup', () => {
    let archive: string;
    let before: Record<string, string>;
    const provider = () => ({ id: 'archive', name: 'Archive', tier: 1, type: 'local', basePath: archive });
    const names = { chunk: randomUUID(), erased: randomUUID(), removed: randomUUID(), profile: randomUUID() };
    const recover = (options: object = {}) => recoverFromBackup({ targetPath: store, overwriteExisting: true, ...options });
    const at = (key: string) => ({ providerId: 'archive', key });

    beforeEach(async () => {
      archive = path.join(root, 'archive');
      await writeStore();
      before = await snapshot(store);
      await createBackup({ basePath: store });

      await fs.mkdir(archive);
      for (const [id, key] of Object.entries(names)) {
        await fs.writeFile(path.join(archive, key), JSON.stringify(chunk(id, `archived ${id}`)));
      }
      const manifest = await readManifest(store);
      manifest.providers.push(provider());
      manifest.chunks.push(
        { id: 'chunk', location: at(names.chunk), healthy: true },
        { id: 'erased', location: at(names.erased), healthy: true }
      );
      manifest.userProfiles = [{ profile: { id: 'u' }, location: at(names.profile) }];
      manifest.pendingErasures = [
        { kind: 'overwrite', chunkId: 'erased', tombstone: deleteChunkMarker(chunk('erased', 'archived erased')) },
        { kind: 'remove', location: at(names.removed) },
      ];
      await fs.writeFile(path.join(store, 'manifest.json'), JSON.stringify(manifest));
    });

    it('removes everything the replaced store kept there, and nothing else', async () => {
      const foreign = randomUUID();
      await fs.writeFile(path.join(archive, foreign), 'of another store');
      await recover();
      expect(await snapshot(archive)).toEqual({ [foreign]: 'of another store' });
      expect(await snapshot(store)).toEqual(before);
    });

    it('keeps what it removes on request', async () => {
      await recover({ keepReplacedData: true });
      const [kept, ...others] = await fs.readdir(archive);
      expect(others).toEqual([]);
      expect((await fs.readdir(path.join(archive, kept, 'previous'))).sort()).toEqual(Object.values(names).sort());
    });

    it('looks for the blobs where the caller says', async () => {
      const moved = path.join(root, 'moved');
      await fs.rename(archive, moved);
      await recover({ localStoragePaths: { archive: moved } });
      expect(await fs.readdir(moved)).toEqual([]);
      expect(await fs.readdir(root)).not.toContain('archive');
    });

    it('also empties the folder used so far if it is inside the store, else reports it, when the caller names another one', async () => {
      const localStoragePaths = { archive: path.join(root, 'current') };
      await fs.mkdir(localStoragePaths.archive);
      const manifest = await fs.readFile(path.join(store, 'manifest.json'), 'utf-8');
      await recover({ localStoragePaths });
      expect((await fs.readdir(archive)).sort()).toEqual(Object.values(names).sort());
      expect(reported.map(({ message }) => message)).toEqual([expect.stringMatching(`Files in ${archive} were left alone`)]);

      await fs.rename(archive, path.join(store, 'old'));
      await fs.writeFile(path.join(store, 'manifest.json'), manifest.replace(JSON.stringify(archive), '"old"'));
      await recover({ localStoragePaths });
      expect(await fs.readdir(path.join(store, 'old'))).toEqual([]);
    });

    it.each(['damaged', 'without the provider'])('reports or removes what is in a folder that the caller names if the index is %s', async state => {
      const manifest = await readManifest(store);
      manifest.providers.pop();
      await fs.writeFile(path.join(store, 'manifest.json'), state === 'damaged' ? '{' : JSON.stringify(manifest));
      await recover({ localStoragePaths: { archive } });
      expect(await fs.readdir(archive)).toHaveLength(state === 'damaged' ? 4 : 0);
      expect(reported.map(({ message }) => message)).toEqual(state === 'damaged'
        ? [expect.stringMatching(`Files in ${archive} were left alone: 4 of them`)] : []);
    });

    it('leaves the removal to the recovered store when the directory is unavailable', async () => {
      const unmounted = path.join(root, 'unmounted');
      await fs.rename(archive, unmounted);
      await recover();
      expect(await fs.readdir(root)).not.toContain('archive');
      const manifest = await readManifest(store);
      expect(manifest.providers).toMatchObject([{ id: 'local' }, provider()]);
      expect(manifest.pendingErasures.map((erasure: { kind: string; location: { key: string } }) =>
        [erasure.kind, erasure.location.key]).sort()).toEqual(Object.values(names).map(key => ['remove', key]).sort());

      await fs.rename(unmounted, archive);
      await fs.rm(path.join(store, 'governance'), { recursive: true }); // Not a real key.
      const manager = new MemoryManager({ basePath: store });
      await manager.initialize();
      await manager.shutdown();
      expect(await fs.readdir(archive)).toEqual([]);
      expect((await readManifest(store)).pendingErasures).toEqual([]);
    });

    it('does not remove blobs that the recovered store refers to', async () => {
      // A backup made while the provider was offline has its chunks but does not list it.
      const manifest = await readManifest(store);
      await fs.writeFile(path.join(store, 'manifest.json'), JSON.stringify({
        ...manifest, providers: manifest.providers.slice(0, 1), pendingErasures: [], userProfiles: [],
        chunks: manifest.chunks.filter(({ id }: { id: string }) => id !== 'erased'),
      }));
      const { id } = await createBackup({ basePath: store });
      await fs.writeFile(path.join(store, 'manifest.json'), JSON.stringify(manifest));
      await recover({ backupId: id });
      expect(await fs.readdir(archive)).toEqual([names.chunk]);
    });

    it('does not mistake recovered blobs for leftovers when providers share a directory', async () => {
      const manifest = await readManifest(store);
      manifest.providers[1].basePath = 'storage';
      await fs.writeFile(path.join(store, 'manifest.json'), JSON.stringify(manifest));
      for (const key of Object.values(names)) await fs.rename(path.join(archive, key), path.join(store, 'storage', key));
      await recover();
      expect(await snapshot(store)).toEqual(before);
    });

    it('can be interrupted at any point without losing data', async () => {
      const all = async () => ({ ...await snapshot(store), ...await snapshot(archive) });
      const live = await all();
      const pristine = path.join(root, 'pristine');
      const copy = async (from: string, to: string) => {
        for (const dir of ['store', 'archive']) {
          await fs.rm(path.join(to, dir), { recursive: true, force: true });
          await fs.cp(path.join(from, dir), path.join(to, dir), { recursive: true });
        }
      };
      await copy(root, pristine);

      const rename = fs.rename;
      let moves = 0;
      const failAt = (limit: number, undo: boolean) => {
        moves = 0;
        jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
          if (!String(from).includes('.ic-tmp-')) {
            moves++;
            if (undo ? moves === limit : moves >= limit) throw new Error('interrupted');
          }
          return rename(from, to);
        });
      };
      failAt(Infinity, true);
      await recover();
      const total = moves;
      expect(total).toBeGreaterThan(Object.keys(live).length);

      for (let limit = 1; limit <= total; limit++) {
        await copy(pristine, root);
        failAt(limit, true);
        await expect(recover()).rejects.toThrow('interrupted');
        expect(await all()).toEqual(live);
        // As if the process were killed: nothing is undone.
        failAt(limit, false);
        await expect(recover()).rejects.toThrow('interrupted');
        expect(Object.values(await all())).toEqual(expect.arrayContaining(Object.values(live)));
      }
    }, 60_000);
  });

  describe('with a second local provider in the backup', () => {
    let archive: string;
    let blobs: Record<string, string>;
    let manifest: { providers: unknown[]; chunks: unknown[]; pendingErasures?: unknown[] };
    const key = randomUUID();
    const recover = (options: object = {}) => recoverFromBackup({ targetPath: store, overwriteExisting: true, ...options });
    const at = (name: string) => ({ providerId: 'archive', key: name });
    const write = (name: string, content: string) =>
      fs.writeFile(path.join(archive, name), JSON.stringify(chunk(name, content)));
    const save = () => fs.writeFile(path.join(store, 'manifest.json'), JSON.stringify(manifest));

    beforeEach(async () => {
      archive = path.join(root, 'archive');
      blobs = await writeStore();
      await fs.mkdir(archive);
      await write(key, 'archived memory');
      manifest = await readManifest(store);
      manifest.providers.push({ id: 'archive', name: 'Archive', tier: 1, type: 'local', basePath: archive });
      manifest.chunks.push({ id: key, location: at(key), healthy: true });
      await save();
    });

    it('keeps memories that the backup refers to but could not copy', async () => {
      const before = { ...await snapshot(store), ...await snapshot(archive) };
      const away = path.join(root, 'away');
      await fs.mkdir(away);
      await fs.rename(archive, path.join(away, 'archive'));
      await fs.rename(blobs.c2, path.join(away, 'c2'));
      expect((await createBackup({ basePath: store })).stats.missingChunkCount).toBe(2);
      await fs.rename(path.join(away, 'archive'), archive);
      await fs.rename(path.join(away, 'c2'), blobs.c2);

      await recover();
      expect({ ...await snapshot(store), ...await snapshot(archive) }).toEqual(before);
    });

    it('removes only what this store kept in a folder that others may use too', async () => {
      await createBackup({ basePath: store });
      const [newer, foreign] = [randomUUID(), randomUUID()];
      await write(newer, 'stored after the backup');
      await write(foreign, 'of another store');
      manifest.chunks.push({ id: newer, location: at(newer), healthy: true });
      await save();
      await recover();
      expect((await fs.readdir(archive)).sort()).toEqual([key, foreign].sort());
    });

    it('refuses while the folder is away, so that a pending erasure is not forgotten', async () => {
      await createBackup({ basePath: store });
      const erased = randomUUID();
      await write(erased, 'erased while the disk was away');
      manifest.pendingErasures = [{ kind: 'remove', location: at(erased) }];
      await save();
      const before = await snapshot(store);
      await fs.rename(archive, `${archive}-away`);
      await expect(recover()).rejects.toThrow(`The folder ${archive} of storage provider "archive" is missing`);
      expect(await snapshot(store)).toEqual(before);
      expect(await fs.readdir(root)).not.toContain('archive');

      await fs.rename(`${archive}-away`, archive);
      await recover();
      expect(await fs.readdir(archive)).toEqual([key]);
    });

    it('puts the blobs back where the store kept them when its index is damaged', async () => {
      await createBackup({ basePath: store });
      const newer = randomUUID();
      await write(newer, 'stored after the backup');
      await fs.writeFile(path.join(store, 'manifest.json'), '{');
      await recover();
      expect((await fs.readdir(store)).sort()).toEqual(['backups', 'governance', 'manifest.json', 'storage']);
      expect((await readManifest(store)).providers[1].basePath).toBe(archive);
      expect((await fs.readdir(archive)).sort()).toEqual([key, newer].sort());
      expect(reported.map(({ message }) => message)).toEqual([
        expect.stringMatching(`Files in ${archive} were left alone: 1 of them`),
      ]);
    });

    it('does not guess another folder when the index is damaged and the recorded one is away', async () => {
      await createBackup({ basePath: store });
      await fs.writeFile(path.join(store, 'manifest.json'), '{');
      await fs.rename(archive, `${archive}-away`);
      const before = await snapshot(store);
      await expect(recover()).rejects.toThrow(`The folder ${archive} of storage provider "archive" is missing`);
      expect(await snapshot(store)).toEqual(before);
      await recover({ localStoragePaths: { archive: `${archive}-away` } });
      expect(await fs.readdir(`${archive}-away`)).toEqual([key]);
    });

    it('refuses to create the recorded folder anew when the index is damaged, even if the caller names it', async () => {
      await createBackup({ basePath: store });
      await fs.writeFile(path.join(store, 'manifest.json'), '{');
      await fs.rename(archive, `${archive}-away`);
      await expect(recover({ localStoragePaths: { archive } })).rejects.toThrow(`The folder ${archive} of storage provider "archive" is missing`);
      expect(await fs.readdir(root)).not.toContain('archive');
    });

    it('removes what a provider added since kept in the same folder', async () => {
      await createBackup({ basePath: store });
      const [newer, erased, foreign] = [randomUUID(), randomUUID(), randomUUID()];
      await write(newer, 'stored after the backup');
      await write(erased, 'erased after the backup');
      await write(foreign, 'of another store');
      manifest.providers.push({ id: 'added', name: 'Added', tier: 1, type: 'local', basePath: archive });
      manifest.chunks.push({ id: newer, location: { providerId: 'added', key: newer }, healthy: true });
      manifest.pendingErasures = [{ kind: 'remove', location: { providerId: 'added', key: erased } }];
      await save();
      await recover();
      expect((await fs.readdir(archive)).sort()).toEqual([key, foreign].sort());
    });

    it.each([
      ['lists', 2],
      ['does not list', 1],
    ])('carries out a pending erasure of a memory that the backup could not copy, if it %s the provider', async (_case, listed) => {
      const { providers } = manifest;
      manifest.providers = providers.slice(0, listed);
      await save();
      await fs.rename(archive, `${archive}-away`);
      await createBackup({ basePath: store });
      Object.assign(manifest, { providers, chunks: manifest.chunks.slice(0, 2), pendingErasures: [{ kind: 'remove', location: at(key) }] });
      await save();
      await fs.rename(`${archive}-away`, archive);
      await recover();
      expect(await fs.readdir(archive)).toEqual([]);
    });

    it('reports newer files in a folder outside the store when a new index was started since', async () => {
      await createBackup({ basePath: store });
      const newer = randomUUID();
      await write(newer, 'stored after the backup');
      Object.assign(manifest, { buckets: [], chunks: [] });
      await save();
      await recover();
      expect((await fs.readdir(archive)).sort()).toEqual([key, newer].sort());
      expect(reported.map(({ message }) => message)).toEqual([
        expect.stringMatching(`Files in ${archive} were left alone: 1 of them`),
      ]);
    });

    it('puts the blobs back where the store kept them when a new index does not list the provider', async () => {
      await createBackup({ basePath: store });
      Object.assign(manifest, { providers: manifest.providers.slice(0, 1), buckets: [], chunks: [] });
      await save();
      await recover();
      expect((await fs.readdir(store)).sort()).toEqual(['backups', 'governance', 'manifest.json', 'storage']);
      expect((await readManifest(store)).providers[1].basePath).toBe(archive);
      expect(await fs.readdir(archive)).toEqual([key]);
    });

    it('erases in the folder of a provider that was removed since', async () => {
      await createBackup({ basePath: store });
      const [newer, erased] = [randomUUID(), randomUUID()];
      await write(newer, 'stored after the backup');
      await write(erased, 'erased after the backup');
      manifest.providers.pop();
      manifest.chunks.push({ id: newer, location: at(newer), healthy: true });
      manifest.pendingErasures = [{ kind: 'remove', location: at(erased) }];
      await save();
      await recover();
      expect(await fs.readdir(archive)).toEqual([key]);
    });

    it('removes newer memories from the old folder inside the store when the caller names another one', async () => {
      const [old, current] = [path.join(store, 'old'), path.join(root, 'current')];
      await fs.rename(archive, old);
      Object.assign(manifest.providers[1] as object, { basePath: 'old' });
      await save();
      await createBackup({ basePath: store });
      const newer = randomUUID();
      await fs.writeFile(path.join(old, newer), 'stored after the backup');
      manifest.chunks.push({ id: newer, location: at(newer), healthy: true });
      await save();
      await recover({ localStoragePaths: { archive: current } });
      expect(await fs.readdir(old)).toEqual([]);
      expect(await fs.readdir(current)).toEqual([key]);
    });

    it('keeps and reports the only copy of a memory in the old folder when the caller names another one', async () => {
      const old = path.join(store, 'old');
      Object.assign(manifest.providers[1] as object, { basePath: 'old' });
      await save();
      await createBackup({ basePath: store });
      await fs.rename(archive, old);
      await recover({ localStoragePaths: { archive: path.join(root, 'current') } });
      expect(await fs.readdir(old)).toEqual([key]);
      expect(reported.map(({ message }) => message)).toEqual([expect.stringMatching(`Files in ${old} were left alone: 1 of them`)]);
    });

    it('reports a missing old folder that may come back, unless it was only renamed', async () => {
      await createBackup({ basePath: store });
      const renamed = `${archive}-renamed`;
      await fs.rename(archive, renamed);
      const index = await fs.readFile(path.join(store, 'manifest.json'));
      await recover({ localStoragePaths: { archive: renamed } });
      expect(reported).toEqual([]);
      await fs.writeFile(path.join(store, 'manifest.json'), index);
      await recover({ localStoragePaths: { archive: path.join(root, 'current') } });
      expect(reported.map(({ message }) => message)).toEqual([
        expect.stringMatching(`Files in ${archive} were left alone: .* this one is missing`),
      ]);
    });

    it('does not touch the folders of the original when a copy of its store is recovered', async () => {
      await createBackup({ basePath: store });
      const newer = randomUUID();
      await write(newer, 'stored after the backup');
      manifest.chunks.push({ id: newer, location: at(newer), healthy: true });
      await save();
      const targetPath = path.join(root, 'copy');
      await fs.cp(store, targetPath, { recursive: true });
      const before = await snapshot(archive);
      await expect(recover({ targetPath })).rejects.toThrow(`is also used by the store at ${store}`);
      await recover({ targetPath, localStoragePaths: { archive: path.join(targetPath, 'archive') } });
      expect(await snapshot(archive)).toEqual(before);
      // A store that was moved, not copied, still uses its folder.
      await fs.cp(path.join(store, 'manifest.json'), path.join(targetPath, 'manifest.json'));
      await fs.rm(store, { recursive: true });
      await recover({ targetPath });
      expect(await fs.readdir(archive)).toEqual([key]);
    });

    it('leaves the old folder outside the store alone, and says so, when the caller names another one', async () => {
      const current = path.join(root, 'current');
      await createBackup({ basePath: store });
      const before = await snapshot(archive);
      await recover({ localStoragePaths: { archive: current } });
      expect(await snapshot(archive)).toEqual(before);
      expect(await fs.readdir(current)).toEqual([key]);
      expect(reported.map(({ message }) => message)).toEqual([
        expect.stringMatching(`Files in ${archive} were left alone: Storage provider "archive" now uses another folder`),
      ]);
    });

    it('recovers a store that keeps the blobs of both in one folder', async () => {
      await fs.rename(path.join(archive, key), path.join(store, 'storage', key));
      Object.assign(manifest.providers[1] as object, { basePath: 'storage' });
      await save();
      const before = await snapshot(store);
      await createBackup({ basePath: store });
      await fs.writeFile(path.join(store, 'storage', randomUUID()), 'stored after the backup');
      await recover();
      expect(await snapshot(store)).toEqual(before);
    });

    it('gives a further provider a folder that no other one uses', async () => {
      const targetPath = path.join(root, 'target');
      const recoverInto = async () => {
        const { id } = await createBackup({ basePath: store });
        await recoverFromBackup({ targetPath, backupPath: backups, backupId: id, overwriteExisting: true });
      };
      await recoverInto();
      const cold = path.join(root, 'cold');
      const coldKey = randomUUID();
      await fs.mkdir(cold);
      await fs.writeFile(path.join(cold, coldKey), JSON.stringify(chunk(coldKey, 'cold memory')));
      // Listed first, so that it would get the folder that the archive got before.
      manifest.providers.splice(1, 0, { id: 'cold', name: 'Cold', tier: 1, type: 'local', basePath: cold });
      manifest.chunks.push({ id: coldKey, location: { providerId: 'cold', key: coldKey }, healthy: true });
      await save();
      for (let round = 0; round < 2; round++) {
        await recoverInto();
        const { providers } = await readManifest(targetPath);
        expect(new Set(providers.map(({ basePath }: { basePath: string }) => basePath)).size).toBe(3);
        expect(await contents(targetPath)).toEqual(['archived memory', 'cold memory', 'first memory', 'second memory']);
      }
    });
  });

  it('has an index at every moment, or a killed recovery would leave a store that opens empty', async () => {
    await writeStore();
    await createBackup({ basePath: store });
    const rename = fs.rename;
    const missing: string[] = [];
    let moves = 0;
    jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      moves++;
      if (!(await fs.readdir(store)).includes('manifest.json')) missing.push(String(from));
      return rename(from, to);
    });
    await recoverFromBackup({ targetPath: store, overwriteExisting: true });
    expect(moves).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });

  describe('of an open store', () => {
    const open = async (options: object = {}) => {
      const context = new InfiniteContext({ basePath: store, embeddingFunction: async text => [text.length, 1], ...options });
      await context.initialize({ initializeCategorizer: false });
      return context;
    };

    it('changes nothing if the folder of a configured provider is missing', async () => {
      const first = await open();
      await first.storeContent('before the backup', { summarize: false });
      await first.createBackup();
      await first.shutdown();

      const archive = path.join(root, 'archive');
      const context = await open({ storageProviders: [new LocalStorageProvider(archive, { id: 'archive' })] });
      await context.storeContent('after the backup', { summarize: false });
      await fs.rename(archive, `${archive}-away`);
      await expect(context.recoverFromBackup({ overwriteExisting: true })).rejects.toThrow(`The folder ${archive}`);
      expect(context.listMemories().chunks.map(({ content }) => content).sort()).toEqual(['after the backup', 'before the backup']);
      await fs.rename(`${archive}-away`, archive);
      await context.shutdown();
    });

    it('keeps its memories if its own folder outside the store is missing', async () => {
      const disk = path.join(root, 'disk');
      const context = await open({ storageProviders: [new LocalStorageProvider(disk)] });
      await context.storeContent('before the backup', { summarize: false });
      await context.createBackup();
      await fs.rename(disk, `${disk}-away`);
      await expect(context.recoverFromBackup({ overwriteExisting: true })).rejects.toThrow(`The folder ${disk}`);
      expect(context.listMemories().chunks.map(({ content }) => content)).toEqual(['before the backup']);
      await fs.mkdir(disk);
      await context.recoverFromBackup({ overwriteExisting: true });
      expect(context.listMemories().chunks.map(({ content }) => content)).toEqual(['before the backup']);
      await context.shutdown();
    });

    it('refuses folders that it would not read afterwards', async () => {
      const [archive, other] = [path.join(root, 'archive'), path.join(root, 'other')];
      const context = await open({ storageProviders: [new LocalStorageProvider(archive, { id: 'archive' })] });
      await context.storeContent('before the backup', { summarize: false });
      await context.createBackup();
      for (const options of [{ localStoragePath: other }, { localStoragePaths: { archive: other } }]) {
        await expect(context.recoverFromBackup({ overwriteExisting: true, ...options })).rejects.toThrow('This instance reads the memories');
      }
      expect(context.listMemories().chunks).toHaveLength(1);
      await context.recoverFromBackup({ overwriteExisting: true, localStoragePath: path.join(store, 'storage'), localStoragePaths: { archive } });
      expect(context.listMemories().chunks).toHaveLength(1);
      await context.shutdown();
    });

    it('says that the store was replaced if it cannot be opened afterwards', async () => {
      const context = await open();
      await context.storeContent('before the backup', { summarize: false });
      await context.createBackup();
      await context.storeContent('after the backup', { summarize: false });
      jest.spyOn(MemoryManager.prototype, 'initialize').mockRejectedValueOnce(new Error('disk failure'));
      await expect(context.recoverFromBackup({ overwriteExisting: true }))
        .rejects.toThrow('The backup was recovered, but the store could not be opened: disk failure');
      await context.initialize({ initializeCategorizer: false });
      expect(context.listMemories().chunks.map(({ content }) => content)).toEqual(['before the backup']);
      await context.shutdown();
    });
  });

  it('says so when it passes over a newer backup', async () => {
    await writeStore();
    const old = await createBackup({ basePath: store });
    const damage = async (when: string) => {
      const id = `backup-${when}T00-00-00-000Z-0`;
      await fs.mkdir(path.join(backups, id));
      await fs.writeFile(path.join(backups, id, 'metadata.json'), '{');
      return id;
    };
    await damage('2020-01-01');
    const newer = [await damage('2999-01-01'), await damage('2999-01-02')];
    await recoverFromBackup({ targetPath: store, overwriteExisting: true });
    expect(reported.map(({ recoverable }) => recoverable)).toEqual([true, true]);
    for (const id of newer) {
      expect(reported.filter(({ message }) => message.includes(old.id) && message.includes(id))).toHaveLength(1);
    }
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
    await expect(recoverFromBackup({ targetPath: path.join(root, 'new'), backupPath: shared })).rejects.toThrow('several other stores');

    // One that cannot be read may be of this store: another one's is then no safe guess.
    const single = path.join(root, 'single');
    await createBackup({ basePath: other, backupPath: single });
    const target = path.join(root, 'new');
    expect((await findLatestBackup(single, target)).sourcePath).toBe(await fs.realpath(other));
    await fs.mkdir(path.join(single, 'backup-2020-01-01T00-00-00-000Z-0'));
    await expect(recoverFromBackup({ targetPath: target, backupPath: single })).rejects.toThrow('may be of this one');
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

  it('can repeat a deletion that was interrupted', async () => {
    await writeStore();
    const old = await createBackup({ basePath: store });
    const stuck = path.join(backups, old.id, old.files.find(file => file.path.startsWith('storage'))!.path);
    const rm = fs.rm;
    jest.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (!stuck.startsWith(String(target))) return rm(target, options);
      for (const name of Object.keys(await snapshot(String(target)))) {
        if (path.join(String(target), name) !== stuck) await fs.unlink(path.join(String(target), name));
      }
      throw new Error('file is busy');
    });
    await createBackup({ basePath: store, maxBackups: 1 });
    expect(reported.pop()?.message).toContain('file is busy');
    await expect(deleteBackup(old.id, backups)).rejects.toThrow('file is busy');
    expect((await listBackups(backups)).map(({ id }) => id)).toContain(old.id);
    await expect(verifyBackup(old.id, backups)).rejects.toThrow('is missing');

    jest.restoreAllMocks();
    expect(await deleteBackup(old.id, backups)).toBe(true);
    expect(await fs.readdir(backups)).not.toContain(old.id);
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
