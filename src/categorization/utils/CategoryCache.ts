import { CacheEntry } from '../models/CategoryModel.js';

/**
 * Options for the category cache
 */
export interface CategoryCacheOptions {
  /** Maximum number of entries to store; 0 disables the cache. Default 1000. */
  maxSize?: number;
  /** Time in milliseconds before entries expire; 0 means never. Default 24 hours. */
  expirationMs?: number;
  /** Fraction of maxSize (0-1) above which the cache is pruned. Default 0.9. */
  pruneThreshold?: number;
}

const HOUR_MS = 60 * 60 * 1000;
const PRUNE_TARGET = 0.7;

function nonNegative(value: number, name: string): number {
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative number`);
  }
  return value;
}

/**
 * Bounded cache of categorization results. It holds digests, never the text.
 */
export class CategoryCache {
  private readonly cache: Map<string, CacheEntry> = new Map();
  private readonly maxSize: number;
  private readonly expirationMs: number;
  private readonly pruneAbove: number;

  constructor(options: CategoryCacheOptions = {}) {
    this.maxSize = Math.floor(nonNegative(options.maxSize ?? 1000, 'maxSize'));
    this.expirationMs = nonNegative(options.expirationMs ?? 24 * HOUR_MS, 'expirationMs');
    const threshold = Math.min(1, nonNegative(options.pruneThreshold ?? 0.9, 'pruneThreshold'));
    this.pruneAbove = Math.max(1, threshold === 0 ? 0 : Math.floor(this.maxSize * threshold));
  }

  /**
   * Get a live entry and count the use.
   */
  get(promptHash: string): CacheEntry | undefined {
    const entry = this.cache.get(promptHash);
    if (!entry) return undefined;
    if (this.isExpired(entry)) {
      this.cache.delete(promptHash);
      return undefined;
    }
    entry.usageCount++;
    return { ...entry };
  }

  set(promptHash: string, entry: CacheEntry): void {
    if (this.maxSize === 0) return;
    this.cache.set(promptHash, { ...entry });
    if (this.cache.size > this.pruneAbove) this.prune(promptHash);
  }

  delete(promptHash: string): boolean {
    return this.cache.delete(promptHash);
  }

  clear(): void {
    this.cache.clear();
  }

  size(): number {
    return this.cache.size;
  }

  private ageMs(entry: CacheEntry): number {
    const timestamp = Date.parse(entry.timestamp);
    return Number.isNaN(timestamp) ? Infinity : Math.max(0, Date.now() - timestamp);
  }

  private isExpired(entry: CacheEntry): boolean {
    return this.expirationMs > 0 && this.ageMs(entry) > this.expirationMs;
  }

  /** Drop expired entries, then the least valuable ones, but never the one just added. */
  private prune(insertedKey: string): void {
    for (const [key, entry] of this.cache) {
      if (key !== insertedKey && this.isExpired(entry)) this.cache.delete(key);
    }

    const target = Math.min(this.pruneAbove, Math.max(1, Math.floor(this.maxSize * PRUNE_TARGET)));
    const excess = this.cache.size - target;
    if (this.cache.size <= this.pruneAbove || excess <= 0) return;

    Array.from(this.cache)
      .filter(([key]) => key !== insertedKey)
      .map(([key, entry]) => ({ key, value: (entry.usageCount + 1) / (this.ageMs(entry) / HOUR_MS + 1) }))
      .sort((a, b) => a.value - b.value)
      .slice(0, excess)
      .forEach(({ key }) => this.cache.delete(key));
  }
}
