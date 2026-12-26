import { promises as fs } from 'fs';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import path from 'path';
import { LocalStorageProvider } from '../../src/providers/LocalStorageProvider.js';

const mode = async (target: string) => (await fs.stat(target)).mode & 0o777;

describe('LocalStorageProvider', () => {
  let dir: string;
  let base: string;
  let provider: LocalStorageProvider;

  const at = (key: string) => ({ providerId: 'local', key });
  const used = async () => (await provider.getQuota()).used;
  const connect = async (maxSizeBytes?: number) => {
    provider = new LocalStorageProvider(base, { maxSizeBytes });
    expect(await provider.connect()).toBe(true);
  };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(tmpdir(), 'ic-local-'));
    base = path.join(dir, 'storage');
    await connect();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await provider.disconnect();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('stores, updates, reads and deletes one private file per object', async () => {
    const location = await provider.store('first', { prompt: 'private' });
    expect(await fs.readdir(base)).toEqual([location.key]);
    expect(await mode(base)).toBe(0o700);
    expect(await mode(path.join(base, location.key))).toBe(0o600);

    expect(await provider.update(location, Buffer.from('second'))).toEqual(location);
    expect((await provider.retrieve(location)).toString()).toBe('second');
    expect(await mode(path.join(base, location.key))).toBe(0o600);
    expect(await provider.exists(location)).toBe(true);
    expect(await provider.delete(location)).toBe(true);
    expect(await provider.exists(location)).toBe(false);
    expect(await provider.delete(location)).toBe(false);
    await expect(provider.retrieve(location)).rejects.toThrow(/not found/);
    await expect(provider.update(location, 'x')).rejects.toThrow(/not found/);
    expect(await fs.readdir(base)).toEqual([]);
  });

  it('refuses keys that are not plain file names of its own', async () => {
    const outside = path.join(dir, 'victim');
    await fs.writeFile(outside, 'untouched');
    const keys = ['../victim', outside, '', '.', '..', 'a/b', 'a\\b', 'a\0b', 'x.meta', 'x.ic-tmp-1'];
    for (const key of keys) {
      for (const operation of [
        () => provider.retrieve(at(key)),
        () => provider.update(at(key), 'overwritten'),
        () => provider.exists(at(key)),
        () => provider.delete(at(key)),
      ]) {
        await expect(operation()).rejects.toThrow(/Invalid/);
      }
    }
    await expect(provider.delete({ providerId: 'other', key: randomUUID() })).rejects.toThrow(/belongs to provider/);
    expect(await fs.readFile(outside, 'utf-8')).toBe('untouched');
  });

  it('gives a clear error before connect and after disconnect', async () => {
    const fresh = new LocalStorageProvider(base);
    await expect(fresh.store('x')).rejects.toThrow(/not connected/);
    await expect(fresh.getQuota()).rejects.toThrow(/not connected/);
    await provider.disconnect();
    await expect(provider.exists(at('x'))).rejects.toThrow(/not connected/);
  });

  it('never exceeds the quota, even with concurrent stores', async () => {
    await provider.disconnect();
    await connect(100);
    const results = await Promise.allSettled([1, 2, 3].map(() => provider.store('x'.repeat(60))));
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected', 'rejected']);
    expect((results.find(result => result.status === 'rejected') as PromiseRejectedResult).reason.message)
      .toMatch(/Not enough space available/);
    expect(await provider.getQuota()).toEqual({ used: 60, total: 100, available: 40 });
  });

  it('accounts for updates and deletes, also when they race on one key', async () => {
    await provider.disconnect();
    await connect(100);
    const location = await provider.store('x'.repeat(40));
    await expect(provider.update(location, 'x'.repeat(101))).rejects.toThrow(/Not enough space/);
    expect((await provider.retrieve(location)).length).toBe(40);
    await Promise.all([10, 90, 30].map(size => provider.update(location, 'x'.repeat(size))));
    expect((await provider.retrieve(location)).length).toBe(30);
    expect(await used()).toBe(30);
    await Promise.all([provider.delete(location), provider.delete(location)]);
    expect(await used()).toBe(0);
  });

  it('allows a smaller replacement in a store that is over its quota', async () => {
    const location = await provider.store('x'.repeat(100));
    await provider.disconnect();
    await connect(10);
    expect((await provider.getQuota()).available).toBe(0);
    await provider.update(location, 'x'.repeat(50));
    expect(await used()).toBe(50);
  });

  it('releases the reservation and leaves nothing behind when a write fails', async () => {
    const location = await provider.store('original');
    jest.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error('disk failure'), { code: 'EIO' }));
    await expect(provider.store('new')).rejects.toThrow(/disk failure/);
    await expect(provider.update(location, 'a longer replacement')).rejects.toThrow(/disk failure/);
    jest.restoreAllMocks();
    expect(await used()).toBe('original'.length);
    expect(await fs.readdir(base)).toEqual([location.key]);
    expect((await provider.retrieve(location)).toString()).toBe('original');
  });

  it('leaves nothing behind when a write fails after the file is in place', async () => {
    const { open } = fs;
    jest.spyOn(fs, 'open').mockImplementation((file, ...rest) =>
      (file === base ? Promise.reject(Object.assign(new Error('too many open files'), { code: 'EMFILE' })) : open(file, ...rest)));
    await expect(provider.store('private')).rejects.toThrow(/too many open files/);
    expect(await fs.readdir(base)).toEqual([]);
    expect(await used()).toBe(0);
  });

  it('erases legacy sidecars and reports when one cannot be removed', async () => {
    const [first, second] = [await provider.store('1'), await provider.store('2')];
    const sidecar = (location: { key: string }) => path.join(base, `${location.key}.meta`);
    await fs.writeFile(sidecar(first), 'private');
    // A directory cannot be unlinked, whoever runs the test.
    await fs.mkdir(sidecar(second));
    await provider.disconnect();
    await connect();

    await provider.update(first, 'r');
    await expect(fs.stat(sidecar(first))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(provider.delete(second)).rejects.toThrow(/Failed to delete/);
    await expect(provider.update(second, 'r')).rejects.toThrow(/Failed to update/);
    expect(await provider.exists(second)).toBe(true);

    await fs.rmdir(sidecar(second));
    await fs.writeFile(sidecar(second), 'private');
    expect(await provider.delete(second)).toBe(true);
    expect(await fs.readdir(base)).toEqual([first.key]);
  });

  it('does not report an object as gone when the storage directory is gone', async () => {
    const location = await provider.store('x');
    await fs.rename(base, `${base}-moved`);
    await expect(provider.exists(location)).rejects.toThrow(/Failed to read/);
    await expect(provider.delete(location)).rejects.toThrow(/Failed to delete/);
  });

  it('cleans up, tightens permissions and measures what is there on connect', async () => {
    await provider.disconnect();
    const key = randomUUID();
    await fs.writeFile(path.join(base, key), '12345', { mode: 0o644 });
    await fs.writeFile(path.join(base, `${key}.meta`), '123', { mode: 0o644 });
    await fs.writeFile(path.join(base, `${randomUUID()}.ic-tmp-${randomUUID()}`), 'partial');
    await fs.chmod(base, 0o755);

    await connect();
    expect((await fs.readdir(base)).sort()).toEqual([key, `${key}.meta`]);
    expect(await used()).toBe(8);
    expect(await mode(base)).toBe(0o700);
    expect(await mode(path.join(base, key))).toBe(0o600);
    expect(await mode(path.join(base, `${key}.meta`))).toBe(0o600);
  });

  it('skips files that vanish during the scan but fails on other errors', async () => {
    await provider.store('12345');
    await provider.disconnect();
    const lstat = jest.spyOn(fs, 'lstat');
    lstat.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ENOENT' }));
    expect(await provider.connect()).toBe(true);
    await provider.disconnect();
    lstat.mockRejectedValueOnce(Object.assign(new Error('unreadable'), { code: 'EIO' }));
    expect(await provider.connect()).toBe(false);
    expect(provider.getLastError()?.message).toMatch(/unreadable/);
    expect(await provider.connect()).toBe(true);
    expect(provider.getLastError()).toBeUndefined();
  });

  it('tracks usage without rescanning the directory', async () => {
    const readdir = jest.spyOn(fs, 'readdir');
    await provider.store('12345');
    expect(await used()).toBe(5);
    expect(readdir).not.toHaveBeenCalled();
  });

  it('returns false from connect when the path is unusable, and rejects a bad limit', async () => {
    const file = path.join(dir, 'file');
    await fs.writeFile(file, '');
    const broken = new LocalStorageProvider(path.join(file, 'storage'));
    expect(await broken.connect()).toBe(false);
    expect(await broken.isConnected()).toBe(false);
    expect(broken.getLastError()?.message).toMatch(/Cannot open local storage/);
    expect(() => new LocalStorageProvider(base, { maxSizeBytes: NaN })).toThrow(RangeError);
  });
});
