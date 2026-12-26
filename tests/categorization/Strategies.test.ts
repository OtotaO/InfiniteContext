import { AdaptiveStrategy, MAX_LEARNED_INFLUENCE } from '../../src/categorization/strategies/AdaptiveStrategy.js';
import { KeywordStrategy } from '../../src/categorization/strategies/KeywordStrategy.js';
import { VectorSimilarityStrategy } from '../../src/categorization/strategies/VectorSimilarityStrategy.js';
import { CategoryMetadata, categoryKey } from '../../src/categorization/models/CategoryModel.js';
import { generatePatternsFromKeywords } from '../../src/categorization/utils/TextAnalyzer.js';
import { centroidsByDimension } from '../../src/categorization/utils/VectorMath.js';
import { Vector } from '../../src/core/types.js';

function category(name: string, keywords: string[] = [], embeddings: Vector[] = []): CategoryMetadata {
  return {
    id: `id-${name}`,
    key: categoryKey(name, 'd'),
    name,
    domain: 'd',
    keywords,
    patterns: generatePatternsFromKeywords(keywords),
    representativeEmbeddings: embeddings,
    examplePrompts: [],
    lastUpdated: new Date().toISOString(),
    confidence: { keywordMatchThreshold: 0.3, vectorSimilarityThreshold: 0.7 },
  };
}

describe('KeywordStrategy', () => {
  const strategy = new KeywordStrategy();

  it('keeps scores within 0-1 and a two-word overlap below the confident range', async () => {
    const many = Array.from({ length: 20 }, (_, i) => `keyword${i}`);
    const [full] = await strategy.categorize(many.join(' '), many.join(' '), [category('a', many)]);
    expect(full.score).toBeGreaterThan(0.8);
    expect(full.score).toBeLessThanOrEqual(1);

    const [partial] = await strategy.categorize('keyword1 keyword2', '', [category('a', many)]);
    expect(partial.score).toBeLessThan(0.8);
  });

  it('matches whole words only', async () => {
    expect(await strategy.categorize('a smartphone party', '', [category('a', ['part', 'phone'])])).toEqual([]);
  });

  it('gives no weight to words every category has', async () => {
    const categories = [category('a', ['shared', 'robot']), category('b', ['shared', 'garden'])];
    expect(await strategy.categorize('shared', 'shared', categories)).toEqual([]);
    expect((await strategy.categorize('shared garden', '', categories)).map(m => m.categoryId)).toEqual(['id-b']);
  });

  it('honours custom patterns, including stateful ones', async () => {
    const custom = { ...category('a'), patterns: [/ticket-\d+/g] };
    expect(await strategy.categorize('ticket-12', '', [custom])).toHaveLength(1);
    expect(await strategy.categorize('ticket-12', '', [custom])).toHaveLength(1);
  });
});

describe('VectorSimilarityStrategy', () => {
  it('does not send blank text to the embedding function', async () => {
    const seen: string[] = [];
    const strategy = new VectorSimilarityStrategy(async text => { seen.push(text); return [1, 0]; });
    const [match] = await strategy.categorize('hello', '  ', [category('a', [], [[1, 0]])]);
    expect(match.score).toBeCloseTo(1);
    expect(seen).toEqual(['hello']);
    expect(await strategy.categorize('', '', [category('a', [], [[1, 0]])])).toEqual([]);
  });

  it('ignores embeddings of another dimension', async () => {
    const strategy = new VectorSimilarityStrategy(async () => [1, 0]);
    const matches = await strategy.categorize('a', 'b', [category('a', [], [[1, 0, 0]]), category('b', [], [[1, 0, 0], [1, 0]])]);
    expect(matches.map(m => m.categoryId)).toEqual(['id-b']);
  });

  it('makes no embedding call when no category has embeddings', async () => {
    const embed = jest.fn(async () => [1, 0]);
    expect(await new VectorSimilarityStrategy(embed).categorize('a', 'b', [category('a')])).toEqual([]);
    expect(embed).not.toHaveBeenCalled();
  });
});

describe('centroidsByDimension', () => {
  it('never mixes dimensions, skips unusable vectors, and ignores magnitude', () => {
    const centroids = centroidsByDimension([[], [0, 0], [NaN, 1], [100, 0], [0, 1], [0, 0, 2]]);
    expect(centroids).toHaveLength(2);
    expect(centroids[0][0]).toBeCloseTo(centroids[0][1]);
    expect(centroids[1]).toEqual([0, 0, 1]);
  });
});

describe('AdaptiveStrategy', () => {
  const a = category('a');
  const b = category('b');

  it('has a bounded effect that is already strong after three corrections', () => {
    const strategy = new AdaptiveStrategy();
    for (let i = 0; i < 3; i++) strategy.recordFeedback('repot the orchid', '', 'a/d', 'b/d');
    const learned = strategy.adjustments('how to repot an orchid', '', [a, b]);
    expect(learned.get(b.id)!).toBeGreaterThan(0.3);
    expect(learned.get(a.id)!).toBeLessThan(-0.3);

    for (let i = 0; i < 50; i++) strategy.recordFeedback('repot the orchid', '', 'a/d', 'b/d');
    expect(strategy.adjustments('repot the orchid', '', [a, b]).get(b.id)!).toBeLessThanOrEqual(MAX_LEARNED_INFLUENCE);
  });

  it('leaves unrelated prompts alone', () => {
    const strategy = new AdaptiveStrategy();
    for (let i = 0; i < 12; i++) strategy.recordFeedback('repot the orchid', '', 'a/d', 'b/d');
    expect(strategy.adjustments('invoice for march', '', [a, b]).size).toBe(0);
  });

  it('counts a correction equal to the assignment as success', () => {
    const strategy = new AdaptiveStrategy();
    strategy.recordFeedback('repot the orchid', '', 'a/d', 'a/d');
    expect(strategy.adjustments('repot the orchid', '', [a]).get(a.id)!).toBeGreaterThan(0);
  });

  it('retains no text and a bounded number of records', () => {
    const strategy = new AdaptiveStrategy();
    for (let i = 0; i < 1100; i++) strategy.recordFeedback('zanzibar passphrase', 'quixotic reply', 'a/d', 'b/d');
    const records = (strategy as unknown as { records: Array<Record<string, unknown>> }).records;
    expect(records).toHaveLength(1000);
    const dump = JSON.stringify(records, (_, value) => (value instanceof Set ? Array.from(value) : value));
    expect(dump).not.toMatch(/zanzibar|passphrase|quixotic/);
  });

  it('produces no NaN for empty text', () => {
    const strategy = new AdaptiveStrategy();
    strategy.recordFeedback('', '', 'a/d', 'b/d');
    expect(strategy.adjustments('', '', [a, b]).size).toBe(0);
  });
});
