/**
 * Integrity verification for stored data: detects corruption of chunks and
 * manifests. The hashes are unkeyed, so they reveal accidental damage and
 * careless edits; they do not stop someone who can also recompute the hash.
 */

import { createHash } from 'crypto';
import { Chunk, Metadata } from '../core/types.js';
import { canonicalize } from '../governance/GovernanceReceipts.js';
import { isTombstone } from './MemorySafety.js';

export type VerificationErrorType =
  | 'MISSING_HASH'
  | 'HASH_MISMATCH'
  | 'INVALID_EMBEDDING'
  | 'INVALID_METADATA'
  | 'VERIFICATION_FAILED'
  | 'MISSING_MANIFEST_HASH'
  | 'MANIFEST_HASH_MISMATCH';

/**
 * Verification error
 */
export interface VerificationError {
  type: VerificationErrorType;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * Integrity verification result
 */
export interface VerificationResult {
  isValid: boolean;
  errors: VerificationError[];
}

const CHUNK_HASH_PREFIX = 'v2:';

function sha256(data: string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Canonical JSON of what a value becomes once it is written to disk and read back. */
function canonicalJson(value: unknown): string {
  return canonicalize(JSON.parse(JSON.stringify(value)));
}

function withoutHash(metadata: Metadata): Record<string, unknown> {
  const { hash: _hash, ...rest } = metadata ?? {};
  return rest;
}

/**
 * Integrity verifier for stored data
 */
export class IntegrityVerifier {
  private static instance: IntegrityVerifier;

  private constructor() {
    // Private constructor to enforce singleton pattern
  }

  public static getInstance(): IntegrityVerifier {
    if (!IntegrityVerifier.instance) {
      IntegrityVerifier.instance = new IntegrityVerifier();
    }
    return IntegrityVerifier.instance;
  }

  /**
   * Calculate the hash of a chunk: `v2:` followed by the SHA-256 of canonical
   * JSON, so it survives a round trip through storage and any key order.
   *
   * `memory` (weights and access counts change on every retrieval) and
   * `hierarchy` (derived from the metadata) are deliberately not covered.
   */
  public calculateChunkHash(chunk: Chunk): string {
    return CHUNK_HASH_PREFIX + sha256(canonicalJson({
      id: chunk.id,
      content: chunk.content,
      embedding: chunk.embedding,
      metadata: withoutHash(chunk.metadata),
      summaries: chunk.summaries,
    }));
  }

  /**
   * Whether a chunk matches a stored hash, in the current format or in the
   * unprefixed one written by earlier versions.
   */
  public matchesHash(chunk: Chunk, storedHash: string): boolean {
    if (typeof storedHash !== 'string' || storedHash.length === 0) return false;
    if (storedHash.startsWith(CHUNK_HASH_PREFIX)) {
      return this.calculateChunkHash(chunk) === storedHash;
    }
    return this.calculateLegacyChunkHash(chunk) === storedHash;
  }

  private calculateLegacyChunkHash(chunk: Chunk): string {
    return sha256([
      chunk.content,
      (chunk.embedding ?? []).join(','),
      JSON.stringify(withoutHash(chunk.metadata)),
      JSON.stringify(chunk.summaries),
    ].join(''));
  }

  /**
   * Calculate a deterministic hash over a persisted manifest object, ignoring
   * its own `integrityHash`.
   */
  public calculateManifestHash(manifest: object): string {
    const { integrityHash: _integrityHash, ...rest } = manifest as Record<string, unknown>;
    return sha256(canonicalJson(rest));
  }

  /**
   * Verify a persisted manifest has not been changed after its hash was recorded.
   */
  public verifyManifest(manifest: object): VerificationResult {
    const storedHash = (manifest as { integrityHash?: unknown }).integrityHash;
    const errors: VerificationError[] = [];
    if (!storedHash) {
      errors.push({ type: 'MISSING_MANIFEST_HASH', message: 'Manifest is missing an integrity hash' });
    } else {
      const currentHash = this.calculateManifestHash(manifest);
      if (currentHash !== storedHash) {
        errors.push({
          type: 'MANIFEST_HASH_MISMATCH',
          message: 'Manifest hash does not match stored hash',
          details: { currentHash, storedHash },
        });
      }
    }
    return { isValid: errors.length === 0, errors };
  }

  /**
   * Verify the integrity of a chunk.
   *
   * @param chunk - The chunk to verify
   * @param storedHash - The hash to compare against; defaults to the one stamped in the chunk's metadata
   * @returns The verification result; tombstones are valid with an empty embedding
   */
  public verifyChunk(chunk: Chunk, storedHash?: string): VerificationResult {
    const details = { chunkId: chunk?.id };
    const errors: VerificationError[] = [];

    try {
      const expectedHash = storedHash ?? chunk.metadata?.hash;
      if (typeof expectedHash !== 'string' || expectedHash.length === 0) {
        errors.push({ type: 'MISSING_HASH', message: 'No stored hash to verify the chunk against', details });
      } else if (!this.matchesHash(chunk, expectedHash)) {
        errors.push({
          type: 'HASH_MISMATCH',
          message: 'Chunk hash does not match stored hash',
          details: { ...details, currentHash: this.calculateChunkHash(chunk), storedHash: expectedHash },
        });
      }

      if (!this.verifyEmbedding(chunk.embedding, Boolean(chunk.metadata) && isTombstone(chunk))) {
        errors.push({ type: 'INVALID_EMBEDDING', message: 'Chunk embedding is invalid', details });
      }
      if (!this.verifyMetadata(chunk.metadata)) {
        errors.push({ type: 'INVALID_METADATA', message: 'Chunk metadata is invalid', details });
      }
    } catch (error) {
      errors.push({
        type: 'VERIFICATION_FAILED',
        message: `Failed to verify chunk: ${(error as Error).message}`,
        details: { ...details, error },
      });
    }

    return { isValid: errors.length === 0, errors };
  }

  private verifyEmbedding(embedding: unknown, mayBeEmpty: boolean): boolean {
    return Array.isArray(embedding)
      && (embedding.length > 0 || mayBeEmpty)
      && embedding.every(value => Number.isFinite(value));
  }

  private verifyMetadata(metadata: unknown): boolean {
    if (typeof metadata !== 'object' || metadata === null) return false;
    const { id, timestamp, domain, tags } = metadata as Partial<Metadata>;
    return Boolean(id && domain)
      && isValidTimestamp(timestamp)
      && (tags === undefined || tags === null || Array.isArray(tags));
  }

  /**
   * Repair a chunk if possible. Only damaged metadata can be rebuilt; content
   * that does not match its hash (or has none) is never passed off as repaired.
   * The input is not modified, and the repaired copy carries a fresh hash.
   *
   * @param chunk - The chunk to repair
   * @param verificationResult - The verification result
   * @returns The repaired chunk, or null if repair is not possible
   */
  public repairChunk(chunk: Chunk, verificationResult: VerificationResult): Chunk | null {
    if (verificationResult.isValid) return chunk;
    if (
      verificationResult.errors.length === 0
      || verificationResult.errors.some(error => error.type !== 'INVALID_METADATA')
    ) {
      return null;
    }

    const metadata: Partial<Metadata> =
      typeof chunk.metadata === 'object' && chunk.metadata !== null ? chunk.metadata : {};
    const repaired: Chunk = {
      ...chunk,
      metadata: {
        ...metadata,
        id: metadata.id || chunk.id,
        timestamp: isValidTimestamp(metadata.timestamp) ? metadata.timestamp : new Date().toISOString(),
        domain: metadata.domain || 'unknown',
        source: metadata.source || 'repair',
        tags: Array.isArray(metadata.tags) ? [...metadata.tags] : [],
      },
    };
    repaired.metadata.hash = this.calculateChunkHash(repaired);
    return repaired;
  }
}

function isValidTimestamp(timestamp: unknown): timestamp is string {
  return typeof timestamp === 'string' && !Number.isNaN(Date.parse(timestamp));
}

// Export the singleton instance
export const integrityVerifier = IntegrityVerifier.getInstance();

/** Calculate the hash of a chunk. See {@link IntegrityVerifier.calculateChunkHash}. */
export function calculateChunkHash(chunk: Chunk): string {
  return integrityVerifier.calculateChunkHash(chunk);
}

/** Whether a chunk matches a stored hash. See {@link IntegrityVerifier.matchesHash}. */
export function matchesHash(chunk: Chunk, storedHash: string): boolean {
  return integrityVerifier.matchesHash(chunk, storedHash);
}

/** Verify a chunk's integrity. See {@link IntegrityVerifier.verifyChunk}. */
export function verifyChunk(chunk: Chunk, storedHash?: string): VerificationResult {
  return integrityVerifier.verifyChunk(chunk, storedHash);
}

/** Repair a chunk if possible. See {@link IntegrityVerifier.repairChunk}. */
export function repairChunk(chunk: Chunk, verificationResult: VerificationResult): Chunk | null {
  return integrityVerifier.repairChunk(chunk, verificationResult);
}

/** Calculate the hash of a manifest object, ignoring its `integrityHash`. */
export function calculateManifestHash(manifest: object): string {
  return integrityVerifier.calculateManifestHash(manifest);
}

/** Verify a manifest object against its own `integrityHash`. */
export function verifyManifest(manifest: object): VerificationResult {
  return integrityVerifier.verifyManifest(manifest);
}
