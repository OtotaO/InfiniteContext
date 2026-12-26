import { randomUUID } from 'crypto';
import { normalizeApostrophes, splitSentences, truncateText } from '../categorization/utils/TextAnalyzer.js';
import {
  UserProfileMemory,
  UserProfileMemoryField,
  UserProfileMemoryFieldCategory,
  UserProfilePrivacySettings,
} from './types.js';

export interface ProfileExtractionInput {
  content: string;
  userId?: string;
  episodeId?: string;
  traceId?: string;
  timestamp?: string;
}

export interface ProfileMemoryExtractorOptions {
  profilePrivacy?: Partial<UserProfilePrivacySettings>;
}

const MAX_VALUE_LENGTH = 120;
const NOT_IN_WORD = "(?<![\\p{L}\\p{N}\\p{M}_'])";
/** Words that make the clause after them a question, a condition or a hypothetical. */
const NOT_ASSERTED = /(?:^|[^\p{L}'])(?:do|did|does|should|would|will|shall|can|could|may|might|must|am|if|whether|unless|what|why|how|when|where|which|who|whom)$/iu;
/** Where the question starts in "I like tea, what should I try?". */
const TRAILING_QUESTION = /[,;]\s+(?:(?:and|so|but)\s+)?(?:what|why|how|when|where|which|who|do|does|did|is|are|am|can|could|would|should|will|have|has|any)(?![\p{L}'])/iu;
/** A second statement in the same sentence starts its own fact. */
const NEXT_STATEMENT = "(?=[,;]?\\s+(?:and|but|because|so|though|although)\\s+(?:I|my)(?![\\p{L}\\p{N}])|$)";

/** Something the user stated about themselves. */
export interface UserStatement {
  /** What was stated, without the lead-in and closing punctuation. */
  value: string;
  /** The words of the text the value was taken from. */
  evidence: string;
}

/**
 * Find "<lead-in> <value>" statements in the user's own words, e.g. "I prefer"
 * followed by "tea". Values end with the sentence, keep dots inside tokens
 * ("Node.js", "3.5"), and are never taken from questions or conditions.
 *
 * @param leadIn - Regular expression source, matched ignoring case; blanks in it
 *   must be written as `\\s+`
 */
export function findUserStatements(text: string, leadIn: string): UserStatement[] {
  const pattern = new RegExp(`${NOT_IN_WORD}(?:${leadIn})\\s+(.+?)${NEXT_STATEMENT}`, 'giu');
  const statements: UserStatement[] = [];
  for (const sentence of assertedSentences(text)) {
    for (const match of sentence.matchAll(pattern)) {
      if (NOT_ASSERTED.test(sentence.slice(0, match.index).trimEnd())) continue;
      const value = cleanValue(match[1]);
      if (value) statements.push({ value, evidence: truncateText(match[0], 2 * MAX_VALUE_LENGTH) });
    }
  }
  return statements;
}

/** The sentences that state something: questions are cut to the statement leading them, if any. */
function assertedSentences(text: string): string[] {
  return splitSentences(normalizeApostrophes(text)).flatMap(sentence => {
    if (!/\?[!?."'”’)\]]*$/.test(sentence)) return [sentence];
    const question = sentence.search(TRAILING_QUESTION);
    return question > 0 ? [sentence.slice(0, question)] : [];
  });
}

function cleanValue(value: string): string {
  const cleaned = value.replace(/^[\s:"“'‘]+|[\s.,:;!?…。！？"”'’]+$/gu, '');
  return /[\p{L}\p{N}]/u.test(cleaned) ? truncateText(cleaned, MAX_VALUE_LENGTH) : '';
}

const FIELD_PATTERNS: Array<{ category: UserProfileMemoryFieldCategory; key: string; confidence: number; leadIn: string }> = [
  { category: 'preferences', key: 'stated_preference', confidence: 0.78, leadIn: 'I\\s+(?:prefer|like|love|want|need)' },
  { category: 'preferences', key: 'favorite', confidence: 0.82, leadIn: 'my\\s+favou?rite' },
  { category: 'interests', key: 'stated_interest', confidence: 0.8, leadIn: "I(?:'m|\\s+am)\\s+interested\\s+in" },
  { category: 'interests', key: 'activity_interest', confidence: 0.7, leadIn: 'I\\s+(?:study|work\\s+on|research|follow)' },
  { category: 'emotionalState', key: 'self_reported_emotion', confidence: 0.72, leadIn: "I(?:'m|\\s+am|\\s+feel)" },
  { category: 'behavioralPatterns', key: 'recurring_behavior', confidence: 0.74, leadIn: 'I\\s+(?:usually|often|always|tend\\s+to|typically)' },
];

/** "Happy to help" is courtesy, not a mood. */
const EMOTION = /^(happy(?!\s+to\b)|sad|anxious|excited|frustrated|stressed|overwhelmed|calm|confident|worried)\b/iu;

/** Complete settings from partial ones; `undefined` keeps the current value. */
export function mergeProfilePrivacy(
  current: UserProfilePrivacySettings,
  changes: Partial<UserProfilePrivacySettings> = {}
): UserProfilePrivacySettings {
  return {
    enabled: changes.enabled ?? current.enabled,
    disabledFields: [...(changes.disabledFields ?? current.disabledFields)],
    disabledFieldKeys: [...(changes.disabledFieldKeys ?? current.disabledFieldKeys)],
  };
}

export const DEFAULT_PROFILE_PRIVACY: Readonly<UserProfilePrivacySettings> = {
  enabled: true,
  disabledFields: [],
  disabledFieldKeys: [],
};

/** Whether a field may be recorded; keys can be disabled alone or as "category.key". */
export function isProfileFieldAllowed(
  privacy: UserProfilePrivacySettings,
  category: UserProfileMemoryFieldCategory,
  key: string
): boolean {
  return privacy.enabled
    && !privacy.disabledFields.includes(category)
    && !privacy.disabledFieldKeys.includes(key)
    && !privacy.disabledFieldKeys.includes(`${category}.${key}`);
}

/**
 * Extracts durable user-profile signals (preferences, interests, emotional
 * state, behavioral patterns) from raw episodes.
 *
 * This implementation intentionally uses conservative, transparent heuristics so
 * applications can enable profile memory without requiring an LLM. Callers can
 * replace or wrap this class with richer extraction logic later.
 */
export class ProfileMemoryExtractor {
  private privacy: UserProfilePrivacySettings;

  constructor(options: ProfileMemoryExtractorOptions = {}) {
    this.privacy = mergeProfilePrivacy(DEFAULT_PROFILE_PRIVACY, options.profilePrivacy);
  }

  public setProfilePrivacy(settings: Partial<UserProfilePrivacySettings>): UserProfilePrivacySettings {
    this.privacy = mergeProfilePrivacy(this.privacy, settings);
    return this.getProfilePrivacy();
  }

  public getProfilePrivacy(): UserProfilePrivacySettings {
    return mergeProfilePrivacy(this.privacy);
  }

  public extractProfileMemory(input: ProfileExtractionInput): UserProfileMemory | null {
    if (!this.privacy.enabled) {
      return null;
    }

    const timestamp = input.timestamp || new Date().toISOString();
    const sourceEpisodeIds = input.episodeId ? [input.episodeId] : [];
    const traceIds = input.traceId ? [input.traceId] : [];
    const fields = this.extractFields(input.content, sourceEpisodeIds, traceIds, timestamp);

    if (fields.length === 0) {
      return null;
    }

    const profile: UserProfileMemory = {
      id: randomUUID(),
      userId: input.userId,
      preferences: fields.filter(field => field.category === 'preferences'),
      interests: fields.filter(field => field.category === 'interests'),
      emotionalState: fields.filter(field => field.category === 'emotionalState'),
      behavioralPatterns: fields.filter(field => field.category === 'behavioralPatterns'),
      sourceEpisodeIds,
      traceIds,
      confidence: fields.reduce((sum, field) => sum + field.confidence, 0) / fields.length,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastObservedAt: timestamp,
    };

    return profile;
  }

  private extractFields(
    content: string,
    sourceEpisodeIds: string[],
    traceIds: string[],
    timestamp: string
  ): UserProfileMemoryField[] {
    const fields: UserProfileMemoryField[] = [];
    const seen = new Set<string>();

    for (const { category, key, confidence, leadIn } of FIELD_PATTERNS) {
      if (!isProfileFieldAllowed(this.privacy, category, key)) continue;

      for (const statement of findUserStatements(content, leadIn)) {
        const emotion = category === 'emotionalState' ? statement.value.match(EMOTION)?.[1] : undefined;
        if (category === 'emotionalState' && !emotion) continue;
        const value = emotion ?? statement.value;

        const identity = `${category}.${key}:${value.toLowerCase()}`;
        if (seen.has(identity)) continue;
        seen.add(identity);

        fields.push({
          id: randomUUID(),
          category,
          key,
          value,
          evidence: statement.evidence,
          confidence,
          sourceEpisodeIds: [...sourceEpisodeIds],
          traceIds: [...traceIds],
          createdAt: timestamp,
          updatedAt: timestamp,
          lastObservedAt: timestamp,
        });
      }
    }

    return fields;
  }
}
