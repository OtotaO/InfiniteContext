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
2. Otherwise `metadata.domain` and `metadata.category`, if both are given.
3. Otherwise the best matching existing category, if one scores above its threshold. If only `metadata.domain` or only `metadata.category` is given, a match is used only when it agrees with that half.
4. If only a category is given and a caller already named a bucket so, that bucket. Whatever is still missing then, the domain or the category, comes from the [memory extractor](EXTENDING.md#memory-extractors), and buckets are created as needed.

A custom memory extractor receives the outcome of steps 2 and 3 as hints and decides itself.

Within the bucket, episodes are grouped by trace: `traceId` if given, else a label derived from the prompt.

A bucket directly below a root is a category, together with its traces. So is a root bucket that holds content itself or in traces directly below it. A root that only groups other categories is not one.

A category that no caller named is named after words of its first prompt. When a later prompt matches it, the episode goes into that bucket, but the episode is not labelled with the name: that name belongs to another memory, and is dropped once that memory is erased.

A category's keywords, example prompts and mean embedding come from its content. Three strategies score it, each from 0 to 1:

- **Keywords** in the prompt and output. Several distinctive hits are needed to decide without the next step.
- **Embeddings**: similarity to the category's mean embedding.
- **Feedback**: corrections of similar prompts raise or lower a score by at most 0.6.

Results are cached by prompt and output. Erasing memories, storing with `overrideBucket` and recovering a backup refresh the categories. A new bucket created by storing is known when the next prompt is categorized. Storing more in a known bucket does not refresh its category. Call `updateCategorizer()` to do so, and after changing buckets directly through the manager.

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

Categorizing without a confident keyword match costs two embedding requests, one for the prompt and one for the output, and none while no category has content. Storing the memory makes a further one. If categorizing fails, storing fails: guessing would put the memory in the wrong place.

Keywords and stop words are English. Other languages rely on embeddings.
