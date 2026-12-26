# API reference

The essentials of the public API. Every export also has complete type declarations with comments, which editors show.

- [InfiniteContext](#infinitecontext)
  - [Lifecycle](#lifecycle) · [Storing](#storing) · [Retrieving](#retrieving) · [Governance](#governance) · [Profiles](#profiles) · [Backup and recovery](#backup-and-recovery) · [Import and export](#import-and-export) · [Monitoring](#monitoring) · [Integrity and index files](#integrity-and-index-files)
- [MemoryManager](#memorymanager)
- [Bucket and VectorStore](#bucket-and-vectorstore)
- [SummarizationEngine](#summarizationengine)
- [Storage providers](#storage-providers)
- [Errors](#errors)
- [Types](#types)

## InfiniteContext

```typescript
import { InfiniteContext, OpenAI } from '@ototao/infinite-context';

const context = new InfiniteContext({ openai: new OpenAI() });
await context.initialize();
```

| Constructor option | Meaning |
| --- | --- |
| `basePath` | Directory of the store. Default `~/.infinite-context` |
| `openai` | OpenAI client, used for embeddings and summaries |
| `embeddingFunction` | `(text) => Promise<number[]>`. Takes precedence over `openai` |
| `llmClient` | OpenAI-compatible chat client for summaries. Takes precedence over `openai` |
| `embeddingModel` | Default `text-embedding-3-small` |
| `llmModel` | Chat model for summaries. Default `gpt-3.5-turbo` |
| `summarizerOptions` | `{ timeoutMs, maxInputLength, onFallback }`, see [SummarizationEngine](#summarizationengine) |
| `memoryExtractor` | Decides how prompts and outputs are filed, see [Extending](EXTENDING.md#memory-extractors) |
| `categorizerOptions` | `{ cacheSize, cacheExpiration, enableLearning, defaultThresholds }`, see [Categorization](CATEGORIZATION.md) |
| `profileMemory` | Profile privacy settings. When given, they replace the ones saved with the store |
| `googleDriveCredentials` | Connects Google Drive during `initialize()` |
| `storageProviders` | More providers to connect during `initialize()` |

### Lifecycle

- **`initialize(options?)`** opens the store. Rejects, changing nothing, if the store is damaged, was written by a newer version, or a requested provider cannot be connected. Options:
  - `googleDriveCredentials`, and `addGoogleDrive: false` to leave Drive out
  - `enableMemoryMonitoring`, `memoryMonitoringConfig`
  - `initializeCategorizer` (default: whether embeddings are available), `categorizerOptions`
- **`flush()`** resolves when every change so far is on disk. Rejects if one is not, for example while an erasure waits for an unavailable provider.
- **`shutdown()`** flushes, stops monitoring and disconnects storage. The instance cannot be used afterwards.
- **`addStorageProvider(provider)`** connects and adds a provider, and restores memories it already holds.
- **`getMemoryManager()`** returns the [MemoryManager](#memorymanager). Do not keep it: recovery replaces it.

### Storing

Both methods resolve to the ID of the new memory once its content is stored.

```typescript
await context.storeContent(text, { bucketName: 'notes', bucketDomain: 'work' });
await context.storePromptAndOutput(prompt, output, { userId: 'user-1' });
```

`storeContent` uses the first bucket with that name and domain, or creates it. The defaults are `default` and `general`. `storePromptAndOutput` picks the bucket itself, or uses `overrideBucket: { name, domain }` and learns from it. Both take:

| Option | Meaning |
| --- | --- |
| `metadata` | Stored with the memory, e.g. `{ source, tags }` |
| `userId` | Recorded, so that memories can be listed, exported and erased by user |
| `episodeId`, `traceId` | Recorded; a trace groups episodes in hierarchical retrieval |
| `retentionPolicy` | `transient`, `standard`, `archive` or `legal_hold`. Only `legal_hold` changes behaviour: it protects from erasure |
| `expiresAt` | ISO time after which the memory is no longer returned |
| `sensitivity` | `public`, `internal`, `confidential` or `restricted`. A label to filter by, not an access control |
| `summarize` | Default true |
| `preferredTier` | Storage tier to try first. Default `StorageTier.LOCAL` |
| `extractProfile` | Also extract profile facts from what the user wrote. Default false |

### Retrieving

```typescript
const results = await context.retrieveContent('launch date', { maxResults: 5, minScore: 0.3 });
```

Resolves to `{ chunk, score }[]`, best first. Chunks are copies.

| Option | Meaning |
| --- | --- |
| `bucketName`, `bucketDomain` | Only search matching buckets, at any depth, and everything below them |
| `maxResults` | Default 10 |
| `minScore` | Default 0.7, which is strict for many models: `text-embedding-3-small` scores related texts around 0.3 to 0.6 |
| `retrievalMode` | `flat` searches everything, `hierarchical` narrows down by domain, category and trace. Ignored with a bucket filter |
| `hierarchicalOptions` | `domainK`, `categoryK`, `traceK`, `episodeK` |
| `includeProfiles`, `userId`, `maxProfileSnippets` | Attach matching profile snippets of that user. `userId` does **not** filter the memories |

- **`assembleAgentContext(query, options?)`** resolves to `{ contentResults, profileSnippets }`.
- **`recordMemoryFeedback(chunkId, 'approve' | 'neutral' | 'rebut')`** raises or lowers a memory's weight in ranking.
- **`summarize(text, { levels })`** resolves to one string per level, 1 (default) to 3.
- **`updateCategorizer()`** makes the categorizer pick up current buckets.

### Governance

A `MemoryQuery` selects by `userId`, `domain`, `bucket` (name or ID), `bucketId`, `bucketName`, `tag`, `tags` (all of them) and `sensitivity`. All given fields must match, and `{}` matches everything.

- **`listMemories(query?)`** returns `{ chunks, profileMemories, userProfiles }`. Expired and deleted ones need `includeExpired`, `includeDeleted`.
- **`redactMemories(query, reason?, options?)`** and **`deleteMemories(query, reason?, options?)`** erase content, expired memories included, and return `{ matched, changed, held? }`. They reject a filter that is present but empty. `options.overrideLegalHold` includes memories on legal hold. The change applies at once; await `flush()` for storage.
- **`purgeExpired(reason?)`** deletes what has expired.
- **`exportMemories(query?)`** returns what `listMemories` does, and leaves a receipt.
- **`getGovernanceReceipts()`**, **`verifyGovernanceReceipts()`** (→ `{ valid, brokenIndex, count }`) and **`getSigningJwks()`** (public keys for others to verify with). See [ADR 0002](adr/0002-governance-receipts.md) for what receipts prove.

Extracted user profiles are only matched by queries for everything or for a user, not by queries for a domain, bucket, tag or sensitivity. See [ADR 0001](adr/0001-profile-memory-governance.md).

### Profiles

- **`upsertProfileMemory({ userId, domain, key, value, … })`** stores a fact, replacing the one with the same user, domain, bucket and key.
- **`getUserProfileMemories(userId?)`** returns profiles extracted from episodes.
- **`deleteUserProfileMemory({ profileId } | { userId })`** resolves to the number removed.
- **`setProfilePrivacy(settings)`**, **`getProfilePrivacy()`**: `enabled: false` stops extraction and hides profiles. `disabledFields` (`preferences`, `interests`, `emotionalState`, `behavioralPatterns`) and `disabledFieldKeys` do so for parts of them.

### Backup and recovery

- **`createBackup({ backupPath, maxBackups, includeBuckets, excludeBuckets })`** backs up to `<basePath>/backups` unless told otherwise, and resolves to the backup's metadata.
- **`recoverFromBackup({ backupId, backupPath, overwriteExisting, keepReplacedData })`** replaces the store with a backup, by default the newest, after checking all its hashes. It throws if that fails, leaving the store as it was. A store that holds data is only replaced with `overwriteExisting: true`.
- **`listBackups(backupPath?)`** and **`deleteBackup(backupId, backupPath?)`**.

Backups contain private signing keys, are not encrypted, and still hold content erased after they were made. Content held by other providers is not included (`stats.externalChunks`).

### Import and export

- **`exportChunks(chunks, { outputPath, format, compress, includeEmbeddings, includeSummaries, bucketName, bucketDomain, filter, includeDeleted })`**. Formats are `json`, `jsonl` and `csv`, inferred from the file name. Embeddings and summaries are included by default. Unlike `exportMemories`, it leaves no receipt.
- **`importChunks({ inputPath, onConflict, dryRun, bucketName, bucketDomain, generateEmbeddings, generateSummaries, reviveErased, allowHashMismatch, … })`** resolves to the counts and the reason for every record not imported.
  - `onConflict`: `skip` (default), `replace` or `new-id`
  - `dryRun` checks the file without storing anything
  - erased IDs are skipped unless `reviveErased` is set

### Monitoring

`getMemoryStats()`, `checkMemory()`, `getMemoryAlerts(includeAcknowledged?)`, `acknowledgeMemoryAlert(id)` and `addMemoryAlertHandler(handler)`. See [Memory monitoring](MEMORY_MONITORING.md).

### Integrity and index files

Stored content is verified whenever it is loaded. These are for your own checks and files:

- **`verifyChunkIntegrity(chunk, storedHash?)`** resolves to `{ isValid, errors }`; **`repairChunk(chunk, result)`** to a repaired copy, or null if the content itself is damaged. Hashes detect corruption, not a deliberate change by someone who can also change the hash.
- **`rebuildIndex(chunks, params, outputPath)`** writes a standalone flat or HNSW index file. **`getOptimalIndexParams`**, **`estimateIndexMemoryUsage`** and **`optimizeIndex`** help choose parameters. The exported `indexManager` can merge, split, load and search such files. Searches in the store do not use them.

## MemoryManager

Owns one store and does everything above except categorization, extraction of profiles, backup and import. Use it for direct access to buckets and providers, or on its own:

```typescript
import { MemoryManager } from '@ototao/infinite-context';

const manager = new MemoryManager({ basePath: './memory', embeddingFunction });
await manager.initialize();

const bucket = manager.createBucket({ name: 'notes', domain: 'work' });
const chunk = await manager.createChunk('Some text', { source: 'import', tags: [] });
await manager.addAndStoreChunk(bucket, chunk);

const { results } = await manager.searchMemory('text', { mode: 'flat', k: 5 });
await manager.shutdown();
```

- **Buckets**: `createBucket`, `getBucket(id)` at any depth, `getBuckets()` (roots), `removeBucket(id)`, which erases everything below it, leaves a receipt and throws if it contains a legal hold.
- **Chunks**: `createChunk`, `addAndStoreChunk(bucket, chunk, tier?)`, `storeChunk(chunk, tier?)` to save an edited chunk, `retrieveChunk(id)`, `findChunk(id)`, `getAllChunks()`, `getUnhealthyChunks()`. A chunk given to `bucket.addChunk` directly is stored in the background. An ID added to a second bucket moves there.
- **Search**: `searchMemory`, `flatSearchMemory`, `searchBuckets`, `findRelevantBuckets`, `embed`, `embedQuery`.
- **Providers**: `attachStorageProvider(provider)` connects first, `addStorageProvider(provider)` expects a connected one. `getStorageProvider(s)`, `removeStorageProvider(id)`.
- **Receipts**: `verifyGovernanceReceipt(receipt)`, `rotateSigningKey()`, `getSigningPublicJwk()`, and `matchesErasedContent(receipt, id, content)` to check whether an erased record had a certain content.

## Bucket and VectorStore

A `Bucket` has a name, a domain, chunks and sub-buckets: `addChunk(s)`, `updateChunk`, `removeChunk`, `search(vector, k, recursive)`, `addSubBucket`, `getSubBuckets`, `removeSubBucket`, `getAllChunks`, `getChunkCount`. Changes to buckets of a manager are persisted by it. A change that would lose content on legal hold throws.

`VectorStore(dimension?, metric?, path?)` is exact in-memory search with `cosine` (default), `euclidean` or `dot`, usable on its own. Without a dimension it adopts that of the first embedding. `save(path)` writes `<path>.json` and `<path>.index.json`, and `load(path)` reads them.

## SummarizationEngine

```typescript
import { SummarizationEngine } from '@ototao/infinite-context';

const engine = new SummarizationEngine(llmClient, { model: 'gpt-4o-mini', timeoutMs: 30_000 });
const summaries = await engine.summarize(text, 3); // one per level: { level, content, concepts }
```

Levels are 1 (one or two sentences), 2 (a paragraph) and 3 (detailed). A level whose LLM request fails or times out is extracted from the text instead, marked `fallback: true` and reported to `onFallback`. Without a client everything is extracted. Blank text gives `[]`, and levels outside 1 to 3 throw a `RangeError`. Text beyond `maxInputLength` (48,000 characters) loses its middle.

`extractConcepts(text)` and `findRelationships(summaries)` are also available.

## Storage providers

- **`LocalStorageProvider(basePath, { id, name, maxSizeBytes })`**: one private file per object, 5 GB unless `maxSizeBytes` says otherwise.
- **`GoogleDriveProvider(credentials, { id, name, folderId, folderName, createClient })`**: needs the optional `googleapis` package and the `drive.file` scope.

`connect()` resolves to false on failure, with the reason in `getLastError()`. To write your own, see [Extending](EXTENDING.md#storage-providers).

## Errors

Errors with a known cause extend `InfiniteContextError` and carry `type`, `code`, `details`, `recoverable` and `cause`.

Problems in background work go to stderr by default. Nothing is written to log files unless you ask:

```typescript
import { errorHandler } from '@ototao/infinite-context';

errorHandler.configure({ logDirectory: './logs', level: 'error', console: false });
errorHandler.addErrorListener((error) => report(error.code));
```

## Types

The central one is the chunk:

```typescript
interface Chunk {
  id: string;
  content: string;
  embedding: number[];
  metadata: Metadata;       // domain, timestamp, source, tags, userId, bucketId, … and your own fields
  summaries: ChunkSummary[]; // { level, content, concepts, fallback? }
  memory?: MemoryMetadata;   // weight, access count and decay, used in ranking
}
```

`metadata.deletionStatus` is `active`, `redacted` or `deleted`. See [`src/core/types.ts`](../src/core/types.ts) for the rest.
