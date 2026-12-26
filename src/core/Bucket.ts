import { randomUUID } from 'crypto';
import { Vector, Chunk, Metadata, SearchResult, BucketConfig, MemoryFeedback, HierarchyLevel } from './types.js';
import { VectorStore } from './VectorStore.js';
import { cloneChunk } from './ChunkUtils.js';
import { recordAccess } from './MemoryLifecycle.js';
import { isOnLegalHold, isRetrievable, isTombstone, REDACTED_TEXT, withoutErasedContent } from '../utils/MemorySafety.js';

/**
 * Describes how a bucket changed, so listeners can react precisely.
 *
 * Chunks in `add` and `update` events are the stored objects, not copies:
 * listeners must not mutate them. `structure` means buckets were attached or
 * renamed and any derived state should be rebuilt.
 */
export type BucketChangeEvent =
  /** Chunks or buckets are about to be added: a listener refuses by throwing. */
  | { type: 'check'; chunks: Chunk[]; buckets: Bucket[] }
  | { type: 'add'; chunks: Chunk[] }
  /** `previous` is the metadata of a chunk that a caller replaced. */
  | { type: 'update'; chunk: Chunk; previous?: Metadata }
  | {
      type: 'remove';
      chunks: Chunk[];
      /** Buckets removed together with the chunks. */
      bucketIds?: string[];
      /** The chunks were moved, not erased: their stored content stays. */
      keepStored?: boolean;
    }
  | { type: 'feedback'; chunk: Chunk }
  /** The bucket tree changed; `added` lists new buckets, which may hold chunks already. */
  | { type: 'structure'; added: Bucket[]; /** The bucket they were taken from. */ from?: Bucket };

export type BucketChangeListener = (event: BucketChangeEvent) => void;

/**
 * Bucket class for organizing chunks into domains and hierarchies.
 *
 * Buckets can contain chunks and sub-buckets, forming a hierarchical structure
 * for organizing information by domain, topic, or any other classification.
 */
export class Bucket {
  private id: string;
  private name: string;
  private domain: string;
  private description?: string;
  private nameIsDerived: boolean;
  private readonly trace: boolean;
  private vectorStore: VectorStore;
  private subBuckets: Map<string, Bucket> = new Map();
  private parentId?: string;
  /** The bucket this one is attached to. */
  private parent?: Bucket;
  private onChange?: BucketChangeListener;

  /**
   * Create a new Bucket
   *
   * @param config - The bucket configuration
   * @param vectorStore - Optional vector store to use (will create one if not provided)
   * @param onChange - Optional callback invoked when bucket contents or hierarchy change
   */
  constructor(config: BucketConfig, vectorStore?: VectorStore, onChange?: BucketChangeListener) {
    this.id = config.id || randomUUID();
    this.name = config.name;
    this.domain = config.domain;
    this.description = config.description;
    this.parentId = config.parentId;
    this.nameIsDerived = config.nameIsDerived ?? false;
    this.trace = config.isTrace ?? false;
    this.vectorStore = vectorStore || new VectorStore();
    this.onChange = onChange;
  }

  /** Get the bucket ID */
  public getId(): string {
    return this.id;
  }

  /** Get the bucket name */
  public getName(): string {
    return this.name;
  }

  /** Get the bucket domain */
  public getDomain(): string {
    return this.domain;
  }

  /** Get the bucket description */
  public getDescription(): string | undefined {
    return this.description;
  }

  /** Get this bucket's configuration for persistence. */
  public getConfig(): BucketConfig {
    return {
      id: this.id,
      name: this.name,
      domain: this.domain,
      description: this.description,
      parentId: this.parentId,
      ...(this.nameIsDerived ? { nameIsDerived: true } : {}),
      ...(this.trace ? { isTrace: true } : {}),
    };
  }

  /** Get the parent bucket ID */
  public getParentId(): string | undefined {
    return this.parentId;
  }

  /** Whether the name was inferred from stored content. */
  public hasDerivedName(): boolean {
    return this.nameIsDerived;
  }

  /**
   * Whether the bucket holds the episodes of one memory trace. Stores written before
   * traces were marked tell them by the description they were created with.
   */
  public isTrace(): boolean {
    return this.trace || this.description === `Memory trace: ${this.name}`;
  }

  /**
   * Rename the bucket, updating the chunks stored directly in it. A description
   * that quotes the old name is dropped.
   */
  public rename(name: string): void {
    if (this.description?.includes(this.name)) this.description = undefined;
    this.name = name;
    this.nameIsDerived = false;
    for (const chunk of this.vectorStore.liveChunks()) {
      this.stamp(chunk);
      this.onChange?.({ type: 'update', chunk });
    }
    this.onChange?.({ type: 'structure', added: [] });
  }

  /**
   * Add a chunk to the bucket, replacing any chunk here with the same id.
   *
   * The given chunk is stamped with this bucket's domain and identifiers; the
   * bucket keeps its own copy.
   *
   * @param chunk - The chunk to add
   * @returns The chunk's position in the vector store
   */
  public addChunk(chunk: Chunk): number {
    return this.addChunks([chunk])[0];
  }

  /**
   * Add multiple chunks to the bucket. If any embedding is invalid, none is added.
   *
   * @param given - The chunks to add
   * @returns The chunks' positions in the vector store
   */
  public addChunks(given: Chunk[]): number[] {
    given.forEach(chunk => assertReplaceable(this.vectorStore.liveChunk(chunk.id), chunk));
    const chunks = given.map(withoutErasedContent);
    this.onChange?.({ type: 'check', chunks, buckets: [] });
    const replaced = new Map(chunks.map(({ id }) => [id, this.vectorStore.liveChunk(id)?.metadata]));
    chunks.forEach(chunk => this.stamp(chunk));
    const positions = this.vectorStore.addChunks(chunks);
    const stored = Array.from(new Set(chunks.map(chunk => chunk.id)), id => this.vectorStore.liveChunk(id)!);

    const added = stored.filter(chunk => !replaced.get(chunk.id));
    if (added.length > 0) {
      this.onChange?.({ type: 'add', chunks: added });
    }
    for (const chunk of stored) {
      const previous = replaced.get(chunk.id);
      if (previous) this.onChange?.({ type: 'update', chunk, previous });
    }
    return positions;
  }

  /**
   * A copy of the chunk as this bucket would store it, without adding it. Throws
   * if the bucket cannot accept its embedding.
   */
  public prepareChunk(chunk: Chunk): Chunk {
    this.vectorStore.assertAccepts(chunk);
    const prepared = cloneChunk(withoutErasedContent(chunk));
    this.stamp(prepared);
    return prepared;
  }

  /**
   * Search for chunks in the bucket
   *
   * @param queryVector - The query vector
   * @param k - The number of results to return
   * @param recursive - Whether to search in sub-buckets
   * @param options.recordAccess - Whether returned chunks count as accessed (default true)
   * @returns The search results
   */
  public search(
    queryVector: Vector,
    k: number = 10,
    recursive: boolean = true,
    options: { recordAccess?: boolean } = {}
  ): SearchResult[] {
    const now = new Date();
    const buckets = recursive ? this.selfAndDescendants() : [this as Bucket];
    const scorable = buckets
      .map(bucket => ({ bucket, fit: bucket.vectorStore.scorability(queryVector.length, now) }))
      .filter(({ fit }) => fit !== 'none');

    // Buckets filled by a different embedding model cannot be compared to this
    // query. Skip them, unless that leaves nothing: then report the mismatch.
    const comparable = scorable.filter(({ fit }) => fit === 'match');
    const searched = comparable.length > 0 ? comparable : scorable;

    const results = searched
      .flatMap(({ bucket }) => bucket.vectorStore.search(queryVector, k, { recordAccess: false })
        .map(result => ({ ...result, bucket })))
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(0, k));

    return results.map(({ bucket, chunk, score }) => {
      if (options.recordAccess !== false) {
        recordAccess(bucket.vectorStore.liveChunk(chunk.id)!, now);
        recordAccess(chunk, now);
      }
      return { chunk, score };
    });
  }

  /**
   * Record explicit user feedback for a chunk in this bucket or sub-buckets.
   *
   * @param chunkId - The chunk ID to update
   * @param feedback - User feedback to apply to memory weight/lifecycle
   * @param recursive - Whether to search sub-buckets
   * @returns A copy of the updated chunk, or undefined if not found
   */
  public recordMemoryFeedback(
    chunkId: string,
    feedback: MemoryFeedback,
    recursive: boolean = true
  ): Chunk | undefined {
    const owner = this.findOwner(chunkId, recursive);
    const updated = owner?.vectorStore.recordMemoryFeedback(chunkId, feedback);
    if (owner && updated) {
      owner.onChange?.({ type: 'feedback', chunk: owner.vectorStore.liveChunk(chunkId)! });
    }
    return updated;
  }

  /**
   * Add a sub-bucket
   *
   * @param config - The sub-bucket configuration
   * @returns The created sub-bucket
   */
  public addSubBucket(config: Omit<BucketConfig, 'id' | 'parentId'> & Partial<Pick<BucketConfig, 'id'>>): Bucket {
    const subBucket = new Bucket({ ...config, id: config.id || randomUUID() });
    this.addExistingSubBucket(subBucket);
    return subBucket;
  }

  /**
   * Attach an existing bucket (and its descendants) as a sub-bucket, taking it
   * from the bucket it was in. Its future changes are reported to this bucket's
   * listener.
   *
   * @param bucket - The bucket to attach
   */
  public addExistingSubBucket(bucket: Bucket): void {
    if (bucket.selfAndDescendants().includes(this)) {
      throw new Error('Cannot attach a bucket to itself or to one of its descendants');
    }
    const known = this.id === bucket.id ? this : this.subBuckets.get(bucket.id);
    if (known && known !== bucket) throw new Error(`A bucket with ID ${bucket.id} already exists`);
    if (bucket.onChange && bucket.onChange !== this.onChange) {
      throw new Error(`Bucket ${bucket.id} belongs to a memory store and cannot be moved out of it`);
    }
    this.onChange?.({ type: 'check', chunks: bucket.liveChunks(), buckets: bucket.selfAndDescendants() });

    const from = bucket.parent === this ? undefined : bucket.parent;
    from?.subBuckets.delete(bucket.id);
    bucket.parent = this;
    bucket.parentId = this.id;
    bucket.setChangeListener(this.onChange);
    this.subBuckets.set(bucket.getId(), bucket);
    this.onChange?.({ type: 'structure', added: bucket.selfAndDescendants(), from });
  }

  /** @internal Set the change listener for this bucket and all its descendants. */
  public setChangeListener(listener: BucketChangeListener | undefined): void {
    for (const bucket of this.selfAndDescendants()) {
      bucket.onChange = listener;
    }
  }

  /** Get copies of the chunks stored directly in this bucket, tombstones included. */
  public getChunks(): Chunk[] {
    return this.vectorStore.getAllChunks(true);
  }

  /** Get a direct sub-bucket by ID. */
  public getSubBucket(id: string): Bucket | undefined {
    return this.subBuckets.get(id);
  }

  /**
   * Remove a sub-bucket and everything in it. Under a MemoryManager the stored
   * content of its chunks is deleted too.
   *
   * @param id - The sub-bucket ID
   * @returns True if the sub-bucket was removed, false if not found
   */
  public removeSubBucket(id: string): boolean {
    const subBucket = this.subBuckets.get(id);
    if (!subBucket) {
      return false;
    }
    subBucket.assertNoLegalHold();
    this.subBuckets.delete(id);
    subBucket.parent = undefined;
    subBucket.setChangeListener(undefined);
    this.onChange?.({
      type: 'remove',
      chunks: subBucket.liveChunks(),
      bucketIds: subBucket.selfAndDescendants().map(bucket => bucket.getId()),
    });
    return true;
  }

  /** Throws if any chunk in this bucket or its sub-buckets is on legal hold. */
  public assertNoLegalHold(): void {
    if (this.liveChunks().some(chunk => isOnLegalHold(chunk) && !isTombstone(chunk))) {
      throw new Error(`Bucket "${this.name}" contains memories on legal hold and cannot be removed`);
    }
  }

  /** Get all direct sub-buckets, by ID. */
  public getSubBuckets(): Map<string, Bucket> {
    return new Map(this.subBuckets);
  }

  /** This bucket followed by every bucket below it. */
  public selfAndDescendants(): Bucket[] {
    return [this, ...Array.from(this.subBuckets.values()).flatMap(bucket => bucket.selfAndDescendants())];
  }

  /**
   * Get copies of all chunks in this bucket and optionally its sub-buckets
   *
   * @param recursive - Whether to include chunks from sub-buckets
   * @param includeDeleted - Whether to include chunks marked as deleted
   */
  public getAllChunks(recursive: boolean = true, includeDeleted: boolean = false): Chunk[] {
    return this.liveChunks(recursive, includeDeleted).map(cloneChunk);
  }

  /** @internal The stored chunks themselves, for read-only use inside the library. */
  public liveChunks(recursive: boolean = true, includeDeleted: boolean = true): Chunk[] {
    const buckets = recursive ? this.selfAndDescendants() : [this as Bucket];
    return buckets.flatMap(bucket => bucket.vectorStore.liveChunks(includeDeleted));
  }

  /** @internal The stored chunk itself, looked up in this bucket and its descendants. */
  public liveChunk(chunkId: string): Chunk | undefined {
    return this.findOwner(chunkId, true)?.vectorStore.liveChunk(chunkId);
  }

  /** The bucket (this one or a descendant) that directly holds a chunk. */
  public findOwner(chunkId: string, recursive: boolean = true): Bucket | undefined {
    const buckets = recursive ? this.selfAndDescendants() : [this as Bucket];
    return buckets.find(bucket => bucket.vectorStore.liveChunk(chunkId) !== undefined);
  }

  /**
   * Replace a chunk stored in this bucket or any descendant bucket. Throws if
   * that would bring back erased content or lose content on legal hold.
   */
  public updateChunk(chunk: Chunk, recursive: boolean = true): boolean {
    const stored = this.findOwner(chunk.id, recursive)?.vectorStore.liveChunk(chunk.id);
    assertReplaceable(stored, chunk);
    return this.replaceChunk(chunk, recursive, stored?.metadata);
  }

  /** @internal Like updateChunk, for callers that have applied the rules for erasures and holds themselves. */
  public replaceChunk(chunk: Chunk, recursive: boolean = true, previous?: Metadata): boolean {
    const owner = this.findOwner(chunk.id, recursive);
    if (!owner) {
      return false;
    }
    owner.vectorStore.updateChunk(owner.prepareChunk(chunk));
    owner.onChange?.({ type: 'update', chunk: owner.vectorStore.liveChunk(chunk.id)!, previous });
    return true;
  }

  /**
   * Remove a chunk entirely, leaving no tombstone. Under a MemoryManager its
   * stored content is deleted too.
   */
  public removeChunk(chunkId: string, recursive: boolean = true): boolean {
    const chunk = this.findOwner(chunkId, recursive)?.vectorStore.liveChunk(chunkId);
    if (chunk && isOnLegalHold(chunk) && !isTombstone(chunk)) {
      throw new Error(`Chunk ${chunkId} is on legal hold and cannot be removed`);
    }
    return this.detachChunk(chunkId, recursive, false);
  }

  /** @internal Take a chunk out of this bucket, optionally keeping its stored content. */
  public detachChunk(chunkId: string, recursive: boolean = true, keepStored: boolean = true): boolean {
    const owner = this.findOwner(chunkId, recursive);
    if (!owner) {
      return false;
    }
    const chunk = owner.vectorStore.liveChunk(chunkId)!;
    owner.vectorStore.removeChunk(chunkId);
    owner.onChange?.({ type: 'remove', chunks: [chunk], ...(keepStored ? { keepStored } : {}) });
    return true;
  }

  /**
   * Get the number of chunks in this bucket and optionally sub-buckets
   *
   * @param recursive - Whether to include chunks from sub-buckets
   * @param includeDeleted - Whether to count chunks marked as deleted
   */
  public getChunkCount(recursive: boolean = true, includeDeleted: boolean = false): number {
    const buckets = recursive ? this.selfAndDescendants() : [this as Bucket];
    return buckets.reduce((count, bucket) => count + bucket.vectorStore.size(includeDeleted), 0);
  }

  /** Stamp a chunk with this bucket's identity and its hierarchy pointer. */
  private stamp(chunk: Chunk): void {
    const { metadata } = chunk;
    metadata.domain = this.domain;
    metadata.bucket = this.name;
    metadata.bucketId = this.id;
    metadata.bucketName = this.name;
    metadata.tags = Array.isArray(metadata.tags) ? metadata.tags : [];
    metadata.hierarchyLevel = HierarchyLevel.EPISODE;

    const { category, trace } = hierarchyLabels(chunk);
    chunk.hierarchy = {
      level: HierarchyLevel.EPISODE,
      parentId: `${this.domain}/${category}/${trace}`,
      childIds: [],
      path: [this.domain, category, trace, chunk.id]
    };
  }

  /**
   * Generate a summary of this bucket's contents
   *
   * @param maxChunks - The maximum number of chunks to include in the summary
   * @returns A summary of the bucket's contents
   */
  public summarize(maxChunks: number = 10): string {
    const chunks = this.liveChunks(true, false).filter(chunk => isRetrievable(chunk) && !isTombstone(chunk));
    if (chunks.length === 0) {
      return `Bucket "${this.name}" (${this.domain}) contains no chunks.`;
    }

    const summaries = chunks
      .sort((a, b) => Date.parse(b.metadata.timestamp) - Date.parse(a.metadata.timestamp))
      .slice(0, maxChunks)
      .flatMap(chunk => chunk.summaries.filter(summary => summary.level === 1).map(summary => summary.content));

    return `Bucket "${this.name}" (${this.domain}) contains ${chunks.length} chunks.
Recent content includes: ${summaries.join(' ')}`;
  }
}

/** Erased content must not come back, nor content on legal hold be lost, by storing over it. */
export function assertReplaceable(stored: Chunk | undefined, next: Chunk): void {
  if (!stored) return;
  if (isTombstone(stored)) {
    if (!isTombstone(next) || (next.content !== stored.content && next.content !== REDACTED_TEXT)) throw new Error(`Chunk ${next.id} has been erased and cannot be stored again`);
  } else if (isOnLegalHold(stored) && stored.content !== next.content) {
    throw new Error(`Chunk ${next.id} is on legal hold and its content cannot be replaced`);
  }
}

/** The category and trace a chunk belongs to in the memory hierarchy. */
export function hierarchyLabels(chunk: Chunk): { category: string; trace: string } {
  const { metadata } = chunk;
  const label = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  return {
    category: label(metadata.category) ?? label(metadata.tags?.[0]) ?? 'uncategorized',
    trace: label(metadata.memoryTraceId) ?? label(metadata.traceId) ?? label(metadata.source) ?? 'default-trace',
  };
}
