/**
 * Persisted vector index artifacts.
 *
 * Two backends are implemented: an exact `flat` index, and an approximate
 * `hnsw` index backed by the optional native module `hnswlib-node`. Where that
 * module cannot be loaded, building an HNSW index produces a flat artifact at
 * the same path, and searching one scans its vectors exactly, so results only
 * get slower, never unavailable. `ivf` is reserved and rejected.
 *
 * Artifacts contain memory content. They are written with owner-only
 * permissions, and never include redacted or deleted chunks. An artifact is a
 * snapshot: after an erasure it has to be rebuilt or removed.
 */

import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { Chunk } from '../core/types.js';
import { errorHandler, VectorStoreError, ErrorCodes } from './ErrorHandler.js';
import { PRIVATE_FILE_MODE, ensurePrivateDir, removeFile, resolveInside, writeFileAtomic } from './FileUtils.js';
import { loadHnsw } from './HnswLoader.js';
import { isTombstone } from './MemorySafety.js';

/** Default dataset size at/above which an approximate index is preferred. */
export const DEFAULT_HNSW_THRESHOLD = 10_000;

const DEFAULT_M = 16;
const DEFAULT_EF_CONSTRUCTION = 200;
/**
 * Smallest search breadth used unless the caller asks for less. hnswlib's own
 * default of 10 misses about half of the true top 10 on unstructured data.
 */
const MIN_EF_SEARCH = 200;
/** Vectors inserted into an HNSW graph before other work gets a turn. */
const BUILD_BATCH = 500;

type Metric = 'cosine' | 'euclidean' | 'dot';

export enum IndexType {
  /** Exact search. */
  FLAT = 'flat',
  /** Approximate nearest-neighbour search (hnswlib-node). */
  HNSW = 'hnsw',
  /** Reserved for a future approximate backend; not supported. */
  IVF = 'ivf',
}

export interface IndexParams {
  type: IndexType;
  dimension: number;
  /** Defaults to cosine. */
  metric?: Metric;
  /** HNSW build-time search breadth. Defaults to 200; ignored by flat indexes. */
  efConstruction?: number;
  /** HNSW links per vector. Defaults to 16; ignored by flat indexes. */
  M?: number;
  /** Reserved for a future IVF backend; ignored. */
  nlist?: number;
  /** Reserved for a future IVF backend; ignored. */
  nprobe?: number;
}

export interface IndexStats {
  type: IndexType;
  dimension: number;
  metric: string;
  /** Number of vectors, including those of deleted chunks. */
  size: number;
  memoryUsage: number;
  /** Index parameters; `deletedCount` is compared with the rebuild threshold. */
  parameters: Record<string, unknown>;
}

export interface OptimizationOptions {
  /** Memory in bytes the index should not exceed. */
  targetMemoryUsage?: number;
  /** Number of vectors above which the index should be re-evaluated. */
  maxIndexSize?: number;
  /** Fraction (0-1) of deleted vectors above which to rebuild. */
  rebuildThreshold?: number;
}

export interface FlatIndexArtifact {
  schemaVersion: 1;
  backend: IndexType.FLAT;
  params: { type: IndexType.FLAT; dimension: number; metric: Metric };
  size: number;
  /** Position of each chunk in `chunks`. */
  entries: Array<{ id: string; position: number }>;
  chunks: Chunk[];
  createdAt: string;
}

/**
 * Sidecar of an HNSW index. The graph itself is a binary file next to it; this
 * JSON maps the graph's integer labels back to chunks.
 */
export interface HnswIndexArtifact {
  schemaVersion: 1;
  backend: IndexType.HNSW;
  params: { type: IndexType.HNSW; dimension: number; metric: Metric; M: number; efConstruction: number };
  size: number;
  /** File name of the hnswlib binary, in the directory of the sidecar. */
  binary: string;
  /** Chunks in label order (label i == chunks[i]). */
  chunks: Chunk[];
  createdAt: string;
}

type IndexArtifact = FlatIndexArtifact | HnswIndexArtifact;

/** A single nearest-neighbour search hit. Higher scores are better. */
export interface IndexSearchHit {
  chunk: Chunk;
  score: number;
}

/** Whether a chunk carries a vector and content that may be indexed. */
function isIndexable(chunk: Chunk): boolean {
  return chunk.embedding.length > 0 && !isTombstone(chunk);
}

function dotProduct(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

/** Similarity on the same scale as the scores derived from hnswlib distances. */
function similarity(metric: Metric, a: number[], b: number[]): number {
  if (metric === 'dot') return dotProduct(a, b);
  if (metric === 'cosine') {
    const norms = Math.sqrt(dotProduct(a, a) * dotProduct(b, b));
    return norms > 0 ? dotProduct(a, b) / norms : 0;
  }
  let squared = 0;
  for (let i = 0; i < a.length; i++) squared += (a[i] - b[i]) ** 2;
  return 1 / (1 + squared);
}

/** hnswlib returns 1 - similarity for cosine and dot, and the squared L2 distance. */
function scoreFromDistance(metric: Metric, distance: number): number {
  return metric === 'euclidean' ? 1 / (1 + distance) : 1 - distance;
}

const HNSW_SPACES = { cosine: 'cosine', dot: 'ip', euclidean: 'l2' } as const;

/**
 * Builds, searches, merges and splits index artifacts. Building operations
 * return false on failure and report the reason to the error handler.
 */
export class IndexManager {
  /** The last build in progress. */
  private building: Promise<unknown> = Promise.resolve();

  private static instance?: IndexManager;

  private constructor() {}

  public static getInstance(): IndexManager {
    return (IndexManager.instance ??= new IndexManager());
  }

  /**
   * Recommend index parameters: exact search for small datasets, HNSW once an
   * exact scan becomes the dominant cost, unless its graph exceeds the budget.
   *
   * @param size - The number of vectors in the dataset
   * @param dimension - The dimension of the vectors
   * @param memoryBudget - Memory in bytes the index should not exceed
   */
  public getOptimalIndexParams(size: number, dimension: number, memoryBudget?: number): IndexParams {
    const hnsw: IndexParams = {
      type: IndexType.HNSW,
      dimension,
      metric: 'cosine',
      M: DEFAULT_M,
      efConstruction: DEFAULT_EF_CONSTRUCTION,
    };
    const fits = memoryBudget === undefined || this.estimateMemoryUsage(hnsw, size) <= memoryBudget;
    return size >= DEFAULT_HNSW_THRESHOLD && fits ? hnsw : { type: IndexType.FLAT, dimension, metric: 'cosine' };
  }

  /**
   * Estimate the memory in bytes used by the vectors and graph of an index.
   *
   * @param params - The index parameters
   * @param size - The number of vectors in the index
   */
  public estimateMemoryUsage(params: IndexParams, size: number): number {
    this.assertSupportedParams(params);
    const vectorBytes = size * params.dimension * 4;
    // The base layer, which dominates, holds 2 * M links of 4 bytes per vector.
    return params.type === IndexType.HNSW ? vectorBytes + size * (params.M ?? DEFAULT_M) * 2 * 4 : vectorBytes;
  }

  /** Whether an index exceeds any of the given limits. */
  public needsOptimization(stats: IndexStats, options: OptimizationOptions = {}): boolean {
    const { maxIndexSize, targetMemoryUsage, rebuildThreshold } = options;
    const deletedCount = Number(stats.parameters.deletedCount ?? 0);
    return (
      (maxIndexSize !== undefined && stats.size > maxIndexSize) ||
      (targetMemoryUsage !== undefined && stats.memoryUsage > targetMemoryUsage) ||
      (rebuildThreshold !== undefined && deletedCount > stats.size * rebuildThreshold)
    );
  }

  /**
   * Recommend parameters for rebuilding an index that exceeds a limit. The
   * metric and dimension never change, since that would change the results.
   *
   * @param chunks - The chunks in the index, including deleted ones
   * @param currentParams - The current index parameters
   * @param options - The limits to respect
   * @returns The parameters to rebuild with, or the current ones when no limit
   * is exceeded or they are not supported
   */
  public optimizeIndex(chunks: Chunk[], currentParams: IndexParams, options: OptimizationOptions = {}): IndexParams {
    try {
      const { type, dimension, metric = 'cosine' } = currentParams;
      const liveCount = chunks.filter(isIndexable).length;
      const stats: IndexStats = {
        type,
        dimension,
        metric,
        size: chunks.length,
        memoryUsage: this.estimateMemoryUsage(currentParams, chunks.length),
        parameters: { ...currentParams, deletedCount: chunks.length - liveCount },
      };
      if (liveCount === 0 || !this.needsOptimization(stats, options)) {
        return currentParams;
      }

      const recommended = this.getOptimalIndexParams(liveCount, dimension, options.targetMemoryUsage);
      return recommended.type === type ? { ...currentParams, metric } : { ...recommended, metric };
    } catch (error) {
      this.report('optimization', error, {}, true);
      return currentParams;
    }
  }

  /**
   * Build an index artifact from chunks, replacing the one at `outputPath`.
   * Redacted and deleted chunks are left out.
   *
   * An HNSW index becomes a flat artifact if hnswlib is unavailable; its
   * `backend` field tells which one was written.
   *
   * @param chunks - The chunks to index
   * @param params - The index parameters
   * @param outputPath - Where to save the artifact
   * @returns Whether the artifact was written
   */
  public async rebuildIndex(chunks: Chunk[], params: IndexParams, outputPath: string): Promise<boolean> {
    try {
      const snapshot = [...chunks];
      await this.inOrder(() => this.writeIndex(snapshot, params, outputPath));
      return true;
    } catch (error) {
      this.report('rebuild', error, { outputPath });
      return false;
    }
  }

  /**
   * Merge index artifacts (flat, HNSW or both) into a new index of the type
   * given by `params`. If several contain the same chunk, the last one wins.
   *
   * @param indexPaths - The artifacts to merge; dimension and metric must match
   * @param outputPath - Where to save the merged artifact
   * @param params - The parameters of the merged index
   * @returns Whether the merged artifact was written
   */
  public async mergeIndices(indexPaths: string[], outputPath: string, params: IndexParams): Promise<boolean> {
    try {
      await this.inOrder(async () => {
        const chunks = new Map<string, Chunk>();
        for (const indexPath of indexPaths) {
          for (const chunk of (await this.readCompatible(indexPath, params)).chunks) {
            chunks.set(chunk.id, chunk);
          }
        }
        await this.writeIndex([...chunks.values()], params, outputPath);
      });
      return true;
    } catch (error) {
      this.report('merge', error, { indexPaths, outputPath });
      return false;
    }
  }

  /**
   * Split an index artifact into shards of the type given by `params`, named
   * `shard-<n>.<type>-index.json`.
   *
   * @param indexPath - The artifact to split; dimension and metric must match
   * @param outputDir - The directory to save the shards in
   * @param numShards - The number of shards to create
   * @param params - The parameters of the shards
   * @returns Whether all shards were written
   */
  public async splitIndex(indexPath: string, outputDir: string, numShards: number, params: IndexParams): Promise<boolean> {
    try {
      if (!Number.isInteger(numShards) || numShards < 1) {
        throw new Error('numShards must be a positive integer');
      }
      await this.inOrder(async () => {
        const { chunks } = await this.readCompatible(indexPath, params);
        const shardSize = Math.ceil(chunks.length / numShards);
        for (let shard = 0; shard < numShards; shard++) {
          await this.writeIndex(
            chunks.slice(shard * shardSize, (shard + 1) * shardSize),
            params,
            path.join(outputDir, `shard-${shard}.${params.type}-index.json`)
          );
        }
      });
      return true;
    } catch (error) {
      this.report('split', error, { indexPath, outputDir, numShards });
      return false;
    }
  }

  /** Load a flat artifact. Throws when it is missing, corrupt or of another type. */
  public async loadFlatIndex(indexPath: string): Promise<FlatIndexArtifact> {
    const artifact = await this.readArtifact(indexPath);
    if (artifact.backend !== IndexType.FLAT) {
      throw new Error(`Not a flat index artifact: ${indexPath}`);
    }
    return artifact;
  }

  /**
   * Nearest-neighbour search over an artifact written by {@link rebuildIndex}.
   *
   * Approximate for an HNSW index. Flat artifacts, and HNSW indexes whose graph
   * cannot be loaded, are scanned exactly; scores are on the same scale.
   *
   * @param indexPath - Path to the index artifact
   * @param query - The query vector
   * @param k - Number of neighbours to return
   * @param efSearch - Search breadth (higher is more accurate and slower);
   * defaults to max(4k, 200)
   */
  public async searchHnswIndex(indexPath: string, query: number[], k: number, efSearch?: number): Promise<IndexSearchHit[]> {
    if (efSearch !== undefined && !(Number.isInteger(efSearch) && efSearch > 0)) {
      throw new Error('efSearch must be a positive integer');
    }
    const artifact = await this.readArtifact(indexPath);
    const { dimension, metric } = artifact.params;
    if (query.length !== dimension) {
      throw new Error(`Query dimension ${query.length} does not match index dimension ${dimension}`);
    }
    if (!query.every(Number.isFinite)) {
      throw new Error('Query vector contains a value that is not a finite number');
    }
    const limit = Math.min(Math.floor(k), artifact.size);
    if (!(limit > 0)) return [];

    const approximate =
      artifact.backend === IndexType.HNSW ? await this.searchGraph(indexPath, artifact, query, limit, efSearch) : undefined;
    if (approximate) {
      return approximate.filter(({ chunk }) => isIndexable(chunk)).slice(0, limit);
    }
    return artifact.chunks
      .filter(isIndexable)
      .map(chunk => ({ chunk, score: similarity(metric, query, chunk.embedding) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /** Search the HNSW graph. Undefined when it cannot be loaded. */
  private async searchGraph(
    indexPath: string,
    artifact: HnswIndexArtifact,
    query: number[],
    limit: number,
    efSearch?: number
  ): Promise<IndexSearchHit[] | undefined> {
    const { dimension, metric } = artifact.params;
    // Checked even when hnswlib is missing: a manipulated name is never followed.
    const binaryPath = this.binaryPath(indexPath, artifact.binary);
    const hnsw = await loadHnsw();
    if (!hnsw) return undefined;

    const index = new hnsw.HierarchicalNSW(HNSW_SPACES[metric], dimension);
    try {
      await index.readIndex(binaryPath);
      if (index.getCurrentCount() !== artifact.size) {
        throw new Error('the graph does not belong to this index');
      }
    } catch (error) {
      this.report('graph loading', error, { indexPath }, true);
      return undefined;
    }

    // Artifacts of earlier versions can contain tombstones, which are dropped
    // afterwards: fetch enough neighbours to still fill the result.
    const wanted = Math.min(artifact.size, limit + artifact.chunks.filter(chunk => !isIndexable(chunk)).length);
    index.setEf(Math.max(wanted, efSearch ?? Math.max(limit * 4, MIN_EF_SEARCH)));
    const { neighbors, distances } = index.searchKnn(query, wanted);
    return neighbors.map((label, i) => ({
      chunk: artifact.chunks[label],
      score: scoreFromDistance(metric, distances[i]),
    }));
  }

  /**
   * Run builds one after another, including what they read, so that the last call
   * wins and no build removes the graph of another.
   */
  private inOrder<T>(build: () => Promise<T>): Promise<T> {
    const result = this.building.then(build);
    this.building = result.catch(() => {});
    return result;
  }

  private async writeIndex(chunks: Chunk[], params: IndexParams, outputPath: string): Promise<void> {
    this.assertSupportedParams(params);
    const live = chunks.filter(isIndexable);
    this.assertVectors(live, params.dimension);

    const { dimension, metric = 'cosine' } = params;
    const common = { schemaVersion: 1, size: live.length, createdAt: new Date().toISOString() } as const;
    // Serialised before the first await, so the artifact is a consistent snapshot.
    let artifact: IndexArtifact;
    if (params.type === IndexType.HNSW) {
      const { M = DEFAULT_M, efConstruction = DEFAULT_EF_CONSTRUCTION } = params;
      // A new name each time: an interrupted rebuild can never pair the sidecar
      // with the graph of a different build.
      const binary = `${path.basename(outputPath)}.${randomUUID()}.hnsw`;
      artifact = {
        ...common,
        backend: IndexType.HNSW,
        params: { type: IndexType.HNSW, dimension, metric, M, efConstruction },
        binary,
        chunks: live,
      };
      const serialized = JSON.stringify(artifact);
      const embeddings = live.map(chunk => chunk.embedding);
      await ensurePrivateDir(path.dirname(outputPath));
      const binaryPath = this.binaryPath(outputPath, binary);
      if (await this.buildGraph(embeddings, artifact.params, binaryPath)) {
        try {
          await writeFileAtomic(outputPath, serialized);
        } catch (error) {
          await removeFile(binaryPath).catch(() => {});
          throw error;
        }
        await this.removeStaleGraphs(outputPath, binary);
        return;
      }
    }

    artifact = {
      ...common,
      backend: IndexType.FLAT,
      params: { type: IndexType.FLAT, dimension, metric },
      entries: live.map((chunk, position) => ({ id: chunk.id, position })),
      chunks: live,
    };
    const serialized = JSON.stringify(artifact);
    await ensurePrivateDir(path.dirname(outputPath));
    await writeFileAtomic(outputPath, serialized);
    await this.removeStaleGraphs(outputPath);
  }

  /** Build and save an HNSW graph. False when hnswlib is unavailable. */
  private async buildGraph(
    embeddings: number[][],
    { dimension, metric, M, efConstruction }: HnswIndexArtifact['params'],
    binaryPath: string
  ): Promise<boolean> {
    const hnsw = await loadHnsw();
    if (!hnsw) return false;

    const index = new hnsw.HierarchicalNSW(HNSW_SPACES[metric], dimension);
    index.initIndex(Math.max(1, embeddings.length), M, efConstruction);
    for (let label = 0; label < embeddings.length; label++) {
      index.addPoint(embeddings[label], label);
      if (label % BUILD_BATCH === BUILD_BATCH - 1) {
        await new Promise(resolve => setImmediate(resolve));
      }
    }

    try {
      // hnswlib creates files with default permissions, but keeps existing ones.
      await fs.writeFile(binaryPath, '', { mode: PRIVATE_FILE_MODE, flag: 'wx' });
      await index.writeIndex(binaryPath);
    } catch (error) {
      await removeFile(binaryPath).catch(() => {});
      throw error;
    }
    return true;
  }

  /** Remove graphs of earlier builds of the same index; they hold old vectors. */
  private async removeStaleGraphs(outputPath: string, current?: string): Promise<void> {
    const directory = path.dirname(outputPath);
    const prefix = `${path.basename(outputPath)}.`;
    for (const name of await fs.readdir(directory)) {
      // "<index>.hnsw" is the fixed name used by earlier versions.
      const isGraph = name.startsWith(prefix) && /^([0-9a-f-]{36}\.)?hnsw$/.test(name.slice(prefix.length));
      if (isGraph && name !== current) {
        await removeFile(path.join(directory, name));
      }
    }
  }

  /** Resolve the graph file of a sidecar, which must be next to it. */
  private binaryPath(indexPath: string, binary: string): string {
    const resolved = resolveInside(path.dirname(indexPath), binary);
    if (/[/\\]/.test(binary)) {
      throw new Error(`Invalid graph file name in index artifact: ${indexPath}`);
    }
    return resolved;
  }

  private async readArtifact(indexPath: string): Promise<IndexArtifact> {
    const artifact = JSON.parse(await fs.readFile(indexPath, 'utf-8')) as IndexArtifact | null;
    const supported =
      artifact?.schemaVersion === 1 &&
      artifact.backend === artifact.params?.type &&
      Array.isArray(artifact.chunks) &&
      (artifact.backend === IndexType.HNSW || Array.isArray((artifact as FlatIndexArtifact).entries));
    if (!artifact || !supported) {
      throw new Error(`Invalid or unsupported index artifact: ${indexPath}`);
    }
    if (
      artifact.size !== artifact.chunks.length ||
      (artifact.backend === IndexType.FLAT && artifact.entries.length !== artifact.size)
    ) {
      throw new Error(`Corrupt index artifact: ${indexPath}`);
    }
    this.assertSupportedParams(artifact.params);
    this.assertVectors(artifact.chunks.filter(isIndexable), artifact.params.dimension);
    return artifact;
  }

  /** Read an artifact that will be rebuilt with `params`. */
  private async readCompatible(indexPath: string, params: IndexParams): Promise<IndexArtifact> {
    this.assertSupportedParams(params);
    const artifact = await this.readArtifact(indexPath);
    const { dimension, metric } = artifact.params;
    if (dimension !== params.dimension) {
      throw new Error(`Index dimension mismatch: expected ${params.dimension}, got ${dimension}`);
    }
    if (metric !== (params.metric ?? 'cosine')) {
      throw new Error(`Index metric mismatch: expected ${params.metric ?? 'cosine'}, got ${metric}`);
    }
    return artifact;
  }

  private assertSupportedParams({
    type,
    dimension,
    metric = 'cosine',
    M = DEFAULT_M,
    efConstruction = DEFAULT_EF_CONSTRUCTION,
  }: IndexParams): void {
    if (type !== IndexType.FLAT && type !== IndexType.HNSW) {
      throw new Error(`Index type "${type}" is not supported; use "flat" or "hnsw"`);
    }
    if (!Number.isInteger(dimension) || dimension <= 0) {
      throw new Error('Index dimension must be a positive integer');
    }
    if (!Object.hasOwn(HNSW_SPACES, metric)) {
      throw new Error(`Unsupported metric: ${metric}`);
    }
    if (type === IndexType.HNSW) {
      if (!Number.isInteger(M) || M < 2 || !Number.isInteger(efConstruction) || efConstruction < 1) {
        throw new Error('HNSW parameters M (at least 2) and efConstruction (at least 1) must be integers');
      }
    }
  }

  private assertVectors(chunks: Chunk[], dimension: number): void {
    for (const { id, embedding } of chunks) {
      if (embedding.length !== dimension) {
        throw new Error(`Chunk ${id} embedding dimension ${embedding.length} does not match index dimension ${dimension}`);
      }
      if (!embedding.every(Number.isFinite)) {
        throw new Error(`Chunk ${id} embedding contains a value that is not a finite number`);
      }
    }
  }

  private report(operation: string, error: unknown, details: Record<string, unknown>, recoverable = false): void {
    errorHandler.handleError(
      new VectorStoreError(`Index ${operation} failed: ${error instanceof Error ? error.message : String(error)}`, {
        code: ErrorCodes.VECTOR_STORE_INITIALIZATION_FAILED,
        details,
        recoverable,
        cause: error,
      })
    );
  }
}

// Export the singleton instance
export const indexManager = IndexManager.getInstance();

/**
 * Utility function to get the optimal index parameters
 *
 * @param size - The number of vectors in the dataset
 * @param dimension - The dimension of the vectors
 * @param memoryBudget - Memory in bytes the index should not exceed
 * @returns The optimal supported index parameters
 */
export function getOptimalIndexParams(size: number, dimension: number, memoryBudget?: number): IndexParams {
  return indexManager.getOptimalIndexParams(size, dimension, memoryBudget);
}

/**
 * Utility function to estimate the memory usage of an index
 *
 * @param params - The index parameters
 * @param size - The number of vectors in the index
 * @returns The estimated memory usage in bytes
 */
export function estimateMemoryUsage(params: IndexParams, size: number): number {
  return indexManager.estimateMemoryUsage(params, size);
}

/**
 * Utility function to check if an index needs optimization
 *
 * @param stats - The current index statistics
 * @param options - The optimization options
 * @returns Whether the index needs optimization
 */
export function needsOptimization(stats: IndexStats, options: OptimizationOptions = {}): boolean {
  return indexManager.needsOptimization(stats, options);
}

/**
 * Utility function to optimize an index
 *
 * @param chunks - The chunks in the index
 * @param currentParams - The current index parameters
 * @param options - The optimization options
 * @returns The optimized index parameters
 */
export function optimizeIndex(chunks: Chunk[], currentParams: IndexParams, options: OptimizationOptions = {}): IndexParams {
  return indexManager.optimizeIndex(chunks, currentParams, options);
}

/**
 * Utility function to rebuild an index
 *
 * @param chunks - The chunks to include in the index
 * @param params - The index parameters
 * @param outputPath - The path to save the index
 * @returns Whether the rebuild was successful
 */
export function rebuildIndex(chunks: Chunk[], params: IndexParams, outputPath: string): Promise<boolean> {
  return indexManager.rebuildIndex(chunks, params, outputPath);
}

/**
 * Utility function to run nearest-neighbour search over an index artifact
 *
 * @param indexPath - Path to the index artifact
 * @param query - The query vector
 * @param k - Number of neighbours to return
 * @param efSearch - Optional search-time breadth
 * @returns The nearest chunks with similarity scores
 */
export function searchHnswIndex(indexPath: string, query: number[], k: number, efSearch?: number): Promise<IndexSearchHit[]> {
  return indexManager.searchHnswIndex(indexPath, query, k, efSearch);
}

/**
 * Utility function to merge multiple indices
 *
 * @param indexPaths - The paths to the indices to merge
 * @param outputPath - The path to save the merged index
 * @param params - The index parameters for the merged index
 * @returns Whether the merge was successful
 */
export function mergeIndices(indexPaths: string[], outputPath: string, params: IndexParams): Promise<boolean> {
  return indexManager.mergeIndices(indexPaths, outputPath, params);
}

/**
 * Utility function to split an index into multiple shards
 *
 * @param indexPath - The path to the index to split
 * @param outputDir - The directory to save the shards
 * @param numShards - The number of shards to create
 * @param params - The index parameters for the shards
 * @returns Whether the split was successful
 */
export function splitIndex(indexPath: string, outputDir: string, numShards: number, params: IndexParams): Promise<boolean> {
  return indexManager.splitIndex(indexPath, outputDir, numShards, params);
}
