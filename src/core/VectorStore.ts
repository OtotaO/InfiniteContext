import { promises as fs } from 'fs';
import { dirname } from 'path';
import { Vector, SearchResult, Chunk, MemoryFeedback } from './types.js';
import { cloneChunk } from './ChunkUtils.js';
import {
  applyMemoryFeedback,
  effectiveMemoryWeight,
  ensureMemoryMetadata,
  recordAccess,
  weightScore,
} from './MemoryLifecycle.js';
import { indexManager, IndexType } from '../utils/IndexManager.js';
import { ensurePrivateDir, writeFileAtomic } from '../utils/FileUtils.js';
import { isDeleted, isRetrievable, isTombstone } from '../utils/MemorySafety.js';

export type SimilarityMetric = 'cosine' | 'euclidean' | 'dot';

/**
 * In-memory vector store with exact (linear scan) search.
 *
 * Chunks are keyed by id: adding an id that is already present replaces it, so
 * one update or erasure always reaches the only copy. Embeddings are kept as
 * given; cosine similarity normalizes at scoring time.
 *
 * `save()` persists the chunk payload plus a flat index artifact for the
 * index-management utilities. Large collections searched through MemoryManager
 * use the approximate indexes of HierarchicalRetriever instead.
 */
export class VectorStore {
  private dimension: number;
  /**
   * When no explicit dimension is supplied, the store adopts the dimension of
   * the first embedding it sees. This lets MemoryManager-created buckets work
   * with any embedding function while still validating consistency thereafter.
   */
  private autoDimension: boolean;
  private metric: SimilarityMetric;
  /** Insertion-ordered; replacing an id keeps its position. */
  private chunks: Map<string, Chunk> = new Map();
  private path?: string;

  /**
   * @param dimension - The dimensionality of vectors to be stored
   * @param metric - The similarity metric
   * @param path - Optional path for persistence
   */
  constructor(dimension?: number, metric: SimilarityMetric = 'cosine', path?: string) {
    this.autoDimension = dimension === undefined;
    this.dimension = dimension ?? 1536;
    this.metric = metric;
    this.path = path;
  }

  private getIndexPath(basePath: string): string {
    return `${basePath}.index.json`;
  }

  private async persistIndexArtifact(basePath: string): Promise<void> {
    const indexBuilt = await indexManager.rebuildIndex(
      this.indexableChunks(),
      { type: IndexType.FLAT, dimension: this.dimension, metric: this.metric },
      this.getIndexPath(basePath)
    );

    if (!indexBuilt) {
      throw new Error('Failed to persist vector store index artifact');
    }
  }

  /** Chunks that can be scored; tombstones carry an empty embedding. */
  private indexableChunks(): Chunk[] {
    return Array.from(this.chunks.values()).filter(chunk => !isTombstone(chunk) && chunk.embedding.length > 0);
  }

  private validateDimension(vector: Vector, label: string): void {
    if (vector.length !== this.dimension) {
      throw new Error(
        `${label} dimension mismatch: expected ${this.dimension}, received ${vector.length}`
      );
    }
  }

  /**
   * Validate an embedding before it is stored. Tombstones (and chunks without
   * an embedding) are stored for their lifecycle markers but never scored.
   */
  public assertAccepts(chunk: Chunk): void {
    if (chunk.embedding.length > 0 && !this.autoDimension) {
      this.validateDimension(chunk.embedding, 'Chunk embedding');
    }
  }

  public calculateSimilarity(a: Vector, b: Vector): number {
    if (a.length !== b.length) {
      throw new Error('Vectors must have the same dimension');
    }

    let dot = 0;
    let normA = 0;
    let normB = 0;
    let squaredDistance = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
      squaredDistance += (a[i] - b[i]) ** 2;
    }

    switch (this.metric) {
      case 'cosine':
        return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
      case 'euclidean':
        return -Math.sqrt(squaredDistance); // Negated so that higher is better
      case 'dot':
        return dot;
      default:
        throw new Error(`Unsupported metric: ${this.metric}`);
    }
  }

  /**
   * Add a chunk, or replace the chunk that already has its id.
   *
   * @returns The chunk's position in insertion order
   */
  public addChunk(chunk: Chunk): number {
    const position = this.chunks.has(chunk.id)
      ? Array.from(this.chunks.keys()).indexOf(chunk.id)
      : this.chunks.size;
    this.put(chunk);
    return position;
  }

  private put(chunk: Chunk): void {
    this.assertAccepts(chunk);
    if (this.autoDimension && chunk.embedding.length > 0) {
      this.dimension = chunk.embedding.length;
      this.autoDimension = false;
    }
    const stored = cloneChunk(chunk);
    ensureMemoryMetadata(stored);
    this.chunks.set(stored.id, stored);
  }

  /**
   * Add multiple chunks. Every chunk is validated first, so a bad one leaves the
   * store unchanged.
   *
   * @returns The chunks' positions in insertion order
   */
  public addChunks(chunks: Chunk[]): number[] {
    const dimension = this.autoDimension
      ? chunks.find(chunk => chunk.embedding.length > 0)?.embedding.length
      : this.dimension;
    for (const chunk of chunks) {
      if (chunk.embedding.length > 0 && chunk.embedding.length !== dimension) {
        throw new Error(`Chunk embedding dimension mismatch: expected ${dimension}, received ${chunk.embedding.length}`);
      }
    }
    return chunks.map(chunk => this.addChunk(chunk));
  }

  /**
   * Get copies of all chunks in insertion order.
   *
   * @param includeDeleted - Whether to include chunks marked as deleted
   */
  public getAllChunks(includeDeleted: boolean = false): Chunk[] {
    return this.liveChunks(includeDeleted).map(cloneChunk);
  }

  /**
   * The stored chunks themselves, without copying.
   *
   * @internal For read-only use inside the library; never hand these to callers.
   */
  public liveChunks(includeDeleted: boolean = true): Chunk[] {
    const chunks = Array.from(this.chunks.values());
    return includeDeleted ? chunks : chunks.filter(chunk => !isDeleted(chunk));
  }

  /** @internal The stored chunk itself, without copying. */
  public liveChunk(chunkId: string): Chunk | undefined {
    return this.chunks.get(chunkId);
  }

  /**
   * Search for the chunks most similar to the query vector. Deleted, redacted
   * and expired memories are never returned.
   *
   * @param queryVector - The query vector
   * @param k - The number of results to return
   * @param options.recordAccess - Whether returned chunks count as accessed (default true)
   * @returns Copies of the best matches, sorted by weighted similarity
   */
  public search(queryVector: Vector, k: number = 10, options: { recordAccess?: boolean } = {}): SearchResult[] {
    const now = new Date();
    const candidates = this.indexableChunks().filter(chunk => isRetrievable(chunk, now));
    if (candidates.length === 0) {
      return [];
    }

    this.validateDimension(queryVector, 'Query vector');

    return candidates
      .map(chunk => ({
        chunk,
        score: weightScore(this.calculateSimilarity(queryVector, chunk.embedding), effectiveMemoryWeight(chunk, now)),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(0, k))
      .map(({ chunk, score }) => {
        if (options.recordAccess !== false) recordAccess(chunk, now);
        return { chunk: cloneChunk(chunk), score };
      });
  }

  /** Whether any retrievable chunk exists, and whether it can be compared to a query of this size. */
  public scorability(dimension: number, now: Date = new Date()): 'none' | 'match' | 'mismatch' {
    if (!this.indexableChunks().some(chunk => isRetrievable(chunk, now))) return 'none';
    return dimension === this.dimension ? 'match' : 'mismatch';
  }

  /** Search and include how many stored vectors were evaluated. */
  public searchWithStats(queryVector: Vector, k: number = 10): { results: SearchResult[]; candidatesScanned: number } {
    const candidatesScanned = this.indexableChunks().length;
    return { results: this.search(queryVector, k), candidatesScanned };
  }

  /** Get a copy of a chunk by its public ID. */
  public getChunk(chunkId: string): Chunk | undefined {
    const chunk = this.chunks.get(chunkId);
    return chunk && cloneChunk(chunk);
  }

  /**
   * Record explicit user feedback for a memory without deleting rebutted content.
   *
   * @returns A copy of the updated chunk, or undefined if it is not stored here
   */
  public recordMemoryFeedback(chunkId: string, feedback: MemoryFeedback): Chunk | undefined {
    const chunk = this.chunks.get(chunkId);
    if (!chunk || isTombstone(chunk)) {
      return undefined;
    }
    applyMemoryFeedback(chunk, feedback);
    return cloneChunk(chunk);
  }

  /** Replace a chunk by ID. Returns false if it is not stored here. */
  public updateChunk(chunk: Chunk): boolean {
    if (!this.chunks.has(chunk.id)) {
      return false;
    }
    this.put(chunk);
    return true;
  }

  /** Remove a chunk by ID. Returns false if it is not stored here. */
  public removeChunk(chunkId: string): boolean {
    return this.chunks.delete(chunkId);
  }

  /** The number of chunks in the store. */
  public size(includeDeleted: boolean = true): number {
    return includeDeleted ? this.chunks.size : this.liveChunks(false).length;
  }

  /** Save the vector store to `<path>.json` plus a flat index artifact. */
  public async save(path?: string): Promise<void> {
    const savePath = path || this.path;
    if (!savePath) {
      throw new Error('No path specified for saving');
    }

    await ensurePrivateDir(dirname(savePath));
    await writeFileAtomic(`${savePath}.json`, JSON.stringify(Array.from(this.chunks.values()), null, 2));
    await this.persistIndexArtifact(savePath);
  }

  /** Load the vector store from a file. The store is unchanged if loading fails. */
  public async load(path?: string): Promise<void> {
    const loadPath = path || this.path;
    if (!loadPath) {
      throw new Error('No path specified for loading');
    }

    try {
      const parsed: unknown = JSON.parse(await fs.readFile(`${loadPath}.json`, 'utf-8'));
      if (!Array.isArray(parsed)) {
        throw new Error('file does not contain a list of chunks');
      }

      const loaded = new VectorStore(this.autoDimension ? undefined : this.dimension, this.metric);
      loaded.addChunks(parsed as Chunk[]);
      this.chunks = loaded.chunks;
      this.dimension = loaded.dimension;
      this.autoDimension = loaded.autoDimension;

      if (!(await this.hasCurrentIndexArtifact(loadPath))) {
        await this.persistIndexArtifact(loadPath);
      }
    } catch (error) {
      throw new Error(`Failed to load vector store: ${error}`, { cause: error });
    }
  }

  private async hasCurrentIndexArtifact(basePath: string): Promise<boolean> {
    try {
      const artifact = await indexManager.loadFlatIndex(this.getIndexPath(basePath));
      return artifact.params.dimension === this.dimension
        && artifact.params.metric === this.metric
        && artifact.size === this.indexableChunks().length;
    } catch {
      return false;
    }
  }
}
