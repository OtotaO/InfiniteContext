/**
 * Advanced usage example for InfiniteContext: monitoring, backups, export and
 * import, data integrity and vector index files.
 *
 * It needs an OpenAI API key, keeps its data in
 * ~/.infinite-context-advanced-example, and writes exports and index files to a
 * temporary directory that it removes at the end.
 *
 * Run it with: npm run example:advanced
 */

import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { InfiniteContext, StorageTier, type Chunk } from '../src/index.js';
import { openaiClient, runExample } from './setup.js';

const SAMPLE_TEXTS = [
  'InfiniteContext gives AI systems a memory that outlives a single conversation.',
  'Buckets organize information by domain and topic, and can contain other buckets.',
  'Vector-based retrieval enables semantic search across all stored information.',
  'Multi-level summarization generates summaries at different levels of abstraction.',
  'Storage providers keep memories on the local disk or in a cloud service.',
  'Every stored chunk carries a hash, so that a damaged one can be recognized.',
  'Backups protect against data loss.',
  'Exports move memories between systems.',
];

async function main() {
  const openai = openaiClient();
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'infinite-context-example-'));

  const context = new InfiniteContext({
    basePath: path.join(os.homedir(), '.infinite-context-advanced-example'),
    openai,
    embeddingModel: 'text-embedding-3-small',
  });
  context.addMemoryAlertHandler((alert) => {
    console.log(`[ALERT] ${alert.message}`);
    context.acknowledgeMemoryAlert(alert.id);
  });

  try {
    await context.initialize({
      enableMemoryMonitoring: true,
      memoryMonitoringConfig: {
        bucketSizeThresholdMB: 100,
        providerCapacityThresholdPercent: 80,
        monitoringIntervalMs: 60_000,
      },
    });

    const chunks = await storeSamples(context);
    await backUp(context);
    await exportAndImport(context, chunks, outputDir);
    await verifyIntegrity(context, chunks[0]);
    await buildIndex(context, chunks, outputDir);
  } finally {
    // Writes the last changes to disk and stops the monitoring.
    await context.shutdown();
    await fs.rm(outputDir, { recursive: true, force: true });
  }

  console.log('\n===== Example Complete =====');
}

async function storeSamples(context: InfiniteContext): Promise<Chunk[]> {
  console.log('=== Storing content ===');

  const ids = new Set<string>();
  for (const [index, text] of SAMPLE_TEXTS.entries()) {
    ids.add(
      await context.storeContent(text, {
        bucketName: 'documentation',
        bucketDomain: 'features',
        metadata: { source: 'example', tags: ['documentation', `feature-${index + 1}`] },
        preferredTier: StorageTier.LOCAL,
      })
    );
  }

  const chunks = context.listMemories({ domain: 'features' }).chunks.filter((chunk) => ids.has(chunk.id));
  console.log(`Stored ${chunks.length} chunks`);
  return chunks;
}

async function backUp(context: InfiniteContext): Promise<void> {
  console.log('\n=== Backup ===');

  const backup = await context.createBackup({ maxBackups: 5 });
  console.log(`Backup created: ${backup.id}`);
  console.log(`Size: ${(backup.stats.totalSize / 1024).toFixed(2)} KB`);
  console.log(`Chunks: ${backup.stats.chunkCount} in ${backup.stats.bucketCount} buckets`);

  const backups = await context.listBackups();
  console.log(`Available backups: ${backups.length}`);

  // To go back to it, replacing everything stored since:
  // await context.recoverFromBackup({ backupId: backup.id, overwriteExisting: true });
}

async function exportAndImport(context: InfiniteContext, chunks: Chunk[], outputDir: string): Promise<void> {
  console.log('\n=== Export and import ===');

  const complete = await context.exportChunks(chunks, {
    format: 'jsonl',
    outputPath: path.join(outputDir, 'data.jsonl'),
    compress: true,
    includeEmbeddings: true,
    includeSummaries: true,
  });
  console.log(`Exported ${complete.count} chunks to ${complete.path} (${(complete.size / 1024).toFixed(2)} KB)`);

  const readable = await context.exportChunks(chunks, {
    format: 'csv',
    outputPath: path.join(outputDir, 'data.csv'),
    includeEmbeddings: false,
    includeSummaries: true,
  });
  console.log(`Exported ${readable.count} chunks to ${readable.path} (${(readable.size / 1024).toFixed(2)} KB)`);

  // These chunks are still in the store, so importing them again skips them.
  const result = await context.importChunks({ inputPath: complete.path });
  console.log(`Imported ${result.succeeded}, failed ${result.failed}, skipped ${result.skipped}`);
}

async function verifyIntegrity(context: InfiniteContext, chunk: Chunk): Promise<void> {
  console.log('\n=== Data integrity ===');

  // Storing a chunk records its hash in its metadata.
  const storedHash = chunk.metadata.hash as string;
  const intact = await context.verifyChunkIntegrity(chunk, storedHash);
  console.log(`Stored chunk is valid: ${intact.isValid}`);

  const damaged = { ...chunk, content: `${chunk.content} (changed)` };
  const result = await context.verifyChunkIntegrity(damaged, storedHash);
  console.log(`Changed chunk is valid: ${result.isValid}`);
  for (const error of result.errors) console.log(`  ${error.type}: ${error.message}`);

  // Incomplete metadata can be rebuilt. Changed content cannot: restore a backup.
  const repaired = await context.repairChunk(damaged, result);
  console.log(`Changed chunk can be repaired: ${repaired !== null}`);
}

async function buildIndex(context: InfiniteContext, chunks: Chunk[], outputDir: string): Promise<void> {
  console.log('\n=== Vector index files ===');

  const dimension = chunks[0].embedding.length;
  const suggested = await context.getOptimalIndexParams(chunks.length, dimension);
  const params = await context.optimizeIndex(chunks, suggested, { targetMemoryUsage: 512 * 1024 * 1024 });
  console.log(`Index type for ${chunks.length} vectors of ${dimension} dimensions: ${params.type}`);

  const memoryUsage = await context.estimateIndexMemoryUsage(params, chunks.length);
  console.log(`Estimated memory usage: ${(memoryUsage / (1024 * 1024)).toFixed(2)} MB`);

  const rebuilt = await context.rebuildIndex(chunks, params, path.join(outputDir, 'chunks.index.json'));
  console.log(rebuilt ? 'Index written' : 'The index could not be written');
}

runExample(main);
