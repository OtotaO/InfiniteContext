# InfiniteContext

Long-term memory for AI systems: store text, find it again by meaning, and erase it for real when asked.

InfiniteContext is a TypeScript library and command line. It keeps memories in a hierarchy of buckets, on local disk or other storage, and searches them with embeddings from OpenAI or any function you supply.

**Status: pre-release (0.1).** Everything runs in one process that holds the whole index in memory, and only one process may use a store at a time. Content is stored unencrypted, in files readable by their owner only.

## Features

- **Semantic retrieval**: flat or hierarchical (domain → category → trace → episode), exact for small stores and approximate (HNSW) from 2,000 memories. "Notes without X" ranks away from X.
- **Automatic categorization** of prompts and outputs, which learns from corrections.
- **Governance**: redact, delete, export and list by user, domain, bucket, tag or sensitivity; legal hold and expiry; signed, tamper-evident receipts.
- **User profiles**: hand-written facts and facts extracted from what a user said, with privacy settings.
- **Storage providers**: local filesystem and Google Drive built in; add your own.
- **Summaries** at three levels of detail on request, by an LLM or extractively without one.
- **Backup and recovery**, import and export (JSON, JSONL, CSV), integrity checks, usage monitoring.

## Installation

Requires Node.js 20 or newer. Not yet published to npm, so install from source:

```bash
git clone https://github.com/OtotaO/InfiniteContext.git
cd InfiniteContext
npm install
npm run build
```

The unscoped package `infinite-context` on npm is unrelated to this project.

Two dependencies are optional. Without `hnswlib-node` (a native module) all searches are exact. `googleapis` is only needed for Google Drive.

## Basic usage

```typescript
import { InfiniteContext, OpenAI } from '@ototao/infinite-context';

const context = new InfiniteContext({
  openai: new OpenAI({ apiKey: process.env.OPENAI_API_KEY }),
});
await context.initialize();

await context.storeContent('The launch review is on Thursday at ten.', {
  bucketName: 'meetings',
  bucketDomain: 'work',
  userId: 'user-1',
  metadata: { tags: ['launch'] },
});

// text-embedding-3-small scores related texts around 0.3 to 0.6.
const results = await context.retrieveContent('When do we review the launch?', { minScore: 0.3 });
for (const { chunk, score } of results) {
  console.log(score.toFixed(2), chunk.content);
}

await context.shutdown();
```

Writes happen in the background. `flush()` resolves when everything so far is on disk, and rejects if something is not. Call `shutdown()` before exiting.

### Without OpenAI

```typescript
import { InfiniteContext } from '@ototao/infinite-context';

const context = new InfiniteContext({
  basePath: './memory',
  embeddingFunction: async (text) => myModel.embed(text), // returns number[]
});
```

`llmClient` likewise accepts any client with OpenAI's `chat.completions.create`. It writes the summaries of `context.summarize()`; those kept with a stored memory are always extracted from its text.

### Erasing memories

```typescript
context.deleteMemories({ userId: 'user-1' }, 'user request');
await context.flush(); // the content is now gone from storage

const { valid } = context.verifyGovernanceReceipts();
```

- `redactMemories` erases content and keeps a visible marker; `deleteMemories` also hides the marker.
- `{}` matches everything. A filter that is present but empty (`{ userId: undefined }`) is rejected, so a missing value cannot erase the whole store.
- Memories with `retentionPolicy: 'legal_hold'` are kept and reported as `held`, unless you pass `{ overrideLegalHold: true }`.
- If storage is unavailable, `flush()` rejects. The erasure is recorded and completed later, also after a restart, and the original is never loaded again.
- **Backups and exports are separate copies.** An erasure does not reach them: delete them yourself (`deleteBackup`).

Expired memories are no longer returned, but stay stored until `purgeExpired()`.

### Prompts and outputs

```typescript
await context.storePromptAndOutput(prompt, output, { userId: 'user-1', traceId: 'thread-7' });

// File it elsewhere, and teach the categorizer.
await context.storePromptAndOutput(prompt, output, {
  overrideBucket: { name: 'visualization', domain: 'data' },
});
```

See [Categorization](docs/CATEGORIZATION.md).

### Google Drive

```typescript
await context.initialize({
  googleDriveCredentials: { clientId, clientSecret, redirectUri, refreshToken },
});
await context.storeContent(text, { preferredTier: StorageTier.CLOUD });
```

`initialize()` rejects if Drive cannot be connected. How to get the credentials is described in the [macOS guide](docs/SETUP_MACOS.md#google-drive-integration) and works the same elsewhere.

### Backup and recovery

```typescript
const backup = await context.createBackup({ maxBackups: 5 }); // in <basePath>/backups

// Replace the store with the backup. Refused without overwriteExisting if it holds data.
await context.recoverFromBackup({ backupId: backup.id, overwriteExisting: true });
```

Backups are unencrypted, include the private keys that sign receipts, and cover local content only: memories held by other providers are counted in `stats.externalChunks`, not copied.

### Import and export

```typescript
const { chunks } = context.exportMemories({ domain: 'work' }); // leaves a receipt
await context.exportChunks(chunks, { outputPath: './work.jsonl', compress: true });

const result = await context.importChunks({ inputPath: './work.jsonl.gz' });
console.log(result.succeeded, result.skipped, result.failed);
```

Exports carry a hash per memory, which the import checks. Memories already in the store are skipped unless `onConflict` says otherwise, and erased ones stay erased.

## Command line

```bash
npm start -- --help
```

It stores, searches, lists, redacts, deletes, exports, imports, backs up and verifies receipts. See [Command line](docs/LLAMAFILE.md#command-line).

## Documentation

- [API reference](docs/API.md)
- [Architecture](docs/ARCHITECTURE.md), including the on-disk layout and guarantees
- [Extending](docs/EXTENDING.md): storage providers, embeddings, LLMs, extractors
- [Categorization](docs/CATEGORIZATION.md) and [memory monitoring](docs/MEMORY_MONITORING.md)
- [Setup on macOS](docs/SETUP_MACOS.md) and [single-file executable](docs/LLAMAFILE.md)
- [Retrieval benchmark](docs/retrieval-benchmark.md)
- Decisions: [profile governance](docs/adr/0001-profile-memory-governance.md), [receipts](docs/adr/0002-governance-receipts.md)
- [Audit of June 2026](docs/AUDIT.md) with the state of each finding

Runnable programs are in [`examples/`](examples): `npm run example:basic`.

## Development

```bash
npm test
npm run typecheck
npm run lint
```

## License

MIT
