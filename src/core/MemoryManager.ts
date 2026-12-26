import { randomUUID } from 'crypto';
import type { JsonWebKey } from 'crypto';
import os from 'os';
import path from 'path';
import { types } from 'util';
import { assertReplaceable, Bucket, BucketChangeEvent } from './Bucket.js';
import { cloneChunk, clonePlain, definedProps } from './ChunkUtils.js';
import { HierarchicalRetriever, HierarchicalRetrieverOptions } from './HierarchicalRetriever.js';
import { DEFAULT_DECAY_RATE, DEFAULT_MEMORY_WEIGHT, recordAccess } from './MemoryLifecycle.js';
import {
  ManifestBucket,
  ManifestChunk,
  ManifestProvider,
  ManifestStore,
  MemoryManifest,
  PendingErasure,
} from './ManifestStore.js';
import { MemoryAlert, MemoryMonitor, MemoryMonitorConfig } from './MemoryMonitor.js';
import { buildNegationAwareQueryVector } from './NegationAwareRetrieval.js';
import { ProfileMemoryInput, ProfileStore, profileContent } from './ProfileStore.js';
import {
  BucketConfig,
  Chunk,
  ChunkLocation,
  DeletionStatus,
  EmbeddingFunction,
  HierarchicalSearchResponse,
  MemoryFeedback,
  MemoryMetadata,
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
  Vector,
} from './types.js';
import { GovernanceLedger } from '../governance/GovernanceLedger.js';
import { canonicalize, GovernanceReceipt, hashContent, ReceiptAffectedRecord } from '../governance/GovernanceReceipts.js';
import { LocalStorageProvider } from '../providers/LocalStorageProvider.js';
import { StorageProvider } from '../providers/StorageProvider.js';
import { SummarizationEngine } from '../summarization/SummarizationEngine.js';
import { ensurePrivateDir, isInside, pathExists } from '../utils/FileUtils.js';
import { forEachConcurrent } from '../utils/Concurrency.js';
import { integrityVerifier } from '../utils/IntegrityVerifier.js';
import {
  assertExplicitQuery,
  assertValidExpiry,
  defaultRetentionFields,
  deleteChunkMarker,
  deleteProfileMemoryMarker,
  deleteUserProfileMarker,
  hasResidualContent,
  isInferredName,
  isInferredTraceName,
  isExpired,
  isOnLegalHold,
  isRetrievable,
  isTombstone,
  memoryMatchesQuery,
  redactChunk,
  redactProfileMemory,
  redactUserProfile,
  sanitizeChunkForExport,
  sanitizeProfileMemoryForExport,
  sanitizeUserProfileForExport,
  scopingMetadata,
  tombstoneMetadata,
  userProfileMatchesQuery,
  withoutErasedContent,
} from '../utils/MemorySafety.js';

const LOCAL_PROVIDER_ID = 'local';
const RESTORE_CONCURRENCY = 16;
const SAVE_RETRY_MS = 30_000;
const STORAGE_CONCURRENCY = 8;

/** Where a chunk's content is stored, and what is known about it without reading it. */
interface ChunkRecord {
  location: ChunkLocation;
  /** The bucket the chunk belongs to, also while its content cannot be read. */
  bucketId?: string;
  /** Why the content could not be read, when that is so. */
  unhealthyReason?: string;
  /** Scoping metadata for governance while the chunk is not loaded. */
  metadata?: Metadata;
  memory?: MemoryMetadata;
  /** An older version could not read the chunk and forgot its bucket: the chunk itself names it. */
  bucketUnknown?: boolean;
}

/** Metadata of chunks a bucket lost; undefined for one that was not loaded. */
type LostLabels = Array<Metadata | undefined>;

export interface MemoryManagerOptions {
  basePath?: string;
  embeddingFunction?: EmbeddingFunction;
  monitoringConfig?: Partial<MemoryMonitorConfig>;
}

/** Metadata a caller may give for a new chunk; the rest is filled in. */
export type ChunkMetadataInput = Partial<Metadata>;

export interface MemorySet {
  chunks: Chunk[];
  profileMemories: ProfileMemory[];
  userProfiles: UserProfileMemory[];
}

export type SearchMemoryOptions = HierarchicalRetrieverOptions & {
  mode?: 'flat' | 'hierarchical';
  k?: number;
  /** Leave out results scoring below this. */
  minScore?: number;
  /** Rank "notes without X" away from X. On by default for text queries. */
  negationAware?: boolean;
};

/**
 * Owns a memory store: its buckets, storage providers, profiles and governance
 * ledger, and the persistence that ties them together.
 *
 * Mutations apply in memory at once and are written in the background, in
 * order; `flush()` resolves when everything so far is on disk. Erasures are
 * recorded in the manifest before stored content is overwritten, so one that is
 * interrupted (crash, offline provider) is completed later and its original
 * content is never loaded again.
 *
 * Until `initialize()` is called the manager works purely in memory.
 */
export class MemoryManager {
  private readonly basePath: string;
  private readonly rootBuckets: Map<string, Bucket> = new Map();
  /** Every bucket at any depth, by ID. */
  private readonly buckets: Map<string, Bucket> = new Map();
  /** The bucket that directly holds each loaded chunk. An ID is held only once. */
  private readonly owners: Map<string, Bucket> = new Map();
  private readonly storageProviders: Map<string, StorageProvider> = new Map();
  /** Providers this manager connected, and therefore disconnects. */
  private readonly ownedConnections = new Set<StorageProvider>();
  /** Recorded local providers that could not be opened. They stay in the manifest. */
  private readonly absentProviders: Map<string, ManifestProvider> = new Map();
  private readonly records: Map<string, ChunkRecord> = new Map();
  private readonly pendingErasures: Map<string, PendingErasure> = new Map();
  /** Ids of live chunks whose stored copy is out of date. */
  private readonly staleBlobs = new Set<string>();
  private readonly profiles = new ProfileStore();
  private readonly ledger: GovernanceLedger;
  private readonly manifest: ManifestStore;
  private readonly memoryMonitor: MemoryMonitor;
  private readonly alertHandlers: Array<(alert: MemoryAlert) => void> = [];
  // Client-free extractive summarizer for chunk-level summaries.
  private readonly summarizer = new SummarizationEngine();
  private readonly embeddingFunction?: EmbeddingFunction;

  private state: 'new' | 'opening' | 'open' | 'closed' = 'new';
  private opening?: Promise<void>;
  private closing?: Promise<void>;
  private readonly chunkLocks: Map<string, Promise<unknown>> = new Map();
  private restoring: Promise<void> = Promise.resolve();
  private settling: Promise<void> = Promise.resolve();
  private settleQueued = false;
  private retryTimer?: NodeJS.Timeout;

  // Cached index over all live chunks, updated incrementally where possible.
  private retriever?: HierarchicalRetriever;
  /** Set while a chunk is added that is in storage already and was checked there. */
  private placing = false;

  constructor(options: MemoryManagerOptions = {}) {
    this.basePath = options.basePath || path.join(os.homedir(), '.infinite-context');
    this.embeddingFunction = options.embeddingFunction;
    this.ledger = new GovernanceLedger(path.join(this.basePath, 'governance'));
    this.manifest = new ManifestStore(this.basePath, () => this.createManifest());
    this.memoryMonitor = new MemoryMonitor(
      { ...options.monitoringConfig, alertCallback: alert => this.handleMemoryAlert(alert) },
      { buckets: () => this.rootBuckets, providers: () => this.storageProviders }
    );
  }

  // --- Lifecycle -----------------------------------------------------------

  /**
   * Open the store: load the manifest and restore every chunk that can be read.
   * Buckets, profiles and providers added beforehand are kept.
   *
   * Rejects, leaving the files untouched, if the manifest is damaged or local
   * storage is unavailable. It can then be tried again.
   */
  public async initialize(options: { localStoragePath?: string } = {}): Promise<void> {
    this.requireUsable();
    if (this.state !== 'new') {
      throw new Error('MemoryManager is already initialized');
    }
    this.state = 'opening';
    this.opening = this.open(options);
    await this.opening;
  }

  private async open(options: { localStoragePath?: string }): Promise<void> {
    try {
      await ensurePrivateDir(this.basePath);
      const manifest = await this.manifest.load();
      await this.ledger.initialize();

      const inUse = providersInUse(manifest?.chunks, manifest?.pendingErasures);
      for (const provider of this.storageProviders.values()) {
        await this.connectProvider(provider, inUse.has(provider.getId()));
      }
      await this.connectLocalProviders(manifest?.providers ?? [], inUse, options.localStoragePath);

      const hadUnsavedState = this.rootBuckets.size > 0 || this.profiles.hasUnsavedState();
      if (manifest) {
        await this.restoreManifest(manifest);
      }
      this.state = 'open';

      if (!manifest) {
        this.manifest.markChanged();
        await this.manifest.save();
      }
      // An existing store is open even if this cannot be written yet: flush() tells.
      const unused = this.neutralizeUnusedNames();
      if (unused || hadUnsavedState || this.pendingErasures.size > 0 || this.staleBlobs.size > 0) this.changed();
    } catch (error) {
      this.state = 'new';
      await this.disconnectOwnedProviders();
      throw error;
    }
  }

  /**
   * Resolve once every change so far is on disk. Rejects if something is not:
   * in particular if an erased memory's original content could not be
   * overwritten yet. Such erasures stay recorded and are retried.
   */
  public async flush(): Promise<void> {
    if (this.state !== 'open') return;
    await this.restoring;
    await this.settle();
  }

  /**
   * Flush, stop monitoring and release storage. Later mutations are refused.
   * Rejects like {@link flush} when a change could not be written.
   */
  public shutdown(): Promise<void> {
    this.closing ??= this.close();
    return this.closing;
  }

  private async close(): Promise<void> {
    if (this.state === 'opening') await this.opening?.catch(() => { /* Reported by initialize(). */ });
    this.memoryMonitor.stopMonitoring();
    this.dropRetriever();
    clearTimeout(this.retryTimer);
    const wasOpen = this.state === 'open';
    this.state = 'closed';
    if (!wasOpen) return;

    try {
      await this.restoring;
      await Promise.allSettled(this.chunkLocks.values());
      await this.settle();
    } finally {
      await this.disconnectOwnedProviders();
    }
  }

  /** Mutations need an instance that is not closed; storage needs one that is open. */
  private requireUsable(): void {
    if (this.state === 'closed' || (this.closing && this.state !== 'open')) {
      throw new Error('MemoryManager has been shut down');
    }
  }

  private requireOpen(): void {
    this.requireUsable();
    if (this.state !== 'open') {
      throw new Error('MemoryManager is not initialized; call initialize() before storing chunks');
    }
  }

  // --- Background persistence ----------------------------------------------

  /** Note a change and write it in the background. */
  private changed(): void {
    if (this.state !== 'open') return;
    this.manifest.markChanged();
    this.scheduleSettle();
  }

  private scheduleSettle(): void {
    if (this.settleQueued || this.state !== 'open') return;
    this.settleQueued = true;
    this.settle().catch(error => {
      console.warn(`Failed to persist memory changes: ${messageOf(error)}`);
      if ((this.pendingErasures.size > 0 || this.staleBlobs.size > 0) && this.state === 'open') {
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => this.scheduleSettle(), SAVE_RETRY_MS);
        this.retryTimer.unref();
      }
    });
  }

  /** Write all outstanding changes. Runs are serialized. */
  private settle(): Promise<void> {
    const run = this.settling.then(() => this.settleOnce());
    this.settling = run.catch(() => {});
    return run;
  }

  private async settleOnce(): Promise<void> {
    this.settleQueued = false;
    const errors: string[] = [];
    const attempted = new Set<PendingErasure | string>();

    for (;;) {
      // Nothing is erased or replaced before the manifest on disk records it: from
      // then on a restart finishes the job, and never looks for a copy that is gone.
      try {
        await this.manifest.save();
      } catch (error) {
        throw new Error(`Memory changes are not fully saved: ${messageOf(error)}`, { cause: error });
      }

      // Finishing one thing can add another: the old copy of a blob that moved.
      const erasures = Array.from(this.pendingErasures).filter(([, entry]) => !attempted.has(entry));
      const stale = Array.from(this.staleBlobs).filter(chunkId => !attempted.has(chunkId));
      if (erasures.length === 0 && stale.length === 0) break;

      await forEachConcurrent(erasures, STORAGE_CONCURRENCY, async ([key, entry]) => {
        attempted.add(entry);
        try {
          await this.applyErasure(entry);
          if (this.pendingErasures.get(key) === entry) this.pendingErasures.delete(key);
          this.manifest.markChanged();
        } catch (error) {
          errors.push(`erasure of ${key} is still pending: ${messageOf(error)}`);
        }
      });
      await forEachConcurrent(stale, STORAGE_CONCURRENCY, async chunkId => {
        attempted.add(chunkId);
        this.staleBlobs.delete(chunkId);
        try {
          await this.withChunkLock(chunkId, () => this.rewriteBlob(chunkId));
        } catch (error) {
          this.staleBlobs.add(chunkId);
          errors.push(`chunk ${chunkId} could not be updated: ${messageOf(error)}`);
        }
      });
    }

    if (errors.length > 0) {
      const unique = Array.from(new Set(errors));
      const more = unique.length > 3 ? ` (and ${unique.length - 3} more)` : '';
      throw new Error(`Memory changes are not fully saved: ${unique.slice(0, 3).join('; ')}${more}`);
    }
  }

  /** Run a task on one chunk's storage after any other task on the same chunk. */
  private withChunkLock<T>(chunkId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chunkLocks.get(chunkId) ?? Promise.resolve();
    const run = previous.then(task, task);
    this.chunkLocks.set(chunkId, run);
    const release = () => {
      if (this.chunkLocks.get(chunkId) === run) this.chunkLocks.delete(chunkId);
    };
    run.then(release, release);
    return run;
  }

  private async applyErasure(entry: PendingErasure): Promise<void> {
    if (entry.kind === 'remove') {
      await deleteBlob(await this.connectedProvider(entry.location.providerId), entry.location);
      return;
    }

    await this.withChunkLock(entry.chunkId, async () => {
      const record = this.records.get(entry.chunkId);
      if (!record) return;
      const tombstone = cloneChunk(entry.tombstone);
      tombstone.metadata.hash = integrityVerifier.calculateChunkHash(tombstone);
      await this.replaceRecordBlob(record, tombstone);
      if (this.discardIfForgotten(entry.chunkId, record)) return;
      delete record.unhealthyReason;
      record.metadata = tombstoneMetadata(tombstone.metadata);

      const live = this.liveChunk(entry.chunkId);
      if (live) {
        live.metadata.hash = tombstone.metadata.hash;
      } else if (record.bucketId) {
        this.placeStored(this.buckets.get(record.bucketId), tombstone);
      }
    });
  }

  private async rewriteBlob(chunkId: string): Promise<void> {
    const record = this.records.get(chunkId);
    const live = this.liveChunk(chunkId);
    if (!live) return;
    if (!record) return this.storeAdded(live);
    if (isTombstone(live)) return; // Written as an erasure.
    live.metadata.hash = integrityVerifier.calculateChunkHash(live);
    await this.replaceRecordBlob(record, live);
    this.discardIfForgotten(chunkId, record);
    this.manifest.markChanged();
  }

  /** Store a chunk that was added to a bucket directly. */
  private async storeAdded(live: Chunk): Promise<void> {
    live.metadata.hash = integrityVerifier.calculateChunkHash(live);
    const written = cloneChunk(live);
    const location = await this.writeBlob(written);
    this.manifest.markChanged();
    // The bucket may have changed meanwhile; a mere edit marked the copy stale again.
    const current = this.liveChunk(written.id);
    if (!current) {
      this.queueBlobRemoval(location);
      return;
    }
    this.records.set(written.id, { location });
    if (isTombstone(current)) this.queueOverwrite(current);
  }

  /** Replace a record's stored content, queueing the old copy for removal if it stays behind. */
  private async replaceRecordBlob(record: ChunkRecord, chunk: Chunk): Promise<void> {
    const previous = record.location;
    record.location = await this.replaceBlob(previous, chunk);
    if (!sameLocation(record.location, previous)) this.queueBlobRemoval(previous);
    this.manifest.markChanged();
  }

  /** Erase a blob that was written while its chunk was being removed. */
  private discardIfForgotten(chunkId: string, record: ChunkRecord): boolean {
    if (this.records.get(chunkId) === record) return false;
    this.queueBlobRemoval(record.location);
    this.manifest.markChanged();
    return true;
  }

  /**
   * Replace the content stored at a location, in place where the provider can
   * and, for an erasure, does not retain what it replaces. Otherwise the caller
   * queues the old copy for removal once the record names the new one.
   */
  private async replaceBlob(location: ChunkLocation, chunk: Chunk): Promise<ChunkLocation> {
    const provider = await this.connectedProvider(location.providerId);
    const data = serializeChunk(chunk);
    if (provider.update && !(isTombstone(chunk) && provider.retainsPreviousVersions)) {
      try {
        return await provider.update(location, data, blobMetadata(chunk));
      } catch (error) {
        // If the original is gone there is nothing to overwrite: write anew.
        if (await provider.exists(location)) throw error;
      }
    }
    return provider.store(data, blobMetadata(chunk));
  }

  private queueBlobRemoval(location: ChunkLocation): void {
    this.pendingErasures.set(removalKey(location), { kind: 'remove', location });
  }

  private cancelBlobRemoval(location: ChunkLocation): void {
    this.pendingErasures.delete(removalKey(location));
  }

  private queueOverwrite(tombstone: Chunk): void {
    this.staleBlobs.delete(tombstone.id);
    this.pendingErasures.set(tombstone.id, { kind: 'overwrite', chunkId: tombstone.id, tombstone: cloneChunk(tombstone) });
  }

  // --- Storage providers ---------------------------------------------------

  /**
   * Add a storage provider. Before `initialize()` it is connected as part of
   * opening the store; afterwards the chunks it holds are restored in the
   * background (use {@link attachStorageProvider} to await that).
   *
   * @returns False if a provider with the same ID already exists
   */
  public addStorageProvider(provider: StorageProvider): boolean {
    this.requireUsable();
    const id = provider.getId();
    if (this.storageProviders.has(id)) {
      return false;
    }

    this.storageProviders.set(id, provider);
    if (this.state === 'open') {
      const restored = this.restoring.then(() => this.restoreFromProvider(id));
      this.restoring = restored.catch(error => {
        console.warn(`Failed to restore memories from storage provider ${id}: ${messageOf(error)}`);
      });
      this.changed();
    }
    return true;
  }

  /**
   * Connect a storage provider, add it and restore the chunks it holds. Rejects
   * if it cannot be connected.
   */
  public async attachStorageProvider(provider: StorageProvider): Promise<void> {
    this.requireUsable();
    const id = provider.getId();
    await this.connectProvider(provider, providersInUse(this.records.values(), this.pendingErasures.values()).has(id));
    if (!this.addStorageProvider(provider)) {
      throw new Error(`A storage provider with ID ${id} already exists`);
    }
    await this.restoring;
  }

  /** Get a storage provider by ID. */
  public getStorageProvider(id: string): StorageProvider | undefined {
    return this.storageProviders.get(id);
  }

  /**
   * Stop using a storage provider. Its chunks stay known, searchable while they
   * are loaded, and are restored when the provider is added again.
   *
   * @returns False if no such provider exists
   */
  public removeStorageProvider(id: string): boolean {
    const wasAbsent = this.absentProviders.delete(id);
    const removed = this.storageProviders.delete(id) || wasAbsent;
    if (removed) {
      for (const record of this.records.values()) {
        if (record.location.providerId === id) {
          record.unhealthyReason = `Storage provider ${id} was removed`;
        }
      }
      this.changed();
    }
    return removed;
  }

  /** Get all storage providers, by ID. */
  public getStorageProviders(): Map<string, StorageProvider> {
    return new Map(this.storageProviders);
  }

  /** @param isInUse - Whether the store refers to anything kept with it */
  private async connectProvider(provider: StorageProvider, isInUse: boolean): Promise<void> {
    if (await provider.isConnected()) return;
    // Creating the folder anew would hide that its content is missing.
    if (isInUse && provider instanceof LocalStorageProvider && !(await pathExists(provider.getBasePath()))) {
      throw new Error(
        `The folder ${provider.getBasePath()} of storage provider "${provider.getName()}" is missing although the store refers to content in it. ` +
        'Make it available again, or create an empty one to go on without them.'
      );
    }
    if (!(await provider.connect())) {
      const cause = provider.getLastError?.();
      throw new Error(
        `Storage provider "${provider.getName()}" could not be connected${cause ? `: ${cause.message}` : ''}`,
        { cause }
      );
    }
    this.ownedConnections.add(provider);
  }

  private async connectLocalProviders(
    recorded: ManifestProvider[],
    inUse: Set<string>,
    localStoragePath?: string
  ): Promise<void> {
    if (!this.storageProviders.has(LOCAL_PROVIDER_ID)) {
      const previous = recorded.find(({ id, type }) => id === LOCAL_PROVIDER_ID && type === 'local');
      const provider = new LocalStorageProvider(
        localStoragePath ?? await this.locateLocalStorage(previous),
        { id: LOCAL_PROVIDER_ID, name: 'Local Storage', maxSizeBytes: previous?.maxSizeBytes }
      );
      await this.connectProvider(provider, inUse.has(LOCAL_PROVIDER_ID));
      this.storageProviders.set(LOCAL_PROVIDER_ID, provider);
    }

    this.absentProviders.clear();
    for (const entry of recorded) {
      const { id, name, type, basePath, maxSizeBytes } = entry;
      if (type !== 'local' || !basePath || this.storageProviders.has(id)) continue;
      const provider = new LocalStorageProvider(path.resolve(this.basePath, basePath), { id, name, maxSizeBytes });
      try {
        await this.connectProvider(provider, inUse.has(id));
        this.storageProviders.set(id, provider);
      } catch (error) {
        this.absentProviders.set(id, entry);
        console.warn(messageOf(error));
      }
    }
  }

  /** Reopen storage where it was, preferring the store's own folder if it was moved. */
  private async locateLocalStorage(previous?: ManifestProvider): Promise<string> {
    const standard = path.join(this.basePath, 'storage');
    if (!previous?.basePath) return standard;
    const recorded = path.resolve(this.basePath, previous.basePath);
    if (path.isAbsolute(previous.basePath) && (await pathExists(standard) || !(await pathExists(recorded)))) {
      return standard;
    }
    return recorded;
  }

  private async disconnectOwnedProviders(): Promise<void> {
    const providers = Array.from(this.ownedConnections);
    this.ownedConnections.clear();
    await Promise.allSettled(providers.map(provider => provider.disconnect()));
  }

  private async connectedProvider(id: string): Promise<StorageProvider> {
    const provider = this.storageProviders.get(id);
    if (!provider) {
      throw new Error(`Storage provider not found for ID: ${id}`);
    }
    if (!(await provider.isConnected())) {
      throw new Error(`Storage provider ${id} is not connected`);
    }
    return provider;
  }

  // --- Buckets -------------------------------------------------------------

  /** Create a new root bucket. */
  public createBucket(config: Omit<BucketConfig, 'id'>): Bucket {
    this.requireUsable();
    const bucket = new Bucket({ ...config, id: randomUUID() }, undefined, this.onBucketChange);
    this.rootBuckets.set(bucket.getId(), bucket);
    this.buckets.set(bucket.getId(), bucket);
    this.changed();
    return bucket;
  }

  /** Get a bucket by ID, at any depth. */
  public getBucket(id: string): Bucket | undefined {
    return this.buckets.get(id);
  }

  /** Get all root buckets, by ID. */
  public getBuckets(): Map<string, Bucket> {
    return new Map(this.rootBuckets);
  }

  /**
   * Remove a bucket at any depth, with its sub-buckets and all stored content.
   * Nothing is kept but a governance receipt. Throws if it holds memories on
   * legal hold.
   *
   * @returns False if no such bucket exists
   */
  public removeBucket(id: string): boolean {
    this.requireUsable();
    const bucket = this.buckets.get(id);
    if (!bucket) return false;

    const bucketIds = bucket.selfAndDescendants().map(removed => removed.getId());
    bucket.assertNoLegalHold();
    if (this.unloadedRecords().some(([, record]) => bucketIds.includes(record.bucketId ?? '') && isOnHold(record))) {
      throw new Error(`Bucket "${bucket.getName()}" contains memories on legal hold and cannot be removed`);
    }
    if (!this.rootBuckets.delete(id)) {
      return !!this.buckets.get(bucket.getParentId() ?? '')?.removeSubBucket(id);
    }
    bucket.setChangeListener(undefined);
    this.onBucketChange({ type: 'remove', chunks: bucket.liveChunks(), bucketIds });
    return true;
  }

  private liveChunk(chunkId: string): Chunk | undefined {
    return this.owners.get(chunkId)?.liveChunk(chunkId);
  }

  /** Records of chunks whose content is not in memory. */
  private unloadedRecords(): Array<[string, ChunkRecord]> {
    return Array.from(this.records).filter(([id]) => !this.owners.has(id));
  }

  /** Find a chunk (tombstones included) and the bucket that directly holds it. */
  public findChunk(chunkId: string): { bucket: Bucket; chunk: Chunk } | undefined {
    const bucket = this.owners.get(chunkId);
    return bucket && { bucket, chunk: cloneChunk(bucket.liveChunk(chunkId)!) };
  }

  /**
   * What is known of a stored chunk. Unlike {@link findChunk} this covers chunks
   * that are not loaded, e.g. because their provider is offline: those have
   * metadata but no content.
   */
  public findStoredChunk(chunkId: string): { bucket?: Bucket; chunk: Chunk; loaded: boolean } | undefined {
    const found = this.findChunk(chunkId);
    if (found) return { ...found, loaded: true };
    const record = this.records.get(chunkId);
    if (!record) return undefined;
    return { bucket: this.buckets.get(record.bucketId ?? ''), chunk: unloadedChunk(chunkId, record), loaded: false };
  }

  /** Get every chunk held by any bucket, except deleted ones. */
  public getAllChunks(): Chunk[] {
    return Array.from(this.rootBuckets.values()).flatMap(bucket => bucket.getAllChunks(true));
  }

  /** Called by every bucket: keeps the retriever and stored content in step with it. */
  private readonly onBucketChange = (event: BucketChangeEvent): void => {
    if (this.state === 'closed' && !this.placing) throw new Error('MemoryManager has been shut down');
    switch (event.type) {
      case 'check':
        for (const bucket of event.buckets) {
          const id = bucket.getId();
          if ((this.buckets.get(id) ?? bucket) !== bucket) throw new Error(`A bucket with ID ${id} already exists`);
        }
        if (!this.placing) event.chunks.forEach(chunk => this.assertMayStore(chunk));
        return;
      case 'add':
        this.chunksAdded(event.chunks);
        break;
      case 'update':
        this.updateRetriever(retriever => retriever.addChunk(event.chunk));
        if (isTombstone(event.chunk) && this.records.has(event.chunk.id)) {
          this.queueOverwrite(event.chunk);
        } else {
          this.staleBlobs.add(event.chunk.id);
        }
        // A marker took the place of a chunk, e.g. an imported one.
        if (event.previous && isTombstone(event.chunk)) {
          this.neutralizeDerivedNames(new Map([[this.owners.get(event.chunk.id)!, [event.previous]]]));
        }
        break;
      case 'remove':
        this.chunksRemoved(event.chunks, event.bucketIds ?? [], event.keepStored);
        break;
      case 'structure':
        for (const bucket of event.added) {
          this.buckets.set(bucket.getId(), bucket);
          this.rootBuckets.delete(bucket.getId());
          this.chunksAdded(bucket.liveChunks(false));
        }
        if (event.from) this.neutralizeDerivedNames(new Map([[event.from, this.labelsIn(event.added)]]));
        break;
      case 'feedback':
        break;
    }
    this.changed();
  };

  /**
   * Throws if storing this chunk would bring back erased content or lose content
   * on legal hold, whichever bucket holds it and whether or not it is loaded.
   */
  private assertMayStore(chunk: Chunk): void {
    const live = this.liveChunk(chunk.id);
    const record = this.records.get(chunk.id);
    assertReplaceable(live ?? (record && unloadedChunk(chunk.id, record)), chunk);
  }

  private chunksAdded(chunks: Chunk[]): void {
    for (const chunk of chunks) {
      const bucket = this.buckets.get(chunk.metadata.bucketId!);
      const previous = this.owners.get(chunk.id);
      if (!bucket || previous === bucket) continue;
      // First, so that the chunk does not count as content of the bucket it leaves.
      const record = this.records.get(chunk.id);
      const left = previous ? undefined : this.buckets.get(record?.bucketId ?? '');
      if (record) record.bucketId = bucket.getId();
      previous?.detachChunk(chunk.id, false);
      this.owners.set(chunk.id, bucket);
      // A bucket does not see a chunk go that was not loaded.
      if (left && left !== bucket) this.neutralizeDerivedNames(new Map([[left, [undefined]]]));
      if (this.placing) continue;
      if (record && isTombstone(chunk)) this.queueOverwrite(chunk);
      else this.staleBlobs.add(chunk.id);
    }
    this.updateRetriever(retriever => chunks.every(chunk => retriever.addChunk(chunk, chunks.length > 10)));
  }

  private labelsIn(buckets: Bucket[]): LostLabels {
    const ids = new Set(buckets.map(bucket => bucket.getId()));
    return [
      ...buckets.flatMap(bucket => bucket.liveChunks(false)).map(({ metadata }) => metadata),
      ...this.unloadedRecords().filter(([, { bucketId }]) => ids.has(bucketId ?? '')).map(() => undefined),
    ];
  }

  private chunksRemoved(chunks: Chunk[], bucketIds: string[], keepStored?: boolean): void {
    this.updateRetriever(retriever => chunks.every(({ id }) => retriever.removeChunk(id)));

    const left = new Map<Bucket, LostLabels>();
    const [topBucketId] = bucketIds;
    const parent = this.buckets.get(this.buckets.get(topBucketId)?.getParentId() ?? '');
    if (parent) {
      const unloaded = this.unloadedRecords().filter(([, { bucketId }]) => bucketIds.includes(bucketId ?? ''));
      left.set(parent, [...chunks.map(({ metadata }) => metadata), ...unloaded.map(() => undefined)]);
    }
    bucketIds.forEach(id => this.buckets.delete(id));
    for (const { id, metadata } of chunks) {
      if (this.owners.get(id)?.getId() === metadata.bucketId) this.owners.delete(id);
      const bucket = this.buckets.get(metadata.bucketId!);
      if (bucket) left.set(bucket, [...(left.get(bucket) ?? []), metadata]);
    }

    if (!keepStored) this.forgetChunks(chunks, bucketIds);
    this.neutralizeDerivedNames(left);
  }

  /** Add a chunk that comes from storage, or is in it already, to its bucket. */
  private placeStored(bucket: Bucket | undefined, chunk: Chunk): void {
    this.whilePlacing(() => bucket?.addChunk(chunk));
  }

  /** Bring a bucket in line with storage. Works while closing, when callers can no longer change buckets. */
  private whilePlacing(apply: () => void): void {
    this.placing = true;
    try {
      apply();
    } finally {
      this.placing = false;
    }
  }

  /** Apply a change to the cached index, dropping it if it asks for a rebuild. */
  private updateRetriever(apply: (retriever: HierarchicalRetriever) => boolean): void {
    if (this.retriever && !apply(this.retriever)) this.dropRetriever();
  }

  private dropRetriever(): void {
    this.retriever?.cancel();
    this.retriever = undefined;
  }

  /**
   * Erase removed chunks from storage, including any that could not be loaded.
   * Those that are, or may be, on legal hold stay stored, to be listed and dealt with.
   */
  private forgetChunks(chunks: Chunk[], bucketIds: string[]): void {
    const affected: ReceiptAffectedRecord[] = chunks
      .filter(chunk => !isTombstone(chunk))
      .map(chunk => ({ id: chunk.id, type: 'chunk', beforeHash: this.ledger.fingerprint(chunk.content) }));

    const ids = new Set(chunks.map(chunk => chunk.id));
    const removedBuckets = new Set(bucketIds);
    for (const [id, record] of removedBuckets.size > 0 ? this.unloadedRecords() : []) {
      if (ids.has(id) || !removedBuckets.has(record.bucketId ?? '') || !record.metadata || isOnHold(record)) continue;
      ids.add(id);
      if (!isErasedRecord(record)) affected.push({ id, type: 'chunk', beforeHash: 'unavailable' });
    }
    for (const id of ids) {
      const record = this.records.get(id);
      if (record) this.queueBlobRemoval(record.location);
      this.records.delete(id);
      this.staleBlobs.delete(id);
      this.pendingErasures.delete(id);
    }

    if (affected.length > 0) {
      this.ledger.append({
        operation: 'delete', reason: 'removed', matched: affected.length, changed: affected.length, affected,
      });
    }
  }

  // --- Profiles ------------------------------------------------------------

  /**
   * Keep an extracted user profile, separately from chunks. Fields disabled by
   * the privacy settings are dropped first.
   *
   * @returns The stored profile, or undefined if privacy settings left nothing to store
   */
  public async storeUserProfileMemory(profile: UserProfileMemory): Promise<UserProfileMemory | undefined> {
    this.requireUsable();
    const stored = this.profiles.addProfile(profile);
    if (stored) await this.save();
    return stored;
  }

  /** Get stored user profiles, after applying current privacy settings. */
  public getUserProfileMemories(userId?: string): UserProfileMemory[] {
    return this.profiles.getProfiles(userId);
  }

  /**
   * Remove one profile, or every profile of a user, leaving only a governance
   * receipt. (`deleteMemories` keeps a tombstone instead.)
   */
  public async deleteUserProfileMemory(options: { profileId?: string; userId?: string }): Promise<number> {
    this.requireUsable();
    if (!options?.profileId && !options?.userId) {
      throw new Error('deleteUserProfileMemory requires a profileId or a userId');
    }
    for (const [key, value] of Object.entries(options)) {
      if (key !== 'profileId' && key !== 'userId') throw new Error(`Unknown option "${key}"`);
      if (!value) throw new Error(`"${key}" is empty; omit it to leave it unconstrained`);
    }

    const removed = Array.from(this.profiles.profiles.values()).filter(profile =>
      (!options.profileId || profile.id === options.profileId) && (!options.userId || profile.userId === options.userId));
    if (removed.length === 0) return 0;

    const affected = removed.map((profile): ReceiptAffectedRecord => {
      this.profiles.profiles.delete(profile.id);
      return { id: profile.id, type: 'user-profile', beforeHash: this.ledger.fingerprint(contentOf(profileContent(profile))) };
    });
    this.ledger.append({
      operation: 'delete', reason: 'removed', matched: removed.length, changed: removed.length, affected,
    });
    await this.save();
    return removed.length;
  }

  /** Create or update a key/value profile fact with retention metadata. */
  public upsertProfileMemory(memory: ProfileMemoryInput): ProfileMemory {
    this.requireUsable();
    const stored = this.profiles.upsertFact(memory);
    this.changed();
    return stored;
  }

  /** Change profile privacy settings. They are remembered across restarts. */
  public setProfilePrivacy(settings: Partial<UserProfilePrivacySettings>): UserProfilePrivacySettings {
    this.requireUsable();
    const privacy = this.profiles.setPrivacy(settings);
    this.changed();
    return privacy;
  }

  public getProfilePrivacy(): UserProfilePrivacySettings {
    return this.profiles.getPrivacy();
  }

  /** The profile facts most relevant to a query; none when nothing matches. */
  public getRelevantProfileSnippets(query: string, options: {
    userId?: string;
    maxSnippets?: number;
    minConfidence?: number;
  } = {}): UserProfileSnippet[] {
    return this.profiles.getSnippets(query, options);
  }

  /**
   * Write the manifest now. Unlike {@link flush} this does not wait for stored
   * content to be overwritten; it does record which erasures are still due.
   */
  public async save(): Promise<void> {
    if (this.state !== 'open') return;
    this.manifest.markChanged();
    await this.manifest.save();
  }

  // --- Search --------------------------------------------------------------

  /** Embed text, rejecting unusable vectors. */
  public async embed(text: string): Promise<Vector> {
    if (!this.embeddingFunction) {
      throw new Error('No embedding function provided');
    }
    const vector = Array.from(await this.embeddingFunction(text));
    if (vector.length === 0 || !vector.every(Number.isFinite)) {
      throw new Error('The embedding function returned an invalid vector');
    }
    return vector;
  }

  /**
   * Embed a query. With negation awareness (the default) "notes without
   * cilantro" ranks away from cilantro rather than toward it. Vectors are used
   * as they are: their negation structure cannot be recovered.
   */
  public async embedQuery(query: string | Vector, options: { negationAware?: boolean } = {}): Promise<Vector> {
    if (typeof query !== 'string') return query;
    return options.negationAware === false
      ? this.embed(query)
      : buildNegationAwareQueryVector(query, text => this.embed(text));
  }

  /** Return the index over all live chunks, building it if needed. */
  private getRetriever(): HierarchicalRetriever {
    this.retriever ??= new HierarchicalRetriever(
      Array.from(this.rootBuckets.values()).flatMap(bucket => bucket.liveChunks(true, false))
    );
    return this.retriever;
  }

  /**
   * Search all memory, routed through the domain/category/trace hierarchy or
   * flat across every chunk. Scores are similarity weighted by feedback and
   * decay. Erased and expired memories are never returned.
   */
  public async searchMemory(query: string | Vector, options: SearchMemoryOptions = {}): Promise<HierarchicalSearchResponse> {
    const queryVector = await this.embedQuery(query, options);
    await this.restoring;

    const retriever = this.getRetriever();
    if (!retriever.accepts(queryVector.length)) {
      throw new Error(`Query vector dimension mismatch: no stored memory has ${queryVector.length} dimensions`);
    }

    const k = options.finalK ?? options.k ?? 10;
    const response = options.mode === 'flat'
      ? retriever.flatSearch(queryVector, k)
      : retriever.search(queryVector, { ...options, finalK: k, episodeK: options.episodeK ?? options.k ?? k });

    const { minScore } = options;
    const results = response.results.filter(({ score }) => minScore === undefined || score >= minScore);
    this.recordAccesses(results);
    return { ...response, results };
  }

  /** Flat search across all buckets. */
  public async flatSearchMemory(query: string | Vector, k: number = 10): Promise<SearchResult[]> {
    const response = await this.searchMemory(query, { mode: 'flat', k });
    return response.results.map(({ chunk, score }) => ({ chunk, score }));
  }

  /** Exact search over the given buckets and everything below them. */
  public async searchBuckets(
    buckets: Bucket[],
    query: string | Vector,
    options: { k?: number; minScore?: number; negationAware?: boolean } = {}
  ): Promise<SearchResult[]> {
    const queryVector = await this.embedQuery(query, options);
    await this.restoring;
    const { minScore } = options;

    const seen = new Set<string>();
    const results = this.rankBuckets(buckets, queryVector, options.k ?? 10)
      .flatMap(({ results }) => results)
      .filter(({ score }) => minScore === undefined || score >= minScore)
      // A bucket may be given together with one it contains.
      .filter(({ chunk }) => !seen.has(chunk.id) && seen.add(chunk.id))
      .sort((a, b) => b.score - a.score)
      .slice(0, options.k ?? 10);
    this.recordAccesses(results);
    return results;
  }

  /** The root buckets whose best match for the query is strongest. */
  public async findRelevantBuckets(query: string | Vector, k: number = 3): Promise<Array<{ bucket: Bucket; score: number }>> {
    const queryVector = await this.embedQuery(query);
    await this.restoring;
    return this.rankBuckets(Array.from(this.rootBuckets.values()), queryVector, 1)
      .map(({ bucket, results }) => ({ bucket, score: results[0].score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
  }

  /** Search each bucket, leaving out empty ones and those of another embedding size. */
  private rankBuckets(buckets: Bucket[], queryVector: Vector, k: number): Array<{ bucket: Bucket; results: SearchResult[] }> {
    const ranked: Array<{ bucket: Bucket; results: SearchResult[] }> = [];
    let mismatch: unknown;
    for (const bucket of buckets) {
      try {
        const results = bucket.search(queryVector, k, true, { recordAccess: false });
        if (results.length > 0) ranked.push({ bucket, results });
      } catch (error) {
        mismatch ??= error;
      }
    }
    if (ranked.length === 0 && mismatch) throw mismatch;
    return ranked;
  }

  /** Accesses are saved with the next change; a pure read never writes. */
  private recordAccesses(results: SearchResult[]): void {
    const now = new Date();
    for (const { chunk } of results) {
      const live = this.liveChunk(chunk.id);
      if (live) recordAccess(live, now);
      recordAccess(chunk, now);
    }
  }

  // --- Chunks --------------------------------------------------------------

  /** Create a chunk from text: embed it, summarize it and fill in metadata defaults. */
  public async createChunk(
    content: string,
    metadata: ChunkMetadataInput,
    summarize: boolean = true
  ): Promise<Chunk> {
    const given = clonePlain(definedProps(metadata));
    assertValidExpiry(given.expiresAt);
    const embedding = await this.embed(content);
    // Callers that want LLM-quality multi-level summaries use
    // InfiniteContext.summarize(), which supplies an LLM client.
    const summaries = summarize ? await this.summarizer.summarize(content, 1) : [];
    const now = new Date().toISOString();

    return {
      id: randomUUID(),
      content,
      embedding,
      metadata: {
        id: randomUUID(),
        timestamp: now,
        ...defaultRetentionFields(),
        ...given,
        domain: given.domain || 'default',
        source: given.source || 'user',
        tags: given.tags ?? [],
      },
      summaries,
      memory: {
        weight: DEFAULT_MEMORY_WEIGHT,
        lastAccessedAt: now,
        accessCount: 0,
        decayRate: DEFAULT_DECAY_RATE,
      }
    };
  }

  /**
   * Store a chunk and add it to a bucket, as one step: if storing fails the
   * bucket is unchanged. A chunk with the same id is replaced wherever it is,
   * unless it was erased or that would lose content on legal hold.
   *
   * @returns A copy of the chunk as stored
   */
  public async addAndStoreChunk(bucket: Bucket, chunk: Chunk, preferredTier?: StorageTier): Promise<Chunk> {
    this.requireOpen();
    if (this.buckets.get(bucket.getId()) !== bucket) {
      throw new Error(`Bucket ${bucket.getId()} does not belong to this memory store`);
    }
    const prepared = bucket.prepareChunk(chunk);

    // What this call added, to take out again if it cannot be recorded.
    const added = await this.withKnownChunk(chunk.id, async () => {
      const previous = this.records.get(chunk.id);
      const isNew = !previous && !this.owners.has(chunk.id);
      const location = await this.writeChunk(prepared, preferredTier);
      if (this.buckets.get(bucket.getId()) !== bucket) {
        if (isNew) {
          this.records.delete(chunk.id);
          this.queueBlobRemoval(location);
        } else if (previous && !this.owners.has(chunk.id) && !sameLocation(previous.location, location)) {
          // It is not loaded, but its stored copy is still there.
          this.records.set(chunk.id, previous);
          this.cancelBlobRemoval(previous.location);
          this.queueBlobRemoval(location);
        } else {
          // It stays where it was, and so does its content.
          this.placeUnloaded(prepared);
          this.staleBlobs.add(chunk.id);
        }
        this.changed();
        throw new Error(`Bucket ${bucket.getId()} was removed while the chunk was being stored`);
      }
      this.placeStored(bucket, prepared);
      this.staleBlobs.delete(chunk.id);
      return isNew ? this.records.get(chunk.id) : undefined;
    });

    try {
      await this.save();
    } catch (error) {
      if (added && this.records.get(chunk.id) === added) {
        this.queueBlobRemoval(added.location);
        this.records.delete(chunk.id);
        this.whilePlacing(() => bucket.detachChunk(chunk.id, false));
        this.changed();
      }
      throw error;
    }
    return cloneChunk(prepared);
  }

  /**
   * Store a chunk's content with a storage provider, preferring the given tier.
   * Storing a chunk again updates its stored copy. The chunk's `metadata.hash`
   * is set. This does not add it to a bucket: see {@link addAndStoreChunk}.
   *
   * @returns The location where the chunk was stored
   */
  public async storeChunk(given: Chunk, preferredTier?: StorageTier): Promise<ChunkLocation> {
    this.requireOpen();
    const chunk = withoutErasedContent(given);
    const location = await this.withKnownChunk(chunk.id, async () => {
      // Throws if the bucket cannot hold it.
      (this.owners.get(chunk.id) ?? this.buckets.get(this.records.get(chunk.id)?.bucketId ?? ''))?.prepareChunk(chunk);
      const stored = await this.writeChunk(chunk, preferredTier);

      // Memory and storage must not disagree about a chunk that was edited.
      const live = this.liveChunk(chunk.id);
      if (live && integrityVerifier.calculateChunkHash(live) !== chunk.metadata.hash) {
        this.whilePlacing(() => this.owners.get(chunk.id)!.updateChunk({ ...chunk, memory: live.memory }, false));
        this.staleBlobs.delete(chunk.id);
      }
      this.placeUnloaded(chunk);
      // The bucket may have been renamed since this copy was taken, because of an erasure.
      const bucketName = this.owners.get(chunk.id)?.getName();
      if (bucketName !== undefined && chunk.metadata.bucketName !== bucketName) {
        this.staleBlobs.add(chunk.id);
        this.changed();
      }
      return stored;
    });
    await this.save();
    return { ...location };
  }

  /** Put a chunk that was just stored in the bucket it belongs to, if it was not loaded there. */
  private placeUnloaded(chunk: Chunk): void {
    if (this.owners.has(chunk.id)) return;
    this.placeStored(this.buckets.get(this.records.get(chunk.id)?.bucketId ?? ''), cloneChunk(chunk));
  }

  /** Run a task on one chunk's storage, unless the chunk is removed while waiting for its turn. */
  private withKnownChunk<T>(chunkId: string, task: () => Promise<T>): Promise<T> {
    const isKnown = () => this.records.has(chunkId) || this.owners.has(chunkId);
    const wasKnown = isKnown();
    return this.withChunkLock(chunkId, () => {
      if (wasKnown && !isKnown()) throw new Error(`Chunk ${chunkId} was removed before it was stored`);
      return task();
    });
  }

  private async writeChunk(chunk: Chunk, preferredTier?: StorageTier): Promise<ChunkLocation> {
    const existing = this.records.get(chunk.id);
    const owner = this.owners.get(chunk.id);
    if (existing) {
      // Another process may own this store by now, and with it the stored copy.
      await this.manifest.assertCurrent();
    }
    if (existing && !owner && isOnHold(existing)) await this.assertHoldsContent(chunk, existing);
    else this.assertMayStore(chunk);

    chunk.metadata.hash = integrityVerifier.calculateChunkHash(chunk);
    const live = owner?.liveChunk(chunk.id);
    if (live && integrityVerifier.calculateChunkHash(live) === chunk.metadata.hash) {
      live.metadata.hash = chunk.metadata.hash;
    }

    const location = await this.writeBlob(chunk, existing?.location, preferredTier).catch(error => {
      if (live && existing) {
        // A failed update may have arrived all the same: write back what is in memory.
        this.staleBlobs.add(chunk.id);
        this.changed();
      }
      throw error;
    });
    if (owner ? !this.owners.has(chunk.id) : existing && !this.records.has(chunk.id)) {
      this.queueBlobRemoval(location);
      this.changed();
      throw new Error(`Chunk ${chunk.id} was removed while it was being stored`);
    }
    // The chunk may have been erased while its content was on its way to storage.
    const current = this.liveChunk(chunk.id);
    const erasure = this.pendingErasures.get(chunk.id);
    const tombstone = erasure?.kind === 'overwrite' ? erasure.tombstone : current && isTombstone(current) ? current : undefined;
    const wasErased = tombstone && !isTombstone(chunk);
    this.records.set(chunk.id, {
      location,
      bucketId: this.owners.get(chunk.id)?.getId() ?? this.records.get(chunk.id)?.bucketId,
      metadata: scopingMetadata((wasErased ? tombstone : chunk).metadata),
      memory: chunk.memory && { ...chunk.memory },
    });
    if (existing && !sameLocation(existing.location, location)) this.queueBlobRemoval(existing.location);
    this.manifest.markChanged();
    // A marker took the place of a chunk that is not loaded.
    const bucket = this.buckets.get(existing?.bucketId ?? '');
    if (bucket && !owner && isTombstone(chunk) && !isErasedRecord(existing!)) {
      this.neutralizeDerivedNames(new Map([[bucket, [undefined]]]));
    }
    if (wasErased) {
      this.queueOverwrite(tombstone);
      this.changed();
      throw new Error(`Chunk ${chunk.id} has been erased and cannot be stored again`);
    }
    return location;
  }

  /** Throws unless a chunk on legal hold that is not loaded has exactly this content. */
  private async assertHoldsContent(chunk: Chunk, record: ChunkRecord): Promise<void> {
    const stored = await this.readBlob(chunk.id, record.location).catch(() => unloadedChunk(chunk.id, record));
    assertReplaceable(stored, chunk);
  }

  private async writeBlob(chunk: Chunk, existing?: ChunkLocation, preferredTier?: StorageTier): Promise<ChunkLocation> {
    if (existing) {
      const provider = this.storageProviders.get(existing.providerId);
      const staysPut = preferredTier === undefined || provider?.getTier() === preferredTier;
      if (provider && staysPut && await provider.isConnected()) {
        return this.replaceBlob(existing, chunk);
      }
    }

    const tier = preferredTier ?? StorageTier.LOCAL;
    const distance = (provider: StorageProvider) => (provider.getTier() === tier ? -1 : provider.getTier());
    const providers = Array.from(this.storageProviders.values()).sort((a, b) => distance(a) - distance(b));
    if (providers.length === 0) {
      throw new Error('No storage providers available');
    }

    const data = serializeChunk(chunk);
    const failures: string[] = [];
    let cause: unknown;
    for (const provider of providers) {
      try {
        if (!(await provider.isConnected())) {
          failures.push(`${provider.getName()} is not connected`);
          continue;
        }
        if ((await provider.getQuota()).available < data.length) {
          failures.push(`${provider.getName()} is full`);
          continue;
        }
        return await provider.store(data, blobMetadata(chunk));
      } catch (error) {
        cause = error;
        failures.push(`${provider.getName()} failed: ${messageOf(error)}`);
      }
    }
    throw new Error(`Failed to store chunk in any provider: ${failures.join('; ')}`, { cause });
  }

  /**
   * Read a chunk back from storage, verifying its integrity. Deleted and expired
   * chunks are refused; a redacted chunk is returned as its tombstone.
   */
  public async retrieveChunk(chunkId: string): Promise<Chunk> {
    await this.restoring;
    const refuseUnlessRetrievable = (chunk: Chunk) => {
      if (!isRetrievable(chunk)) {
        throw new Error(`Chunk ${chunkId} is not retrievable (deleted or expired)`);
      }
    };

    const live = this.liveChunk(chunkId);
    if (live) refuseUnlessRetrievable(live);
    const pending = this.pendingErasures.get(chunkId);
    if (pending?.kind === 'overwrite') {
      refuseUnlessRetrievable(pending.tombstone);
      return cloneChunk(pending.tombstone);
    }

    const record = this.records.get(chunkId);
    if (!record) {
      throw new Error(`Chunk location not found for ID: ${chunkId}`);
    }
    // The fault that kept a chunk from loading may be over: try again.
    if (record.unhealthyReason && !live) {
      await this.restoreRecord(chunkId, record);
      if (record.unhealthyReason) {
        throw new Error(`Chunk ${chunkId} is unhealthy: ${record.unhealthyReason}`);
      }
    }

    const chunk = await this.readBlob(chunkId, record.location);
    refuseUnlessRetrievable(chunk);
    return chunk;
  }

  /** Read, parse and verify a stored chunk. */
  private async readBlob(chunkId: string, location: ChunkLocation): Promise<Chunk> {
    const provider = await this.connectedProvider(location.providerId);
    const data = await provider.retrieve(location);

    let chunk: Chunk;
    try {
      chunk = JSON.parse(data.toString('utf-8')) as Chunk;
    } catch {
      throw new Error(`Failed to deserialize chunk ${chunkId}`);
    }
    if (chunk?.id !== chunkId || typeof chunk.content !== 'string' || !Array.isArray(chunk.embedding) || !chunk.metadata) {
      throw new Error(`Stored data is not chunk ${chunkId}`);
    }
    chunk.summaries ??= [];
    const storedHash = chunk.metadata.hash;
    if (typeof storedHash === 'string' && !integrityVerifier.matchesHash(chunk, storedHash)) {
      throw new Error(`Stored chunk integrity check failed for ID: ${chunkId}`);
    }
    return chunk;
  }

  /** Stored chunks whose content cannot currently be read, and why. */
  public getUnhealthyChunks(): Array<{ id: string; bucketId?: string; location: ChunkLocation; reason: string }> {
    return Array.from(this.records)
      .filter(([, record]) => record.unhealthyReason !== undefined)
      .map(([id, record]) => ({
        id, bucketId: record.bucketId, location: { ...record.location }, reason: record.unhealthyReason!,
      }));
  }

  /**
   * Record user feedback for a chunk. Rebutted memories are marked stale and
   * down-weighted, not deleted, so they can be audited or revived by approval.
   *
   * @returns The updated chunk, or undefined if no live chunk has this id
   */
  public recordMemoryFeedback(chunkId: string, feedback: MemoryFeedback): Chunk | undefined {
    this.requireUsable();
    return this.owners.get(chunkId)?.recordMemoryFeedback(chunkId, feedback, false);
  }

  // --- Governance ----------------------------------------------------------

  /** Whether a bucket, or one it is nested in, satisfies the query's bucket filters. */
  private inBucketScope(bucket: Bucket, query: MemoryQuery): boolean {
    if (!hasBucketFilter(query)) return true;
    const lineage = this.lineage(bucket);
    return (query.bucket === undefined || lineage.some(entry => entry.getName() === query.bucket))
      && (query.bucketName === undefined || lineage.some(entry => entry.getName() === query.bucketName))
      && (query.bucketId === undefined || lineage.some(entry => entry.getId() === query.bucketId));
  }

  /** Loaded chunks matching a query. A bucket filter also covers its sub-buckets. */
  private matchingChunks(query: MemoryQuery): Array<{ bucket: Bucket; chunk: Chunk }> {
    const facets = withoutBucketFilters(query);
    return Array.from(this.buckets.values())
      .filter(bucket => this.inBucketScope(bucket, query))
      .flatMap(bucket => bucket.liveChunks(false)
        .filter(chunk => memoryMatchesQuery(chunk, facets))
        .map(chunk => ({ bucket, chunk })));
  }

  /** Stored chunks that are not loaded (offline or damaged) but match, or may match, by their scoping metadata. */
  private matchingUnloadedChunks(query: MemoryQuery): Chunk[] {
    const facets = withoutBucketFilters(query);
    const anyBucket = !hasBucketFilter(query);
    return this.unloadedRecords().flatMap(([id, record]) => {
      const bucket = this.buckets.get(record.bucketId ?? '');
      const chunk = unloadedChunk(id, record);
      const matches = bucket
        // Stores from older versions lack the metadata: then only the bucket is known.
        ? this.inBucketScope(bucket, query) && (!record.metadata || memoryMatchesQuery(chunk, facets))
        : (anyBucket && !record.metadata) || memoryMatchesQuery(chunk, query);
      return matches ? [chunk] : [];
    });
  }

  /** List chunks and profile memories matching the filters. */
  public listMemories(query: MemoryQuery = {}): MemorySet {
    return {
      chunks: this.matchingChunks(query).map(({ chunk }) => cloneChunk(chunk)),
      profileMemories: Array.from(this.profiles.facts.values())
        .filter(memory => memoryMatchesQuery(memory, query))
        .map(clonePlain),
      userProfiles: Array.from(this.profiles.profiles.values())
        .filter(profile => userProfileMatchesQuery(profile, query))
        .map(clonePlain),
    };
  }

  /**
   * Erase the content of matching memories, expired ones included, keeping
   * markers for audit. `{}` matches everything; a filter that is present but
   * empty is rejected. Await {@link flush} to know the erasure is on disk.
   */
  public redactMemories(query: MemoryQuery, reason?: string, options: MemoryMutationOptions = {}): MemoryMutationResult {
    return this.eraseMemories('redact', query, reason, options);
  }

  /**
   * Like {@link redactMemories}, and mark the memories deleted: they no longer
   * appear unless `includeDeleted` is set.
   */
  public deleteMemories(query: MemoryQuery, reason?: string, options: MemoryMutationOptions = {}): MemoryMutationResult {
    return this.eraseMemories('delete', query, reason, options);
  }

  /** Delete the content of every memory whose expiry date has passed. */
  public purgeExpired(reason: string = 'expired'): MemoryMutationResult {
    return this.eraseMemories('delete', {}, reason, {}, record => isExpired(record));
  }

  private eraseMemories(
    operation: 'redact' | 'delete',
    query: MemoryQuery,
    reason: string | undefined,
    options: MemoryMutationOptions,
    only?: (record: Chunk | ProfileMemory | UserProfileMemory) => boolean
  ): MemoryMutationResult {
    this.requireUsable();
    assertExplicitQuery(query);
    const { includeDeleted: _deleted, includeExpired: _expired, ...conditions } = withoutBucketFilters(query);
    const unconditional = Object.keys(definedProps(conditions)).length === 0;
    const deleting = operation === 'delete';
    const scope: MemoryQuery = { ...query, includeExpired: true, ...(deleting ? { includeDeleted: true } : {}) };
    const affected: ReceiptAffectedRecord[] = [];
    let matched = 0;
    let held = 0;

    /** Count a match and decide whether it still has to be erased. */
    const shouldErase = (record: Chunk | ProfileMemory | UserProfileMemory): boolean => {
      matched++;
      const done = deleting ? statusOf(record) === DeletionStatus.DELETED : isTombstone(record);
      if (done) return false;
      const onHold = !('preferences' in record) && isOnLegalHold(record) && !isTombstone(record);
      if (onHold && !options.overrideLegalHold) {
        held++;
        return false;
      }
      return true;
    };
    const attest = (id: string, type: ReceiptAffectedRecord['type'], before: string, after: string) => {
      affected.push({ id, type, beforeHash: this.ledger.fingerprint(before), afterHash: hashContent(after) });
    };
    const eraseChunk = (chunk: Chunk) => (deleting ? deleteChunkMarker(chunk, reason) : redactChunk(chunk, reason));

    const touched = new Map<Bucket, LostLabels>();
    const touch = (bucket: Bucket, metadata: Metadata | undefined) => {
      const lost = touched.get(bucket);
      if (lost) lost.push(metadata);
      else touched.set(bucket, [metadata]);
    };
    for (const { bucket, chunk } of this.matchingChunks(scope)) {
      if ((only && !only(chunk)) || !shouldErase(chunk)) continue;
      const erased = eraseChunk(chunk);
      attest(chunk.id, 'chunk', chunk.content, erased.content);
      touch(bucket, chunk.metadata);
      bucket.replaceChunk(erased, false);
    }

    for (const chunk of this.matchingUnloadedChunks(scope)) {
      if (only && !only(chunk)) continue;
      if (!this.records.get(chunk.id)!.metadata && !(options.overrideLegalHold && unconditional)) {
        // From an older version: whether it matches or is on legal hold is not known yet.
        matched++;
        held++;
        continue;
      }
      if (!shouldErase(chunk)) continue;
      const erased = eraseChunk(chunk);
      // The content cannot be read, so there is nothing to fingerprint.
      affected.push({ id: chunk.id, type: 'chunk', beforeHash: 'unavailable', afterHash: hashContent(erased.content) });
      const record = this.records.get(chunk.id)!;
      record.metadata = erased.metadata;
      this.queueOverwrite(erased);
      const bucket = this.buckets.get(record.bucketId ?? '');
      if (bucket) touch(bucket, undefined);
    }

    for (const fact of Array.from(this.profiles.facts.values())) {
      if (!memoryMatchesQuery(fact, scope) || (only && !only(fact)) || !shouldErase(fact)) continue;
      const erased = deleting ? deleteProfileMemoryMarker(fact, reason) : redactProfileMemory(fact, reason);
      attest(fact.id, 'profile-memory', contentOf(fact.value), contentOf(erased.value));
      this.profiles.facts.set(fact.id, erased);
    }

    for (const profile of Array.from(this.profiles.profiles.values())) {
      if (!userProfileMatchesQuery(profile, scope) || (only && !only(profile)) || !shouldErase(profile)) continue;
      const erased = deleting ? deleteUserProfileMarker(profile, reason) : redactUserProfile(profile, reason);
      attest(profile.id, 'user-profile', contentOf(profileContent(profile)), contentOf(profileContent(erased)));
      this.profiles.profiles.set(profile.id, erased);
    }

    if (affected.length > 0) {
      this.neutralizeDerivedNames(touched);
      this.ledger.append({
        operation,
        reason,
        matched,
        changed: affected.length,
        ...(held > 0 ? { held } : {}),
        ...(options.overrideLegalHold ? { legalHoldOverridden: true as const } : {}),
        affected,
      });
      this.changed();
    }
    return { matched, changed: affected.length, ...(held > 0 ? { held } : {}) };
  }

  /**
   * Buckets can be named after words of a prompt. Such a name must not outlive
   * the text it came from: rename the bucket when nothing live is left in it, or
   * when the memory it was named after is gone although others were filed there.
   *
   * @param touched - Buckets that lost content, with the metadata of what they lost
   */
  private neutralizeDerivedNames(touched: Map<Bucket, LostLabels>): void {
    const affected = new Map<Bucket, LostLabels>();
    for (const [start, lost] of touched) {
      for (const bucket of this.lineage(start)) {
        // Older versions did not note that a trace was named after a prompt.
        const isTraceName = () => bucket === start
          && lost.some(metadata => metadata?.bucketId === bucket.getId() && isInferredTraceName(metadata, bucket.getName()));
        if (!bucket.hasDerivedName() && !isTraceName()) continue;
        const all = affected.get(bucket) ?? [];
        for (const metadata of lost) all.push(metadata);
        affected.set(bucket, all);
      }
    }
    if (affected.size === 0) return;

    const withUnloaded = new Set<Bucket>();
    for (const [, record] of this.unloadedRecords()) {
      const bucket = this.buckets.get(record.bucketId ?? '');
      if (bucket && !isErasedRecord(record)) this.lineage(bucket).forEach(entry => withUnloaded.add(entry));
    }
    for (const [bucket, lost] of affected) {
      const name = bucket.getName();
      const live = bucket.liveChunks().filter(chunk => !isTombstone(chunk));
      if (live.some(({ metadata }) => isInferredName(metadata, name))) continue;
      const isEmpty = live.length === 0 && !withUnloaded.has(bucket);
      if (isEmpty || lost.some(metadata => !metadata || isInferredName(metadata, name))) this.neutralizeName(bucket);
    }
  }

  /** Buckets named after a prompt that never got stored, e.g. because of a crash, must not keep its words. */
  private neutralizeUnusedNames(): boolean {
    const used = new Set<Bucket>();
    for (const [id, { bucketId }] of this.records) {
      const bucket = this.owners.get(id) ?? this.buckets.get(bucketId ?? '');
      if (bucket) this.lineage(bucket).forEach(entry => used.add(entry));
    }
    for (const bucket of this.owners.values()) this.lineage(bucket).forEach(entry => used.add(entry));
    const unused = Array.from(this.buckets.values()).filter(bucket => bucket.hasDerivedName() && !used.has(bucket));
    unused.forEach(bucket => this.neutralizeName(bucket));
    return unused.length > 0;
  }

  private neutralizeName(bucket: Bucket): void {
    const name = `erased-${bucket.getId().slice(0, 8)}`;
    bucket.rename(name);
    for (const [id, record] of this.unloadedRecords()) {
      if (record.bucketId !== bucket.getId() || !record.metadata) continue;
      record.metadata = { ...record.metadata, bucket: name, bucketName: name };
      // The stored copy of a live chunk follows once it is loaded.
      if (isErasedRecord(record)) this.queueOverwrite(redactChunk(unloadedChunk(id, record)));
    }
  }

  /** A bucket and those it is nested in, innermost first. */
  private lineage(bucket: Bucket): Bucket[] {
    const lineage: Bucket[] = [];
    for (let next: Bucket | undefined = bucket; next; next = this.buckets.get(next.getParentId() ?? '')) {
      lineage.push(next);
    }
    return lineage;
  }

  /**
   * Export matching memories; the content of erased ones is never included. A
   * governance receipt attests what was disclosed.
   */
  public exportMemories(query: MemoryQuery = {}): MemorySet {
    this.requireUsable();
    assertExplicitQuery(query);
    const includeDeleted = !!query.includeDeleted;
    const memories = this.listMemories(query);
    const present = <T>(value: T | null): value is T => value !== null;
    const result: MemorySet = {
      chunks: memories.chunks.map(chunk => sanitizeChunkForExport(chunk, includeDeleted)).filter(present),
      profileMemories: memories.profileMemories
        .map(memory => sanitizeProfileMemoryForExport(memory, includeDeleted)).filter(present),
      userProfiles: memories.userProfiles
        .map(profile => sanitizeUserProfileForExport(profile, includeDeleted)).filter(present),
    };

    const affected: ReceiptAffectedRecord[] = [
      ...result.chunks.map(({ id, content }) => ({ id, type: 'chunk' as const, beforeHash: hashContent(content) })),
      ...result.profileMemories.map(({ id, value }) =>
        ({ id, type: 'profile-memory' as const, beforeHash: hashContent(contentOf(value)) })),
      ...result.userProfiles.map(profile =>
        ({ id: profile.id, type: 'user-profile' as const, beforeHash: hashContent(contentOf(profileContent(profile))) })),
    ];
    this.ledger.append({ operation: 'export', matched: affected.length, changed: affected.length, affected });
    this.changed();
    return result;
  }

  /** The append-only chain of signed governance receipts, as a copy. */
  public getGovernanceReceipts(): GovernanceReceipt[] {
    return this.ledger.list();
  }

  /** The active signing identity's public key material (JWK + kid). */
  public getSigningPublicJwk(): (JsonWebKey & { kid: string }) | undefined {
    return this.ledger.publicJwk();
  }

  /**
   * Full JWK set (active + retired keys) for offline verification of receipts
   * signed before/after any key rotation. Suitable for publishing as JWKS.
   */
  public getSigningJwks(): Array<JsonWebKey & { kid: string }> {
    return this.ledger.publicJwks();
  }

  /** Verify a single receipt against whichever keyring key signed it (by kid). */
  public verifyGovernanceReceipt(receipt: GovernanceReceipt): boolean {
    return this.ledger.verify(receipt);
  }

  /**
   * Verify the full receipt chain (signatures + prev links). Returns the index
   * of the first broken receipt, or -1 when the chain is intact.
   */
  public verifyGovernanceReceiptChain(): number {
    return this.ledger.verifyChain();
  }

  /** Whether a receipt records the erasure of exactly this content. */
  public matchesErasedContent(receipt: GovernanceReceipt, recordId: string, content: string): boolean {
    return this.ledger.matchesFingerprint(receipt, recordId, content);
  }

  /**
   * Rotate the signing key: generate a fresh Ed25519 identity, make it active,
   * and retain the previous keys so older receipts remain verifiable.
   *
   * @returns The new active key id
   */
  public async rotateSigningKey(): Promise<string> {
    this.requireOpen();
    return this.ledger.rotate();
  }

  // --- Monitoring ----------------------------------------------------------

  /**
   * Add a memory alert handler. Without any handler, alerts are logged with
   * `console.warn`.
   */
  public addAlertHandler(handler: (alert: MemoryAlert) => void): void {
    this.alertHandlers.push(handler);
  }

  /** Remove a memory alert handler. Returns false if it was not registered. */
  public removeAlertHandler(handler: (alert: MemoryAlert) => void): boolean {
    const index = this.alertHandlers.indexOf(handler);
    if (index < 0) return false;
    this.alertHandlers.splice(index, 1);
    return true;
  }

  /** Get current memory alerts. */
  public getMemoryAlerts(includeAcknowledged: boolean = false): MemoryAlert[] {
    return this.memoryMonitor.getAlerts(includeAcknowledged);
  }

  /** Acknowledge a memory alert. Returns false if it does not exist. */
  public acknowledgeMemoryAlert(alertId: string): boolean {
    return this.memoryMonitor.acknowledgeAlert(alertId);
  }

  /** Get memory usage statistics. */
  public async getMemoryStats(): ReturnType<MemoryMonitor['getMemoryStats']> {
    return this.memoryMonitor.getMemoryStats();
  }

  /** Check thresholds now and return the unacknowledged alerts. */
  public async checkMemory(): Promise<MemoryAlert[]> {
    await this.memoryMonitor.checkNow();
    return this.memoryMonitor.getAlerts();
  }

  /** Change monitoring settings, used by periodic checks and {@link checkMemory} alike. Throws if one is invalid. */
  public configureMemoryMonitoring(config: Partial<Omit<MemoryMonitorConfig, 'alertCallback'>>): void {
    this.memoryMonitor.configure(config);
  }

  /** Start checking memory usage periodically. */
  public startMemoryMonitoring(config?: Partial<Omit<MemoryMonitorConfig, 'alertCallback'>>): void {
    if (config) this.configureMemoryMonitoring(config);
    this.memoryMonitor.startMonitoring();
  }

  /** Stop checking memory usage. */
  public stopMemoryMonitoring(): void {
    this.memoryMonitor.stopMonitoring();
  }

  private handleMemoryAlert(alert: MemoryAlert): void {
    if (this.alertHandlers.length === 0) {
      console.warn(`Memory Alert [${alert.severity}]: ${alert.message}`);
    }
    const report = (error: unknown) => console.error('Error in memory alert handler:', messageOf(error));
    for (const handler of this.alertHandlers) {
      try {
        // A handler may be async; its rejection must not go unhandled.
        const result: unknown = handler(alert);
        if (types.isPromise(result)) result.catch(report);
      } catch (error) {
        report(error);
      }
    }
  }

  // --- Manifest ------------------------------------------------------------

  private createManifest(): MemoryManifest {
    const chunkIds = new Map<string, string[]>();
    const chunks = Array.from(this.records, ([id, record]): ManifestChunk => {
      const live = this.liveChunk(id);
      const bucketId = this.owners.get(id)?.getId() ?? record.bucketId;
      if (bucketId) {
        const ids = chunkIds.get(bucketId);
        if (ids) ids.push(id);
        else chunkIds.set(bucketId, [id]);
      }
      return {
        id,
        bucketId,
        location: record.location,
        healthy: record.unhealthyReason === undefined,
        unhealthyReason: record.unhealthyReason,
        metadata: live ? scopingMetadata(live.metadata) : record.metadata,
        memory: live?.memory ?? record.memory,
      };
    });

    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      providers: [
        ...Array.from(this.storageProviders.values(), provider => this.serializeProvider(provider)),
        ...Array.from(this.absentProviders.values()).filter(({ id }) => !this.storageProviders.has(id)),
      ],
      buckets: Array.from(this.rootBuckets.values(), bucket => serializeBucket(bucket, chunkIds)),
      chunks,
      profileMemories: Array.from(this.profiles.facts.values()),
      userProfiles: Array.from(this.profiles.profiles.values(), profile => ({ profile })),
      profilePrivacy: this.profiles.getPrivacy(),
      governanceReceipts: this.ledger.raw() as GovernanceReceipt[],
      pendingErasures: Array.from(this.pendingErasures.values()),
    };
  }

  private serializeProvider(provider: StorageProvider): ManifestProvider {
    const base = { id: provider.getId(), name: provider.getName(), tier: provider.getTier() };
    if (!(provider instanceof LocalStorageProvider)) {
      return { ...base, type: 'external' };
    }
    const absolute = path.resolve(provider.getBasePath());
    const storePath = path.resolve(this.basePath);
    return {
      ...base,
      type: 'local',
      basePath: isInside(storePath, absolute) ? path.relative(storePath, absolute) : absolute,
      maxSizeBytes: provider.getMaxSizeBytes(),
    };
  }

  private async restoreManifest(manifest: MemoryManifest): Promise<void> {
    this.ledger.restore(manifest.governanceReceipts ?? []);
    this.profiles.restore(
      manifest.profileMemories ?? [],
      (manifest.userProfiles ?? []).map(({ profile }) => profile).filter(Boolean),
      manifest.profilePrivacy
    );
    for (const entry of manifest.pendingErasures ?? []) {
      if (entry.kind === 'overwrite') this.queueOverwrite(entry.tombstone);
      else this.queueBlobRemoval(entry.location);
    }
    // Older versions kept a second copy of each profile with a provider. Nothing
    // reads it, and erasing the profile did not reach it.
    for (const { location } of manifest.userProfiles ?? []) {
      if (location) this.queueBlobRemoval(location);
    }

    const bucketIds = new Map<string, string>();
    const restoreBucket = (entry: ManifestBucket): Bucket => {
      entry.chunkIds?.forEach(id => bucketIds.set(id, entry.config.id));
      const bucket = new Bucket(entry.config, undefined, this.onBucketChange);
      entry.subBuckets?.forEach(child => bucket.addExistingSubBucket(restoreBucket(child)));
      return bucket;
    };
    for (const entry of manifest.buckets ?? []) {
      const bucket = restoreBucket(entry);
      this.rootBuckets.set(bucket.getId(), bucket);
      this.buckets.set(bucket.getId(), bucket);
    }

    for (const { id, bucketId, location, healthy, metadata, memory } of manifest.chunks ?? []) {
      const known = bucketId ?? bucketIds.get(id);
      const bucketUnknown = !known && !healthy && !metadata;
      this.records.set(id, { location, bucketId: known, metadata, memory, ...(bucketUnknown ? { bucketUnknown } : {}) });
    }
    await this.dropErasedCopies();
    await this.restoreRecords(Array.from(this.records));
  }

  /** Chunks added before the store was opened must not replace what it has erased or holds. */
  private async dropErasedCopies(): Promise<void> {
    for (const [id, record] of this.records) {
      const early = this.liveChunk(id);
      if (!early) continue;
      const pending = this.pendingErasures.get(id);
      let stored = pending?.kind === 'overwrite' ? pending.tombstone : unloadedChunk(id, record);
      if (!isTombstone(stored) && (!record.metadata || isOnHold(record))) {
        stored = await this.readBlob(id, record.location).catch(() => stored);
      }
      try {
        assertReplaceable(stored, early);
      } catch (error) {
        console.warn(`${messageOf(error)}: the copy added before the store was opened is dropped`);
        this.owners.get(id)?.detachChunk(id, false);
        this.staleBlobs.delete(id);
      }
    }
  }

  private async restoreFromProvider(providerId: string): Promise<void> {
    await this.restoreRecords(Array.from(this.records).filter(([, { location }]) => location.providerId === providerId));
    this.changed();
  }

  /** Load the chunks that belong to a bucket, in order, reading several at a time. */
  private async restoreRecords(records: Array<[string, ChunkRecord]>): Promise<void> {
    for (let start = 0; start < records.length; start += RESTORE_CONCURRENCY) {
      const loads = records
        .slice(start, start + RESTORE_CONCURRENCY)
        .map(([id, record]) => ({ id, record, chunk: this.loadRecord(id, record) }));
      for (const { id, record, chunk } of loads) {
        this.placeRestored(id, record, await chunk);
      }
    }
  }

  private async restoreRecord(id: string, record: ChunkRecord): Promise<void> {
    this.placeRestored(id, record, await this.loadRecord(id, record));
  }

  /** Read a record's chunk if it belongs in a bucket; note the reason if that fails. */
  private async loadRecord(id: string, record: ChunkRecord): Promise<Chunk | undefined> {
    if (this.pendingErasures.has(id)) return undefined;
    try {
      if (!this.buckets.has(record.bucketId ?? '')) {
        await this.connectedProvider(record.location.providerId);
        // Governance needs the metadata, which older versions did not record.
        const chunk = record.metadata ? undefined : await this.readBlob(id, record.location);
        delete record.unhealthyReason;
        if (!chunk) return undefined;
        record.metadata = scopingMetadata(chunk.metadata);
        if (!record.bucketUnknown || !this.buckets.has(chunk.metadata.bucketId ?? '')) return undefined;
        record.bucketId = chunk.metadata.bucketId;
        return chunk;
      }
      const chunk = await this.readBlob(id, record.location);
      delete record.unhealthyReason;
      return chunk;
    } catch (error) {
      record.unhealthyReason = messageOf(error);
      return undefined;
    }
  }

  private placeRestored(id: string, record: ChunkRecord, loaded: Chunk | undefined): void {
    if (this.records.get(id) !== record || this.liveChunk(id)) return;
    const pending = this.pendingErasures.get(id);
    let chunk = pending?.kind === 'overwrite' ? cloneChunk(pending.tombstone) : loaded;
    const bucket = this.buckets.get(record.bucketId ?? '');
    if (!chunk || !bucket) return;

    try {
      if (isTombstone(chunk) && hasResidualContent(chunk)) {
        // Written by an older version that left content in the metadata.
        chunk = redactChunk(chunk);
        this.queueOverwrite(chunk);
      }
      if (record.memory && !isTombstone(chunk)) chunk.memory = record.memory;
      // The bucket may have been renamed while the chunk was out of reach.
      const { bucketName } = chunk.metadata;
      if (!isTombstone(chunk) && bucketName && bucketName !== bucket.getName()) this.staleBlobs.add(id);
      this.placeStored(bucket, chunk);
      const live = bucket.liveChunk(id)!;
      live.metadata.hash = integrityVerifier.calculateChunkHash(live);
    } catch (error) {
      record.unhealthyReason = messageOf(error);
    }
  }
}

function serializeBucket(bucket: Bucket, chunkIds: Map<string, string[]>): ManifestBucket {
  return {
    config: bucket.getConfig(),
    chunkIds: chunkIds.get(bucket.getId()) ?? [],
    subBuckets: Array.from(bucket.getSubBuckets().values(), child => serializeBucket(child, chunkIds)),
  };
}

function withoutBucketFilters(query: MemoryQuery): MemoryQuery {
  const { bucket: _bucket, bucketId: _bucketId, bucketName: _bucketName, ...facets } = query;
  return facets;
}

/** Delete a blob, treating "was not there" as done and anything else as failure. */
async function deleteBlob(provider: StorageProvider, location: ChunkLocation): Promise<void> {
  if (!(await provider.delete(location)) && await provider.exists(location)) {
    throw new Error(`Storage provider ${provider.getId()} did not delete the content`);
  }
}

function serializeChunk(chunk: Chunk): Buffer {
  return Buffer.from(JSON.stringify(chunk));
}

/** What a provider may keep beside the content: identifiers only, never text. */
function blobMetadata(chunk: Chunk): Record<string, unknown> {
  return { id: chunk.id, hash: chunk.metadata.hash };
}

function sameLocation(a: ChunkLocation, b: ChunkLocation): boolean {
  return a.providerId === b.providerId && a.key === b.key;
}

/** A stable string for any stored value, to hash or fingerprint. */
function contentOf(value: unknown): string {
  return typeof value === 'string' ? value : canonicalize(value);
}

/** The providers of stored chunks and of copies still to be removed. */
function providersInUse(
  chunks: Iterable<{ location: ChunkLocation }> = [],
  erasures: Iterable<PendingErasure> = []
): Set<string> {
  const locations = Array.from(chunks, ({ location }) => location);
  for (const entry of erasures) {
    if (entry.kind === 'remove') locations.push(entry.location);
  }
  return new Set(locations.map(({ providerId }) => providerId));
}

/** A stand-in for a chunk of which only the record is at hand. */
function hasBucketFilter({ bucket, bucketName, bucketId }: MemoryQuery): boolean {
  return bucket !== undefined || bucketName !== undefined || bucketId !== undefined;
}

function removalKey({ providerId, key }: ChunkLocation): string {
  return `${providerId}/${key}`;
}

function unloadedChunk(id: string, { metadata }: ChunkRecord): Chunk {
  return { id, content: '', embedding: [], summaries: [], metadata: clonePlain(metadata ?? { tags: [] } as unknown as Metadata) };
}

function isOnHold({ metadata }: ChunkRecord): boolean {
  return metadata !== undefined && isOnLegalHold({ metadata } as Chunk) && !isTombstone({ metadata } as Chunk);
}

function isErasedRecord({ metadata }: ChunkRecord): boolean {
  return metadata !== undefined && isTombstone({ metadata } as Chunk);
}

function statusOf(record: Chunk | ProfileMemory | UserProfileMemory): string | undefined {
  return 'metadata' in record ? record.metadata.deletionStatus : record.deletionStatus;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
