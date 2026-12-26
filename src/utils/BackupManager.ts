/**
 * Backup and recovery of a memory store.
 *
 * A backup is a self-contained directory:
 *
 *     <backupPath>/<backup id>/metadata.json     what was backed up, with a SHA-256 per file
 *                              manifest.json     the store's index
 *                              governance/       receipt keyring, including private signing keys
 *                              storage/<n>/      blobs referenced by the manifest, per local provider
 *
 * Backups are private, unencrypted copies of memory content. Erasure does not
 * reach into them: a backup taken before a memory was redacted or deleted still
 * contains it, and recovering that backup brings it back. After an erasure that
 * must be complete, create a new backup and remove older ones with
 * {@link deleteBackup}.
 */

import { createHash, randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import type { ManifestBucket, ManifestProvider, MemoryManifest, PendingErasure } from '../core/ManifestStore.js';
import type { ChunkLocation } from '../core/types.js';
import { forEachConcurrent } from './Concurrency.js';
import { errorHandler, StorageError, ErrorCodes } from './ErrorHandler.js';
import { ensurePrivateDir, isInside, isNotFound, isTempFileName, pathExists, resolveInside, writeFileAtomic } from './FileUtils.js';
import { calculateChunkHash, calculateManifestHash, verifyManifest } from './IntegrityVerifier.js';
import { createOperation, executeTransaction, TransactionOperation, TransactionStatus } from './TransactionManager.js';

/**
 * Restricts a backup or recovery to some buckets, matched by name or id at any
 * depth. A bucket is always taken together with its sub-buckets.
 */
export interface BucketSelection {
  /**
   * Only these buckets. Data that belongs to no bucket (profile memories and
   * extracted user profiles) is left out. An unknown bucket is an error.
   */
  includeBuckets?: string[];
  /** Everything except these buckets. */
  excludeBuckets?: string[];
}

/**
 * Backup options
 */
export interface BackupOptions extends BucketSelection {
  /** The store to back up. Defaults to `~/.infinite-context`. */
  basePath?: string;
  /**
   * Directory of the local blobs. Defaults to `<basePath>/storage` if that
   * exists, even when the store's manifest records a directory outside
   * `basePath`: pass it if the store is opened with a custom one.
   */
  localStoragePath?: string;
  /** Directory to keep backups in. Defaults to `<basePath>/backups`. */
  backupPath?: string;
  /** Afterwards, delete the oldest backups of this store beyond this number. */
  maxBackups?: number;
}

export interface BackupFile {
  /** Path inside the backup, with forward slashes. */
  path: string;
  size: number;
  sha256: string;
}

/**
 * Backup metadata
 */
export interface BackupMetadata {
  id: string;
  timestamp: string;
  /** Version of the backup format. */
  version: string;
  /** The store the backup was made from. */
  sourcePath: string;
  options: BucketSelection;
  /** Local providers whose blobs are included, in `storage/<position>`. */
  localProviders: string[];
  files: BackupFile[];
  /** SHA-256 over all other metadata, and through `files` over the whole backup. */
  integrityHash?: string;
  stats: {
    /** Bytes in the backup, without its metadata. */
    totalSize: number;
    bucketCount: number;
    /** Chunks whose stored content is in the backup. */
    chunkCount: number;
    /**
     * Chunks held by other providers, by provider id. The backup only records
     * where they are: their content is NOT included.
     */
    externalChunks: Record<string, number>;
    /** Chunks listed by the store whose local content was already missing. */
    missingChunkCount: number;
  };
}

/**
 * Recovery options
 */
export interface RecoveryOptions extends BucketSelection {
  /** Defaults to the newest backup made from the target store. */
  backupId?: string;
  /** Defaults to `<targetPath>/backups`. */
  backupPath?: string;
  /** The store to recover into. Defaults to `~/.infinite-context`. */
  targetPath?: string;
  /**
   * Where the target store keeps its local blobs. Defaults to
   * `<targetPath>/storage`; required if they are kept outside `targetPath`.
   */
  localStoragePath?: string;
  /**
   * Where other local providers keep their blobs, by provider ID. Defaults to
   * the directories the target store records, else to `<targetPath>/storage-<n>`.
   */
  localStoragePaths?: Record<string, string>;
  /**
   * Allow replacing a store that holds data (default false: recovery is refused).
   * The store then becomes exactly what the backup contains: newer data is gone,
   * except that blobs held by non-local providers are not deleted there. Those of
   * a local provider that is not in the backup and whose directory is unavailable
   * are deleted once a manager can open it again.
   */
  overwriteExisting?: boolean;
  /**
   * Keep the replaced data in `pre-recovery-*` directories inside the target and
   * storage directories. By default it is deleted once the recovery succeeded.
   * Blobs in an unavailable directory cannot be kept; see `overwriteExisting`.
   */
  keepReplacedData?: boolean;
}

const FORMAT_VERSION = '2.0.0';
const BACKUP_ID = /^backup-[A-Za-z0-9-]+$/;
const METADATA_FILE = 'metadata.json';
const MANIFEST_FILE = 'manifest.json';
const GOVERNANCE_DIR = 'governance';
const STORAGE_DIR = 'storage';
const PARTIAL_PREFIX = '.partial-';
const STALE_PARTIAL_MS = 24 * 60 * 60 * 1000;
/** Id of the provider that every store has. */
const DEFAULT_PROVIDER_ID = 'local';
/** Earlier versions wrote chunk metadata a second time, to `<key>.meta`. */
const SIDECAR_SUFFIX = '.meta';
/** Names the library gives to blobs and their sidecars. */
const BLOB_NAME = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(\.meta)?$/i;
const COPY_CONCURRENCY = 16;

/** A local provider of a store and the directory of its blobs. */
interface StorageArea {
  providerId: string;
  dir: string;
}

/**
 * Backup manager for data backup and recovery. Failures are thrown as
 * {@link StorageError}, with the original error as `cause`.
 */
export class BackupManager {
  private static instance: BackupManager;
  private readonly defaultBasePath = path.join(os.homedir(), '.infinite-context');

  private constructor() {
    // Private constructor to enforce singleton pattern
  }

  public static getInstance(): BackupManager {
    if (!BackupManager.instance) {
      BackupManager.instance = new BackupManager();
    }
    return BackupManager.instance;
  }

  /**
   * Create a backup of a store. A failed backup leaves nothing behind.
   *
   * The backup is consistent as of the manifest on disk, so flush a running
   * MemoryManager first. Chunks held by non-local providers are not copied; see
   * `stats.externalChunks`.
   *
   * @param options - The backup options
   * @returns The backup metadata
   */
  public async createBackup(options: BackupOptions = {}): Promise<BackupMetadata> {
    const basePath = path.resolve(options.basePath ?? this.defaultBasePath);
    const backupPath = path.resolve(options.backupPath ?? path.join(basePath, 'backups'));
    const now = new Date();
    const id = `backup-${now.toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
    const stagingDir = path.join(backupPath, `${PARTIAL_PREFIX}${id}`);

    let metadata: BackupMetadata;
    try {
      if (options.maxBackups !== undefined && !(Number.isInteger(options.maxBackups) && options.maxBackups > 0)) {
        throw new Error('maxBackups must be a positive integer');
      }

      // Read once, before the blobs: later changes to the store are not part of
      // this backup, and blobs are replaced atomically while it is being made.
      const original = await readManifest(basePath);
      if (!original) {
        throw new Error(`There is no memory store at ${basePath}`);
      }
      const manifest = selectBuckets(original, options);
      const areas = await storageAreas(basePath, manifest, options.localStoragePath);

      await ensurePrivateDir(stagingDir);
      const files: BackupFile[] = [];
      const add = async (relativePath: string, data: Buffer) => {
        const target = resolveInside(stagingDir, relativePath);
        await ensurePrivateDir(path.dirname(target));
        await writeFileAtomic(target, data);
        files.push({ path: relativePath, size: data.length, sha256: sha256(data) });
      };

      await add(MANIFEST_FILE, Buffer.from(JSON.stringify(manifest)));
      for (const file of await listFiles(basePath, GOVERNANCE_DIR)) {
        await add(file, await fs.readFile(path.join(basePath, file)));
      }
      const chunkStats = await this.copyBlobs(manifest, areas, add);

      files.sort((a, b) => (a.path < b.path ? -1 : 1));
      metadata = {
        id,
        timestamp: now.toISOString(),
        version: FORMAT_VERSION,
        sourcePath: await canonicalPath(basePath),
        options: {
          ...(options.includeBuckets?.length ? { includeBuckets: options.includeBuckets } : {}),
          ...(options.excludeBuckets?.length ? { excludeBuckets: options.excludeBuckets } : {}),
        },
        localProviders: areas.map(area => area.providerId),
        files,
        stats: {
          totalSize: files.reduce((sum, file) => sum + file.size, 0),
          bucketCount: allBuckets(manifest.buckets).length,
          ...chunkStats,
        },
      };
      metadata.integrityHash = calculateManifestHash(metadata);
      await writeFileAtomic(path.join(stagingDir, METADATA_FILE), JSON.stringify(metadata, null, 2));
      await fs.rename(stagingDir, path.join(backupPath, id));
    } catch (error) {
      await fs.rm(stagingDir, { recursive: true, force: true })
        .catch(cleanupError => report(`Could not remove the incomplete backup ${stagingDir}`, cleanupError));
      throw failure('Backup failed', ErrorCodes.STORAGE_WRITE_FAILED, error, { basePath, backupPath });
    }

    // The new backup is complete: housekeeping problems must not look like a failed backup.
    try {
      await this.removeOldBackups(metadata, backupPath, options.maxBackups);
    } catch (error) {
      report('Could not remove old backups', error);
    }
    return metadata;
  }

  /** Copy every blob the manifest refers to and count where the chunks are. */
  private async copyBlobs(
    manifest: MemoryManifest,
    areas: StorageArea[],
    add: (relativePath: string, data: Buffer) => Promise<void>
  ): Promise<Pick<BackupMetadata['stats'], 'chunkCount' | 'externalChunks' | 'missingChunkCount'>> {
    const externalChunks: Record<string, number> = {};
    const erasing = new Map((manifest.pendingErasures ?? []).flatMap(erasure =>
      erasure.kind === 'overwrite' ? [[erasure.chunkId, erasure.tombstone] as const] : []));
    let chunkCount = 0;
    let missingChunkCount = 0;

    const copied = new Map<string, Promise<boolean>>();
    const copyBlob = async (source: string, target: string, replacement?: Buffer): Promise<boolean> => {
      const data = await readFileIfPresent(source);
      if (!data) return false;
      await add(target, replacement ?? data);
      const sidecar = replacement ? undefined : await readFileIfPresent(source + SIDECAR_SUFFIX);
      if (sidecar) await add(target + SIDECAR_SUFFIX, sidecar);
      return true;
    };
    const copy = async ({ providerId, key }: ChunkLocation, replacement?: Buffer): Promise<boolean> => {
      if (!isBlobKey(key)) return false;
      const position = areas.findIndex(area => area.providerId === providerId);
      const target = `${STORAGE_DIR}/${position}/${key}`;
      let copying = copied.get(target);
      if (!copying) {
        copying = copyBlob(path.join(areas[position].dir, key), target, replacement);
        copied.set(target, copying);
      }
      return copying;
    };
    const isLocal = (providerId: string) => areas.some(area => area.providerId === providerId);

    await forEachConcurrent(manifest.chunks, COPY_CONCURRENCY, async ({ id, location }) => {
      if (!isLocal(location.providerId)) {
        externalChunks[location.providerId] = (externalChunks[location.providerId] ?? 0) + 1;
        return;
      }
      // Storage has not confirmed this erasure yet: back up the tombstone, not
      // the content that is about to be overwritten.
      const tombstone = erasing.get(id);
      const replacement = tombstone && Buffer.from(JSON.stringify({
        ...tombstone,
        metadata: { ...tombstone.metadata, hash: calculateChunkHash(tombstone) },
      }));
      if (await copy(location, replacement)) chunkCount++;
      else missingChunkCount++;
    });
    for (const { location } of manifest.userProfiles ?? []) {
      if (location && isLocal(location.providerId)) await copy(location);
    }

    if (chunkCount === 0 && missingChunkCount > 0) {
      throw new Error(
        `None of the ${missingChunkCount} locally stored chunks were found in ${areas.map(area => area.dir).join(', ')}; ` +
        'if the store was opened with a custom localStoragePath, pass it here too'
      );
    }
    return { chunkCount, externalChunks, missingChunkCount };
  }

  /** Delete the oldest backups of the same store, and leftovers of interrupted ones. */
  private async removeOldBackups(newest: BackupMetadata, backupPath: string, maxBackups?: number): Promise<void> {
    for (const name of await fs.readdir(backupPath)) {
      if (!name.startsWith(PARTIAL_PREFIX) || !BACKUP_ID.test(name.slice(PARTIAL_PREFIX.length))) continue;
      const partial = path.join(backupPath, name);
      const { mtimeMs } = await fs.lstat(partial);
      if (Date.now() - mtimeMs > STALE_PARTIAL_MS) await fs.rm(partial, { recursive: true, force: true });
    }

    if (maxBackups === undefined) return;
    const { backups } = await this.scanBackups(backupPath);
    const older = backups.filter(backup => backup.id !== newest.id && backup.sourcePath === newest.sourcePath);
    for (const backup of older.slice(maxBackups - 1)) {
      await removeBackupDir(path.join(backupPath, backup.id));
    }
  }

  /**
   * Recover a store from a backup.
   *
   * Every file is verified and staged next to its destination before the target
   * changes. The replacement itself only renames files, and is undone if a step
   * fails; if the process is killed during it, the replaced data is found in the
   * `pre-recovery-*` directories. No MemoryManager may use the target meanwhile,
   * and one opened before the recovery must be discarded.
   *
   * @param options - The recovery options
   * @returns Always true: a recovery that did not succeed throws
   */
  public async recoverFromBackup(options: RecoveryOptions = {}): Promise<boolean> {
    const targetPath = path.resolve(options.targetPath ?? this.defaultBasePath);
    const backupPath = path.resolve(options.backupPath ?? path.join(targetPath, 'backups'));
    const runName = `pre-recovery-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
    const workDirs: string[] = [];
    let originalAtRisk = false;

    try {
      const metadata = options.backupId === undefined
        ? await this.findLatestBackup(backupPath, targetPath)
        : await this.readBackup(backupPath, options.backupId);
      const backupDir = path.join(backupPath, metadata.id);
      const manifest = selectBuckets(await readBackedUpManifest(backupDir, metadata), options);

      const existing = await readManifest(targetPath).catch(error => {
        if (error instanceof DamagedManifestError) return error;
        throw error;
      });
      const live = existing instanceof DamagedManifestError ? undefined : existing;
      const madeHere = metadata.sourcePath === await canonicalPath(targetPath);
      const areas = await recoveryAreas(targetPath, manifest, live, madeHere, options, existing instanceof DamagedManifestError);
      await assertAvailable(targetPath, live, areas);
      const { abandoned, unavailable, shared, leftAlone } =
        await areasNotInBackup(targetPath, manifest, live, madeHere, areas, metadata, options);
      if (!madeHere) await assertNotInUse(metadata.sourcePath, [...areas, ...abandoned]);

      if (existing instanceof DamagedManifestError || (live && hasData(live)) || await holdBlobs(areas)) {
        if (!options.overwriteExisting) {
          throw new Error(
            `The store at ${targetPath} holds data; set overwriteExisting to replace it, or recover into an empty targetPath`
          );
        }
        if (isPartial(metadata.options) || isPartial(options)) {
          throw new Error(
            `Recovering only some buckets would delete all others from the store at ${targetPath}; recover into an empty targetPath`
          );
        }
      }

      // Staged inside each destination directory, so that the swap consists of renames.
      const baseWork = path.join(targetPath, runName);
      // Providers that share a directory share the working directory in it.
      const dirs = await Promise.all(areas.map(area => canonicalPath(area.dir)));
      const areaWork = [...areas, ...abandoned].map((area, position) =>
        path.join(area.dir, `${runName}-${position < areas.length ? dirs.indexOf(dirs[position]) : position}`));
      workDirs.push(...new Set([baseWork, ...areaWork]));
      for (const dir of workDirs) await ensurePrivateDir(path.join(dir, 'staged'));

      const wanted = areas.map(area => blobNames(blobLocations(manifest), area.providerId));
      await forEachConcurrent(metadata.files, COPY_CONCURRENCY, async file => {
        const data = await readVerified(backupDir, file);
        const [root, position, name] = file.path.split('/');
        let target: string | undefined;
        if (root === GOVERNANCE_DIR) {
          target = resolveInside(path.join(baseWork, 'staged'), file.path);
        } else if (root === STORAGE_DIR) {
          const area = areas.findIndex(({ providerId }) => providerId === metadata.localProviders[Number(position)]);
          if (wanted[area]?.has(name)) target = resolveInside(path.join(areaWork[area], 'staged'), name);
        }
        if (!target) return;
        await ensurePrivateDir(path.dirname(target));
        await writeFileAtomic(target, data);
      });
      await writeFileAtomic(
        path.join(baseWork, 'staged', MANIFEST_FILE),
        JSON.stringify(relocateProviders(targetPath, queueRemovals(manifest, live, unavailable), [...areas, ...unavailable]))
      );

      const moves: TransactionOperation<void>[] = [];
      const canonicalTarget = await canonicalPath(targetPath);
      for (const [position, area] of areas.entries()) {
        if (dirs.indexOf(dirs[position]) !== position) continue;
        const providers = [
          ...areas.filter((_, other) => dirs[other] === dirs[position]),
          ...shared.filter(({ dir }) => dir === dirs[position]),
        ].map(({ providerId }) => providerId);
        const erasing = new Set(live ? providers.flatMap(id => [...blobNames(erasureLocations(live), id)]) : []);
        const known = new Set(live ? providers.flatMap(id => [...blobNames([...blobLocations(live), ...erasureLocations(live)], id)]) : []);
        const staged = new Set(await fs.readdir(path.join(areaWork[position], 'staged')));
        // The backup may lack blobs that it refers to. The only copy is then the one here.
        const kept = new Set(providers.flatMap(id => [...blobsNotInBackup(manifest, metadata, id)]).filter(name => !erasing.has(name)));
        // Other stores may use a directory outside this one.
        const own = isInside(canonicalTarget, dirs[position]);
        const obsolete = (name: string) =>
          !kept.has(name) && ((own && BLOB_NAME.test(name)) || isTempFileName(name) || known.has(name));
        if (!own) {
          const unknown = (await fs.readdir(area.dir)).filter(name => BLOB_NAME.test(name) && !staged.has(name) && !kept.has(name) && !known.has(name));
          if (unknown.length > 0) {
            report(`Files in ${area.dir} were left alone`, new Error(
              `${unknown.length} of them are not in the backup, and may be memories stored after it or belong to another store`));
          }
        }
        moves.push(...await swapOperations(areaWork[position], area.dir, obsolete));
      }
      for (const { dir, reason } of leftAlone) report(`Files in ${dir} were left alone`, new Error(reason));
      for (const [position, { dir, names }] of abandoned.entries()) {
        moves.push(...await swapOperations(areaWork[areas.length + position], dir, name => names.has(name)));
      }
      // The manifest goes last: until then, the old one still describes the store.
      moves.push(...await swapOperations(baseWork, targetPath, () => false));

      const swap = await executeTransaction(moves);
      if (swap.status === TransactionStatus.ROLLBACK_FAILED) {
        originalAtRisk = true;
        throw new Error(
          `${swap.error!.message}. Undoing the partial recovery failed too ` +
          `(${swap.rollbackErrors!.map(({ error }) => error.message).join('; ')}). ` +
          `Original files that were not put back are in the "previous" folder of: ${workDirs.join(', ')}`,
          { cause: swap.error }
        );
      }
      if (swap.status !== TransactionStatus.COMMITTED) throw swap.error;
    } catch (error) {
      if (!originalAtRisk) await removeWorkDirs(workDirs);
      throw failure('Recovery failed', ErrorCodes.STORAGE_READ_FAILED, error, {
        backupId: options.backupId, backupPath, targetPath,
      });
    }

    await removeWorkDirs(workDirs, options.keepReplacedData);
    return true;
  }

  /**
   * Check every file of a backup against its recorded size and SHA-256.
   *
   * @returns The metadata of the intact backup; throws if it is damaged
   */
  public async verifyBackup(backupId: string, backupPath?: string): Promise<BackupMetadata> {
    const backupsDir = path.resolve(backupPath ?? path.join(this.defaultBasePath, 'backups'));
    try {
      const metadata = await this.readBackup(backupsDir, backupId);
      const backupDir = path.join(backupsDir, metadata.id);
      await forEachConcurrent(metadata.files, COPY_CONCURRENCY, async file => {
        await readVerified(backupDir, file);
      });
      return metadata;
    } catch (error) {
      throw failure('Backup verification failed', ErrorCodes.STORAGE_READ_FAILED, error, { backupId, backupPath: backupsDir });
    }
  }

  /**
   * List available backups, newest first. Backups whose metadata is damaged or
   * in an unsupported format are left out and reported to the error handler;
   * use {@link verifyBackup} to check the content of a backup.
   *
   * @param backupPath - The backups directory; defaults to `~/.infinite-context/backups`
   * @returns The backup metadata
   */
  public async listBackups(backupPath?: string): Promise<BackupMetadata[]> {
    const backupsDir = path.resolve(backupPath ?? path.join(this.defaultBasePath, 'backups'));
    try {
      const { backups, unreadable } = await this.scanBackups(backupsDir);
      for (const { error } of unreadable) report('A backup was left out of the list', error);
      return backups;
    } catch (error) {
      throw failure('Failed to list backups', ErrorCodes.STORAGE_READ_FAILED, error, { backupPath: backupsDir });
    }
  }

  /**
   * Delete a backup, whatever its state or format.
   *
   * @param backupId - The ID of the backup to delete
   * @param backupPath - The backups directory; defaults to `~/.infinite-context/backups`
   * @returns False if there is no such backup; any other failure throws
   */
  public async deleteBackup(backupId: string, backupPath?: string): Promise<boolean> {
    const backupsDir = path.resolve(backupPath ?? path.join(this.defaultBasePath, 'backups'));
    try {
      const backupDir = await findBackupDir(backupsDir, backupId);
      if (!backupDir) return false;
      if (!(await pathExists(path.join(backupDir, METADATA_FILE)))) {
        throw new Error(`${backupDir} is not a backup: it has no ${METADATA_FILE}`);
      }
      await removeBackupDir(backupDir);
      return true;
    } catch (error) {
      throw failure('Failed to delete backup', ErrorCodes.STORAGE_DELETE_FAILED, error, { backupId, backupPath: backupsDir });
    }
  }

  private async scanBackups(
    backupsDir: string
  ): Promise<{ backups: BackupMetadata[]; unreadable: Array<{ id: string; error: Error }> }> {
    const backups: BackupMetadata[] = [];
    const unreadable: Array<{ id: string; error: Error }> = [];
    const names = await fs.readdir(backupsDir).catch(error => {
      if (isNotFound(error)) return [];
      throw error;
    });
    for (const name of names) {
      if (!BACKUP_ID.test(name)) continue;
      try {
        backups.push(await this.readBackup(backupsDir, name));
      } catch (error) {
        unreadable.push({ id: name, error: error as Error });
      }
    }
    backups.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
    return { backups, unreadable };
  }

  /**
   * The backup {@link recoverFromBackup} uses when none is named: the newest one
   * of the target store. A backups directory can be shared, so another store's
   * backup is only used when there is no doubt which one is meant. Newer backups
   * that cannot be read are reported to the error handler. Throws if there is none.
   */
  public async findLatestBackup(backupPath?: string, target?: string): Promise<BackupMetadata> {
    const targetPath = path.resolve(target ?? this.defaultBasePath);
    const backupsDir = path.resolve(backupPath ?? path.join(targetPath, 'backups'));
    const { backups, unreadable } = await this.scanBackups(backupsDir);
    if (backups.length === 0) {
      throw new Error(
        `No backup found in ${backupsDir}` +
        (unreadable.length > 0 ? ` (unusable: ${unreadable.map(({ error }) => error.message).join('; ')})` : '')
      );
    }
    const source = await canonicalPath(targetPath);
    const own = backups.find(backup => backup.sourcePath === source);
    if (!own && new Set(backups.map(backup => backup.sourcePath)).size > 1) {
      throw new Error(`${backupsDir} holds backups of several other stores; choose one by its ID`);
    }
    if (!own && unreadable.length > 0) {
      throw new Error(
        `${backupsDir} holds a backup of another store, and some that cannot be read and may be of this one; choose one by its ID`
      );
    }
    const latest = own ?? backups[0];
    // Ids start with the time of the backup, which unreadable metadata cannot tell.
    for (const { id, error } of unreadable.filter(({ id }) => id > latest.id)) {
      report(`Recovering from ${latest.id}, because the newer ${id} cannot be used`, error);
    }
    return latest;
  }

  /** Read and validate the metadata of a backup, without checking its files. */
  private async readBackup(backupsDir: string, backupId: string): Promise<BackupMetadata> {
    const backupDir = await findBackupDir(backupsDir, backupId);
    if (!backupDir) throw new Error(`Backup not found: ${backupId}`);

    const raw = await readFileIfPresent(path.join(backupDir, METADATA_FILE));
    if (!raw) throw new Error(`Backup ${backupId} has no ${METADATA_FILE}`);
    let metadata: BackupMetadata;
    try {
      metadata = JSON.parse(raw.toString('utf-8')) as BackupMetadata;
    } catch {
      throw new Error(`Backup ${backupId} has damaged metadata`);
    }
    if (metadata?.version === '1.0.0') {
      throw new Error(
        `Backup ${backupId} was made by an earlier version, whose backups did not contain the stored memories; it cannot be recovered`
      );
    }
    if (metadata?.version !== FORMAT_VERSION) {
      throw new Error(`Backup ${backupId} has an unsupported format version`);
    }
    if (!verifyManifest(metadata).isValid || metadata.id !== backupId) {
      throw new Error(`Backup ${backupId} has damaged metadata: it does not match its integrity hash`);
    }
    const paths = metadata.files.map(file => file.path);
    if (!paths.every(isBackupFilePath) || new Set(paths).size !== paths.length || !paths.includes(MANIFEST_FILE)) {
      throw new Error(`Backup ${backupId} has an invalid file list`);
    }
    return metadata;
  }
}

class DamagedManifestError extends Error {}

function failure(what: string, code: string, error: unknown, details: Record<string, unknown>): StorageError {
  const wrapped = new StorageError(`${what}: ${(error as Error).message}`, { code, details, cause: error as Error });
  errorHandler.handleError(wrapped);
  return wrapped;
}

/** Report a problem that does not change the outcome of the operation. */
function report(what: string, error: unknown): void {
  errorHandler.handleError(new StorageError(`${what}: ${(error as Error).message}`, {
    recoverable: true, cause: error as Error,
  }));
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** The real path of a file or directory, which need not exist. */
async function canonicalPath(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch (error) {
    const parent = path.dirname(target);
    if (!isNotFound(error) || parent === target) throw error;
    return path.join(await canonicalPath(parent), path.basename(target));
  }
}

async function readFileIfPresent(filePath: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(filePath);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/** Relative paths of all regular files below `basePath/directory`, without temporary files. */
async function listFiles(basePath: string, directory: string): Promise<string[]> {
  const entries = await fs.readdir(path.join(basePath, directory), { withFileTypes: true }).catch(error => {
    if (isNotFound(error)) return [];
    throw error;
  });
  const files: string[] = [];
  for (const entry of entries) {
    const relativePath = `${directory}/${entry.name}`;
    if (entry.isDirectory()) files.push(...await listFiles(basePath, relativePath));
    else if (entry.isFile() && !isTempFileName(entry.name)) files.push(relativePath);
  }
  return files;
}

// --- Backup directories -------------------------------------------------------

/** The directory of a backup, or undefined if there is none. Throws unless the id is a plain backup id. */
async function findBackupDir(backupsDir: string, backupId: string): Promise<string | undefined> {
  if (typeof backupId !== 'string' || !BACKUP_ID.test(backupId)) {
    throw new Error(`Invalid backup id: ${JSON.stringify(backupId)}`);
  }
  const backupDir = path.join(backupsDir, backupId);
  try {
    if (!(await fs.lstat(backupDir)).isDirectory()) throw new Error(`${backupDir} is not a directory`);
    return backupDir;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/** The metadata goes last, so that a deletion which was interrupted can be repeated. */
async function removeBackupDir(backupDir: string): Promise<void> {
  for (const name of await fs.readdir(backupDir)) {
    if (name !== METADATA_FILE) await fs.rm(path.join(backupDir, name), { recursive: true, force: true });
  }
  await fs.rm(backupDir, { recursive: true, force: true });
}

function isBackupFilePath(filePath: unknown): boolean {
  if (typeof filePath !== 'string' || filePath.includes('\\') || path.posix.normalize(filePath) !== filePath) return false;
  const [root, position, name, ...rest] = filePath.split('/');
  if (root === MANIFEST_FILE) return position === undefined;
  if (root === GOVERNANCE_DIR) return Boolean(position);
  return root === STORAGE_DIR && /^\d+$/.test(position ?? '') && Boolean(name) && rest.length === 0;
}

async function readVerified(backupDir: string, file: BackupFile): Promise<Buffer> {
  const data = await readFileIfPresent(resolveInside(backupDir, file.path));
  if (!data) throw new Error(`Backup file ${file.path} is missing`);
  if (data.length !== file.size || sha256(data) !== file.sha256) {
    throw new Error(`Backup file ${file.path} is damaged: it does not match its recorded checksum`);
  }
  return data;
}

async function readBackedUpManifest(backupDir: string, metadata: BackupMetadata): Promise<MemoryManifest> {
  const data = await readVerified(backupDir, metadata.files.find(file => file.path === MANIFEST_FILE)!);
  return parseManifest(data, `of backup ${metadata.id}`);
}

// --- Manifests ----------------------------------------------------------------

function parseManifest(data: Buffer, which: string): MemoryManifest {
  let manifest: Partial<MemoryManifest> | null;
  try {
    manifest = JSON.parse(data.toString('utf-8')) as Partial<MemoryManifest> | null;
  } catch {
    throw new DamagedManifestError(`The memory manifest ${which} is damaged`);
  }
  if (manifest?.version !== 1) {
    throw new DamagedManifestError(`The memory manifest ${which} has an unsupported version`);
  }
  const lists = { providers: manifest.providers ?? [], buckets: manifest.buckets ?? [], chunks: manifest.chunks ?? [] };
  if (!Object.values(lists).every(Array.isArray)) {
    throw new DamagedManifestError(`The memory manifest ${which} is damaged`);
  }
  return { ...manifest, ...lists } as MemoryManifest;
}

/** The manifest of a store, or undefined when there is none. */
async function readManifest(basePath: string): Promise<MemoryManifest | undefined> {
  const data = await readFileIfPresent(path.join(basePath, MANIFEST_FILE));
  return data && parseManifest(data, `at ${basePath}`);
}

function hasData(manifest: MemoryManifest): boolean {
  const { chunks, buckets, profileMemories, userProfiles, governanceReceipts } = manifest;
  return [chunks, buckets, profileMemories, userProfiles, governanceReceipts].some(list => !!list?.length);
}

function allBuckets(buckets: ManifestBucket[]): ManifestBucket[] {
  return buckets.flatMap(bucket => [bucket, ...allBuckets(bucket.subBuckets ?? [])]);
}

function isPartial(selection: BucketSelection): boolean {
  return !!selection.includeBuckets?.length || !!selection.excludeBuckets?.length;
}

/** The manifest reduced to a selection of buckets and what belongs to them. */
function selectBuckets(manifest: MemoryManifest, selection: BucketSelection): MemoryManifest {
  if (!isPartial(selection)) return manifest;
  const include = selection.includeBuckets?.length ? selection.includeBuckets : undefined;
  const exclude = selection.excludeBuckets ?? [];
  const named = (names: string[], { config }: ManifestBucket) => names.includes(config.name) || names.includes(config.id);

  const unknown = include?.filter(name => !allBuckets(manifest.buckets).some(bucket => named([name], bucket)));
  if (unknown?.length) throw new Error(`No such bucket: ${unknown.join(', ')}`);

  const selected = new Set<string>();
  const select = (buckets: ManifestBucket[], parentIncluded: boolean): ManifestBucket[] => buckets.flatMap(bucket => {
    if (named(exclude, bucket)) return [];
    const included = parentIncluded || named(include!, bucket);
    const subBuckets = select(bucket.subBuckets ?? [], included);
    if (included) selected.add(bucket.config.id);
    // An unselected parent of a selected bucket is kept as an empty container.
    else if (subBuckets.length === 0) return [];
    return [{ ...bucket, chunkIds: included ? bucket.chunkIds : [], subBuckets }];
  });
  const buckets = select(manifest.buckets, !include);

  const bucketOf = new Map(allBuckets(manifest.buckets)
    .flatMap(({ config, chunkIds }) => (chunkIds ?? []).map(id => [id, config.id] as const)));
  const known = new Set(allBuckets(manifest.buckets).map(({ config }) => config.id));
  const chunks = manifest.chunks.filter(({ id, bucketId, metadata }) => {
    const owner = bucketId ?? bucketOf.get(id) ?? metadata?.bucketId ?? '';
    return selected.has(owner) || (!include && !known.has(owner));
  });
  const chunkIds = new Set(chunks.map(chunk => chunk.id));

  return {
    ...manifest,
    buckets,
    chunks,
    profileMemories: include ? [] : manifest.profileMemories?.filter(({ bucket }) => !bucket || !exclude.includes(bucket)),
    userProfiles: include ? [] : manifest.userProfiles,
    pendingErasures: manifest.pendingErasures?.filter(erasure =>
      erasure.kind !== 'overwrite' || chunkIds.has(erasure.chunkId)),
  };
}

// --- Blobs --------------------------------------------------------------------

function isBlobKey(key: unknown): key is string {
  return typeof key === 'string' && !['', '.', '..'].includes(key) && !/[/\\\0]/.test(key)
    && !key.endsWith(SIDECAR_SUFFIX) && !isTempFileName(key);
}

/** Where the blobs of a manifest's chunks and old profile copies are. */
function blobLocations(manifest: MemoryManifest): ChunkLocation[] {
  return [
    ...manifest.chunks.map(chunk => chunk.location),
    ...(manifest.userProfiles ?? []).flatMap(entry => entry.location ?? []),
  ];
}

/** Where the blobs are that a manifest wants erased. */
function erasureLocations(manifest: MemoryManifest): ChunkLocation[] {
  return (manifest.pendingErasures ?? []).flatMap(erasure => (erasure.kind === 'remove'
    ? erasure.location
    : manifest.chunks.find(chunk => chunk.id === erasure.chunkId)?.location ?? []));
}

/** File names of blobs in one provider, with their sidecars. */
function blobNames(locations: ChunkLocation[], providerId: string): Set<string> {
  return new Set(locations.flatMap(location =>
    location?.providerId === providerId && isBlobKey(location.key) ? [location.key, location.key + SIDECAR_SUFFIX] : []));
}

/** File names of blobs in one provider that a backed up manifest refers to, but the backup lacks. */
function blobsNotInBackup(manifest: MemoryManifest, metadata: BackupMetadata, providerId: string): Set<string> {
  const files = new Set(metadata.files.map(file => file.path));
  const dir = `${STORAGE_DIR}/${metadata.localProviders.indexOf(providerId)}`;
  return blobNames(blobLocations(manifest).filter(location => !files.has(`${dir}/${location?.key}`)), providerId);
}

/** The local providers of a store with the directory of each, as recorded in a manifest. */
function localPaths(basePath: string, manifest: MemoryManifest | undefined): Map<string, string> {
  const isLocal = (provider: ManifestProvider): provider is ManifestProvider & { basePath: string } =>
    provider.type === 'local' && !!provider.basePath;
  // Directories inside the store are recorded relative to it.
  return new Map((manifest?.providers ?? []).filter(isLocal)
    .map(provider => [provider.id, path.resolve(basePath, provider.basePath)]));
}

/** The default provider's directory. A store that was moved or copied uses its own, as when it is opened. */
async function locateLocalStorage(basePath: string, manifest: MemoryManifest): Promise<string> {
  const standard = path.join(basePath, STORAGE_DIR);
  const recorded = localPaths(basePath, manifest).get(DEFAULT_PROVIDER_ID);
  if (!recorded || isInside(basePath, recorded)) return recorded ?? standard;
  return (await pathExists(standard)) || !(await pathExists(recorded)) ? standard : recorded;
}

/** Where a store keeps the blobs of each local provider. */
async function storageAreas(basePath: string, manifest: MemoryManifest, localStoragePath?: string): Promise<StorageArea[]> {
  const paths = localPaths(basePath, manifest);
  paths.set(DEFAULT_PROVIDER_ID, localStoragePath
    ? path.resolve(localStoragePath)
    : await locateLocalStorage(basePath, manifest));
  return Array.from(paths, ([providerId, dir]) => ({ providerId, dir }));
}

/**
 * Where to put the blobs of a recovered store. Paths recorded in the backup are
 * never written to: they may belong to the store the backup was made from.
 *
 * @param manifest - The manifest being recovered
 * @param live - The manifest being replaced, if it is readable
 * @param madeHere - Whether the backup was made from the target store
 * @param options - The directories the caller names
 */
async function recoveryAreas(
  targetPath: string,
  manifest: MemoryManifest,
  live: MemoryManifest | undefined,
  madeHere: boolean,
  { localStoragePath, localStoragePaths }: RecoveryOptions,
  damaged: boolean
): Promise<StorageArea[]> {
  let defaultDir = path.join(targetPath, STORAGE_DIR);
  if (localStoragePath) {
    defaultDir = path.resolve(localStoragePath);
  } else if (live || madeHere) {
    const recorded = live
      ? await locateLocalStorage(targetPath, live)
      : localPaths(targetPath, manifest).get(DEFAULT_PROVIDER_ID) ?? defaultDir;
    if (!isInside(await canonicalPath(targetPath), await canonicalPath(recorded))) {
      throw new Error(
        `The store at ${targetPath} keeps its blobs in ${recorded}; pass localStoragePath to say where to recover them`
      );
    }
    defaultDir = recorded;
  }

  const targetPaths = targetLocalPaths(targetPath, live, localStoragePaths);
  const recordedPaths = localPaths(targetPath, manifest);
  const providerIds = [...new Set([...recordedPaths.keys(), DEFAULT_PROVIDER_ID])];
  if (madeHere) {
    // Nothing else tells where this store kept its blobs.
    for (const [providerId, recorded] of recordedPaths) {
      if (providerId === DEFAULT_PROVIDER_ID || (targetPaths.get(providerId) ?? recorded) !== recorded) continue;
      if (isInside(targetPath, recorded) || await pathExists(recorded)) targetPaths.set(providerId, recorded);
      else if (damaged) { // Also if the instance names it: it is the folder the store used.
        throw new Error(
          `The folder ${recorded} of storage provider "${providerId}" is missing. ` +
          'Make it available again, or name another one in localStoragePaths'
        );
      }
    }
  }
  const taken = new Set(await Promise.all([defaultDir, ...targetPaths.values()].map(canonicalPath)));
  const areas: StorageArea[] = [];
  for (const [position, providerId] of providerIds.entries()) {
    let dir = providerId === DEFAULT_PROVIDER_ID ? defaultDir : targetPaths.get(providerId);
    for (let number = position; !dir; number++) {
      const candidate = path.join(targetPath, `${STORAGE_DIR}-${number}`);
      const canonical = await canonicalPath(candidate);
      if (taken.has(canonical)) continue;
      taken.add(canonical);
      dir = candidate;
    }
    areas.push({ providerId, dir });
  }
  return areas;
}

/**
 * Creating a missing folder anew would hide that its content, and erasures
 * waiting for it, are out of reach. The store's own folders are just recreated.
 */
async function assertAvailable(targetPath: string, live: MemoryManifest | undefined, areas: StorageArea[]): Promise<void> {
  if (!live) return;
  const recorded = localPaths(targetPath, live);
  for (const { providerId, dir } of areas) {
    if (recorded.get(providerId) !== dir || isInside(targetPath, dir) || await pathExists(dir)) continue;
    if (blobNames([...blobLocations(live), ...erasureLocations(live)], providerId).size === 0) continue;
    throw new Error(
      `The folder ${dir} of storage provider "${providerId}" is missing although the store refers to content in it. ` +
      'Make it available again, or create an empty one to go on without it'
    );
  }
}

/** Where the target store keeps the blobs of each local provider: as the caller says, else as recorded. */
function targetLocalPaths(
  targetPath: string,
  live: MemoryManifest | undefined,
  given: Record<string, string> = {}
): Map<string, string> {
  return new Map([
    ...localPaths(targetPath, live),
    ...Object.entries(given).map(([providerId, dir]) => [providerId, path.resolve(dir)] as const),
  ]);
}

/**
 * A copy of a store still records the folders outside it that the original uses,
 * and a backup made from the original has names of its files.
 */
async function assertNotInUse(sourcePath: string, areas: StorageArea[]): Promise<void> {
  // Whatever is wrong with that store does not concern this one.
  const source = await readManifest(sourcePath).catch(() => undefined);
  const used = await Promise.all([...localPaths(sourcePath, source).values()].map(dir => canonicalPath(dir).catch(() => dir)));
  for (const { providerId, dir } of areas) {
    if (!used.includes(await canonicalPath(dir))) continue;
    throw new Error(
      `The folder ${dir} of storage provider "${providerId}" is also used by the store at ${sourcePath}, which the backup was made from. ` +
      'Recover into another folder, or remove that store first if it is no longer needed'
    );
  }
}

/**
 * Folders of local providers that the recovery does not fill: of providers that
 * are not in the backup, e.g. added since, and those that a provider no longer
 * uses because the caller names another one. Nothing will refer to their blobs
 * any more, so these have to go too, or be reported. Only the names the live
 * store refers to are ours to remove: other stores may use the same directory.
 */
async function areasNotInBackup(
  targetPath: string,
  manifest: MemoryManifest,
  live: MemoryManifest | undefined,
  madeHere: boolean,
  areas: StorageArea[],
  metadata: BackupMetadata,
  { localStoragePaths }: RecoveryOptions
): Promise<{
  abandoned: Array<StorageArea & { names: Set<string> }>;
  unavailable: StorageArea[];
  shared: StorageArea[];
  leftAlone: Array<{ dir: string; reason: string }>;
}> {
  const abandoned: Array<StorageArea & { names: Set<string> }> = [];
  const unavailable: StorageArea[] = [];
  const shared: StorageArea[] = [];
  const leftAlone: Array<{ dir: string; reason: string }> = [];

  const canonicalTarget = await canonicalPath(targetPath);
  const covered = new Set(await Promise.all(areas.map(area => canonicalPath(area.dir))));
  // Without a readable index, the backup tells where the store kept its blobs.
  const recordedPaths = new Map([
    ...[...localPaths(targetPath, manifest)].filter(([, dir]) => madeHere || isInside(targetPath, dir)),
    ...localPaths(targetPath, live),
  ]);
  const currentPaths = targetLocalPaths(targetPath, live, localStoragePaths);
  for (const { providerId, dir } of areas) currentPaths.set(providerId, dir);

  for (const [providerId, current] of currentPaths) {
    const names = live ? blobNames([...blobLocations(live), ...erasureLocations(live)], providerId) : new Set<string>();
    const erasing = live ? blobNames(erasureLocations(live), providerId) : new Set<string>();
    // The backup may lack blobs that it refers to, for example if the provider was offline.
    const kept = new Set([...blobsNotInBackup(manifest, metadata, providerId)].filter(name => !erasing.has(name)));
    const folders = areas.some(area => area.providerId === providerId) ? [] : [{ dir: current, isOld: false }];

    const recorded = recordedPaths.get(providerId) ?? current;
    if (await canonicalPath(recorded) !== await canonicalPath(current)) {
      const reason = `Storage provider "${providerId}" now uses another folder`;
      if (!(await pathExists(recorded))) {
        // Unless it was only renamed, it may come back with content and unfinished erasures.
        const present = await fs.readdir(current).catch((): string[] => []);
        if ([...names].some(name => !name.endsWith(SIDECAR_SUFFIX) && !present.includes(name))) {
          leftAlone.push({ dir: recorded, reason: `${reason}, and this one is missing` });
        }
      } else if (isInside(canonicalTarget, await canonicalPath(recorded))) {
        folders.push({ dir: recorded, isOld: true });
      } else {
        // This store may be a copy, and the folder still that of the original.
        leftAlone.push({ dir: recorded, reason });
      }
    }

    for (const { dir, isOld } of folders) {
      const canonical = await canonicalPath(dir).catch(() => dir);
      const isCovered = covered.has(canonical);
      const isAvailable = await fs.access(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK).then(() => true, () => false);
      if (!isAvailable && !isCovered) {
        // For example a disk that is not mounted.
        unavailable.push({ providerId, dir });
        continue;
      }
      const present = isAvailable ? await fs.readdir(dir) : [];
      const others = present.filter(name => (kept.has(name) ? isOld : !isCovered && BLOB_NAME.test(name) && !names.has(name)));
      if (others.length > 0) {
        leftAlone.push({ dir, reason: `${others.length} of them are not in the backup, and may be memories stored after it or belong to another store` });
      }
      if (isCovered) shared.push({ providerId, dir: canonical });
      else abandoned.push({ providerId, dir, names: new Set([...names].filter(name => !kept.has(name))) });
    }
  }
  return { abandoned, unavailable, shared, leftAlone };
}

/**
 * What the recovery cannot erase itself is left to the recovered store, unless
 * that refers to the content again: erasures that a non-local provider has not
 * carried out yet, and all blobs of the unavailable local providers.
 */
function queueRemovals(
  manifest: MemoryManifest,
  live: MemoryManifest | undefined,
  unavailable: StorageArea[]
): MemoryManifest {
  if (!live) return manifest;
  const isUnavailable = (providerId: string) => unavailable.some(area => area.providerId === providerId);
  const swept = new Set(live.providers
    .filter(provider => provider.type === 'local' && !isUnavailable(provider.id)).map(provider => provider.id));
  const isReferenced = (location: ChunkLocation) =>
    manifest.chunks.some(chunk => chunk.location.providerId === location.providerId && chunk.location.key === location.key);
  const locations = [
    ...erasureLocations(live).filter(({ providerId }) => !swept.has(providerId)),
    ...blobLocations(live).filter(({ providerId }) => isUnavailable(providerId)),
  ].filter(location => !isReferenced(location));
  if (locations.length === 0) return manifest;
  const unique = new Map(locations.map(location => [`${location.providerId}/${location.key}`, location]));
  return {
    ...manifest,
    providers: [...manifest.providers, ...live.providers.filter(provider => isUnavailable(provider.id))],
    pendingErasures: [
      ...(manifest.pendingErasures ?? []),
      ...Array.from(unique.values(), (location): PendingErasure => ({ kind: 'remove', location })),
    ],
  };
}

function relocateProviders(targetPath: string, manifest: MemoryManifest, areas: StorageArea[]): MemoryManifest {
  return {
    ...manifest,
    providers: manifest.providers.map(provider => {
      const area = areas.find(({ providerId }) => providerId === provider.id);
      if (!area) return provider;
      return { ...provider, basePath: isInside(targetPath, area.dir) ? path.relative(targetPath, area.dir) : area.dir };
    }),
  };
}

async function holdBlobs(areas: StorageArea[]): Promise<boolean> {
  for (const { dir } of areas) {
    const names = await fs.readdir(dir).catch(error => {
      if (isNotFound(error)) return [];
      throw error;
    });
    if (names.some(name => BLOB_NAME.test(name))) return true;
  }
  return false;
}

// --- Swapping -----------------------------------------------------------------

function moveOperation(from: string, to: string): TransactionOperation<void> {
  let moved = false;
  return createOperation(
    `Move ${from} to ${to}`,
    async () => {
      await fs.rename(from, to);
      moved = true;
    },
    async () => {
      if (moved) await fs.rename(to, from);
    }
  );
}

function copyOperation(from: string, to: string): TransactionOperation<void> {
  let copied = false;
  return createOperation(
    `Copy ${from} to ${to}`,
    async () => {
      await fs.copyFile(from, to);
      copied = true;
    },
    async () => {
      if (copied) await fs.rename(to, from);
    }
  );
}

/**
 * Operations that put `<workDir>/staged/*` in place in a live directory. Entries
 * they replace, and other entries selected by `isObsolete`, go to
 * `<workDir>/previous`. Everything else in the live directory stays.
 */
async function swapOperations(
  workDir: string,
  liveDir: string,
  isObsolete: (name: string) => boolean
): Promise<TransactionOperation<void>[]> {
  const previousDir = path.join(workDir, 'previous');
  await ensurePrivateDir(previousDir);
  const staged = (await fs.readdir(path.join(workDir, 'staged'))).sort();
  const stagedNames = new Set(staged);
  const live = new Set(await fs.readdir(liveDir));

  const retire = (name: string) => moveOperation(path.join(liveDir, name), path.join(previousDir, name));
  // Copied, so that at every moment there is a manifest: without one, the store would open empty.
  const preserve = (name: string) => name === MANIFEST_FILE
    ? copyOperation(path.join(liveDir, name), path.join(previousDir, name))
    : retire(name);
  return [
    ...Array.from(live).filter(name => !stagedNames.has(name) && isObsolete(name)).map(retire),
    ...staged.flatMap(name => [
      ...(live.has(name) ? [preserve(name)] : []),
      moveOperation(path.join(workDir, 'staged', name), path.join(liveDir, name)),
    ]),
  ];
}

/** Remove working directories, or with `keepPrevious` all but the replaced data in them. */
async function removeWorkDirs(workDirs: string[], keepPrevious = false): Promise<void> {
  for (const dir of workDirs) {
    try {
      const previous = await fs.readdir(path.join(dir, 'previous')).catch(() => []);
      const kept = keepPrevious && previous.length > 0;
      await fs.rm(kept ? path.join(dir, 'staged') : dir, { recursive: true, force: true });
    } catch (error) {
      report(`Could not remove ${dir}, which may hold private data`, error);
    }
  }
}

// Export the singleton instance
export const backupManager = BackupManager.getInstance();

/** Create a backup of a store. See {@link BackupManager.createBackup}. */
export function createBackup(options: BackupOptions = {}): Promise<BackupMetadata> {
  return backupManager.createBackup(options);
}

/** Recover a store from a backup. See {@link BackupManager.recoverFromBackup}. */
export function recoverFromBackup(options: RecoveryOptions = {}): Promise<boolean> {
  return backupManager.recoverFromBackup(options);
}

/** Check a backup for damage. See {@link BackupManager.verifyBackup}. */
export function verifyBackup(backupId: string, backupPath?: string): Promise<BackupMetadata> {
  return backupManager.verifyBackup(backupId, backupPath);
}

/** List available backups. See {@link BackupManager.listBackups}. */
export function listBackups(backupPath?: string): Promise<BackupMetadata[]> {
  return backupManager.listBackups(backupPath);
}

/** The backup a recovery uses by default. See {@link BackupManager.findLatestBackup}. */
export function findLatestBackup(backupPath?: string, targetPath?: string): Promise<BackupMetadata> {
  return backupManager.findLatestBackup(backupPath, targetPath);
}

/** Delete a backup. See {@link BackupManager.deleteBackup}. */
export function deleteBackup(backupId: string, backupPath?: string): Promise<boolean> {
  return backupManager.deleteBackup(backupId, backupPath);
}
