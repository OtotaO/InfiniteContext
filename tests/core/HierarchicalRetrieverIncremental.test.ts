import { HierarchicalRetriever } from '../../src/core/HierarchicalRetriever.js';
import { Chunk, DeletionStatus } from '../../src/core/types.js';
import { itWithHnsw } from '../hnsw.js';

const DIM = 12;

// Fresh chunk each call (both rebuild and addChunk mutate metadata/hierarchy, so
// the two retrievers under comparison must not share chunk objects).
function makeChunk(i: number): Chunk {
  const embedding = Array(DIM).fill(0);
  embedding[i % DIM] = 1;
  embedding[(i * 5 + 1) % DIM] += 0.4; // a little variety so scores are distinct
  return {
    id: `c${i}`,
    content: `content ${i}`,
    embedding,
    metadata: {
      id: `c${i}`,
      timestamp: new Date().toISOString(),
      domain: i % 2 === 0 ? 'd0' : 'd1',
      source: `trace${i % 3}`,
      tags: [`cat${i % 4}`],
    },
    summaries: [],
  } as unknown as Chunk;
}

function ids(results: { chunk: Chunk }[]): string[] {
  return results.map(r => r.chunk.id);
}

describe('HierarchicalRetriever incremental addChunk', () => {
  const n = 12;

  it('produces identical results to a full rebuild (exact mode)', () => {
    const full = new HierarchicalRetriever(
      Array.from({ length: n }, (_, i) => makeChunk(i)),
      { annThreshold: 1000 },
    );

    const incremental = new HierarchicalRetriever([], { annThreshold: 1000 });
    for (let i = 0; i < n; i++) {
      expect(incremental.addChunk(makeChunk(i))).toBe(true);
    }

    for (const axis of [0, 3, 7, 11]) {
      const query = Array(DIM).fill(0);
      query[axis] = 1;

      // Routed hierarchical search and flat search must match exactly.
      expect(ids(incremental.search(query, { finalK: 6 }).results))
        .toEqual(ids(full.search(query, { finalK: 6 }).results));
      expect(ids(incremental.flatSearch(query, 6).results))
        .toEqual(ids(full.flatSearch(query, 6).results));
    }
  });

  it('signals a needed rebuild when an append would cross the ANN threshold', () => {
    const retriever = new HierarchicalRetriever([], { annThreshold: 4 });
    // First three appends are absorbed incrementally...
    expect(retriever.addChunk(makeChunk(0))).toBe(true);
    expect(retriever.addChunk(makeChunk(1))).toBe(true);
    expect(retriever.addChunk(makeChunk(2))).toBe(true);
    // ...the fourth would require creating the global ANN graph, so defer.
    expect(retriever.addChunk(makeChunk(3))).toBe(false);
  });

  itWithHnsw('keeps an existing ANN graph in sync across incremental appends', async () => {
    // Build a retriever over a large single trace so the ANN graphs exist...
    const base = Array.from({ length: 8 }, (_, i) => {
      const c = makeChunk(i);
      (c.metadata as any).domain = 'd';
      (c.metadata as any).source = 'one-trace';
      (c.metadata as any).tags = ['cat'];
      return c;
    });
    const retriever = new HierarchicalRetriever(base, { annThreshold: 4 });
    await retriever.ready();
    expect(retriever.usesApproximateEpisodeIndex()).toBe(true);

    // ...then append more episodes into the same (existing) graphs.
    for (let i = 8; i < 12; i++) {
      const c = makeChunk(i);
      (c.metadata as any).domain = 'd';
      (c.metadata as any).source = 'one-trace';
      (c.metadata as any).tags = ['cat'];
      expect(retriever.addChunk(c)).toBe(true);
    }

    // A query matching one of the appended episodes should retrieve it.
    const target = Array(DIM).fill(0);
    target[10 % DIM] = 1;
    target[(10 * 5 + 1) % DIM] = 0.4;
    const hit = retriever.flatSearch(target, 3).results[0];
    expect(hit.chunk.id).toBe('c10');
  });

  itWithHnsw('erases many copies of one memory about as fast as it added them', async () => {
    const copies = Array.from({ length: 20_000 }, (_, i) => ({ ...makeChunk(0), id: `copy${i}` }));
    const retriever = new HierarchicalRetriever(Array.from({ length: n }, (_, i) => makeChunk(i)), { annThreshold: 4 });
    await retriever.ready();
    expect(retriever.usesApproximateEpisodeIndex()).toBe(true);

    const start = performance.now();
    copies.forEach(copy => retriever.addChunk(copy));
    const added = performance.now();
    copies.forEach(({ id }) => retriever.removeChunk(id));
    const removed = performance.now();
    // Removing takes a fraction of the time, unless each removal goes through all other copies.
    expect(removed - added).toBeLessThan(5 * (added - start));
    expect(ids(retriever.flatSearch(makeChunk(0).embedding, 100).results)).toHaveLength(n);
  }, 60_000);

  describe('when a graph becomes mostly holes', () => {
    // Every version has an embedding of its own, unlike those of makeChunk.
    const version = (i: number, n: number): Chunk => ({
      ...makeChunk(i),
      embedding: Array.from({ length: DIM }, (_, d) => Math.sin(1 + i + 7 * n + d * d)),
    });
    const build = async () => {
      const retriever = new HierarchicalRetriever(Array.from({ length: 10 }, (_, i) => version(i, 0)), { annThreshold: 4 });
      await retriever.ready();
      expect(retriever.usesApproximateEpisodeIndex()).toBe(true);
      return retriever;
    };

    itWithHnsw('asks for a rebuild after enough replaced embeddings', async () => {
      const retriever = await build();
      const healthy = Array.from({ length: 12 }, (_, n) => retriever.addChunk(version(0, n + 1)));
      expect(healthy.slice(0, 9)).toEqual(Array(9).fill(true));
      expect(healthy).toContain(false);
      // The last version is found even if the caller keeps this retriever.
      expect(retriever.flatSearch(version(0, 12).embedding, 1).results[0].score).toBeCloseTo(1);
    });

    itWithHnsw('asks for a rebuild when most chunks are erased', async () => {
      const retriever = await build();
      const healthy = Array.from({ length: 10 }, (_, i) => {
        const erased = version(i, 0);
        erased.metadata.deletionStatus = DeletionStatus.REDACTED;
        return retriever.addChunk(erased);
      });
      expect(healthy.slice(0, 5)).toEqual(Array(5).fill(true));
      expect(healthy.slice(5)).toEqual(Array(5).fill(false));
    });

    itWithHnsw('does not leave holes when only metadata changes', async () => {
      const retriever = await build();
      for (let n = 0; n < 50; n++) {
        expect(retriever.addChunk({ ...version(0, 0), content: `edit ${n}` })).toBe(true);
      }
      expect(retriever.flatSearch(version(0, 0).embedding, 1).results[0].chunk.content).toBe('edit 49');
    });

    itWithHnsw('rebuilds by itself when most chunks expire', async () => {
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      const chunks = Array.from({ length: 14 }, (_, i) => {
        const chunk = version(i, 0);
        return i < 5 ? chunk : { ...chunk, metadata: { ...chunk.metadata, expiresAt } };
      });
      const retriever = new HierarchicalRetriever(chunks, { annThreshold: 4 });
      await retriever.ready();
      jest.useFakeTimers({ now: Date.now() + 120_000, doNotFake: ['setImmediate', 'nextTick'] });
      try {
        expect(retriever.flatSearch(version(7, 0).embedding, 20).results).toHaveLength(5);
        expect(retriever.usesApproximateEpisodeIndex()).toBe(false);
        await retriever.ready();
        expect(retriever.usesApproximateEpisodeIndex()).toBe(true);
        expect(retriever.flatSearch(version(3, 0).embedding, 20).results).toHaveLength(5);
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
