function hnswAvailable(): boolean {
  try {
    jest.requireActual('hnswlib-node');
    return true;
  } catch {
    return false;
  }
}

/**
 * For tests that need the optional native module `hnswlib-node`: they are skipped
 * where it is not installed, except in CI, which must cover them.
 */
export const itWithHnsw = hnswAvailable() || process.env.CI ? it : it.skip;
