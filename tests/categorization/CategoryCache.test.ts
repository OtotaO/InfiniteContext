import { CategoryCache } from '../../src/categorization/utils/CategoryCache.js';
import { CacheEntry } from '../../src/categorization/models/CategoryModel.js';

const entry = (promptHash: string, usageCount = 1, ageHours = 0): CacheEntry => ({
  promptHash,
  categoryId: 'c',
  confidence: 0.5,
  timestamp: new Date(Date.now() - ageHours * 3_600_000).toISOString(),
  usageCount,
});

describe('CategoryCache', () => {
  it('evicts stale, unused entries before hot ones', () => {
    const cache = new CategoryCache({ maxSize: 10 });
    for (let i = 0; i < 5; i++) cache.set(`old${i}`, entry(`old${i}`, 1, 20));
    for (let i = 0; i < 4; i++) cache.set(`hot${i}`, entry(`hot${i}`, 100));
    cache.set('new', entry('new', 0));

    expect(cache.size()).toBe(7);
    for (const key of ['hot0', 'hot1', 'hot2', 'hot3', 'new']) expect(cache.get(key)).toBeDefined();
  });

  it('never evicts the entry just inserted, even with room for one', () => {
    const cache = new CategoryCache({ maxSize: 1 });
    cache.set('a', entry('a', 50));
    cache.set('b', entry('b', 0));
    expect(cache.size()).toBe(1);
    expect(cache.get('b')).toBeDefined();
  });

  it('stores nothing with maxSize 0', () => {
    const cache = new CategoryCache({ maxSize: 0 });
    cache.set('a', entry('a'));
    expect(cache.size()).toBe(0);
  });

  it('expires entries, unless expiration is 0', () => {
    const cache = new CategoryCache({ expirationMs: 1000 });
    cache.set('a', entry('a', 1, 1));
    expect(cache.get('a')).toBeUndefined();

    const forever = new CategoryCache({ expirationMs: 0 });
    forever.set('a', entry('a', 1, 10_000));
    expect(forever.get('a')).toBeDefined();
  });

  it('counts uses and hands out copies', () => {
    const cache = new CategoryCache();
    cache.set('a', entry('a', 0));
    cache.get('a')!.categoryId = 'other';
    expect(cache.get('a')).toMatchObject({ categoryId: 'c', usageCount: 2 });
  });

  it('rejects sizes that are not numbers', () => {
    expect(() => new CategoryCache({ maxSize: NaN })).toThrow(RangeError);
    expect(() => new CategoryCache({ expirationMs: -1 })).toThrow(RangeError);
  });
});
