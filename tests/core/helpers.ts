import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { Bucket } from '../../src/core/Bucket.js';
import { MemoryManager } from '../../src/core/MemoryManager.js';
import { Chunk, ChunkLocation, StorageQuota, StorageTier, Vector } from '../../src/core/types.js';
import { StorageProvider } from '../../src/providers/StorageProvider.js';

/** Run a test in a temporary directory that is removed afterwards. */
export async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'infinite-context-test-'));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Every file below a directory with its text, to scan for content that must be gone. */
export async function readTree(dir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const entry of await fs.readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    try {
      files.set(path.relative(dir, file), await fs.readFile(file, 'utf8'));
    } catch (error) {
      // A temporary file that a background save has renamed meanwhile.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return files;
}

export async function filesContaining(dir: string, text: string): Promise<string[]> {
  return Array.from(await readTree(dir)).filter(([, content]) => content.includes(text)).map(([name]) => name);
}

const VOCABULARY = ['alpha', 'beta', 'gamma', 'delta'];

/** Deterministic embedding: one dimension per known word, plus a small constant. */
export async function embedWords(text: string): Promise<Vector> {
  const words = text.toLowerCase().split(/\W+/);
  return [...VOCABULARY.map(word => words.filter(candidate => candidate === word).length), 0.01];
}

/** Storage in memory whose failures a test controls. It outlives any one manager, like a remote service. */
export class FakeProvider implements StorageProvider {
  public readonly blobs = new Map<string, string>();
  public connected = true;
  public canConnect = true;
  public failWrites = false;
  public failDeletes = false;
  public retainsPreviousVersions?: boolean;
  public update?: StorageProvider['update'];
  /** Awaited before each write, to interleave other work. */
  public beforeWrite?: () => Promise<void>;

  constructor(private readonly id: string = 'fake', private readonly tier: StorageTier = StorageTier.CLOUD) {}

  getId(): string { return this.id; }
  getName(): string { return `Fake ${this.id}`; }
  getTier(): StorageTier { return this.tier; }
  async isConnected(): Promise<boolean> { return this.connected; }
  async connect(): Promise<boolean> {
    this.connected = this.canConnect;
    return this.connected;
  }
  getLastError(): Error | undefined { return this.canConnect ? undefined : new Error('service unreachable'); }
  async disconnect(): Promise<void> { this.connected = false; }

  async store(data: Buffer | string): Promise<ChunkLocation> {
    await this.beforeWrite?.();
    if (this.failWrites) throw new Error('write refused');
    const key = randomUUID();
    this.blobs.set(key, data.toString());
    return { providerId: this.id, key };
  }
  async retrieve({ key }: ChunkLocation): Promise<Buffer> {
    const blob = this.blobs.get(key);
    if (blob === undefined) throw new Error(`${key} not found`);
    return Buffer.from(blob);
  }
  async exists({ key }: ChunkLocation): Promise<boolean> { return this.blobs.has(key); }
  async delete({ key }: ChunkLocation): Promise<boolean> {
    if (this.failDeletes) throw new Error('delete refused');
    return this.blobs.delete(key);
  }
  async getQuota(): Promise<StorageQuota> {
    return { used: 0, total: Number.MAX_SAFE_INTEGER, available: Number.MAX_SAFE_INTEGER };
  }

  contents(): string { return Array.from(this.blobs.values()).join('\n'); }
}

export function createManager(basePath: string, ...providers: FakeProvider[]): MemoryManager {
  const manager = new MemoryManager({ basePath, embeddingFunction: embedWords });
  providers.forEach(provider => manager.addStorageProvider(provider));
  return manager;
}

export async function open(basePath: string, ...providers: FakeProvider[]): Promise<MemoryManager> {
  const manager = createManager(basePath, ...providers);
  await manager.initialize();
  return manager;
}

/** Store a new chunk, by default in the first bucket. */
export async function remember(
  manager: MemoryManager,
  content: string,
  metadata: Partial<Chunk['metadata']> = {},
  options: { bucket?: Bucket; tier?: StorageTier } = {}
): Promise<Chunk> {
  const bucket = options.bucket
    ?? Array.from(manager.getBuckets().values())[0]
    ?? manager.createBucket({ name: 'notes', domain: 'general' });
  return manager.addAndStoreChunk(bucket, await manager.createChunk(content, metadata), options.tier);
}
