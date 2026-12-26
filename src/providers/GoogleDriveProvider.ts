import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import { ChunkLocation, StorageQuota, StorageTier } from '../core/types.js';
import { ErrorCodes, StorageError } from '../utils/ErrorHandler.js';
import { StorageProvider } from './StorageProvider.js';

export interface GoogleDriveCredentials {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  refreshToken: string;
}

interface DriveFile {
  id?: string | null;
  mimeType?: string | null;
  trashed?: boolean | null;
  properties?: Record<string, string | null> | null;
}

type DriveCall<T = unknown> = (params: Record<string, unknown>, options?: Record<string, unknown>) => Promise<{ data: T }>;

/** The part of the Drive v3 client this provider uses. */
export interface GoogleDriveClient {
  files: {
    create: DriveCall<DriveFile>;
    update: DriveCall<DriveFile>;
    /** Returns file metadata, or its bytes when called with `alt: 'media'`. */
    get: DriveCall;
    delete: DriveCall;
    list: DriveCall<{ files?: DriveFile[] }>;
  };
  about: {
    get: DriveCall<{ storageQuota?: { limit?: string | null; usage?: string | null } | null }>;
  };
}

export interface GoogleDriveProviderOptions {
  id?: string;
  name?: string;
  /** Existing folder to store in. Without it, `folderName` is found or created. */
  folderId?: string;
  /** Name of the folder to find or create. Defaults to "InfiniteContext". */
  folderName?: string;
  /** Creates the Drive client. Defaults to the official one, using the credentials. */
  createClient?: (credentials: GoogleDriveCredentials) => GoogleDriveClient | Promise<GoogleDriveClient>;
}

const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
const DATA_MIME_TYPE = 'application/octet-stream';
/** Drive's limit for one property: key plus value, in UTF-8 bytes. */
const MAX_PROPERTY_BYTES = 124;

/**
 * googleapis is large, so it is only loaded when Drive is actually used, and only
 * its Drive part: the types of all Google services take a compiler over 1 GB.
 */
async function createGoogleClient(credentials: GoogleDriveCredentials): Promise<GoogleDriveClient> {
  const google = await import('googleapis/build/src/apis/drive/index.js');
  const auth = new google.auth.OAuth2(credentials.clientId, credentials.clientSecret, credentials.redirectUri);
  auth.setCredentials({ refresh_token: credentials.refreshToken });
  return google.drive({ version: 'v3', auth }) as unknown as GoogleDriveClient;
}

/** The HTTP status of a Drive API error, if it has one. */
function httpStatus(error: unknown): number | undefined {
  const { status, code, response } = (error ?? {}) as {
    status?: unknown;
    code?: unknown;
    response?: { status?: unknown };
  };
  return [response?.status, status, code].map(Number).find(value => value >= 100 && value < 600);
}

/** Quote a value for a Drive search query. */
function quoteQueryValue(value: string): string {
  return `'${value.replace(/[\\']/g, '\\$&')}'`;
}

/**
 * Storage provider that keeps each object as a file in one Google Drive folder.
 *
 * Only the chunk's ID and hash are exposed as file properties, and only to this
 * application; everything else stays inside the file.
 *
 * Erasure: `delete` removes a file permanently, bypassing the trash. `update`
 * replaces the content in place, but Drive may retain the previous revision of
 * a file for up to 30 days, even though it is not marked to be kept. The memory
 * manager therefore erases by storing a new file and deleting the original.
 */
export class GoogleDriveProvider implements StorageProvider {
  public readonly retainsPreviousVersions = true;
  private readonly id: string;
  private readonly name: string;
  private readonly credentials: GoogleDriveCredentials;
  private readonly options: GoogleDriveProviderOptions;
  /** Set while connected. */
  private session?: { drive: GoogleDriveClient; folderId: string };
  private connecting?: Promise<boolean>;
  private lastError?: Error;

  /**
   * @param credentials - OAuth credentials for Google Drive
   * @param options - Optional provider settings
   */
  constructor(credentials: GoogleDriveCredentials, options: GoogleDriveProviderOptions = {}) {
    this.id = options.id ?? 'gdrive';
    this.name = options.name ?? 'Google Drive';
    this.credentials = credentials;
    this.options = options;
  }

  public getId(): string {
    return this.id;
  }

  public getName(): string {
    return this.name;
  }

  public getTier(): StorageTier {
    return StorageTier.CLOUD;
  }

  public getLastError(): Error | undefined {
    return this.lastError;
  }

  public async isConnected(): Promise<boolean> {
    return this.session !== undefined;
  }

  /**
   * Authenticate and locate the storage folder, creating it if needed.
   *
   * @returns False when that failed; see {@link getLastError}
   */
  public async connect(): Promise<boolean> {
    if (this.session) return true;
    this.connecting ??= this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async open(): Promise<boolean> {
    try {
      const drive = await (this.options.createClient ?? createGoogleClient)(this.credentials);
      const { folderId, folderName = 'InfiniteContext' } = this.options;
      this.session = {
        drive,
        folderId: folderId ? await this.verifyFolder(drive, folderId) : await this.findOrCreateFolder(drive, folderName),
      };
      this.lastError = undefined;
      return true;
    } catch (error) {
      this.lastError = this.failure('connect', error, ErrorCodes.STORAGE_PROVIDER_CONNECTION_FAILED);
      return false;
    }
  }

  public async disconnect(): Promise<void> {
    await this.connecting;
    this.session = undefined;
  }

  /**
   * Store data as a new file.
   *
   * @param data - The data to store
   * @param metadata - Only its `id` and `hash` are used, as file properties
   * @returns A location that can be used to retrieve the data
   */
  public async store(data: Buffer | string, metadata?: Record<string, unknown>): Promise<ChunkLocation> {
    const { drive, folderId } = this.requireSession();
    try {
      const response = await drive.files.create({
        requestBody: {
          name: randomUUID(),
          parents: [folderId],
          appProperties: this.identifyingProperties(metadata),
        },
        media: this.mediaFor(data),
        keepRevisionForever: false,
        supportsAllDrives: true,
        fields: 'id',
      });
      return { providerId: this.id, key: this.fileIdOf(response.data) };
    } catch (error) {
      throw this.failure('store', error, ErrorCodes.STORAGE_WRITE_FAILED);
    }
  }

  /**
   * Replace a file's content in place, keeping its ID. See the class comment
   * about revisions that Drive may retain.
   */
  public async update(
    location: ChunkLocation,
    data: Buffer | string,
    metadata?: Record<string, unknown>
  ): Promise<ChunkLocation> {
    const { drive } = this.requireSession(location);
    const fileId = location.key;
    try {
      // Earlier versions copied chunk metadata into file properties. They would
      // survive a change of content, so each one is cleared explicitly.
      const { data: file } = await drive.files.get({ fileId, fields: 'id,properties', supportsAllDrives: true });
      const legacyKeys = Object.keys((file as DriveFile).properties ?? {});
      await drive.files.update({
        fileId,
        requestBody: {
          ...(legacyKeys.length > 0 && { properties: Object.fromEntries(legacyKeys.map(key => [key, null])) }),
          appProperties: { chunkId: null, chunkHash: null, ...this.identifyingProperties(metadata) },
        },
        media: this.mediaFor(data),
        keepRevisionForever: false,
        supportsAllDrives: true,
        fields: 'id',
      });
      return { providerId: this.id, key: fileId };
    } catch (error) {
      throw this.failure('update', error, ErrorCodes.STORAGE_WRITE_FAILED);
    }
  }

  public async retrieve(location: ChunkLocation): Promise<Buffer> {
    const { drive } = this.requireSession(location);
    try {
      const response = await drive.files.get(
        { fileId: location.key, alt: 'media', supportsAllDrives: true },
        { responseType: 'arraybuffer' }
      );
      return Buffer.from(response.data as ArrayBuffer);
    } catch (error) {
      throw this.failure('retrieve', error, ErrorCodes.STORAGE_READ_FAILED);
    }
  }

  /**
   * @returns False only when Drive reports that there is no such file; any
   * other failure throws. A file in the trash still exists.
   */
  public async exists(location: ChunkLocation): Promise<boolean> {
    const { drive } = this.requireSession(location);
    try {
      await drive.files.get({ fileId: location.key, fields: 'id', supportsAllDrives: true });
      return true;
    } catch (error) {
      if (httpStatus(error) === 404) return false;
      throw this.failure('check', error, ErrorCodes.STORAGE_READ_FAILED);
    }
  }

  /**
   * Permanently delete a file and all its revisions, without using the trash.
   *
   * @returns False only when the file was not there; other failures throw
   */
  public async delete(location: ChunkLocation): Promise<boolean> {
    const { drive } = this.requireSession(location);
    try {
      await drive.files.delete({ fileId: location.key, supportsAllDrives: true });
      return true;
    } catch (error) {
      if (httpStatus(error) === 404) return false;
      throw this.failure('delete', error, ErrorCodes.STORAGE_DELETE_FAILED);
    }
  }

  /** Usage of the whole Drive account. Drive omits the limit when there is none. */
  public async getQuota(): Promise<StorageQuota> {
    const { drive } = this.requireSession();
    try {
      const { data } = await drive.about.get({ fields: 'storageQuota' });
      const used = Number(data.storageQuota?.usage ?? 0) || 0;
      const limit = data.storageQuota?.limit;
      if (limit === undefined || limit === null || !Number.isFinite(Number(limit))) {
        return { used, total: Number.MAX_SAFE_INTEGER, available: Number.MAX_SAFE_INTEGER };
      }
      const total = Number(limit);
      return { used, total, available: Math.max(0, total - used) };
    } catch (error) {
      throw this.failure('get the quota', error, ErrorCodes.STORAGE_READ_FAILED);
    }
  }

  private requireSession(location?: ChunkLocation): { drive: GoogleDriveClient; folderId: string } {
    if (!this.session) {
      throw new StorageError(`Google Drive provider "${this.id}" is not connected; call connect() first`, {
        code: ErrorCodes.STORAGE_PROVIDER_DISCONNECTED,
      });
    }
    if (location && location.providerId !== this.id) {
      throw new StorageError(`Location belongs to provider "${location.providerId}", not to "${this.id}"`, {
        code: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    return this.session;
  }

  /** Check that a configured folder is usable, which also checks the credentials. */
  private async verifyFolder(drive: GoogleDriveClient, folderId: string): Promise<string> {
    const { data } = await drive.files.get({ fileId: folderId, fields: 'id,mimeType,trashed', supportsAllDrives: true });
    const { mimeType, trashed } = data as DriveFile;
    if (mimeType !== FOLDER_MIME_TYPE || trashed) {
      throw new Error(`"${folderId}" is ${trashed ? 'in the trash' : 'not a folder'}`);
    }
    return folderId;
  }

  private async findOrCreateFolder(drive: GoogleDriveClient, folderName: string): Promise<string> {
    // Only the user's own folder: one shared by somebody else under the same
    // name would expose every memory to its owner.
    const { data } = await drive.files.list({
      q: `name=${quoteQueryValue(folderName)} and mimeType='${FOLDER_MIME_TYPE}' and trashed=false and 'me' in owners`,
      orderBy: 'createdTime',
      fields: 'files(id)',
    });
    const existing = data.files?.[0]?.id;
    if (existing) return existing;

    const created = await drive.files.create({
      requestBody: { name: folderName, mimeType: FOLDER_MIME_TYPE },
      fields: 'id',
    });
    return this.fileIdOf(created.data);
  }

  private fileIdOf(file: DriveFile): string {
    if (!file.id) throw new Error('Drive returned no file ID');
    return file.id;
  }

  private mediaFor(data: Buffer | string): { body: Readable; mimeType: string } {
    const bytes = typeof data === 'string' ? Buffer.from(data) : data;
    return { body: Readable.from([bytes], { objectMode: false }), mimeType: DATA_MIME_TYPE };
  }

  private identifyingProperties(metadata: Record<string, unknown> = {}): Record<string, string> {
    return Object.fromEntries(
      Object.entries({ chunkId: metadata.id, chunkHash: metadata.hash }).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === 'string' && Buffer.byteLength(entry[0]) + Buffer.byteLength(entry[1]) <= MAX_PROPERTY_BYTES
      )
    );
  }

  /**
   * Describe a Drive failure. The original error is not attached: it holds the
   * request, including tokens and the uploaded data.
   */
  private failure(action: string, error: unknown, code: string): StorageError {
    if (error instanceof StorageError) return error;
    const status = httpStatus(error);
    const { name, message, code: reason } = (error ?? {}) as { name?: unknown; message?: unknown; code?: unknown };
    let text = typeof message === 'string' ? message : 'unknown error';
    for (const secret of [this.credentials.refreshToken, this.credentials.clientSecret]) {
      if (secret) text = text.split(secret).join('[redacted]');
    }
    const cause = Object.assign(new Error(text), {
      name: typeof name === 'string' ? name : 'Error',
      ...(typeof reason === 'string' || typeof reason === 'number' ? { code: reason } : {}),
    });
    const problem = status === 404 ? 'not found' : text;
    return new StorageError(`Google Drive failed to ${action}${status ? ` (HTTP ${status})` : ''}: ${problem}`, {
      code,
      details: status === undefined ? undefined : { status },
      cause,
    });
  }
}
