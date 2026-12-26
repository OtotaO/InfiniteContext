import { DEFAULT_ANN_THRESHOLD, HierarchicalRetriever } from '../../src/core/HierarchicalRetriever.js';
import { applyMemoryFeedback } from '../../src/core/MemoryLifecycle.js';
import { MemoryManager } from '../../src/core/MemoryManager.js';
import { Chunk } from '../../src/core/types.js';
import { itWithHnsw } from '../hnsw.js';

/** Deterministic pseudo-random vectors. */
function generator(seed: number): (dimension: number) => number[] {
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648 - 0.5;
  };
  return dimension => Array.from({ length: dimension }, next);
}

function vectorChunk(id: string, embedding: number[], weight = 1): Chunk {
  const now = new Date().toISOString();
  return {
    id,
    content: `chunk ${id}`,
    embedding,
    metadata: { id, timestamp: now, domain: 'test', source: 'test', tags: [] },
    summaries: [],
    memory: { weight, lastAccessedAt: now, accessCount: 0, decayRate: 0.01 },
  };
}

// Minimal chunk with a one-hot embedding at `axis` (dimension `dim`).
function oneHotChunk(id: string, axis: number, dim: number, meta: Record<string, unknown> = {}): Chunk {
  const embedding = Array(dim).fill(0);
  embedding[axis] = 1;
  return {
    id,
    content: `chunk ${id}`,
    embedding,
    metadata: {
      id,
      timestamp: new Date().toISOString(),
      domain: 'test',
      source: 'test',
      tags: [],
      ...meta,
    },
    summaries: [],
  } as unknown as Chunk;
}

describe('HierarchicalRetriever approximate episode index', () => {
  const dim = 12;
  const chunks = Array.from({ length: dim }, (_, i) => oneHotChunk(`c${i}`, i, dim));

  itWithHnsw('activates the HNSW index once the episode count crosses the threshold', async () => {
    const exact = new HierarchicalRetriever(chunks, { annThreshold: 1000 });
    await exact.ready();
    expect(exact.usesApproximateEpisodeIndex()).toBe(false);

    const approx = new HierarchicalRetriever(chunks, { annThreshold: 4 });
    await approx.ready();
    expect(approx.usesApproximateEpisodeIndex()).toBe(true);
  });

  itWithHnsw('returns the same top hit as the exact scan for well-separated vectors', async () => {
    const exact = new HierarchicalRetriever(chunks, { annThreshold: 1000 });
    const approx = new HierarchicalRetriever(chunks, { annThreshold: 4 });
    await approx.ready();
    expect(approx.usesApproximateEpisodeIndex()).toBe(true);

    for (const axis of [0, 5, 11]) {
      const query = Array(dim).fill(0);
      query[axis] = 1;

      const exactTop = exact.flatSearch(query, 3).results[0];
      const approxResponse = approx.flatSearch(query, 3);

      expect(approxResponse.results[0].chunk.id).toBe(`c${axis}`);
      expect(approxResponse.results[0].chunk.id).toBe(exactTop.chunk.id);
      // cosine of a one-hot vector with itself is 1.
      expect(approxResponse.results[0].score).toBeCloseTo(1, 5);
    }
  });

  it('falls back to an exact scan when the query dimension does not match', async () => {
    const approx = new HierarchicalRetriever(chunks, { annThreshold: 4 });
    await approx.ready();
    // Wrong-dimension query must not throw; it degrades to the exact path.
    expect(() => approx.flatSearch([1, 0, 0], 3)).not.toThrow();
  });

  describe('routed search with per-trace local indexes', () => {
    // All chunks share one domain/category/trace, so a single large trace forms.
    const sameTrace = Array.from({ length: dim }, (_, i) =>
      oneHotChunk(`t${i}`, i, dim, { category: 'cat', memoryTraceId: 'trace-1' }),
    );

    itWithHnsw('builds a local index for a large trace and matches the exact routed result', async () => {
      const exact = new HierarchicalRetriever(sameTrace, { annThreshold: 1000 });
      const approx = new HierarchicalRetriever(sameTrace, { annThreshold: 4 });
      await approx.ready();

      expect(approx.approximateTraceIndexCount()).toBeGreaterThan(0);

      for (const axis of [1, 6, 10]) {
        const query = Array(dim).fill(0);
        query[axis] = 1;

        const exactTop = exact.search(query, { finalK: 3 }).results[0];
        const approxTop = approx.search(query, { finalK: 3 }).results[0];

        expect(approxTop.chunk.id).toBe(`t${axis}`);
        expect(approxTop.chunk.id).toBe(exactTop.chunk.id);
      }
    });

    it('does not build local trace indexes when no trace is large enough', async () => {
      // Each chunk gets its own trace, so no single trace crosses the threshold.
      const spread = Array.from({ length: dim }, (_, i) =>
        oneHotChunk(`s${i}`, i, dim, { memoryTraceId: `trace-${i}` }),
      );
      const approx = new HierarchicalRetriever(spread, { annThreshold: 4 });
      await approx.ready();

      expect(approx.approximateTraceIndexCount()).toBe(0);
      // Routed search still returns the correct nearest neighbour via exact scan.
      const query = Array(dim).fill(0);
      query[2] = 1;
      expect(approx.search(query, { finalK: 3 }).results[0].chunk.id).toBe('s2');
    });
  });

  describe('with memories of different weight', () => {
    const vectors = generator(3);
    const near = (axis: number, noise: number) => vectors(32).map((value, i) => value * noise + (i === axis ? 1 : 0));
    const query = Array.from({ length: 32 }, (_, i) => (i === 0 ? 1 : 0));
    const others = Array.from({ length: 500 }, (_, i) => vectorChunk(`other${i}`, near(1 + (i % 31), 0.1)));

    itWithHnsw('finds a fresh memory behind many stale ones that are nearer', async () => {
      const stale = Array.from({ length: 60 }, (_, i) => vectorChunk(`stale${i}`, near(0, 0.1), 0.05));
      const fresh = vectorChunk('fresh', near(0, 0.6));
      const retriever = new HierarchicalRetriever([...stale, ...others, fresh], { annThreshold: 100 });
      await retriever.ready();
      expect(retriever.usesApproximateEpisodeIndex()).toBe(true);
      expect(retriever.flatSearch(query, 3).results[0].chunk.id).toBe('fresh');
      expect(retriever.search(query, { finalK: 3 }).results[0].chunk.id).toBe('fresh');
    });

    itWithHnsw('finds a memory whose approval outweighs its distance', async () => {
      const similar = Array.from({ length: 200 }, (_, i) => vectorChunk(`similar${i}`, near(0, 0.6)));
      const approved = vectorChunk('approved', query.map((value, i) => (i === 1 ? 0.85 : value * 0.55)));
      const retriever = new HierarchicalRetriever([...similar, ...others, approved], { annThreshold: 100 });
      await retriever.ready();
      expect(retriever.usesApproximateEpisodeIndex()).toBe(true);
      expect(retriever.flatSearch(query, 3).results.map(({ chunk }) => chunk.id)).not.toContain('approved');
      // Feedback changes the shared chunk without notifying the retriever.
      for (let i = 0; i < 7; i++) applyMemoryFeedback(approved, 'approve');
      expect(retriever.flatSearch(query, 3).results[0].chunk.id).toBe('approved');
    });
  });

  itWithHnsw('finds every memory among many copies of one embedding', async () => {
    const vectors = generator(11);
    const copy = vectors(64);
    const distinct = Array.from({ length: 600 }, (_, i) => vectorChunk(`own${i}`, vectors(64)));
    const copies = Array.from({ length: 900 }, (_, i) => vectorChunk(`copy${i}`, [...copy]));
    const mixed = distinct.flatMap((chunk, i) => [chunk, ...copies.slice(i * 1.5, (i + 1) * 1.5)]);
    const retriever = new HierarchicalRetriever(mixed, { annThreshold: 100 });
    await retriever.ready();
    expect(retriever.usesApproximateEpisodeIndex()).toBe(true);

    const missed = distinct.filter(({ id, embedding }) =>
      !retriever.flatSearch(embedding, 5).results.some(({ chunk }) => chunk.id === id));
    expect(missed).toEqual([]);

    // Removing one copy leaves the others.
    retriever.removeChunk('copy0');
    const rest = retriever.flatSearch(copy, 1000).results.filter(({ chunk }) => chunk.id.startsWith('copy'));
    expect(rest).toHaveLength(899);
  }, 20_000);

  itWithHnsw('finds distinct memories among thousands that are nearly the same', async () => {
    const vectors = generator(13);
    const template = vectors(48);
    const variant = () => vectors(48).map((value, i) => template[i] + value * 0.2);
    const distinct = Array.from({ length: 400 }, (_, i) => vectorChunk(`own${i}`, vectors(48)));
    const mixed = distinct.flatMap((chunk, i) => [
      chunk,
      ...Array.from({ length: 12 }, (_, n) => vectorChunk(`report${i}-${n}`, variant())),
    ]);
    const retriever = new HierarchicalRetriever(mixed, { annThreshold: 100 });
    await retriever.ready();
    expect(retriever.usesApproximateEpisodeIndex()).toBe(true);

    const missed = distinct.filter(({ id, embedding }) => retriever.flatSearch(embedding, 5).results[0].chunk.id !== id);
    // The graph is approximate: allow for 1%.
    expect(missed.length).toBeLessThanOrEqual(4);
  }, 30_000);

  describe('while the graphs are being built', () => {
    const vectors = generator(5);
    const chunks = Array.from({ length: 1000 }, (_, i) => vectorChunk(`b${i}`, vectors(256)));
    const turns = async (count: number) => {
      for (let i = 0; i < count; i++) await new Promise(resolve => setImmediate(resolve));
    };
    /** Turns of the event loop until the graphs are finished, with a check in each. */
    const turnsUntilReady = async (retriever: HierarchicalRetriever, check = () => {}) => {
      let finished = false;
      let count = 0;
      void retriever.ready().then(() => { finished = true; });
      while (!finished) {
        check();
        await turns(1);
        count++;
      }
      return count;
    };

    itWithHnsw('lets other work run', async () => {
      const retriever = new HierarchicalRetriever(chunks, { annThreshold: 100 });
      const count = await turnsUntilReady(retriever);
      expect(retriever.usesApproximateEpisodeIndex()).toBe(true);
      expect(retriever.approximateTraceIndexCount()).toBe(1);
      expect(count).toBeGreaterThan(10);
    }, 20_000);

    itWithHnsw('keeps up with chunks that are added, replaced and removed', async () => {
      const retriever = new HierarchicalRetriever(chunks, { annThreshold: 100 });
      const added = Array.from({ length: 20 }, (_, i) => vectorChunk(`new${i}`, vectors(256)));
      const replaced = Array.from({ length: 20 }, (_, i) => vectorChunk(`b${i * 40}`, vectors(256)));
      for (let i = 0; i < 20; i++) {
        if (i % 5 === 0) await turns(1);
        expect(retriever.addChunk(added[i])).toBe(true);
        expect(retriever.addChunk(replaced[i])).toBe(true);
        expect(retriever.removeChunk(`b${i * 40 + 1}`)).toBe(true);
      }
      expect(retriever.usesApproximateEpisodeIndex()).toBe(false);
      await retriever.ready();
      expect(retriever.usesApproximateEpisodeIndex()).toBe(true);

      const best = (embedding: number[]) => retriever.flatSearch(embedding, 1).results[0];
      for (const { id, embedding } of [...added, ...replaced]) {
        expect(best(embedding).chunk.id).toBe(id);
        expect(retriever.search(embedding, { finalK: 1 }).results[0].chunk.id).toBe(id);
      }
      for (let i = 0; i < 20; i++) {
        expect(best(chunks[i * 40].embedding).score).toBeLessThan(0.9);
        expect(best(chunks[i * 40 + 1].embedding).score).toBeLessThan(0.9);
      }
    }, 20_000);

    itWithHnsw('finds a large batch at once, and lets other work run while it is inserted', async () => {
      const manager = new MemoryManager({ embeddingFunction: async () => vectors(256) });
      const [first, second] = ['first', 'second'].map(name => manager.createBucket({ name, domain: 'test' }));
      first.addChunks(Array.from({ length: DEFAULT_ANN_THRESHOLD }, (_, i) => vectorChunk(`old${i}`, vectors(256))));
      await manager.searchMemory(vectors(256), { mode: 'flat' });
      const retriever = manager['retriever']!;
      await retriever.ready();
      expect(retriever.usesApproximateEpisodeIndex()).toBe(true);

      const batch = Array.from({ length: 1000 }, (_, i) => vectorChunk(`new${i}`, vectors(256)));
      second.addChunks(batch);
      expect(retriever.flatSearch(batch[999].embedding, 1).results[0].chunk.id).toBe('new999');
      expect(await turnsUntilReady(retriever)).toBeGreaterThan(5);
      expect(manager['retriever']).toBe(retriever);
      expect(retriever.flatSearch(batch[999].embedding, 1).results[0].chunk.id).toBe('new999');
      await manager.shutdown();
    }, 30_000);

    describe('and a batch waits to be inserted', () => {
      const addBatch = async () => {
        const retriever = new HierarchicalRetriever(chunks, { annThreshold: 100 });
        await retriever.ready();
        const batch = Array.from({ length: 500 }, (_, i) => vectorChunk(`new${i}`, vectors(256), i % 2 ? 1 : 3));
        batch.forEach(chunk => retriever.addChunk(chunk, true));
        return { retriever, batch };
      };
      const found = (retriever: HierarchicalRetriever, { id, embedding }: Chunk) =>
        [retriever.flatSearch(embedding, 10), retriever.search(embedding, { finalK: 10 })]
          .map(({ results }) => results.filter(({ chunk }) => chunk.id === id).length);

      itWithHnsw('returns each memory once, whatever its weight', async () => {
        const { retriever, batch } = await addBatch();
        const check = () => {
          for (const i of [0, 1, 498, 499]) expect(found(retriever, batch[i])).toEqual([1, 1]);
        };
        // More than a few turns, so that the memories were waiting at first.
        expect(await turnsUntilReady(retriever, check)).toBeGreaterThan(5);
        check();
      }, 20_000);

      itWithHnsw('does not bring back a memory that is erased meanwhile', async () => {
        const { retriever, batch } = await addBatch();
        batch.slice(400).forEach(({ id }) => retriever.removeChunk(id));
        const check = () => expect(found(retriever, batch[499])).toEqual([0, 0]);
        expect(await turnsUntilReady(retriever, check)).toBeGreaterThan(5);
        check();
      }, 20_000);
    });

    itWithHnsw('stops promptly when it is cancelled', async () => {
      const retriever = new HierarchicalRetriever(chunks, { annThreshold: 100 });
      await turns(5);
      retriever.cancel();
      let settled = false;
      void retriever.ready().then(() => { settled = true; });
      await turns(3);
      expect(settled).toBe(true);
      expect(retriever.usesApproximateEpisodeIndex()).toBe(false);
      expect(retriever.flatSearch(chunks[7].embedding, 1).results[0].chunk.id).toBe('b7');
    });

    itWithHnsw('gives a trace that grows large a graph of its own', async () => {
      const inTrace = (trace: string) => (chunk: Chunk) => ({ ...chunk, metadata: { ...chunk.metadata, source: trace } });
      const retriever = new HierarchicalRetriever(chunks.slice(0, 120).map(inTrace('first')), { annThreshold: 100 });
      await retriever.ready();
      expect(retriever.approximateTraceIndexCount()).toBe(1);
      for (const chunk of chunks.slice(200, 310).map(inTrace('second'))) retriever.addChunk(chunk);
      // Not within addChunk, which would block for as long as the build takes.
      expect(retriever.approximateTraceIndexCount()).toBe(1);
      await retriever.ready();
      expect(retriever.approximateTraceIndexCount()).toBe(2);
      expect(retriever.search(chunks[305].embedding, { finalK: 1 }).results[0].chunk.id).toBe('b305');
    });
  });
});
