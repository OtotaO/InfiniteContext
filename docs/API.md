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
| `openai` | OpenAI client, used for embeddings and for summaries on request |
| `embeddingFunction` | `(text) => Promise<number[]>`. Takes precedence over `openai` |
| `llmClient` | OpenAI-compatible chat client for `summarize()` and for imports with `generateSummaries`. Takes precedence over `openai` |
| `embeddingModel` | Default `text-embedding-3-small` |
| `llmModel` | Chat model used with that client. Default `gpt-3.5-turbo` |
| `summarizerOptions` | `{ timeoutMs, maxInputLength, onFallback }`, see [SummarizationEngine](#summarizationengine) |
| `memoryExtractor` | Decides how prompts and outputs are filed, see [Extending](EXTENDING.md#memory-extractors) |
| `categorizerOptions` | `{ cacheSize, cacheExpiration, enableLearning, defaultThresholds }`, see [Categorization](CATEGORIZATION.md) |
| `profileMemory` | Profile privacy settings. When given, they replace the ones saved with the store |
| `googleDriveCredentials` | Connects Google Drive during `initialize()` |
| `storageProviders` | More providers to connect during `initialize()` |

### Lifecycle

- **`initialize(options?)`** opens the store. Rejects, changing nothing, if an option is invalid, the store is damaged, was written by a newer version or has lost its storage folder, or a requested provider cannot be connected. It can then be called again. Options:
  - `googleDriveCredentials`, and `addGoogleDrive: false` to leave Drive out
  - `enableMemoryMonitoring` starts the timer. `memoryMonitoringConfig` also applies without it, to `checkMemory()`
  - `initializeCategorizer` (default: whether embeddings are available), `categorizerOptions`
- **`flush()`** resolves when every change so far is on disk. Rejects if one is not, for example while an erasure waits for an unavailable provider.
- **`shutdown()`** flushes, stops monitoring and disconnects storage. The instance cannot be used afterwards.
- **`addStorageProvider(provider)`** connects and adds a provider, and restores memories it already holds.
- **`getUnhealthyChunks()`** lists memories that cannot be read now, and why: their provider is offline, or their file is missing or damaged. Nothing else shows them, but erasures reach them.
- **`getMemoryManager()`** returns the [MemoryManager](#memorymanager). Do not keep it: recovery replaces it.

### Storing

Both methods resolve to the ID of the new memory once its content is stored.

```typescript
await context.storeContent(text, { bucketName: 'notes', bucketDomain: 'work' });
await context.storePromptAndOutput(prompt, output, { userId: 'user-1' });
```

`storeContent` uses the first bucket that was given that name and domain, or creates it. Traces, and buckets named after a prompt or by a memory extractor, are not used. The defaults are `default` and `general`. `storePromptAndOutput` picks the bucket itself, or uses `overrideBucket: { name, domain }` and learns from it. Both take:

| Option | Meaning |
| --- | --- |
| `metadata` | Stored with the memory, e.g. `{ source, tags }` |
| `userId` | Recorded, so that memories can be listed, exported and erased by user |
| `episodeId`, `traceId` | Recorded; a trace groups episodes in hierarchical retrieval |
| `retentionPolicy` | `transient`, `standard`, `archive` or `legal_hold`. Only `legal_hold` changes behaviour: it protects from erasure |
| `expiresAt` | ISO time after which the memory, and the profile extracted from it, are no longer returned |
| `sensitivity` | `public`, `internal`, `confidential` or `restricted`. A label to filter by, not an access control |
| `summarize` | Keep a summary with the memory, extracted from its text without a model. Default true |
| `preferredTier` | Storage tier to try first. Default `StorageTier.LOCAL` |
| `extractProfile` | Also extract a [user profile](#profiles) from what the user wrote: only what they state about themselves, not questions or quotations. Default false |

Independently of `extractProfile`, `storePromptAndOutput` records the attributes its memory extractor returns in the memory itself, under `metadata.extractedMemory`. The built-in extractor finds the name and preferences the user states. The [profile privacy settings](#profiles) apply to them.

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
| `includeProfiles`, `userId`, `maxProfileSnippets` | Attach matching profile snippets of that user. Without `userId`, only of profiles stored without one. `userId` does **not** filter the memories |

- **`assembleAgentContext(query, options?)`** resolves to `{ contentResults, profileSnippets }`.
- **`recordMemoryFeedback(chunkId, 'approve' | 'neutral' | 'rebut')`** raises or lowers a memory's weight in ranking.
- **`summarize(text, { levels })`** resolves to one string per level, 1 (default) to 3.
- **`updateCategorizer()`** makes the categorizer pick up current buckets.

### Governance

A `MemoryQuery` selects by `userId`, `domain`, `bucket` or `bucketName` (a name), `bucketId`, `tag`, `tags` (all of them) and `sensitivity`. All given fields must match, and `{}` matches everything. A bucket filter includes the buckets below it. Hand-written facts have no bucket ID, so `bucketId` never matches them.

- **`listMemories(query?)`** returns `{ chunks, profileMemories, userProfiles }`. Expired and deleted ones need `includeExpired`, `includeDeleted`.
- **`redactMemories(query, reason?, options?)`** and **`deleteMemories(query, reason?, options?)`** erase content, expired memories included, and return `{ matched, changed, held? }`. They reject a filter that is present but empty, or unknown. `options.overrideLegalHold` includes memories on legal hold. In a store written before the changes in the [changelog](../CHANGELOG.md), a memory that has not been readable since is counted as `held` if it may match. The change applies at once; await `flush()` for storage.
- **`purgeExpired(reason?)`** deletes the content of what has expired, profiles included.
- **`exportMemories(query?)`** returns what `listMemories` does, and leaves a receipt. It rejects the same filters as an erasure.
- **`getGovernanceReceipts()`**, **`verifyGovernanceReceipts()`** (→ `{ valid, brokenIndex, count }`) and **`getSigningJwks()`** (public keys for others to verify with). See [ADR 0002](adr/0002-governance-receipts.md) for what receipts prove.

Extracted user profiles are only matched by queries for everything or for a user, not by queries for a domain, bucket, tag or sensitivity. See [ADR 0001](adr/0001-profile-memory-governance.md).

### Profiles

- **`upsertProfileMemory({ userId, domain, key, value, … })`** stores a fact and returns it with its `id`. Pass that `id` to replace it; without one a new fact is added. The value of a fact on legal hold cannot be replaced.
- **`getUserProfileMemories(userId?)`** returns profiles extracted from episodes, of all users if none is given.
- **`deleteUserProfileMemory({ profileId } | { userId })`** resolves to the number removed.
- **`setProfilePrivacy(settings)`**, **`getProfilePrivacy()`**: `enabled: false` stops extraction and hides existing profiles. What is stored can still be listed, exported and erased with the [governance](#governance) methods. `disabledFields` (`preferences`, `interests`, `emotionalState`, `behavioralPatterns`) and `disabledFieldKeys` do so for parts of them.

### Backup and recovery

- **`createBackup({ backupPath, maxBackups, includeBuckets, excludeBuckets })`** backs up to `<basePath>/backups` unless told otherwise, and resolves to the backup's metadata.
- **`recoverFromBackup({ backupId, backupPath, overwriteExisting, keepReplacedData })`** replaces the store with a backup, by default the one `findLatestBackup()` names, after checking all its hashes. It throws if that fails, leaving the store as it was, unless the error says that the backup was recovered but the store could not be opened. A store that holds data is only replaced with `overwriteExisting: true`. Everything stored since is then removed, memories on legal hold included, also from local providers added after the backup; if the folder of one is unavailable, once it is back. It refuses if the folder of a provider that is in the backup or configured on the instance is missing. In a folder outside the store it only removes what this store kept there, and it leaves such a folder alone, with a warning, if the provider is given another one. A copy of a store shares these folders with the original, so what is erased in one is gone from both; recovering a backup of the original into the copy is refused while they do. Content held by other providers is not deleted there. `localStoragePath` and `localStoragePaths` (provider ID to folder) default to the providers configured on the instance. Another folder than the one the instance reads is refused.
- **`findLatestBackup(backupPath?)`** resolves to the newest readable backup of this store. Newer ones that cannot be read are reported to the error handler.
- **`listBackups(backupPath?)`** and **`deleteBackup(backupId, backupPath?)`**.

Backups contain private signing keys, are not encrypted, and still hold content erased after they were made. Content held by other providers is not included (`stats.externalChunks`).

### Import and export

- **`exportChunks(chunks, { outputPath, format, compress, includeEmbeddings, includeSummaries, bucketName, bucketDomain, filter, includeDeleted })`**. Formats are `json`, `jsonl` and `csv`, inferred from the file name. A name ending in `.gz` is compressed unless `compress` is false. Embeddings and summaries are included by default. Unlike `exportMemories`, it leaves no receipt.
- **`importChunks({ inputPath, onConflict, dryRun, bucketName, bucketDomain, generateEmbeddings, generateSummaries, reviveErased, allowHashMismatch, … })`** resolves to the counts and the reason for every record not imported.
  - `onConflict`: `skip` (default), `replace` or `new-id`
  - `dryRun` checks the file without storing anything
  - erased IDs are skipped unless `reviveErased` is set, and memories on legal hold are never replaced, also while the provider that holds them is offline

### Monitoring

`getMemoryStats()`, `checkMemory()`, `getMemoryAlerts(includeAcknowledged?)`, `acknowledgeMemoryAlert(id)` and `addMemoryAlertHandler(handler)`. See [Memory monitoring](MEMORY_MONITORING.md).

### Integrity and index files

Stored content is verified whenever it is loaded. These are for your own checks and files:

- **`verifyChunkIntegrity(chunk, storedHash?)`** resolves to `{ isValid, errors }`; **`repairChunk(chunk, result)`** to a repaired copy, or null if the content itself is damaged. Hashes detect corruption, not a deliberate change by someone who can also change the hash.
- **`rebuildIndex(chunks, params, outputPath)`** writes a standalone flat or HNSW index file. An HNSW file can miss matches when it holds hundreds of identical embeddings; use a flat one for such data. **`getOptimalIndexParams`**, **`estimateIndexMemoryUsage`** and **`optimizeIndex`** help choose parameters. The exported `indexManager` can merge, split, load and search such files. Searches in the store do not use them.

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

- **Buckets**: `createBucket`, `getBucket(id)` at any depth, `getBuckets()` (roots), `removeBucket(id)`, which erases everything below it, leaves a receipt and throws if it contains a legal hold. A bucket ID can be used once per store.
- **Chunks**: `createChunk`, `addAndStoreChunk(bucket, chunk, tier?)`, `storeChunk(chunk, tier?)` to save an edited chunk, `retrieveChunk(id)`, `findChunk(id)`, `getAllChunks()`, `getUnhealthyChunks()`. A chunk given to `bucket.addChunk` directly is stored in the background, and `flush()` rejects if that failed. An ID added to a second bucket moves there. An erased chunk cannot be stored again under its ID, nor an erased profile. A copy added before `initialize()` of a chunk that the store has erased, or holds in another version on legal hold, is dropped with a warning. So is a fact given before `initialize()` for one on legal hold.
- **Search**: `searchMemory`, `flatSearchMemory`, `searchBuckets`, `findRelevantBuckets`, `embed`, `embedQuery`.
- **Monitoring**: `configureMemoryMonitoring(config)`, `startMemoryMonitoring(config?)`, `stopMemoryMonitoring()`, `addAlertHandler`, `removeAlertHandler`.
- **Providers**: `attachStorageProvider(provider)` connects first, `addStorageProvider(provider)` expects a connected one. `getStorageProvider(s)`, `removeStorageProvider(id)`.
- **Receipts**: `verifyGovernanceReceipt(receipt)`, `rotateSigningKey()`, `getSigningPublicJwk()`, and `matchesErasedContent(receipt, id, content)` to check whether an erased record had a certain content.

## Bucket and VectorStore

A `Bucket` has a name, a domain, chunks and sub-buckets: `addChunk(s)`, `updateChunk`, `removeChunk`, `search(vector, k, recursive)`, `addSubBucket`, `addExistingSubBucket` (moves a bucket within its store), `getSubBuckets`, `removeSubBucket`, `getAllChunks`, `getChunkCount`. Changes to buckets of a manager are persisted by it. A change that would lose content on legal hold, or bring back erased content, throws. So does any change after `shutdown()`.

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

Errors with a known cause extend `InfiniteContextError` and carry `name`, `code`, `details`, `recoverable` and `cause`. Listeners also get `recoverable` ones, which did not stop the operation, such as a damaged backup that was skipped.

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
