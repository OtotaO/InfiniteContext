import { describe, expect, it } from '@jest/globals';
import { ProfileMemoryExtractor } from '../../src/core/ProfileMemoryExtractor.js';

describe('ProfileMemoryExtractor', () => {
  it('extracts profile memories with source episode and trace links', () => {
    const extractor = new ProfileMemoryExtractor();

    const profile = extractor.extractProfileMemory({
      content: 'I prefer concise answers. I am interested in robotics. I usually work late.',
      userId: 'user-1',
      episodeId: 'episode-1',
      traceId: 'trace-1',
      timestamp: '2026-05-28T00:00:00.000Z',
    });

    expect(profile).not.toBeNull();
    expect(profile?.sourceEpisodeIds).toEqual(['episode-1']);
    expect(profile?.traceIds).toEqual(['trace-1']);
    expect(profile?.preferences[0].value).toBe('concise answers');
    expect(profile?.interests[0].value).toBe('robotics');
    expect(profile?.behavioralPatterns[0].value).toBe('work late');
  });

  it('honors disabled profile fields', () => {
    const extractor = new ProfileMemoryExtractor({
      profilePrivacy: {
        disabledFields: ['emotionalState'],
      },
    });

    const profile = extractor.extractProfileMemory({
      content: 'I feel anxious. I prefer bullet lists.',
    });

    expect(profile?.emotionalState).toEqual([]);
    expect(profile?.preferences[0].value).toBe('bullet lists');
  });

  const values = (content: string) => {
    const profile = new ProfileMemoryExtractor().extractProfileMemory({ content });
    return profile
      ? [...profile.preferences, ...profile.interests, ...profile.emotionalState, ...profile.behavioralPatterns].map(f => f.value)
      : [];
  };

  it('keeps dots inside a value', () => {
    expect(values('I like Node.js and React.')).toEqual(['Node.js and React']);
    expect(values('I prefer version 3.5 of it')).toEqual(['version 3.5 of it']);
    expect(values('I like Dr. Pepper. It is sweet.')).toEqual(['Dr. Pepper']);
  });

  it('does not store questions or conditions as facts', () => {
    expect(values('Do I like tea?')).toEqual([]);
    expect(values('What if I prefer tea')).toEqual([]);
    expect(values('Why do I always lose keys?')).toEqual([]);
    expect(values('I like tea, what should I try next?')).toEqual(['tea']);
  });

  it.each([
    // Quoted
    'Translate to French: "I love you, and I always will"',
    'He wrote: "I like cheating on my wife. I always lie."',
    "Say 'Honestly, I don't like wine. I love beer' in Dutch",
    '“Well, I love it.\n\n“And I always sing.”',
    'The letter begins "Dear Tom, I love the plan',
    '> Well, I always lose at poker\nHow should I reply?',
    'Please correct „Well, I like green tea“ for me',
    'Please translate „Well, I like green tea” for me',
    'Please translate „Well, I like green tea" for me',
    'Please correct »Well, I like green tea« for me',
    'What does this do?\n```\n// TODO\nI need coffee\n```',
    // Introduced by a colon
    'Translate to French:\nI love lanterns',
    'Reply to this mail: Hi Ann, I need a refund',
    // Reported, negated or made up
    'My wife says I always lie.',
    'My sister thinks I am anxious',
    'She says I nag and I always snore.',
    'It is not true that I always drink.',
    'I never said I like tea.',
    'I do not think I need surgery',
    'I ask not because I love spiders',
    'He acts as though I love golf',
    'Pretend I love spiders.',
    'Imagine you are a pirate and I love gold.',
    'What if I prefer tea and I like jazz',
    // Instructions, or nothing to remember
    'I want you to write a poem.',
    'I like it. I love that! I need this',
  ])('does not take for a fact: %j', content => {
    expect(values(content)).toEqual([]);
  });

  it.each([
    ['Hi, I prefer tea', ['tea']],
    ['Hey there I like tea', ['tea']],
    ['Honestly I like tea', ['tea']],
    ['When I travel, I prefer trains', ['trains']],
    ['Recommend a book because I love mysteries', ['mysteries']],
    ['I like my job and I love my garden', ['my job', 'my garden']],
    ['I want tea but I usually drink water', ['tea', 'drink water']],
    ['I need help with taxes', ['help with taxes']],
    ['About me:\n- I like tea\n* I study law\n1. I need rest', ['tea', 'rest', 'law']],
    ['I love "The Wire"', ['The Wire']],
    ['I love the song "You and I"', ['the song "You and I']],
    ['He said "stop". I like silence.', ['silence']],
    ['„Hallo“ is all he said. I like silence.', ['silence']],
    ['„Hallo" is all he said. I like silence.', ['silence']],
    ['Open Settings » Privacy. I like silence. Then go « Back.', ['silence']],
    ['I own a 27" screen. I like the Jones\' dog, and I love Rock \'n\' Roll', ["the Jones' dog", "Rock 'n' Roll"]],
  ])('still finds what the user states: %j', (content, expected) => {
    expect(values(content)).toEqual(expected);
  });

  it('keeps the evidence as written', () => {
    const profile = new ProfileMemoryExtractor().extractProfileMemory({ content: 'I love the song "My Lantern".' });
    expect(profile?.preferences[0].evidence).toBe('I love the song "My Lantern".');
  });

  it('understands curly apostrophes', () => {
    expect(values('I’m interested in chess')).toEqual(['chess']);
    expect(values('I’m anxious today')).toEqual(['anxious']);
  });

  it('separates statements in one sentence, drops repeats and courtesies', () => {
    expect(values('I like tea and I like jazz. I like tea.')).toEqual(['tea', 'jazz']);
    expect(values('I am happy to help')).toEqual([]);
  });

  it('reads many blank lines after a colon in linear time', () => {
    const start = Date.now();
    expect(values(`Fix this:${'\n'.repeat(20_000)}- I like tea`)).toEqual(['tea']);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('cuts very long values at a word', () => {
    const [value] = values(`I like ${'lanterns '.repeat(60)}`);
    expect(value.length).toBeLessThanOrEqual(120);
    expect(value).toMatch(/lanterns…$/);
  });

  it('keeps privacy settings that an update leaves out or undefined', () => {
    const extractor = new ProfileMemoryExtractor({ profilePrivacy: { disabledFieldKeys: ['favorite'] } });
    expect(extractor.setProfilePrivacy({ enabled: undefined, disabledFields: ['interests'] })).toEqual({
      enabled: true, disabledFields: ['interests'], disabledFieldKeys: ['favorite'],
    });
    expect(extractor.extractProfileMemory({ content: 'My favorite tea is oolong. I am interested in chess.' })).toBeNull();
    extractor.setProfilePrivacy({ enabled: false });
    expect(extractor.extractProfileMemory({ content: 'I like tea.' })).toBeNull();
  });
});
