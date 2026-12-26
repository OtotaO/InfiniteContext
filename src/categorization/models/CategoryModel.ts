/**
 * Data models for the categorization system
 */

import { Vector } from '../../core/types.js';

/**
 * Metadata for a category, derived from the bucket that holds its memories.
 */
export interface CategoryMetadata {
  id: string;                          // ID of the bucket the category stands for
  key: string;                         // Stable "name/domain" reference, see categoryKey()
  name: string;
  domain: string;
  description?: string;
  keywords: string[];
  patterns: RegExp[];
  representativeEmbeddings: Vector[];  // Unit centroids, one per embedding dimension in use
  examplePrompts: string[];            // Example prompts that belong to this category
  lastUpdated: string;                 // ISO timestamp
  confidence: CategorizationThresholds;
}

export interface CategorizationThresholds {
  keywordMatchThreshold: number;       // Minimum keyword match score (0-1)
  vectorSimilarityThreshold: number;   // Minimum similarity score (0-1)
}

/**
 * Entry in the categorization cache
 */
export interface CacheEntry {
  promptHash: string;                  // Digest of the prompt and output
  categoryId: string;                  // ID of the matched category
  confidence: number;                  // Confidence score (0-1)
  timestamp: string;                   // When this entry was added/updated
  usageCount: number;                  // How many times this entry has been used
}

/**
 * Result of a categorization strategy
 */
export interface CategoryMatch {
  categoryId: string;
  score: number;                       // 0-1
  strategy: string;
}

/**
 * Result of the categorization process
 */
export interface CategorizationResult {
  bucketId?: string;                   // The matched bucket; absent when nothing matched
  bucketName: string;
  bucketDomain: string;
  confidence: number;                  // 0-1
  strategy: string;
}

/** The reference callers use for a category: it survives the bucket being recreated. */
export function categoryKey(name: string, domain: string): string {
  return `${name}/${domain}`;
}

/**
 * Build a lookup that accepts a category ID, a "name/domain" key, or a bare name
 * when only one category has it.
 */
export function createCategoryResolver(
  categories: CategoryMetadata[]
): (reference: string) => CategoryMetadata | undefined {
  const byId = new Map<string, CategoryMetadata>();
  const byKey = new Map<string, CategoryMetadata>();
  const byName = new Map<string, CategoryMetadata | null>();
  for (const category of categories) {
    byId.set(category.id, category);
    if (!byKey.has(category.key)) byKey.set(category.key, category);
    const sameName = byName.get(category.name);
    if (sameName === undefined) byName.set(category.name, category);
    else if (sameName?.key !== category.key) byName.set(category.name, null);
  }
  return reference => byId.get(reference) ?? byKey.get(reference) ?? byName.get(reference) ?? undefined;
}
