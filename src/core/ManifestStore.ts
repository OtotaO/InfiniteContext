import { promises as fs } from 'fs';
import path from 'path';
import {
  BucketConfig,
  Chunk,
  ChunkLocation,
  MemoryMetadata,
  Metadata,
  ProfileMemory,
  StorageTier,
  UserProfileMemory,
  UserProfilePrivacySettings,
} from './types.js';
import type { GovernanceReceipt } from '../governance/GovernanceReceipts.js';
import { ensurePrivateDir, isNotFound, writeFileAtomic } from '../utils/FileUtils.js';

export interface ManifestProvider {
  id: string;
  name: string;
  tier: StorageTier;
  type: 'local' | 'external';
  /** Relative to the store's base path when inside it, so a store can be moved. */
  basePath?: string;
  maxSizeBytes?: number;
}

export interface ManifestBucket {
  config: BucketConfig;
  chunkIds: string[];
  subBuckets: ManifestBucket[];
}

export interface ManifestChunk {
  id: string;
  bucketId?: string;
  location: ChunkLocation;
  healthy: boolean;
  unhealthyReason?: string;
  /** Scoping metadata, so a chunk whose storage is offline can still be governed. */
  metadata?: Metadata;
  /** Feedback and access state; newer than the copy inside the stored chunk. */
  memory?: MemoryMetadata;
}

export interface ManifestUserProfile {
  profile: UserProfileMemory;
  /** Provider copy written by older versions; removed on load. */
  location?: ChunkLocation;
}

/**
 * An erasure that storage has not confirmed yet. It is persisted so that it
 * survives a crash or an offline provider, and is retried until it succeeds.
 */
export type PendingErasure =
  | { kind: 'overwrite'; chunkId: string; tombstone: Chunk }
  | { kind: 'remove'; location: ChunkLocation };

export interface MemoryManifest {
  version: 1;
  updatedAt: string;
  providers: ManifestProvider[];
  buckets: ManifestBucket[];
  chunks: ManifestChunk[];
  /** Manually-authored, safety-governed key/value profile facts. */
  profileMemories?: ProfileMemory[];
  /** Auto-extracted structured user profiles. */
  userProfiles?: ManifestUserProfile[];
  profilePrivacy?: UserProfilePrivacySettings;
  /** Append-only chain of signed governance receipts. */
  governanceReceipts?: GovernanceReceipt[];
  pendingErasures?: PendingErasure[];
}

/**
 * Reads and writes `manifest.json`, the index of everything in a store.
 *
 * Writes are atomic, coalesced (at most one running, the next one covers every
 * change made meanwhile) and refuse to overwrite a manifest that another
 * process has replaced since it was last read or written here.
 */
export class ManifestStore {
  private readonly filePath: string;
  private revision = 0;
  private savedRevision = 0;
  private writing?: Promise<void>;
  /** Identity of the manifest file this store last read or wrote. */
  private fingerprint?: string;

  constructor(private readonly basePath: string, private readonly snapshot: () => MemoryManifest) {
    this.filePath = path.join(basePath, 'manifest.json');
  }

  /**
   * Read the manifest, or undefined when none exists yet. A manifest that is
   * damaged or from a newer version is an error: starting empty would replace
   * it, and with it every stored memory, on the next write.
   */
  public async load(): Promise<MemoryManifest | undefined> {
    let raw: string;
    try {
      this.fingerprint = await this.currentFingerprint();
      raw = await fs.readFile(this.filePath, 'utf-8');
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }

    let manifest: MemoryManifest;
    try {
      manifest = JSON.parse(raw) as MemoryManifest;
    } catch {
      throw new Error(
        `Memory manifest ${this.filePath} is damaged. Restore it from a backup, or move it away to start with an empty store.`
      );
    }
    if (!manifest || typeof manifest !== 'object' || manifest.version !== 1) {
      throw new Error(`Memory manifest ${this.filePath} has an unsupported version; it was left untouched.`);
    }
    return manifest;
  }

  /** Whether there are changes that have not reached disk. */
  public get dirty(): boolean {
    return this.savedRevision < this.revision;
  }

  /** Note that the state has changed and needs saving. */
  public markChanged(): void {
    this.revision += 1;
  }

  /** Resolve once every change made so far is on disk. */
  public async save(): Promise<void> {
    const target = this.revision;
    while (this.savedRevision < target) {
      this.writing ??= this.write().finally(() => {
        this.writing = undefined;
      });
      await this.writing;
    }
  }

  private async write(): Promise<void> {
    await ensurePrivateDir(this.basePath);
    if ((await this.currentFingerprint()) !== this.fingerprint) {
      throw new Error(
        `Memory store ${this.basePath} was changed by another process; this instance is out of date and cannot save. Only one process may use a store at a time.`
      );
    }
    const revision = this.revision;
    await writeFileAtomic(this.filePath, JSON.stringify(this.snapshot()));
    this.fingerprint = await this.currentFingerprint();
    this.savedRevision = revision;
  }

  private async currentFingerprint(): Promise<string | undefined> {
    try {
      const { ino, size, mtimeMs } = await fs.stat(this.filePath);
      return `${ino}:${size}:${mtimeMs}`;
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }
}
