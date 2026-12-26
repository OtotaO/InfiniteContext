import { ChunkLocation, StorageQuota, StorageTier } from '../core/types.js';

/**
 * Base interface for storage providers.
 * 
 * Storage providers are responsible for storing and retrieving chunks across
 * different storage systems, from local disk to cloud services.
 */
export interface StorageProvider {
  /**
   * Get the unique ID of this storage provider
   */
  getId(): string;
  
  /**
   * Get the name of this storage provider
   */
  getName(): string;
  
  /**
   * Get the storage tier of this provider
   */
  getTier(): StorageTier;
  
  /**
   * Check if this provider is connected and available
   */
  isConnected(): Promise<boolean>;
  
  /**
   * Connect to the storage provider
   *
   * @returns False when the connection failed; see {@link getLastError}
   */
  connect(): Promise<boolean>;

  /**
   * The reason the last `connect()` returned false, without any credentials.
   */
  getLastError?(): Error | undefined;
  
  /**
   * Disconnect from the storage provider
   */
  disconnect(): Promise<void>;
  
  /**
   * Store data in the provider
   * 
   * @param data - The data to store
   * @param metadata - Optional metadata to associate with the data
   * @returns A location that can be used to retrieve the data
   */
  store(data: Buffer | string, metadata?: Record<string, unknown>): Promise<ChunkLocation>;

  /**
   * Overwrite the data at an existing location in place, reusing the same key.
   *
   * Used by governance operations (redaction/deletion) so the original content
   * is durably replaced rather than orphaned under a new key. Optional: without
   * it, the replacement is stored as a new object and the original deleted.
   *
   * Throws when the object does not exist (the message contains "not found").
   *
   * @param location - The existing location to overwrite
   * @param data - The replacement data
   * @param metadata - Optional metadata to associate with the data
   * @returns The location of the overwritten data (typically unchanged)
   */
  update?(location: ChunkLocation, data: Buffer | string, metadata?: Record<string, unknown>): Promise<ChunkLocation>;

  /**
   * Whether the service keeps the previous content for some time after `update`
   * (e.g. as a revision). Erasures then store the replacement as a new object
   * and `delete` the original instead.
   */
  readonly retainsPreviousVersions?: boolean;

  /**
   * Retrieve data from the provider
   * 
   * @param location - The location to retrieve data from
   * @returns The retrieved data
   */
  retrieve(location: ChunkLocation): Promise<Buffer>;
  
  /**
   * Check if data exists at the given location
   * 
   * @param location - The location to check
   * @returns False only when the object is not there; other failures throw
   */
  exists(location: ChunkLocation): Promise<boolean>;
  
  /**
   * Delete data from the provider
   * 
   * @param location - The location to delete data from
   * @returns False only when the object was not there; other failures throw,
   * so an erasure is never mistaken for complete
   */
  delete(location: ChunkLocation): Promise<boolean>;
  
  /**
   * Get the current storage quota and usage. Unlimited accounts report
   * `Number.MAX_SAFE_INTEGER` as total and available.
   *
   * @returns The current storage quota
   */
  getQuota(): Promise<StorageQuota>;
}
