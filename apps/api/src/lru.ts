/** Map evicting its oldest entries beyond a count and an optional total weight. */
export class Lru<K, V> {
  private map = new Map<K, { value: V; weight: number }>();
  private weight = 0;
  constructor(
    private maxSize: number,
    private maxWeight = Infinity,
    private weigh: (value: V) => number = () => 0,
  ) {}
  has(key: K) {
    return this.map.has(key);
  }
  /** Reads without changing eviction order. */
  get(key: K) {
    return this.map.get(key)?.value;
  }
  /** Reads and marks the entry as most recently used. */
  touch(key: K) {
    const entry = this.map.get(key);
    if (entry) {
      this.map.delete(key);
      this.map.set(key, entry);
    }
    return entry?.value;
  }
  /** Inserts as most recent; a value heavier than the whole budget is not stored. */
  set(key: K, value: V) {
    const weight = this.weigh(value);
    if (weight > this.maxWeight) return;
    this.delete(key);
    while (
      this.map.size &&
      (this.map.size >= this.maxSize || this.weight + weight > this.maxWeight)
    ) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
    }
    this.map.set(key, { value, weight });
    this.weight += weight;
  }
  delete(key: K) {
    const entry = this.map.get(key);
    if (!entry) return;
    this.weight -= entry.weight;
    this.map.delete(key);
  }
  clear() {
    this.map.clear();
    this.weight = 0;
  }
}
