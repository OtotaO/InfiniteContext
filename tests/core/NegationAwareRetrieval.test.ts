import {
  parseNegation,
  orthogonalNegation,
  buildNegationAwareQueryVector,
} from '../../src/core/NegationAwareRetrieval.js';
import { Vector } from '../../src/core/types.js';

function cosine(a: Vector, b: Vector): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

describe('parseNegation', () => {
  it('returns no negation for plain queries', () => {
    const parsed = parseNegation('recipes with cilantro and lime');
    expect(parsed.hasNegation).toBe(false);
    expect(parsed.negatedPhrases).toEqual([]);
  });

  it('extracts the negated concept after "without"', () => {
    const parsed = parseNegation('recipes without cilantro');
    expect(parsed.hasNegation).toBe(true);
    expect(parsed.negatedPhrases).toEqual(['cilantro']);
    expect(parsed.positive).toBe('recipes');
  });

  it('strips a leading auxiliary after a contraction', () => {
    const parsed = parseNegation("notes where I doesn't like cilantro");
    expect(parsed.negatedPhrases).toEqual(['cilantro']);
  });

  it('stops the negated scope at a conjunction', () => {
    const parsed = parseNegation('places not noisy but cheap');
    expect(parsed.negatedPhrases).toEqual(['noisy']);
    expect(parsed.positive).toContain('cheap');
  });

  it.each([
    'why is my server not responding',
    "why can't I log in",
    'why does login fail without cookies',
    "don't forget the meeting with Bob",
    'not only python but also rust',
    'module not found',
    'there is no sound',
    'api returns no results',
    "I can't live without coffee",
    "I don't want to lose data",
    'the deploy did not succeed',
    '5 minus 3',
    'docker no space left on device',
    'python no module named requests',
    'ssh no route to host',
    'npm error no matching version found',
    'invoice no 4711',
    'Beethoven symphonies and no 5',
    'python try except block',
  ])('does not treat "%s" as an exclusion', query => {
    expect(parseNegation(query)).toEqual({ positive: query, negatedPhrases: [], hasNegation: false });
  });

  it.each([
    ['recipes without cilantro for dinner', 'recipes for dinner', ['cilantro']],
    ['I don’t like cilantro', 'I', ['cilantro']],
    ['I do not like cilantro', 'I', ['cilantro']],
    ['hotels that aren’t noisy', 'hotels that', ['noisy']],
    ["recipes that don't contain nuts", 'recipes that', ['nuts']],
    ['Python but not Django', 'Python', ['Django']],
    ['recipes with no nuts', 'recipes', ['nuts']],
    ['tea but no sugar', 'tea', ['sugar']],
    ['coffee, no sugar', 'coffee', ['sugar']],
    ['frameworks without node.js.', 'frameworks', ['node.js']],
    ['desserts without nuts, eggs, or dairy', 'desserts', ['nuts', 'eggs', 'dairy']],
    ['notes (excluding drafts)', 'notes', ['drafts']],
    ['everything except Java', 'everything', ['Java']],
    ['hotels not near the airport', 'hotels', ['airport']],
    ["hotels that aren't near the airport", 'hotels that', ['airport']],
  ])('parses "%s"', (query, positive, negatedPhrases) => {
    expect(parseNegation(query)).toEqual({ positive, negatedPhrases, hasNegation: true });
  });
});

describe('orthogonalNegation', () => {
  it('removes the component along a single negated direction', () => {
    const query: Vector = [1, 1, 0];
    const negated: Vector = [0, 1, 0];
    const result = orthogonalNegation(query, [negated]);
    // Component along the negated axis is gone.
    expect(result[1]).toBeCloseTo(0, 10);
    expect(result[0]).toBeCloseTo(1, 10);
  });

  it('is a no-op when there is nothing to negate', () => {
    const query: Vector = [0.3, -0.7, 0.5];
    expect(orthogonalNegation(query, [])).toEqual(query);
  });

  it('ignores near-zero negated vectors', () => {
    const query: Vector = [1, 2, 3];
    expect(orthogonalNegation(query, [[0, 0, 0]])).toEqual(query);
  });

  it('handles overlapping negated directions without over-subtracting', () => {
    const query: Vector = [1, 1, 1];
    // Two collinear negated directions should remove the axis exactly once.
    const result = orthogonalNegation(query, [[0, 1, 0], [0, 2, 0]]);
    expect(result[1]).toBeCloseTo(0, 10);
    expect(result[0]).toBeCloseTo(1, 10);
    expect(result[2]).toBeCloseTo(1, 10);
  });
});

describe('orthogonalNegation with unusable vectors', () => {
  it('ignores vectors of another dimension or with NaN', () => {
    expect(orthogonalNegation([1, 2, 3], [[1, 0], [NaN, 0, 0]])).toEqual([1, 2, 3]);
  });
});

describe('buildNegationAwareQueryVector', () => {
  // Toy embedding: orthogonal basis directions per concept.
  const space: Record<string, Vector> = {
    recipes: [1, 0, 0],
    cilantro: [0, 1, 0],
    lime: [0, 0, 1],
  };
  const embed = async (text: string): Promise<Vector> => {
    const v: Vector = [0, 0, 0];
    for (const word of text.toLowerCase().split(/\s+/).filter(Boolean)) {
      const base = space[word];
      if (base) {
        for (let i = 0; i < v.length; i++) v[i] += base[i];
      }
    }
    return v;
  };

  it('returns a plain embedding when there is no negation', async () => {
    const v = await buildNegationAwareQueryVector('recipes with lime', embed);
    expect(v).toEqual(await embed('recipes with lime'));
  });

  it('pushes the query away from the negated concept', async () => {
    const negationAware = await buildNegationAwareQueryVector('recipes without cilantro', embed);
    const naive = await embed('recipes without cilantro');

    const cilantro = space.cilantro;
    // Naive embedding still has cilantro in it; the negation-aware one does not.
    expect(cosine(naive, cilantro)).toBeGreaterThan(0.1);
    expect(cosine(negationAware, cilantro)).toBeCloseTo(0, 6);
    // ...while staying aligned with the positive concept.
    expect(cosine(negationAware, space.recipes)).toBeGreaterThan(0.9);
  });

  it('falls back to the plain embedding when the projection leaves next to nothing', async () => {
    const nearlySame = async (text: string): Promise<Vector> => (text === 'recipes' ? [1, 0.01, 0] : text === 'cilantro' ? [1, 0, 0] : [0.5, 0.5, 0]);
    expect(await buildNegationAwareQueryVector('recipes without cilantro', nearlySame)).toEqual([0.5, 0.5, 0]);
    expect(await buildNegationAwareQueryVector('without cilantro', embed)).toEqual(space.cilantro);
  });

  it('embeds the whole query when negation only describes a problem', async () => {
    const seen: string[] = [];
    await buildNegationAwareQueryVector('why is my server not responding', async text => { seen.push(text); return [1]; });
    expect(seen).toEqual(['why is my server not responding']);
  });
});
