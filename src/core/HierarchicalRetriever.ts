import { createHash } from 'crypto';
import {
  Chunk,
  HierarchicalSearchResponse,
  HierarchicalSearchResult,
  HierarchyLevel,
  Vector
} from './types.js';
import { hierarchyLabels } from './Bucket.js';
import { cloneChunk } from './ChunkUtils.js';
import { DEFAULT_MEMORY_WEIGHT, effectiveMemoryWeight, weightScore } from './MemoryLifecycle.js';
import { HnswModule, loadHnsw } from '../utils/HnswLoader.js';
import { isRetrievable, isTombstone } from '../utils/MemorySafety.js';

/**
 * Dataset size at/above which the episode scan switches to an approximate
 * (HNSW) index. Below this an exact linear scan is both fast and more accurate,
 * so the ANN overhead isn't worth it.
 */
export const DEFAULT_ANN_THRESHOLD = 2_000;

/** How long building a graph may keep other work waiting before it yields. */
const BUILD_SLICE_MS = 10;

/**
 * Links per point and least search breadth. Many near-identical memories, such as
 * messages that differ in a number, link mostly to each other: with fewer links
 * or a narrower search, everything else becomes hard to reach.
 */
const ANN_LINKS = 32;
const MIN_EF_SEARCH = 400;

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

/**
 * An HNSW graph with one point per distinct embedding. Copies of a point would
 * link mostly to each other, and searches would get stuck among them.
 */
interface AnnIndex {
  index: InstanceType<HnswModule['HierarchicalNSW']>;
  /** The episodes that share the point with label i; empty once they are all removed. */
  episodes: Array<Map<string, Episode>>;
  /** Label of each episode, by its id. */
  labels: Map<string, number>;
  /** Label of each embedding, by its digest. */
  points: Map<string, number>;
  /** Episodes added since the graph was built, scanned exactly until they are inserted. */
  waiting: Map<string, Episode>;
  /** Number of points that have episodes. */
  livePoints: number;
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
 * decay, staleness), read live from the chunks. Expired chunks are dropped before
 * a search, so that they neither attract the routing nor count as candidates.
 */
export class HierarchicalRetriever {
  private episodes = new Map<string, Episode>();
  private aggregates = new Map<string, Aggregate>();
  private domainIds = new Set<string>();
  /** When indexed chunks expire, for those that do. */
  private expiries = new Map<string, number>();
  private readonly annThreshold: number;

  /** undefined until a build needed the native module; null when it is unavailable. */
  private hnsw: HnswModule | null | undefined;
  /**
   * The global graph (id '') and local ones by trace id (IVF+HNSW style): routed
   * search queries only the local graph of each selected trace, which preserves
   * recall far better than post-filtering the global graph.
   */
  private anns = new Map<string, AnnIndex>();
  /** Ids of graphs that cannot be built; their episodes stay on the exact scan. */
  private exactOnly = new Set<string>();
  /** The graph being built, which must not keep episodes that are removed meanwhile. */
  private unfinished?: AnnIndex;
  // Graphs are built in the background; searches use the exact scan until then.
  private annBuilding = false;
  private annReady: Promise<void> = Promise.resolve();
  private annGeneration = 0;

  constructor(chunks: Chunk[] = [], options: { annThreshold?: number } = {}) {
    this.annThreshold = options.annThreshold ?? DEFAULT_ANN_THRESHOLD;
    if (chunks.length > 0) {
      this.rebuild(chunks);
    }
  }

  /** Resolves once the latest build of approximate indexes is finished or cancelled. */
  public async ready(): Promise<void> {
    await this.annReady;
  }

  /** Whether the flat episode scan is currently served by the approximate index. */
  public usesApproximateEpisodeIndex(): boolean {
    return this.anns.has('');
  }

  /** Number of traces large enough to be served by a local approximate index. */
  public approximateTraceIndexCount(): number {
    return this.anns.size - (this.anns.has('') ? 1 : 0);
  }

  /** Stop a build of approximate indexes in progress, when this retriever is no longer needed. */
  public cancel(): void {
    this.annGeneration++;
    this.annBuilding = false;
    this.unfinished = undefined;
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
    this.expiries.clear();
    this.anns.clear();
    this.exactOnly.clear();
    for (const chunk of chunks) {
      if (isIndexable(chunk)) this.insert(chunk);
    }
    this.startAnnBuild();
  }

  /**
   * Incrementally add (or replace) a chunk. Returns false when this retriever
   * should be dropped and rebuilt: the append requires a graph whose native module
   * has not been loaded yet, or the replacement left a graph mostly holes.
   *
   * @param inBatch - Insert the chunk into the graphs in the background, so that
   * a large batch does not keep other work waiting
   */
  public addChunk(chunk: Chunk, inBatch = false): boolean {
    if (!isIndexable(chunk)) {
      return this.removeChunk(chunk.id);
    }
    if (this.hnsw === undefined && !this.annBuilding) {
      const grows = this.episodes.has(chunk.id) ? 0 : 1;
      if (this.episodes.size + grows >= this.annThreshold) {
        return false;
      }
    }

    const healthy = this.removeChunk(chunk.id);
    const episode = this.insert(chunk);
    const ids = ['', episode.traceId];
    for (const id of ids) {
      const ann = this.anns.get(id);
      if (ann && inBatch) {
        ann.waiting.set(episode.id, episode);
      } else if (ann && !annAdd(ann, episode)) {
        this.anns.delete(id);
        this.exactOnly.add(id);
      }
    }
    if (!this.annBuilding && ids.some(id => this.anns.get(id)?.waiting.size || this.isAnnDue(id))) {
      this.startAnnBuild();
    }
    return healthy;
  }

  /** Remove a chunk. Returns false when the indexes should be rebuilt instead. */
  public removeChunk(chunkId: string): boolean {
    const episode = this.episodes.get(chunkId);
    if (!episode) {
      return true;
    }
    this.episodes.delete(chunkId);
    this.expiries.delete(chunkId);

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

    return [this.anns.get(''), this.anns.get(episode.traceId), this.unfinished]
      .map(ann => !ann || annRemove(ann, chunkId))
      .every(healthy => healthy);
  }

  private insert(chunk: Chunk): Episode {
    const ids = deriveIds(chunk);
    const episode: Episode = { id: chunk.id, chunk, norm: normOf(chunk.embedding), traceId: ids.traceId };
    this.episodes.set(episode.id, episode);
    const expiry = Date.parse(chunk.metadata.expiresAt ?? '');
    if (!Number.isNaN(expiry)) this.expiries.set(chunk.id, expiry);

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

  /** Whether there are enough episodes for a graph that does not exist yet. */
  private isAnnDue(id: string): boolean {
    const node = this.aggregates.get(id);
    const isTrace = node?.level === HierarchyLevel.MEMORY_TRACE;
    const size = id === '' ? this.episodes.size : isTrace ? node.children.size : 0;
    return size >= this.annThreshold && !this.anns.has(id) && !this.exactOnly.has(id);
  }

  /** Build the graphs that are due in the background, replacing any build in progress. */
  private startAnnBuild(): void {
    this.cancel();
    if (this.hnsw === null || this.episodes.size < this.annThreshold) return;
    this.annBuilding = true;
    this.annReady = this.buildAnnIndexes(this.annGeneration);
  }

  /**
   * Build approximate (HNSW) indexes for sub-linear retrieval:
   *  - one global episode index for {@link flatSearch}, and
   *  - one local index per trace large enough to warrant it, for routed search
   *    (IVF+HNSW: route to the trace, then search its local graph).
   *
   * Stays on the exact scan when the native module is unavailable. A build stops
   * when the generation changes: it was cancelled or replaced by a newer one.
   */
  private async buildAnnIndexes(generation: number): Promise<void> {
    const hnsw = await loadHnsw();
    if (generation !== this.annGeneration) return;
    this.hnsw = hnsw;

    const nextDue = () =>
      [...this.anns.keys()].find(id => this.anns.get(id)!.waiting.size > 0) ??
      ['', ...this.aggregates.keys()].find(id => this.isAnnDue(id));
    for (let id = hnsw ? nextDue() : undefined; id !== undefined; id = nextDue()) {
      const ann = this.anns.get(id);
      await (ann ? this.insertWaiting(ann, id, generation) : this.buildAnn(hnsw!, id, generation));
      if (generation !== this.annGeneration) return;
    }
    this.annBuilding = false;
  }

  /** Build one graph in slices, so that other work gets its turn. */
  private async buildAnn(hnsw: HnswModule, id: string, generation: number): Promise<void> {
    const trace = this.aggregates.get(id);
    const ids = trace ? trace.children : this.episodes;
    const ann = makeAnnIndex(hnsw, trace ? [trace] : this.domains(), ids.size);
    this.unfinished = ann;

    let sliceEnd = Date.now() + BUILD_SLICE_MS;
    // Iterating over the live ids also visits episodes that are added meanwhile.
    for (const episodeId of ids.keys()) {
      if (!ann || !annAdd(ann, this.episodes.get(episodeId)!)) {
        this.unfinished = undefined;
        this.exactOnly.add(id);
        return;
      }
      if (Date.now() >= sliceEnd) {
        await new Promise(resolve => setImmediate(resolve));
        if (generation !== this.annGeneration) return;
        sliceEnd = Date.now() + BUILD_SLICE_MS;
      }
    }
    this.unfinished = undefined;
    // A trace that was emptied and created again needs a graph of its own.
    if (ann && this.aggregates.get(id) === trace) this.anns.set(id, ann);
  }

  /** Insert the episodes added to a graph in use, in slices like {@link buildAnn}. */
  private async insertWaiting(ann: AnnIndex, id: string, generation: number): Promise<void> {
    let sliceEnd = Date.now() + BUILD_SLICE_MS;
    for (const [episodeId, episode] of ann.waiting) {
      if (!annAdd(ann, episode)) {
        this.anns.delete(id);
        this.exactOnly.add(id);
        return;
      }
      ann.waiting.delete(episodeId);
      if (Date.now() >= sliceEnd) {
        await new Promise(resolve => setImmediate(resolve));
        if (generation !== this.annGeneration) return;
        sliceEnd = Date.now() + BUILD_SLICE_MS;
      }
    }
  }

  private dropExpired(now: Date): void {
    let healthy = true;
    for (const [id, expiry] of this.expiries) {
      if (expiry <= now.getTime() && !this.removeChunk(id)) healthy = false;
    }
    if (!healthy) {
      this.anns.clear();
      this.startAnnBuild();
    }
  }

  /** Route top-down: best domains, then categories, then traces, then episodes. */
  public search(queryVector: Vector, options: HierarchicalRetrieverOptions = {}): HierarchicalSearchResponse {
    const episodeK = options.episodeK ?? 10;
    const counts = { ...LEVEL_ZERO_COUNTS };
    const query = { vector: queryVector, norm: normOf(queryVector), now: new Date() };
    this.dropExpired(query.now);

    const domainNodes = this.domains();
    counts[HierarchyLevel.DOMAIN] = domainNodes.length;
    const domains = topAggregates(domainNodes, query, options.domainK ?? 3);
    const categories = this.route(domains, query, options.categoryK ?? 3, counts);
    const traces = this.route(categories, query, options.traceK ?? 3, counts);

    const results = traces
      .flatMap(({ node: trace }) => {
        counts[HierarchyLevel.EPISODE] += trace.children.size;
        const local = this.anns.get(trace.id);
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
    this.dropExpired(query.now);
    const ann = this.anns.get('');
    const scored = ann
      ? annTop(ann, query, k)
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

function topEpisodes(episodes: Iterable<Episode>, query: Query, k: number): Array<Scored<Episode>> {
  const scored: Array<Scored<Episode>> = [];
  for (const episode of episodes) {
    const result = scoreEpisode(episode, query);
    if (result) scored.push(result);
  }
  return top(scored, k);
}

/** Whether the memory's weight can exceed the default, now or as time passes. */
function mayOutweighDefault({ chunk: { memory } }: Episode): boolean {
  return memory !== undefined && (memory.weight > DEFAULT_MEMORY_WEIGHT || memory.decayRate < 0);
}

/**
 * Approximate top-K over an HNSW index. The graph ranks by similarity alone, so
 * the candidates are widened until lifecycle weights cannot bring in another
 * memory. Falls back to an exact scan of the same episodes when that takes too
 * many candidates, the query dimension differs or the native query throws.
 */
function annTop(ann: AnnIndex, query: Query, k: number): Array<Scored<Episode>> {
  const inserted = ann.episodes.flatMap(shared => [...shared.values()]);
  const waiting = [...ann.waiting.values()];
  const episodes = [...inserted, ...waiting];
  if (query.vector.length === ann.dimension && query.norm > 0 && episodes.length > 0) {
    try {
      const vector = Array.from(query.vector);
      const heavy = topEpisodes([...inserted.filter(mayOutweighDefault), ...waiting], query, k);
      let limit = Math.min(Math.max(k * 4, 50), ann.livePoints);
      do {
        ann.index.setEf(Math.max(limit * 2, MIN_EF_SEARCH));
        const { neighbors, distances } = ann.index.searchKnn(vector, limit);
        const near = neighbors.flatMap(label => [...ann.episodes[label].values()]).filter(episode => !mayOutweighDefault(episode));
        const results = top([...heavy, ...topEpisodes(near, query, k)], k);
        // An unseen memory is no more similar than the last neighbor, and its
        // weight of at most 1 can only lower that.
        const unseen = 1 - distances[distances.length - 1];
        if (neighbors.length === ann.livePoints || (results.length >= k && results[k - 1].score >= unseen)) {
          return results;
        }
        limit *= 2;
      } while (limit * 8 <= ann.livePoints);
    } catch {
      // Fall through to the exact scan.
    }
  }
  return topEpisodes(episodes, query, k);
}

/** An empty graph for the embeddings below some nodes, or undefined if their sizes differ. */
function makeAnnIndex(hnsw: HnswModule, nodes: Aggregate[], capacity: number): AnnIndex | undefined {
  const [dimension, ...others] = new Set(nodes.flatMap(node => Array.from(node.sums.keys())));
  if (dimension === undefined || others.length > 0) return undefined;
  try {
    const index = new hnsw.HierarchicalNSW('cosine', dimension);
    index.initIndex(capacity, ANN_LINKS, 200);
    return { index, episodes: [], labels: new Map(), points: new Map(), waiting: new Map(), livePoints: 0, dimension };
  } catch {
    return undefined;
  }
}

/** Add an episode, growing capacity as needed. Returns false on any native error. */
function annAdd(ann: AnnIndex, episode: Episode): boolean {
  const { embedding } = episode.chunk;
  if (embedding.length !== ann.dimension) {
    return false;
  }
  try {
    // The graph stores 32-bit floats, so that is what makes points identical.
    const digest = createHash('sha256').update(Float32Array.from(embedding)).digest('base64');
    let label = ann.points.get(digest);
    if (label === undefined) {
      label = ann.episodes.length;
      const capacity = ann.index.getMaxElements();
      if (label >= capacity) {
        ann.index.resizeIndex(Math.max(capacity * 2, 1));
      }
      ann.index.addPoint(Array.from(embedding), label);
      ann.points.set(digest, label);
      ann.episodes.push(new Map());
      ann.livePoints++;
    } else if (ann.episodes[label].size === 0) {
      ann.index.unmarkDelete(label);
      ann.livePoints++;
    }
    ann.episodes[label].set(episode.id, episode);
    ann.labels.set(episode.id, label);
    return true;
  } catch {
    return false;
  }
}

/** Remove an episode. Returns false once the graph is mostly holes or on a native error. */
function annRemove(ann: AnnIndex, episodeId: string): boolean {
  ann.waiting.delete(episodeId);
  const label = ann.labels.get(episodeId);
  if (label === undefined) {
    return true;
  }
  ann.labels.delete(episodeId);
  ann.episodes[label].delete(episodeId);
  if (ann.episodes[label].size === 0) {
    ann.livePoints--;
    try {
      ann.index.markDelete(label);
    } catch {
      return false;
    }
  }
  return ann.livePoints * 2 >= ann.episodes.length;
}

function deriveIds(chunk: Chunk): {
  domain: string; category: string; trace: string;
  domainId: string; categoryId: string; traceId: string;
} {
  const domain = chunk.metadata.domain || 'default';
  const { category, trace } = hierarchyLabels(chunk);
  // encodeURIComponent throws on half a surrogate pair, as left by cutting text inside an emoji.
  const makeId = (level: HierarchyLevel, parts: string[]) =>
    `${level}:${parts.map(part => encodeURIComponent(part.replace(/\p{Cs}/gu, '\ufffd'))).join('/')}`;

  return {
    domain, category, trace,
    domainId: makeId(HierarchyLevel.DOMAIN, [domain]),
    categoryId: makeId(HierarchyLevel.CATEGORY, [domain, category]),
    traceId: makeId(HierarchyLevel.MEMORY_TRACE, [domain, category, trace]),
  };
}
