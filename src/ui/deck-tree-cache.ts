/**
 * 卡组树 Phase 1 UI 缓存：带 epoch 的 keyed in-flight 缓存。
 *
 * 解决三个竞态：
 * 1. 旧请求完成后不能把失效前的数据写回缓存；
 * 2. 旧请求的 finally 不能删除新请求的 flight；
 * 3. 同一 key 的并发读取只发一次请求。
 */
export class DeckTreeEpochCache<K, V> {
    private cache = new Map<K, V>();
    private flights = new Map<K, Promise<V>>();
    private epoch = 0;

    /** 读取或加载；invalidate 后旧 flight 仍会返回给旧调用方，但不会回写缓存。 */
    get(key: K, loader: () => Promise<V>): Promise<V> {
        if (this.cache.has(key)) return Promise.resolve(this.cache.get(key) as V);
        const existing = this.flights.get(key);
        if (existing) return existing;

        const epoch = this.epoch;
        let pending: Promise<V>;
        const work = loader().then(value => {
            if (epoch === this.epoch) this.cache.set(key, value);
            return value;
        });
        pending = work.finally(() => {
            if (this.flights.get(key) === pending) this.flights.delete(key);
        });
        this.flights.set(key, pending);
        return pending;
    }

    /** 失效全部缓存并开启新 epoch；旧请求的结果不会再进入缓存。 */
    invalidate(): void {
        this.epoch += 1;
        this.cache.clear();
        this.flights.clear();
    }

    /** 仅供测试/诊断：当前缓存与在途数量。 */
    size(): { cached: number; inflight: number } {
        return { cached: this.cache.size, inflight: this.flights.size };
    }
}
