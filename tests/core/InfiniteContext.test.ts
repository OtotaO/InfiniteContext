import { promises as fs } from 'fs';
import path from 'path';
import { InfiniteContext, InfiniteContextOptions } from '../../src/index.js';
import { MemoryAlert, RetentionPolicy, SensitivityLevel, StorageTier } from '../../src/index.js';
import { embedWords, FakeProvider, filesContaining, withTempDir } from './helpers.js';

async function withContext(
  run: (context: InfiniteContext, dir: string) => Promise<void>,
  options: InfiniteContextOptions = {}
): Promise<void> {
  await withTempDir(async dir => {
    const context = new InfiniteContext({ basePath: dir, embeddingFunction: embedWords, ...options });
    await context.initialize();
    try {
      await run(context, dir);
    } finally {
      await context.shutdown();
    }
  });
}

const reopen = async (dir: string): Promise<InfiniteContext> => {
  const context = new InfiniteContext({ basePath: dir, embeddingFunction: embedWords });
  await context.initialize();
  return context;
};

const contents = (results: Array<{ chunk: { content: string } }>) => results.map(({ chunk }) => chunk.content);

describe('configuration', () => {
  it('uses a custom embedding function and chat client', () => withTempDir(async dir => {
    const create = jest.fn(async () => ({ choices: [{ message: { content: 'model summary' } }] }));
    const context = new InfiniteContext({
      basePath: dir, embeddingFunction: embedWords, llmClient: { chat: { completions: { create } } }, llmModel: 'fake-model',
    });
    expect(await context.summarize('Some fictional text.')).toEqual(['model summary']);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ model: 'fake-model' }), expect.anything());
  }));

  it('rejects settings it could not honour', () => withTempDir(async dir => {
    await expect(new InfiniteContext({ basePath: dir }).initialize({ addGoogleDrive: true })).rejects.toThrow(/Credentials/);
    await expect(new InfiniteContext({ basePath: dir }).initialize({ initializeCategorizer: true })).rejects.toThrow(/embedding/);
    expect(() => new InfiniteContext({ basePath: dir, storageProviders: [new FakeProvider(), new FakeProvider()] }))
      .toThrow(/ID fake/);
    const offline = new FakeProvider();
    offline.connected = offline.canConnect = false;
    await expect(new InfiniteContext({ basePath: dir, storageProviders: [offline] }).initialize()).rejects.toThrow(/unreachable/);
  }));

  it('applies the monitoring thresholds and reports alerts', () => withTempDir(async dir => {
    const context = new InfiniteContext({ basePath: dir, embeddingFunction: embedWords });
    const alerts: MemoryAlert[] = [];
    context.addMemoryAlertHandler(alert => alerts.push(alert));
    await context.initialize({ enableMemoryMonitoring: true, memoryMonitoringConfig: { bucketSizeThresholdMB: 0.000001 } });
    await context.storeContent('alpha');
    const reported = await context.checkMemory();
    expect(reported.map(({ type }) => type)).toContain('bucket-size');
    expect(alerts.map(({ id }) => id)).toEqual(expect.arrayContaining(reported.map(({ id }) => id)));
    expect((await context.getMemoryStats()).totalStats.chunkCount).toBe(1);
    await context.shutdown();
  }));

  it('restores chunks of a configured provider after a restart', () => withTempDir(async dir => {
    const cloud = new FakeProvider();
    for (const expected of [1, 2]) {
      const context = new InfiniteContext({ basePath: dir, embeddingFunction: embedWords, storageProviders: [cloud] });
      await context.initialize();
      await context.storeContent('alpha', { preferredTier: StorageTier.CLOUD });
      expect(context.listMemories().chunks).toHaveLength(expected);
      await context.shutdown();
    }
    expect(cloud.blobs.size).toBe(2);
  }));

  it('does not write anything on import or construction', () => withTempDir(async dir => {
    new InfiniteContext({ basePath: path.join(dir, 'store') });
    expect(await fs.readdir(dir)).toEqual([]);
  }));
});

describe('storing content', () => {
  it('records the user, episode and trace, and keeps retention defaults', () => withContext(async context => {
    await context.storeContent('alpha', { userId: 'u1', episodeId: 'e1', traceId: 't1' });
    const [{ metadata }] = context.listMemories({ userId: 'u1' }).chunks;
    expect(metadata).toMatchObject({
      userId: 'u1', episodeId: 'e1', traceId: 't1',
      retentionPolicy: RetentionPolicy.STANDARD, sensitivity: SensitivityLevel.INTERNAL,
    });
    expect(context.deleteMemories({ userId: 'u1' }).changed).toBe(1);
  }));

  it('honours a preferred tier of 0', () => {
    const memory = new FakeProvider('ram', StorageTier.MEMORY);
    return withContext(async context => {
      await context.storeContent('alpha', { preferredTier: StorageTier.MEMORY });
      expect(memory.blobs.size).toBe(1);
    }, { storageProviders: [memory] });
  });

  it('links extracted profile facts to the content they came from', () => withContext(async context => {
    const id = await context.storeContent('I prefer green tea.', { extractProfile: true, userId: 'u1' });
    const [profile] = context.getUserProfileMemories('u1');
    expect(profile.sourceEpisodeIds).toEqual([id]);
    expect(context.listMemories().chunks[0].metadata.profileMemoryIds).toEqual([profile.id]);
  }));
});

describe('retrieval', () => {
  it('finds the best match whatever else its bucket holds', () => withContext(async context => {
    for (const other of ['one', 'two', 'three', 'four']) {
      for (let i = 0; i < 3; i++) await context.storeContent('alpha beta', { bucketName: other });
    }
    await context.storeContent('alpha', { bucketName: 'mixed' });
    for (let i = 0; i < 6; i++) await context.storeContent('gamma', { bucketName: 'mixed' });
    const [best] = await context.retrieveContent('alpha', { maxResults: 1 });
    expect(best.chunk.content).toBe('alpha');
  }));

  it('filters by name or domain alone', () => withContext(async context => {
    await context.storeContent('alpha one', { bucketName: 'a', bucketDomain: 'x' });
    await context.storeContent('alpha two', { bucketName: 'b', bucketDomain: 'x' });
    await context.storeContent('alpha three', { bucketName: 'a', bucketDomain: 'y' });
    expect(contents(await context.retrieveContent('alpha', { bucketName: 'a' })).sort()).toEqual(['alpha one', 'alpha three']);
    expect(contents(await context.retrieveContent('alpha', { bucketDomain: 'x' })).sort()).toEqual(['alpha one', 'alpha two']);
    expect(await context.retrieveContent('alpha', { bucketName: 'missing' })).toEqual([]);
  }));

  it('takes a minimum score of 0 literally', () => withContext(async context => {
    await context.storeContent('alpha');
    await context.storeContent('beta');
    expect(await context.retrieveContent('alpha')).toHaveLength(1);
    expect(await context.retrieveContent('alpha', { minScore: 0 })).toHaveLength(2);
  }));

  it('embeds a plain query once', async () => {
    const embeddingFunction = jest.fn(embedWords);
    await withContext(async context => {
      await context.storeContent('alpha', { bucketName: 'a' });
      await context.storeContent('beta', { bucketName: 'b' });
      embeddingFunction.mockClear();
      await context.retrieveContent('alpha');
      expect(embeddingFunction).toHaveBeenCalledTimes(1);
    }, { embeddingFunction });
  });
});

describe('storing prompts and outputs', () => {
  it('files an episode under the bucket the categorizer matched', () => withContext(async context => {
    for (let i = 0; i < 3; i++) await context.storeContent('alpha alpha alpha', { bucketName: 'Alpha Notes', bucketDomain: 'science' });
    await context.updateCategorizer();
    await context.storePromptAndOutput('alpha', 'alpha alpha');
    expect(context.listMemories({ bucketName: 'Alpha Notes' }).chunks).toHaveLength(4);
    expect(await context.retrieveContent('alpha', { bucketName: 'Alpha Notes', bucketDomain: 'science' })).toHaveLength(4);
  }));

  it('stores in the override bucket, shares it with storeContent, and learns from it', () => withContext(async context => {
    const overrideBucket = { name: 'Chosen', domain: 'science' };
    await context.storePromptAndOutput('delta question', 'delta answer', { overrideBucket });
    await context.storeContent('delta note', { bucketName: 'Chosen', bucketDomain: 'science' });
    const found = await context.retrieveContent('delta', { bucketName: 'Chosen', bucketDomain: 'science' });
    expect(contents(found).sort()).toEqual(['Prompt: delta question\n\nOutput: delta answer', 'delta note'].sort());

    const id = await context.storePromptAndOutput('delta question again', 'delta answer');
    const stored = context.listMemories().chunks.find(chunk => chunk.id === id)!;
    expect(stored.metadata).toMatchObject({ category: 'Chosen', domain: 'science' });
  }));

  it('gives hierarchical retrieval the category and trace', () => withContext(async context => {
    await context.storePromptAndOutput('alpha question', 'alpha answer', { traceId: 'thread-7', userId: 'u1' });
    const { results } = await context.getMemoryManager().searchMemory('alpha', { mode: 'hierarchical' });
    const { category, memoryTraceId } = results[0].chunk.metadata;
    expect(memoryTraceId).toBe('thread-7');
    expect(results[0].path.map(({ label }) => label)).toEqual(expect.arrayContaining([category, 'thread-7']));
    expect(context.listMemories({ userId: 'u1' }).chunks).toHaveLength(1);
  }));

  it('erases every copy of the text it derived', () => withContext(async (context, dir) => {
    await context.storePromptAndOutput('Tell fictionalsecret about alpha', 'fictionalsecret output', { userId: 'u1', extractProfile: true });
    await context.flush();
    expect(await filesContaining(dir, 'fictionalsecret')).not.toEqual([]);
    context.redactMemories({ userId: 'u1' });
    await context.flush();
    expect(await filesContaining(dir, 'fictionalsecret')).toEqual([]);
    expect(JSON.stringify(context.exportMemories({ includeDeleted: true }))).not.toContain('fictionalsecret');
  }));

  it('keeps no profile attributes when profiles are disabled', () => withContext(async context => {
    const attributes = async () => {
      const id = await context.storePromptAndOutput('My name is Alice. I prefer tea.', 'Noted.', { extractProfile: true });
      const { metadata } = context.listMemories().chunks.find(chunk => chunk.id === id)!;
      return (metadata.extractedMemory as { userProfileAttributes: object }).userProfileAttributes;
    };
    expect(await attributes()).toEqual({});
    expect(context.listMemories().userProfiles).toEqual([]);
    context.setProfilePrivacy({ enabled: true, disabledFieldKeys: ['name'] });
    expect(await attributes()).toEqual({ preferences: ['tea'] });
  }, { profileMemory: { enabled: false } }));

  it('lets a custom extractor decide', () => withContext(async context => {
    const id = await context.storePromptAndOutput('alpha', 'beta');
    expect(context.listMemories().chunks.find(chunk => chunk.id === id)!.metadata)
      .toMatchObject({ domain: 'custom-domain', category: 'custom-category', memoryTraceId: 'custom-trace' });
  }, {
    memoryExtractor: {
      extractMemory: async ({ prompt }) => ({
        domain: 'custom-domain', category: 'custom-category', memoryTrace: 'custom-trace',
        episodeText: prompt, timestamp: new Date().toISOString(), userProfileAttributes: {}, confidence: 1,
      }),
    },
  }));
});

describe('profile privacy', () => {
  it('is remembered across restarts and applied to extraction', () => withTempDir(async dir => {
    const first = await reopen(dir);
    first.setProfilePrivacy({ enabled: false });
    await first.shutdown();
    const second = await reopen(dir);
    await second.storeContent('I prefer green tea.', { extractProfile: true });
    expect(second.getUserProfileMemories()).toEqual([]);
    expect(second.listMemories().chunks[0].metadata.profileMemoryIds).toBeUndefined();
    await second.shutdown();
  }));
});

describe('backup and recovery', () => {
  it('brings back what the store held and stays usable', () => withContext(async (context, dir) => {
    await context.storeContent('alpha kept');
    const backup = await context.createBackup();
    expect(backup.stats.chunkCount).toBe(1);
    expect((await context.listBackups()).map(({ id }) => id)).toEqual([backup.id]);
    expect(await fs.readdir(path.join(dir, 'backups'))).toEqual([backup.id]);

    await context.storeContent('beta added later');
    await expect(context.recoverFromBackup()).rejects.toThrow(/overwriteExisting/);
    expect(context.listMemories().chunks).toHaveLength(2);

    await context.recoverFromBackup({ overwriteExisting: true });
    expect(contents(await context.retrieveContent('alpha'))).toEqual(['alpha kept']);
    expect(context.listMemories().chunks).toHaveLength(1);
    await context.storeContent('gamma after recovery');
    expect(context.verifyGovernanceReceipts().valid).toBe(true);
    expect(await context.deleteBackup(backup.id)).toBe(true);
    expect(await context.listBackups()).toEqual([]);
  }));

  it('repairs a store that no longer opens', () => withTempDir(async dir => {
    const first = await reopen(dir);
    await first.storeContent('alpha');
    await first.createBackup();
    await first.shutdown();
    await fs.writeFile(path.join(dir, 'manifest.json'), 'damaged');

    const second = new InfiniteContext({ basePath: dir, embeddingFunction: embedWords });
    await expect(second.initialize()).rejects.toThrow();
    await second.recoverFromBackup({ overwriteExisting: true });
    await second.initialize();
    expect(second.listMemories().chunks).toHaveLength(1);
    await second.shutdown();
  }));
});

describe('export and import', () => {
  it('moves memories to another store', () => withContext(async (source, dir) => {
    await source.storeContent('alpha portable', { bucketName: 'notes', bucketDomain: 'travel', userId: 'u1' });
    const { path: file } = await source.exportChunks(source.exportMemories().chunks, {
      format: 'jsonl', outputPath: path.join(dir, 'export.jsonl'),
    });
    await withContext(async target => {
      expect((await target.importChunks({ inputPath: file })).succeeded).toBe(1);
      expect(contents(await target.retrieveContent('alpha', { bucketName: 'notes', bucketDomain: 'travel' })))
        .toEqual(['alpha portable']);
      expect(target.listMemories({ userId: 'u1' }).chunks).toHaveLength(1);
    });
  }));
});
