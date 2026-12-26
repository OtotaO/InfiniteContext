import { Chunk } from './types.js';

/** Deep-copy plain data (arrays and plain objects); other values are shared. */
export function clonePlain<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(item => clonePlain(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const copy: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        // Assigning this key, which parsed JSON can hold, would change the prototype.
        if (key === '__proto__') continue;
        copy[key] = clonePlain(entry);
      }
      return copy as T;
    }
  }
  return value;
}

/** A copy of a chunk that shares no mutable state with the original. */
export function cloneChunk(chunk: Chunk): Chunk {
  const { embedding, ...rest } = chunk;
  // Embeddings are large flat arrays: slice() avoids a per-element callback.
  return { ...clonePlain(rest), embedding: embedding.slice() } as Chunk;
}

/** Drop keys whose value is `undefined`, so spreading never erases a default. */
export function definedProps<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;
}
