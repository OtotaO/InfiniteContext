# Project Audit — 2026-06

A four-part read-only audit (core, utils, providers/API/CLI, categorization/
summarization/scripts/docs) plus a packaging/CI pass. Findings are tracked here
with status. **Fixed** items have landed.

**Update, 2026-12:** a second, line-by-line audit covered the whole repository
again. Every item below is now fixed, as are the further defects it found, except
for those listed at the end.

The through-line: governance was cryptographically sound (signed, chained
receipts) but **operationally hollow** — the operations the receipts attested did
not reach the storage layer. The first fix closes that gap.

## Critical

- [x] **Erasure was not durable — deleted/redacted content resurrected on restart.**
  `mutateMemories` mutated only in-memory `VectorStore` copies; the manifest
  stores only chunk IDs/locations, and the provider blob was never rewritten, so
  `restoreManifestChunk` reloaded the original ACTIVE chunk on restart. **Fixed:**
  mutations now overwrite the on-disk blob in place (`StorageProvider.update`),
  drained on shutdown; redacted/deleted tombstones survive restart; `retrieveChunk`
  is gated by `isRetrievable`. (`MemoryManager.mutateMemories`, `persistChunkMutation`)

## High

- [x] **One redaction broke all flat retrieval.** Redacted chunks have `embedding: []`;
  `VectorStore.search` scored them and threw "Vectors must have the same dimension".
  **Fixed:** search excludes DELETED/REDACTED and guards on embedding dimension;
  `addChunk` tolerates empty-embedding tombstones; the hierarchical retriever indexes
  only retrievable, non-empty-embedding chunks.
- [x] **`MemoryManager.retrieveChunk` was an ungoverned read path** (returned raw blobs
  with no lifecycle filter). It now refuses erased chunks and verifies the hash of
  what it loads.
- [x] **Path traversal in `BackupManager`** — unsanitized `backupId` joined into paths
  feeding `fs.rm(recursive, force)` via public `deleteBackup`/`recoverFromBackup`.
  (`BackupManager.ts:412,527`)
- [x] **Path traversal in `LocalStorageProvider`** — `retrieve`/`exists`/`delete` join
  unvalidated `location.key` into `basePath`. (`LocalStorageProvider.ts`)
- [x] **`recoverFromBackup({overwriteExisting})` destroys live data** with no safety copy
  and a no-op rollback; failure surfaces only as `false`. (`BackupManager.ts:262-287`)
- [x] **`removeBucket` never invalidates the cached retriever** — removed buckets' chunks
  remain retrievable until an unrelated mutation. (`MemoryManager.ts`)
- [x] **Every chunk mutation forces a full retriever + HNSW rebuild** (no `markDelete`,
  no incremental delete). (`HierarchicalRetriever`)
- [x] **Backup re-redacts already-redacted chunks**, invalidating their stored hash so
  restored chunks fail integrity checks; DELETED is downgraded to REDACTED.
- [x] **Integrity verification is theater** — backup hash covers only `metadata.json`;
  export chunk hashes are never checked on import and get re-stamped over tampered
  content. (`BackupManager.ts:172`, `DataPortability.ts:166`)
- [x] **Adaptive learning is dead on arrival** — feedback keyed by `"name/domain"` can
  never match category UUIDs. (`index.ts` vs `AdaptiveStrategy.ts`)
- [x] **llamafile build produces a broken artifact** — `dependencies: {}` bundles nothing;
  wrapper runs the library entry, not `cli.js`. (`scripts/build-llamafile.js`)
- [x] **Failed Google Drive connect is silently swallowed** — writes fall back to local
  disk with no alert. (`index.ts` + `GoogleDriveProvider.ts`)

## Medium (selected)

- [x] CSV export/import round-trip broken (unescaped delimiters, newline-shattering
  split, `split(':',2)` truncation, dropped `deletionStatus`/`hash`/`sensitivity`).
- [x] `importChunks` reports success while persisting nothing (no manager passed).
- [x] Main search path ignores memory lifecycle (decay/stale/rebut/expiry) — applied in
  `VectorStore.search` but not the hierarchical path.
- [x] Leaked test handle = ErrorHandler's never-closed winston `File` transports.
- [x] World-readable (0644) chunk blobs and `manifest.json` (plaintext profile memories).
- [x] Unattested profile deletion; profile redaction orphans the unredacted blob.
- [x] `VectorStore.search`/`getChunk` return live internal references (clone invariant).
- [x] Constructor silently ignores `categorizerOptions`/`googleDriveCredentials`/`defaultThresholds`.
- [x] Inverted `CategoryCache` eviction; unbounded keyword scores short-circuit semantics.
- [x] Manifest-write failure misclassified as provider failure → duplicate orphan blobs.
- [x] Partial LLM summarization yields duplicate level keys; empty input pushes `undefined`.
- [x] Docs drift: ARCHITECTURE.md omits governance/profile/negation/hierarchical subsystems.

## Packaging / hygiene

- [x] `npm pack`/`publish` broken by `prepare: lefthook install` (use `|| exit 0`).
- [x] ~15 of 22 runtime deps never imported (`mongodb`, `sqlite3`, `express`, `fastify`,
  `ioredis`, …) — source of most of the 16 high `npm audit` vulns.
- [x] No `files` field — a publish ships tests/docs/scripts.
- [x] `lint` script with no eslint config; several utils modules lack dedicated tests.

## Found in 2026-12 (selected, all fixed)

- Backups contained no memories: they copied neither the manifest nor the stored
  chunks. The format is new, and backups in the old one are refused.
- Imports overwrote or revived erased memories.
- Extracted profiles were also written to a storage provider, where erasure never
  reached them.
- Erasure left the original text in copied metadata (`prompt`, `output`), inferred
  tags, bucket names and the categorizer.
- Receipts carried a plain hash of erased content, which can be reversed for short
  values ([ADR 0002](adr/0002-governance-receipts.md)).
- An erasure that failed to reach storage was forgotten on restart.
- A query with an undefined filter, such as `{ userId: undefined }`, erased
  everything.
- Two processes could silently overwrite each other's manifest.
- A question containing any negation ("why can't I log in") was searched for the
  opposite of its topic.
- Creating a bucket or adding a provider before `initialize()` could overwrite the
  store with an empty one.
- Words of an erased prompt lived on as the name of the bucket it was filed in.
- Chunks added to a bucket directly were never stored.
- Stored copies were deleted or replaced before the manifest that listed them was
  saved, so a full disk could lose a memory.
- A copy of a chunk taken before its erasure, or an import, could bring the content
  back; content on legal hold could be overwritten.
- Moving a sub-bucket left it under its old parent too.
- Profile snippets without a `userId` came from every user.

A second review of those fixes found more, now fixed too:

- A chunk moved into a bucket that was removed meanwhile lost its only copy.
- Attaching a bucket, or filling one before `initialize()`, could bring back
  erased content or replace content on legal hold.
- A bucket moved out of its store kept its content on disk after an erasure.
- After an export and import, words of an erased prompt lived on as bucket names.
- Recovery deleted blobs that the backup listed but lacked, and those of other
  stores in a shared folder, and forgot erasures waiting for a missing folder.
- Overlapping rebuilds of one index file could leave an older one in place.
- An erasure with a misspelled filter name, or without a query, erased everything.
- Recovering a copy of a store changed files of the original in folders that both
  use.
- A marker of an erased memory could carry text in its summaries.
- Many nearly identical memories made others unfindable in the HNSW graph.

## Open

- A crash between writing a chunk and saving the manifest can leave its file behind,
  unlisted ([limits](ARCHITECTURE.md#limits)).
- Recovery only knows the local folders that the index, the backup or the caller
  names. Memories in the folder of a provider that was removed from the store, or
  whose index is lost, stay there without a message, and a backup made inside a
  copy of a store can still be recovered over folders shared with the original.
- Content, backups and exports are not encrypted.
- Removing the newest receipts is not detectable from the store alone.
- The manifest is rewritten as a whole on every change, which limits very large
  stores.
- The library detects a second process writing to a store but does not lock it. The
  command line does.
- `googleapis` 175 depends on a `gaxios` release with moderate advisories. This
  repository overrides it; projects that install the package need the same
  override. Newer `googleapis` releases require Node.js 22.
- The Google Drive provider is tested against a fake client only.
