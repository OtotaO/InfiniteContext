import { randomUUID } from 'crypto';
import {
  DeletionStatus,
  ProfileMemory,
  UserProfileMemory,
  UserProfileMemoryField,
  UserProfileMemoryFieldCategory,
  UserProfilePrivacySettings,
  UserProfileSnippet,
} from './types.js';
import { clonePlain, definedProps } from './ChunkUtils.js';
import { assertValidExpiry, defaultRetentionFields, isTombstone } from '../utils/MemorySafety.js';

export type ProfileMemoryInput =
  Omit<ProfileMemory, 'id' | 'createdAt' | 'updatedAt' | 'retentionPolicy' | 'sensitivity' | 'deletionStatus'>
  & Partial<Pick<ProfileMemory, 'id' | 'createdAt' | 'retentionPolicy' | 'sensitivity' | 'deletionStatus'>>;

const FIELD_CATEGORIES: UserProfileMemoryFieldCategory[] = [
  'preferences',
  'interests',
  'emotionalState',
  'behavioralPatterns',
];

/**
 * Profile memories: hand-authored key/value facts and profiles inferred from
 * episodes (see ADR 0001). Held in memory and persisted through the manifest.
 */
export class ProfileStore {
  public readonly facts = new Map<string, ProfileMemory>();
  public readonly profiles = new Map<string, UserProfileMemory>();
  private privacy: UserProfilePrivacySettings = { enabled: true, disabledFields: [], disabledFieldKeys: [] };
  private privacyWasSet = false;

  /** Create or update a fact. Saving over an erased fact makes it active again. */
  public upsertFact(input: ProfileMemoryInput): ProfileMemory {
    assertValidExpiry(input.expiresAt);
    const existing = input.id ? this.facts.get(input.id) : undefined;
    const previous = existing && !isTombstone(existing) ? existing : undefined;
    const given = definedProps(clonePlain(input)) as ProfileMemoryInput;
    const now = new Date().toISOString();

    const fact: ProfileMemory = {
      ...defaultRetentionFields(),
      ...previous,
      ...given,
      id: given.id || randomUUID(),
      tags: given.tags ?? previous?.tags ?? [],
      createdAt: given.createdAt ?? existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.facts.set(fact.id, fact);
    return clonePlain(fact);
  }

  /**
   * Keep an extracted profile, without the fields the privacy settings disable.
   * Returns undefined when nothing may be kept.
   */
  public addProfile(profile: UserProfileMemory): UserProfileMemory | undefined {
    if (!this.privacy.enabled) return undefined;
    const allowed = this.applyPrivacy(profile);
    if (fieldsOf(allowed).length === 0) return undefined;
    this.profiles.set(allowed.id, allowed);
    return clonePlain(allowed);
  }

  /** Profiles that are not deleted, filtered by the current privacy settings. */
  public getProfiles(userId?: string): UserProfileMemory[] {
    return Array.from(this.profiles.values())
      .filter(profile => userId === undefined || profile.userId === userId)
      .filter(profile => profile.deletionStatus !== DeletionStatus.DELETED)
      .map(profile => this.applyPrivacy(profile));
  }

  public setPrivacy(settings: Partial<UserProfilePrivacySettings>): UserProfilePrivacySettings {
    this.privacy = { ...this.privacy, ...clonePlain(definedProps(settings)) };
    this.privacyWasSet = true;
    return this.getPrivacy();
  }

  public getPrivacy(): UserProfilePrivacySettings {
    return clonePlain(this.privacy);
  }

  /** Restore persisted state. Settings and records already given to this instance win. */
  public restore(facts: ProfileMemory[], profiles: UserProfileMemory[], privacy?: UserProfilePrivacySettings): void {
    for (const fact of facts) {
      if (!this.facts.has(fact.id)) this.facts.set(fact.id, fact);
    }
    for (const profile of profiles) {
      if (!this.profiles.has(profile.id)) this.profiles.set(profile.id, profile);
    }
    if (privacy && !this.privacyWasSet) {
      this.privacy = { ...this.privacy, ...definedProps(privacy) };
    }
  }

  /** The profile facts most relevant to a query, for inclusion in agent context. */
  public getSnippets(query: string, options: {
    userId?: string;
    maxSnippets?: number;
    minConfidence?: number;
  } = {}): UserProfileSnippet[] {
    if (!this.privacy.enabled) return [];

    const minConfidence = options.minConfidence ?? 0.5;
    const terms = new Set(
      query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(term => term.length > 2 || /[^\x00-\x7f]/.test(term))
    );

    return this.getProfiles(options.userId)
      .filter(profile => !isTombstone(profile))
      .flatMap(profile => fieldsOf(profile).map(field => ({ profile, field, score: scoreField(field, terms) })))
      .filter(({ field, score }) => field.confidence >= minConfidence && score > 0)
      .sort((a, b) => b.score - a.score || b.field.confidence - a.field.confidence)
      .slice(0, options.maxSnippets ?? 5)
      .map(({ profile, field }) => ({
        profileId: profile.id,
        category: field.category,
        key: field.key,
        value: field.value,
        confidence: field.confidence,
        sourceEpisodeIds: field.sourceEpisodeIds,
        traceIds: field.traceIds,
        updatedAt: field.updatedAt,
      }));
  }

  private applyPrivacy(profile: UserProfileMemory): UserProfileMemory {
    const { disabledFields, disabledFieldKeys } = this.privacy;
    const filtered = clonePlain(profile);
    for (const category of FIELD_CATEGORIES) {
      filtered[category] = disabledFields.includes(category)
        ? []
        : filtered[category].filter(({ key }) =>
          !disabledFieldKeys.includes(key) && !disabledFieldKeys.includes(`${category}.${key}`));
    }

    const fields = fieldsOf(filtered);
    filtered.confidence = fields.length === 0
      ? 0
      : fields.reduce((sum, field) => sum + field.confidence, 0) / fields.length;
    return filtered;
  }
}

function fieldsOf(profile: UserProfileMemory): UserProfileMemoryField[] {
  return FIELD_CATEGORIES.flatMap(category => profile[category]);
}

/** Relevance of a field to the query terms; 0 when none of them match. */
function scoreField(field: UserProfileMemoryField, terms: Set<string>): number {
  if (terms.size === 0) return field.confidence;
  const searchable = `${field.category} ${field.key} ${field.value}`.toLowerCase();
  const matches = Array.from(terms).filter(term => searchable.includes(term)).length;
  return matches === 0 ? 0 : matches / terms.size + field.confidence * 0.1;
}

/** Everything a profile states, as one value to fingerprint in receipts. */
export function profileContent(profile: UserProfileMemory): unknown {
  return FIELD_CATEGORIES.map(category => profile[category].map(({ key, value, evidence }) => ({ key, value, evidence })));
}
