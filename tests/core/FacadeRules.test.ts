import path from 'path';
import { promises as fs } from 'fs';
import { InfiniteContext, InfiniteContextOptions, InitializeOptions, RetentionPolicy, StorageTier } from '../../src/index.js';
import { Bucket } from '../../src/core/Bucket.js';
import { GoogleDriveProvider } from '../../src/providers/GoogleDriveProvider.js';
import { LocalStorageProvider } from '../../src/providers/LocalStorageProvider.js';
import { embedWords, FakeProvider, filesContaining, remember, withTempDir } from './helpers.js';

const { CLOUD } = StorageTier;

function create(basePath: string, options: InfiniteContextOptions = {}): InfiniteContext {
  return new InfiniteContext({ basePath, embeddingFunction: embedWords, ...options });
}

async function open(basePath: string, options: InfiniteContextOptions = {}): Promise<InfiniteContext> {
  const context = create(basePath, options);
  await context.initialize();
  return context;
}

async function withContext(
  run: (context: InfiniteContext, dir: string) => Promise<void>,
  options: InfiniteContextOptions = {}
): Promise<void> {
  await withTempDir(async dir => {
    const context = await open(dir, options);
    try {
      await run(context, dir);
    } finally {
      await context.shutdown();
    }
  });
}

const findChunk = (context: InfiniteContext, id: string) => context.getMemoryManager().findChunk(id)!;

/** Names from the bucket of a chunk up to its root. */
function filedUnder(context: InfiniteContext, id: string): string[] {
  const names: string[] = [];
  let bucket: Bucket | undefined = findChunk(context, id).bucket;
  while (bucket) {
    names.push(bucket.getName());
    bucket = context.getMemoryManager().getBucket(bucket.getParentId() ?? '');
  }
  return names;
}

beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); });

describe('filing prompts', () => {
  const recipes = { bucketName: 'Recipes', bucketDomain: 'home' };

  it('keeps using a root bucket after a trace was added to it, also after a restart', () => withTempDir(async dir => {
    const first = await open(dir);
    await first.storeContent('alpha alpha', recipes);
    for (const traceId of ['chat-1', 'chat-2', undefined]) {
      const id = await first.storePromptAndOutput('alpha question', 'alpha answer', { traceId });
      expect(filedUnder(first, id).slice(1)).toEqual(['Recipes']);
    }
    await first.shutdown();

    const second = await open(dir);
    const id = await second.storePromptAndOutput('alpha again', 'alpha answer', { traceId: 'chat-3' });
    expect(filedUnder(second, id)).toEqual(['chat-3', 'Recipes']);
    expect(await second.retrieveContent('alpha', { ...recipes, maxResults: 10 })).toHaveLength(5);
    await second.shutdown();
  }));

  it('knows a bucket created by storing at once', () => withContext(async context => {
    await context.storeContent('beta beta', { bucketName: 'Garden', bucketDomain: 'home' });
    const first = await context.storePromptAndOutput('beta question', 'beta answer');
    expect(filedUnder(context, first)[1]).toBe('Garden');

    const other = await context.storePromptAndOutput('gamma question', 'gamma answer');
    const another = await context.storePromptAndOutput('gamma follow-up', 'gamma answer');
    expect(findChunk(context, another).chunk.metadata.bucketId).not.toBe(findChunk(context, first).chunk.metadata.bucketId);
    expect(filedUnder(context, another).slice(1)).toEqual(filedUnder(context, other).slice(1));
  }));

  it('tells a category from the domain of the same name', () => withContext(async context => {
    const options = { overrideBucket: { name: 'cooking', domain: 'cooking' } };
    for (const traceId of ['t1', 't2']) {
      const id = await context.storePromptAndOutput('alpha', 'alpha', { ...options, traceId });
      expect(filedUnder(context, id)).toEqual([traceId, 'cooking', 'cooking']);
    }
  }));

  it('lets a custom extractor file into a bucket the application made', () => withContext(async context => {
    await context.storeContent('beta', { bucketName: 'atlas', bucketDomain: 'projects' });
    const id = await context.storePromptAndOutput('alpha', 'alpha');
    expect(filedUnder(context, id)).toEqual(['atlas-trace', 'atlas']);
  }, {
    memoryExtractor: {
      extractMemory: async ({ prompt }) => ({
        domain: 'projects', category: 'atlas', memoryTrace: 'atlas-trace', episodeText: prompt,
        timestamp: new Date().toISOString(), userProfileAttributes: {}, confidence: 1,
      }),
    },
  }));

  it.each<[string, { isTrace?: boolean; description?: string }]>([
    ['a trace', { isTrace: true }],
    ['a trace of an earlier version', { description: 'Memory trace: launch' }],
  ])('does not take %s for the bucket a caller names', (_case, marker) => withContext(async context => {
    const manager = context.getMemoryManager();
    const meetings = manager.createBucket({ name: 'work', domain: 'work' }).addSubBucket({ name: 'meetings', domain: 'work' });
    const trace = meetings.addSubBucket({ name: 'launch', domain: 'work', ...marker });
    await remember(manager, 'beta', {}, { bucket: trace });
    await context.updateCategorizer();

    const byCategory = await context.storePromptAndOutput('alpha', 'alpha', { metadata: { category: 'launch' }, traceId: 't1' });
    expect(filedUnder(context, byCategory)).toEqual(['t1', 'launch', 'general']);
    const byName = await context.storeContent('alpha', { bucketName: 'launch', bucketDomain: 'work' });
    expect(filedUnder(context, byName)).toEqual(['launch']);
    const overrideBucket = { name: 'launch', domain: 'work' };
    const byOverride = await context.storePromptAndOutput('alpha', 'alpha', { overrideBucket, traceId: 't2' });
    expect(filedUnder(context, byOverride)).toEqual(['t2', 'launch']);

    expect(context.deleteMemories({ bucket: 'meetings' }).matched).toBe(1);
    expect(context.listMemories().chunks).toHaveLength(3);
  }));

  it.each<[string, (context: InfiniteContext, category: Bucket, trace: Bucket) => unknown]>([
    ['moved', (context, _category, trace) =>
      context.getMemoryManager().createBucket({ name: 'archive', domain: 'work' }).addExistingSubBucket(trace)],
    ['removed', (_context, category, trace) => category.removeSubBucket(trace.getId())],
  ])('keeps the name a caller gave when a trace of the same name is %s', (_case, takeOut) => withContext(async context => {
    const note = await context.storeContent('beta', { bucketName: 'launch', bucketDomain: 'work' });
    const metadata = { domain: 'work', category: 'launch' };
    const id = await context.storePromptAndOutput('alpha', 'alpha', { metadata, traceId: 'launch' });
    expect(filedUnder(context, id)).toEqual(['launch', 'launch']);
    takeOut(context, findChunk(context, note).bucket, findChunk(context, id).bucket);
    expect(filedUnder(context, note)).toEqual(['launch']);
    context.deleteMemories({ bucket: 'launch' });
    expect(context.listMemories().chunks).toEqual([]);
  }));

  it('does not combine half of the caller\'s choice with half of a match', () => withContext(async context => {
    await context.storeContent('beta', recipes);
    await context.storeContent('alpha alpha', { bucketName: 'Taxes', bucketDomain: 'finance' });

    const byCategory = await context.storePromptAndOutput('alpha', 'alpha', { metadata: { category: 'Recipes' } });
    expect(findChunk(context, byCategory).chunk.metadata).toMatchObject({ category: 'Recipes', domain: 'home' });
    const byDomain = await context.storePromptAndOutput('alpha', 'alpha', { metadata: { domain: 'home' } });
    expect(findChunk(context, byDomain).chunk.metadata.domain).toBe('home');
    expect(filedUnder(context, byDomain)).not.toContain('Taxes');
    const matching = await context.storePromptAndOutput('alpha', 'alpha', { metadata: { domain: 'finance' } });
    expect(filedUnder(context, matching)).toContain('Taxes');
  }));
});

describe('words of an erased prompt', () => {
  const secret = 'zebulon';

  it.each<[string, (context: InfiniteContext, id: string) => unknown]>([
    ['is deleted', context => context.deleteMemories({ userId: 'u1' })],
    ['is redacted', context => context.redactMemories({ userId: 'u1' })],
    ['is removed', (context, id) => findChunk(context, id).bucket.removeChunk(id)],
    ['has its bucket removed', (context, id) => context.getMemoryManager().removeBucket(findChunk(context, id).bucket.getId())],
  ])('leave no bucket name behind when the prompt %s', (_case, erase) => withContext(async (context, dir) => {
    const id = await context.storePromptAndOutput(`${secret} alpha`, 'alpha', { userId: 'u1' });
    await context.flush();
    expect(await filesContaining(dir, secret)).not.toEqual([]);
    await erase(context, id);
    await context.flush();
    expect(await filesContaining(dir, secret)).toEqual([]);
  }));

  it.each<[string, { domain?: string }]>([['nothing', {}], ['a domain', { domain: 'home' }]])(
    'do not live on in what others stored beside it, given %s', (_case, metadata) => withContext(async (context, dir) => {
      const first = await context.storePromptAndOutput(`${secret} alpha`, 'alpha', { userId: 'u1', metadata });
      const second = await context.storePromptAndOutput('alpha question', 'alpha', { userId: 'u2', metadata });
      expect(filedUnder(context, second).slice(1)).toEqual(filedUnder(context, first).slice(1));
      expect(JSON.stringify(context.listMemories({ userId: 'u2' }).chunks.map(({ metadata: own }) =>
        [own.category, own.tags, own.memoryHierarchy, own.extractedMemory]))).not.toContain(secret);

      context.deleteMemories({ userId: 'u1' });
      await context.flush();
      expect(await filesContaining(dir, secret)).toEqual([]);
      expect(context.listMemories().chunks).toHaveLength(1);
      expect(await context.retrieveContent('alpha')).toHaveLength(1);
    }));

  it('are gone when the provider was absent during the erasure', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const first = await open(dir, { storageProviders: [cloud] });
    await first.storePromptAndOutput(`${secret} alpha`, 'alpha', { userId: 'u1', preferredTier: CLOUD });
    await first.shutdown();

    const second = await open(dir);
    expect(second.deleteMemories({ userId: 'u1' }).changed).toBe(1);
    await expect(second.shutdown()).rejects.toThrow(/pending/);
    expect(await filesContaining(dir, secret)).toEqual([]);

    await (await open(dir, { storageProviders: [cloud] })).shutdown();
    expect(cloud.contents()).not.toContain(secret);
    expect(await filesContaining(dir, secret)).toEqual([]);
  }));

  it.each<[string, string, InfiniteContextOptions]>([
    ['the trace ID was blank', ' ', {}],
    ['an extractor ignored the trace ID', 'chat-1', {
      memoryExtractor: {
        extractMemory: async ({ prompt }) => ({
          domain: 'general', category: 'chats', memoryTrace: prompt, episodeText: prompt,
          timestamp: new Date().toISOString(), userProfileAttributes: {}, confidence: 1,
        }),
      },
    }],
  ])('are gone from the trace name when the provider was absent and %s', (_case, traceId, options) => withTempDir(async dir => {
    const cloud = new FakeProvider();
    const first = await open(dir, { ...options, storageProviders: [cloud] });
    await first.storePromptAndOutput(`alpha beta gamma. ${secret}`, 'alpha', { userId: 'u1', traceId, preferredTier: CLOUD });
    await first.shutdown();

    const second = await open(dir);
    expect(second.deleteMemories({ userId: 'u1' }).changed).toBe(1);
    await expect(second.shutdown()).rejects.toThrow(/pending/);
    await (await open(dir, { storageProviders: [cloud] })).shutdown();
    expect(cloud.contents()).not.toContain(secret);
    expect(await filesContaining(dir, secret)).toEqual([]);
  }));

  it('leave no bucket name behind when the prompt could not be stored', () => withContext(async (context, dir) => {
    jest.spyOn(LocalStorageProvider.prototype, 'store').mockRejectedValue(new Error('disk full'));
    await expect(context.storePromptAndOutput(`${secret} alpha`, 'alpha')).rejects.toThrow(/disk full/);
    await context.flush();
    expect(await filesContaining(dir, secret)).toEqual([]);
  }));

  it('leave no bucket name behind when the store was closed before the prompt could be stored', () => withTempDir(async dir => {
    const first = await open(dir);
    let fail = () => {};
    const reached = new Promise<void>(resolve => {
      jest.spyOn(LocalStorageProvider.prototype, 'store').mockImplementation(() => new Promise((_resolve, reject) => {
        fail = () => reject(new Error('disk full'));
        resolve();
      }));
    });
    const storing = expect(first.storePromptAndOutput(`${secret} alpha`, 'alpha')).rejects.toThrow(/disk full/);
    await reached;
    const closing = first.shutdown();
    fail();
    await Promise.all([storing, closing]);

    await (await open(dir)).shutdown();
    expect(await filesContaining(dir, secret)).toEqual([]);
  }));

  it('leave no trace name beside a prompt that was stored at the same time', () => withContext(async (context, dir) => {
    const { store } = LocalStorageProvider.prototype;
    jest.spyOn(LocalStorageProvider.prototype, 'store').mockImplementation(function (this: LocalStorageProvider, data, metadata) {
      return data.toString().includes(secret) ? Promise.reject(new Error('disk full')) : store.call(this, data, metadata);
    });
    const [failed, stored] = await Promise.allSettled([secret, 'delta'].map(word =>
      context.storePromptAndOutput(`alpha beta gamma. ${word}`, 'alpha')));
    expect([failed.status, stored.status]).toEqual(['rejected', 'fulfilled']);
    await context.flush();
    expect(await filesContaining(dir, secret)).toEqual([]);
    expect(filedUnder(context, (stored as PromiseFulfilledResult<string>).value))
      .toEqual(['alpha-beta-gamma-delta', 'alpha-beta-gamma', 'general']);
  }));

  it('are not passed on to others after a move to a new store', () => withTempDir(async dir => {
    const outputPath = path.join(dir, 'out.jsonl');
    const old = await open(path.join(dir, 'old'));
    await old.storePromptAndOutput(`${secret} alpha`, 'alpha', { userId: 'u1' });
    await old.exportChunks(old.exportMemories().chunks, { outputPath });
    await old.shutdown();

    const base = path.join(dir, 'new');
    const context = await open(base);
    expect((await context.importChunks({ inputPath: outputPath })).succeeded).toBe(1);
    await context.updateCategorizer();
    const id = await context.storePromptAndOutput('alpha question', 'alpha', { userId: 'u2' });
    expect(filedUnder(context, id)[1]).toBe(`${secret}-alpha`);
    expect(JSON.stringify(findChunk(context, id).chunk.metadata.tags)).not.toContain(secret);
    context.deleteMemories({ userId: 'u1' });
    await context.flush();
    expect(await filesContaining(base, secret)).toEqual([]);
    expect(context.listMemories().chunks).toHaveLength(1);
    await context.shutdown();
  }));

  it('are not taken up again by a prompt that is being stored during the erasure', () => withTempDir(async dir => {
    let blocked: Promise<void> | undefined = undefined;
    let reached = () => {};
    const context = await open(dir, {
      embeddingFunction: async text => {
        if (blocked && text.startsWith('Prompt:')) {
          reached();
          await blocked;
        }
        return embedWords(text);
      },
    });
    await context.storePromptAndOutput(`${secret} alpha`, 'alpha', { userId: 'u1' });
    let release = () => {};
    blocked = new Promise(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { reached = resolve; });
    const storing = context.storePromptAndOutput('alpha question', 'alpha', { userId: 'u2' });
    await waiting;
    context.deleteMemories({ userId: 'u1' });
    release();
    await storing;
    await context.flush();
    expect(await filesContaining(dir, secret)).toEqual([]);
    expect(context.listMemories().chunks).toHaveLength(1);
    await context.shutdown();
  }));
});

describe('profiles', () => {
  const tea = 'I prefer green tea.';

  it('are shown in context to their own user only', () => withContext(async context => {
    await context.storeContent(tea, { userId: 'u1', extractProfile: true });
    await context.storeContent('I prefer black coffee.', { userId: 'u2', extractProfile: true });
    const snippets = (query: string, userId?: string) =>
      context.getMemoryManager().getRelevantProfileSnippets(query, { userId }).map(({ value }) => value);
    expect(snippets('Which tea?', 'u1')).toEqual(['green tea']);
    expect(snippets('Which tea?', 'u2')).toEqual([]);
    expect(snippets('my preferences')).toEqual([]);
    expect(snippets('What are my preferences?', 'u2')).toEqual(['black coffee']);
    for (const unrelated of ['what is the', 'teapots', '']) expect(snippets(unrelated, 'u1')).toEqual([]);

    await context.storeContent(tea, { userId: 'u1', extractProfile: true });
    expect(snippets('tea', 'u1')).toEqual(['green tea']);
  }));

  it('are erased for one user, with a receipt, and stay erased', () => withTempDir(async dir => {
    const first = await open(dir);
    await first.storeContent(tea, { userId: 'u1', extractProfile: true });
    await first.storeContent('I prefer black coffee.', { userId: 'u2', extractProfile: true });
    const receipts = first.getGovernanceReceipts().length;
    expect(await first.deleteUserProfileMemory({ userId: 'u1' })).toBe(1);
    expect(first.getGovernanceReceipts()).toHaveLength(receipts + 1);
    await first.shutdown();

    const second = await open(dir);
    expect(second.getUserProfileMemories('u1')).toEqual([]);
    expect(second.getUserProfileMemories('u2')).toHaveLength(1);
    await second.shutdown();
  }));

  it('are hidden while profiles are off, but can still be erased', () => withContext(async context => {
    await context.storeContent(tea, { userId: 'u1', extractProfile: true });
    context.setProfilePrivacy({ enabled: false });
    expect(context.getUserProfileMemories('u1')).toEqual([]);
    expect(context.listMemories({ userId: 'u1' }).userProfiles).toHaveLength(1);
    expect(context.deleteMemories({ userId: 'u1' }).changed).toBe(2);
    context.setProfilePrivacy({ enabled: true });
    expect(context.getUserProfileMemories('u1')).toEqual([]);
  }));

  it('expire with the memory they came from', () => withContext(async (context, dir) => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    await context.storeContent('I prefer fictionaltea.', { expiresAt, extractProfile: true });
    expect(context.getUserProfileMemories()).toHaveLength(1);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'], now: Date.now() + 120_000 });
    try {
      expect(context.getUserProfileMemories()).toEqual([]);
      expect(context.listMemories().userProfiles).toEqual([]);
      expect(context.getMemoryManager().purgeExpired()).toMatchObject({ matched: 2, changed: 2 });
      await context.flush();
    } finally {
      jest.useRealTimers();
    }
    expect(await filesContaining(dir, 'fictionaltea')).toEqual([]);
  }));

  it('are not kept when their memory was erased before they were stored', () => withContext(async (context, dir) => {
    const storing = context.storeContent('I prefer fictionaltea.', { userId: 'u1', extractProfile: true });
    // The memory becomes visible while the manifest is still being saved.
    while (context.listMemories().chunks.length === 0) await new Promise(resolve => setImmediate(resolve));
    expect(context.deleteMemories({ userId: 'u1' }).changed).toBe(1);
    await storing;
    await context.flush();
    expect(context.getUserProfileMemories()).toEqual([]);
    expect(await filesContaining(dir, 'fictionaltea')).toEqual([]);
  }));

  it('keep a fact until its id is given again', () => withContext(async context => {
    const manager = context.getMemoryManager();
    const fact = manager.upsertProfileMemory({ userId: 'u1', domain: 'home', key: 'city', value: 'Oslo', tags: [] });
    manager.upsertProfileMemory({ ...fact, value: 'Bergen' });
    manager.upsertProfileMemory({ userId: 'u1', domain: 'home', key: 'city', value: 'Tromsø', tags: [] });
    expect(context.listMemories().profileMemories.map(({ value }) => value)).toEqual(['Bergen', 'Tromsø']);
  }));

  it('keep a new value given to a fact that has expired', () => withContext(async context => {
    const given = { userId: 'u1', domain: 'home', key: 'city', tags: [] };
    const { id } = context.upsertProfileMemory({ ...given, value: 'Oslo', expiresAt: '2001-01-01T00:00:00.000Z' });
    expect(context.listMemories().profileMemories).toEqual([]);
    context.upsertProfileMemory({ ...given, id, value: 'Bergen' });
    expect(context.purgeExpired().matched).toBe(0);
    expect(context.listMemories().profileMemories.map(({ value }) => value)).toEqual(['Bergen']);
  }));
});

describe('query filters', () => {
  const chunks = ['chunk'];
  const all = ['chunk', 'fact'];

  async function fill(context: InfiniteContext): Promise<string> {
    const manager = context.getMemoryManager();
    for (const [n, tag] of [['1', 'x'], ['2', 'y']]) {
      const sensitivity = n === '1' ? 'restricted' : 'public';
      await context.storeContent(`alpha ${n}`, {
        userId: `u${n}`, bucketName: `b${n}`, bucketDomain: `d${n}`, sensitivity: sensitivity as never,
        retentionPolicy: RetentionPolicy.STANDARD, metadata: { tags: [tag] },
      });
      manager.upsertProfileMemory({
        userId: `u${n}`, bucket: `b${n}`, domain: `d${n}`, sensitivity: sensitivity as never, key: 'k', value: `alpha ${n}`, tags: [tag],
      });
    }
    return Array.from(manager.getBuckets().values()).find(bucket => bucket.getName() === 'b1')!.getId();
  }

  it.each<[string, string[], (bucketId: string) => object]>([
    ['userId', all, () => ({ userId: 'u1' })],
    ['domain', all, () => ({ domain: 'd1' })],
    ['bucket', all, () => ({ bucket: 'b1' })],
    ['bucketName', all, () => ({ bucketName: 'b1' })],
    ['bucketId', chunks, bucketId => ({ bucketId })],
    ['tag', all, () => ({ tag: 'x' })],
    ['tags', all, () => ({ tags: ['x'] })],
    ['sensitivity', all, () => ({ sensitivity: 'restricted' })],
  ])('%s limits what is listed and erased', (_name, kinds, filter) => withContext(async context => {
    const query = filter(await fill(context));
    const listed = context.listMemories(query);
    expect(listed.chunks.map(({ content }) => content)).toEqual(['alpha 1']);
    expect(listed.profileMemories.map(({ value }) => value)).toEqual(kinds === all ? ['alpha 1'] : []);
    expect(context.deleteMemories(query)).toEqual({ matched: kinds.length, changed: kinds.length });
    const rest = context.listMemories();
    expect(rest.chunks.map(({ content }) => content)).toEqual(['alpha 2']);
    expect(rest.profileMemories.map(({ value }) => value)).toContain('alpha 2');
  }));
});

describe('opening and closing', () => {
  it('checks its settings before it opens anything, so that initialize() can be repeated', () => withTempDir(async dir => {
    const context = create(path.join(dir, 'store'));
    const invalid = { memoryMonitoringConfig: { bucketSizeThresholdMB: -1 } };
    await expect(context.initialize(invalid)).rejects.toThrow();
    await expect(context.initialize({ categorizerOptions: { cacheSize: -1 } })).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual([]);
    await context.initialize();
    await context.storeContent('alpha');
    await context.shutdown();
  }));

  it('applies monitoring thresholds to checks on demand as well', () => withTempDir(async dir => {
    const context = create(dir);
    await context.initialize({ memoryMonitoringConfig: { bucketSizeThresholdMB: 0.000001 } });
    context.addMemoryAlertHandler(() => {});
    await context.storeContent('alpha');
    expect((await context.checkMemory()).map(({ type }) => type)).toContain('bucket-size');
    await context.shutdown();
  }));

  it('stays closed after a recovery', () => withTempDir(async dir => {
    const context = await open(dir);
    await context.storeContent('alpha');
    await context.createBackup();
    await context.shutdown();
    await context.recoverFromBackup({ overwriteExisting: true });
    await expect(context.storeContent('beta')).rejects.toThrow(/shut down/);
    const later = await open(dir);
    expect(later.listMemories().chunks).toHaveLength(1);
    await later.shutdown();
  }));
});

describe('recovering a backup', () => {
  const googleDriveCredentials = {
    clientId: 'fake-client', clientSecret: 'fake-secret', redirectUri: 'http://localhost', refreshToken: 'fake-token',
  };

  it.each<[string, InitializeOptions, boolean]>([
    ['as before', {}, true],
    ['with new credentials', { googleDriveCredentials: { ...googleDriveCredentials, refreshToken: 'other-token' } }, true],
    ['without Google Drive', { addGoogleDrive: false }, false],
  ])('can be followed by initialize() %s when Google Drive was unreachable', (_case, options, usesDrive) => withTempDir(async dir => {
    let reachable = true;
    const drive = GoogleDriveProvider.prototype;
    jest.spyOn(drive, 'connect').mockImplementation(async () => reachable);
    jest.spyOn(drive, 'isConnected').mockImplementation(async () => reachable);
    const context = await open(dir, { googleDriveCredentials });
    await context.storeContent('alpha');
    await context.createBackup();
    reachable = false;
    await expect(context.recoverFromBackup({ overwriteExisting: true })).rejects.toThrow(/could not be connected/);
    await expect(context.initialize()).rejects.toThrow(/could not be connected/);

    reachable = usesDrive;
    await context.initialize(options);
    expect(context.getMemoryManager().getStorageProvider('gdrive') !== undefined).toBe(usesDrive);
    expect(context.listMemories().chunks).toHaveLength(1);
    await context.shutdown();
  }));

  it('leaves the privacy settings of the application in force', () => withTempDir(async dir => {
    const first = await open(dir);
    await first.createBackup();
    await first.shutdown();
    const second = await open(dir, { profileMemory: { enabled: false } });
    await second.storeContent('alpha');
    second.setProfilePrivacy({ disabledFieldKeys: ['name'] });
    await expect(second.recoverFromBackup()).rejects.toThrow(/overwriteExisting/);
    expect(second.getProfilePrivacy()).toMatchObject({ enabled: false, disabledFieldKeys: ['name'] });
    await second.recoverFromBackup({ overwriteExisting: true });
    expect(second.getProfilePrivacy().enabled).toBe(false);
    await second.shutdown();
  }));

  it('uses the storage folders the application configured', () => withTempDir(async dir => {
    const [base, local, disk] = ['store', 'local', 'disk'].map(name => path.join(dir, name));
    const providers = () => ({ storageProviders: [new LocalStorageProvider(local), new LocalStorageProvider(disk, { id: 'disk' })] });
    const first = await open(base, providers());
    // A folder that an earlier configuration left must not be mistaken for the one in use.
    await fs.mkdir(path.join(base, 'storage'));
    await fs.writeFile(path.join(base, 'storage', 'old'), 'stale');
    await first.storeContent('alpha');
    await first.createBackup();
    expect(await filesContaining(path.join(base, 'backups'), 'stale')).toEqual([]);
    await first.storeContent('beta');
    await first.shutdown();

    const second = create(base, providers());
    await second.recoverFromBackup({ overwriteExisting: true });
    await second.initialize();
    expect(second.getUnhealthyChunks()).toEqual([]);
    expect(second.listMemories().chunks.map(({ content }) => content)).toEqual(['alpha']);
    await second.shutdown();
    expect(await filesContaining(local, 'beta')).toEqual([]);
  }));

  it('erases what was stored since, also in a folder that was away meanwhile', () => withTempDir(async dir => {
    const [base, archive] = ['store', 'archive'].map(name => path.join(dir, name));
    const context = await open(base);
    await context.storeContent('alpha');
    await context.createBackup();
    await context.addStorageProvider(Object.assign(new LocalStorageProvider(archive, { id: 'archive' }), { getTier: () => CLOUD }));
    await context.storeContent('beta', { preferredTier: CLOUD });
    await context.shutdown();
    expect(await filesContaining(archive, 'beta')).toHaveLength(1);

    await fs.rename(archive, `${archive}-away`);
    const away = await open(base);
    await away.recoverFromBackup({ overwriteExisting: true });
    await expect(away.shutdown()).rejects.toThrow(/pending/);
    await fs.rename(`${archive}-away`, archive);
    await (await open(base)).shutdown();
    expect(await filesContaining(archive, 'beta')).toEqual([]);
  }));
});
