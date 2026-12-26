import { PromptCategorizer } from '../../src/categorization/PromptCategorizer.js';
import { Bucket } from '../../src/core/Bucket.js';
import { DeletionStatus, Vector } from '../../src/core/types.js';
import { deleteChunkMarker, redactChunk } from '../../src/utils/MemorySafety.js';
import { bucketSource, makeBucket, makeChunk, makeEpisode } from './helpers.js';

const noMatch = async (): Promise<Vector> => [0, 0, 1];

async function create(source: ReturnType<typeof bucketSource>, embeddingFunction = noMatch, options = {}) {
  const categorizer = new PromptCategorizer(source, { embeddingFunction, ...options });
  await categorizer.initialize();
  return categorizer;
}

const named = (categorizer: PromptCategorizer, name: string) =>
  categorizer.getCategories().find(category => category.name === name)!;

/** domain root > category > trace, the layout used for stored episodes. */
function episodeTree(domain: string, category: string, traces: Record<string, ReturnType<typeof makeEpisode>[]>) {
  const root = makeBucket(domain, domain);
  const categoryBucket = root.addSubBucket({ name: category, domain });
  for (const [name, episodes] of Object.entries(traces)) {
    const trace = categoryBucket.addSubBucket({ name, domain });
    episodes.forEach(episode => trace.addChunk(episode));
  }
  return { root, categoryBucket };
}

describe('PromptCategorizer categories', () => {
  it('derives one category per category bucket, not per domain or trace', async () => {
    const { root, categoryBucket } = episodeTree('software', 'debugging', {
      'trace-one': [makeEpisode('segfault in parser', 'check the pointer')],
      'trace-two': [makeEpisode('parser crash', 'rebuild')],
    });
    const plain = makeBucket('recipes', 'home', [makeChunk('Risotto needs patience')]);
    const categorizer = await create(bucketSource(root, plain));

    expect(categorizer.getCategories().map(({ id, key }) => ({ id, key }))).toEqual([
      { id: categoryBucket.getId(), key: 'debugging/software' },
      { id: plain.getId(), key: 'recipes/home' },
    ]);
    expect(named(categorizer, 'debugging').keywords).toEqual(expect.arrayContaining(['parser', 'segfault', 'crash']));
    expect(await categorizer.categorize('parser segfault', '')).toMatchObject({
      bucketName: 'debugging', bucketDomain: 'software', strategy: 'keyword',
    });
  });

  it('lists a root that holds both content and categories as well', async () => {
    const { root } = episodeTree('software', 'debugging', { t: [makeEpisode('parser crash', 'rebuild')] });
    root.addChunk(makeChunk('Release checklist'));
    const categorizer = await create(bucketSource(root));
    expect(categorizer.getCategories().map(c => c.name)).toEqual(['software', 'debugging']);
    expect(named(categorizer, 'software').keywords).toEqual(['release', 'checklist']);
  });

  describe('traces directly below a root', () => {
    const rootWithTraces = (marker: { isTrace?: boolean; description?: string }, name = 'recipes') => {
      const root = makeBucket(name, 'home');
      const trace = root.addSubBucket({ name: 'chat-1', domain: 'home', ...marker });
      trace.addChunk(makeEpisode('stir risotto broth', 'slowly', [1, 0, 0]));
      return { root, trace };
    };

    it('are content of the root, not categories', async () => {
      const { root } = rootWithTraces({ isTrace: true });
      root.addChunk(makeChunk('Knead sourdough dough', [0, 1, 0]));
      const categorizer = await create(bucketSource(root));

      expect(categorizer.getCategories().map(({ id }) => id)).toEqual([root.getId()]);
      const [recipes] = categorizer.getCategories();
      expect(recipes.keywords).toEqual(expect.arrayContaining(['sourdough', 'risotto']));
      expect(recipes.examplePrompts).toEqual(['stir risotto broth']);
      expect(await categorizer.categorize('risotto broth', '')).toMatchObject({ bucketId: root.getId(), bucketName: 'recipes' });
    });

    it('make a category of a root without content of its own', async () => {
      const { root } = rootWithTraces({ isTrace: true });
      const categorizer = await create(bucketSource(root));
      expect(categorizer.getCategories().map(({ key }) => key)).toEqual(['recipes/home']);
      expect((await categorizer.categorize('stir risotto broth', '')).bucketName).toBe('recipes');
    });

    it('stand beside real categories', async () => {
      const { root } = rootWithTraces({ isTrace: true });
      root.addSubBucket({ name: 'cleaning', domain: 'home' }).addChunk(makeChunk('Vacuum carpets'));
      const categorizer = await create(bucketSource(root));
      expect(categorizer.getCategories().map(({ name }) => name)).toEqual(['recipes', 'cleaning']);
      expect(named(categorizer, 'recipes').keywords).not.toContain('vacuum');
    });

    it('are recognized in stores written before traces were marked', async () => {
      const old = rootWithTraces({ description: 'Memory trace: chat-1' }).root;
      const described = rootWithTraces({ description: 'Memory trace: how we stir' }, 'cooking').root;
      const categorizer = await create(bucketSource(old, described));
      expect(categorizer.getCategories().map(({ name }) => name)).toEqual(['recipes', 'chat-1']);
    });
  });

  it('never learns the labels of the episode template', async () => {
    const withMetadata = makeEpisode('robot story', 'once upon a time');
    const legacy = makeChunk('Prompt: python generators\n\nOutput: use yield');
    const categorizer = await create(bucketSource(
      makeBucket('writing', 'a', [withMetadata]), makeBucket('code', 'b', [legacy])));
    for (const { keywords } of categorizer.getCategories()) {
      expect(keywords).not.toContain('prompt');
      expect(keywords).not.toContain('output');
    }
    expect((await categorizer.categorize('Improve the prompt so output is JSON', '')).strategy).toBe('default');
  });

  it('ignores tombstones, expired content and foreign dimensions', async () => {
    const erased = redactChunk(makeEpisode('hidden passphrase', 'x', [0, 1, 0]));
    const expired = makeChunk('stale', [0, 1, 0], { expiresAt: '2001-01-01T00:00:00.000Z' });
    const live = makeEpisode('violin practice', 'scales', [1, 0, 0]);
    const other = makeEpisode('violin strings', 'gut', [1, 0]);
    const { root } = episodeTree('arts', 'music', { before: [erased, expired, live], after: [other] });
    const categorizer = await create(bucketSource(root), async () => [1, 0, 0]);

    const music = named(categorizer, 'music');
    expect(music.representativeEmbeddings).toEqual([[1, 0, 0], [1, 0]]);
    expect(music.keywords).not.toContain('redacted');
    expect(music.examplePrompts).toEqual(['violin practice', 'violin strings']);
    expect(await categorizer.categorize('unrelated', '')).toMatchObject({ bucketName: 'music', strategy: 'vector' });
  });

  it('forgets everything derived from a bucket once its content is erased', async () => {
    const chunk = makeEpisode('robot secret', 'story');
    const bucket = makeBucket('writing', 'a', [chunk]);
    const categorizer = await create(bucketSource(bucket));
    expect(named(categorizer, 'writing').examplePrompts).toEqual(['robot secret']);

    bucket.updateChunk(deleteChunkMarker(chunk));
    expect(bucket.getAllChunks(true, true)[0].metadata.deletionStatus).toBe(DeletionStatus.DELETED);
    await categorizer.updateCategories();
    expect(named(categorizer, 'writing')).toMatchObject({
      keywords: [], patterns: [], representativeEmbeddings: [], examplePrompts: [],
    });
  });

  it('takes up a new bucket alone, with the traces in it', async () => {
    const known = makeBucket('garden', 'a', [makeChunk('orchid compost')]);
    const categorizer = await create(bucketSource(known));
    const added = makeBucket('recipes', 'home');
    added.addSubBucket({ name: 'chat-1', domain: 'home', isTrace: true }).addChunk(makeEpisode('stir risotto broth', 'slowly'));
    known.addChunk(makeChunk('tulip'));
    categorizer.addCategory(added);
    categorizer.addCategory(added);

    expect(categorizer.getCategories().map(({ id }) => id)).toEqual([known.getId(), added.getId()]);
    expect(named(categorizer, 'garden').keywords).not.toContain('tulip');
    expect(await categorizer.categorize('stir risotto broth', '')).toMatchObject({ bucketId: added.getId() });
  });

  it('follows added and removed buckets, from the source or passed in', async () => {
    const first = makeBucket('first', 'a', [makeChunk('alpha')]);
    const source = bucketSource(first);
    const categorizer = await create(source);
    source.add(makeBucket('second', 'a', [makeChunk('beta')]));
    source.remove(first);
    await categorizer.updateCategories();
    expect(categorizer.getCategories().map(c => c.name)).toEqual(['second']);

    const third: Bucket = makeBucket('third', 'a');
    await categorizer.updateCategories(new Map([[third.getId(), third]]));
    expect(categorizer.getCategories().map(c => c.name)).toEqual(['third']);
  });
});

describe('PromptCategorizer.categorize', () => {
  it('requires initialization', async () => {
    const categorizer = new PromptCategorizer(bucketSource(), { embeddingFunction: noMatch });
    await expect(categorizer.categorize('a', 'b')).rejects.toThrow('not initialized');
  });

  it('consults the semantic strategy when only a few words match', async () => {
    const source = bucketSource(
      makeBucket('letters', 'a', [makeChunk('python promise letters', [1, 0, 0])]),
      makeBucket('snakes', 'b', [makeChunk('reptile care', [0, 1, 0])]));
    const categorizer = await create(source, async () => [0, 1, 0]);
    const result = await categorizer.categorize('python promise', '');
    expect(result).toMatchObject({ bucketName: 'snakes', strategy: 'vector' });
    expect(result.confidence).toBeLessThanOrEqual(1);
  });

  it('caches by prompt and output', async () => {
    const source = bucketSource(makeBucket('garden', 'a', [makeChunk('orchid compost')]));
    const categorizer = await create(source);
    const first = await categorizer.categorize('orchid compost', '');
    expect(await categorizer.categorize('orchid compost', '')).toEqual({ ...first, strategy: 'cache' });
    expect((await categorizer.categorize('orchid compost', 'other')).strategy).toBe('keyword');

    // Equal under a 32-bit string hash.
    await categorizer.categorize('Aa orchid', '');
    expect((await categorizer.categorize('BB orchid', '')).strategy).toBe('keyword');
  });

  it('names the matched bucket by ID, also from the cache, and none without a match', async () => {
    const garden = makeBucket('garden', 'a', [makeChunk('orchid compost', [1, 0, 0])]);
    const categorizer = await create(bucketSource(garden, makeBucket('garden', 'a')));
    for (const strategy of ['keyword', 'cache']) {
      expect(await categorizer.categorize('orchid compost', '')).toMatchObject({ bucketId: garden.getId(), strategy });
    }
    expect(await categorizer.categorize('ledger', '')).not.toHaveProperty('bucketId');
  });

  it('drops cached results on update', async () => {
    const source = bucketSource(makeBucket('general', 'a', [makeChunk('orchid')]));
    const categorizer = await create(source);
    expect((await categorizer.categorize('orchid compost peat', '')).bucketName).toBe('general');
    source.add(makeBucket('garden', 'a', [makeChunk('orchid compost peat')]));
    await categorizer.updateCategories();
    expect((await categorizer.categorize('orchid compost peat', '')).bucketName).toBe('garden');
  });

  it('does not cache a result computed against categories that were replaced meanwhile', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const source = bucketSource(makeBucket('old', 'a', [makeChunk('x', [1, 0, 0])]));
    const categorizer = await create(source, async () => { await gate; return [1, 0, 0]; });
    const pending = categorizer.categorize('hello', '');
    await categorizer.updateCategories();
    release();
    await pending;
    expect(categorizer.getCacheStats().size).toBe(0);
  });

  it('applies configured thresholds and rejects impossible ones', async () => {
    const source = bucketSource(makeBucket('garden', 'a', [makeChunk('orchid compost')]));
    const strict = await create(source, noMatch, { defaultThresholds: { keywordMatchThreshold: 0.9 } });
    expect((await strict.categorize('orchid', '')).strategy).toBe('default');
    expect(strict.getCategories()[0].confidence).toEqual({ keywordMatchThreshold: 0.9, vectorSimilarityThreshold: 0.7 });
    expect(() => new PromptCategorizer(source, {
      embeddingFunction: noMatch, defaultThresholds: { vectorSimilarityThreshold: 7 },
    })).toThrow(RangeError);
  });
});

describe('PromptCategorizer.recordFeedback', () => {
  const setup = async () => {
    const a = makeBucket('a', 'x', [makeChunk('orchid compost', [1, 0, 0])]);
    const b = makeBucket('b', 'y', [makeChunk('ledger totals', [0, 1, 0])]);
    const source = bucketSource(a, b);
    return { a, b, source, categorizer: await create(source, async () => [1, 0, 0]) };
  };

  it.each(['id', 'name', 'name/domain'])('accepts a category by %s', async form => {
    const { a, b, categorizer } = await setup();
    const reference = (bucket: Bucket) =>
      form === 'id' ? bucket.getId() : form === 'name' ? bucket.getName() : `${bucket.getName()}/${bucket.getDomain()}`;
    expect((await categorizer.categorize('orchid compost', '')).bucketName).toBe('a');
    for (let i = 0; i < 3; i++) categorizer.recordFeedback('orchid compost', '', reference(a), reference(b));
    expect(await categorizer.categorize('orchid compost', '')).toMatchObject({ bucketName: 'b', strategy: 'adaptive' });
  });

  it('treats a correction to the assigned category as confirmation, in any form', async () => {
    const { a, categorizer } = await setup();
    const before = (await categorizer.categorize('orchid', '')).confidence;
    for (let i = 0; i < 3; i++) categorizer.recordFeedback('orchid', '', 'a/x', a.getId());
    const after = await categorizer.categorize('orchid', '');
    expect(after.bucketName).toBe('a');
    expect(after.confidence).toBeGreaterThanOrEqual(before);
    expect(after.confidence).toBeLessThanOrEqual(1);
  });

  it('remembers a correction to a category that does not exist yet', async () => {
    const { source, categorizer } = await setup();
    for (let i = 0; i < 3; i++) categorizer.recordFeedback('orchid compost', '', 'a/x', 'plants/z');
    source.add(makeBucket('plants', 'z'));
    await categorizer.updateCategories();
    expect((await categorizer.categorize('orchid compost', '')).bucketName).toBe('plants');
  });

  it('survives the corrected bucket being recreated under a new id', async () => {
    const { b, source, categorizer } = await setup();
    for (let i = 0; i < 3; i++) categorizer.recordFeedback('orchid compost', '', 'a/x', 'b/y');
    source.remove(b);
    await categorizer.updateCategories();
    source.add(makeBucket('b', 'y'));
    await categorizer.updateCategories();
    expect((await categorizer.categorize('orchid compost', '')).bucketName).toBe('b');
  });

  it('clears every cached result and is inert with learning disabled', async () => {
    const { categorizer, source } = await setup();
    await categorizer.categorize('orchid', '');
    categorizer.recordFeedback('something else', '', 'a/x', 'b/y');
    expect(categorizer.getCacheStats().size).toBe(0);

    const fixed = await create(source, async () => [1, 0, 0], { enableLearning: false });
    for (let i = 0; i < 3; i++) fixed.recordFeedback('orchid', '', 'a/x', 'b/y');
    expect((await fixed.categorize('orchid', '')).bucketName).toBe('a');
  });
});
