/** FIFO с фиксированным сроком. Чтение не продлевает срок действия прав. */
export class TtlCache<T> {
  private entries = new Map<string, { value: T; expires: number }>();

  constructor(private ttl: number, private capacity = 4096, private now = Date.now) {}

  sweep() {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expires > now) break;
      this.entries.delete(key);
    }
  }

  get(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.expires > this.now()) return entry.value;
    this.delete(key);
  }

  delete(key: string) {
    this.entries.delete(key);
  }

  set(key: string, value: T) {
    this.sweep();
    this.delete(key);
    if (this.capacity <= 0 || this.ttl <= 0) return;
    if (this.entries.size >= this.capacity) this.delete(this.entries.keys().next().value!);
    this.entries.set(key, { value, expires: this.now() + this.ttl });
  }

  get size() { return this.entries.size; }
}
