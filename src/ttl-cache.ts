/**
 * Size bound for the small in-process TTL caches (API keys, org status,
 * subscriptions).
 *
 * Those caches are plain `Map`s whose entries were only ever replaced, never
 * evicted. The API-key cache in particular stores a *negative* entry for every
 * unknown key it is shown, and that lookup runs before authentication — so anyone
 * could grow the map without limit just by sending random keys. Writing through
 * {@link boundedSet} keeps each map at or below `maxEntries`: expired entries are
 * dropped first, then the oldest insertions (a `Map` iterates in insertion order).
 */
export const DEFAULT_MAX_CACHE_ENTRIES = 10_000;

export const boundedSet = <K, V extends { expiresAt: number }>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number = DEFAULT_MAX_CACHE_ENTRIES,
): void => {
  // Re-insert so a refreshed key moves to the back of the eviction order.
  map.delete(key);

  if (map.size >= maxEntries) {
    const now = Date.now();
    for (const [k, v] of map) {
      if (v.expiresAt <= now) map.delete(k);
    }
    for (const k of map.keys()) {
      if (map.size < maxEntries) break;
      map.delete(k);
    }
  }

  map.set(key, value);
};
