import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { ChunkLocation, StorageQuota, StorageTier } from '../core/types.js';
import { ErrorCodes, StorageError } from '../utils/ErrorHandler.js';
import {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  ensurePrivateDir,
  isNotFound,
  isTempFileName,
  removeFile,
  resolveInside,
  writeFileAtomic,
} from '../utils/FileUtils.js';
import { StorageProvider } from './StorageProvider.js';

export interface LocalStorageProviderOptions {
  id?: string;
  name?: string;
  maxSizeBytes?: number;
}

const DEFAULT_MAX_SIZE_BYTES = 5 * 1024 * 1024 * 1024;
/** Earlier versions wrote chunk metadata a second time, to `<key>.meta`. */
const SIDECAR_SUFFIX = '.meta';
/** Files written by this provider: a UUID key, or its legacy sidecar. */
const OWN_FILE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(\.meta)?$/i;
const SCAN_CONCURRENCY = 32;

const byteLength = (data: Buffer | string) => (typeof data === 'string' ? Buffer.byteLength(data) : data.length);

/** Size of a file, or undefined when it does not exist. */
async function fileSize(filePath: string): Promise<number | undefined> {
  try {
    return (await fs.stat(filePath)).size;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/**
 * Storage provider that keeps each object in one private file on the local
 * filesystem. Files are replaced atomically and named after their key.
 *
 * Usage is measured once, on connect, and tracked from then on: the storage
 * directory is meant to be written by one connected provider at a time.
 */
export class LocalStorageProvider implements StorageProvider {
  private readonly id: string;
  private readonly name: string;
  private readonly basePath: string;
  private readonly maxSizeBytes: number;
  private connected = false;
  private connecting?: Promise<boolean>;
  private lastError?: Error;
  /** Bytes on disk plus bytes reserved by writes in progress. */
  private usedBytes = 0;
  /** Last write per key, so writes to the same object never interleave. */
  private readonly writes = new Map<string, Promise<unknown>>();

  /**
   * @param basePath - The directory to store data in
   * @param options - Optional provider settings
   */
  constructor(basePath: string, options: LocalStorageProviderOptions = {}) {
    this.id = options.id ?? 'local';
    this.name = options.name ?? 'Local Filesystem';
    this.basePath = basePath;
    this.maxSizeBytes = options.maxSizeBytes ?? DEFAULT_MAX_SIZE_BYTES;
    if (!Number.isFinite(this.maxSizeBytes) || this.maxSizeBytes < 0) {
      throw new RangeError(`maxSizeBytes must be a non-negative number, received ${this.maxSizeBytes}`);
    }
  }

  public getId(): string {
    return this.id;
  }

  public getName(): string {
    return this.name;
  }

  public getBasePath(): string {
    return this.basePath;
  }

  public getMaxSizeBytes(): number {
    return this.maxSizeBytes;
  }

  public getTier(): StorageTier {
    return StorageTier.LOCAL;
  }

  public getLastError(): Error | undefined {
    return this.lastError;
  }

  public async isConnected(): Promise<boolean> {
    return this.connected;
  }

  /**
   * Prepare the storage directory: create it, restrict it to the owner, remove
   * leftovers of interrupted writes and measure what is stored.
   *
   * @returns False when the directory is unusable; see {@link getLastError}
   */
  public async connect(): Promise<boolean> {
    if (this.connected) return true;
    this.connecting ??= this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async open(): Promise<boolean> {
    // Writes from before a disconnect would otherwise be counted twice.
    await Promise.allSettled(this.writes.values());
    try {
      await ensurePrivateDir(this.basePath);
      await this.restrictMode(this.basePath, (await fs.stat(this.basePath)).mode, PRIVATE_DIR_MODE);
      await fs.access(this.basePath, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
      this.usedBytes = await this.scan(this.basePath, true);
      this.lastError = undefined;
      this.connected = true;
    } catch (error) {
      this.lastError = new StorageError(`Cannot open local storage at ${this.basePath}: ${(error as Error).message}`, {
        code: ErrorCodes.STORAGE_PROVIDER_CONNECTION_FAILED,
        cause: error,
      });
    }
    return this.connected;
  }

  /** Stop accepting operations and wait for writes in progress. */
  public async disconnect(): Promise<void> {
    this.connected = false;
    await Promise.allSettled(this.writes.values());
  }

  /**
   * Store data under a new key.
   *
   * @param data - The data to store
   * @param _metadata - Not stored: the data already contains it, and a second
   * copy would have to be erased separately
   * @returns A location that can be used to retrieve the data
   */
  public async store(data: Buffer | string, _metadata?: Record<string, unknown>): Promise<ChunkLocation> {
    this.assertConnected();
    const key = randomUUID();
    const filePath = this.resolveKey(key);
    const size = byteLength(data);

    // Reserved before the first await, so concurrent stores cannot overshoot.
    this.reserve(size);
    return this.serialize(key, async () => {
      try {
        await writeFileAtomic(filePath, data);
      } catch (error) {
        // It may be in place already, and nobody will know of it.
        await removeFile(filePath).catch(() => {});
        this.release(size);
        throw this.failure('write', key, error);
      }
      return { providerId: this.id, key };
    });
  }

  /**
   * Overwrite an existing object in place, keeping its location. This is what
   * makes redaction and deletion durable on disk.
   */
  public async update(
    location: ChunkLocation,
    data: Buffer | string,
    _metadata?: Record<string, unknown>
  ): Promise<ChunkLocation> {
    const filePath = this.resolveLocation(location);
    const { key } = location;
    const size = byteLength(data);

    return this.serialize(key, async () => {
      let reserved = 0;
      try {
        const previousSize = await this.objectSize(filePath);
        if (previousSize === undefined) {
          throw this.notFound(key);
        }
        const growth = Math.max(0, size - previousSize);
        this.reserve(growth);
        reserved = growth;
        await this.removeTracked(filePath + SIDECAR_SUFFIX);
        await writeFileAtomic(filePath, data);
        this.release(Math.max(0, previousSize - size));
      } catch (error) {
        this.release(reserved);
        throw this.failure('update', key, error);
      }
      return { providerId: this.id, key };
    });
  }

  public async retrieve(location: ChunkLocation): Promise<Buffer> {
    const filePath = this.resolveLocation(location);
    try {
      return await fs.readFile(filePath);
    } catch (error) {
      throw isNotFound(error) ? this.notFound(location.key, error) : this.failure('read', location.key, error);
    }
  }

  /**
   * @returns False only when nothing is stored at the location; an unreadable
   * directory, an invalid key or a foreign location throws
   */
  public async exists(location: ChunkLocation): Promise<boolean> {
    const filePath = this.resolveLocation(location);
    try {
      return (await this.objectSize(filePath)) !== undefined;
    } catch (error) {
      throw this.failure('read', location.key, error);
    }
  }

  /**
   * Delete an object together with its legacy metadata sidecar.
   *
   * @returns False only when the object was not there; other failures throw
   */
  public async delete(location: ChunkLocation): Promise<boolean> {
    const filePath = this.resolveLocation(location);
    return this.serialize(location.key, async () => {
      try {
        // Sidecar first: if it cannot be removed the object is still there, so
        // the caller sees the failure and can retry both.
        await this.removeTracked(filePath + SIDECAR_SUFFIX);
        if (await this.removeTracked(filePath)) return true;
        await fs.access(this.basePath);
        return false;
      } catch (error) {
        throw this.failure('delete', location.key, error);
      }
    });
  }

  /** Current usage, including writes in progress. Does not touch the disk. */
  public async getQuota(): Promise<StorageQuota> {
    this.assertConnected();
    return {
      used: this.usedBytes,
      total: this.maxSizeBytes,
      available: Math.max(0, this.maxSizeBytes - this.usedBytes),
    };
  }

  private assertConnected(): void {
    if (!this.connected) {
      throw new StorageError(`Local storage provider "${this.id}" is not connected; call connect() first`, {
        code: ErrorCodes.STORAGE_PROVIDER_DISCONNECTED,
      });
    }
  }

  /** Validate a location and return its file path. */
  private resolveLocation(location: ChunkLocation): string {
    this.assertConnected();
    if (location.providerId !== this.id) {
      throw new StorageError(`Location belongs to provider "${location.providerId}", not to "${this.id}"`, {
        code: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    return this.resolveKey(location.key);
  }

  /**
   * Keys come from manifests and backups, so they are untrusted: a key must be
   * a plain file name that is neither a sidecar nor a temporary file.
   */
  private resolveKey(key: string): string {
    const filePath = resolveInside(this.basePath, key);
    if (/[/\\]/.test(key) || key.toLowerCase().endsWith(SIDECAR_SUFFIX) || isTempFileName(key)) {
      throw new StorageError(`Invalid storage key: ${JSON.stringify(key)}`, { code: ErrorCodes.INVALID_ARGUMENT });
    }
    return filePath;
  }

  private reserve(bytes: number): void {
    if (bytes > 0 && this.usedBytes + bytes > this.maxSizeBytes) {
      throw new StorageError(
        `Not enough space available: ${bytes} more bytes would exceed the quota of ${this.maxSizeBytes} bytes ` +
          `(${this.usedBytes} in use)`,
        { code: ErrorCodes.STORAGE_QUOTA_EXCEEDED }
      );
    }
    this.usedBytes += bytes;
  }

  private release(bytes: number): void {
    this.usedBytes = Math.max(0, this.usedBytes - bytes);
  }

  /**
   * Size of a stored object, or undefined when it is not there. Throws when the
   * whole storage directory is gone, which says nothing about the object.
   */
  private async objectSize(filePath: string): Promise<number | undefined> {
    const size = await fileSize(filePath);
    if (size === undefined) await fs.access(this.basePath);
    return size;
  }

  /** Remove a file and release its bytes. Returns false when it did not exist. */
  private async removeTracked(filePath: string): Promise<boolean> {
    const size = await fileSize(filePath);
    if (size === undefined || !(await removeFile(filePath))) return false;
    this.release(size);
    return true;
  }

  /** Run a write after earlier writes to the same key have settled. */
  private serialize<T>(key: string, write: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(key);
    const current = previous ? previous.then(write, write) : write();
    this.writes.set(key, current);
    const forget = () => {
      if (this.writes.get(key) === current) this.writes.delete(key);
    };
    current.then(forget, forget);
    return current;
  }

  private notFound(key: string, cause?: unknown): StorageError {
    return new StorageError(`Object not found in local storage: ${key}`, {
      code: ErrorCodes.STORAGE_READ_FAILED,
      cause,
    });
  }

  private failure(action: 'write' | 'update' | 'read' | 'delete', key: string, error: unknown): StorageError {
    if (error instanceof StorageError) return error;
    const code = {
      write: ErrorCodes.STORAGE_WRITE_FAILED,
      update: ErrorCodes.STORAGE_WRITE_FAILED,
      read: ErrorCodes.STORAGE_READ_FAILED,
      delete: ErrorCodes.STORAGE_DELETE_FAILED,
    }[action];
    return new StorageError(`Failed to ${action} ${key} in local storage: ${(error as Error).message}`, {
      code,
      cause: error,
    });
  }

  /**
   * Total size of everything under a directory. At the top level, also remove
   * temporary files and restrict files left readable by earlier versions.
   */
  private async scan(directory: string, topLevel = false): Promise<number> {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    let total = 0;
    for (let start = 0; start < entries.length; start += SCAN_CONCURRENCY) {
      const sizes = await Promise.all(
        entries.slice(start, start + SCAN_CONCURRENCY).map(async entry => {
          const entryPath = path.join(directory, entry.name);
          try {
            if (entry.isDirectory()) return await this.scan(entryPath);
            if (topLevel && isTempFileName(entry.name)) {
              await removeFile(entryPath);
              return 0;
            }
            const { mode, size } = await fs.lstat(entryPath);
            if (topLevel && entry.isFile() && OWN_FILE.test(entry.name)) {
              await this.restrictMode(entryPath, mode, PRIVATE_FILE_MODE);
            }
            return size;
          } catch (error) {
            // Only a file that vanished meanwhile may be missing from the total.
            if (isNotFound(error)) return 0;
            throw error;
          }
        })
      );
      total += sizes.reduce((sum, size) => sum + size, 0);
    }
    return total;
  }

  /** Remove group/other access. Best effort: not every filesystem has modes. */
  private async restrictMode(target: string, mode: number, wanted: number): Promise<void> {
    if (process.platform !== 'win32' && (mode & 0o077) !== 0) {
      await fs.chmod(target, wanted).catch(() => {});
    }
  }
}
