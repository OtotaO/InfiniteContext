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

  it('understands curly apostrophes', () => {
    expect(values('I’m interested in chess')).toEqual(['chess']);
    expect(values('I’m anxious today')).toEqual(['anxious']);
  });

  it('separates statements in one sentence, drops repeats and courtesies', () => {
    expect(values('I like tea and I like jazz. I like tea.')).toEqual(['tea', 'jazz']);
    expect(values('I am happy to help')).toEqual([]);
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
