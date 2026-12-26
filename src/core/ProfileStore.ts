import { randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';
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
import { tokenize, isStopWord } from '../categorization/utils/TextAnalyzer.js';
import { assertValidExpiry, defaultRetentionFields, isExpired, isOnLegalHold, isTombstone } from '../utils/MemorySafety.js';

export type ProfileMemoryInput =
  Omit<ProfileMemory, 'id' | 'createdAt' | 'updatedAt' | 'retentionPolicy' | 'sensitivity' | 'deletionStatus'>
  & Partial<Pick<ProfileMemory, 'id' | 'createdAt' | 'retentionPolicy' | 'sensitivity' | 'deletionStatus'>>;

const FIELD_CATEGORIES: UserProfileMemoryFieldCategory[] = [
  'preferences',
  'interests',
  'emotionalState',
  'behavioralPatterns',
];

/** What a query may call each category, to ask for all of it. */
const CATEGORY_WORDS: Record<UserProfileMemoryFieldCategory, string[]> = {
  preferences: ['preference', 'preferences'],
  interests: ['interest', 'interests'],
  emotionalState: ['emotional', 'emotions', 'mood'],
  behavioralPatterns: ['habit', 'habits', 'routine', 'behavior', 'behaviour'],
};

/**
 * Profile memories: hand-authored key/value facts and profiles inferred from
 * episodes (see ADR 0001). Held in memory and persisted through the manifest.
 */
export class ProfileStore {
  public readonly facts = new Map<string, ProfileMemory>();
  public readonly profiles = new Map<string, UserProfileMemory>();
  private privacy: UserProfilePrivacySettings = { enabled: true, disabledFields: [], disabledFieldKeys: [] };
  private privacyWasSet = false;

  /** Whether anything was given to this instance rather than restored. Only meaningful before `restore`. */
  public hasUnsavedState(): boolean {
    return this.facts.size > 0 || this.profiles.size > 0 || this.privacyWasSet;
  }

  /**
   * Create a fact, or update the one with the given `id`. Saving over an erased
   * fact makes it active again; the value of one on legal hold cannot be replaced.
   */
  public upsertFact(input: ProfileMemoryInput): ProfileMemory {
    assertValidExpiry(input.expiresAt);
    const existing = input.id ? this.facts.get(input.id) : undefined;
    const previous = existing && !isTombstone(existing) ? existing : undefined;
    const given = definedProps(clonePlain(input)) as ProfileMemoryInput;
    if (previous && isOnLegalHold(previous) && given.value !== undefined && !isDeepStrictEqual(given.value, previous.value)) {
      throw new Error(`Profile fact ${previous.id} is on legal hold and its value cannot be replaced`);
    }
    const now = new Date().toISOString();

    const fact: ProfileMemory = {
      ...defaultRetentionFields(),
      ...previous,
      // A new value must not be stored as already expired.
      ...(previous && isExpired(previous) ? { expiresAt: undefined } : {}),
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
    const existing = this.profiles.get(allowed.id);
    if (existing && isTombstone(existing) && !isTombstone(allowed)) {
      throw new Error(`Profile ${allowed.id} has been erased and cannot be stored again`);
    }
    this.profiles.set(allowed.id, allowed);
    return clonePlain(allowed);
  }

  /** Profiles that are neither deleted nor expired, as far as the privacy settings allow. */
  public getProfiles(userId?: string): UserProfileMemory[] {
    if (!this.privacy.enabled) return [];
    return Array.from(this.profiles.values())
      .filter(profile => userId === undefined || profile.userId === userId)
      .filter(profile => profile.deletionStatus !== DeletionStatus.DELETED && !isExpired(profile))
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

  /** Restore persisted state. Settings and records already given to this instance win, except over an erased profile or a fact on legal hold. */
  public restore(facts: ProfileMemory[], profiles: UserProfileMemory[], privacy?: UserProfilePrivacySettings): void {
    for (const fact of facts) {
      const isHeld = isOnLegalHold(fact) && !isTombstone(fact);
      if (this.facts.has(fact.id) && isHeld) {
        console.warn(`Profile fact ${fact.id} is on legal hold: what was given for it before the store was opened is dropped`);
      }
      if (!this.facts.has(fact.id) || isHeld) this.facts.set(fact.id, fact);
    }
    for (const profile of profiles) {
      if (!this.profiles.has(profile.id) || isTombstone(profile)) this.profiles.set(profile.id, profile);
    }
    if (privacy && !this.privacyWasSet) {
      this.privacy = { ...this.privacy, ...definedProps(privacy) };
    }
  }

  /**
   * The profile facts most relevant to a query, for inclusion in agent context.
   * Facts of another user are never included: without a `userId`, only those
   * extracted without one are.
   */
  public getSnippets(query: string, options: {
    userId?: string;
    maxSnippets?: number;
    minConfidence?: number;
  } = {}): UserProfileSnippet[] {
    const minConfidence = options.minConfidence ?? 0.5;
    const terms = new Set(tokenize(query).filter(term => !isStopWord(term)));
    const seen = new Set<string>();

    return this.getProfiles()
      .filter(profile => profile.userId === options.userId && !isTombstone(profile))
      .flatMap(profile => fieldsOf(profile).map(field => ({ profile, field, score: scoreField(field, terms) })))
      .filter(({ field, score }) => field.confidence >= minConfidence && score > 0)
      .sort((a, b) => b.score - a.score || b.field.confidence - a.field.confidence)
      // The same fact is extracted anew each time it is stated.
      .filter(({ field: { category, key, value } }) => {
        const fact = JSON.stringify([category, key, value]);
        return !seen.has(fact) && seen.add(fact);
      })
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
  const words = new Set([...CATEGORY_WORDS[field.category], ...tokenize(field.value)]);
  const matches = Array.from(terms).filter(term => words.has(term)).length;
  return matches === 0 ? 0 : matches / terms.size + field.confidence * 0.1;
}

/** Everything a profile states, as one value to fingerprint in receipts. */
export function profileContent(profile: UserProfileMemory): unknown {
  return FIELD_CATEGORIES.map(category => profile[category].map(({ key, value, evidence }) => ({ key, value, evidence })));
}
