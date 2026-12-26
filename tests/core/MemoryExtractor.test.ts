import { DeterministicMemoryExtractor } from '../../src/core/MemoryExtractor.js';

const extract = (prompt: string, output = '', metadata: Record<string, unknown> = {}) =>
  new DeterministicMemoryExtractor().extractMemory({ prompt, output, metadata });
const attributes = async (prompt: string, output = '') => (await extract(prompt, output)).userProfileAttributes;

describe('DeterministicMemoryExtractor profile attributes', () => {
  it.each([
    ['My name is Zebediah and I like chess', 'Zebediah'],
    ['my name is Alice\nNice to meet you', 'Alice'],
    ['MY NAME IS Jean-Luc O’Brien.', "Jean-Luc O'Brien"],
    ['My name is Élodie, can you help?', 'Élodie'],
    ['Hi there, my name’s Bob Marsh from Ghent', 'Bob Marsh'],
    ['Hello everyone my name is Vivian and could you help me?', 'Vivian'],
    ['My name is Dr. Alice Moss. I need a hotel', 'Dr. Alice Moss'],
    ['My name is Professor Naomi Vale', 'Professor Naomi Vale'],
    ['My name is 太郎', '太郎'],
    ['My name is Αλέξης', 'Αλέξης'],
  ])('finds the name in "%s"', async (prompt, name) => {
    expect((await attributes(prompt)).name).toBe(name);
  });

  it.each(['I am interested in chess', "I'm sorry", "I'm German", "I'm Jewish.", "I'm CEO.", 'my name is hard to spell', "I'm Alice's friend"])(
    'finds no name in "%s"', async prompt => {
      expect((await attributes(prompt)).name).toBeUndefined();
    });

  it.each([
    "I'm Palestinian", 'I am Gay.', "I'm Autistic, any tips?", 'I am Ethiopian, what visa do I need?', "I'm Bob",
  ])('takes no name from "I am": "%s"', async prompt => {
    expect((await attributes(prompt)).name).toBeUndefined();
  });

  it.each([
    'Translate "Hello, my name is Eve" into Irish',
    'Translate ‘my name is Eve’ into Irish',
    '> Hi, my name is Eve\nHow should I reply?',
    'Proofread this letter:\n\nMy name is Eve and I apply for the job.',
    'Pretend my name is Eve',
    'He thinks my name is Eve',
    'If my name is Eve, what is my name day?',
  ])('does not take the name of somebody else: %j', async prompt => {
    expect((await attributes(prompt)).name).toBeUndefined();
  });

  it('does not read the output as the user', async () => {
    expect(await attributes('hello', "I'm Claudette. I like your question")).toEqual({});
  });

  it('keeps whole preference values and skips questions', async () => {
    expect((await attributes('I like Node.js and React. I prefer version 3.5')).preferences)
      .toEqual(['Node.js and React', 'version 3.5']);
    expect(await attributes('Do I like tea?')).toEqual({});
    expect(await attributes('She says I prefer tea. Translate "I like tea"')).toEqual({});
  });

  it('respects privacy settings, also when changed later', async () => {
    const input = { prompt: 'My name is Alice. I like tea.', output: '' };
    const extracted = async (extractor: DeterministicMemoryExtractor) =>
      (await extractor.extractMemory(input)).userProfileAttributes;

    expect(await extracted(new DeterministicMemoryExtractor({ profilePrivacy: { enabled: false } }))).toEqual({});
    expect(await extracted(new DeterministicMemoryExtractor({ profilePrivacy: { disabledFields: ['preferences'] } })))
      .toEqual({ name: 'Alice' });
    const extractor = new DeterministicMemoryExtractor({ profilePrivacy: { disabledFieldKeys: ['name'] } });
    expect(await extracted(extractor)).toEqual({ preferences: ['tea'] });
    extractor.setProfilePrivacy({ disabledFieldKeys: ['name', 'preferences.stated_preference'] });
    expect(await extracted(extractor)).toEqual({});
  });
});

describe('DeterministicMemoryExtractor labels', () => {
  const trace = async (value: string) => (await extract('hello there', '', { trace: value })).memoryTrace;

  it('keeps explicit traces distinct', async () => {
    expect(await trace('chat-1')).toBe('chat-1');
    expect(await trace('Project Alpha')).toBe('project-alpha');
    const long = 'x'.repeat(100);
    const labels = await Promise.all(['chat-1', 'chat-2', 'chat_1', 'chat/1', 'chat:1', '🎉', '🎈', `${long}1`, `${long}2`].map(trace));
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels.every(label => label.length > 0 && label.length <= 100)).toBe(true);
  });

  it('labels non-Latin prompts by their own words', async () => {
    const japanese = await extract('東京の天気は？');
    const russian = await extract('Какая погода в Москве');
    expect(japanese.memoryTrace).toBe('東京の天気は');
    expect(japanese.category).toBe('東京の天気は');
    expect(russian.memoryTrace).toBe('какая-погода-москве');
  });

  it('never returns an empty label', async () => {
    const [a, b] = await Promise.all([extract('🎉'), extract('🎈')]);
    expect(a.memoryTrace).toMatch(/^trace-[0-9a-f]{8}$/);
    expect(a.memoryTrace).not.toBe(b.memoryTrace);
    expect(a.category).toBe('conversation');
    expect((await extract('')).memoryTrace).toBe('memory-trace');
    expect((await extract('x', '', { domain: '★', category: '☂' })))
      .toMatchObject({ domain: expect.stringMatching(/^domain-/), category: expect.stringMatching(/^category-/) });
  });

  it.each([
    ['My therapist was rapid', 'general'],
    ['electricity capacity', 'general'],
    ['Which APIs exist', 'software'],
    ['Two cities', 'travel'],
    ['an invoice', 'finance'],
    ['symptoms of flu', 'health'],
  ])('infers the domain of "%s" as %s', async (prompt, domain) => {
    expect((await extract(prompt)).domain).toBe(domain);
  });

  it('is more confident with explicit metadata', async () => {
    expect((await extract('hello')).confidence).toBe(0.5);
    expect((await extract('I like tea', '', { domain: 'a', category: 'b', trace: 'c' })).confidence).toBe(0.9);
  });
});
