/**
 * Shared loader for the optional native `hnswlib-node` module.
 *
 * It is CommonJS: under native ESM its classes are only reachable through
 * `default`, while a CommonJS transform (Jest) exposes them directly. Both
 * shapes are handled here so every caller gets a usable module, or null when
 * the native binary is unavailable.
 */

export type HnswModule = typeof import('hnswlib-node');

let loading: Promise<HnswModule | null> | undefined;

/** Load hnswlib once per process. Resolves to null when it cannot be used. */
export function loadHnsw(): Promise<HnswModule | null> {
  loading ??= import('hnswlib-node')
    .then((mod) => {
      const namespace = mod as unknown as Partial<HnswModule> & { default?: Partial<HnswModule> };
      const lib = namespace.HierarchicalNSW ? namespace : namespace.default;
      return lib?.HierarchicalNSW ? (lib as HnswModule) : null;
    })
    .catch(() => null);
  return loading;
}
