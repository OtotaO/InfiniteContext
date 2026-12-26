import {
  extractKeywords,
  generatePatternsFromKeywords,
  splitSentences,
  tokenize,
  truncateText,
} from '../../src/categorization/utils/TextAnalyzer.js';

describe('TextAnalyzer', () => {
  it('keeps accented and non-Latin words whole', () => {
    expect(extractKeywords('données élèves naïveté')).toEqual(['données', 'élèves', 'naïveté']);
    expect(extractKeywords('быстрая коричневая лисица')).toEqual(['быстрая', 'коричневая', 'лисица']);
    expect(extractKeywords('हिन्दी भाषा')).toEqual(['हिन्दी', 'भाषा']);
  });

  it('segments scripts without word spacing', () => {
    expect(extractKeywords('東京の天気予報')).toEqual(expect.arrayContaining(['東京', '天気']));
  });

  it('drops contractions written with a curly apostrophe', () => {
    expect(tokenize('Don’t')).toEqual(["don't"]);
    expect(extractKeywords('I don’t think they’re Alice’s robots')).toEqual(['think', 'alice', 'robots']);
  });

  it('accepts several texts and ranks by frequency', () => {
    expect(extractKeywords(['robot story', 'robot arm'], 1)).toEqual(['robot']);
  });

  it('builds whole-word, escaped, Unicode-aware patterns', () => {
    const [cafe, dotted, tokyo] = generatePatternsFromKeywords(['café', 'a.b+c', '東京']);
    expect(cafe.test('un CAFÉ noir')).toBe(true);
    expect(cafe.test('cafés')).toBe(false);
    expect(dotted.test('see a.b+c here')).toBe(true);
    expect(dotted.test('see axbbc here')).toBe(false);
    expect(tokyo.test('明日の東京の天気')).toBe(true);
  });

  it('splits sentences without breaking versions, names or pipes', () => {
    expect(splitSentences('I use Node.js 3.5 daily. Dr. Vex agrees! a | b\nLast line'))
      .toEqual(['I use Node.js 3.5 daily.', 'Dr. Vex agrees!', 'a | b', 'Last line']);
    expect(splitSentences('一つ目。二つ目。')).toEqual(['一つ目。', '二つ目。']);
  });

  it('splits long runs of blanks in linear time', () => {
    const start = Date.now();
    splitSentences(`a${' '.repeat(200_000)}b${'\n '.repeat(100_000)}c`);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('truncates without splitting a surrogate pair', () => {
    expect(truncateText('ab', 2)).toBe('ab');
    expect(truncateText('😀😀😀', 4)).toBe('😀…');
  });
});
