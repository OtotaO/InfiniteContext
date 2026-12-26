# Changelog

## Unreleased

The whole repository was audited; [docs/AUDIT.md](docs/AUDIT.md) lists what was found and fixed.

### Upgrading

Stores written by earlier versions open unchanged. Open them once with all their providers connected, so that later erasures can find every memory. Backups made by earlier versions are refused: they never contained any memories. Make a new one.

**Behaviour**

- `recoverFromBackup` throws when it fails instead of returning `false`, and leaves the store as it was. It only replaces a store that holds data with `overwriteExisting: true`.
- `importChunks` skips memories that are already stored unless `onConflict` says otherwise.
- `initialize()` rejects if the store's storage folder is missing, or if Google Drive was requested and cannot be connected.
- `flush()` and `shutdown()` reject when a change could not be saved, for example while an erasure waits for a provider.
- `redactMemories` and `deleteMemories` skip memories on legal hold and report them as `held`. They reject a filter that is present but undefined or empty, or unknown, and so does `exportMemories`.
- Content on legal hold cannot be overwritten, and erased content cannot be stored again under its ID.
- `exportChunks` compresses when the file name ends in `.gz`, unless `compress` is false.
- Recovering a backup also removes what local providers added after it hold. It refuses while the folder of a provider in the backup is missing.
- `recoverFromBackup` on an instance refuses folders that the instance does not read, and a backup of another store that still uses the same folders.
- Buckets cannot be changed after `shutdown()`, nor moved into another store.
- An import files memories stored with `storePromptAndOutput` under their domain, category and trace again, instead of a root bucket named after the trace.
- Above 2,000 memories, searches rank by weighted score as exact ones do, so results can differ.
- A bare "no" is no longer read as an exclusion ("docker no space left"). Write "without", "with no" or a comma.
- Command line: surplus words are an error, so quote text and values with spaces. `export` exits with code 1 if some memories could not be read. `restore` prints the ID of the backup. Problems that a command gets past appear on standard error. Ctrl-C lets a running backup, restore or export finish first; a second one ends it at once.
- Profile snippets are only those of the given `userId`. Without one, only those of profiles stored without a user.
- `setProfilePrivacy({ enabled: false })` also hides profiles that already exist.
- Names are only taken from "My name is …", and profile facts only from what users state about themselves, not from quoted text. Facts already stored are not changed.

**Removed or renamed**

| Before | Now |
| --- | --- |
| `Bucket.getDirectChunks()` | `Bucket.getChunks()` |
| `VectorStore.getChunks()` | `VectorStore.getAllChunks()` |
| `MemoryMonitor.registerBuckets()`, `registerProviders()` | the `sources` argument of the constructor |
| `MemoryManager.storeUserProfileMemory(profile, …)` | `storeUserProfileMemory(profile)`: profiles are kept in the manifest, not with a provider |
| `BackupOptions.includeVectorStores` | drop it: embeddings are always included |
| `ExportOptions.redactDeleted`, `ImportOptions.redactDeleted`, `ImportOptions.includeDeleted` | drop them: erased content is never exported or imported |
| types `HierarchicalMemoryRecord`, `StorageProviderInfo` | they were not used |
