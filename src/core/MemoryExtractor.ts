import { createHash } from 'crypto';
import { normalizeApostrophes } from '../categorization/utils/TextAnalyzer.js';
import {
  DEFAULT_PROFILE_PRIVACY,
  findUserStatements,
  isProfileFieldAllowed,
  mergeProfilePrivacy,
} from './ProfileMemoryExtractor.js';
import { ExtractedMemory, MemoryExtractionInput, MemoryExtractor, UserProfilePrivacySettings } from './types.js';

const DEFAULT_CONFIDENCE = 0.5;
const MAX_LABEL_LENGTH = 80;

const DOMAIN_KEYWORDS: Array<{ domain: string; pattern: RegExp }> = [
  { domain: 'software', pattern: wholeWords('cod(?:e|es|ing)|typescript|javascript|python|apis?|functions?|class(?:es)?|repos?|repositor(?:y|ies)|databases?|servers?') },
  { domain: 'finance', pattern: wholeWords('accounts?|accounting|invoices?|budgets?|payments?|revenues?|expenses?|financial') },
  { domain: 'travel', pattern: wholeWords('trips?|flights?|hotels?|restaurants?|city|cities|travel(?:s|l?ing)?|itinerar(?:y|ies)') },
  { domain: 'health', pattern: wholeWords('health|healthy|doctors?|medicines?|symptoms?|workouts?|nutrition') },
];

const NAME_WORD = "\\p{Lu}[\\p{L}\\p{M}'-]*";
const FULL_NAME = `(${NAME_WORD}(?:[ \\t]+${NAME_WORD}){0,2})`;
// Only the lead-ins ignore case: a name has to be capitalised to be one.
const INTRODUCTION = new RegExp(
  `(?<![\\p{L}\\p{N}'])[Mm][Yy][ \\t]+[Nn][Aa][Mm][Ee](?:[ \\t]+[Ii][Ss]|'[Ss])[ \\t]+(?:${FULL_NAME}|(\\p{Lo}[\\p{Lo}\\p{M}・]*))`, 'u');
// "I'm X" introduces a person only when nothing else follows X in the clause.
const SELF_REFERENCE = new RegExp(
  `(?<![\\p{L}\\p{N}'])I(?:[ \\t]+am|'m)[ \\t]+${FULL_NAME}(?=[ \\t]*(?:[.,;!?)\\n]|$|[ \\t](?:and|from)(?!\\p{L})))`, 'gu');
/** Capitalised words that follow "I'm" without being names, some of them sensitive. */
const NOT_A_NAME = new RegExp(
  '^(?:' +
  'American|Arab|Argentinian|Asian|Australian|Austrian|Belgian|Brazilian|British|Canadian|Chilean|Chinese|Colombian|' +
  'Croatian|Cuban|Czech|Danish|Dutch|Egyptian|English|European|Filipino|Finnish|French|German|Greek|Hungarian|Indian|' +
  'Indonesian|Iranian|Iraqi|Irish|Israeli|Italian|Japanese|Kenyan|Korean|Lebanese|Mexican|Moroccan|Nigerian|Norwegian|' +
  'Pakistani|Persian|Peruvian|Polish|Portuguese|Romanian|Russian|Scottish|Serbian|Spanish|Swedish|Swiss|Syrian|Thai|' +
  'Turkish|Ukrainian|Vietnamese|Welsh|African|Latino|Latina|Hispanic|' +
  'Buddhist|Catholic|Hindu|Jewish|Muslim|Protestant|Sikh|Democrat|Republican|' +
  'Sorry|Fine|Good|Great|Happy|Sad|Tired|Sure|Not|Here|Back|Done|Ready|Interested|Looking|Trying' +
  ')(?![\\p{L}])', 'u');

function wholeWords(alternatives: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives})(?![\\p{L}\\p{N}])`, 'iu');
}

/**
 * JSON schema describing the normalized memory extraction payload.
 *
 * Extractor implementations can use this schema when prompting LLMs or validating
 * outputs from local models/rule engines before they are written into memory.
 */
export const extractedMemoryJsonSchema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'ExtractedMemory',
  type: 'object',
  additionalProperties: false,
  required: [
    'domain',
    'category',
    'memoryTrace',
    'episodeText',
    'timestamp',
    'userProfileAttributes',
    'confidence'
  ],
  properties: {
    domain: {
      type: 'string',
      minLength: 1,
      description: 'Top-level knowledge or application domain for the memory.'
    },
    category: {
      type: 'string',
      minLength: 1,
      description: 'Second-level grouping inside the domain.'
    },
    memoryTrace: {
      type: 'string',
      minLength: 1,
      description: 'Stable trace or thread label that related episodes should share.'
    },
    episodeText: {
      type: 'string',
      minLength: 1,
      description: 'Episode-level text to store under the resolved trace node.'
    },
    timestamp: {
      type: 'string',
      format: 'date-time',
      description: 'ISO-8601 timestamp for the episode.'
    },
    userProfileAttributes: {
      type: 'object',
      additionalProperties: true,
      description: 'Extracted durable user attributes or preferences relevant to the episode.'
    },
    confidence: {
      type: 'number',
      minimum: 0,
      maximum: 1,
      description: 'Extractor confidence from 0 to 1.'
    }
  }
} as const;

export interface DeterministicMemoryExtractorOptions {
  /** Which profile attributes may be extracted; all of them by default. */
  profilePrivacy?: Partial<UserProfilePrivacySettings>;
}

/**
 * Deterministic fallback extractor that requires no model provider.
 *
 * This implementation intentionally performs conservative extraction: it derives
 * hierarchy labels from explicit metadata first, then from prompt/output text, and
 * only captures simple user profile attributes that the user stated about
 * themselves with common phrases.
 */
export class DeterministicMemoryExtractor implements MemoryExtractor {
  private privacy: UserProfilePrivacySettings;

  constructor(options: DeterministicMemoryExtractorOptions = {}) {
    this.privacy = mergeProfilePrivacy(DEFAULT_PROFILE_PRIVACY, options.profilePrivacy);
  }

  /** Change which profile attributes may be extracted; omitted settings are kept. */
  public setProfilePrivacy(settings: Partial<UserProfilePrivacySettings>): void {
    this.privacy = mergeProfilePrivacy(this.privacy, settings);
  }

  public async extractMemory(input: MemoryExtractionInput): Promise<ExtractedMemory> {
    const metadata = input.metadata || {};
    const explicitDomain = readString(metadata.domain);
    const explicitCategory = readString(metadata.category) || readString(metadata.bucketName);
    const explicitTrace = readString(metadata.memoryTrace) || readString(metadata.trace);
    // The output is the assistant talking: "I'm" and "I like" there are not the user.
    const userProfileAttributes = this.extractUserProfileAttributes(input.prompt);

    let confidence = DEFAULT_CONFIDENCE;
    if (explicitDomain) confidence += 0.15;
    if (explicitCategory) confidence += 0.1;
    if (explicitTrace) confidence += 0.1;
    if (Object.keys(userProfileAttributes).length > 0) confidence += 0.05;

    return {
      domain: explicitDomain ? normalizeLabel(explicitDomain, 'domain') : inferDomain(`${input.prompt}\n${input.output}`),
      category: explicitCategory ? normalizeLabel(explicitCategory, 'category') : inferCategory(input.prompt),
      memoryTrace: explicitTrace ? traceLabel(explicitTrace) : inferTrace(input.prompt.trim() ? input.prompt : input.output),
      episodeText: `Prompt: ${input.prompt}\n\nOutput: ${input.output}`,
      timestamp: input.timestamp || new Date().toISOString(),
      userProfileAttributes,
      confidence: Number(confidence.toFixed(2))
    };
  }

  private extractUserProfileAttributes(prompt: string): Record<string, unknown> {
    const attributes: Record<string, unknown> = {};

    if (this.privacy.enabled && !this.privacy.disabledFieldKeys.includes('name')) {
      const name = findUserName(prompt);
      if (name) attributes.name = name;
    }

    if (isProfileFieldAllowed(this.privacy, 'preferences', 'stated_preference')
      && !this.privacy.disabledFieldKeys.includes('preferences')) {
      const values = findUserStatements(prompt, 'I\\s+(?:prefer|like)|my\\s+preference\\s+is')
        .map(statement => statement.value);
      if (values.length > 0) attributes.preferences = Array.from(new Set(values));
    }

    return attributes;
  }
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

/** Cut to the length limit without splitting a character or leaving a dash at the end. */
function limitLabel(label: string): string {
  return Array.from(label).slice(0, MAX_LABEL_LENGTH).join('').replace(/-+$/, '');
}

/** A readable slug; a value with nothing readable in it becomes `<kind>-<hash>`. */
function normalizeLabel(value: string, kind: string): string {
  const slug = value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '-')
    .replace(/^-|-$/g, '');
  return limitLabel(slug) || `${kind}-${shortHash(value)}`;
}

/**
 * A label for a trace the caller named. Different names must not share a trace,
 * so whenever the slug loses more than case and spacing a hash keeps it unique.
 */
function traceLabel(value: string): string {
  const folded = value.normalize('NFC').toLowerCase().replace(/\s+/g, '-');
  const slug = limitLabel(folded.replace(/[^\p{L}\p{N}\p{M}_.-]+/gu, '-'));
  if (slug === folded) return slug;
  const readable = slug.replace(/^-+/, '');
  return `${readable || 'trace'}-${shortHash(folded)}`;
}

function inferDomain(text: string): string {
  return DOMAIN_KEYWORDS.find(({ pattern }) => pattern.test(text))?.domain ?? 'general';
}

/** Lower-case runs of letters and digits; `minLength` applies unless nothing is that long. */
function words(text: string, minLength: number): string[] {
  const all: string[] = text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  const long = all.filter(word => Array.from(word).length >= minLength);
  return long.length > 0 ? long : all;
}

function inferCategory(prompt: string): string {
  const firstSentence = prompt.split(/[.!?。！？\n]/).find(part => part.trim().length > 0) ?? '';
  const significant = words(firstSentence, 4).slice(0, 3).join('-');
  // Short words are only noise in English; elsewhere two characters can be a noun.
  return /^[a-z0-9]{0,3}(?:-[a-z0-9]{0,3})*$/.test(significant) ? 'conversation' : limitLabel(significant);
}

function inferTrace(text: string): string {
  if (!text.trim()) return 'memory-trace';
  return limitLabel(words(text, 3).slice(0, 8).join('-')) || `trace-${shortHash(text)}`;
}

function findUserName(prompt: string): string | undefined {
  const text = normalizeApostrophes(prompt);
  const introduction = text.match(INTRODUCTION);
  if (introduction) return (introduction[1] ?? introduction[2]).replace(/['-]+$/, '');

  for (const [, name] of text.matchAll(SELF_REFERENCE)) {
    // All capitals is a title or shouting ("I'm CEO").
    if (/\p{Ll}/u.test(name.split(/[ \t]/)[0]) && !NOT_A_NAME.test(name)) {
      return name.replace(/['-]+$/, '');
    }
  }
  return undefined;
}
