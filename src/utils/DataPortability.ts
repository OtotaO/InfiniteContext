/**
 * Data portability: export chunks to JSON, JSONL or CSV files and import them
 * into a memory store, in any combination of format and gzip compression.
 *
 * Exports contain memory content: files are written atomically and readable by
 * their owner only.
 */

import { createReadStream } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { TextDecoder, promisify } from 'util';
import { createGunzip, gzip } from 'zlib';
import type { Bucket } from '../core/Bucket.js';
import type { MemoryManager } from '../core/MemoryManager.js';
import { Chunk, ChunkSummary, EmbeddingFunction, Metadata, StorageTier } from '../core/types.js';
import type { SummarizationEngine } from '../summarization/SummarizationEngine.js';
import { forEachConcurrent } from './Concurrency.js';
import { errorHandler, StorageError, ErrorCodes } from './ErrorHandler.js';
import { ensurePrivateDir, pathExists, writeFileAtomic } from './FileUtils.js';
import { calculateChunkHash, matchesHash } from './IntegrityVerifier.js';
import { isDeleted, isInferredName, isOnLegalHold, isTombstone, sanitizeChunkForExport } from './MemorySafety.js';

/**
 * Export format. JSON files are parsed as a whole, which limits an import to
 * about 500 MB of text; JSONL and CSV files are read piece by piece.
 */
export enum ExportFormat {
  JSON = 'json',
  JSONL = 'jsonl',
  CSV = 'csv',
}

/**
 * Export options
 */
export interface ExportOptions {
  /** Defaults to the format named by the extension of `outputPath`, else JSON. */
  format?: ExportFormat;
  /** File to write, replacing any existing one. `.gz` is appended when compressing. */
  outputPath: string;
  /** Compress with gzip. Defaults to true if `outputPath` ends in `.gz`. */
  compress?: boolean;
  /**
   * Include embeddings (default true). Without them the file is smaller, but
   * importing it requires `generateEmbeddings`.
   */
  includeEmbeddings?: boolean;
  /** Include summaries (default true). */
  includeSummaries?: boolean;
  /** Only export chunks whose bucket has this name. */
  bucketName?: string;
  /** Only export chunks of this domain. */
  bucketDomain?: string;
  filter?: (chunk: Chunk) => boolean;
  /**
   * Include the markers of deleted chunks (default false). Markers of redacted
   * chunks are always included; neither contains the erased content.
   */
  includeDeleted?: boolean;
}

/** What to do with an imported chunk whose id is already in the store. */
export type ImportConflictPolicy =
  /** Keep the stored chunk (default). */
  | 'skip'
  /** Overwrite the stored chunk. It stays in its bucket unless a bucket option is given. */
  | 'replace'
  /** Import the chunk next to the stored one, under a new id. */
  | 'new-id';

/**
 * Import options
 */
export interface ImportOptions {
  inputPath: string;
  /** Defaults to the format named by the file extension, ignoring `.gz`. */
  format?: ExportFormat;
  /** Defaults to true for `.gz` files. */
  decompress?: boolean;
  /** The store to import into. Required unless `dryRun` is set. */
  memoryManager?: MemoryManager;
  /** Read and check everything, but store nothing and call no model. */
  dryRun?: boolean;
  /** Import into this bucket instead of the one recorded in each chunk. */
  bucketName?: string;
  /** Import into this domain instead of the one recorded in each chunk. */
  bucketDomain?: string;
  preferredTier?: StorageTier;
  /** Defaults to `'skip'`. */
  onConflict?: ImportConflictPolicy;
  /**
   * Import chunks whose id was redacted or deleted in this store, under a new
   * id; the marker of the erasure stays. Without it they are skipped under every
   * conflict policy, so importing an old export does not undo an erasure.
   */
  reviveErased?: boolean;
  /** Import chunks that do not match the hash they were exported with. */
  allowHashMismatch?: boolean;
  /** Generate embeddings for chunks that have none. Requires `embeddingFunction`. */
  generateEmbeddings?: boolean;
  embeddingFunction?: EmbeddingFunction;
  /** Replace all summaries with new ones. Requires `summarizationEngine`. */
  generateSummaries?: boolean;
  summarizationEngine?: SummarizationEngine;
  summaryLevels?: number;
  filter?: (chunk: Chunk) => boolean;
  /** Called once per record in the file, whatever its outcome. */
  onProgress?: (progress: ImportProgress) => void;
}

/**
 * Import progress
 */
export interface ImportProgress {
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  skipped: number;
}

/**
 * Export result
 */
export interface ExportResult {
  path: string;
  format: ExportFormat;
  count: number;
  size: number;
  compressed: boolean;
}

export interface SkippedImportChunk {
  chunkId?: string;
  /** Position of the record in the file, from 0. */
  index: number;
  /** Line the record starts on, from 1 (JSONL and CSV only). */
  line?: number;
  reason: string;
}

export interface StorageFailure {
  chunkId: string;
  error: Error;
}

/**
 * Import result. Every record is counted once in `succeeded`, `failed` or `skipped`.
 */
export interface ImportResult {
  total: number;
  /** Chunks stored, or in a dry run, chunks that could be. */
  succeeded: number;
  failed: number;
  skipped: number;
  /** Ids stored by this import, after any renaming. Empty in a dry run. */
  insertedChunkIds: string[];
  /** Chunks stored under a new id because of `onConflict: 'new-id'` or `reviveErased`. */
  renamedChunkIds: Array<{ from: string; to: string }>;
  /** Every skipped record with the reason it was skipped. */
  skippedInvalidChunks: SkippedImportChunk[];
  storageFailures: StorageFailure[];
  errors: Error[];
  /** In a dry run only: the chunks that would be stored. */
  chunks?: Chunk[];
}

/** One record of an import file, before it is known to be a chunk. */
type ParsedRecord = { line?: number } & ({ value: unknown } | { error: string });

/** State of one import. */
interface ImportRun {
  options: ImportOptions;
  result: ImportResult;
  /** Ids of the records imported so far, as they are in the file. */
  takenIds: Set<string>;
  createdBuckets: Map<string, Bucket>;
}

/** Thrown while processing a record that is left out on purpose. */
class SkipRecord extends Error {}

const gzipAsync = promisify(gzip);
const DEFAULT_BUCKET_NAME = 'default';
const DEFAULT_DOMAIN = 'general';
const ERASED_BUCKET_NAME = 'erased';

const EXPORT_CHUNKS_PER_BUFFER = 256;
/** Every stored chunk waits for a manifest write; chunks stored together share one. */
const STORE_CONCURRENCY = 32;

/**
 * Data portability manager for exporting and importing data
 */
export class DataPortabilityManager {
  private static instance: DataPortabilityManager;

  private constructor() {
    // Private constructor to enforce singleton pattern
  }

  public static getInstance(): DataPortabilityManager {
    if (!DataPortabilityManager.instance) {
      DataPortabilityManager.instance = new DataPortabilityManager();
    }
    return DataPortabilityManager.instance;
  }

  /**
   * Export chunks to a file. Each exported chunk carries a hash of exactly what
   * was exported, which the import checks.
   *
   * @param chunks - The chunks to export; they are not modified
   * @param options - The export options
   * @returns The export result
   */
  public async exportChunks(chunks: Chunk[], options: ExportOptions): Promise<ExportResult> {
    try {
      const format = resolveFormat(options.format, options.outputPath) ?? ExportFormat.JSON;
      if (!Object.values(ExportFormat).includes(format)) {
        throw new Error(`Unsupported export format: ${format}`);
      }

      const exported = chunks
        .filter(chunk => options.bucketName === undefined || chunk.metadata.bucketName === options.bucketName)
        .filter(chunk => options.bucketDomain === undefined || chunk.metadata.domain === options.bucketDomain)
        .filter(chunk => !options.filter || options.filter(chunk))
        .map(chunk => sanitizeChunkForExport(chunk, options.includeDeleted))
        .filter((chunk): chunk is Chunk => chunk !== null)
        .map(chunk => {
          if (options.includeEmbeddings === false) chunk.embedding = [];
          if (options.includeSummaries === false) chunk.summaries = [];
          if (format === ExportFormat.CSV) chunk.content = wellFormed(chunk.content);
          chunk.metadata.hash = calculateChunkHash(chunk);
          return chunk;
        });

      const plain = serialize(exported, format);
      const compress = options.compress ?? hasGzipExtension(options.outputPath);
      const data = compress ? await gzipAsync(plain) : plain;
      const outputPath = compress && !hasGzipExtension(options.outputPath)
        ? `${options.outputPath}.gz`
        : options.outputPath;

      await ensurePrivateDir(path.dirname(outputPath));
      await writeFileAtomic(outputPath, data);

      return { path: outputPath, format, count: exported.length, size: data.length, compressed: compress };
    } catch (error) {
      errorHandler.handleError(new StorageError(`Export failed: ${(error as Error).message}`, {
        code: ErrorCodes.STORAGE_WRITE_FAILED,
        details: { outputPath: options.outputPath },
        cause: error as Error,
      }));
      throw error;
    }
  }

  /**
   * Import chunks from a file.
   *
   * The whole file is read and parsed before anything is stored, so an
   * unreadable file changes nothing. After that, records are handled one by one:
   * bad ones are reported in the result and do not stop the rest.
   *
   * @param options - The import options
   * @returns The import result
   */
  public async importChunks(options: ImportOptions): Promise<ImportResult> {
    let records: ParsedRecord[];
    try {
      this.validateImportOptions(options);
      records = await readRecords(options);
    } catch (error) {
      errorHandler.handleError(new StorageError(`Import failed: ${(error as Error).message}`, {
        code: ErrorCodes.STORAGE_READ_FAILED,
        details: { inputPath: options.inputPath },
        cause: error as Error,
      }));
      throw error;
    }

    const result: ImportResult = {
      total: records.length,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      insertedChunkIds: [],
      renamedChunkIds: [],
      skippedInvalidChunks: [],
      storageFailures: [],
      errors: [],
      ...(options.dryRun ? { chunks: [] } : {}),
    };
    const run: ImportRun = { options, result, takenIds: new Set(), createdBuckets: new Map() };
    const insertedIds: string[] = [];

    // Models are called one at a time: embedding services limit request rates.
    const concurrency = options.generateEmbeddings || options.generateSummaries ? 1 : STORE_CONCURRENCY;
    await forEachConcurrent(records, concurrency, async (record, index) => {
      try {
        if ('error' in record) throw new SkipRecord(record.error);
        const storedId = await this.importRecord(record.value, run);
        if (storedId !== undefined) insertedIds[index] = storedId;
        result.succeeded++;
      } catch (error) {
        if (error instanceof SkipRecord) {
          const id = 'value' in record ? (record.value as { id?: unknown } | null)?.id : undefined;
          result.skipped++;
          result.skippedInvalidChunks.push({
            chunkId: typeof id === 'string' ? id : undefined,
            index,
            ...(record.line === undefined ? {} : { line: record.line }),
            reason: error.message,
          });
        } else {
          result.failed++;
          result.errors.push(error as Error);
        }
      }

      const { total, succeeded, failed, skipped } = result;
      options.onProgress?.({ total, processed: succeeded + failed + skipped, succeeded, failed, skipped });
    });
    result.insertedChunkIds = insertedIds.filter(id => id !== undefined);
    result.skippedInvalidChunks.sort((a, b) => a.index - b.index);

    if (options.memoryManager && !options.dryRun) {
      // Innermost first.
      for (const bucket of Array.from(run.createdBuckets.values()).reverse()) {
        if (bucket.getChunkCount(true, true) === 0 && bucket.getSubBuckets().size === 0) {
          options.memoryManager.removeBucket(bucket.getId());
        }
      }
      try {
        await options.memoryManager.flush();
      } catch (error) {
        result.errors.push(new Error(
          `Imported chunks may not survive a restart: ${(error as Error).message}`, { cause: error }
        ));
      }
    }

    return result;
  }

  private validateImportOptions(options: ImportOptions): void {
    if (!options.memoryManager && !options.dryRun) {
      throw new Error('A memoryManager is required to import chunks; set dryRun to only check the file');
    }
    if (options.generateEmbeddings && !options.embeddingFunction) {
      throw new Error('An embeddingFunction is required when generateEmbeddings is enabled');
    }
    if (options.generateSummaries && !options.summarizationEngine) {
      throw new Error('A summarizationEngine is required when generateSummaries is enabled');
    }
    if (options.onConflict !== undefined && !['skip', 'replace', 'new-id'].includes(options.onConflict)) {
      throw new Error(`Unsupported onConflict policy: ${options.onConflict}`);
    }
  }

  /**
   * Check one record and store it. Throws {@link SkipRecord} to leave it out.
   *
   * @returns The id it was stored under, or undefined in a dry run
   */
  private async importRecord(value: unknown, run: ImportRun): Promise<string | undefined> {
    const { options, result, takenIds } = run;
    let chunk = parseChunk(value, options.allowHashMismatch);
    // A marker in a hand-made file may still carry the content it says was erased.
    if (isTombstone(chunk)) chunk = sanitizeChunkForExport(chunk, true)!;
    const isMarker = isTombstone(chunk);
    const originalId = chunk.id;

    if (options.filter && !options.filter(chunk)) {
      throw new SkipRecord('Chunk rejected by import filter');
    }
    if (!isMarker && !isValidEmbedding(chunk.embedding) && !options.generateEmbeddings) {
      throw new SkipRecord('Chunk is missing a valid embedding and embedding generation was not enabled');
    }
    this.resolveConflict(chunk, originalId, options);
    const isDuplicate = takenIds.has(originalId);
    if (isDuplicate) {
      if (isMarker || options.onConflict !== 'new-id') {
        throw new SkipRecord('The file contains another chunk with this id');
      }
      rename(chunk, originalId);
    }

    // Taken before the first await, so that a duplicate handled concurrently sees it.
    takenIds.add(originalId);
    try {
      if (options.dryRun) {
        result.chunks!.push(chunk);
        return undefined;
      }
      if (!isMarker) await this.generateMissingParts(chunk, options);

      // The store may have changed while models were running: an id that was free
      // may be in use now, and a memory may have been erased.
      const bucket = this.resolveConflict(chunk, originalId, options) ?? this.getOrCreateBucket(chunk.metadata, isMarker, run);
      const stored = await this.store(bucket, chunk, run);
      if (stored.id !== originalId) result.renamedChunkIds.push({ from: originalId, to: stored.id });
      return stored.id;
    } catch (error) {
      if (!isDuplicate) takenIds.delete(originalId);
      throw error;
    }
  }

  /**
   * Apply the conflict policy to a chunk whose id is already in the store,
   * renaming it if needed.
   *
   * @returns The bucket to store it in, if that is determined by the stored chunk
   */
  private resolveConflict(chunk: Chunk, originalId: string, options: ImportOptions): Bucket | undefined {
    const existing = options.memoryManager?.findStoredChunk(originalId);
    if (!existing) return undefined;

    const policy = options.onConflict ?? 'skip';
    const isMarker = isTombstone(chunk);
    // Earlier versions did not record the metadata of a chunk outside its blob.
    const isUnknown = !existing.loaded && Object.keys(existing.chunk.metadata).every(key => key === 'tags');
    if (isUnknown && !(policy === 'new-id' && options.reviveErased)) {
      throw new SkipRecord(
        'A chunk with this id is stored but not loaded, and may be erased or on legal hold; import it once its storage is available'
      );
    }
    const wasErased = isTombstone(existing.chunk);
    if (wasErased && !isMarker && !options.reviveErased) {
      throw new SkipRecord('The stored chunk with this id was erased; set reviveErased to import it under a new id');
    }
    if (!isMarker && (wasErased || policy === 'new-id')) {
      rename(chunk, originalId);
      return undefined;
    }
    if (isDeleted(existing.chunk)) {
      throw new SkipRecord('The stored chunk with this id is already deleted');
    }
    if (isOnLegalHold(existing.chunk)) {
      throw new SkipRecord('The stored chunk with this id is on legal hold');
    }
    if (policy !== 'replace') {
      throw new SkipRecord(existing.loaded
        ? 'A chunk with this id is already stored'
        : "A chunk with this id is stored but not loaded, e.g. because its storage is offline; onConflict 'replace' overwrites it");
    }
    return options.bucketName || options.bucketDomain ? undefined : existing.bucket;
  }

  private async generateMissingParts(chunk: Chunk, options: ImportOptions): Promise<void> {
    if (!isValidEmbedding(chunk.embedding)) {
      try {
        chunk.embedding = await options.embeddingFunction!(chunk.content);
      } catch (error) {
        throw new Error(`Failed to generate embedding for chunk ${chunk.id}: ${(error as Error).message}`, { cause: error });
      }
      if (!isValidEmbedding(chunk.embedding)) {
        throw new Error(`Failed to generate embedding for chunk ${chunk.id}: the result was empty or invalid`);
      }
    }

    if (options.generateSummaries) {
      try {
        chunk.summaries = await options.summarizationEngine!.summarize(chunk.content, options.summaryLevels);
      } catch (error) {
        throw new Error(`Failed to generate summaries for chunk ${chunk.id}: ${(error as Error).message}`, { cause: error });
      }
    }
  }

  private async store(bucket: Bucket, chunk: Chunk, { options, result }: ImportRun): Promise<Chunk> {
    try {
      return await options.memoryManager!.addAndStoreChunk(bucket, chunk, options.preferredTier ?? StorageTier.LOCAL);
    } catch (error) {
      result.storageFailures.push({ chunkId: chunk.id, error: error as Error });
      throw new Error(`Failed to persist imported chunk ${chunk.id}: ${(error as Error).message}`, { cause: error });
    }
  }

  /** The bucket a chunk came from if it still exists, else one with the wanted name and domain. */
  private getOrCreateBucket(metadata: Metadata, isMarker: boolean, { options, createdBuckets }: ImportRun): Bucket {
    const memoryManager = options.memoryManager!;
    const buckets = Array.from(memoryManager.getBuckets().values());
    const name = options.bucketName || (typeof metadata.bucketName === 'string' && metadata.bucketName) || DEFAULT_BUCKET_NAME;
    const domain = options.bucketDomain || metadata.domain || DEFAULT_DOMAIN;
    const filing = options.bucketName ? undefined : filingOf(metadata);
    const matches = (bucket: Bucket) => bucket.getName() === name && bucket.getDomain() === domain;

    const existing = buckets.flatMap(bucket => bucket.selfAndDescendants())
      .find(bucket => bucket.getId() === metadata.bucketId && matches(bucket))
      ?? (filing ? undefined : buckets.find(matches));
    if (existing) return existing;
    // The marker of an erased chunk no longer tells whether its bucket was named after
    // a prompt. Such a name must not come back without content that keeps it.
    if (isMarker && !options.bucketName) {
      const erased = (bucket: Bucket) => bucket.getName() === ERASED_BUCKET_NAME && bucket.getDomain() === domain;
      const all = buckets.flatMap(bucket => bucket.selfAndDescendants());
      const shared = all.find(matches) ?? buckets.find(erased);
      if (shared) return shared;
      const created = memoryManager.createBucket({ name: ERASED_BUCKET_NAME, domain, description: 'Markers of erased memories' });
      createdBuckets.set(created.getId(), created);
      return created;
    }

    const track = (bucket: Bucket): Bucket => {
      createdBuckets.set(bucket.getId(), bucket);
      return bucket;
    };
    if (filing) {
      const { category, inferred } = filing;
      const under = (parent: Bucket, child: string, isTrace: boolean) => Array.from(parent.getSubBuckets().values())
        .find(bucket => bucket.getName() === child && bucket.getDomain() === domain && bucket.isTrace() === isTrace);
      let parent = category === domain ? undefined
        : buckets.find(bucket => bucket.getName() === category && bucket.getDomain() === domain);
      if (!parent) {
        const root = buckets.find(bucket => bucket.getName() === domain && bucket.getDomain() === domain)
          ?? track(memoryManager.createBucket({ name: domain, domain, description: `Memory domain: ${domain}` }));
        parent = under(root, category, false) ?? track(root.addSubBucket({
          name: category, domain, description: `Memory category: ${category}`, nameIsDerived: inferred.includes('category'),
        }));
      }
      return under(parent, name, true) ?? track(parent.addSubBucket({
        name, domain, description: `Memory trace: ${name}`, isTrace: true, nameIsDerived: inferred.includes('trace'),
      }));
    }
    return track(memoryManager.createBucket({
      name, domain, description: `Imported bucket for ${name} (${domain})`,
      nameIsDerived: !options.bucketName && isInferredName(metadata, name),
    }));
  }
}

// --- Chunks -----------------------------------------------------------------

/**
 * How `storePromptAndOutput` filed a chunk, if it is still where that put it. Labels
 * not known to be named by a caller count as inferred from its content.
 */
function filingOf({ bucketName, memoryHierarchy, categorization }: Metadata): { category: string; inferred: string[] } | undefined {
  if (!isPlainObject(memoryHierarchy)) return undefined;
  const { category, trace } = memoryHierarchy;
  if (typeof category !== 'string' || !category || typeof trace !== 'string' || trace !== bucketName) return undefined;
  const inferred = isPlainObject(categorization) && Array.isArray(categorization.inferred)
    ? categorization.inferred : ['category', 'trace'];
  return { category, inferred };
}

function isValidEmbedding(embedding: unknown): embedding is number[] {
  return Array.isArray(embedding) && embedding.length > 0 && embedding.every(value => Number.isFinite(value));
}

function rename(chunk: Chunk, originalId: string): void {
  if (chunk.id !== originalId) return;
  chunk.id = randomUUID();
  chunk.metadata.id = chunk.id;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Turn an untrusted record into a chunk with complete metadata, or throw
 * {@link SkipRecord}. The hash is checked first, against exactly what the file holds.
 */
function parseChunk(value: unknown, allowHashMismatch = false): Chunk {
  if (!isPlainObject(value)) throw new SkipRecord('Record is not a chunk object');
  const { id, content, metadata, summaries = [], embedding = [], memory, hierarchy } = value;
  if (typeof id !== 'string' || id.length === 0) throw new SkipRecord('Chunk has no string id');
  if (typeof content !== 'string' || content.length === 0) throw new SkipRecord('Chunk has no string content');
  if (!isPlainObject(metadata)) throw new SkipRecord('Chunk has no metadata object');
  if (!Array.isArray(summaries) || !summaries.every(summary => isPlainObject(summary) && typeof summary.content === 'string')) {
    throw new SkipRecord('Chunk summaries must be an array of summary objects');
  }
  if (!Array.isArray(embedding)) throw new SkipRecord('Chunk embedding must be an array');

  const raw = { id, content, embedding, metadata, summaries } as unknown as Chunk;
  const { hash, ...rest } = metadata;
  if (hash !== undefined && !allowHashMismatch && !matchesHash(raw, hash as string)) {
    throw new SkipRecord('Chunk does not match its hash: it was changed after it was exported');
  }

  const { timestamp, expiresAt } = rest;
  for (const [name, date] of Object.entries({ timestamp, expiresAt })) {
    if (date !== undefined && (typeof date !== 'string' || Number.isNaN(Date.parse(date)))) {
      throw new SkipRecord(`Chunk has an invalid ${name}`);
    }
  }

  return {
    id,
    content,
    embedding: embedding as number[],
    metadata: {
      ...rest,
      id: typeof rest.id === 'string' && rest.id ? rest.id : id,
      timestamp: (timestamp as string | undefined) ?? new Date().toISOString(),
      domain: typeof rest.domain === 'string' ? rest.domain : '',
      source: typeof rest.source === 'string' && rest.source ? rest.source : 'import',
      tags: Array.isArray(rest.tags) ? rest.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    },
    summaries: (summaries as Partial<ChunkSummary>[]).map(summary => ({
      ...summary,
      level: Number.isFinite(summary.level) ? summary.level! : 0,
      content: summary.content!,
      concepts: Array.isArray(summary.concepts) ? summary.concepts : [],
    })),
    ...(isPlainObject(memory) ? { memory: memory as unknown as Chunk['memory'] } : {}),
    ...(isPlainObject(hierarchy) ? { hierarchy: hierarchy as unknown as Chunk['hierarchy'] } : {}),
  };
}

// --- File formats -----------------------------------------------------------

function hasGzipExtension(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() === '.gz';
}

function resolveFormat(format: ExportFormat | undefined, filePath: string): ExportFormat | undefined {
  if (format) return format;
  const name = hasGzipExtension(filePath) ? filePath.slice(0, -'.gz'.length) : filePath;
  const extension = path.extname(name).toLowerCase().slice(1);
  return Object.values(ExportFormat).find(known => known === extension);
}

/**
 * Lone surrogates (left by text cut in the middle of an emoji) have no UTF-8
 * form: JSON escapes them, but raw CSV text cannot represent them.
 */
function wellFormed(text: string): string {
  return text.replace(/\p{Surrogate}/gu, '\uFFFD');
}

function serialize(chunks: Chunk[], format: ExportFormat): Buffer {
  let header = '';
  let separator = '\n';
  let footer = '';
  let toText: (chunk: Chunk) => string = chunk => JSON.stringify(chunk);
  if (format === ExportFormat.JSON) {
    header = '[\n';
    separator = ',\n';
    footer = '\n]\n';
  } else if (format === ExportFormat.CSV) {
    header = CSV_COLUMNS.join(',') + CSV_NEWLINE;
    separator = CSV_NEWLINE;
    toText = chunkToCsvRow;
  }

  // Encoded in batches: a large store does not fit in a single string.
  const buffers = [Buffer.from(header)];
  for (let start = 0; start < chunks.length; start += EXPORT_CHUNKS_PER_BUFFER) {
    const batch = chunks.slice(start, start + EXPORT_CHUNKS_PER_BUFFER).map(toText).join(separator);
    buffers.push(Buffer.from((start > 0 ? separator : '') + batch));
  }
  buffers.push(Buffer.from(footer));
  return Buffer.concat(buffers);
}

async function readRecords(options: ImportOptions): Promise<ParsedRecord[]> {
  const { inputPath } = options;
  const format = resolveFormat(options.format, inputPath);
  if (!format) {
    throw new Error(`Unsupported import format: ${path.basename(inputPath)} (expected .json, .jsonl or .csv, optionally with .gz)`);
  }
  if (!(await pathExists(inputPath))) {
    throw new Error(`Input file not found: ${inputPath}`);
  }

  const text = readText(inputPath, options.decompress ?? hasGzipExtension(inputPath));
  switch (format) {
    case ExportFormat.JSON:
      return readJson(text);
    case ExportFormat.JSONL:
      return readJsonLines(text);
    case ExportFormat.CSV:
      return readCsv(text);
    default:
      throw new Error(`Unsupported import format: ${format}`);
  }
}

/** Stream a file as UTF-8 text, without its byte order mark. */
async function* readText(filePath: string, decompress: boolean): AsyncGenerator<string> {
  const file = createReadStream(filePath);
  let source: Readable = file;
  if (decompress) {
    const gunzip = createGunzip();
    // Errors on either side surface through the stream being read.
    pipeline(file, gunzip).catch(() => {});
    source = gunzip;
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const decode = (data?: Buffer): string => {
    try {
      return data ? decoder.decode(data, { stream: true }) : decoder.decode();
    } catch {
      throw new Error('The file is not valid UTF-8 text');
    }
  };
  for await (const data of source) yield decode(data as Buffer);
  yield decode();
}

/** JSON.parse whose error does not quote the text, which may be memory content. */
function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new SyntaxError(`${what} is not valid JSON`);
  }
}

async function readJson(text: AsyncIterable<string>): Promise<ParsedRecord[]> {
  let content = '';
  for await (const part of text) content += part;
  const parsed = parseJson(content, 'The file');
  if (!Array.isArray(parsed)) {
    throw new Error('The file must contain a JSON array of chunks');
  }
  return parsed.map(value => ({ value }));
}

async function readJsonLines(text: AsyncIterable<string>): Promise<ParsedRecord[]> {
  const records: ParsedRecord[] = [];
  let line = 0;
  const addLine = (content: string) => {
    line++;
    if (!content.trim()) return;
    try {
      records.push({ line, value: parseJson(content, 'The line') });
    } catch (error) {
      records.push({ line, error: (error as Error).message });
    }
  };

  let rest = '';
  for await (const part of text) {
    const lines = (rest + part).split('\n');
    rest = lines.pop()!;
    lines.forEach(addLine);
  }
  addLine(rest);
  return records;
}

// --- CSV --------------------------------------------------------------------

const CSV_NEWLINE = '\r\n';

/** Metadata shown in columns of their own; all other metadata is in `metadata`. */
const CSV_METADATA_COLUMNS = ['domain', 'timestamp', 'source'] as const;

/**
 * The first eight columns are those of earlier versions, which had no
 * `metadata` column and joined lists with `|` instead of writing JSON.
 */
const CSV_COLUMNS = [
  'id', 'content', ...CSV_METADATA_COLUMNS, 'tags', 'embedding', 'summaries', 'metadata', 'memory', 'hierarchy',
] as const;

type CsvValues = Partial<Record<string, string>>;

function chunkToCsvRow(chunk: Chunk): string {
  const { tags, ...metadata } = chunk.metadata as Record<string, unknown>;
  const values: CsvValues = {
    id: chunk.id,
    content: chunk.content,
    embedding: JSON.stringify(chunk.embedding),
    summaries: JSON.stringify(chunk.summaries),
    memory: chunk.memory && JSON.stringify(chunk.memory),
    hierarchy: chunk.hierarchy && JSON.stringify(chunk.hierarchy),
  };
  if (Array.isArray(tags)) values.tags = JSON.stringify(tags);
  else metadata.tags = tags;
  for (const column of CSV_METADATA_COLUMNS) {
    const value = metadata[column];
    // An empty cell means "not set", so anything a cell cannot tell apart from
    // that (or cannot represent) stays in the metadata JSON.
    if (typeof value === 'string' && value !== '' && value === wellFormed(value)) {
      values[column] = value;
      delete metadata[column];
    }
  }
  values.metadata = JSON.stringify(metadata);
  return CSV_COLUMNS.map(column => `"${(values[column] ?? '').replace(/"/g, '""')}"`).join(',');
}

function csvRowToChunk(values: CsvValues): unknown {
  const json = (column: string): unknown =>
    values[column] ? parseJson(values[column]!, `Column "${column}"`) : undefined;

  const columns: Record<string, unknown> = {};
  for (const column of CSV_METADATA_COLUMNS) {
    if (values[column]) columns[column] = values[column];
  }

  if (values.metadata === undefined) {
    return {
      id: values.id,
      content: values.content,
      embedding: values.embedding ? values.embedding.split('|').map(Number) : [],
      metadata: { ...columns, id: values.id, tags: values.tags ? values.tags.split('|') : [] },
      summaries: values.summaries ? values.summaries.split('||').map(parseLegacySummary) : [],
    };
  }

  const metadata = json('metadata') ?? {};
  if (!isPlainObject(metadata)) throw new Error('Column "metadata" must be a JSON object');
  const tags = json('tags');
  return {
    id: values.id,
    content: values.content,
    embedding: json('embedding'),
    metadata: { ...metadata, ...columns, ...(tags === undefined ? {} : { tags }) },
    summaries: json('summaries'),
    memory: json('memory'),
    hierarchy: json('hierarchy'),
  };
}

function parseLegacySummary(summary: string): ChunkSummary {
  const match = /^(\d+):([\s\S]*)$/.exec(summary);
  return match
    ? { level: Number(match[1]), content: match[2], concepts: [] }
    : { level: 0, content: summary, concepts: [] };
}

async function readCsv(text: AsyncIterable<string>): Promise<ParsedRecord[]> {
  let header: string[] | undefined;
  const records: ParsedRecord[] = [];

  for await (const row of parseCsvRows(text)) {
    if (!header) {
      if (row.error) throw new Error(`Invalid CSV header: ${row.error}`);
      header = row.cells.map(cell => cell.trim());
      const missing = ['id', 'content'].filter(column => !header!.includes(column));
      if (missing.length > 0) throw new Error(`The CSV header has no ${missing.join(' or ')} column`);
      continue;
    }

    const { line, cells } = row;
    if (row.error) {
      records.push({ line, error: row.error });
    } else if (cells.length !== header.length) {
      records.push({ line, error: `Row has ${cells.length} fields, expected ${header.length}` });
    } else {
      try {
        records.push({ line, value: csvRowToChunk(Object.fromEntries(header.map((name, i) => [name, cells[i]]))) });
      } catch (error) {
        records.push({ line, error: (error as Error).message });
      }
    }
  }

  if (!header) throw new Error('The CSV file is empty');
  return records;
}

interface CsvRow {
  line: number;
  cells: string[];
  error?: string;
}

/**
 * RFC 4180 parser: quoted fields may contain commas, newlines and doubled
 * quotes; rows end in LF or CRLF; blank lines are ignored.
 */
async function* parseCsvRows(text: AsyncIterable<string>): AsyncGenerator<CsvRow> {
  let state: 'start' | 'plain' | 'quoted' | 'quote-in-quoted' = 'start';
  let line = 1;
  let cell = '';
  let row: CsvRow = { line, cells: [] };

  const endCell = () => {
    row.cells.push(cell);
    cell = '';
    state = 'start';
  };
  /** Finish the row; undefined for a blank line. */
  const endRow = (): CsvRow | undefined => {
    // The CR of a CRLF row ending; anywhere else a CR is data.
    if (state === 'plain' && cell.endsWith('\r')) cell = cell.slice(0, -1);
    const blank = state !== 'quote-in-quoted' && row.cells.length === 0 && cell === '';
    endCell();
    const finished = row;
    row = { line, cells: [] };
    return blank ? undefined : finished;
  };

  for await (const part of text) {
    for (const char of part) {
      if (char === '\n') line++;

      if (state === 'quoted') {
        if (char === '"') state = 'quote-in-quoted';
        else cell += char;
      } else if (state === 'quote-in-quoted' && char === '"') {
        cell += '"';
        state = 'quoted';
      } else if (char === ',') {
        endCell();
      } else if (char === '\n') {
        const finished = endRow();
        if (finished) yield finished;
      } else if (state === 'quote-in-quoted') {
        if (char !== '\r') {
          row.error ??= 'Unexpected text after a closing quote';
          state = 'plain';
        }
      } else if (state === 'start' && char === '"') {
        state = 'quoted';
      } else {
        cell += char;
        state = 'plain';
      }
    }
  }

  if (state === 'quoted') row.error ??= 'A quoted field is never closed';
  const last = endRow();
  if (last) yield last;
}

// Export the singleton instance
export const dataPortabilityManager = DataPortabilityManager.getInstance();

/** Export chunks to a file. See {@link DataPortabilityManager.exportChunks}. */
export function exportChunks(chunks: Chunk[], options: ExportOptions): Promise<ExportResult> {
  return dataPortabilityManager.exportChunks(chunks, options);
}

/** Import chunks from a file. See {@link DataPortabilityManager.importChunks}. */
export function importChunks(options: ImportOptions): Promise<ImportResult> {
  return dataPortabilityManager.importChunks(options);
}
