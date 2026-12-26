import { createHash } from 'crypto';
import { Bucket } from '../core/Bucket.js';
import { definedProps } from '../core/ChunkUtils.js';
import { Chunk, Vector } from '../core/types.js';
import { isRetrievable, isTombstone } from '../utils/MemorySafety.js';
import {
  CategorizationResult,
  CategorizationThresholds,
  CategoryMatch,
  CategoryMetadata,
  categoryKey,
  createCategoryResolver,
} from './models/CategoryModel.js';
import { CategorizationStrategy } from './strategies/StrategyInterface.js';
import { KeywordStrategy } from './strategies/KeywordStrategy.js';
import { VectorSimilarityStrategy } from './strategies/VectorSimilarityStrategy.js';
import { AdaptiveStrategy } from './strategies/AdaptiveStrategy.js';
import { CategoryCache, CategoryCacheOptions } from './utils/CategoryCache.js';
import { extractKeywords, generatePatternsFromKeywords } from './utils/TextAnalyzer.js';
import { centroidsByDimension } from './utils/VectorMath.js';

/**
 * Options for the PromptCategorizer
 */
export interface PromptCategorizerOptions {
  cacheOptions?: CategoryCacheOptions;
  embeddingFunction: (text: string) => Promise<Vector>;
  enableLearning?: boolean;
  defaultThresholds?: Partial<CategorizationThresholds>;
}

/** Where the categorizer finds the root buckets when none are passed in. */
export interface BucketSource {
  getBuckets(): Map<string, Bucket>;
}

/** Above this score, and clear of the runner-up, slower strategies are not consulted. */
const CONFIDENT_SCORE = 0.8;
const CONFIDENT_MARGIN = 0.1;
/** Scores moved by feedback need at least this much to be worth acting on. */
const MIN_LEARNED_SCORE = 0.2;
const MAX_KEYWORDS = 20;
const MAX_EXAMPLES = 5;

const DEFAULT_RESULT: Readonly<CategorizationResult> = {
  bucketName: 'default',
  bucketDomain: 'general',
  confidence: 0,
  strategy: 'default',
};

/**
 * Determines the most appropriate bucket for a prompt and its output, from the
 * content the existing buckets hold and from user feedback.
 */
export class PromptCategorizer {
  private categories: CategoryMetadata[] = [];
  /** Changes whenever cached or in-flight results may no longer be right. */
  private revision = 0;
  private initialized = false;
  private readonly cache: CategoryCache;
  private readonly strategies: CategorizationStrategy[];
  private readonly adaptiveStrategy?: AdaptiveStrategy;
  private readonly thresholds: CategorizationThresholds;

  /**
   * @param bucketSource - Usually the memory manager; supplies the root buckets
   * @param options - Configuration options
   */
  constructor(private readonly bucketSource: BucketSource, options: PromptCategorizerOptions) {
    this.cache = new CategoryCache(options.cacheOptions);
    this.thresholds = {
      keywordMatchThreshold: 0.3,
      vectorSimilarityThreshold: 0.7,
      ...definedProps(options.defaultThresholds ?? {}),
    };
    for (const [name, value] of Object.entries(this.thresholds)) {
      if (!(value >= 0 && value <= 1)) throw new RangeError(`${name} must be between 0 and 1`);
    }

    // Fastest first: a confident match spares the later ones.
    this.strategies = [new KeywordStrategy(), new VectorSimilarityStrategy(options.embeddingFunction)];
    if (options.enableLearning !== false) this.adaptiveStrategy = new AdaptiveStrategy();
  }

  /**
   * Derive the categories from the buckets. Does nothing once initialized; use
   * {@link updateCategories} to refresh.
   *
   * @param buckets - Root buckets; defaults to those of the bucket source
   */
  public async initialize(buckets?: Map<string, Bucket>): Promise<void> {
    if (!this.initialized) await this.updateCategories(buckets);
  }

  /**
   * Rebuild the categories from the current buckets, so that content added,
   * redacted or deleted since the last call is reflected and nothing derived
   * from erased content remains.
   *
   * @param buckets - Root buckets; defaults to those of the bucket source
   */
  public async updateCategories(buckets: Map<string, Bucket> = this.bucketSource.getBuckets()): Promise<void> {
    this.replaceCategories(Array.from(buckets.values()).flatMap(bucket => this.categoriesFromRoot(bucket)));
    this.initialized = true;
  }

  /**
   * Take up a category bucket that has just been created, without going through
   * the content of all others. Does nothing before {@link initialize}.
   */
  public addCategory(bucket: Bucket): void {
    if (!this.initialized) return;
    const others = this.categories.filter(({ id }) => id !== bucket.getId());
    this.replaceCategories([...others, this.toCategory(bucket, this.usableChunks(bucket, true))]);
  }

  private replaceCategories(categories: CategoryMetadata[]): void {
    const previousKeys = new Map(this.categories.map(category => [category.id, category.key]));
    this.categories = categories;
    this.invalidate();

    // Feedback may name a category that has only now appeared, or one whose
    // bucket was recreated under a new ID.
    const resolve = createCategoryResolver(this.categories);
    this.adaptiveStrategy?.mapReferences(reference =>
      (resolve(reference) ?? resolve(previousKeys.get(reference) ?? reference))?.id
        ?? previousKeys.get(reference)
        ?? reference);
  }

  /**
   * Categorize a prompt and its output
   */
  public async categorize(prompt: string, output: string): Promise<CategorizationResult> {
    if (!this.initialized) {
      throw new Error('Prompt categorizer is not initialized. Call initialize() before categorize().');
    }

    // The categories can be replaced while embeddings are awaited.
    const { categories, revision } = this;
    const promptHash = createHash('sha256').update(JSON.stringify([prompt, output])).digest('hex');
    const cached = this.cache.get(promptHash);
    const cachedCategory = cached && categories.find(category => category.id === cached.categoryId);
    if (cached && cachedCategory) return this.toResult(cachedCategory, cached.confidence, 'cache');

    const best = this.applyFeedback(prompt, output, categories, await this.match(prompt, output, categories));
    const category = best && categories.find(candidate => candidate.id === best.categoryId);
    if (!best || !category) return { ...DEFAULT_RESULT };

    if (revision === this.revision) {
      this.cache.set(promptHash, {
        promptHash,
        categoryId: category.id,
        confidence: best.score,
        timestamp: new Date().toISOString(),
        usageCount: 0,
      });
    }
    return this.toResult(category, best.score, best.strategy);
  }

  /**
   * Record feedback about a categorization. Categories may be given by ID, by
   * "name/domain", or by name alone when it is unambiguous. A corrected category
   * that does not exist yet takes effect once updateCategories() finds it.
   *
   * @param prompt - The prompt text
   * @param output - The output text
   * @param assignedCategory - The category that was assigned
   * @param correctedCategory - The category that should have been assigned;
   *   omitted or equal to the assigned one to confirm it
   */
  public recordFeedback(
    prompt: string,
    output: string,
    assignedCategory: string,
    correctedCategory: string = assignedCategory
  ): void {
    if (!this.adaptiveStrategy) return;
    const resolve = createCategoryResolver(this.categories);
    const toId = (reference: string): string => resolve(reference)?.id ?? reference;
    this.adaptiveStrategy.recordFeedback(prompt, output, toId(assignedCategory), toId(correctedCategory));
    // Feedback also moves the scores of similar prompts, not just this one.
    this.invalidate();
  }

  /**
   * Get all categories
   */
  public getCategories(): CategoryMetadata[] {
    return [...this.categories];
  }

  /**
   * Get cache statistics
   */
  public getCacheStats(): { size: number } {
    return { size: this.cache.size() };
  }

  /**
   * Clear the cache
   */
  public clearCache(): void {
    this.cache.clear();
  }

  private invalidate(): void {
    this.revision++;
    this.cache.clear();
  }

  private toResult(category: CategoryMetadata, confidence: number, strategy: string): CategorizationResult {
    return { bucketId: category.id, bucketName: category.name, bucketDomain: category.domain, confidence, strategy };
  }

  /** The best match per category over the strategies that had to run. */
  private async match(prompt: string, output: string, categories: CategoryMetadata[]): Promise<CategoryMatch[]> {
    const best = new Map<string, CategoryMatch>();
    for (const strategy of this.strategies) {
      const matches = await strategy.categorize(prompt, output, categories);
      for (const match of matches) {
        if (match.score > (best.get(match.categoryId)?.score ?? 0)) best.set(match.categoryId, match);
      }
      const [first, second] = matches;
      if (first && first.score > CONFIDENT_SCORE && first.score - (second?.score ?? 0) >= CONFIDENT_MARGIN) break;
    }
    return Array.from(best.values());
  }

  /** The winner once feedback on similar prompts has moved the scores. */
  private applyFeedback(
    prompt: string,
    output: string,
    categories: CategoryMetadata[],
    matches: CategoryMatch[]
  ): CategoryMatch | undefined {
    const top = (candidates: CategoryMatch[]): CategoryMatch | undefined =>
      candidates.reduce<CategoryMatch | undefined>(
        (best, candidate) => (!best || candidate.score > best.score ? candidate : best), undefined);

    const adjustments = this.adaptiveStrategy?.adjustments(prompt, output, categories);
    if (!adjustments?.size) return top(matches);

    const candidates = new Map(matches.map(match => [match.categoryId, match]));
    for (const [categoryId, adjustment] of adjustments) {
      const score = Math.min(1, (candidates.get(categoryId)?.score ?? 0) + adjustment);
      if (score >= MIN_LEARNED_SCORE) {
        candidates.set(categoryId, { categoryId, score, strategy: candidates.get(categoryId)?.strategy ?? 'adaptive' });
      } else {
        candidates.delete(categoryId);
      }
    }
    const winner = top(Array.from(candidates.values()));
    return winner && winner.categoryId !== top(matches)?.categoryId ? { ...winner, strategy: 'adaptive' } : winner;
  }

  /**
   * Categories live at two levels: a root bucket holding content directly is one,
   * and so is each bucket right below a root, together with the traces under it.
   * A trace directly below a root is content of that root. A root that only groups
   * other buckets is a domain, not a category.
   */
  private categoriesFromRoot(root: Bucket): CategoryMetadata[] {
    const children = Array.from(root.getSubBuckets().values());
    const traces = children.filter(isTraceBucket);
    const subBuckets = children.filter(bucket => !isTraceBucket(bucket));
    const direct = [root, ...traces].flatMap(bucket => this.usableChunks(bucket, bucket !== root));
    const categories = direct.length > 0 || subBuckets.length === 0 ? [this.toCategory(root, direct)] : [];

    for (const bucket of subBuckets) {
      const chunks = this.usableChunks(bucket, true);
      // A derived name goes away with the content it came from: nothing to route to.
      if (chunks.length > 0 || !bucket.getConfig().nameIsDerived) categories.push(this.toCategory(bucket, chunks));
    }
    return categories;
  }

  private usableChunks(bucket: Bucket, recursive: boolean): Chunk[] {
    return bucket.liveChunks(recursive, false).filter(chunk => !isTombstone(chunk) && isRetrievable(chunk));
  }

  private toCategory(bucket: Bucket, chunks: Chunk[]): CategoryMetadata {
    const keywords = extractKeywords(chunks.map(categorizableText), MAX_KEYWORDS);
    return {
      id: bucket.getId(),
      key: categoryKey(bucket.getName(), bucket.getDomain()),
      name: bucket.getName(),
      domain: bucket.getDomain(),
      description: bucket.getDescription(),
      keywords,
      patterns: generatePatternsFromKeywords(keywords),
      representativeEmbeddings: centroidsByDimension(chunks.map(chunk => chunk.embedding)),
      examplePrompts: chunks
        .map(chunk => chunk.metadata.prompt)
        .filter((prompt): prompt is string => typeof prompt === 'string' && prompt.trim().length > 0)
        .slice(0, MAX_EXAMPLES),
      lastUpdated: new Date().toISOString(),
      confidence: { ...this.thresholds },
    };
  }
}

/** Stores written before traces were marked tell them by the description they were created with. */
function isTraceBucket(bucket: Bucket): boolean {
  return bucket.isTrace() || bucket.getDescription() === `Memory trace: ${bucket.getName()}`;
}

/** The user's words in a chunk, without the labels of the stored episode template. */
function categorizableText(chunk: Chunk): string {
  const { prompt, output } = chunk.metadata;
  if (typeof prompt === 'string' && typeof output === 'string') return `${prompt}\n${output}`;
  return chunk.content.replace(/^Prompt:\s([\s\S]*?)\n\nOutput:(?:\s|$)/, '$1\n');
}
