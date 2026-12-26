import {
  Chunk,
  HierarchicalSearchResponse,
  HierarchicalSearchResult,
  HierarchyLevel,
  Vector
} from './types.js';
import { hierarchyLabels } from './Bucket.js';
import { cloneChunk } from './ChunkUtils.js';
import { effectiveMemoryWeight, weightScore } from './MemoryLifecycle.js';
import { HnswModule, loadHnsw } from '../utils/HnswLoader.js';
import { isRetrievable, isTombstone } from '../utils/MemorySafety.js';

/**
 * Dataset size at/above which the episode scan switches to an approximate
 * (HNSW) index. Below this an exact linear scan is both fast and more accurate,
 * so the ANN overhead isn't worth it.
 */
export const DEFAULT_ANN_THRESHOLD = 2_000;

export interface HierarchicalRetrieverOptions {
  domainK?: number;
  categoryK?: number;
  traceK?: number;
  episodeK?: number;
  finalK?: number;
}

/** A leaf of the hierarchy. The chunk is shared with its bucket, never mutated. */
interface Episode {
  id: string;
  chunk: Chunk;
  norm: number;
  traceId: string;
}

/**
 * A domain, category or trace. Its position is the sum of the embeddings below
 * it (same direction as their average), kept per dimension so that chunks from
 * different embedding models never mix.
 */
interface Aggregate {
  id: string;
  level: HierarchyLevel;
  label: string;
  parentId?: string;
  children: Set<string>;
  sums: Map<number, { sum: number[]; count: number }>;
}

interface AnnIndex {
  index: InstanceType<HnswModule['HierarchicalNSW']>;
  /** Label i corresponds to episodes[i]; removed episodes leave a hole. */
  episodes: Array<Episode | undefined>;
  labels: Map<string, number>;
  dimension: number;
}

interface Scored<T> {
  node: T;
  score: number;
}

const LEVEL_ZERO_COUNTS: Record<HierarchyLevel, number> = {
  [HierarchyLevel.DOMAIN]: 0,
  [HierarchyLevel.CATEGORY]: 0,
  [HierarchyLevel.MEMORY_TRACE]: 0,
  [HierarchyLevel.EPISODE]: 0
};

/**
 * Builds H-MEM style positional indexes and performs routed, top-down retrieval.
 *
 * Episode scores are cosine similarity weighted by memory lifecycle (feedback,
 * decay, staleness), read live from the chunks. Expired and erased chunks are
 * skipped at query time.
 */
export class HierarchicalRetriever {
  private episodes = new Map<string, Episode>();
  private aggregates = new Map<string, Aggregate>();
  private domainIds = new Set<string>();
  private readonly annThreshold: number;

  /** undefined until a build needed the native module; null when it is unavailable. */
  private hnsw: HnswModule | null | undefined;
  private episodeAnn: AnnIndex | null = null;
  /**
   * Per-trace local HNSW graphs (IVF+HNSW style): routed search queries only the
   * local graph of each selected trace, which preserves recall far better than
   * post-filtering a single global graph against a small routed subset.
   */
  private traceAnn: Map<string, AnnIndex> = new Map();
  /** Ids ('' for the global graph) that cannot be indexed and stay on the exact scan. */
  private exactOnly = new Set<string>();
  private annBuilding = false;
  // The ANN graphs are built asynchronously (native module loaded via dynamic
  // import); search uses the exact scan until they are ready.
  private annReady: Promise<void> = Promise.resolve();
  private annGeneration = 0;

  constructor(chunks: Chunk[] = [], options: { annThreshold?: number } = {}) {
    this.annThreshold = options.annThreshold ?? DEFAULT_ANN_THRESHOLD;
    if (chunks.length > 0) {
      this.rebuild(chunks);
    }
  }

  /** Resolves once the approximate index build for the latest rebuild settles. */
  public async ready(): Promise<void> {
    await this.annReady;
  }

  /** Whether the flat episode scan is currently served by the approximate index. */
  public usesApproximateEpisodeIndex(): boolean {
    return this.episodeAnn !== null;
  }

  /** Number of traces large enough to be served by a local approximate index. */
  public approximateTraceIndexCount(): number {
    return this.traceAnn.size;
  }

  /** Whether the index is empty or holds embeddings of the given size. */
  public accepts(dimension: number): boolean {
    if (this.episodes.size === 0) return true;
    return this.domains().some(domain => domain.sums.has(dimension));
  }

  public rebuild(chunks: Chunk[]): void {
    this.episodes.clear();
    this.aggregates.clear();
    this.domainIds.clear();
    this.episodeAnn = null;
    this.traceAnn = new Map();
    this.exactOnly.clear();
    for (const chunk of chunks) {
      if (isIndexable(chunk)) this.insert(chunk);
    }

    const generation = ++this.annGeneration;
    this.annBuilding = this.episodes.size >= this.annThreshold && this.hnsw !== null;
    this.annReady = this.annBuilding ? this.buildAnnIndexes(generation) : Promise.resolve();
  }

  /**
   * Incrementally add (or replace) a chunk. Returns false when the append would
   * require an ANN graph whose native module has not been loaded yet: the caller
   * should then do a full rebuild, which loads it.
   */
  public addChunk(chunk: Chunk): boolean {
    if (!isIndexable(chunk)) {
      this.removeChunk(chunk.id);
      return true;
    }
    if (this.hnsw === undefined && !this.annBuilding) {
      const grows = this.episodes.has(chunk.id) ? 0 : 1;
      if (this.episodes.size + grows >= this.annThreshold) {
        return false;
      }
    }

    const episode = this.insert(chunk);
    if (this.hnsw && !this.annBuilding) {
      this.extendAnn(this.hnsw, episode);
    }
    return true;
  }

  /** Remove a chunk. Returns false when the indexes should be rebuilt instead. */
  public removeChunk(chunkId: string): boolean {
    const episode = this.episodes.get(chunkId);
    if (!episode) {
      return true;
    }
    this.episodes.delete(chunkId);

    let childId = chunkId;
    let node = this.aggregates.get(episode.traceId);
    while (node) {
      const { embedding } = episode.chunk;
      const position = node.sums.get(embedding.length);
      if (position && --position.count > 0) {
        for (let i = 0; i < embedding.length; i++) position.sum[i] -= embedding[i];
      } else {
        node.sums.delete(embedding.length);
      }

      const child = this.aggregates.get(childId);
      if (!child || child.sums.size === 0) {
        node.children.delete(childId);
        this.aggregates.delete(childId);
      }
      if (!node.parentId && node.sums.size === 0) {
        this.aggregates.delete(node.id);
        this.domainIds.delete(node.id);
      }
      childId = node.id;
      node = node.parentId ? this.aggregates.get(node.parentId) : undefined;
    }

    const globalHealthy = !this.episodeAnn || annRemove(this.episodeAnn, chunkId);
    const local = this.traceAnn.get(episode.traceId);
    const localHealthy = !local || annRemove(local, chunkId);
    return globalHealthy && localHealthy;
  }

  private insert(chunk: Chunk): Episode {
    if (this.episodes.has(chunk.id)) {
      this.removeChunk(chunk.id);
    }

    const ids = deriveIds(chunk);
    const episode: Episode = { id: chunk.id, chunk, norm: normOf(chunk.embedding), traceId: ids.traceId };
    this.episodes.set(episode.id, episode);

    this.extendAggregate(ids.domainId, HierarchyLevel.DOMAIN, ids.domain, undefined, ids.categoryId, chunk.embedding);
    this.extendAggregate(ids.categoryId, HierarchyLevel.CATEGORY, ids.category, ids.domainId, ids.traceId, chunk.embedding);
    this.extendAggregate(ids.traceId, HierarchyLevel.MEMORY_TRACE, ids.trace, ids.categoryId, chunk.id, chunk.embedding);
    return episode;
  }

  private extendAggregate(
    id: string,
    level: HierarchyLevel,
    label: string,
    parentId: string | undefined,
    childId: string,
    embedding: Vector
  ): void {
    let node = this.aggregates.get(id);
    if (!node) {
      node = { id, level, label, parentId, children: new Set(), sums: new Map() };
      this.aggregates.set(id, node);
      if (!parentId) this.domainIds.add(id);
    }
    node.children.add(childId);

    const position = node.sums.get(embedding.length);
    if (position) {
      for (let i = 0; i < embedding.length; i++) position.sum[i] += embedding[i];
      position.count += 1;
    } else {
      node.sums.set(embedding.length, { sum: Array.from(embedding), count: 1 });
    }
  }

  private domains(): Aggregate[] {
    return Array.from(this.domainIds, id => this.aggregates.get(id)!);
  }

  private episodesOf(trace: Aggregate): Episode[] {
    return Array.from(trace.children, id => this.episodes.get(id)).filter((episode): episode is Episode => !!episode);
  }

  /**
   * Build approximate (HNSW) indexes for sub-linear retrieval:
   *  - one global episode index for {@link flatSearch}, and
   *  - one local index per trace large enough to warrant it, for routed search
   *    (IVF+HNSW: route to the trace, then search its local graph).
   *
   * Stays on the exact scan when the native module is unavailable or embeddings
   * have an inconsistent dimension. A generation guard prevents a slow load from
   * clobbering a newer rebuild. Everything after the load is synchronous, so
   * episodes appended meanwhile are included.
   */
  private async buildAnnIndexes(generation: number): Promise<void> {
    const hnsw = await loadHnsw();
    if (generation !== this.annGeneration) {
      return;
    }
    this.hnsw = hnsw;
    this.annBuilding = false;
    if (!hnsw) {
      return;
    }

    this.buildGlobalAnn(hnsw);
    for (const node of this.aggregates.values()) {
      if (node.level === HierarchyLevel.MEMORY_TRACE) this.buildTraceAnn(hnsw, node);
    }
  }

  private buildGlobalAnn(hnsw: HnswModule): void {
    if (this.episodes.size < this.annThreshold || this.exactOnly.has('')) return;
    this.episodeAnn = makeAnnIndex(hnsw, Array.from(this.episodes.values()));
    if (!this.episodeAnn) this.exactOnly.add('');
  }

  private buildTraceAnn(hnsw: HnswModule, trace: Aggregate): void {
    if (trace.children.size < this.annThreshold || this.exactOnly.has(trace.id)) return;
    const local = makeAnnIndex(hnsw, this.episodesOf(trace));
    if (local) {
      this.traceAnn.set(trace.id, local);
    } else {
      this.exactOnly.add(trace.id);
    }
  }

  /** Keep the graphs in sync with an appended episode, creating those that became due. */
  private extendAnn(hnsw: HnswModule, episode: Episode): void {
    if (!this.episodeAnn) {
      this.buildGlobalAnn(hnsw);
    } else if (!annAdd(this.episodeAnn, episode)) {
      this.episodeAnn = null;
      this.exactOnly.add('');
    }

    const local = this.traceAnn.get(episode.traceId);
    if (!local) {
      this.buildTraceAnn(hnsw, this.aggregates.get(episode.traceId)!);
    } else if (!annAdd(local, episode)) {
      this.traceAnn.delete(episode.traceId);
      this.exactOnly.add(episode.traceId);
    }
  }

  /** Route top-down: best domains, then categories, then traces, then episodes. */
  public search(queryVector: Vector, options: HierarchicalRetrieverOptions = {}): HierarchicalSearchResponse {
    const episodeK = options.episodeK ?? 10;
    const counts = { ...LEVEL_ZERO_COUNTS };
    const query = { vector: queryVector, norm: normOf(queryVector), now: new Date() };

    const domainNodes = this.domains();
    counts[HierarchyLevel.DOMAIN] = domainNodes.length;
    const domains = topAggregates(domainNodes, query, options.domainK ?? 3);
    const categories = this.route(domains, query, options.categoryK ?? 3, counts);
    const traces = this.route(categories, query, options.traceK ?? 3, counts);

    const results = traces
      .flatMap(({ node: trace }) => {
        counts[HierarchyLevel.EPISODE] += trace.children.size;
        const local = this.traceAnn.get(trace.id);
        return local ? annTop(local, query, episodeK) : topEpisodes(this.episodesOf(trace), query, episodeK);
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, options.finalK ?? episodeK)
      .map(scored => this.toResult(scored, query));

    return {
      results,
      stats: {
        mode: 'hierarchical',
        flatCandidateCount: this.episodes.size,
        routedCandidateCount: Object.values(counts).reduce((sum, count) => sum + count, 0),
        candidatesByLevel: counts
      }
    };
  }

  /** Search every episode, ignoring the hierarchy. */
  public flatSearch(queryVector: Vector, k: number = 10): HierarchicalSearchResponse {
    const query = { vector: queryVector, norm: normOf(queryVector), now: new Date() };
    const scored = this.episodeAnn
      ? annTop(this.episodeAnn, query, k)
      : topEpisodes(this.episodes.values(), query, k);

    return {
      results: scored.map(result => this.toResult(result, query)),
      stats: {
        mode: 'flat',
        flatCandidateCount: this.episodes.size,
        routedCandidateCount: this.episodes.size,
        candidatesByLevel: {
          ...LEVEL_ZERO_COUNTS,
          [HierarchyLevel.EPISODE]: this.episodes.size
        }
      }
    };
  }

  private route(
    parents: Array<Scored<Aggregate>>,
    query: Query,
    k: number,
    counts: Record<HierarchyLevel, number>
  ): Array<Scored<Aggregate>> {
    const children = parents
      .flatMap(({ node }) => Array.from(node.children, id => this.aggregates.get(id)))
      .filter((node): node is Aggregate => !!node);
    if (children.length > 0) {
      counts[children[0].level] += children.length;
    }
    return topAggregates(children, query, k * Math.max(1, parents.length));
  }

  private toResult({ node: episode, score }: Scored<Episode>, query: Query): HierarchicalSearchResult {
    const path: HierarchicalSearchResult['path'] = [{
      id: episode.id,
      label: episode.chunk.content.slice(0, 80) || episode.id,
      level: HierarchyLevel.EPISODE,
      score: cosine(query, episode.chunk.embedding, episode.norm) ?? 0
    }];
    let node = this.aggregates.get(episode.traceId);
    while (node) {
      path.unshift({ id: node.id, label: node.label, level: node.level, score: aggregateScore(node, query) ?? 0 });
      node = node.parentId ? this.aggregates.get(node.parentId) : undefined;
    }

    const chunk = cloneChunk(episode.chunk);
    chunk.metadata.parentId = episode.traceId;
    chunk.hierarchy = {
      level: HierarchyLevel.EPISODE,
      parentId: episode.traceId,
      childIds: [],
      path: path.map(step => step.id)
    };
    return { chunk, score, path };
  }
}

interface Query {
  vector: Vector;
  norm: number;
  now: Date;
}

/** Erased chunks and chunks without a usable embedding cannot be ranked. */
function isIndexable(chunk: Chunk): boolean {
  return !isTombstone(chunk) && normOf(chunk.embedding) > 0;
}

function normOf(vector: Vector): number {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i] * vector[i];
  return Math.sqrt(sum);
}

/** Cosine similarity, or undefined when the vectors cannot be compared. */
function cosine(query: Query, vector: Vector, norm: number): number | undefined {
  if (query.vector.length !== vector.length || !(query.norm > 0) || !(norm > 0)) return undefined;
  let dot = 0;
  for (let i = 0; i < vector.length; i++) dot += query.vector[i] * vector[i];
  return dot / (query.norm * norm);
}

function aggregateScore(node: Aggregate, query: Query): number | undefined {
  const position = node.sums.get(query.vector.length);
  return position && cosine(query, position.sum, normOf(position.sum));
}

function top<T>(scored: Array<Scored<T>>, k: number): Array<Scored<T>> {
  return scored.sort((a, b) => b.score - a.score).slice(0, Math.max(0, k));
}

function topAggregates(nodes: Aggregate[], query: Query, k: number): Array<Scored<Aggregate>> {
  // A group whose embeddings cancel out has no direction, but may still hold
  // the best episode: rank it neutrally instead of dropping it.
  const scored = nodes
    .filter(node => node.sums.has(query.vector.length))
    .map(node => ({ node, score: aggregateScore(node, query) ?? 0 }));
  return top(scored, k);
}

function scoreEpisode(episode: Episode, query: Query): Scored<Episode> | undefined {
  if (!isRetrievable(episode.chunk, query.now)) return undefined;
  const similarity = cosine(query, episode.chunk.embedding, episode.norm);
  return similarity === undefined
    ? undefined
    : { node: episode, score: weightScore(similarity, effectiveMemoryWeight(episode.chunk, query.now)) };
}

function topEpisodes(episodes: Iterable<Episode | undefined>, query: Query, k: number): Array<Scored<Episode>> {
  const scored: Array<Scored<Episode>> = [];
  for (const episode of episodes) {
    const result = episode && scoreEpisode(episode, query);
    if (result) scored.push(result);
  }
  return top(scored, k);
}

/**
 * Approximate top-K over an HNSW index, over-fetching so that lifecycle weights
 * can reorder candidates. Falls back to an exact scan of the same episodes when
 * the query dimension differs, the native query throws, or lifecycle filtering
 * leaves too few results.
 */
function annTop(ann: AnnIndex, query: Query, k: number): Array<Scored<Episode>> {
  const limit = Math.min(Math.max(k * 4, 50), ann.labels.size);
  if (query.vector.length === ann.dimension && query.norm > 0 && limit > 0) {
    try {
      ann.index.setEf(Math.max(limit * 2, 100));
      const { neighbors } = ann.index.searchKnn(Array.from(query.vector), limit);
      const results = topEpisodes(neighbors.map(label => ann.episodes[label]), query, k);
      if (results.length >= Math.min(k, ann.labels.size)) {
        return results;
      }
    } catch {
      // Fall through to the exact scan.
    }
  }
  return topEpisodes(ann.episodes, query, k);
}

function makeAnnIndex(hnsw: HnswModule, episodes: Episode[]): AnnIndex | null {
  const dimension = episodes[0]?.chunk.embedding.length ?? 0;
  if (dimension === 0 || episodes.some(episode => episode.chunk.embedding.length !== dimension)) {
    return null;
  }

  try {
    const index = new hnsw.HierarchicalNSW('cosine', dimension);
    index.initIndex(episodes.length, 16, 200);
    const ann: AnnIndex = { index, episodes: [], labels: new Map(), dimension };
    return episodes.every(episode => annAdd(ann, episode)) ? ann : null;
  } catch {
    return null;
  }
}

/** Add an episode, growing capacity as needed. Returns false on any native error. */
function annAdd(ann: AnnIndex, episode: Episode): boolean {
  if (episode.chunk.embedding.length !== ann.dimension) {
    return false;
  }
  try {
    const capacity = ann.index.getMaxElements();
    if (ann.episodes.length >= capacity) {
      ann.index.resizeIndex(Math.max(capacity * 2, 1));
    }
    const label = ann.episodes.length;
    ann.index.addPoint(Array.from(episode.chunk.embedding), label);
    ann.episodes.push(episode);
    ann.labels.set(episode.id, label);
    return true;
  } catch {
    return false;
  }
}

/** Remove an episode. Returns false once the graph is mostly holes or on a native error. */
function annRemove(ann: AnnIndex, episodeId: string): boolean {
  const label = ann.labels.get(episodeId);
  if (label === undefined) {
    return true;
  }
  ann.labels.delete(episodeId);
  ann.episodes[label] = undefined;
  try {
    ann.index.markDelete(label);
  } catch {
    return false;
  }
  return ann.labels.size * 2 >= ann.episodes.length;
}

function deriveIds(chunk: Chunk): {
  domain: string; category: string; trace: string;
  domainId: string; categoryId: string; traceId: string;
} {
  const domain = chunk.metadata.domain || 'default';
  const { category, trace } = hierarchyLabels(chunk);
  const makeId = (level: HierarchyLevel, parts: string[]) =>
    `${level}:${parts.map(part => encodeURIComponent(part)).join('/')}`;

  return {
    domain, category, trace,
    domainId: makeId(HierarchyLevel.DOMAIN, [domain]),
    categoryId: makeId(HierarchyLevel.CATEGORY, [domain, category]),
    traceId: makeId(HierarchyLevel.MEMORY_TRACE, [domain, category, trace]),
  };
}
