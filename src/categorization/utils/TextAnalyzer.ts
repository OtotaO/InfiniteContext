/**
 * Language-aware text primitives shared by categorization, summarization and
 * the deterministic extractors. Everything here is synchronous and pure.
 */

/**
 * Stop words. Tokens keep their inner apostrophe, so contractions are listed
 * as written.
 */
const STOP_WORDS = new Set((
  'a an the and but or for nor on at to from by with in out over under again further then once ' +
  'here there when where why how all any both each few more most other some such no not only own ' +
  'same so than too very s t can will just don should now i me my myself we our ours ourselves ' +
  'you your yours yourself yourselves he him his himself she her hers herself it its itself they ' +
  'them their theirs themselves what which who whom whose this that these those am is are was were ' +
  'be been being have has had having do does did doing would could ought may might must shall ' +
  'about above across after along around as because before below between during if into of off onto ' +
  'through until up upon while yet also ' +
  "i'm you're he's she's it's we're they're i've you've we've they've i'd you'd he'd she'd we'd " +
  "they'd i'll you'll he'll she'll we'll they'll isn't aren't wasn't weren't hasn't haven't hadn't " +
  "doesn't don't didn't won't wouldn't shan't shouldn't can't cannot couldn't mustn't let's that's " +
  "who's what's here's there's when's where's why's how's"
).split(' '));

const WORD_CHAR = '\\p{L}\\p{N}\\p{M}_';
const WORD = new RegExp(`[${WORD_CHAR}]+(?:'[\\p{L}\\p{M}]+)*`, 'gu');
/** Scripts written without spaces between words, which need a dictionary to segment. */
const UNSEGMENTED = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u;
/** Alphabets in which words of three letters or fewer are mostly function words. */
const LONG_WORD_SCRIPT = /^[\p{sc=Latin}\p{sc=Cyrillic}\p{sc=Greek}\p{N}\p{M}_']+$/u;

let segmenter: Intl.Segmenter | undefined;

/** Fold typographic apostrophes, the default on phones, to the ASCII one. */
export function normalizeApostrophes(text: string): string {
  return text.replace(/[\u2018\u2019\u02BC\uFF07]/g, "'");
}

export function isStopWord(word: string): boolean {
  return STOP_WORDS.has(word);
}

/** Split text into lower-case word tokens in any script. */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const [word] of normalizeApostrophes(text.normalize('NFC')).toLowerCase().matchAll(WORD)) {
    if (UNSEGMENTED.test(word)) {
      segmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' });
      for (const part of segmenter.segment(word)) {
        if (part.isWordLike) tokens.push(part.segment);
      }
    } else {
      tokens.push(STOP_WORDS.has(word) ? word : word.replace(/'s$/, ''));
    }
  }
  return tokens;
}

function isKeyword(word: string): boolean {
  if (STOP_WORDS.has(word)) return false;
  return Array.from(word).length >= (LONG_WORD_SCRIPT.test(word) ? 4 : 2);
}

/** The most frequent significant words of one or more texts, most frequent first. */
export function extractKeywords(text: string | Iterable<string>, maxKeywords: number = 20): string[] {
  const frequencies = new Map<string, number>();
  for (const part of typeof text === 'string' ? [text] : text) {
    for (const word of tokenize(part)) {
      if (isKeyword(word)) frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
    }
  }
  return Array.from(frequencies)
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxKeywords)
    .map(([word]) => word);
}

/**
 * A pattern matching the keyword as a whole word. `\b` only knows ASCII, so the
 * boundaries are spelled out; scripts without word spacing have none to check.
 */
export function keywordPattern(keyword: string): RegExp {
  const escaped = keyword.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  return UNSEGMENTED.test(keyword)
    ? new RegExp(escaped, 'iu')
    : new RegExp(`(?<![${WORD_CHAR}])${escaped}(?![${WORD_CHAR}])`, 'iu');
}

export function generatePatternsFromKeywords(keywords: string[]): RegExp[] {
  return keywords.map(keywordPattern);
}

/**
 * Split text into trimmed sentences, terminators kept. A dot inside a token
 * ("Node.js", "3.5") or after a common title does not end a sentence; a newline
 * always does.
 */
export function splitSentences(text: string): string[] {
  return text
    // Collapse blanks first so the split below never rescans long runs of them.
    .replace(/[^\S\n]+/g, ' ')
    .split(/(?<=[.!?…]["'”’)\]]{0,3})(?<!(?:^|[\s(])(?:Mr|Mrs|Ms|Dr|Prof|St|vs|e\.g|i\.e)\.) |(?<=[。！？])|\n/u)
    .map(sentence => sentence.trim())
    .filter(Boolean);
}

/** Cut text to at most `maxLength` UTF-16 units, at a word boundary when there is one nearby. */
export function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let cut = text.slice(0, Math.max(0, maxLength - 1));
  // Never leave half of a surrogate pair behind.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace > cut.length * 0.6) cut = cut.slice(0, lastSpace);
  return `${cut.trimEnd()}…`;
}
