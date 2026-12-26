import { randomInt } from 'crypto';
import { CategoryMetadata, createCategoryResolver } from '../models/CategoryModel.js';
import { isStopWord, tokenize } from '../utils/TextAnalyzer.js';

/** The most that feedback can add to or take from a category's score. */
export const MAX_LEARNED_INFLUENCE = 0.6;
/** Similar records needed for most of that influence: three reach 86% of it. */
const EVIDENCE_SCALE = 1.5;
/** Records less alike than this share only incidental words with the prompt. */
const MIN_SIMILARITY = 0.25;
const NEAREST_RECORDS = 15;
const MAX_RECORDS = 1000;
const MAX_TOKENS = 128;
const PROMPT_WEIGHT = 0.75;

type TokenSet = ReadonlySet<number>;

interface Features {
  prompt: TokenSet;
  output: TokenSet;
}

/** One piece of feedback. Holds salted word hashes and category references, never text. */
interface FeedbackRecord {
  features: Features;
  /** The category that was right. */
  category: string;
  /** The category that was wrongly assigned, if any. */
  rejected?: string;
}

/**
 * Learns from user feedback. Prompts worded like ones that were corrected or
 * confirmed before shift the scores of the categories involved, by a bounded
 * amount, on top of whatever the other strategies found.
 */
export class AdaptiveStrategy {
  private records: FeedbackRecord[] = [];
  /** Random per instance, so the hashes mean nothing outside this process. */
  private readonly salt = randomInt(1, 2 ** 32);

  /**
   * Record feedback about a categorization.
   *
   * @param assigned - Reference of the category that was assigned
   * @param corrected - Reference of the right category; omitted or equal to
   *   `assigned` when the assignment is confirmed
   */
  recordFeedback(prompt: string, output: string, assigned: string, corrected: string = assigned): void {
    this.records.push({
      features: this.extractFeatures(prompt, output),
      category: corrected,
      ...(corrected !== assigned ? { rejected: assigned } : {}),
    });
    if (this.records.length > MAX_RECORDS) this.records.shift();
  }

  /**
   * Score changes suggested by feedback on similar prompts, by category ID, each
   * within ±{@link MAX_LEARNED_INFLUENCE}. References to unknown categories are
   * skipped, not forgotten: they count once the category exists.
   */
  adjustments(prompt: string, output: string, categories: CategoryMetadata[]): Map<string, number> {
    const adjustments = new Map<string, number>();
    if (this.records.length === 0) return adjustments;

    const features = this.extractFeatures(prompt, output);
    const nearest = this.records
      .map(record => ({ record, similarity: this.similarity(features, record.features) }))
      .filter(({ similarity }) => similarity >= MIN_SIMILARITY)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, NEAREST_RECORDS);

    // Two buckets can share a name and domain; callers cannot tell them apart, so
    // feedback applies to both.
    const resolve = createCategoryResolver(categories);
    const evidence = new Map<string, number>();
    const count = (reference: string | undefined, amount: number): void => {
      const key = reference !== undefined ? resolve(reference)?.key : undefined;
      if (key !== undefined) evidence.set(key, (evidence.get(key) ?? 0) + amount);
    };
    for (const { record, similarity } of nearest) {
      count(record.category, similarity);
      count(record.rejected, -similarity);
    }

    for (const { id, key } of categories) {
      const amount = evidence.get(key);
      if (!amount) continue;
      const strength = 1 - Math.exp(-Math.abs(amount) / EVIDENCE_SCALE);
      adjustments.set(id, Math.sign(amount) * strength * MAX_LEARNED_INFLUENCE);
    }
    return adjustments;
  }

  /** Rewrite the category references held by feedback, e.g. after buckets changed. */
  mapReferences(map: (reference: string) => string): void {
    for (const record of this.records) {
      record.category = map(record.category);
      if (record.rejected !== undefined) record.rejected = map(record.rejected);
    }
  }

  private extractFeatures(prompt: string, output: string): Features {
    return { prompt: this.hashTokens(prompt), output: this.hashTokens(output) };
  }

  private hashTokens(text: string): TokenSet {
    const hashes = new Set<number>();
    for (const token of tokenize(text)) {
      if (isStopWord(token)) continue;
      hashes.add(this.hashToken(token));
      if (hashes.size >= MAX_TOKENS) break;
    }
    return hashes;
  }

  /** FNV-1a over a salted seed. */
  private hashToken(token: string): number {
    let hash = this.salt;
    for (let i = 0; i < token.length; i++) {
      hash = Math.imul(hash ^ token.charCodeAt(i), 0x01000193) >>> 0;
    }
    return hash;
  }

  private similarity(a: Features, b: Features): number {
    const prompt = this.overlap(a.prompt, b.prompt);
    if (a.output.size === 0 || b.output.size === 0) return prompt;
    const output = this.overlap(a.output, b.output);
    if (a.prompt.size === 0 || b.prompt.size === 0) return output;
    return prompt * PROMPT_WEIGHT + output * (1 - PROMPT_WEIGHT);
  }

  /** Cosine similarity of two sets (0-1). */
  private overlap(a: TokenSet, b: TokenSet): number {
    if (a.size === 0 || b.size === 0) return 0;
    let shared = 0;
    for (const token of a) if (b.has(token)) shared++;
    return shared / Math.sqrt(a.size * b.size);
  }
}
