# Extending InfiniteContext

What you can replace, and where it plugs in. All of it is passed to the constructor; there is no need to subclass.

- [Embeddings](#embeddings)
- [LLM for summaries](#llm-for-summaries)
- [Storage providers](#storage-providers)
- [Memory extractors](#memory-extractors)
- [Alerts and errors](#alerts-and-errors)
- [Transactions](#transactions)

## Embeddings

Any function from text to a vector:

```typescript
import { InfiniteContext } from '@ototao/infinite-context';

const context = new InfiniteContext({
  embeddingFunction: async (text) => {
    const response = await fetch('http://localhost:11434/api/embeddings', {
      method: 'POST',
      body: JSON.stringify({ model: 'nomic-embed-text', prompt: text }),
    });
    if (!response.ok) throw new Error(`Embedding failed: ${response.status}`);
    const { embedding } = (await response.json()) as { embedding: number[] };
    return embedding;
  },
});
```

It must be deterministic for a given model and return finite numbers. Memories are only found by queries embedded with the same number of dimensions, and scores are only meaningful within one model. After changing models, export the memories without embeddings and import them with `generateEmbeddings` into a new store. Scores differ between models too, so choose `minScore` accordingly.

## LLM for summaries

`llmClient` accepts anything with OpenAI's `chat.completions.create`, such as the OpenAI client pointed at another server:

```typescript
import { InfiniteContext, OpenAI } from '@ototao/infinite-context';

const context = new InfiniteContext({
  embeddingFunction,
  llmClient: new OpenAI({ baseURL: 'http://localhost:11434/v1', apiKey: 'unused' }),
  llmModel: 'llama3.2',
  summarizerOptions: { timeoutMs: 120_000, onFallback: (error) => console.warn(error.message) },
});
```

The client is used by `context.summarize()` and by `importChunks({ generateSummaries: true })`, which send it the text concerned. Storing never does: the summary kept with a memory is extracted from its text without a model. To use another kind of model, wrap it in an object with that method.

## Storage providers

A provider stores opaque blobs under keys it chooses:

```typescript
import { randomUUID } from 'crypto';
import { ChunkLocation, StorageProvider, StorageQuota, StorageTier } from '@ototao/infinite-context';

export class MapStorageProvider implements StorageProvider {
  private readonly blobs = new Map<string, Buffer>();

  getId() { return 'map'; }
  getName() { return 'In-memory map'; }
  getTier() { return StorageTier.MEMORY; }
  async isConnected() { return true; }
  async connect() { return true; }
  async disconnect() {}

  async store(data: Buffer | string): Promise<ChunkLocation> {
    const key = randomUUID();
    this.blobs.set(key, Buffer.from(data));
    return { providerId: this.getId(), key };
  }

  async update(location: ChunkLocation, data: Buffer | string): Promise<ChunkLocation> {
    if (!this.blobs.has(location.key)) throw new Error(`Blob ${location.key} not found`);
    this.blobs.set(location.key, Buffer.from(data));
    return location;
  }

  async retrieve({ key }: ChunkLocation): Promise<Buffer> {
    const blob = this.blobs.get(key);
    if (!blob) throw new Error(`Blob ${key} not found`);
    return blob;
  }

  async exists({ key }: ChunkLocation) { return this.blobs.has(key); }
  async delete({ key }: ChunkLocation) { return this.blobs.delete(key); }

  async getQuota(): Promise<StorageQuota> {
    const used = [...this.blobs.values()].reduce((total, blob) => total + blob.length, 0);
    return { used, total: Number.MAX_SAFE_INTEGER, available: Number.MAX_SAFE_INTEGER };
  }
}
```

```typescript
const context = new InfiniteContext({ embeddingFunction, storageProviders: [new MapStorageProvider()] });
await context.initialize();
await context.storeContent(text, { preferredTier: StorageTier.MEMORY });
```

What the manager relies on:

- **The ID is permanent.** Locations are saved with it. Memories of a missing provider stay unavailable until it is added again.
- **`store` and `update` resolve only when the data is durable**, and are atomic: a failure leaves the old content or none.
- **`exists` and `delete` return false only if the object is not there.** Any other failure must throw. Otherwise an erasure would count as done while the content still exists.
- **Erasure is real.** `delete` must not merely move to a trash. If `update` leaves the old content behind for a while, as versioned stores do, set `retainsPreviousVersions = true`: erasures then store a new object and delete the old one. A bucket with versioning (S3, for example) needs its versions deleted by `delete` as well.
- **`connect` returns false on failure**, with the reason in the optional `getLastError()`. Leave credentials out of it.
- **Keys are data, not paths.** They come back from a file on disk, so validate them before using them in a path or URL.
- Chunk content is personal data. Do not log it. The second argument of `store` holds only the chunk's `id` and `hash`.

## Memory extractors

A `MemoryExtractor` decides how a prompt and its output are filed: domain, category, trace and profile attributes. The built-in one works by rules, without a model. As profile attributes it records a name given with "my name is" and preferences stated with "I like", "I prefer" or "my preference is".

```typescript
import { InfiniteContext, MemoryExtractor } from '@ototao/infinite-context';

const byProject: MemoryExtractor = {
  async extractMemory({ prompt, output, timestamp, metadata }) {
    const project = typeof metadata?.project === 'string' ? metadata.project : 'unassigned';
    return {
      domain: 'projects',
      category: project,
      memoryTrace: project,
      episodeText: `${prompt}\n\n${output}`,
      timestamp: timestamp ?? new Date().toISOString(),
      userProfileAttributes: {},
      confidence: 1,
    };
  },
};

const context = new InfiniteContext({ embeddingFunction, memoryExtractor: byProject });
```

If it returns null, `storePromptAndOutput` rejects. An `overrideBucket` takes precedence over the domain and category it returns. Profile privacy settings are applied to the attributes. `extractedMemoryJsonSchema` describes the result, for use with a model's structured output.

## Alerts and errors

```typescript
import { errorHandler } from '@ototao/infinite-context';

context.addMemoryAlertHandler((alert) => notify(alert.message));
errorHandler.addErrorListener((error) => report(error.code));
```

Both may be asynchronous. A handler that fails is reported and does not affect the others.

See [Memory monitoring](MEMORY_MONITORING.md) and [Errors](API.md#errors).

## Transactions

`transactionManager` runs steps of your own and undoes them if one fails:

```typescript
import { transactionManager } from '@ototao/infinite-context';

const { status, error } = await transactionManager.executeTransaction([
  transactionManager.createOperation('copy file', () => copy(), () => removeCopy()),
  transactionManager.createOperation('update record', () => update(), () => restore()),
]);
```

The failed step is rolled back too, so a rollback must cope with a step that did all, some or none of its work. The status is `rollback_failed` if one could not be undone. It does not make changes to a memory store transactional.
