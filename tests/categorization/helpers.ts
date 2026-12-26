import { randomUUID } from 'crypto';
import { Bucket } from '../../src/core/Bucket.js';
import { Chunk, Metadata, Vector } from '../../src/core/types.js';

export function makeChunk(content: string, embedding: Vector = [1, 0, 0], metadata: Partial<Metadata> = {}): Chunk {
  const id = randomUUID();
  return {
    id,
    content,
    embedding,
    summaries: [],
    metadata: { id, domain: 'd', timestamp: new Date().toISOString(), source: 'test', tags: [], ...metadata },
  };
}

export function makeEpisode(prompt: string, output: string, embedding?: Vector): Chunk {
  return makeChunk(`Prompt: ${prompt}\n\nOutput: ${output}`, embedding, { prompt, output });
}

export function makeBucket(name: string, domain: string, chunks: Chunk[] = []): Bucket {
  const bucket = new Bucket({ id: randomUUID(), name, domain });
  chunks.forEach(chunk => bucket.addChunk(chunk));
  return bucket;
}

/** A mutable stand-in for the memory manager's root buckets. */
export function bucketSource(...buckets: Bucket[]) {
  const map = new Map(buckets.map(bucket => [bucket.getId(), bucket]));
  return {
    getBuckets: () => new Map(map),
    add: (bucket: Bucket) => { map.set(bucket.getId(), bucket); },
    remove: (bucket: Bucket) => { map.delete(bucket.getId()); },
  };
}
