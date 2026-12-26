# Architecture

```mermaid
graph TD
    App[Application or CLI] --> IC[InfiniteContext]
    IC --> MM[MemoryManager]
    IC --> PC[PromptCategorizer]
    IC --> ME[MemoryExtractor]
    IC --> SE[SummarizationEngine]
    IC --> BM[Backup, import, export]
    MM --> B[Buckets and VectorStores]
    MM --> HR[HierarchicalRetriever]
    MM --> PS[ProfileStore]
    MM --> GL[GovernanceLedger]
    MM --> MS[ManifestStore]
    MM --> SP[StorageProviders]
    MM --> MO[MemoryMonitor]
```

## Components

- **InfiniteContext** (`src/index.ts`): the public facade. It turns options into chunks, picks buckets and wires the parts together.
- **MemoryManager**: owns one store. It keeps buckets, stored content, profiles, receipts and the search index in step, and does all persistence.
- **Bucket** and **VectorStore**: a tree of named buckets, each holding chunks with exact search. An ID is held by one bucket at a time. Every change is reported to the manager as an event.
- **HierarchicalRetriever**: one index over all live chunks, updated incrementally. It narrows down by domain, category and trace, or searches flat. From 2,000 chunks it scans an HNSW graph where `hnswlib-node` is installed, and re-ranks the candidates exactly.
- **ProfileStore**: facts written by hand and profiles extracted from episodes ([ADR 0001](adr/0001-profile-memory-governance.md)).
- **GovernanceLedger**: signed, hash-chained receipts and their keyring ([ADR 0002](adr/0002-governance-receipts.md)).
- **ManifestStore**: reads and atomically writes `manifest.json`, and detects another process writing it.
- **StorageProvider**: where chunk content goes. See [Extending](EXTENDING.md#storage-providers).
- **PromptCategorizer**: keyword, vector and learned matching of prompts to buckets ([Categorization](CATEGORIZATION.md)).
- **MemoryMonitor**: usage statistics and alerts ([Memory monitoring](MEMORY_MONITORING.md)).

## Data flow

**Storing.** The text is embedded and summarized, stamped with its bucket and hashed. It is written to a provider first and joins the bucket only when that succeeded. Then the manifest is saved. The provider of the preferred tier is tried first, then the others by tier.

**Retrieving.** The query is embedded, with excluded concepts projected away ([design note](COMPOSITIONAL_MEANING.md)). Similarity is multiplied by the memory's weight, which feedback raises or lowers and which decays while the memory is not used. Erased and expired memories are skipped before results are counted. Results are copies.

**Opening.** `initialize()` loads the manifest and then every chunk, verifying its hash. A chunk that cannot be read (provider missing, file damaged) keeps its place and is listed by `getUnhealthyChunks()`. It is restored when its provider is added or the fault is gone.

## On disk

```
<basePath>/
  manifest.json          buckets, chunk locations, profiles, receipts, pending erasures
  storage/<uuid>         one JSON file per chunk
  governance/            receipt keyring and private keys
  backups/<backup-id>/   see BackupManager
```

Files have mode 0600 and directories 0700. Nothing is encrypted: use an encrypted volume where that matters.

The manifest holds a chunk's scoping metadata (user, domain, tags, sensitivity, retention) so that memories can be matched and erased while their provider is offline.

## Guarantees

- **Writes are atomic.** A crash leaves the old or the new version of a file, never half of one. A damaged or newer manifest is refused and left untouched.
- **Erasures survive failure.** The manifest records an erasure before content is overwritten. From then on the original is not loaded again, and the overwrite is retried until it succeeds. `flush()` rejects while one is outstanding.
- **Erasure covers what was derived.** Embeddings, summaries, copied metadata, inferred tags and bucket names go too. Scoping metadata stays, so the marker can still be found.
- **One writer.** A second process writing the same store gets an error instead of overwriting the first one's changes. It is a check before writing, not a lock.

They do not extend to backups, exports, the storage medium (SSD wear levelling, filesystem snapshots) or a provider's own backups.

## Limits

- All chunks and embeddings are held in memory. The manifest is rewritten as a whole on each change, and is the first thing to slow down in large stores.
- No encryption, access control or multi-process use.
- IVF indexes are reserved but not implemented.
