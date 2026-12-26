# Prompt categorization

`storePromptAndOutput` files a prompt and its output in the bucket they fit best.

```typescript
import { InfiniteContext } from '@ototao/infinite-context';

const context = new InfiniteContext({ embeddingFunction });
await context.initialize();

await context.storePromptAndOutput('How do JavaScript promises work?', 'A promise represents …');
```

The categorizer is on whenever an embedding function is available. Turn it off with `initialize({ initializeCategorizer: false })`.

## How a bucket is chosen

1. If `overrideBucket` is given, that bucket.
2. Otherwise the best matching existing category, if one scores above its threshold.
3. Otherwise the domain and category found by the [memory extractor](EXTENDING.md#memory-extractors), creating buckets as needed.

Within the bucket, episodes are grouped by trace: `traceId` if given, else a label derived from the prompt.

A category is a root bucket that holds content, or the buckets below a root that only groups them. Its keywords, example prompts and mean embedding come from that content. Three strategies score it, each from 0 to 1:

- **Keywords** in the prompt and output. Several distinctive hits are needed to decide without the next step.
- **Embeddings**: similarity to the category's mean embedding.
- **Feedback**: corrections of similar prompts raise or lower a score by at most 0.6.

Results are cached by prompt and output. Storing in a new bucket, erasing memories and recovering a backup refresh the categories. Call `updateCategorizer()` after changing buckets directly.

## Correcting it

```typescript
await context.storePromptAndOutput(prompt, output, {
  overrideBucket: { name: 'visualization', domain: 'data' },
});
```

This stores the memory there, and teaches the categorizer that similarly worded prompts belong there. What it learns is kept in memory only, as salted word hashes, and is gone after a restart. The memories themselves still count towards their category.

## Options

```typescript
const context = new InfiniteContext({
  embeddingFunction,
  categorizerOptions: {
    cacheSize: 1000,           // 0 turns the cache off
    cacheExpiration: 86400000, // milliseconds; 0 means never
    enableLearning: true,
    defaultThresholds: {
      keywordMatchThreshold: 0.3,
      vectorSimilarityThreshold: 0.7, // depends on the embedding model
    },
  },
});
```

Categorizing without a confident keyword match costs one embedding request, for the prompt and output together. If it fails, storing fails: guessing would put the memory in the wrong place.

Keywords and stop words are English. Other languages rely on embeddings.
