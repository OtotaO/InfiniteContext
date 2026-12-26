/**
 * Lifecycle rules shared by every search path: how feedback, staleness and time
 * change the weight of a memory, and how that weight changes its rank.
 */

import { Chunk, MemoryFeedback, MemoryMetadata } from './types.js';

export const DEFAULT_MEMORY_WEIGHT = 1;
export const DEFAULT_DECAY_RATE = 0.01;
export const MIN_MEMORY_WEIGHT = 0.05;
export const MAX_MEMORY_WEIGHT = 2;
const STALE_MEMORY_MULTIPLIER = 0.25;
const DAY_MS = 24 * 60 * 60 * 1000;

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Fill in lifecycle metadata missing from older or hand-built chunks. */
export function ensureMemoryMetadata(chunk: Chunk, now: Date = new Date()): MemoryMetadata {
  const memory = chunk.memory;
  chunk.memory = {
    ...memory,
    weight: finiteOr(memory?.weight, DEFAULT_MEMORY_WEIGHT),
    lastAccessedAt: memory?.lastAccessedAt || chunk.metadata.timestamp || now.toISOString(),
    accessCount: finiteOr(memory?.accessCount, 0),
    decayRate: finiteOr(memory?.decayRate, DEFAULT_DECAY_RATE),
  };
  return chunk.memory;
}

/** Retrieval weight after exponential time decay and staleness. */
export function effectiveMemoryWeight(chunk: Chunk, now: Date = new Date()): number {
  const memory = chunk.memory;
  const lastAccessedAt = Date.parse(memory?.lastAccessedAt || chunk.metadata.timestamp || '');
  const elapsedDays = Number.isNaN(lastAccessedAt)
    ? 0
    : Math.max(0, (now.getTime() - lastAccessedAt) / DAY_MS);
  const decayed = finiteOr(memory?.weight, DEFAULT_MEMORY_WEIGHT)
    * Math.exp(-finiteOr(memory?.decayRate, DEFAULT_DECAY_RATE) * elapsedDays);
  return Math.max(MIN_MEMORY_WEIGHT, decayed * (memory?.invalidatedAt ? STALE_MEMORY_MULTIPLIER : 1));
}

/**
 * Blend similarity with weight so a lower weight always ranks lower, including
 * for negative scores (euclidean distances, opposed cosines), where a plain
 * multiplication would do the reverse.
 */
export function weightScore(similarity: number, weight: number): number {
  return similarity >= 0 ? similarity * weight : similarity / weight;
}

/** Record that a memory was surfaced by retrieval. */
export function recordAccess(chunk: Chunk, now: Date = new Date()): void {
  const memory = ensureMemoryMetadata(chunk, now);
  memory.lastAccessedAt = now.toISOString();
  memory.accessCount += 1;
}

/** Apply explicit user feedback. Rebutted memories go stale; they are not deleted. */
export function applyMemoryFeedback(chunk: Chunk, feedback: MemoryFeedback, now: Date = new Date()): void {
  const memory = ensureMemoryMetadata(chunk, now);
  switch (feedback) {
    case 'approve':
      memory.weight = Math.min(MAX_MEMORY_WEIGHT, memory.weight + 0.15);
      delete memory.invalidatedAt;
      break;
    case 'neutral':
      memory.weight = Math.max(MIN_MEMORY_WEIGHT, memory.weight * 0.98);
      break;
    case 'rebut':
      memory.weight = Math.max(MIN_MEMORY_WEIGHT, memory.weight * 0.35);
      memory.invalidatedAt = now.toISOString();
      break;
    default:
      throw new Error(`Unsupported feedback: ${feedback}`);
  }
  memory.lastAccessedAt = now.toISOString();
}
