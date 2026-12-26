import { Vector } from '../../core/types.js';

/** The vector scaled to length 1, or undefined when it has no usable direction. */
export function toUnitVector(vector: Vector): Vector | undefined {
  const magnitude = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  return magnitude > 0 && Number.isFinite(magnitude) ? vector.map(value => value / magnitude) : undefined;
}

/** Cosine similarity; 0 when the vectors are not comparable. */
export function cosineSimilarity(a: Vector, b: Vector): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let squaredA = 0;
  let squaredB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    squaredA += a[i] * a[i];
    squaredB += b[i] * b[i];
  }
  const similarity = dot / Math.sqrt(squaredA * squaredB);
  return Number.isFinite(similarity) ? similarity : 0;
}

/**
 * Unit centroids of a set of embeddings, one per dimension: embeddings from
 * different models cannot be averaged, and a store may hold both after a model
 * change. Each embedding counts equally whatever its magnitude.
 */
export function centroidsByDimension(embeddings: Iterable<Vector>): Vector[] {
  const sums = new Map<number, Vector>();
  for (const embedding of embeddings) {
    const unit = toUnitVector(embedding);
    if (!unit) continue;
    const sum = sums.get(unit.length);
    if (sum) unit.forEach((value, i) => { sum[i] += value; });
    else sums.set(unit.length, unit);
  }
  return Array.from(sums.values())
    .map(toUnitVector)
    .filter((centroid): centroid is Vector => centroid !== undefined);
}
