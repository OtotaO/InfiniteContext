/**
 * Negation-aware retrieval.
 *
 * Plain cosine similarity places "I like cilantro" and "I do not like cilantro"
 * almost on top of each other — they share nearly all of their tokens — so a
 * naive vector memory will happily recall the opposite of what was asked. This
 * module gives queries a principled handle on negation.
 *
 * The transform is Widdows' orthogonal negation (Widdows 2003, ref [41] in
 * Coecke/Sadrzadeh/Clark, arXiv:1003.4394): to represent "a NOT b" we project
 * the query vector onto the orthogonal complement of the negated concept(s),
 * removing the component that points along what the user excluded. Results then
 * rank by similarity to the *remaining* meaning.
 *
 * Only exclusions are projected ("without X", "hotels not near X", "I don't like
 * X"). A negation that describes a problem or gives an instruction ("why is X not
 * responding", "don't forget X") is about X, so such queries keep their plain
 * embedding. Parsing is a lightweight heuristic, not a grammar engine, and when in
 * doubt it finds no exclusion: a plain embedding is a mild miss, projecting away
 * the topic of the query is a complete one.
 */

import { isStopWord, normalizeApostrophes } from '../categorization/utils/TextAnalyzer.js';
import { Vector } from './types.js';

export interface ParsedNegation {
  /** The non-negated remainder of the query (may be empty). */
  positive: string;
  /** Excluded concept phrases, in query order. */
  negatedPhrases: string[];
  hasNegation: boolean;
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(' '));

const PUNCTUATION = /^[,.;:!?()[\]"“”]$/;
/** Words that exclude what follows wherever they appear. */
const EXCLUSION_WORDS = words('without excluding except minus sans');
/** Two-word equivalents, by first word. */
const EXCLUSION_PAIRS: Record<string, string> = { other: 'than', rather: 'than', instead: 'of', apart: 'from', aside: 'from' };
/** Words that end the excluded phrase. */
const SCOPE_BOUNDARIES = words(
  'and or nor but however although though because so yet that which who where when while if then than ' +
  'for in on from at with by during after before under over near to into within since until please ' +
  'without excluding except minus sans not no');
const COORDINATORS = words('or nor');
const LEADING_FILLER = words('any a an the my some about for me of having using');
const AUXILIARIES = words(
  'is are was were am be been being do does did have has had can could will would shall should may might must ' +
  "it's that's there's he's she's what's i'm we're they're you're");
const RELATIVES = words('that which who');
const QUESTION_WORDS = words(
  "why what what's how when where which who whom is are was were am do does did can could will would should has have " +
  "isn't aren't don't doesn't didn't can't couldn't won't wouldn't shouldn't");
/** "I don't <verb> X" states a preference against X. */
const PREFERENCE_VERBS = words('like likes liked want wants wanted love loves enjoy enjoys eat eats prefer');
/** "Don't <verb> X" and "things that don't <verb> X" ask to leave X out. */
const CONTENT_VERBS = words(
  'contain contains include includes mention mentions show use uses have has need needs require requires involve involves');
/** "no longer", "not only" and the like do not exclude what follows. */
const NOT_IDIOMS = words(
  'only just to sure yet able enough found available necessarily always really so too much many until ' +
  'working present visible possible compatible');
const NO_IDIOMS = words('longer one matter more less idea way doubt problem to');
/** Verbs whose object "no" merely reports as absent: "returns no results". */
const REPORTING_VERBS = words('get gets got getting give gives gave return returns returned see find finds found shows says say');
const UNPUNCTUATED: Record<string, string> = { dont: "don't", doesnt: "doesn't", didnt: "didn't", isnt: "isn't", arent: "aren't" };

function tokenize(query: string): string[] {
  return normalizeApostrophes(query)
    // Punctuation inside a token ("node.js", "3.5") belongs to it.
    .replace(/[;!?()[\]"“”]|[,.:]+(?=[\s)"”]|$)/g, match => ` ${match[0]} `)
    .split(/\s+/)
    .filter(Boolean);
}

/** Parses one query; positions index the token list. */
class NegationParser {
  private readonly tokens: string[];
  private readonly lower: string[];
  private readonly positive: string[] = [];
  private readonly negated: string[] = [];

  constructor(query: string) {
    this.tokens = tokenize(query);
    this.lower = this.tokens.map(token => UNPUNCTUATED[token.toLowerCase()] ?? token.toLowerCase());
  }

  parse(): ParsedNegation {
    for (let i = 0; i < this.tokens.length;) {
      const objectStart = this.exclusionObject(i);
      const end = objectStart === undefined ? undefined : this.consumeObjects(objectStart);
      if (end !== undefined) {
        // A connective that only introduced the exclusion is not a topic.
        while (/^(?:and|but|with)$/i.test(this.positive[this.positive.length - 1] ?? '')) this.positive.pop();
        i = end;
        continue;
      }
      if (!PUNCTUATION.test(this.tokens[i])) this.positive.push(this.tokens[i]);
      i++;
    }
    return {
      positive: this.positive.join(' '),
      negatedPhrases: this.negated,
      hasNegation: this.negated.length > 0,
    };
  }

  /** If an exclusion cue starts at `i`, where the excluded phrase starts. */
  private exclusionObject(i: number): number | undefined {
    const token = this.lower[i];
    const next = this.lower[i + 1];
    const clause = this.lower.slice(this.clauseStart(i), i);

    if (EXCLUSION_WORDS.has(token) || EXCLUSION_PAIRS[token] === next) {
      // "Why does it fail without X" is about X, and so is "can't live without X".
      if (clause.some(word => word === 'why' || this.isNegator(word))) return undefined;
      if (token === 'minus' && [this.lower[i - 1], next].some(word => /^\d/.test(word ?? ''))) return undefined;
      return i + (EXCLUSION_WORDS.has(token) ? 1 : 2);
    }
    if (token === 'not') return this.afterNot(i, clause);
    if (token === 'no') return this.afterNo(i, clause);
    if (token.endsWith("n't")) return this.afterVerbNegation(i, i + 1, clause);
    if (/^(?:do|does|did|is|are|was|were)$/.test(token) && next === 'not') {
      return this.afterVerbNegation(i, i + 2, clause);
    }
    return undefined;
  }

  private afterNot(i: number, clause: string[]): number | undefined {
    const next = this.lower[i + 1] ?? '';
    const previous = this.lower[i - 1] ?? '';
    if (NOT_IDIOMS.has(next) || this.isQuestion(clause) || clause.some(word => AUXILIARIES.has(word))) return undefined;
    const contrast = /^(?:but|and|,)$/.test(previous);
    // "Printer not responding" reports a state; "tea, but not sweetened" excludes one.
    if (!contrast && (/(?:ing|ed)$/.test(next) || isStopWord(previous))) return undefined;
    return this.hasTopicBefore(i) ? i + 1 : undefined;
  }

  private afterNo(i: number, clause: string[]): number | undefined {
    const previous = this.lower[i - 1] ?? '';
    if (NO_IDIOMS.has(this.lower[i + 1] ?? '') || this.isQuestion(clause)) return undefined;
    if (clause.some(word => AUXILIARIES.has(word)) || REPORTING_VERBS.has(previous)) return undefined;
    if (isStopWord(previous) && !/^(?:with|but|and)$/.test(previous)) return undefined;
    return this.hasTopicBefore(i) ? i + 1 : undefined;
  }

  /** "n't" or "<auxiliary> not" at `i`, with whatever it negates starting at `verb`. */
  private afterVerbNegation(i: number, verb: number, clause: string[]): number | undefined {
    const negated = this.lower[verb] ?? '';
    const after = this.lower[verb + 1];
    const copula = /^(?:is|are|was|were)/.test(this.lower[i]);
    // "hotels that aren't noisy", "recipes which don't contain nuts"
    if (RELATIVES.has(this.lower[i - 1] ?? '') && this.hasTopicBefore(i - 1)) {
      if (copula) return NOT_IDIOMS.has(negated) || /ing$/.test(negated) ? undefined : verb;
      return CONTENT_VERBS.has(negated) || PREFERENCE_VERBS.has(negated) ? verb + 1 : undefined;
    }
    if (copula || !/^do/.test(this.lower[i]) || after === 'to') return undefined;
    const subjectBefore = clause.length > 0;
    if (!subjectBefore) {
      return !this.isQuestion([], i) && (CONTENT_VERBS.has(negated) || PREFERENCE_VERBS.has(negated)) ? verb + 1 : undefined;
    }
    return !this.isQuestion(clause) && PREFERENCE_VERBS.has(negated) ? verb + 1 : undefined;
  }

  /**
   * Record the phrase at `start` and any alternatives joined to it ("nuts, eggs or
   * dairy"): "without A or B" excludes both.
   *
   * @returns Where the rest of the query resumes, or undefined without a phrase
   */
  private consumeObjects(start: number): number | undefined {
    const first = this.readPhrase(start);
    if (!first.phrase) return undefined;
    this.negated.push(first.phrase);
    let { end } = first;

    for (;;) {
      const following: string[] = [];
      let position = end;
      let joined = false;
      while (!joined && (this.lower[position] === ',' || COORDINATORS.has(this.lower[position]))) {
        joined = COORDINATORS.has(this.lower[position]);
        position++;
        if (!joined && COORDINATORS.has(this.lower[position])) continue;
        const item = this.readPhrase(position);
        if (!item.phrase) return end;
        following.push(item.phrase);
        position = item.end;
      }
      // Items after a comma belong to the exclusion only if "or" closes the list.
      if (!joined) return end;
      this.negated.push(...following);
      end = position;
    }
  }

  private readPhrase(start: number): { phrase: string; end: number } {
    let begin = start;
    while (LEADING_FILLER.has(this.lower[begin])) begin++;
    let end = begin;
    while (end < this.tokens.length && !SCOPE_BOUNDARIES.has(this.lower[end]) && !PUNCTUATION.test(this.lower[end])) end++;
    return { phrase: this.tokens.slice(begin, end).join(' '), end };
  }

  private clauseStart(i: number): number {
    let start = i;
    while (start > 0 && !PUNCTUATION.test(this.lower[start - 1])) start--;
    return start;
  }

  private isNegator(word: string): boolean {
    return word === 'not' || word === 'never' || word === 'cannot' || word.endsWith("n't");
  }

  private isQuestion(clause: string[], at?: number): boolean {
    if (clause.length > 0 && QUESTION_WORDS.has(clause[0])) return true;
    if (clause.includes('why')) return true;
    return at !== undefined && this.lower.indexOf('?', at) !== -1;
  }

  private hasTopicBefore(i: number): boolean {
    return this.lower.slice(0, i).some(word => !PUNCTUATION.test(word) && !isStopWord(word));
  }
}

/**
 * Split a query into its positive remainder and the excluded concept phrases.
 * An excluded phrase runs to the next conjunction, preposition or punctuation.
 */
export function parseNegation(query: string): ParsedNegation {
  return new NegationParser(query).parse();
}

function dot(a: Vector, b: Vector): number {
  let sum = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

function subtractScaled(a: Vector, b: Vector, scale: number): Vector {
  return a.map((value, i) => value - scale * (b[i] ?? 0));
}

/** Below this share of its length, what is left of a projected vector is noise. */
const MIN_RESIDUAL = 0.1;

/**
 * Project `query` onto the orthogonal complement of the subspace spanned by
 * `negated`, i.e. remove every component pointing along a negated concept.
 *
 * The negated directions are Gram-Schmidt orthonormalized first so that
 * overlapping negated concepts don't over-subtract. Near-zero negated vectors
 * and vectors of another dimension are ignored. Returns a new vector; the input is not mutated.
 */
export function orthogonalNegation(query: Vector, negated: Vector[]): Vector {
  const EPS = 1e-12;
  let result = [...query];

  const basis: Vector[] = [];
  for (const vec of negated) {
    if (vec.length !== query.length) {
      continue;
    }
    // Orthogonalize this negated direction against the ones already accepted.
    let ortho = [...vec];
    for (const b of basis) {
      ortho = subtractScaled(ortho, b, dot(ortho, b));
    }
    const normSq = dot(ortho, ortho);
    // Relative to its own length, or rounding noise would count as a direction.
    if (!(normSq > EPS * Math.max(1, dot(vec, vec)))) {
      continue; // collinear with an existing direction, ~zero, or not a number
    }
    const inv = 1 / Math.sqrt(normSq);
    const unit = ortho.map((v) => v * inv);
    basis.push(unit);
    // Remove query's component along this unit direction.
    result = subtractScaled(result, unit, dot(result, unit));
  }

  return result;
}

/**
 * Build a negation-aware query vector from raw query text.
 *
 * When the query excludes nothing this returns exactly `embed(query)`, so it is
 * safe to route every string query through it. Otherwise the positive remainder
 * is embedded and projected away from each excluded concept's embedding via
 * {@link orthogonalNegation}; if that leaves next to nothing, the plain
 * embedding is used after all.
 */
export async function buildNegationAwareQueryVector(
  query: string,
  embed: (text: string) => Promise<Vector>
): Promise<Vector> {
  const parsed = parseNegation(query);
  if (!parsed.hasNegation) {
    return embed(query);
  }

  // "I" or "notes where I" has no direction of its own to project.
  const hasTopic = parsed.positive.toLowerCase().split(' ').some(word => word && !isStopWord(word));
  const positiveText = hasTopic ? parsed.positive : query;
  const [positiveVector, ...negatedVectors] = await Promise.all(
    [positiveText, ...parsed.negatedPhrases].map(text => embed(text)));

  const result = orthogonalNegation(positiveVector, negatedVectors);
  const residual = Math.sqrt(dot(result, result) / dot(positiveVector, positiveVector));
  if (residual >= MIN_RESIDUAL) {
    return result;
  }
  return positiveText === query ? positiveVector : embed(query);
}
