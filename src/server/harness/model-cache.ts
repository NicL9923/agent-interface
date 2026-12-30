export const DEFAULT_MODEL_CACHE_TTL_MS = 5 * 60_000;

export interface ModelCacheOptions {
  /** How long a cacheable model catalog stays fresh. Default 5 minutes; <= 0 disables caching. */
  ttlMs?: number | undefined;
  /** Clock used for TTL expiry. Defaults to `Date.now`. */
  now?: (() => number) | undefined;
}

export interface ModelCacheLoadResult<T> {
  value: T;
  /** Only cache authenticated / healthy catalogs so transient failures retry immediately. */
  cacheable: boolean;
}

export interface ModelCache<T> {
  get(key: string, load: () => Promise<ModelCacheLoadResult<T>>): Promise<T>;
  invalidate(key?: string): void;
  values(): T[];
}

/**
 * Per-account TTL model-catalog cache with in-flight request deduplication and invalidation safety.
 */
export function createModelCache<T>(options: ModelCacheOptions = {}): ModelCache<T> {
  const ttlMs = options.ttlMs ?? DEFAULT_MODEL_CACHE_TTL_MS;
  const clock = options.now ?? Date.now;
  const cached = new Map<string, { at: number; value: T }>();
  const pending = new Map<string, { invalidated: boolean; promise: Promise<T> }>();

  return {
    get(key, load) {
      const hit = cached.get(key);
      if (ttlMs > 0 && hit && clock() - hit.at < ttlMs) {
        return Promise.resolve(hit.value);
      }
      const inFlight = pending.get(key);
      if (inFlight) return inFlight.promise;
      const entry = { invalidated: false, promise: undefined as unknown as Promise<T> };
      const promise = load()
        .then(({ value, cacheable }) => {
          if (cacheable && ttlMs > 0 && !entry.invalidated) {
            cached.set(key, { at: clock(), value });
          }
          return value;
        })
        .finally(() => {
          if (pending.get(key) === entry) pending.delete(key);
        });
      entry.promise = promise;
      pending.set(key, entry);
      return promise;
    },
    invalidate(key) {
      if (key === undefined) {
        cached.clear();
        for (const entry of pending.values()) entry.invalidated = true;
        pending.clear();
        return;
      }
      cached.delete(key);
      const entry = pending.get(key);
      if (entry) {
        entry.invalidated = true;
        pending.delete(key);
      }
    },
    values() {
      return [...cached.values()].map((entry) => entry.value);
    },
  };
}
