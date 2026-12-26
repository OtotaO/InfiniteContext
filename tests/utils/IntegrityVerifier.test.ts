import { createHash } from 'crypto';
import { Chunk, DeletionStatus } from '../../src/core/types.js';
import {
  calculateChunkHash,
  calculateManifestHash,
  matchesHash,
  repairChunk,
  verifyChunk,
  verifyManifest,
} from '../../src/utils/IntegrityVerifier.js';
import { deleteChunkMarker, redactChunk } from '../../src/utils/MemorySafety.js';

function chunk(overrides: Partial<Chunk> = {}): Chunk {
  return {
    id: 'c1',
    content: 'the garden gate is green',
    embedding: [0.1, -0, 1e-21],
    metadata: { id: 'c1', timestamp: '2026-01-02T03:04:05.000Z', domain: 'home', source: 'test', tags: ['a'] },
    summaries: [{ level: 1, content: 'gate', concepts: ['gate'] }],
    ...overrides,
  };
}

/** The algorithm of earlier versions, spelled out so stored hashes keep verifying. */
function legacyHash({ content, embedding, metadata, summaries }: Chunk): string {
  const { hash: _hash, ...rest } = metadata;
  return createHash('sha256')
    .update(content).update(embedding.join(',')).update(JSON.stringify(rest)).update(JSON.stringify(summaries))
    .digest('hex');
}

const errorTypes = (result: { errors: Array<{ type: string }> }) => result.errors.map(error => error.type);

describe('chunk hash', () => {
  it('is versioned and independent of key order, undefined values and its own hash field', () => {
    const original = chunk();
    const hash = calculateChunkHash(original);
    expect(hash).toMatch(/^v2:[0-9a-f]{64}$/);
    const { metadata } = original;
    const reordered = chunk({
      metadata: { tags: metadata.tags, source: 'test', domain: 'home', hash: 'x', userId: undefined, timestamp: metadata.timestamp, id: 'c1' },
    });
    expect(calculateChunkHash(reordered)).toBe(hash);
  });

  it('survives a JSON round trip', () => {
    const original = chunk({
      metadata: { ...chunk().metadata, when: new Date(0), missing: undefined, list: [undefined, NaN], cut: '\ud83d' },
    });
    expect(calculateChunkHash(JSON.parse(JSON.stringify(original)))).toBe(calculateChunkHash(original));
  });

  it('covers the id and separates fields', () => {
    expect(calculateChunkHash(chunk({ id: 'c2' }))).not.toBe(calculateChunkHash(chunk()));
    expect(calculateChunkHash(chunk({ content: 'x', embedding: [12] })))
      .not.toBe(calculateChunkHash(chunk({ content: 'x1', embedding: [2] })));
  });

  it('ignores mutable lifecycle data and the derived hierarchy', () => {
    const accessed = chunk({ memory: { weight: 2, lastAccessedAt: 'later', accessCount: 9, decayRate: 0.1 } });
    expect(calculateChunkHash(accessed)).toBe(calculateChunkHash(chunk()));
  });

  it('matches current and legacy hashes, and nothing else', () => {
    const stored = chunk();
    expect(matchesHash(stored, calculateChunkHash(stored))).toBe(true);
    expect(matchesHash(stored, legacyHash(stored))).toBe(true);
    const altered = chunk({ content: 'altered' });
    expect(matchesHash(altered, calculateChunkHash(stored))).toBe(false);
    expect(matchesHash(altered, legacyHash(stored))).toBe(false);
    expect(matchesHash(stored, `v3:${calculateChunkHash(stored).slice(3)}`)).toBe(false);
    expect(matchesHash(stored, '')).toBe(false);
  });
});

describe('verifyChunk', () => {
  it('reports a missing hash as such, and falls back to the stamped one', () => {
    expect(errorTypes(verifyChunk(chunk()))).toEqual(['MISSING_HASH']);
    const stamped = chunk();
    stamped.metadata.hash = calculateChunkHash(stamped);
    expect(verifyChunk(stamped)).toEqual({ isValid: true, errors: [] });
  });

  it.each([redactChunk, deleteChunkMarker])('accepts tombstones, which have no embedding', erase => {
    const tombstone = erase(chunk());
    expect(verifyChunk(tombstone, calculateChunkHash(tombstone)).isValid).toBe(true);
  });

  it('still rejects an empty or non-finite embedding on a live chunk', () => {
    for (const embedding of [[], [1, Infinity]]) {
      const broken = chunk({ embedding });
      expect(errorTypes(verifyChunk(broken, calculateChunkHash(broken)))).toEqual(['INVALID_EMBEDDING']);
    }
  });

  it('returns a result for damaged input instead of throwing', () => {
    expect(verifyChunk(chunk({ metadata: null as never }), 'v2:x').isValid).toBe(false);
    expect(errorTypes(verifyChunk(undefined as never))).toEqual(['VERIFICATION_FAILED']);
  });
});

describe('repairChunk', () => {
  const withoutDomain = () => {
    const broken = chunk();
    broken.metadata.domain = '';
    broken.metadata.deletionStatus = DeletionStatus.ACTIVE;
    return broken;
  };

  it('rebuilds damaged metadata on a copy and stamps a fresh hash', () => {
    const broken = withoutDomain();
    const snapshot = structuredClone(broken);
    const repaired = repairChunk(broken, verifyChunk(broken, calculateChunkHash(broken)))!;
    expect(broken).toEqual(snapshot);
    expect(repaired.metadata.domain).toBe('unknown');
    expect(verifyChunk(repaired).isValid).toBe(true);
  });

  it('never passes off altered or unverifiable content as repaired', () => {
    const hash = calculateChunkHash(withoutDomain());
    const altered = { ...withoutDomain(), content: 'altered' };
    const result = verifyChunk(altered, hash);
    expect(errorTypes(result)).toEqual(['HASH_MISMATCH', 'INVALID_METADATA']);
    expect(repairChunk(altered, result)).toBeNull();
    expect(repairChunk(altered, verifyChunk(altered))).toBeNull();
  });
});

describe('manifest hash', () => {
  it('detects changes and ignores key order', () => {
    const manifest = { id: 'a', nested: { b: 1, a: [2] } };
    const integrityHash = calculateManifestHash(manifest);
    expect(verifyManifest({ nested: { a: [2], b: 1 }, id: 'a', integrityHash }).isValid).toBe(true);
    expect(errorTypes(verifyManifest({ ...manifest, id: 'b', integrityHash }))).toEqual(['MANIFEST_HASH_MISMATCH']);
    expect(errorTypes(verifyManifest(manifest))).toEqual(['MISSING_MANIFEST_HASH']);
  });
});
