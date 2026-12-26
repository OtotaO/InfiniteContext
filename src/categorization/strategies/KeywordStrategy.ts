import { CategorizationStrategy } from './StrategyInterface.js';
import { CategoryMatch, CategoryMetadata } from '../models/CategoryModel.js';
import { keywordPattern, normalizeApostrophes } from '../utils/TextAnalyzer.js';

/** Weight of a word found only in the output, relative to one in the prompt. */
const OUTPUT_WEIGHT = 0.5;
/**
 * How fast evidence saturates: one distinctive word scores 0.33 and five score
 * 0.86, so only a broad overlap can skip the semantic strategy.
 */
const SATURATION = 0.4;

/**
 * Fast, embedding-free categorization by whole-word keyword overlap.
 */
export class KeywordStrategy implements CategorizationStrategy {
  async categorize(
    prompt: string,
    output: string,
    categories: CategoryMetadata[]
  ): Promise<CategoryMatch[]> {
    const normalizedPrompt = this.normalizeText(prompt);
    const normalizedOutput = this.normalizeText(output);
    const weightOf = this.keywordWeights(categories);

    // Categories share keywords, so test each pattern once.
    const hits = new Map<string, number>();
    const hit = (pattern: RegExp): number => {
      const id = `${pattern.flags}/${pattern.source}`;
      let strength = hits.get(id);
      if (strength === undefined) {
        strength = this.matches(pattern, normalizedPrompt) ? 1
          : this.matches(pattern, normalizedOutput) ? OUTPUT_WEIGHT : 0;
        hits.set(id, strength);
      }
      return strength;
    };

    const matches: CategoryMatch[] = [];
    for (const category of categories) {
      let evidence = 0;
      const generated = new Set<string>();
      for (const keyword of new Set(category.keywords)) {
        const pattern = keywordPattern(keyword);
        generated.add(pattern.source);
        evidence += hit(pattern) * weightOf(keyword);
      }
      // Patterns that merely restate a keyword must not count it twice.
      for (const pattern of category.patterns) {
        if (!generated.has(pattern.source)) evidence += hit(pattern);
      }

      const score = 1 - Math.exp(-SATURATION * evidence);
      if (score > 0 && score >= category.confidence.keywordMatchThreshold) {
        matches.push({ categoryId: category.id, score, strategy: 'keyword' });
      }
    }
    return matches.sort((a, b) => b.score - a.score);
  }

  /** Inverse document frequency scaled to 0-1: a word every category has says nothing. */
  private keywordWeights(categories: CategoryMetadata[]): (keyword: string) => number {
    // A domain can hold two buckets of one name; they are one category to the caller.
    const keysByKeyword = new Map<string, Set<string>>();
    const keys = new Set<string>();
    for (const category of categories) {
      if (category.keywords.length > 0) keys.add(category.key);
      for (const keyword of category.keywords) {
        const holders = keysByKeyword.get(keyword) ?? new Set<string>();
        holders.add(category.key);
        keysByKeyword.set(keyword, holders);
      }
    }
    if (keys.size < 2) return () => 1;
    return keyword => Math.log(keys.size / (keysByKeyword.get(keyword)?.size ?? 1)) / Math.log(keys.size);
  }

  private matches(pattern: RegExp, text: string): boolean {
    pattern.lastIndex = 0;
    return pattern.test(text);
  }

  private normalizeText(text: string): string {
    return normalizeApostrophes(text.normalize('NFC')).toLowerCase();
  }
}
