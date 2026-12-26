import { CategorizationStrategy } from './StrategyInterface.js';
import { CategoryMatch, CategoryMetadata } from '../models/CategoryModel.js';
import { Vector } from '../../core/types.js';
import { cosineSimilarity, toUnitVector } from '../utils/VectorMath.js';

/** Weight of the prompt against the output in the query vector. */
const PROMPT_WEIGHT = 0.7;

/**
 * Semantic categorization: cosine similarity between the prompt/output and each
 * category's representative embeddings.
 */
export class VectorSimilarityStrategy implements CategorizationStrategy {
  constructor(private readonly embeddingFunction: (text: string) => Promise<Vector>) {}

  async categorize(
    prompt: string,
    output: string,
    categories: CategoryMetadata[]
  ): Promise<CategoryMatch[]> {
    // Embedding calls cost time and money: skip them when nothing can match.
    if (!categories.some(category => category.representativeEmbeddings.length > 0)) return [];

    const [promptVector, outputVector] = await Promise.all([this.embed(prompt), this.embed(output)]);
    const query = this.combine(promptVector, outputVector);
    if (!query) return [];

    const matches: CategoryMatch[] = [];
    for (const category of categories) {
      let score = 0;
      for (const embedding of category.representativeEmbeddings) {
        score = Math.max(score, cosineSimilarity(query, embedding));
      }
      if (score > 0 && score >= category.confidence.vectorSimilarityThreshold) {
        matches.push({ categoryId: category.id, score: Math.min(1, score), strategy: 'vector' });
      }
    }
    return matches.sort((a, b) => b.score - a.score);
  }

  /** Embedding APIs reject blank input, so blank text has no vector. */
  private async embed(text: string): Promise<Vector | undefined> {
    return text.trim() ? toUnitVector(await this.embeddingFunction(text)) : undefined;
  }

  private combine(prompt: Vector | undefined, output: Vector | undefined): Vector | undefined {
    if (!prompt || !output || prompt.length !== output.length) return prompt ?? output;
    return prompt.map((value, i) => value * PROMPT_WEIGHT + output[i] * (1 - PROMPT_WEIGHT));
  }
}
