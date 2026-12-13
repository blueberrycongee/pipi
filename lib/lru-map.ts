/** Reads `key` and refreshes its recency in a `Map`-ordered LRU cache. */
export function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  if (!map.has(key)) return undefined;
  const value = map.get(key) as V;
  map.delete(key);
  map.set(key, value);
  return value;
}

/** Writes `key` as most-recently-used and evicts oldest entries past `limit`. */
export function lruSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number): V {
  const cap = Math.max(0, Math.floor(limit));
  map.delete(key);
  if (cap === 0) return value;
  map.set(key, value);
  while (map.size > cap) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
  return value;
}
