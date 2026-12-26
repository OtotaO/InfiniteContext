import { Readable } from 'stream';
import { inspect } from 'util';
import { GoogleDriveClient, GoogleDriveProvider, GoogleDriveProviderOptions } from '../../src/providers/GoogleDriveProvider.js';

const credentials = {
  clientId: 'fake-client',
  clientSecret: 'fake-client-secret',
  redirectUri: 'http://localhost',
  refreshToken: 'fake-refresh-token',
};
const FOLDER = 'application/vnd.google-apps.folder';

interface StoredFile {
  name: string;
  mimeType?: string;
  trashed?: boolean;
  content?: Buffer;
  properties: Record<string, string | null>;
  appProperties: Record<string, string | null>;
}

type Params = Record<string, unknown> & {
  fileId?: string;
  requestBody?: Partial<StoredFile> & { parents?: string[] };
  media?: { body: Readable };
};

function apiError(status: number, message = `HTTP error ${status}`): Error {
  return Object.assign(new Error(message), {
    code: status,
    response: { status },
    config: { headers: { Authorization: 'Bearer fake-access-token' }, data: `refresh_token=${credentials.refreshToken}` },
  });
}

/** An in-memory Drive that records its calls. */
class FakeDrive {
  public files = new Map<string, StoredFile>();
  public calls: Array<{ method: string; params: Params }> = [];
  public quota: Record<string, string> = { usage: '100' };
  public failWith?: Error;
  private nextId = 1;

  private handler(method: string, run: (params: Params) => unknown) {
    return async (params: Record<string, unknown>) => {
      this.calls.push({ method, params: params as Params });
      if (this.failWith) throw this.failWith;
      return { data: (await run(params as Params)) as never };
    };
  }

  private find(params: Params): StoredFile {
    const file = this.files.get(params.fileId!);
    if (!file) throw apiError(404);
    return file;
  }

  private async write(file: StoredFile, { requestBody, media }: Params) {
    if (media) file.content = Buffer.concat(await media.body.toArray());
    for (const kind of ['properties', 'appProperties'] as const) {
      for (const [key, value] of Object.entries(requestBody?.[kind] ?? {})) {
        if (value === null) delete file[kind][key];
        else file[kind][key] = value;
      }
    }
  }

  public client: GoogleDriveClient = {
    files: {
      create: this.handler('create', async params => {
        const id = `file-${this.nextId++}`;
        const file: StoredFile = { name: params.requestBody!.name!, mimeType: params.requestBody!.mimeType, properties: {}, appProperties: {} };
        await this.write(file, params);
        this.files.set(id, file);
        return { id };
      }),
      update: this.handler('update', async params => {
        await this.write(this.find(params), params);
        return { id: params.fileId };
      }),
      get: this.handler('get', params => {
        const file = this.find(params);
        return params.alt === 'media' ? Uint8Array.from(file.content!).buffer : { id: params.fileId, ...file };
      }),
      delete: this.handler('delete', params => {
        this.find(params);
        this.files.delete(params.fileId!);
      }),
      list: this.handler('list', () => ({
        files: [...this.files].filter(([, file]) => file.mimeType === FOLDER).map(([id]) => ({ id })),
      })),
    },
    about: { get: this.handler('about', () => ({ storageQuota: this.quota })) },
  };
}

describe('GoogleDriveProvider', () => {
  let drive: FakeDrive;
  let provider: GoogleDriveProvider;

  const create = (options: GoogleDriveProviderOptions = {}) =>
    new GoogleDriveProvider(credentials, { createClient: () => drive.client, ...options });
  const lastCall = () => drive.calls[drive.calls.length - 1];

  beforeEach(async () => {
    drive = new FakeDrive();
    provider = create();
    expect(await provider.connect()).toBe(true);
  });

  it('round-trips data and updates it under the same file ID', async () => {
    const location = await provider.store('first');
    expect(await provider.update(location, Buffer.from('second'))).toEqual(location);
    expect((await provider.retrieve(location)).toString()).toBe('second');
    await provider.update(location, '');
    expect((await provider.retrieve(location)).length).toBe(0);
    expect(lastCall().params.fileId).toBe(location.key);
    expect(drive.files.size).toBe(2); // the folder and one object
    await expect(provider.update({ providerId: 'gdrive', key: 'missing' }, 'x')).rejects.toThrow(/not found/);
  });

  it('exposes only short identifiers as application-private properties', async () => {
    const location = await provider.store('data', {
      id: 'chunk-1',
      hash: `v2:${'a'.repeat(64)}`,
      prompt: 'private '.repeat(50),
      tags: ['private'],
    });
    const { requestBody, keepRevisionForever } = lastCall().params;
    expect(Object.keys(requestBody!).sort()).toEqual(['appProperties', 'name', 'parents']);
    expect(requestBody!.appProperties).toEqual({ chunkId: 'chunk-1', chunkHash: `v2:${'a'.repeat(64)}` });
    expect(keepRevisionForever).toBe(false);

    await provider.update(location, 'x', { id: 'é'.repeat(100) });
    expect(drive.files.get(location.key)!.appProperties).toEqual({});
    expect(lastCall().params.keepRevisionForever).toBe(false);
  });

  it('clears metadata that earlier versions copied into file properties', async () => {
    const location = await provider.store('data');
    drive.files.get(location.key)!.properties = { domain: 'private', tags: '["private"]' };
    await provider.update(location, 'redacted');
    expect(drive.files.get(location.key)!.properties).toEqual({});
  });

  it('reports only a missing file as false', async () => {
    const location = await provider.store('data');
    expect(await provider.exists(location)).toBe(true);
    for (const status of [401, 403, 429, 500]) {
      drive.failWith = apiError(status);
      await expect(provider.exists(location)).rejects.toThrow(`HTTP ${status}`);
      await expect(provider.delete(location)).rejects.toThrow(`HTTP ${status}`);
    }
    drive.failWith = Object.assign(new Error('getaddrinfo failed'), { code: 'ENOTFOUND' });
    await expect(provider.delete(location)).rejects.toThrow(/getaddrinfo/);
    drive.failWith = undefined;
    expect(await provider.delete(location)).toBe(true);
    expect(await provider.delete(location)).toBe(false);
    expect(await provider.exists(location)).toBe(false);
    await expect(provider.delete({ providerId: 'local', key: location.key })).rejects.toThrow(/belongs to provider/);
  });

  it('reports an account without a limit as unlimited', async () => {
    expect(await provider.getQuota()).toEqual({
      used: 100,
      total: Number.MAX_SAFE_INTEGER,
      available: Number.MAX_SAFE_INTEGER,
    });
    drive.quota = { usage: '150', limit: '120' };
    expect(await provider.getQuota()).toEqual({ used: 150, total: 120, available: 0 });
  });

  it('finds its own folder again, quoting the name', async () => {
    const other = create({ folderName: "Bob's \\ memories" });
    await other.connect();
    const { q } = lastCall().params;
    expect(lastCall().method).toBe('list');
    expect(q).toContain("name='Bob\\'s \\\\ memories'");
    expect(q).toContain("'me' in owners");
    expect(drive.files.size).toBe(1);
  });

  it('checks a configured folder instead of claiming to be connected', async () => {
    const missing = create({ folderId: 'nope' });
    expect(await missing.connect()).toBe(false);
    expect(missing.getLastError()?.message).toMatch(/not found/);
    drive.files.set('trash', { name: 'x', mimeType: FOLDER, trashed: true, properties: {}, appProperties: {} });
    expect(await create({ folderId: 'trash' }).connect()).toBe(false);
    expect(await create({ folderId: 'file-1' }).connect()).toBe(true);
  });

  it('keeps the cause of a failed connection without any credentials, and can retry', async () => {
    const failing = create();
    drive.failWith = apiError(400, `invalid_grant for ${credentials.refreshToken}`);
    expect(await failing.connect()).toBe(false);
    expect(await failing.isConnected()).toBe(false);
    const error = failing.getLastError()!;
    expect(error.message).toMatch(/HTTP 400.*invalid_grant/);
    expect(inspect(error, { depth: 10 })).not.toMatch(/fake-(refresh|access)-token|fake-client-secret/);
    await expect(failing.store('x')).rejects.toThrow(/not connected/);

    drive.failWith = undefined;
    expect(await failing.connect()).toBe(true);
    expect(failing.getLastError()).toBeUndefined();
    await failing.disconnect();
    await expect(failing.getQuota()).rejects.toThrow(/not connected/);
  });

  it('loads googleapis only when connecting', () => {
    jest.isolateModules(() => {
      const modules = ['googleapis', 'googleapis/build/src/apis/drive/index.js'];
      modules.forEach(name => jest.doMock(name, () => { throw new Error('loaded too early'); }));
      expect(() => require('../../src/providers/GoogleDriveProvider')).not.toThrow();
      modules.forEach(name => jest.dontMock(name));
    });
  });
});
