/**
 * InfiniteContext: An extensible memory architecture for AI systems
 *
 * This library provides a framework for storing, organizing, and retrieving
 * large amounts of contextual information across various storage tiers.
 */

import { OpenAI } from 'openai';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import type { JsonWebKey } from 'crypto';
import { CategorizationResult, CategorizationThresholds, categoryKey } from './categorization/models/CategoryModel.js';
import { PromptCategorizer } from './categorization/PromptCategorizer.js';
import { Bucket } from './core/Bucket.js';
import { definedProps } from './core/ChunkUtils.js';
import type { HierarchicalRetrieverOptions } from './core/HierarchicalRetriever.js';
import { DeterministicMemoryExtractor } from './core/MemoryExtractor.js';
import { ChunkMetadataInput, MemoryManager, MemorySet } from './core/MemoryManager.js';
import type { MemoryAlert, MemoryMonitorConfig, MemoryStats } from './core/MemoryMonitor.js';
import { ProfileMemoryExtractor } from './core/ProfileMemoryExtractor.js';
import type { ProfileMemoryInput } from './core/ProfileStore.js';
import {
  Chunk,
  EmbeddingFunction,
  ExtractedMemory,
  MemoryExtractor,
  MemoryFeedback,
  MemoryMutationOptions,
  MemoryMutationResult,
  MemoryQuery,
  Metadata,
  ProfileMemory,
  SearchResult,
  StorageTier,
  UserProfileMemory,
  UserProfilePrivacySettings,
  UserProfileSnippet,
} from './core/types.js';
import type { GovernanceReceipt } from './governance/GovernanceReceipts.js';
import { GoogleDriveCredentials, GoogleDriveProvider } from './providers/GoogleDriveProvider.js';
import { LocalStorageProvider } from './providers/LocalStorageProvider.js';
import type { StorageProvider } from './providers/StorageProvider.js';
import { ChatCompletionClient, SummarizationEngine, SummarizationEngineOptions } from './summarization/SummarizationEngine.js';
import * as backups from './utils/BackupManager.js';
import * as portability from './utils/DataPortability.js';
import * as indexes from './utils/IndexManager.js';
import { isInside, pathExists } from './utils/FileUtils.js';
import { integrityVerifier, VerificationResult } from './utils/IntegrityVerifier.js';
import { isTombstone } from './utils/MemorySafety.js';

// Core components
export {
  MemoryManager,
  type ChunkMetadataInput,
  type MemoryManagerOptions,
  type MemorySet,
  type SearchMemoryOptions,
} from './core/MemoryManager.js';
export { Bucket } from './core/Bucket.js';
export { VectorStore } from './core/VectorStore.js';
export { HierarchicalRetriever, type HierarchicalRetrieverOptions } from './core/HierarchicalRetriever.js';
export { ProfileMemoryExtractor, type ProfileMemoryExtractorOptions, type ProfileExtractionInput } from './core/ProfileMemoryExtractor.js';
export type { ProfileMemoryInput } from './core/ProfileStore.js';
export {
  MemoryMonitor,
  type MemoryAlert,
  type MemoryAlertSeverity,
  type MemoryMonitorConfig,
  type MemoryMonitorSources,
  type MemoryStats,
} from './core/MemoryMonitor.js';
export {
  DeterministicMemoryExtractor,
  extractedMemoryJsonSchema,
  type DeterministicMemoryExtractorOptions,
} from './core/MemoryExtractor.js';
export * from './core/NegationAwareRetrieval.js';
export * from './core/types.js';

// Governance
export * from './governance/GovernanceReceipts.js';
export { isExpired, isOnLegalHold, isRetrievable, isTombstone, REDACTED_TEXT } from './utils/MemorySafety.js';

// Storage providers
export type { StorageProvider } from './providers/StorageProvider.js';
export { LocalStorageProvider, type LocalStorageProviderOptions } from './providers/LocalStorageProvider.js';
export {
  GoogleDriveProvider,
  type GoogleDriveClient,
  type GoogleDriveCredentials,
  type GoogleDriveProviderOptions,
} from './providers/GoogleDriveProvider.js';

// Summarization
export {
  MAX_SUMMARY_LEVEL,
  SummarizationEngine,
  type ChatCompletionClient,
  type ChatCompletionRequest,
  type SummarizationEngineOptions,
} from './summarization/SummarizationEngine.js';

// Utilities
export * from './utils/ErrorHandler.js';
export * from './utils/TransactionManager.js';
export * from './utils/IntegrityVerifier.js';
export * from './utils/BackupManager.js';
export * from './utils/DataPortability.js';
export * from './utils/IndexManager.js';

// Categorization
export { PromptCategorizer, type PromptCategorizerOptions } from './categorization/PromptCategorizer.js';
export * from './categorization/models/CategoryModel.js';

// Re-export OpenAI for convenience
export { OpenAI };

/** Learning and caching settings for the prompt categorizer. */
export interface CategorizerOptions {
  cacheSize?: number;
  /** Milliseconds a cached categorization stays valid. */
  cacheExpiration?: number;
  enableLearning?: boolean;
  /** Scores (0 to 1) below which a match is ignored. */
  defaultThresholds?: Partial<CategorizationThresholds>;
}

export interface InfiniteContextOptions {
  /** Directory of the memory store. Defaults to `~/.infinite-context`. */
  basePath?: string;
  /** Supplies embeddings and LLM summaries unless the options below do. */
  openai?: OpenAI;
  /** Turns text into vectors. Takes precedence over `openai`. */
  embeddingFunction?: EmbeddingFunction;
  /** OpenAI-compatible chat client for summaries. Takes precedence over `openai`. */
  llmClient?: ChatCompletionClient;
  /** Embedding model used with `openai`. Defaults to `text-embedding-3-small`. */
  embeddingModel?: string;
  /** Chat model used for summaries. */
  llmModel?: string;
  /** Limits for summary requests, and a callback for when one fails. */
  summarizerOptions?: Omit<SummarizationEngineOptions, 'model'>;
  /** Decides how prompts and outputs are filed. Defaults to {@link DeterministicMemoryExtractor}. */
  memoryExtractor?: MemoryExtractor;
  categorizerOptions?: CategorizerOptions;
  /** Profile privacy settings. When given, they replace the ones saved with the store. */
  profileMemory?: Partial<UserProfilePrivacySettings>;
  /** Connect Google Drive during `initialize()`. */
  googleDriveCredentials?: GoogleDriveCredentials;
  /** Additional storage providers, connected during `initialize()`. */
  storageProviders?: StorageProvider[];
}

export interface InitializeOptions {
  /** Defaults to whether Google Drive credentials were given. */
  addGoogleDrive?: boolean;
  googleDriveCredentials?: GoogleDriveCredentials;
  enableMemoryMonitoring?: boolean;
  memoryMonitoringConfig?: Partial<Omit<MemoryMonitorConfig, 'alertCallback'>>;
  /** Defaults to whether an embedding function is available. */
  initializeCategorizer?: boolean;
  categorizerOptions?: CategorizerOptions;
}

/** Options shared by the methods that store a memory. */
interface StoreOptions {
  metadata?: ChunkMetadataInput;
  retentionPolicy?: Metadata['retentionPolicy'];
  expiresAt?: string;
  sensitivity?: Metadata['sensitivity'];
  summarize?: boolean;
  preferredTier?: StorageTier;
  /** Also extract durable profile facts from what the user wrote. */
  extractProfile?: boolean;
  /** Recorded on the memory, so that it can be listed, exported and erased by user. */
  userId?: string;
  episodeId?: string;
  traceId?: string;
}

export interface StoreContentOptions extends StoreOptions {
  bucketName?: string;
  bucketDomain?: string;
}

export interface StorePromptOptions extends StoreOptions {
  /** Store in this bucket instead, and teach the categorizer the correction. */
  overrideBucket?: { name: string; domain: string };
}

export interface RetrieveOptions {
  /** Only search buckets with this name, at any depth, and everything below them. */
  bucketName?: string;
  /** Only search buckets of this domain, at any depth, and everything below them. */
  bucketDomain?: string;
  /** Defaults to 10. */
  maxResults?: number;
  /** Defaults to 0.7. Suitable values depend on the embedding model. */
  minScore?: number;
  /** Ignored when a bucket filter is given: those buckets are searched exactly. */
  retrievalMode?: 'flat' | 'hierarchical';
  hierarchicalOptions?: HierarchicalRetrieverOptions;
  /** Attach matching profile snippets to every result. */
  includeProfiles?: boolean;
  /** Whose profile snippets to include. Does not filter the results. */
  userId?: string;
  maxProfileSnippets?: number;
}

const DEFAULT_MIN_SCORE = 0.7;
const DEFAULT_MAX_RESULTS = 10;

/**
 * Main InfiniteContext class that provides a simplified API for using the system.
 *
 * Changes are written in the background. Await {@link flush} to be sure that
 * they (erasures in particular) are on disk, and {@link shutdown} before exiting.
 * Only one instance may use a `basePath` at a time.
 */
export class InfiniteContext {
  private readonly basePath: string;
  private readonly embeddingFunction?: EmbeddingFunction;
  private readonly summarizationEngine: SummarizationEngine;
  private readonly memoryExtractor: MemoryExtractor;
  private readonly profileExtractor: ProfileMemoryExtractor;
  private readonly alertHandlers: Array<(alert: MemoryAlert) => void> = [];
  private readonly storageProviders: StorageProvider[];
  private memoryManager: MemoryManager;
  private promptCategorizer?: PromptCategorizer;
  /** Prompts being stored, and the buckets created for them and named after one. */
  private storing = 0;
  private readonly unfilled = new Set<Bucket>();
  /** The Google Drive provider that `initialize` added. */
  private drive?: GoogleDriveProvider;
  /** Set once initialized: how to open the store again. */
  private initializedWith?: InitializeOptions;

  constructor(private readonly options: InfiniteContextOptions = {}) {
    const { openai } = options;
    this.basePath = options.basePath || path.join(os.homedir(), '.infinite-context');
    this.embeddingFunction = options.embeddingFunction ?? (openai && createOpenAIEmbedding(openai, options.embeddingModel));
    this.summarizationEngine = new SummarizationEngine(options.llmClient ?? openai, {
      ...options.summarizerOptions, model: options.llmModel,
    });
    this.memoryExtractor = options.memoryExtractor ?? new DeterministicMemoryExtractor();
    this.profileExtractor = new ProfileMemoryExtractor({ profilePrivacy: options.profileMemory });
    this.storageProviders = [...(options.storageProviders ?? [])];
    this.memoryManager = this.createMemoryManager();
  }

  private createMemoryManager(privacy = this.options.profileMemory): MemoryManager {
    const manager = new MemoryManager({ basePath: this.basePath, embeddingFunction: this.embeddingFunction });
    if (privacy) manager.setProfilePrivacy(privacy);
    this.alertHandlers.forEach(handler => manager.addAlertHandler(handler));
    for (const provider of this.storageProviders) {
      if (!manager.addStorageProvider(provider)) {
        throw new Error(`More than one storage provider has the ID ${provider.getId()}`);
      }
    }
    return manager;
  }

  // --- Lifecycle -----------------------------------------------------------

  /**
   * Open the memory store and connect its storage providers. Rejects, changing
   * nothing, if the store is damaged or a requested provider cannot be connected.
   */
  public async initialize(options: InitializeOptions = {}): Promise<void> {
    if (this.initializedWith) {
      throw new Error('InfiniteContext is already initialized');
    }
    if (options.initializeCategorizer && !this.embeddingFunction) {
      throw new Error('The prompt categorizer requires an embedding function or an OpenAI client');
    }

    const credentials = options.googleDriveCredentials ?? this.options.googleDriveCredentials;
    // Still there if the store was opened before and could not be reopened.
    const previous = this.drive;
    let drive: GoogleDriveProvider | undefined;
    if (options.addGoogleDrive ?? (previous ?? credentials) !== undefined) {
      if (previous && !options.googleDriveCredentials) {
        drive = previous;
      } else {
        if (!credentials) throw new Error('addGoogleDrive requires googleDriveCredentials');
        drive = new GoogleDriveProvider(credentials);
      }
    }
    if (drive !== previous) {
      if (previous) this.memoryManager.removeStorageProvider(previous.getId());
      if (drive && !this.memoryManager.addStorageProvider(drive)) {
        throw new Error(`More than one storage provider has the ID ${drive.getId()}`);
      }
    }

    try {
      await this.open(options);
    } catch (error) {
      if (drive !== previous) {
        if (drive) this.memoryManager.removeStorageProvider(drive.getId());
        if (previous) this.memoryManager.addStorageProvider(previous);
      }
      throw error;
    }
    if (drive !== previous) {
      if (previous) this.storageProviders.splice(this.storageProviders.indexOf(previous), 1);
      if (drive) this.storageProviders.push(drive);
      this.drive = drive;
    }
    this.initializedWith = options;
  }

  private async open(options: InitializeOptions): Promise<void> {
    // Both refuse invalid settings, which must happen before the store is open.
    if (options.memoryMonitoringConfig) this.memoryManager.configureMemoryMonitoring(options.memoryMonitoringConfig);
    const categorizer = this.createCategorizer(options);

    await this.memoryManager.initialize();
    this.syncProfilePrivacy();
    if (options.enableMemoryMonitoring) this.memoryManager.startMemoryMonitoring();
    await categorizer?.initialize();
    this.promptCategorizer = categorizer;
  }

  private createCategorizer(options: InitializeOptions): PromptCategorizer | undefined {
    if (options.initializeCategorizer === false || !this.embeddingFunction) return undefined;
    const settings = { ...definedProps(this.options.categorizerOptions ?? {}), ...definedProps(options.categorizerOptions ?? {}) };
    return new PromptCategorizer(this.memoryManager, {
      cacheOptions: { maxSize: settings.cacheSize ?? 1000, expirationMs: settings.cacheExpiration ?? 24 * 60 * 60 * 1000 },
      embeddingFunction: this.embeddingFunction,
      enableLearning: settings.enableLearning !== false,
      defaultThresholds: settings.defaultThresholds,
    });
  }

  /**
   * Resolve once every change so far is on disk. Rejects if one is not, in
   * particular if erased content could not be overwritten yet because its
   * storage provider is unavailable; the erasure is then retried later.
   */
  public async flush(): Promise<void> {
    await this.memoryManager.flush();
  }

  /** Flush, stop monitoring and disconnect storage. The instance cannot be used afterwards. */
  public async shutdown(): Promise<void> {
    // Recovering a backup afterwards must not open the store again.
    this.initializedWith = undefined;
    await this.memoryManager.shutdown();
  }

  /**
   * The memory manager behind this instance, for direct access to buckets and
   * providers. Do not keep it: `recoverFromBackup` replaces it.
   */
  public getMemoryManager(): MemoryManager {
    return this.memoryManager;
  }

  /** Connect and add a storage provider, restoring any memories it already holds. */
  public async addStorageProvider(provider: StorageProvider): Promise<void> {
    await this.memoryManager.attachStorageProvider(provider);
    this.storageProviders.push(provider);
  }

  // --- Storing -------------------------------------------------------------

  /**
   * Store content in a bucket, which is created if needed.
   *
   * @returns The ID of the created chunk
   */
  public async storeContent(content: string, options: StoreContentOptions = {}): Promise<string> {
    const name = options.bucketName || 'default';
    const domain = options.bucketDomain || 'general';
    const chunk = await this.createChunk(content, { source: 'user-input', ...options.metadata, domain }, options);
    const profile = options.extractProfile ? this.extractProfile(content, chunk, options.userId) : null;

    const existing = this.findNamedBucket(name, domain);
    const bucket = existing ?? this.memoryManager.createBucket({
      name,
      domain,
      description: `Automatically created bucket for ${name} (${domain})`,
    });
    await this.persist(bucket, chunk, profile, options.preferredTier);
    if (!existing) this.promptCategorizer?.addCategory(bucket);
    return chunk.id;
  }

  /**
   * Store a prompt and its output, categorized automatically.
   *
   * The episode is filed under domain, category and trace. It goes to the bucket
   * named by `overrideBucket`, else by a `domain` and `category` in the metadata,
   * else to the one the categorizer matched, else to labels inferred from the
   * prompt. A match that contradicts the metadata is not used. A custom memory
   * extractor receives these as hints and decides itself.
   *
   * @returns The ID of the created chunk
   */
  public async storePromptAndOutput(prompt: string, output: string, options: StorePromptOptions = {}): Promise<string> {
    if (!this.promptCategorizer) {
      throw new Error('Prompt categorizer is not initialized. Call initialize() with initializeCategorizer: true first.');
    }
    const { overrideBucket, metadata = {} } = options;
    const categorization = await this.promptCategorizer.categorize(prompt, output);
    const chosen = {
      domain: overrideBucket?.domain ?? (metadata.domain || undefined),
      category: overrideBucket?.name ?? (metadata.category || undefined),
    };
    const matched = this.usableMatch(categorization, chosen);
    const hints = {
      domain: chosen.domain
        ?? (matched ?? (chosen.category ? this.findNamedBucket(chosen.category) : undefined))?.getDomain(),
      // A name inferred from another memory must not be copied into this one.
      category: chosen.category ?? (matched?.hasDerivedName() ? undefined : matched?.getName()),
      memoryTrace: [metadata.memoryTrace, metadata.trace, options.traceId, metadata.traceId].find(isGiven),
    };
    const extracted = await this.memoryExtractor.extractMemory({
      prompt,
      output,
      timestamp: new Date().toISOString(),
      metadata: definedProps({ ...metadata, ...hints, bucketName: hints.category }),
    });
    if (!extracted) {
      throw new Error('Memory extractor did not return an extracted memory payload.');
    }

    // The default extractor turns hints into slugs; the bucket keeps its real name.
    const followsHints = this.memoryExtractor instanceof DeterministicMemoryExtractor;
    const decided = followsHints ? hints : { domain: overrideBucket?.domain, category: overrideBucket?.name };
    const memory: ExtractedMemory = {
      ...extracted,
      domain: decided.domain ?? extracted.domain,
      category: decided.category ?? extracted.category,
      userProfileAttributes: this.allowedAttributes(extracted.userProfileAttributes),
    };
    const { domain, category, memoryTrace } = memory;
    const nameIsDerived = category !== hints.category;
    const traceIsDerived = typeof hints.memoryTrace !== 'string' || (!followsHints && memoryTrace !== hints.memoryTrace);

    const chunk = await this.createChunk(memory.episodeText, {
      source: 'prompt-output-memory-extraction',
      ...metadata,
      tags: Array.from(new Set([category, memoryTrace, ...(metadata.tags ?? [])])),
      domain,
      category,
      memoryTraceId: memoryTrace,
      prompt,
      output,
      extractedMemory: memory,
      memoryHierarchy: { domain, category, trace: memoryTrace },
      categorization: {
        confidence: categorization.confidence,
        strategy: categorization.strategy,
        automatic: !overrideBucket,
        inferred: [...(nameIsDerived ? ['category'] : []), ...(traceIsDerived ? ['trace'] : [])],
      },
    }, options);
    const profile = options.extractProfile ? this.extractProfile(prompt, chunk, options.userId) : null;

    // The match may have been erased or removed while models were running.
    const isMatch = matched !== undefined && this.usableMatch(categorization, { domain }) === matched
      && (category === matched.getName() || (followsHints && hints.category === undefined));
    const existing = isMatch ? matched : this.findCategoryBucket(domain, category);
    const categoryBucket = existing ?? this.createCategoryBucket(domain, category, nameIsDerived);
    const trace = findSubBucket(categoryBucket, memoryTrace, domain, true);
    const bucket = trace ?? categoryBucket.addSubBucket({
      name: memoryTrace, domain, description: `Memory trace: ${memoryTrace}`, isTrace: true, nameIsDerived: traceIsDerived,
    });
    if (!existing && categoryBucket.hasDerivedName()) this.unfilled.add(categoryBucket);
    if (!trace && bucket.hasDerivedName()) this.unfilled.add(bucket);

    this.storing++;
    try {
      await this.persist(bucket, chunk, profile, options.preferredTier);
    } finally {
      if (--this.storing === 0) this.removeUnfilled();
    }

    if (overrideBucket) {
      const target = categoryKey(overrideBucket.name, overrideBucket.domain);
      await this.promptCategorizer.updateCategories();
      this.promptCategorizer.recordFeedback(prompt, output, categorization.bucketId ?? target, target);
    } else if (!existing) {
      this.promptCategorizer.addCategory(categoryBucket);
    }
    return chunk.id;
  }

  /** The bucket the categorizer matched, unless it was renamed since or contradicts what the caller chose. */
  private usableMatch(
    { bucketId, bucketName }: CategorizationResult,
    chosen: { domain?: string; category?: string }
  ): Bucket | undefined {
    const bucket = bucketId === undefined ? undefined : this.memoryManager.getBucket(bucketId);
    const isUsable = bucket?.getName() === bucketName
      && (chosen.domain ?? bucket?.getDomain()) === bucket?.getDomain()
      && (chosen.category ?? bucketName) === bucketName;
    return isUsable ? bucket : undefined;
  }

  private async createChunk(content: string, metadata: ChunkMetadataInput, options: StoreOptions): Promise<Chunk> {
    const { retentionPolicy, expiresAt, sensitivity, userId, episodeId, traceId } = options;
    return this.memoryManager.createChunk(content, {
      ...metadata,
      ...definedProps({ retentionPolicy, expiresAt, sensitivity, userId, episodeId, traceId }),
    }, options.summarize !== false);
  }

  /** Extract profile facts and link them with the chunk they came from. */
  private extractProfile(content: string, chunk: Chunk, userId?: string): UserProfileMemory | null {
    const { metadata } = chunk;
    const episodeId = typeof metadata.episodeId === 'string' ? metadata.episodeId : chunk.id;
    const profile = this.profileExtractor.extractProfileMemory({
      content,
      userId: userId ?? metadata.userId,
      episodeId,
      traceId: metadata.traceId,
      timestamp: metadata.timestamp,
    });
    if (profile) {
      if (metadata.expiresAt) profile.expiresAt = metadata.expiresAt;
      metadata.profileMemoryIds = [profile.id];
      metadata.episodeId = episodeId;
    }
    return profile;
  }

  private async persist(bucket: Bucket, chunk: Chunk, profile: UserProfileMemory | null, tier?: StorageTier): Promise<void> {
    await this.memoryManager.addAndStoreChunk(bucket, chunk, tier);
    if (!profile) return;
    // Whoever erased the memory while it was being saved meant its profile too.
    const stored = this.memoryManager.findChunk(chunk.id);
    if (stored && !isTombstone(stored.chunk)) await this.memoryManager.storeUserProfileMemory(profile);
  }

  /** Apply the profile privacy settings to attributes any extractor returned. */
  private allowedAttributes(attributes: Record<string, unknown> = {}): Record<string, unknown> {
    const { enabled, disabledFields, disabledFieldKeys } = this.memoryManager.getProfilePrivacy();
    if (!enabled) return {};
    const disabled = new Set<string>([...disabledFields, ...disabledFieldKeys]);
    return Object.fromEntries(Object.entries(attributes).filter(([key]) => !disabled.has(key)));
  }

  /** Buckets named after a prompt that could not be stored must not keep its words. */
  private removeUnfilled(): void {
    const buckets = Array.from(this.unfilled);
    this.unfilled.clear();
    for (const bucket of buckets) {
      try {
        if (bucket.getChunkCount(true, true) === 0) this.memoryManager.removeBucket(bucket.getId());
      } catch {
        // The store was closed meanwhile; the failed store is the error to report.
      }
    }
  }

  /** All buckets, those nearer to a root first. */
  private allBuckets(): Bucket[] {
    const buckets = Array.from(this.memoryManager.getBuckets().values());
    for (const bucket of buckets) buckets.push(...bucket.getSubBuckets().values());
    return buckets;
  }

  /** The bucket callers mean by a name, in one domain or any. Inferred names and traces are never meant. */
  private findNamedBucket(name: string, domain?: string): Bucket | undefined {
    return this.allBuckets().find(bucket => bucket.getName() === name && !bucket.hasDerivedName() && !bucket.isTrace()
      && (domain === undefined || bucket.getDomain() === domain));
  }

  private findDomainBucket(domain: string): Bucket | undefined {
    return Array.from(this.memoryManager.getBuckets().values())
      .find(bucket => bucket.getName() === domain && bucket.getDomain() === domain);
  }

  /** The bucket already known by a category and domain, wherever it is, or the one in the domain's bucket. */
  private findCategoryBucket(domain: string, category: string): Bucket | undefined {
    const domainBucket = this.findDomainBucket(domain);
    const named = this.findNamedBucket(category, domain);
    // A category called like its domain is not the domain.
    if (named && named !== domainBucket) return named;
    return (domainBucket && findSubBucket(domainBucket, category, domain, false)) ?? named;
  }

  private createCategoryBucket(domain: string, category: string, nameIsDerived: boolean): Bucket {
    const domainBucket = this.findDomainBucket(domain)
      ?? this.memoryManager.createBucket({ name: domain, domain, description: `Memory domain: ${domain}` });
    return domainBucket.addSubBucket({ name: category, domain, description: `Memory category: ${category}`, nameIsDerived });
  }

  /**
   * Stored memories that cannot be read now, and why: their provider is offline
   * or their file is missing or damaged. They are left out of everything else.
   */
  public getUnhealthyChunks(): ReturnType<MemoryManager['getUnhealthyChunks']> {
    return this.memoryManager.getUnhealthyChunks();
  }

  /** Let the categorizer pick up the current buckets and their content. */
  public async updateCategorizer(): Promise<void> {
    if (!this.promptCategorizer) {
      throw new Error('Prompt categorizer is not initialized. Call initialize() with initializeCategorizer: true first.');
    }
    await this.promptCategorizer.updateCategories();
  }

  // --- Retrieval -----------------------------------------------------------

  /**
   * Retrieve the memories most similar to a query, best first. By default all
   * memory is searched. Erased and expired memories are never returned.
   */
  public async retrieveContent(
    query: string,
    options: RetrieveOptions = {}
  ): Promise<Array<{ chunk: Chunk; score: number; profileSnippets?: UserProfileSnippet[] }>> {
    const { bucketName, bucketDomain } = options;
    const k = options.maxResults ?? DEFAULT_MAX_RESULTS;
    const minScore = options.minScore ?? DEFAULT_MIN_SCORE;

    let results: SearchResult[];
    if (bucketName !== undefined || bucketDomain !== undefined) {
      const buckets = this.outermostBuckets(bucket =>
        (bucketName === undefined || bucket.getName() === bucketName) &&
        (bucketDomain === undefined || bucket.getDomain() === bucketDomain));
      results = buckets.length === 0 ? [] : await this.memoryManager.searchBuckets(buckets, query, { k, minScore });
    } else {
      const response = await this.memoryManager.searchMemory(query, {
        ...options.hierarchicalOptions,
        mode: options.retrievalMode ?? 'flat',
        k,
        minScore,
      });
      results = response.results.map(({ chunk, score }) => ({ chunk, score }));
    }

    const profileSnippets = options.includeProfiles
      ? this.memoryManager.getRelevantProfileSnippets(query, {
        userId: options.userId,
        maxSnippets: options.maxProfileSnippets,
      })
      : [];
    return profileSnippets.length > 0 ? results.map(result => ({ ...result, profileSnippets })) : results;
  }

  /** Matching buckets that are not nested in another matching one, so none is searched twice. */
  private outermostBuckets(matches: (bucket: Bucket) => boolean): Bucket[] {
    const visit = (buckets: Map<string, Bucket>): Bucket[] => Array.from(buckets.values())
      .flatMap(bucket => (matches(bucket) ? [bucket] : visit(bucket.getSubBuckets())));
    return visit(this.memoryManager.getBuckets());
  }

  /** Assemble retrieval results and profile snippets for agent prompts. */
  public async assembleAgentContext(
    query: string,
    options: Omit<RetrieveOptions, 'includeProfiles'> = {}
  ): Promise<{ contentResults: SearchResult[]; profileSnippets: UserProfileSnippet[] }> {
    const contentResults = await this.retrieveContent(query, { ...options, includeProfiles: false });
    const profileSnippets = this.memoryManager.getRelevantProfileSnippets(query, {
      userId: options.userId,
      maxSnippets: options.maxProfileSnippets,
    });
    return { contentResults, profileSnippets };
  }

  /**
   * Record explicit feedback for a stored memory.
   *
   * Approvals increase retrieval weight, neutral feedback gently decays it, and
   * rebuttals mark the memory as stale while keeping it available for audit or
   * future revival instead of deleting it immediately.
   *
   * @returns The updated chunk
   */
  public recordMemoryFeedback(chunkId: string, feedback: MemoryFeedback): Chunk {
    const chunk = this.memoryManager.recordMemoryFeedback(chunkId, feedback);
    if (!chunk) {
      throw new Error(`Chunk not found for ID: ${chunkId}`);
    }
    return chunk;
  }

  /**
   * Summarize a piece of text
   *
   * @param options.levels - How many levels of detail to generate, 1 to 3 (default 1)
   * @returns One summary per level, shortest first
   */
  public async summarize(text: string, options: { levels?: number } = {}): Promise<string[]> {
    const summaries = await this.summarizationEngine.summarize(text, options.levels ?? 1);
    return summaries.map(summary => summary.content);
  }

  // --- Profiles ------------------------------------------------------------

  /** Store or update a user profile memory with retention and sensitivity controls. */
  public upsertProfileMemory(memory: ProfileMemoryInput): ProfileMemory {
    return this.memoryManager.upsertProfileMemory(memory);
  }

  /** Inspect extracted user profiles. */
  public getUserProfileMemories(userId?: string): UserProfileMemory[] {
    return this.memoryManager.getUserProfileMemories(userId);
  }

  /** Remove one extracted profile, or all extracted profiles of a user. */
  public async deleteUserProfileMemory(options: { profileId?: string; userId?: string }): Promise<number> {
    return this.memoryManager.deleteUserProfileMemory(options);
  }

  /** Update profile privacy settings, including disabling storage. They are saved with the store. */
  public setProfilePrivacy(settings: Partial<UserProfilePrivacySettings>): UserProfilePrivacySettings {
    this.memoryManager.setProfilePrivacy(settings);
    return this.syncProfilePrivacy();
  }

  /** Read current profile memory privacy settings. */
  public getProfilePrivacy(): UserProfilePrivacySettings {
    return this.memoryManager.getProfilePrivacy();
  }

  private syncProfilePrivacy(): UserProfilePrivacySettings {
    const privacy = this.profileExtractor.setProfilePrivacy(this.memoryManager.getProfilePrivacy());
    // An extractor supplied by the caller keeps its own settings; its results are filtered.
    if (!this.options.memoryExtractor) (this.memoryExtractor as DeterministicMemoryExtractor).setProfilePrivacy(privacy);
    return privacy;
  }

  // --- Governance ----------------------------------------------------------

  /**
   * List chunks, profile facts and extracted user profiles by user, domain,
   * bucket, tag, or sensitivity.
   */
  public listMemories(query: MemoryQuery = {}): MemorySet {
    return this.memoryManager.listMemories(query);
  }

  /**
   * Erase the content of matching memories, keeping markers. `{}` matches
   * everything; a filter that is present but empty is rejected. Memories on
   * legal hold are kept unless `overrideLegalHold` is set.
   *
   * Await {@link flush} to know that the content is gone from storage.
   */
  public redactMemories(query: MemoryQuery, reason?: string, options?: MemoryMutationOptions): MemoryMutationResult {
    return this.afterErasure(this.memoryManager.redactMemories(query, reason, options));
  }

  /** Like {@link redactMemories}, and mark the memories deleted. */
  public deleteMemories(query: MemoryQuery, reason?: string, options?: MemoryMutationOptions): MemoryMutationResult {
    return this.afterErasure(this.memoryManager.deleteMemories(query, reason, options));
  }

  /** Delete the content of all expired memories. */
  public purgeExpired(reason?: string): MemoryMutationResult {
    return this.afterErasure(this.memoryManager.purgeExpired(reason));
  }

  /** The categorizer keeps keywords and example prompts: drop those of erased memories. */
  private afterErasure(result: MemoryMutationResult): MemoryMutationResult {
    if (result.changed > 0) {
      this.promptCategorizer?.updateCategories().catch(error => {
        console.warn('Failed to update the prompt categorizer:', error);
      });
    }
    return result;
  }

  /** Export memories, never including erased content. Leaves a governance receipt. */
  public exportMemories(query: MemoryQuery = {}): MemorySet {
    return this.memoryManager.exportMemories(query);
  }

  /** The chain of signed receipts for erasures and exports. */
  public getGovernanceReceipts(): GovernanceReceipt[] {
    return this.memoryManager.getGovernanceReceipts();
  }

  /**
   * Check signatures and links of the receipt chain.
   *
   * @returns `brokenIndex` is the first broken receipt, or -1
   */
  public verifyGovernanceReceipts(): { valid: boolean; brokenIndex: number; count: number } {
    const brokenIndex = this.memoryManager.verifyGovernanceReceiptChain();
    return { valid: brokenIndex === -1, brokenIndex, count: this.memoryManager.getGovernanceReceipts().length };
  }

  /** Public keys for verifying receipts elsewhere, including retired ones. */
  public getSigningJwks(): Array<JsonWebKey & { kid: string }> {
    return this.memoryManager.getSigningJwks();
  }

  // --- Monitoring ----------------------------------------------------------

  /** Get memory usage statistics. */
  public async getMemoryStats(): Promise<MemoryStats> {
    return this.memoryManager.getMemoryStats();
  }

  /** Check the monitoring thresholds now and return the unacknowledged alerts. */
  public async checkMemory(): Promise<MemoryAlert[]> {
    return this.memoryManager.checkMemory();
  }

  /** Get current memory alerts. */
  public getMemoryAlerts(includeAcknowledged: boolean = false): MemoryAlert[] {
    return this.memoryManager.getMemoryAlerts(includeAcknowledged);
  }

  /** Acknowledge a memory alert. Returns false if it does not exist. */
  public acknowledgeMemoryAlert(alertId: string): boolean {
    return this.memoryManager.acknowledgeMemoryAlert(alertId);
  }

  /** Add a memory alert handler. Without any, alerts are logged as warnings. */
  public addMemoryAlertHandler(handler: (alert: MemoryAlert) => void): void {
    this.alertHandlers.push(handler);
    this.memoryManager.addAlertHandler(handler);
  }

  // --- Backups -------------------------------------------------------------

  /**
   * Back up this store. Backups contain memory content: one made before an
   * erasure still holds the erased memories.
   */
  public async createBackup(
    options: Omit<backups.BackupOptions, 'basePath' | 'localStoragePath'> = {}
  ): Promise<backups.BackupMetadata> {
    // An erasure that cannot be completed yet does not prevent a backup, as long
    // as the manifest records it.
    await this.memoryManager.flush().catch(() => this.memoryManager.save());
    return backups.createBackup({
      ...options,
      basePath: this.basePath,
      localStoragePath: this.localStoragePaths().local,
      backupPath: options.backupPath ?? this.defaultBackupPath(),
    });
  }

  /**
   * Recover from a backup, by default the newest one of this store. Recovering
   * into this store closes and reopens it, and requires `overwriteExisting` when
   * it holds data. Works before `initialize()` too, e.g. on a damaged store.
   *
   * @returns Always true: a recovery that did not succeed rejects
   */
  public async recoverFromBackup(options: backups.RecoveryOptions = {}): Promise<boolean> {
    const targetPath = path.resolve(options.targetPath ?? this.basePath);
    const recovery = { ...options, targetPath, backupPath: options.backupPath ?? this.defaultBackupPath() };
    if (targetPath !== path.resolve(this.basePath)) return backups.recoverFromBackup(recovery);

    await this.assertReadsFrom({ ...options.localStoragePaths, ...(options.localStoragePath ? { local: options.localStoragePath } : {}) });
    const { local, ...others } = this.localStoragePaths();
    recovery.localStoragePath ??= local;
    recovery.localStoragePaths = { ...others, ...recovery.localStoragePaths };
    if (!this.initializedWith) return backups.recoverFromBackup(recovery);

    // Reopening would fail on it, after the store was replaced.
    for (const [id, dir] of Object.entries(this.localStoragePaths())) {
      const isNeeded = id === 'local' ? !isInside(targetPath, dir) : this.storageProviders.some(provider => provider.getId() === id);
      if (isNeeded && !(await pathExists(dir))) {
        throw new Error(`The folder ${dir} of storage provider "${id}" is missing. Make it available again, or create an empty one, before recovering.`);
      }
    }

    const privacy = this.getProfilePrivacy();
    await this.memoryManager.shutdown().catch(error => {
      // Unfinished erasures are carried over; anything else is being replaced.
      console.warn('Recovering although not all changes were saved:', error instanceof Error ? error.message : error);
    });
    try {
      await backups.recoverFromBackup(recovery);
    } catch (error) {
      // The store is as it was, and so are settings changed since it was opened.
      await this.reopen(privacy).catch(() => { /* The failed recovery is the error to report. */ });
      throw error;
    }
    await this.reopen().catch(error => {
      throw new Error(
        `The backup was recovered, but the store could not be opened: ${error instanceof Error ? error.message : error}`,
        { cause: error }
      );
    });
    return true;
  }

  /** Refuse to recover into folders where this instance would not find the memories. */
  private async assertReadsFrom(folders: Record<string, string>): Promise<void> {
    const real = (dir: string) => fs.realpath(dir).catch(() => path.resolve(dir));
    const standard = path.join(this.basePath, 'storage');
    for (const [id, dir] of Object.entries(folders)) {
      let used: string | undefined;
      if (this.storageProviders.some(provider => provider.getId() === id)) used = this.localStoragePaths()[id];
      // Without a configured provider, an existing standard folder wins over one outside the store.
      else if (id === 'local' && !isInside(this.basePath, dir) && await pathExists(standard)) used = standard;
      if (used && await real(used) !== await real(dir)) {
        throw new Error(`This instance reads the memories of storage provider "${id}" from ${used}. To recover them into ${dir}, configure the provider with that folder first.`);
      }
    }
  }

  /** Where the local providers of this instance keep their blobs, by provider ID. */
  private localStoragePaths(): Record<string, string> {
    return Object.fromEntries(Array.from(this.memoryManager.getStorageProviders())
      .flatMap(([id, provider]) => (provider instanceof LocalStorageProvider ? [[id, provider.getBasePath()]] : [])));
  }

  /** Open the store anew. If that fails, `initialize()` can be tried again. */
  private async reopen(privacy?: UserProfilePrivacySettings): Promise<void> {
    const options = this.initializedWith;
    this.initializedWith = undefined;
    this.promptCategorizer = undefined;
    this.memoryManager = this.createMemoryManager(privacy);
    await this.open(options ?? {});
    this.initializedWith = options;
  }

  /** List available backups, newest first. */
  public async listBackups(backupPath?: string): Promise<backups.BackupMetadata[]> {
    return backups.listBackups(backupPath ?? this.defaultBackupPath());
  }

  /** The backup that `recoverFromBackup()` uses when none is named. Throws if there is none. */
  public async findLatestBackup(backupPath?: string): Promise<backups.BackupMetadata> {
    return backups.findLatestBackup(backupPath ?? this.defaultBackupPath(), this.basePath);
  }

  /** Delete a backup. Returns false if it does not exist. */
  public async deleteBackup(backupId: string, backupPath?: string): Promise<boolean> {
    return backups.deleteBackup(backupId, backupPath ?? this.defaultBackupPath());
  }

  private defaultBackupPath(): string {
    return path.join(this.basePath, 'backups');
  }

  // --- Import and export ---------------------------------------------------

  /** Export chunks to a file. */
  public async exportChunks(
    chunks: Chunk[],
    options: Omit<portability.ExportOptions, 'format'> & { format?: `${portability.ExportFormat}` }
  ): Promise<portability.ExportResult> {
    return portability.exportChunks(chunks, { ...options, format: options.format as portability.ExportFormat | undefined });
  }

  /** Import chunks from a file into this store. */
  public async importChunks(
    options: Omit<portability.ImportOptions, 'format' | 'memoryManager' | 'embeddingFunction' | 'summarizationEngine'>
      & { format?: `${portability.ExportFormat}` }
  ): Promise<portability.ImportResult> {
    return portability.importChunks({
      ...options,
      format: options.format as portability.ExportFormat | undefined,
      memoryManager: this.memoryManager,
      embeddingFunction: options.generateEmbeddings ? this.embeddingFunction : undefined,
      summarizationEngine: options.generateSummaries ? this.summarizationEngine : undefined,
    });
  }

  // --- Integrity and indexes -----------------------------------------------

  /** Verify a chunk, against a stored hash or the one in its metadata. */
  public async verifyChunkIntegrity(chunk: Chunk, storedHash?: string): Promise<VerificationResult> {
    return integrityVerifier.verifyChunk(chunk, storedHash);
  }

  /** Repair a chunk if possible; null if it is not. */
  public async repairChunk(chunk: Chunk, verificationResult: VerificationResult): Promise<Chunk | null> {
    return integrityVerifier.repairChunk(chunk, verificationResult);
  }

  /** Choose parameters for a standalone vector index over the chunks. */
  public async optimizeIndex(
    chunks: Chunk[],
    currentParams: indexes.IndexParams,
    options: indexes.OptimizationOptions = {}
  ): Promise<indexes.IndexParams> {
    return indexes.optimizeIndex(chunks, currentParams, options);
  }

  /** Write a standalone vector index over the chunks to a file. */
  public async rebuildIndex(chunks: Chunk[], params: indexes.IndexParams, outputPath: string): Promise<boolean> {
    return indexes.rebuildIndex(chunks, params, outputPath);
  }

  /** Estimate the memory usage of an index in bytes. */
  public async estimateIndexMemoryUsage(params: indexes.IndexParams, size: number): Promise<number> {
    return indexes.estimateMemoryUsage(params, size);
  }

  /** Get the optimal index parameters for a dataset size and dimension. */
  public async getOptimalIndexParams(size: number, dimension: number, memoryBudget?: number): Promise<indexes.IndexParams> {
    return indexes.getOptimalIndexParams(size, dimension, memoryBudget);
  }
}

function findSubBucket(parent: Bucket, name: string, domain: string, isTrace: boolean): Bucket | undefined {
  return Array.from(parent.getSubBuckets().values())
    .find(bucket => bucket.getName() === name && bucket.getDomain() === domain && bucket.isTrace() === isTrace);
}

function isGiven(value: unknown): boolean {
  return typeof value === 'string' ? value.trim() !== '' : value !== undefined && value !== null;
}

function createOpenAIEmbedding(openai: OpenAI, model: string = 'text-embedding-3-small'): EmbeddingFunction {
  return async text => {
    const response = await openai.embeddings.create({ model, input: text });
    return response.data[0].embedding;
  };
}
