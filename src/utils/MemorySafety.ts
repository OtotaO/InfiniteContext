import {
  Chunk,
  DeletionStatus,
  MemoryQuery,
  Metadata,
  ProfileMemory,
  RetentionPolicy,
  SensitivityLevel,
  UserProfileMemory,
  UserProfileMemoryField,
} from '../core/types.js';
import { clonePlain, cloneChunk } from '../core/ChunkUtils.js';

export const REDACTED_TEXT = '[REDACTED]';

type GovernedRecord = Chunk | ProfileMemory;

/**
 * Metadata a tombstone may keep: what is needed to scope, order and audit it.
 * Everything else (prompts, outputs, extracted facts, categories and trace
 * labels derived from the text, caller-defined keys) may carry the erased
 * content and is dropped.
 */
const TOMBSTONE_METADATA_KEYS = [
  'id',
  'userId',
  'domain',
  'bucket',
  'bucketId',
  'bucketName',
  'timestamp',
  'source',
  'retentionPolicy',
  'expiresAt',
  'sensitivity',
  'deletionStatus',
  'deletedAt',
  'redactedAt',
  'deletionReason',
  'hierarchyLevel',
] as const;

const QUERY_FILTER_KEYS = ['userId', 'domain', 'bucket', 'bucketId', 'bucketName', 'tag', 'sensitivity'] as const;

export function defaultRetentionFields() {
  return {
    retentionPolicy: RetentionPolicy.STANDARD,
    sensitivity: SensitivityLevel.INTERNAL,
    deletionStatus: DeletionStatus.ACTIVE,
  };
}

function lifecycleOf<T extends object>(record: Chunk | T): Metadata | T {
  return 'metadata' in record ? record.metadata : record;
}

export function isExpired(record: GovernedRecord | UserProfileMemory, now: Date = new Date()): boolean {
  const { expiresAt } = lifecycleOf(record);
  return typeof expiresAt === 'string' && new Date(expiresAt).getTime() <= now.getTime();
}

export function isDeleted(record: GovernedRecord): boolean {
  return lifecycleOf(record).deletionStatus === DeletionStatus.DELETED;
}

/** Whether a record's content has been erased (redacted or deleted). */
export function isTombstone(record: GovernedRecord | UserProfileMemory): boolean {
  const status = 'metadata' in record ? record.metadata.deletionStatus : record.deletionStatus;
  return status === DeletionStatus.REDACTED || status === DeletionStatus.DELETED;
}

export function isRetrievable(record: GovernedRecord, now: Date = new Date()): boolean {
  return !isDeleted(record) && !isExpired(record, now);
}

/** Whether a record is protected from erasure by a legal hold. */
export function isOnLegalHold(record: GovernedRecord): boolean {
  return lifecycleOf(record).retentionPolicy === RetentionPolicy.LEGAL_HOLD;
}

/** Reject expiry dates that would silently never take effect. */
export function assertValidExpiry(expiresAt: unknown): void {
  if (expiresAt === undefined) return;
  if (typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) {
    throw new Error('expiresAt must be an ISO 8601 date string');
  }
}

/**
 * Guard for operations that cannot be undone: a query that is missing, or a filter that is
 * present but empty (for example an unset `userId`) or misspelled, must never widen the
 * operation to everything.
 */
export function assertExplicitQuery(query: MemoryQuery): void {
  if (typeof query !== 'object' || query === null || Array.isArray(query)) {
    throw new Error('A query is required; pass {} to match everything');
  }
  const known: readonly string[] = [...QUERY_FILTER_KEYS, 'tags', 'includeExpired', 'includeDeleted'];
  const unknown = Object.keys(query).find(key => !known.includes(key));
  if (unknown !== undefined) throw new Error(`Unknown query filter "${unknown}"`);
  for (const key of QUERY_FILTER_KEYS) {
    if (key in query && (typeof query[key] !== 'string' || query[key] === '')) {
      throw new Error(`Query filter "${key}" is empty; omit it to leave it unconstrained`);
    }
  }
  if ('tags' in query && (!Array.isArray(query.tags) || query.tags.length === 0 || query.tags.some(tag => !tag))) {
    throw new Error('Query filter "tags" is empty; omit it to leave it unconstrained');
  }
}

export function memoryMatchesQuery(memory: GovernedRecord, query: MemoryQuery = {}): boolean {
  const metadata = lifecycleOf(memory);
  if (!query.includeDeleted && metadata.deletionStatus === DeletionStatus.DELETED) return false;
  if (!query.includeExpired && isExpired(memory)) return false;
  if (query.userId !== undefined && metadata.userId !== query.userId) return false;
  if (query.domain !== undefined && metadata.domain !== query.domain) return false;
  const bucketName = 'bucketName' in metadata ? metadata.bucketName : undefined;
  const bucketId = 'bucketId' in metadata ? metadata.bucketId : undefined;
  if (query.bucket !== undefined && metadata.bucket !== query.bucket && bucketName !== query.bucket) return false;
  if (query.bucketId !== undefined && bucketId !== query.bucketId) return false;
  if (query.bucketName !== undefined && bucketName !== query.bucketName && metadata.bucket !== query.bucketName) return false;
  if (query.sensitivity !== undefined && (metadata.sensitivity ?? SensitivityLevel.INTERNAL) !== query.sensitivity) return false;
  const tags = Array.isArray(metadata.tags) ? metadata.tags : [];
  if (query.tag !== undefined && !tags.includes(query.tag)) return false;
  if (query.tags?.length && !query.tags.every(tag => tags.includes(tag))) return false;
  return true;
}

/** The category and trace labels of a chunk, which may be inferred from its content. */
function inferredLabels(metadata: Metadata): { category?: unknown; memoryTrace?: unknown } {
  const { extractedMemory, memoryHierarchy } = metadata;
  return { ...(memoryHierarchy as object | undefined), ...(extractedMemory as object | undefined) };
}

/** Whether a bucket is named after the trace label inferred from this chunk's content. */
export function isInferredTraceName(metadata: Metadata, name: string): boolean {
  return inferredLabels(metadata).memoryTrace === name;
}

/** Whether a bucket is named after either label inferred from this chunk's content. */
export function isInferredName(metadata: Metadata, name: string): boolean {
  const { category, memoryTrace } = inferredLabels(metadata);
  return category === name || memoryTrace === name;
}

/** Whether a stored tombstone still carries more than a tombstone may. */
export function hasResidualContent(tombstone: Chunk): boolean {
  const allowed = new Set<string>([...TOMBSTONE_METADATA_KEYS, 'tags', 'hash']);
  return tombstone.content !== REDACTED_TEXT
    || tombstone.embedding.length > 0
    || tombstone.summaries.length > 0
    || Object.keys(tombstone.metadata).some(key => !allowed.has(key));
}

/** The scoping metadata that may outlive a chunk's content. */
export function tombstoneMetadata(metadata: Metadata): Metadata {
  const kept: Record<string, unknown> = {};
  for (const key of TOMBSTONE_METADATA_KEYS) {
    if (metadata[key] !== undefined) kept[key] = metadata[key];
  }
  const { category, memoryTrace } = inferredLabels(metadata);
  kept.tags = (Array.isArray(metadata.tags) ? metadata.tags : []).filter(tag => tag !== category && tag !== memoryTrace);
  return kept as Metadata;
}

/**
 * What is recorded of a chunk outside its content. Unlike a tombstone it has all
 * tags while the chunk exists, and names those that have to go with the content.
 */
export function scopingMetadata(metadata: Metadata): Metadata {
  const kept = tombstoneMetadata(metadata);
  if (isTombstone({ metadata } as Chunk)) return kept;
  const { category, memoryTrace } = inferredLabels(metadata);
  if (Array.isArray(metadata.tags) && metadata.tags.length > (kept.tags?.length ?? 0)) {
    kept.tags = [...metadata.tags];
    kept.extractedMemory = { category, memoryTrace };
  }
  return kept;
}

function eraseChunk(chunk: Chunk, lifecycle: Partial<Metadata>): Chunk {
  return {
    id: chunk.id,
    content: REDACTED_TEXT,
    embedding: [],
    summaries: [],
    metadata: { ...tombstoneMetadata(chunk.metadata), ...lifecycle } as Metadata,
  };
}

/**
 * Erase a chunk's content, keeping an auditable marker. A record that is
 * already a tombstone keeps its status and timestamps: a deleted record never
 * becomes merely redacted again.
 */
export function redactChunk(chunk: Chunk, reason?: string): Chunk {
  if (isTombstone(chunk)) return eraseChunk(chunk, {});
  return eraseChunk(chunk, {
    deletionStatus: DeletionStatus.REDACTED,
    redactedAt: new Date().toISOString(),
    deletionReason: reason || chunk.metadata.deletionReason,
  });
}

/** A chunk that is marked as erased must not bring any content along. */
export function withoutErasedContent(chunk: Chunk): Chunk {
  const isClean = chunk.content === REDACTED_TEXT && chunk.summaries.length === 0 && chunk.embedding.length === 0;
  return isTombstone(chunk) && !isClean ? eraseChunk(chunk, {}) : chunk;
}

export function deleteChunkMarker(chunk: Chunk, reason?: string): Chunk {
  if (isDeleted(chunk)) return eraseChunk(chunk, {});
  return eraseChunk(chunk, {
    deletionStatus: DeletionStatus.DELETED,
    deletedAt: new Date().toISOString(),
    deletionReason: reason || chunk.metadata.deletionReason,
  });
}

export function redactProfileMemory(memory: ProfileMemory, reason?: string): ProfileMemory {
  const erased = { ...clonePlain(memory), value: REDACTED_TEXT };
  if (isTombstone(memory)) return erased;
  const now = new Date().toISOString();
  return {
    ...erased,
    deletionStatus: DeletionStatus.REDACTED,
    redactedAt: now,
    updatedAt: now,
    deletionReason: reason || memory.deletionReason,
  };
}

export function deleteProfileMemoryMarker(memory: ProfileMemory, reason?: string): ProfileMemory {
  const erased = { ...clonePlain(memory), value: REDACTED_TEXT };
  if (isDeleted(memory)) return erased;
  const now = new Date().toISOString();
  return {
    ...erased,
    deletionStatus: DeletionStatus.DELETED,
    deletedAt: now,
    updatedAt: now,
    deletionReason: reason || memory.deletionReason,
  };
}

/**
 * Whether an extracted user-profile aggregate matches a governance query.
 *
 * Profiles are user-scoped aggregates without domain/bucket/tag/sensitivity
 * facets, so they are only caught by broad, user-scoped (or unscoped) queries,
 * exactly the right-to-access / right-to-erasure semantics. A query that pins a
 * chunk-specific facet (domain, bucket, tag, sensitivity) deliberately excludes
 * profiles rather than over-matching them.
 */
export function userProfileMatchesQuery(profile: UserProfileMemory, query: MemoryQuery = {}): boolean {
  if (!query.includeDeleted && profile.deletionStatus === DeletionStatus.DELETED) return false;
  if (!query.includeExpired && isExpired(profile)) return false;
  if (query.userId !== undefined && profile.userId !== query.userId) return false;
  // Facets a profile aggregate cannot satisfy: presence means "not a profile".
  const facets = [query.domain, query.bucket, query.bucketId, query.bucketName, query.tag, query.sensitivity];
  return facets.every(facet => facet === undefined) && !query.tags?.length;
}

function redactProfileField(field: UserProfileMemoryField): UserProfileMemoryField {
  return {
    ...clonePlain(field),
    value: REDACTED_TEXT,
    ...(field.evidence ? { evidence: REDACTED_TEXT } : {}),
  };
}

function eraseUserProfile(profile: UserProfileMemory, lifecycle: Partial<UserProfileMemory>): UserProfileMemory {
  return {
    ...clonePlain(profile),
    preferences: profile.preferences.map(redactProfileField),
    interests: profile.interests.map(redactProfileField),
    emotionalState: profile.emotionalState.map(redactProfileField),
    behavioralPatterns: profile.behavioralPatterns.map(redactProfileField),
    ...lifecycle,
  };
}

export function redactUserProfile(profile: UserProfileMemory, reason?: string): UserProfileMemory {
  if (isTombstone(profile)) return eraseUserProfile(profile, {});
  const now = new Date().toISOString();
  return eraseUserProfile(profile, {
    deletionStatus: DeletionStatus.REDACTED,
    redactedAt: now,
    updatedAt: now,
    deletionReason: reason || profile.deletionReason,
  });
}

export function deleteUserProfileMarker(profile: UserProfileMemory, reason?: string): UserProfileMemory {
  if (profile.deletionStatus === DeletionStatus.DELETED) return eraseUserProfile(profile, {});
  const now = new Date().toISOString();
  return eraseUserProfile(profile, {
    deletionStatus: DeletionStatus.DELETED,
    deletedAt: now,
    updatedAt: now,
    deletionReason: reason || profile.deletionReason,
  });
}

export function sanitizeUserProfileForExport(profile: UserProfileMemory, includeDeleted = false): UserProfileMemory | null {
  if (profile.deletionStatus === DeletionStatus.DELETED && !includeDeleted) return null;
  return isTombstone(profile) ? redactUserProfile(profile) : clonePlain(profile);
}

export function sanitizeProfileMemoryForExport(memory: ProfileMemory, includeDeleted = false): ProfileMemory | null {
  if (isDeleted(memory) && !includeDeleted) return null;
  return isTombstone(memory) ? redactProfileMemory(memory) : clonePlain(memory);
}

export function sanitizeChunkForExport(chunk: Chunk, includeDeleted = false): Chunk | null {
  if (isDeleted(chunk) && !includeDeleted) return null;
  return isTombstone(chunk) ? redactChunk(chunk) : cloneChunk(chunk);
}
